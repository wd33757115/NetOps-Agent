"""AI diagnosis logins: one platform-controlled, audited session per call.

The caller (the assistant's diagnostic workspace) decides which devices a turn may
reach; this module only logs in and runs commands through the platform session, so
every command is classified (L1/L2 run, L3/L4 never) and every step is audited.
Each full output stays for this turn (live_outputs): the result carries a bounded
excerpt, and large outputs are staged to live/ for read/grep or compare_rows.
"""

import re

from sqlalchemy import select

from src.platform.device_access import AccessContext, AccessGrant
from src.platform.device_access.command_policy import classify
from src.platform.device_access.contracts import DeviceAccessError
from src.platform.device_access.sessions import SessionBudget

from . import live_outputs, saved, service
from .models import SavedSession, now
from .sessions import write_audit

# Dynamic total excerpt pool keeps up to 8 commands comfortably inside the 24000-byte evidence cap.
MAX_COMMANDS_PER_RUN = 8
EXCERPT_BYTES = 3000
TOTAL_EXCERPT_BYTES = 15000
MIN_EXCERPT_BYTES = 1200

NOT_RUN = {
    "L3": "需要人工审批，本轮不执行",
    "L4": "不允许的命令（配置或危险操作），不执行",
}
EXCERPT_NOTE = (
    "输出较长，这里是开头部分；完整输出已保留到本轮，可用 device_access__compare_rows 按关键词查"
)
INCOMPLETE_NOTE = (
    "设备输出超过单条 2MB 采集上限或发生超时而被截断，以下仅保留已采到的前半段；"
    "切勿据此推断缺失条目不存在，建议改用带前缀/协议/接口过滤的精确命令重查。"
)
# How each platform writes a bounded probe with a source address.
PROBE_EXAMPLE = {
    "comware": "ping -a 源地址 -c 3 目标地址（选项写在目标地址之前）",
    "vrp": "ping -a 源地址 -c 3 目标地址（选项写在目标地址之前）",
    "ios": "ping 目标地址 source 源地址 repeat 3（选项写在目标地址之后）",
    "nxos": "ping 目标地址 source 源地址 count 3（选项写在目标地址之后）",
}
PLATFORM_NAMES = {"comware": "H3C Comware", "vrp": "Huawei VRP", "ios": "Cisco IOS", "nxos": "Cisco NX-OS"}
SHOW_VERBS = {"comware": "display", "vrp": "display", "ios": "show", "nxos": "show"}
REASONS = {
    "unsupported_probe_option": (
        "ping/tracert 选项不支持或位置不对，改写后可直接执行；写法：{example}"
    ),
    "unsupported_probe_target": "ping/tracert 的目标须是单个 IPv4 地址；写法：{example}",
    "unsupported_probe_source": "源地址须是 IPv4 单播地址（不接受接口名）；写法：{example}",
    "duplicate_or_missing_probe_option": "ping/tracert 选项重复或缺少取值；写法：{example}",
    "probe_budget_exceeded_or_invalid": (
        "次数、超时或包大小超出上限：次数不超过 5，超时不超过 2000 ms"
    ),
    "probe_filters_require_review": "探测命令不能加管道过滤，去掉过滤后可直接执行",
    "unknown_command_requires_review": (
        "不在只读命令库中，需要人工审批；该设备是 {name}，查看类命令用 {verb}"
    ),
    "configuration_or_mutation": "配置或变更类命令，不执行",
    "unsafe_pipe": "不允许的管道用法，去掉后重试",
    "control_operator_or_redirection": "不允许的控制符或重定向",
}

# 大表裸命令护栏：防止在大型现网设备上无过滤条件全量刷取万级路由表/BGP表/防火墙会话表
_BARE_ROUTE_RE = re.compile(
    r"^(?:display\s+ip\s+routing-table(?:\s+vpn-instance\s+\S+)?(?:\s+verbose)?|"
    r"show\s+ip\s+route(?:\s+vrf\s+\S+)?)$",
    re.IGNORECASE,
)
_BARE_BGP_RE = re.compile(
    r"^(?:display\s+bgp(?:\s+vpnv4\s+all|\s+vpn-instance\s+\S+)?\s+routing-table|"
    r"show\s+(?:ip\s+)?bgp(?:\s+vpnv4\s+all|\s+vrf\s+\S+)?)$",
    re.IGNORECASE,
)
_BARE_FW_SESSION_RE = re.compile(
    r"^(?:display\s+firewall\s+session\s+table(?:\s+verbose)?|"
    r"display\s+session\s+table(?:\s+ipv4)?(?:\s+verbose)?|"
    r"show\s+conn(?:\s+detail)?)$",
    re.IGNORECASE,
)


def large_table_guard_reason(text: str, platform: str | None) -> str | None:
    """拦截无过滤条件的大表全量命令，并给出资深网工式的精确替代查法。"""
    normalized = " ".join((text or "").strip().split())
    if not normalized or "|" in normalized:
        return None
    is_cisco = platform in {"ios", "nxos"}
    if _BARE_ROUTE_RE.match(normalized):
        alt = (
            "show ip route summary / show ip route <目标IP>"
            if is_cisco
            else "display ip routing-table statistics / display ip routing-table <目标IP> / display ip routing-table protocol ospf"
        )
        return (
            f"为保护大型现网设备，默认拦截无过滤的整张路由表查询；请先用 topology__device_tables(table='routes', q='...') "
            f"查本地结构化表，或改用精确命令：{alt}（若确认是小规模实验设备确需拉全表，可传 allow_large=true）"
        )
    if _BARE_BGP_RE.match(normalized):
        alt = (
            "show ip bgp summary / show ip bgp <目标前缀>"
            if is_cisco
            else "display bgp peer / display bgp routing-table <目标前缀>"
        )
        return (
            f"为保护大型现网设备，默认拦截无过滤的 BGP 全表查询；请改用 {alt}（确需拉全表可传 allow_large=true）"
        )
    if _BARE_FW_SESSION_RE.match(normalized):
        alt = (
            "show conn address <源/目IP>"
            if is_cisco
            else "display firewall session table source inside <源IP> destination inside <目的IP>"
        )
        return (
            f"为保护防火墙性能，默认拦截无过滤条件的会话全表查询；请务必带源/目的过滤：{alt}（确需拉全表可传 allow_large=true）"
        )
    return None


