"""Collection issues: what a node could not give over SSH (the CLI) or NETCONF.

Derived from each observation, so a human can see what to fix and where:
- a node that failed as a whole;
- a capability the CLI could not read completely (a rejected line, no implementation
  for the platform, a cut-off output);
- a capability NETCONF could not serve (session failure, module not announced, an
  unmapped code or lookup miss in the definition) or whose facts differ from the CLI's.

One issue per (owner, network, device, capability, transport, kind). Every occurrence
updates it and is logged; a later observation that reads the capability cleanly over
that transport (or succeeds for the node/capability over NETCONF) clears stale issues.
"""

from __future__ import annotations

import logging
from uuid import uuid4

from sqlalchemy import select

from .models import CollectionIssue, Network, Observation, Run, Snapshot, Target, now

logger = logging.getLogger(__name__)
MAX_WARNINGS = 20
# A CLI table that could not be read; "unsupported" is the device lacking the command
# (a router without switching), which nothing on this side can fix.
SSH_FAULTS = frozenset({"failed", "partial"})
# Expected limits, not faults: an empty NETCONF table is read again over the CLI.
NOT_FAULTS = frozenset({"empty_unverified"})

# Standard NETCONF record tables -> equivalent topology capability names cleared when read cleanly.
STANDARD_TO_CAPABILITIES = {
    "interface": ("interfaces", "version"),
    "ipv4-address": ("ip",),
    "ipv4-neighbor": ("arp",),
    "route": ("routes",),
    "lldp-neighbor": ("lldp", "lldp_local"),
    "vlan": ("vlan",),
    "mac-entry": ("mac",),
    "acl-entry": ("acl_rules",),
    "acl-attachment": ("acl_bindings",),
    "nat-policy-rule": ("nat_rules",),
    "security-zone": ("security_zones",),
    "security-policy-rule": ("security_policies",),
}

KIND_EXPLANATIONS = {
    "authentication_failed": "SSH/NETCONF 认证失败（用户名或密码错误），更换凭据采集成功后会自动消除",
    "connection_failed": "设备端口连接被拒绝或不可达（可能是会话打满或网络不通）",
    "timeout": "连接或命令回显超时（设备响应过慢或管理口繁忙）",
    "host_key_changed": "设备重启/重装导致 SSH 主机密钥指纹变化，人工确认新指纹后自动消除",
    "parse_failed": "设备命令行输出格式与当前解析模板不匹配，无法提取拓扑所需字段",
    "parse_incomplete": "设备核心表未完整采集或解析不完整，触发了采集保护暂停",
    "execution_unavailable": "采集执行器或底层连接通道当时不可用",
    "failed": "该能力表未能成功采集或解析（常见于设备无对应 CLI 模板或回显异常）",
    "partial": "该能力表仅部分行解析成功，存在未识别的命令行格式或告警",
    "problems": "NETCONF 回包中部分条目字段映射异常或包含未登记枚举值",
    "comparison_mismatch": "同一能力表的 NETCONF 与 CLI 解析结果存在差异",
}


def explain(capability: str, transport: str, kind: str, detail: dict | None) -> str:
    base = KIND_EXPLANATIONS.get(kind, f"采集过程中触发状态：{kind}")
    detail = detail or {}
    warnings = detail.get("warnings")
    if isinstance(warnings, list) and warnings:
        first = str(warnings[0])
        if "unrecognized_table_line" in first:
            return f"SSH 命令回显有 {len(warnings)} 行未被当前 CLI 解析模板识别（若设备已改用 NETCONF 采集则属历史记录）"
        if "unparsed_output" in first:
            return "SSH 命令回显整体未被当前 CLI 模板匹配（通常因该系统版本未登记 CLI 模板，改走 NETCONF 后已无影响）"
        if "invalid_local_interface" in first:
            return f"LLDP 回显中存在无法规范化的本地端口名（示例：{first}）"
        return f"{base}（明细：{', '.join(str(w) for w in warnings[:3])}）"
    if capability == "node":
        return f"整节点采集受阻：{base}"
    if transport == "netconf" and detail.get("reason"):
        return f"NETCONF 映射提示：{base}（{detail.get('reason')}）"
    return base


def derive(data, reason):
    """([{capability, transport, kind, detail}], {(capability, transport) read cleanly})."""
    found, clean = [], set()
    if reason:
        found.append(
            {
                "capability": "node",
                "transport": "ssh",
                "kind": reason,
                "detail": {"platform": data.get("platform") or {}},
            }
        )
    else:
        # A clean node observation resolves prior node-level blockers (auth/timeout/host-key/parse).
        clean.add(("node", "ssh"))
        clean.add(("node", "netconf"))

    metadata = data.get("fact_metadata") or {}
    for capability, status in (data.get("capabilities") or {}).items():
        meta = metadata.get(capability) or {}
        netconf = meta.get("netconf") or {}
        if meta.get("tier") != "netconf":
            if status == "complete":
                clean.add((capability, "ssh"))
            elif status in SSH_FAULTS:
                found.append(
                    {
                        "capability": capability,
                        "transport": "ssh",
                        "kind": status,
                        "detail": {"warnings": (meta.get("warnings") or [])[:MAX_WARNINGS]},
                    }
                )
        if not netconf:
            continue
        comparison = netconf.get("comparison") or {}
        kind = netconf.get("reason") or (
            "comparison_mismatch" if comparison.get("status") == "different" else None
        )
        if kind in NOT_FAULTS:
            continue
        if kind:
            found.append(
                {"capability": capability, "transport": "netconf", "kind": kind, "detail": netconf}
            )
        elif netconf.get("status") in {"used", "compared"}:
            clean.add((capability, "netconf"))
            # Once NETCONF cleanly serves this capability, prior SSH fallback failures are stale.
            clean.add((capability, "ssh"))

    # Standard NETCONF conversion path (netconf-api standard records): clear covered tables.
    standard = data.get("standard")
    if isinstance(standard, dict) and isinstance(standard.get("records"), dict):
        failed_tables = set(standard.get("failed") or [])
        for table_name in standard["records"].keys():
            if table_name in failed_tables:
                continue
            for cap in STANDARD_TO_CAPABILITIES.get(table_name, ()):
                clean.add((cap, "netconf"))
                clean.add((cap, "ssh"))
    if not reason and data.get("complete") is True:
        clean.add(("version", "ssh"))
        clean.add(("lldp", "ssh"))
        clean.add(("interfaces", "ssh"))
    return found, clean