def why_not_run(platform, text, level):
    """Why a command was not sent, in words the model can act on."""
    reason = classify(text).reason
    message = REASONS.get(reason)
    if message:
        return message.format(
            example=PROBE_EXAMPLE.get(platform, "见设备手册"),
            name=PLATFORM_NAMES.get(platform) or "未识别平台",
            verb=SHOW_VERBS.get(platform, "display/show"),
        )
    return NOT_RUN.get(level, NOT_RUN["L4"]) + f"（{reason}）"


def login_for(owner, host):
    """The saved session for this host, else the default login. Secrets stay here."""
    with service.sessions() as session:
        rows = list(
            session.scalars(
                select(SavedSession)
                .where(SavedSession.owner_id == str(owner), SavedSession.host == host)
                .order_by(SavedSession.port != 22, SavedSession.username.is_(None))
            )
        )
        chosen = rows[0] if rows else None
        session_id, port = (chosen.id, chosen.port) if chosen else (None, 22)
        device_name = chosen.name if chosen else host
    username, password = saved.login(owner, session_id)
    return port, username, password, device_name


def run(owner, host, platform, commands, purpose, turn_id, *, allow_large: bool = False):
    """Log in once, run up to eight commands with large-table guard, close."""
    ref = f"diagnosis:{turn_id}:{host}"
    view = {"host": host, "platform": platform, "observed_at": now().isoformat(), "commands": []}
    planned = list(commands)

    # 先检查大表裸命令护栏；若整批全被护栏拦截则完全无需 SSH 建连
    guarded_reasons: dict[int, str] = {}
    if not allow_large:
        for idx, text in enumerate(planned):
            reason = large_table_guard_reason(text, platform)
            if reason:
                guarded_reasons[idx] = reason

    if len(guarded_reasons) == len(planned):
        view["login"] = "skipped"
        for idx, text in enumerate(planned):
            view["commands"].append(
                {
                    "command": text,
                    "status": "not_executed",
                    "reason": guarded_reasons[idx],
                }
            )
        return view

    # 根据实际待执行命令条数动态分配单条摘要字节上限，确保整包证据稳稳低于 24KB
    runnable_count = max(1, len(planned) - len(guarded_reasons))
    per_cmd_excerpt = min(EXCERPT_BYTES, max(MIN_EXCERPT_BYTES, TOTAL_EXCERPT_BYTES // runnable_count))

    guard = service._guard(owner, "账号不能执行诊断登录")
    try:
        guard()
        port, username, password, device_name = login_for(owner, host)
        access = service.access(ref, host, port, username, password, device_name=device_name)
        handle = access.open_session(
            AccessContext(
                owner, service.APP_ID, (AccessGrant(ref, ref, action="device.session"),), turn_id
            ),
            ref,
            platform=platform,
            purpose=purpose,
            budget=SessionBudget(
                total_seconds=90,
                idle_seconds=30,
                max_commands=MAX_COMMANDS_PER_RUN,
                max_probes=5,
            ),
            audit=write_audit,
            should_continue=guard,
        )
    except DeviceAccessError as exc:
        view.update(
            login="failed",
            failure_code=exc.failure_code,
            notice="登录失败，不自动重试；请在 SSH 终端检查该设备的会话或默认用户名密码。",
        )
        return view
    view["login"] = "succeeded"
    try:
        for idx, text in enumerate(planned):
            if idx in guarded_reasons:
                view["commands"].append(
                    {
                        "command": text,
                        "status": "not_executed",
                        "reason": guarded_reasons[idx],
                    }
                )
                continue
            try:
                result = handle.run(text, read_timeout=25)
            except DeviceAccessError as exc:
                view["commands"].append(
                    {"command": text, "status": "failed", "failure_code": exc.failure_code}
                )
                break
            item = {
                "command": text,
                "normalized_command": result.normalized_command,
                "policy_level": result.policy_level,
                "status": result.execution_status,
                "evidence_ref": result.evidence_ref,
            }
            if result.policy_level not in {"L1", "L2"}:
                item.update(
                    status="not_executed",
                    reason=why_not_run(platform, text, result.policy_level),
                )
            else:
                raw_bytes = result.output.encode()
                truncated = len(raw_bytes) > per_cmd_excerpt or not result.output_complete
                item.update(
                    output=raw_bytes[:per_cmd_excerpt].decode(errors="ignore"),
                    output_truncated=truncated,
                    output_complete=result.output_complete,
                    failure_code=result.failure_code,
                )
                # 即使超 2MB 上限截断也保留已采到的内容供 live/ 落盘与 grep，不再白白丢弃
                if result.output and result.failure_code is None:
                    live_outputs.keep(turn_id, host, text, result.output, result.finished_at)
                    if not result.output_complete:
                        item["note"] = INCOMPLETE_NOTE
                    elif truncated:
                        item["note"] = EXCERPT_NOTE
            view["commands"].append(item)
            if result.execution_status == "failed":
                break
    finally:
        handle.close()
    return view