def _hostname(data):
    facts = data.get("facts") or {}
    for summary in (facts.get("lldp_local"), facts.get("version")):
        if isinstance(summary, dict) and summary.get("hostname"):
            return str(summary["hostname"])[:255]
    return None


def record(session, *, owner, network_id, run_id, observation_id, address, data, reason):
    """Keep this observation's issues and clear the ones it shows fixed."""
    found, clean = derive(data, reason)
    device = _hostname(data)
    at = now()
    for issue in found:
        row = session.scalar(
            select(CollectionIssue).where(
                CollectionIssue.owner_id == owner,
                CollectionIssue.network_id == network_id,
                CollectionIssue.address == address,
                CollectionIssue.capability == issue["capability"],
                CollectionIssue.transport == issue["transport"],
                CollectionIssue.kind == issue["kind"][:128],
            )
        )
        if row is None:
            row = CollectionIssue(
                id=uuid4().hex,
                owner_id=owner,
                network_id=network_id,
                address=address,
                capability=issue["capability"],
                transport=issue["transport"],
                kind=issue["kind"][:128],
                count=0,
                first_seen=at,
            )
            session.add(row)
        row.count = (row.count or 0) + 1
        row.detail, row.device = issue["detail"], device or row.device
        row.last_seen, row.last_run_id, row.last_observation_id = at, run_id, observation_id
        row.cleared_at = None
        logger.warning(
            "topology collection issue: %s (%s) %s over %s: %s (seen %d times, run %s)",
            address,
            device or "-",
            issue["capability"],
            issue["transport"],
            issue["kind"],
            row.count,
            run_id,
        )
    for capability, transport in clean:
        for row in session.scalars(
            select(CollectionIssue).where(
                CollectionIssue.owner_id == owner,
                CollectionIssue.network_id == network_id,
                CollectionIssue.address == address,
                CollectionIssue.capability == capability,
                CollectionIssue.transport == transport,
                CollectionIssue.cleared_at.is_(None),
            )
        ):
            row.cleared_at = at
            logger.info(
                "topology collection issue cleared: %s %s over %s: %s",
                address,
                capability,
                transport,
                row.kind,
            )
    return found


def reconcile_from_snapshot(session, *, owner, network_id):
    """Clear stale open issues already superseded by the network's current snapshot."""
    network = session.get(Network, network_id)
    if not network or network.owner_id != owner or not network.current_snapshot:
        return {"cleared": 0}
    snap = session.get(Snapshot, network.current_snapshot)
    if not snap:
        return {"cleared": 0}
    rows = session.execute(
        select(Observation, Target.address, Target.status, Target.reason)
        .join(Target, Target.id == Observation.target_id)
        .where(Observation.run_id == snap.run_id, Observation.attempt == Target.version)
    ).all()
    at = now()
    cleared = 0
    for obs, address, status, reason in rows:
        if status != "succeeded":
            continue
        _, clean = derive(obs.data or {}, None)
        for capability, transport in clean:
            for item in session.scalars(
                select(CollectionIssue).where(
                    CollectionIssue.owner_id == owner,
                    CollectionIssue.network_id == network_id,
                    CollectionIssue.address == address,
                    CollectionIssue.capability == capability,
                    CollectionIssue.transport == transport,
                    CollectionIssue.cleared_at.is_(None),
                )
            ):
                item.cleared_at = at
                cleared += 1
    return {"cleared": cleared}


def dismiss(session, *, owner, issue_id):
    row = session.get(CollectionIssue, issue_id)
    if not row or row.owner_id != owner:
        return None
    if row.cleared_at is None:
        row.cleared_at = now()
    return view(row)


def view(row):
    return {
        "id": row.id,
        "network_id": row.network_id,
        "address": row.address,
        "device": row.device,
        "capability": row.capability,
        "transport": row.transport,
        "kind": row.kind,
        "explanation": explain(row.capability, row.transport, row.kind, row.detail),
        "detail": row.detail,
        "count": row.count,
        "first_seen": row.first_seen.isoformat() if row.first_seen else None,
        "last_seen": row.last_seen.isoformat() if row.last_seen else None,
        "last_run_id": row.last_run_id,
        "last_observation_id": row.last_observation_id,
        "cleared_at": row.cleared_at.isoformat() if row.cleared_at else None,
    }


def listing(session, owner, *, network_id=None, include_cleared=False, limit=500):
    query = select(CollectionIssue).where(CollectionIssue.owner_id == owner)
    if network_id:
        query = query.where(CollectionIssue.network_id == network_id)
    if not include_cleared:
        query = query.where(CollectionIssue.cleared_at.is_(None))
    rows = session.scalars(query.order_by(CollectionIssue.last_seen.desc()).limit(limit))
    return [view(row) for row in rows]
