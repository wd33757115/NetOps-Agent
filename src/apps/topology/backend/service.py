"""Durable discovery with explicit human retry and fenced target execution."""

import hashlib
import ipaddress
import json
import logging
import os
from dataclasses import asdict, replace
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy import delete, func, select, update
from sqlalchemy.exc import IntegrityError

from src.apps.device_access.backend.host_keys import HostKeyStore
from src.platform.clock import beijing
from src.platform.device_access import AccessContext, AccessGrant, BatchRequest, DeviceAccessService
from src.platform.device_access.contracts import (
    ConnectionProfile,
    DeviceAccessError,
)
from src.platform.device_access.contracts import (
    Target as AccessTarget,
)
from src.platform.device_access.drivers.paramiko_driver import ParamikoDriver
from src.platform.device_access.security import CredentialStore

from . import issues, logins, storage
from .cache import SNAPSHOT_CACHE, CompiledSnapshot
from .collectors.collect import collect_node, command_allowlist, scope_base, scoped_command
from .collectors.families import discovery_families
from .collectors.identify import TopologyDiscoveryPlan as DiscoveryPlan
from .collectors.tiers.common import valid_mac
from .logins import DOMAIN
from .model.builder import build_topology_layers, device_node_ids
from .model.standard_tables import builder_rows
from .model.l2_forwarding import analyse as analyse_l2_forwarding
from .model.manual_overlay import annotate_locate, annotate_trace, overlay_graph
from .model.path import locate_with_exits as locate_in
from .model.path import trace as trace_in
from .model.protocols import adjacencies as protocol_adjacencies
from .model.route_table import route_tables, standard_records
from .model.route_table import routes as tree_routes
from .model.services import project_services
from .model.snapshot_state import enrich_snapshot_state
from .model.view import canvas
from .models import (
    Alias,
    Link,
    ManualNode,
    Network,
    Node,
    Observation,
    Resolution,
    Run,
    Snapshot,
    Target,
    TerminationPoint,
    now,
)
from .normalize import diff, parse, rfc8345
from .repository import owned, sessions

APP_ID = "topology"
MODEL_PROFILE = "rfc8345+simap-yang-03:l2-l3:scoped-v2"
ACTIVE = ("queued", "running", "waiting_for_input")
# Tables a path checks a packet against: only a complete one says what is not there.
POLICY_FACTS = frozenset(
    {
        "pbr_bindings",
        "pbr_rules",
        "nat_bindings",
        "nat_rules",
        "acl_rules",
        "acl_bindings",
        "security_zones",
        "security_policies",
    }
)
TOPOLOGY_FACTS = (
    "version",
    "lldp_local",
    "lldp",
    "interfaces",
    "ip",
    "arp",
    "mac",
    "vlan",
    "trunk",
    "switchport",
    "lag",
    "stp",
    "vrrp",
    "routes",
    "ospf_interfaces",
    "ospf_process",
    "ospf_neighbors",
    "bgp_peers",
    "vrfs",
    "vrf_detail",
    "bgp_vpnv4",
    "bgp_evpn",
    "ldp_peers",
    "mpls_lfib",
    "evpn_instances",
    "evpn_peers",
    "vxlan_vnis",
    "tunnel_interfaces",
    "evpn_mac",
    "pbr_bindings",
    "pbr_rules",
    "nat_bindings",
    "acl_rules",
    "acl_bindings",
    "security_zones",
    "security_policies",
    "nat_rules",
)
NODE_BUDGET_SECONDS = 240
# A lease outlives the node budget, so a live collection is never reclaimed mid-way.
LEASE_SECONDS = NODE_BUDGET_SECONDS + 60
DEFAULT_DISCOVERY_CONCURRENCY = 16
DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024 * 1024  # 32 MB for core routing/MAC/ARP/security tables
DEFAULT_CANVAS_MAX_ENDPOINTS = 200
LIVE_GRAPH_TARGET_LIMIT = 50
logger = logging.getLogger(__name__)


def _discovery_concurrency() -> int:
    raw = os.environ.get("NETOPS_TOPOLOGY_CONCURRENCY", str(DEFAULT_DISCOVERY_CONCURRENCY)).strip()
    try:
        return max(1, min(64, int(raw)))
    except ValueError:
        return DEFAULT_DISCOVERY_CONCURRENCY


def _max_output_bytes() -> int:
    raw = os.environ.get("NETOPS_TOPOLOGY_MAX_OUTPUT_BYTES", str(DEFAULT_MAX_OUTPUT_BYTES)).strip()
    try:
        return max(4 * 1024 * 1024, int(raw))
    except ValueError:
        return DEFAULT_MAX_OUTPUT_BYTES


def _canvas_max_endpoints() -> int:
    raw = os.environ.get(
        "NETOPS_TOPOLOGY_CANVAS_MAX_ENDPOINTS", str(DEFAULT_CANVAS_MAX_ENDPOINTS)
    ).strip()
    try:
        return max(0, int(raw))
    except ValueError:
        return DEFAULT_CANVAS_MAX_ENDPOINTS


def _canvas_graph(graph: dict) -> dict:
    """Slim projection for browser canvas views: drops heavy internal SIMAP/state trees and
    omits massive host endpoint floods (>200 endpoints) so 1,000+ device maps stay fast."""
    nodes = graph.get("nodes") or []
    links = graph.get("links") or []
    limit = _canvas_max_endpoints()
    endpoints = [n for n in nodes if n.get("identity_status") == "endpoint"]
    omitted = 0
    if limit > 0 and len(endpoints) > limit:
        omitted_ids = {n["id"] for n in endpoints}
        omitted = len(omitted_ids)
        nodes = [n for n in nodes if n["id"] not in omitted_ids]
        links = [
            l
            for l in links
            if l.get("source") not in omitted_ids and l.get("target") not in omitted_ids
        ]
    slim = {
        "network_id": graph.get("network_id"),
        "model_profile": graph.get("model_profile") or MODEL_PROFILE,
        "nodes": nodes,
        "links": links,
    }
    if "coverage" in graph:
        slim["coverage"] = graph["coverage"]
    if omitted:
        slim["endpoints_omitted"] = omitted
    if graph.get("in_progress"):
        slim["in_progress"] = True
    return slim


def signature(value):
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, ensure_ascii=False).encode()
    ).hexdigest()


def scope(address, networks):
    return any(ipaddress.ip_address(address) in ipaddress.ip_network(cidr) for cidr in networks)


def dispatch(run_id):
    from .tasks import execute

    try:
        execute.apply_async(args=[run_id], queue="app.topology")
    except Exception:
        logger.warning(
            "topology queue unavailable; reconciler will dispatch committed run %s", run_id
        )


def dispatch_fanout(run_id):
    """Dispatch up to per-run concurrency slots so 1,000+ device runs execute in parallel."""
    with sessions() as session:
        rows = session.execute(
            select(Target.status, func.count())
            .where(Target.run_id == run_id, Target.status.in_(("queued", "running")))
            .group_by(Target.status)
        ).all()
    counts = dict(rows)
    queued = int(counts.get("queued", 0))
    running = int(counts.get("running", 0))
    slots = min(queued, max(0, _discovery_concurrency() - running))
    for _ in range(slots):
        dispatch(run_id)
    return slots


def release_credentials(run_id):
    """Revoke after commit. Redis TTL is the fail-safe if revocation is unavailable."""
    with sessions() as session:
        run = session.get(Run, run_id)
        if not run or run.status in ACTIVE:
            return
        refs = set(session.scalars(select(Target.credential_ref).where(Target.run_id == run_id)))
        refs.add(run.settings.get("credential_ref"))
    refs.discard(None)
    if refs:
        try:
            store = CredentialStore()
            for ref in refs:
                store.revoke(ref)
        except Exception:
            logger.warning("topology credential revocation deferred to TTL for run %s", run_id)


def _new_run(session, owner, body, settings, mode):
    digest = signature({"mode": mode, **settings})
    existing = session.scalar(
        select(Run).where(Run.owner_id == owner, Run.request_id == body.request_id)
    )
    if existing:
        if existing.input_hash != digest:
            raise HTTPException(409, "请求编号已用于不同任务")
        return existing, False
    if body.network_id:
        network = session.scalar(
            select(Network)
            .where(Network.id == body.network_id, Network.owner_id == owner)
            .with_for_update()
        )
        if not network:
            raise HTTPException(404, "网络不存在")
        if network.active_run:
            raise HTTPException(409, "该网络已有未结束任务")
    else:
        network = Network(id=uuid4().hex, owner_id=owner, name=body.name, domain=DOMAIN)
        session.add(network)
        session.flush()
        _activate_if_none(session, owner, network)
    run = Run(
        id=uuid4().hex,
        network_id=network.id,
        owner_id=owner,
        request_id=body.request_id,
        input_hash=digest,
        settings={**settings, "mode": mode},
        status="queued",
    )
    session.add(run)
    session.flush()
    network.active_run = run.id
    return run, True


def submit(owner, body):
    settings = body.model_dump(exclude={"credentials", "request_id"})
    if len(body.seeds) > body.max_targets or any(
        not scope(ip, body.allowed_cidrs) for ip in body.seeds
    ):
        raise HTTPException(422, "种子须在允许网段内，且数量不得超过节点上限")
    if body.credentials is None and not logins.has_default(owner):
        raise HTTPException(422, "请填写本次用户名和密码，或先保存默认用户名密码")
    ref = None
    try:
        with sessions() as session:
            run, created = _new_run(session, owner, body, settings, "ssh")
            run_id = run.id
            if created:
                if body.credentials is not None:
                    # Every node of this run, new neighbours included, uses this login.
                    ref = logins.put(owner, body.allowed_cidrs, body.credentials)
                # The reference, never a secret, is the only credential value persisted/queued.
                run.settings = {**run.settings, "credential_ref": ref}
                for address in body.seeds:
                    session.add(
                        Target(
                            id=uuid4().hex,
                            run_id=run.id,
                            target_key=f"{DOMAIN}|{address}|{body.port}",
                            address=address,
                            depth=0,
                            status="queued",
                        )
                    )
    except Exception:
        if ref:
            CredentialStore().revoke(ref)
        raise
    dispatch_fanout(run_id)
    return read(owner, run_id)


def _observations(session, run_id):
    # Only the current attempt can prove current adjacency. Older structure may
    # be retained from an authorized snapshot, explicitly marked historical.
    return [o for o in _all_observations(session, run_id) if o["data"].get("complete")]


def _all_observations(session, run_id):
    """Latest attempt per address in this run, even when LLDP failed.

    A usable interface observation is independent of adjacency discovery. Never
    borrow the previous attempt's UP state when the latest attempt is unusable.
    """
    rows = session.execute(
        select(Observation, Target.address)
        .join(Target, Target.id == Observation.target_id)
        .where(Observation.run_id == run_id, Observation.attempt == Target.version)
        .order_by(Observation.attempt, Observation.received_at, Observation.id)
    ).all()
    latest = {}
    for row, address in rows:
        latest[address] = {
            "id": row.id,
            "address": address,
            "data": row.data,
            "observed_at": row.observed_at.isoformat(),
        }
    return list(latest.values())


def _state_inputs(session, run_id):
    targets = session.scalars(select(Target).where(Target.run_id == run_id)).all()
    return _all_observations(session, run_id), [
        {"address": t.address, "status": t.status, "reason": t.reason} for t in targets
    ]


def _facts(data):
    """Builder input for one observation; LLDP-only observations become lldp records."""
    platform = data.get("platform") or {}
    if "facts" in data:
        facts = dict(data["facts"])
    else:
        facts = {
            "lldp": [
                {
                    "local_if": n["local_port"],
                    # Same normalisation as the generic parser, so one device stays one node.
                    "remote_chassis_id": valid_mac(n["chassis_id"]) or n["chassis_id"],
                    "remote_chassis_subtype": n.get("chassis_subtype"),
                    "remote_port_id": n["remote_port"],
                    "remote_port_subtype": n.get("port_subtype"),
                    "remote_sysname": n.get("name"),
                    "remote_mgmt_addresses": n.get("addresses", []),
                }
                for n in data.get("neighbors", [])
            ]
        }
    identity = platform.get("identity") or {}
    # Typed facts keep their existing list schema. Explicit transport truncation
    # is carried separately and cannot establish current modeling inputs.
    metadata = data.get("fact_metadata", {})
    if isinstance(metadata, dict):
        for cap in TOPOLOGY_FACTS:
            details = metadata.get(cap, {})
            warnings = details.get("warnings", []) if isinstance(details, dict) else []
            if cap == "lldp_local" and any(
                isinstance(warning, str)
                and warning.rsplit(":", 1)[-1] == "conflicting_local_identity"
                for warning in warnings
            ):
                # The parser retains the last conflicting value for diagnostics,
                # not as a chassis identity eligible for device merging.
                facts.pop(cap, None)
                continue
            if isinstance(details, dict) and "collection_incomplete" in details.get("warnings", []):
                if cap in {"trunk", "switchport", "ospf_interfaces", "ospf_process"}:
                    # Keep an explicit structural veto. Erasing the summary
                    # could let another partial capability infer missing state.
                    facts[cap] = {"invalid_structure": True}
                    continue
                facts.pop(cap, None)
                if cap == "vlan":
                    facts.pop("vlan_members", None)
    capabilities = data.get("capabilities", {})
    if (
        isinstance(capabilities, dict)
        and "lldp_local" in capabilities
        and capabilities["lldp_local"] != "complete"
    ):
        facts.pop("lldp_local", None)
    # Historical observations without capability metadata remain compatible;
    # explicit conflicts and truncation above still veto their local identity.
    # Observations from the manual LLDP-only plan or offline import name only the
    # discovery profile.
    facts["platform"] = identity.get("os_family") or discovery_families().get(
        platform.get("profile_id"), ""
    )
    if isinstance(data.get("standard"), dict) and isinstance(
        data["standard"].get("records"), dict
    ):
        # The device's NETCONF tables as standard records: its trees are built from them,
        # and the builder's interface, address, neighbour and LLDP rows from those trees.
        facts["standard"] = data["standard"]
        facts.update(builder_rows(data["standard"]["records"], facts["platform"]))
    return facts


def _graph(session, run):
    """The run's own observations as SIMAP L2/L3, plus a canvas view and coverage."""
    network = session.get(Network, run.network_id)
    observations = _observations(session, run.id)
    base = f"urn:netops:topology:{network.id}:"
    devices = {o["address"]: _facts(o["data"]) for o in observations}
    tree, links_evidence, protocols, overlay_gaps = build_topology_layers(devices, base)
    ids = device_node_ids(devices, base)
    l2_forwarding = analyse_l2_forwarding(devices, tree, base, ids=ids)
    collected = {
        ids[o["address"]]: {
            "address": o["address"],
            "evidence_id": o["id"],
            "observed_at": o["observed_at"],
        }
        for o in observations
    }
    previous = session.get(Snapshot, network.current_snapshot) if network.current_snapshot else None
    prior = None
    if previous and previous.network_id == network.id and previous.run_id != run.id:
        prior = {
            "snapshot_id": previous.id,
            "graph": previous.graph,
            "created_at": previous.created_at.isoformat(),
        }
    all_observations, state_targets = _state_inputs(session, run.id)
    tree, state = enrich_snapshot_state(tree, collected, all_observations, state_targets, prior)
    nodes, links = canvas(tree, links_evidence, collected, base, state)
    graph = {
        "network_id": network.id,
        "model_profile": MODEL_PROFILE,
        "nodes": nodes,
        "links": links,
        "simap": tree,
        "evidence": links_evidence,
        "state": state,
        "protocols": {"ospf": protocols, "adjacencies": protocol_adjacencies(devices)},
        "overlay": {"gaps": overlay_gaps},
        "l2_forwarding": l2_forwarding,
    }
    targets = session.scalars(select(Target).where(Target.run_id == run.id)).all()
    addresses = {target.address: target for target in targets}
    unexplored = []
    for observation in observations:
        for neighbor in observation["data"]["neighbors"]:
            if not neighbor["addresses"]:
                unexplored.append(
                    {"chassis_id": neighbor["chassis_id"], "reason": "no_management_address"}
                )
            for address in neighbor["addresses"]:
                if address in addresses or run.settings["mode"] != "ssh":
                    continue
                reason = "target_budget"
                if not scope(address, run.settings["allowed_cidrs"]):
                    reason = "outside_task_scope"
                elif addresses[observation["address"]].depth >= run.settings["max_depth"]:
                    reason = "depth_budget"
                unexplored.append({"address": address, "reason": reason})
    graph["coverage"] = {
        "mode": run.settings["mode"],
        "seed_profile_id": run.settings["profile_id"],
        "platform_selection": "per_target",
        "targets": [
            {"address": t.address, "status": t.status, "reason": t.reason, "depth": t.depth}
            for t in targets
        ],
        "unexplored": unexplored,
        "observed_from": min((o["observed_at"] for o in observations), default=None),
        "observed_to": max((o["observed_at"] for o in observations), default=None),
    }
    return graph


def _finish(session, run, status=None):
    targets = session.scalars(select(Target).where(Target.run_id == run.id)).all()
    if status is None:
        if any(t.status in {"queued", "running"} for t in targets):
            run.status = "running"
            return
        if any(t.status == "waiting_for_input" for t in targets):
            run.status = "waiting_for_input"
            return
        status = "partial" if any(t.status != "succeeded" for t in targets) else "completed"
    graph = _graph(session, run)
    snap = Snapshot(id=uuid4().hex, network_id=run.network_id, run_id=run.id, graph=graph)
    session.add(snap)
    # The old projection tables have no reader; the snapshot holds the model.
    for model in (Link, TerminationPoint, Alias, Node):
        session.execute(delete(model).where(model.network_id == run.network_id))
    network = session.get(Network, run.network_id)
    network.current_snapshot, network.active_run = snap.id, None
    run.status, run.finished_at = status, now()


def _latest_target_meta(session, run_id, target_ids):
    """Fetch latest observation id & platform for many targets in one query (no N+1)."""
    if not target_ids:
        return {}
    rows = session.execute(
        select(Observation.target_id, Observation.id, Observation.attempt, Observation.data)
        .where(Observation.run_id == run_id, Observation.target_id.in_(target_ids))
        .order_by(Observation.attempt.asc(), Observation.received_at.asc(), Observation.id.asc())
    ).all()
    latest = {}
    for target_id, obs_id, _, data in rows:
        latest[target_id] = {
            "evidence_id": obs_id,
            "platform": (data.get("platform") if isinstance(data, dict) else None),
        }
    return latest


def _target_summary(targets):
    counts = {
        "total": len(targets),
        "succeeded": 0,
        "waiting_for_input": 0,
        "running": 0,
        "queued": 0,
        "skipped": 0,
        "cancelled": 0,
        "failed": 0,
    }
    for t in targets:
        counts[t.status] = counts.get(t.status, 0) + 1
    return counts


def _serialize_targets(session, run_id, targets):
    meta = _latest_target_meta(session, run_id, [t.id for t in targets])
    return [
        {
            "id": t.id,
            "address": t.address,
            "depth": t.depth,
            "status": t.status,
            "reason": t.reason,
            "version": t.version,
            "platform": meta.get(t.id, {}).get("platform"),
            "evidence_id": meta.get(t.id, {}).get("evidence_id"),
        }
        for t in targets
    ]


def read(owner, run_id, *, view="full"):
    with sessions() as session:
        run = owned(session, Run, run_id, owner)
        targets = session.scalars(
            select(Target).where(Target.run_id == run_id).order_by(Target.depth, Target.address)
        ).all()
        snap = session.scalar(select(Snapshot).where(Snapshot.run_id == run_id))
        summary = _target_summary(targets)
        # Keep the inline payload bounded for 1000+ device runs; full list uses /runs/{id}/targets.
        inline_limit = 200
        if len(targets) > inline_limit:
            waiting = [t for t in targets if t.status == "waiting_for_input"]
            others = [t for t in targets if t.status != "waiting_for_input"]
            inline = (waiting + others)[:inline_limit]
            truncated = True
        else:
            inline = targets
            truncated = False
        if (
            view == "canvas"
            and snap is None
            and run.status in ("queued", "running")
            and len(targets) > LIVE_GRAPH_TARGET_LIMIT
        ):
            # Avoid recomputing full SIMAP/L2 graphs on every 3-5s poll during large runs.
            graph = {
                "network_id": run.network_id,
                "model_profile": MODEL_PROFILE,
                "nodes": [],
                "links": [],
                "in_progress": True,
            }
        else:
            raw_graph = overlay_graph(
                snap.graph if snap else _graph(session, run),
                _manual_nodes_for_network(session, run.network_id),
                f"urn:netops:topology:{run.network_id}:",
            )
            graph = _canvas_graph(raw_graph) if view == "canvas" else raw_graph
        return {
            "id": run.id,
            "network_id": run.network_id,
            "status": run.status,
            "created_at": run.created_at.isoformat(),
            "mode": run.settings["mode"],
            "port": run.settings.get("port"),
            "snapshot_id": snap.id if snap else None,
            "targets_total": len(targets),
            "targets_truncated": truncated,
            "target_summary": summary,
            "targets": _serialize_targets(session, run_id, inline),
            "graph": graph,
        }


def run_targets(owner, run_id, *, status=None, q=None, depth=None, offset=0, limit=50):
    """Server-side filtered & paginated targets for 1000+ device runs."""
    with sessions() as session:
        owned(session, Run, run_id, owner)
        all_targets = session.scalars(
            select(Target).where(Target.run_id == run_id).order_by(Target.depth, Target.address)
        ).all()
        summary = _target_summary(all_targets)
        filtered = all_targets
        if status and status != "all":
            filtered = [t for t in filtered if t.status == status]
        if depth is not None:
            filtered = [t for t in filtered if t.depth == depth]
        if q and q.strip():
            needle = q.strip().casefold()
            filtered = [
                t
                for t in filtered
                if needle in (t.address or "").casefold()
                or needle in (t.reason or "").casefold()
                or needle in (t.status or "").casefold()
            ]
        total = len(filtered)
        page = filtered[offset : offset + limit]
        return {
            "run_id": run_id,
            "total": total,
            "offset": offset,
            "limit": limit,
            "summary": summary,
            "items": _serialize_targets(session, run_id, page),
        }


def batch_resolve(owner, run_id, body):
    """Batch retry or skip waiting targets so 1000-node runs never require one-by-one modals."""
    ref = None
    try:
        with sessions() as session:
            run = session.scalar(
                select(Run).where(Run.id == run_id, Run.owner_id == owner).with_for_update()
            )
            if not run:
                raise HTTPException(404, "任务不存在")
            if run.status not in ACTIVE:
                raise HTTPException(409, "任务已结束，无法批量处理")
            waiting = session.scalars(
                select(Target).where(Target.run_id == run_id, Target.status == "waiting_for_input")
            ).all()
            if body.target_ids is not None:
                wanted = set(body.target_ids)
                selected = [t for t in waiting if t.id in wanted]
            elif body.reason:
                selected = [t for t in waiting if t.reason == body.reason]
            else:
                selected = waiting
            if not selected:
                return {"resolved": 0, "run": read(owner, run_id)}
            if body.action == "retry" and body.credentials:
                ref = logins.put(owner, [t.address for t in selected], body.credentials)
            for target in selected:
                if body.action == "retry":
                    if ref:
                        target.credential_ref = ref
                    if body.profile_id is not None:
                        run.settings = {
                            **run.settings,
                            "target_profiles": {
                                **run.settings.get("target_profiles", {}),
                                target.id: body.profile_id,
                            },
                        }
                    target.status, target.reason = "queued", None
                else:
                    target.status, target.reason = "skipped", "human_skipped"
                target.version += 1
            _finish(session, run)
            resolved = len(selected)
    except Exception:
        if ref:
            CredentialStore().revoke(ref)
        raise
    dispatch_fanout(run_id)
    release_credentials(run_id)
    return {"resolved": resolved, "run": read(owner, run_id)}


def target_platform(session, target):
    observation = session.scalar(
        select(Observation)
        .where(Observation.target_id == target.id)
        .order_by(Observation.attempt.desc())
        .limit(1)
    )
    return observation.data.get("platform") if observation else None


def networks(owner):
    with sessions() as session:
        return [
            {
                "id": n.id,
                "name": n.name,
                "active_run": n.active_run,
                "current_snapshot": n.current_snapshot,
                "active": n.active,
            }
            for n in session.scalars(
                select(Network)
                .where(Network.owner_id == owner)
                .order_by(Network.created_at.desc())
                .limit(200)
            )
        ]


def runs(owner, network_id):
    with sessions() as session:
        owned(session, Network, network_id, owner)
        return [
            {
                "id": r.id,
                "status": r.status,
                "created_at": r.created_at.isoformat(),
                "snapshot_id": session.scalar(select(Snapshot.id).where(Snapshot.run_id == r.id)),
            }
            for r in session.scalars(
                select(Run)
                .where(Run.network_id == network_id)
                .order_by(Run.created_at.desc())
                .limit(100)
            )
        ]


def _serialize_manual_node(row: ManualNode) -> dict:
    return {
        "id": row.id,
        "network_id": row.network_id,
        "name": row.name,
        "role": row.role,
        "vendor": row.vendor,
        "model": row.model,
        "access_mode": row.access_mode,
        "deploy_mode": row.deploy_mode,
        "management_ip": row.management_ip,
        "mgmt_url": row.mgmt_url,
        "addresses": list(row.addresses or []),
        "vips": list(row.vips or []),
        "connections": list(row.connections or []),
        "notes": row.notes,
        "created_at": row.created_at.isoformat() if row.created_at else None,
        "updated_at": row.updated_at.isoformat() if row.updated_at else None,
    }


def _manual_nodes_for_network(session, network_id: str) -> list[dict]:
    rows = session.scalars(
        select(ManualNode)
        .where(ManualNode.network_id == network_id)
        .order_by(ManualNode.created_at.asc(), ManualNode.id.asc())
    ).all()
    return [_serialize_manual_node(r) for r in rows]


def list_manual_nodes(owner, network_id):
    with sessions() as session:
        owned(session, Network, network_id, owner)
        return _manual_nodes_for_network(session, network_id)


def create_manual_node(owner, network_id, body):
    ts = now()
    with sessions() as session:
        owned(session, Network, network_id, owner)
        row = ManualNode(
            id=uuid4().hex,
            network_id=network_id,
            owner_id=owner,
            name=body.name,
            role=body.role,
            vendor=body.vendor or None,
            model=body.model or None,
            access_mode=body.access_mode,
            deploy_mode=body.deploy_mode,
            management_ip=body.management_ip,
            mgmt_url=body.mgmt_url,
            addresses=list(body.addresses),
            vips=[v.model_dump() for v in body.vips],
            connections=[c.model_dump() for c in body.connections],
            notes=body.notes or None,
            created_at=ts,
            updated_at=ts,
        )
        session.add(row)
        session.flush()
        result = _serialize_manual_node(row)
    SNAPSHOT_CACHE.invalidate_network(network_id)
    return result


def update_manual_node(owner, network_id, manual_id, body):
    with sessions() as session:
        owned(session, Network, network_id, owner)
        row = session.scalar(
            select(ManualNode).where(
                ManualNode.id == manual_id,
                ManualNode.network_id == network_id,
                ManualNode.owner_id == owner,
            )
        )
        if not row:
            raise HTTPException(404, "人工节点不存在")
        row.name = body.name
        row.role = body.role
        row.vendor = body.vendor or None
        row.model = body.model or None
        row.access_mode = body.access_mode
        row.deploy_mode = body.deploy_mode
        row.management_ip = body.management_ip
        row.mgmt_url = body.mgmt_url
        row.addresses = list(body.addresses)
        row.vips = [v.model_dump() for v in body.vips]
        row.connections = [c.model_dump() for c in body.connections]
        row.notes = body.notes or None
        row.updated_at = now()
        session.flush()
        result = _serialize_manual_node(row)
    SNAPSHOT_CACHE.invalidate_network(network_id)
    return result


def delete_manual_node(owner, network_id, manual_id):
    with sessions() as session:
        owned(session, Network, network_id, owner)
        row = session.scalar(
            select(ManualNode).where(
                ManualNode.id == manual_id,
                ManualNode.network_id == network_id,
                ManualNode.owner_id == owner,
            )
        )
        if not row:
            raise HTTPException(404, "人工节点不存在")
        session.delete(row)
        session.flush()
    SNAPSHOT_CACHE.invalidate_network(network_id)
    return {"deleted": True, "id": manual_id}


def snapshot(owner, snapshot_id, *, view="full"):
    with sessions() as session:
        row = session.get(Snapshot, snapshot_id)
        if not row:
            raise HTTPException(404, "快照不存在")
        owned(session, Network, row.network_id, owner)
        graph = overlay_graph(
            row.graph,
            _manual_nodes_for_network(session, row.network_id),
            f"urn:netops:topology:{row.network_id}:",
        )
        return _canvas_graph(graph) if view == "canvas" else graph


def snapshot_state(owner, snapshot_id):
    """Independent partial RFC 8343 trees associated with one immutable snapshot.

    Older snapshots are projected from their own observations on read; they are
    never rewritten and never use the current FactRepository or another run.
    """
    with sessions() as session:
        row = session.get(Snapshot, snapshot_id)
        if not row:
            raise HTTPException(404, "快照不存在")
        owned(session, Network, row.network_id, owner)
        state = row.graph.get("state")
        if state is None:
            if "simap" not in row.graph:
                raise HTTPException(422, "该快照格式较旧，请重新发现后查看接口状态")
            collected = {
                node["id"]: {
                    key: node[key]
                    for key in ("address", "evidence_id", "observed_at")
                    if key in node
                }
                for node in row.graph.get("nodes", [])
                if node.get("identity_status") == "collected" and node.get("address")
            }
            observations, targets = _state_inputs(session, row.run_id)
            _, state = enrich_snapshot_state(row.graph["simap"], collected, observations, targets)
        return {"network_id": row.network_id, "snapshot_id": row.id, **state}


def device_model(owner, snapshot_id, address):
    """One observed device's independent native trees and completeness diagnostics."""
    state = snapshot_state(owner, snapshot_id)
    devices = [d for d in state["devices"] if d["address"] == address]
    if len(devices) != 1:
        raise HTTPException(404, "该快照没有此设备的观测")
    return {"network_id": state["network_id"], "snapshot_id": snapshot_id, **devices[0]}


def _hidden_facts():
    """Fact tables left out of analysis (NETOPS_TOPOLOGY_HIDE_FACTS, comma-separated): an
    evaluation control that answers as if they had not been collected. Unset by default."""
    names = os.environ.get("NETOPS_TOPOLOGY_HIDE_FACTS", "")
    return frozenset(name.strip() for name in names.split(",") if name.strip())


def snapshot_cache_stats():
    """Diagnostics for the in-memory LRU cache of compiled snapshot analysis models."""
    return SNAPSHOT_CACHE.stats()


def clear_snapshot_cache(snapshot_id=None):
    """Drop cached compiled snapshots (all when ``snapshot_id`` is None)."""
    if snapshot_id is None:
        SNAPSHOT_CACHE.clear()
        return None
    return SNAPSHOT_CACHE.invalidate(snapshot_id)


def _compiled_snapshot(session, snap, *, require_simap=True):
    """Load or reuse the immutable snapshot's parsed facts and compiled analysis indexes."""
    if require_simap and "simap" not in snap.graph:
        raise HTTPException(422, "该快照格式较旧，不支持定位与路径计算，请重新发现")
    hidden = _hidden_facts()
    key = (snap.id, snap.run_id, hidden)

    def _load():
        network = session.get(Network, snap.network_id)
        observations = _observations(session, snap.run_id)
        devices = {
            o["address"]: {
                name: value for name, value in _facts(o["data"]).items() if name not in hidden
            }
            for o in observations
        }
        observed = {
            o["address"]: {"evidence_id": o["id"], "observed_at": o["observed_at"]}
            for o in observations
        }
        device_meta = {}
        for o in observations:
            platform = o["data"].get("platform") or {}
            identity = platform.get("identity") or {}
            device_meta[o["address"]] = {
                "evidence_id": o["id"],
                "observed_at": o["observed_at"],
                "platform": {
                    "profile_id": platform.get("profile_id"),
                    "vendor": identity.get("vendor"),
                    "model": identity.get("model"),
                    "os_family": identity.get("os_family"),
                    "software_version": identity.get("software_version"),
                },
                "capabilities": o["data"].get("capabilities") or {},
            }
        return CompiledSnapshot(
            snapshot_id=snap.id,
            run_id=snap.run_id,
            network_id=snap.network_id,
            network_name=network.name if network else "",
            base=f"urn:netops:topology:{snap.network_id}:",
            snapshot_model_profile=snap.graph.get("model_profile"),
            hidden=hidden,
            devices=devices,
            observed=observed,
            device_meta=device_meta,
            manual_nodes=_manual_nodes_for_network(session, snap.network_id),
        )

    return SNAPSHOT_CACHE.get_or_load(key, _load)


def _analyse(session, snap, question, *args, **options):
    """Answer one read-only question over the snapshot's cached compiled models."""
    compiled = _compiled_snapshot(session, snap, require_simap=True)
    try:
        if question is locate_in:
            result = locate_in(
                compiled.devices,
                compiled.base,
                *args,
                compiled.observed,
                locator=compiled.get_locator(),
                tracer=compiled.get_tracer(),
                **options,
            )
            result = annotate_locate(result, compiled.manual_nodes, compiled.base)
        elif question is trace_in:
            result = trace_in(
                compiled.devices,
                compiled.base,
                *args,
                compiled.observed,
                tracer=compiled.get_tracer(),
                **options,
            )
            result = annotate_trace(result, compiled.manual_nodes, compiled.base)
        elif question is _services:
            result = compiled.get_services()
        else:
            result = question(
                compiled.devices, compiled.base, *args, compiled.observed, **options
            )
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None
    return {
        "network_id": compiled.network_id,
        "network": compiled.network_name,
        "snapshot_id": compiled.snapshot_id,
        "snapshot_model_profile": compiled.snapshot_model_profile,
        "analysis_profile": MODEL_PROFILE,
        **result,
    }


def _locate(session, snap, query):
    return _analyse(session, snap, locate_in, query)


def locate(owner, snapshot_id, query):
    """Where an IP or MAC attaches in one snapshot, with its gateways and evidence."""
    with sessions() as session:
        snap = session.get(Snapshot, snapshot_id)
        if not snap:
            raise HTTPException(404, "快照不存在")
        owned(session, Network, snap.network_id, owner)
        return _locate(session, snap, query)


NO_ACTIVE = "当前没有活跃拓扑：请在网络拓扑 App 中把要查询的网络设为活跃拓扑"


def _activate_if_none(session, owner, network):
    """An owner's first network becomes the active topology; a later one does not."""
    if session.scalar(select(Network.id).where(Network.owner_id == owner, Network.active)):
        return
    try:
        with session.begin_nested():
            network.active = True
            session.flush()
    except IntegrityError:
        network.active = False  # another network became active meanwhile


def activate(owner, network_id):
    """Make one network the owner's active topology, the one the assistant reads."""
    with sessions() as session:
        owned_networks = session.scalars(
            select(Network).where(Network.owner_id == owner).with_for_update()
        ).all()
        chosen = next((n for n in owned_networks if n.id == network_id), None)
        if chosen is None:
            raise HTTPException(404, "网络不存在")
        for network in owned_networks:
            network.active = False
        session.flush()  # clear the old one first: the index allows one active per owner
        chosen.active = True
        session.flush()
    return networks(owner)


def _active(session, owner):
    """The owner's active topology and its current snapshot: all the assistant reads."""
    network = session.scalar(select(Network).where(Network.owner_id == owner, Network.active))
    if network is None:
        raise HTTPException(409, NO_ACTIVE)
    snap = session.get(Snapshot, network.current_snapshot) if network.current_snapshot else None
    if snap is None or "simap" not in snap.graph:
        raise HTTPException(409, f"活跃拓扑“{network.name}”还没有可查询的快照：请先完成一次发现")
    return network, snap


def locate_current(owner, query):
    """The same question over the current snapshot of the owner's active topology."""
    with sessions() as session:
        network, snap = _active(session, owner)
        try:
            result = _locate(session, snap, query)
        except Exception:
            # A failed analysis is reported as unanswered, never as "not found".
            logger.exception("locate failed", extra={"network_id": network.id})
            return [_unanswered(network, snap)]
        # An endpoint the snapshot never saw is still worth an answer when its
        # subnet's gateway devices are known: they are the evidence for the next
        # step (and the model's login context), so they are not thrown away.
        if (
            result["status"] == "not_found"
            and not result.get("router_interfaces")
            and not result.get("manual_nodes")
            and not result.get("behind_manual_services")
        ):
            return []
        return [result]


def _unanswered(network, snap):
    return {
        "network_id": network.id,
        "network": network.name,
        "snapshot_id": snap.id,
        "status": "analysis_failed",
        "note": "该网络的快照分析失败，这里没有它的答案；不能据此推断正常或故障",
    }


PATH_MEANING = (
    "这是根据 {when} 的路由、接口、邻居、安全策略、ACL、NAT 与二层 VLAN 观测推导的候选路径，用于确定后续查证的设备和接口。"
    "complete 仅表示当前推导所需的观测齐备，blocked 表示每条路径都被防火墙安全策略或 ACL 拒绝，"
    "partial 表示存在缺口；三层设备接口上的防火墙域间安全策略、IPv4 ACL 和 NAT 已按设备自己的规则计算"
    "（没采到这些表的设备记 policy_not_computed 或 security_policy_not_evaluated，不在其列），"
    "跨 VLAN 链路若已观测到二层放行表则同步交叉核对 VLAN 放行状态（未放行记 l2_vlan_not_forwarded）；"
    "策略路由未完整采集时只标出可能改变走向的位置；没有验证未采集的二层规则或数据面实测流量，也不等于物理接线。"
    "与现场不同可能来自网络变化、采集覆盖或推导限制，不能单凭差异断定发生了变更。"
)


def _observed_times(value):
    if isinstance(value, dict):
        own = [value["observed_at"]] if isinstance(value.get("observed_at"), str) else []
        return own + [t for item in value.values() for t in _observed_times(item)]
    if isinstance(value, list):
        return [t for item in value for t in _observed_times(item)]
    return []


def _as_history(result):
    """Describe the observation window and the limits of the path inference."""
    times = sorted(beijing(datetime.fromisoformat(t)) for t in set(_observed_times(result)))
    if not times:
        when = "采集时间未知"
    else:
        when = (times[0] if len(times) == 1 else f"{times[0]} 至 {times[-1]}") + "（北京时间）"
    return {**result, "meaning": PATH_MEANING.format(when=when)}


def trace(owner, snapshot_id, src, dst, src_vrf=None, dst_vrf=None, flow=None):
    """Forwarding paths src->dst and dst->src in one snapshot, ending at data gaps;
    ``flow``: the protocol and ports ACLs are checked with ({} leaves them open)."""
    with sessions() as session:
        snap = session.get(Snapshot, snapshot_id)
        if not snap:
            raise HTTPException(404, "快照不存在")
        owned(session, Network, snap.network_id, owner)
        return _as_history(
            _analyse(
                session,
                snap,
                trace_in,
                src,
                dst,
                src_vrf=src_vrf,
                dst_vrf=dst_vrf,
                **(flow or {}),
            )
        )


def trace_current(owner, src, dst, src_vrf=None, dst_vrf=None, flow=None):
    """The same question over the current snapshot of the owner's active topology."""
    with sessions() as session:
        network, snap = _active(session, owner)
        try:
            result = _analyse(
                session,
                snap,
                trace_in,
                src,
                dst,
                src_vrf=src_vrf,
                dst_vrf=dst_vrf,
                **(flow or {}),
            )
        except HTTPException:
            raise  # the question itself is invalid (an address, a port)
        except Exception:
            logger.exception("trace failed", extra={"network_id": network.id})
            return [_unanswered(network, snap)]
        if {result["forward"]["status"], result["reverse"]["status"]} == {"no_gateway"}:
            return []  # neither end is known to this network
        return [_as_history(result)]


def _services(devices, base, observed):
    return project_services(devices, base)


def services(owner, snapshot_id):
    """RFC 9182 L3NM and RFC 9291 L2NM services read from one snapshot's observations."""
    with sessions() as session:
        snap = session.get(Snapshot, snapshot_id)
        if not snap:
            raise HTTPException(404, "快照不存在")
        owned(session, Network, snap.network_id, owner)
        return _analyse(session, snap, _services)


def services_current(owner):
    """The same projection over the current snapshot of the owner's active topology."""
    with sessions() as session:
        _, snap = _active(session, owner)
        result = _analyse(session, snap, _services)
        return [result] if result["l3nm"]["tree"] or result["l2nm"]["tree"] else []


DEVICE_TABLE_KEYS = (
    "interfaces",
    "ip",
    "routes",
    "arp",
    "mac",
    "lldp",
    "vlan",
    "acl_rules",
    "acl_bindings",
    "nat_rules",
    "nat_bindings",
    "security_zones",
    "security_policies",
    "pbr_bindings",
    "pbr_rules",
)


def _device_table_rows(facts, table):
    if table == "routes":
        records = standard_records(facts)
        if records and "route" in records:
            from_tree = tree_routes(route_tables(facts))
            return from_tree if from_tree else list(records["route"])
        if isinstance(facts.get("routes"), list):
            return facts["routes"]
        return []
    rows = facts.get(table)
    return rows if isinstance(rows, list) else []


def _route_signature(row):
    hops = sorted(
        (
            str(h.get("ip") or ""),
            str(h.get("ifname") or ""),
            str(h.get("tunnel") or ""),
        )
        for h in (row.get("next_hops") or [])
        if isinstance(h, dict)
    )
    return (row.get("protocol") or "", row.get("preference"), row.get("metric"), tuple(hops))


def _device_diff_entry(address, old_obs, new_obs):
    old_facts = _facts(old_obs["data"]) if old_obs else {}
    new_facts = _facts(new_obs["data"]) if new_obs else {}
    old_if = {
        row["ifname"]: row
        for row in _device_table_rows(old_facts, "interfaces")
        if isinstance(row, dict) and row.get("ifname")
    }
    new_if = {
        row["ifname"]: row
        for row in _device_table_rows(new_facts, "interfaces")
        if isinstance(row, dict) and row.get("ifname")
    }
    interface_changes = []
    for name in sorted(old_if.keys() | new_if.keys()):
        before_row, after_row = old_if.get(name), new_if.get(name)
        if before_row is None:
            interface_changes.append(
                {
                    "interface": name,
                    "change": "added",
                    "after": {
                        "oper_status": after_row.get("oper_status"),
                        "admin_status": after_row.get("admin_status"),
                    },
                }
            )
        elif after_row is None:
            interface_changes.append(
                {
                    "interface": name,
                    "change": "removed",
                    "before": {
                        "oper_status": before_row.get("oper_status"),
                        "admin_status": before_row.get("admin_status"),
                    },
                }
            )
        elif (
            before_row.get("oper_status") != after_row.get("oper_status")
            or before_row.get("admin_status") != after_row.get("admin_status")
        ):
            interface_changes.append(
                {
                    "interface": name,
                    "change": "status_changed",
                    "before": {
                        "oper_status": before_row.get("oper_status"),
                        "admin_status": before_row.get("admin_status"),
                    },
                    "after": {
                        "oper_status": after_row.get("oper_status"),
                        "admin_status": after_row.get("admin_status"),
                    },
                }
            )

    old_routes = {
        (row.get("vrf", "default"), row["prefix"]): _route_signature(row)
        for row in _device_table_rows(old_facts, "routes")
        if isinstance(row, dict) and row.get("prefix")
    }
    new_routes = {
        (row.get("vrf", "default"), row["prefix"]): _route_signature(row)
        for row in _device_table_rows(new_facts, "routes")
        if isinstance(row, dict) and row.get("prefix")
    }
    routes_added = [
        {"vrf": vrf, "prefix": prefix}
        for vrf, prefix in sorted(new_routes.keys() - old_routes.keys())
    ]
    routes_removed = [
        {"vrf": vrf, "prefix": prefix}
        for vrf, prefix in sorted(old_routes.keys() - new_routes.keys())
    ]
    routes_changed = [
        {"vrf": vrf, "prefix": prefix}
        for vrf, prefix in sorted(old_routes.keys() & new_routes.keys())
        if old_routes[(vrf, prefix)] != new_routes[(vrf, prefix)]
    ]

    counts = {}
    for key in ("arp", "mac", "acl_rules", "nat_rules", "security_zones", "security_policies"):
        before_n = len(_device_table_rows(old_facts, key))
        after_n = len(_device_table_rows(new_facts, key))
        if before_n != after_n:
            counts[key] = {"before": before_n, "after": after_n}

    if not (
        interface_changes
        or routes_added
        or routes_removed
        or routes_changed
        or counts
        or (old_obs is None) != (new_obs is None)
    ):
        return None
    name = None
    for obs in (new_obs, old_obs):
        if not obs:
            continue
        obs_facts = obs["data"].get("facts") or {}
        for block in (obs_facts.get("lldp_local"), obs_facts.get("version")):
            if isinstance(block, dict) and block.get("hostname"):
                name = block["hostname"]
                break
        if name:
            break
    return {
        "address": address,
        "name": name or address,
        "presence": (
            "added" if old_obs is None else "removed" if new_obs is None else "both"
        ),
        "before_observed_at": old_obs["observed_at"] if old_obs else None,
        "after_observed_at": new_obs["observed_at"] if new_obs else None,
        "interfaces": interface_changes[:50],
        "interfaces_total_changes": len(interface_changes),
        "routes": {
            "added": routes_added[:50],
            "removed": routes_removed[:50],
            "changed": routes_changed[:50],
            "added_count": len(routes_added),
            "removed_count": len(routes_removed),
            "changed_count": len(routes_changed),
        },
        "counts": counts,
    }


def device_tables(owner, snapshot_id, address, table="summary", q=None, offset=0, limit=100):
    """Structured slice of one device's normalized tables in a snapshot."""
    if table != "summary" and table not in DEVICE_TABLE_KEYS:
        raise HTTPException(
            422, f"不支持的表名：{table}；可选：{', '.join(('summary', *DEVICE_TABLE_KEYS))}"
        )
    with sessions() as session:
        snap = session.get(Snapshot, snapshot_id)
        if not snap:
            raise HTTPException(404, "快照不存在")
        owned(session, Network, snap.network_id, owner)
        compiled = _compiled_snapshot(session, snap, require_simap=False)
    facts = compiled.devices.get(address)
    meta = compiled.device_meta.get(address)
    if facts is None or meta is None:
        raise HTTPException(404, "该快照没有此设备的观测")
    counts = {key: len(_device_table_rows(facts, key)) for key in DEVICE_TABLE_KEYS}
    base_info = {
        "snapshot_id": snapshot_id,
        "address": address,
        "evidence_id": meta["evidence_id"],
        "observed_at": meta["observed_at"],
        "platform": meta["platform"],
        "capabilities": meta["capabilities"],
        "counts": counts,
    }
    if table == "summary":
        return {"table": "summary", **base_info}
    rows = _device_table_rows(facts, table)
    if q:
        needle = q.strip().casefold()
        if needle:
            rows = [
                row
                for row in rows
                if needle in json.dumps(row, ensure_ascii=False, sort_keys=True).casefold()
            ]
    total = len(rows)
    sliced = rows[offset : offset + limit]
    return {
        "table": table,
        **base_info,
        "query": q,
        "offset": offset,
        "limit": limit,
        "total": total,
        "rows": sliced,
    }


def device_tables_current(owner, address, table="summary", q=None, offset=0, limit=40):
    """在当前活跃拓扑的快照中按表名/关键词查询某台设备的结构化表（不登录设备）。"""
    with sessions() as session:
        network, snap = _active(session, owner)
        snap_id = snap.id
        network_name = network.name
    result = device_tables(
        owner,
        snap_id,
        str(address).strip(),
        table=table or "summary",
        q=q,
        offset=offset,
        limit=limit,
    )
    result["network"] = network_name
    result["collected"] = True
    return result


def _summarize_rule(rule_raw) -> str:
    """Human-readable one-line summary of a standard mapping field rule."""
    if isinstance(rule_raw, list):
        return " | ".join(_summarize_rule(item) for item in rule_raw)
    if isinstance(rule_raw, str):
        return rule_raw
    if not isinstance(rule_raw, dict):
        return str(rule_raw)
    parts = []
    if "leaf" in rule_raw:
        leaf = rule_raw["leaf"]
        parts.append(",".join(leaf) if isinstance(leaf, list) else str(leaf))
    if "format" in rule_raw:
        parts.append(f"format({rule_raw['format']})")
    if "exists" in rule_raw:
        parts.append(f"exists→{rule_raw['exists']}")
    if "convert" in rule_raw:
        parts.append(f"convert:{rule_raw['convert']}")
    if "lookup" in rule_raw and isinstance(rule_raw["lookup"], dict):
        lk = rule_raw["lookup"]
        parts.append(f"lookup({lk.get('table')}.{lk.get('match')}→{lk.get('take')})")
    if "codes" in rule_raw and isinstance(rule_raw["codes"], dict):
        parts.append(f"codes[{len(rule_raw['codes'])}]")
    if "when" in rule_raw and isinstance(rule_raw["when"], dict):
        parts.append(f"when {rule_raw['when'].get('leaf')}∈{rule_raw['when'].get('in')}")
    if "default" in rule_raw:
        parts.append(f"default={rule_raw['default']}")
    return " · ".join(parts) or json.dumps(rule_raw, ensure_ascii=False)


def device_collection_trace(owner, snapshot_id, address, table=None):
    """White-box provenance of how one device was collected and mapped into standard records."""
    with sessions() as session:
        snap = session.get(Snapshot, snapshot_id)
        if not snap:
            raise HTTPException(404, "快照不存在")
        owned(session, Network, snap.network_id, owner)
        obs_list = _observations(session, snap.run_id)
        obs = next((o for o in obs_list if o["address"] == address), None)
        if obs is None:
            raise HTTPException(404, "该快照没有此设备的观测")
        obs_row = session.get(Observation, obs["id"])
        evidence_key = obs_row.evidence_key if obs_row else None

    data = obs.get("data") or {}
    platform_info = data.get("platform") or {}
    identity = platform_info.get("identity") or {}
    standard_data = data.get("standard") if isinstance(data.get("standard"), dict) else None

    raw_evidence = None
    if evidence_key:
        try:
            raw_evidence = storage.get(evidence_key)
        except Exception:
            raw_evidence = None

    # Index raw NETCONF replies and CLI commands from stored evidence
    netconf_replies: dict[str, dict[str, Any]] = {}
    cli_commands: list[dict[str, Any]] = []
    if isinstance(raw_evidence, dict):
        outputs = raw_evidence.get("outputs") or {}
        for cmd in raw_evidence.get("commands") or []:
            if not isinstance(cmd, dict):
                continue
            cid = cmd.get("command_id") or ""
            raw_text = outputs.get(cid, "") if isinstance(outputs, dict) else ""
            raw_str = raw_text if isinstance(raw_text, str) else json.dumps(raw_text, ensure_ascii=False)
            if cmd.get("driver") == "netconf":
                drv_ver = str(cmd.get("driver_version") or "")
                tname = drv_ver.rpartition(":")[2] if ":" in drv_ver else cid
                netconf_replies[tname] = {
                    "command_id": cid,
                    "definition": drv_ver,
                    "reply": raw_str,
                    "reply_bytes": len(raw_str.encode("utf-8")),
                    "finished_at": cmd.get("finished_at"),
                }
            else:
                cli_commands.append(
                    {
                        "command_id": cid,
                        "driver": cmd.get("driver"),
                        "status": cmd.get("execution_status"),
                        "output_complete": cmd.get("output_complete"),
                        "failure_code": cmd.get("failure_code"),
                        "output_bytes": len(raw_str.encode("utf-8")),
                        "output_preview": raw_str[:4000] if table == cid else None,
                    }
                )

    mapping_ref = standard_data.get("mapping") if standard_data else None
    mapping_id = mapping_ref.partition("@")[0] if isinstance(mapping_ref, str) and mapping_ref else None
    records_map = (standard_data.get("records") or {}) if standard_data else {}
    failed_map = (standard_data.get("failed") or {}) if standard_data else {}
    all_problems = (standard_data.get("problems") or []) if standard_data else []
    problems_by_table: dict[str, list[dict[str, Any]]] = {}
    for p in all_problems:
        if isinstance(p, dict) and p.get("table"):
            problems_by_table.setdefault(p["table"], []).append(p)
    problem_counts = (standard_data.get("problem_count_by_table") or {}) if standard_data else {}

    # Load mapping metadata from netconf-api so we can show paths, filter XML, and field rules
    table_defs: dict[str, dict[str, Any]] = {}
    table_order: list[str] = []
    try:
        from src.apps.netconf_api.backend import schema_explorer, standard as nc_standard
        from src.apps.netconf_api.runtime import StandardReader

        reader = StandardReader()
        sel = reader.get(mapping_id) if mapping_id else None
        raw_body = None
        if mapping_id:
            try:
                from src.apps.netconf_api.backend import service as nc_service

                with nc_service.sessions() as nc_sess:
                    pub = nc_service._published_standard_bodies(nc_sess).get(mapping_id)
                    if pub is not None:
                        raw_body = pub.body
            except Exception:
                raw_body = None
        if raw_body is None and mapping_id:
            raw_body = (nc_standard.shipped_raw().get(mapping_id) or (None, None))[0]
        if sel is not None:
            for t in sel.mapping.tables:
                table_order.append(t.name)
                try:
                    flt = nc_standard.subtree_filter(sel.mapping, t)
                except Exception:
                    flt = ""
                raw_t = ((raw_body or {}).get("tables") or {}).get(t.name) or {}
                raw_fields = raw_t.get("fields") or {}
                table_defs[t.name] = {
                    **schema_explorer.table_meta(t.name),
                    "paths": ["/".join(p) for p in t.paths],
                    "filter_xml": flt,
                    "fields": [
                        {"standard_field": fname, "rule": _summarize_rule(fspec), "raw": fspec}
                        for fname, fspec in raw_fields.items()
                    ],
                }
    except Exception:
        schema_explorer = None  # type: ignore[assignment]

    # Include any extra tables present in records/failed/replies (e.g. openconfig-lldp, platform-component)
    for extra in (*records_map.keys(), *failed_map.keys(), *netconf_replies.keys()):
        if extra not in table_order and extra != "components":
            table_order.append(extra)

    tables_out = []
    for tname in table_order:
        tdef = table_defs.get(tname) or (
            schema_explorer.table_meta(tname) if schema_explorer else {"table": tname, "title": tname, "domain": "other", "domain_label": "其他", "rfc": ""}
        )
        recs = records_map.get(tname)
        err = failed_map.get(tname)
        tprobs = problems_by_table.get(tname, [])
        pcount = problem_counts.get(tname, len(tprobs))
        reply_info = netconf_replies.get(tname)
        if tname == "platform-component" and reply_info is None:
            reply_info = netconf_replies.get("components")
        if err:
            status = "failed"
        elif recs is None:
            status = "not_collected" if reply_info is None else "empty"
        elif pcount > 0:
            status = "problems"
        elif len(recs) == 0:
            status = "empty"
        else:
            status = "succeeded"
        entry: dict[str, Any] = {
            "table": tname,
            "title": tdef.get("title", tname),
            "domain": tdef.get("domain", "other"),
            "domain_label": tdef.get("domain_label", "扩展表"),
            "rfc": tdef.get("rfc", ""),
            "paths": tdef.get("paths", []),
            "filter_xml": tdef.get("filter_xml", ""),
            "fields": tdef.get("fields", []),
            "status": status,
            "record_count": len(recs) if isinstance(recs, list) else 0,
            "problem_count": pcount,
            "problems": tprobs,
            "error": err,
            "source_definition": reply_info["definition"] if reply_info else None,
            "reply_bytes": reply_info["reply_bytes"] if reply_info else 0,
        }
        if table == tname:
            raw_xml = reply_info["reply"] if reply_info else ""
            entry["raw_xml"] = raw_xml[:40_000]
            entry["raw_truncated"] = len(raw_xml) > 40_000
            entry["records"] = (recs or [])[:100] if isinstance(recs, list) else []
        tables_out.append(entry)

    return {
        "snapshot_id": snapshot_id,
        "address": address,
        "observation_id": obs["id"],
        "observed_at": obs["observed_at"],
        "channel": "netconf_standard" if standard_data else "cli",
        "mapping_ref": mapping_ref,
        "mapping_id": mapping_id,
        "platform": {
            "profile_id": platform_info.get("profile_id"),
            "vendor": identity.get("vendor"),
            "model": identity.get("model"),
            "os_family": identity.get("os_family"),
            "software_version": identity.get("software_version"),
        },
        "source_attempts": (standard_data.get("source_attempts") or {}) if standard_data else {},
        "capabilities": data.get("capabilities") or {},
        "total_tables": len(tables_out),
        "succeeded_tables": sum(1 for t in tables_out if t["status"] == "succeeded"),
        "empty_tables": sum(1 for t in tables_out if t["status"] == "empty"),
        "problem_tables": sum(1 for t in tables_out if t["status"] == "problems"),
        "failed_tables": sum(1 for t in tables_out if t["status"] == "failed"),
        "tables": tables_out,
        "cli_commands": cli_commands,
    }


def compare(owner, before_id, after_id):
    with sessions() as session:
        before_row = session.get(Snapshot, before_id)
        after_row = session.get(Snapshot, after_id)
        if not before_row or not after_row:
            raise HTTPException(404, "快照不存在")
        owned(session, Network, before_row.network_id, owner)
        owned(session, Network, after_row.network_id, owner)
        if before_row.network_id != after_row.network_id:
            raise HTTPException(422, "只能比较同一网络的快照")
        result = diff(before_row.graph, after_row.graph)
        old_by_addr = {o["address"]: o for o in _observations(session, before_row.run_id)}
        new_by_addr = {o["address"]: o for o in _observations(session, after_row.run_id)}
        device_changes = []
        for address in sorted(old_by_addr.keys() | new_by_addr.keys()):
            entry = _device_diff_entry(address, old_by_addr.get(address), new_by_addr.get(address))
            if entry is not None:
                device_changes.append(entry)
        result["before_snapshot_id"] = before_row.id
        result["after_snapshot_id"] = after_row.id
        result["before_created_at"] = before_row.created_at.isoformat()
        result["after_created_at"] = after_row.created_at.isoformat()
        result["device_changes"] = device_changes
        return result


def compare_latest(owner, before_snapshot_id=None):
    """对比当前活跃拓扑最新快照与前一次（或指定）历史快照之间的全网与设备表变更。"""
    with sessions() as session:
        network, current_snap = _active(session, owner)
        recent = list(
            session.scalars(
                select(Snapshot)
                .where(Snapshot.network_id == network.id)
                .order_by(Snapshot.created_at.desc(), Snapshot.id.desc())
                .limit(10)
            )
        )
        history_list = [
            {"snapshot_id": s.id, "created_at": s.created_at.isoformat(), "run_id": s.run_id}
            for s in recent
        ]
        if before_snapshot_id:
            target_before = before_snapshot_id
        else:
            older = next((s for s in recent if s.id != current_snap.id), None)
            if older is None:
                return {
                    "network": network.name,
                    "status": "single_snapshot",
                    "message": "活跃拓扑目前只有 1 个快照，暂无可对比的历史快照",
                    "current_snapshot_id": current_snap.id,
                    "snapshots": history_list,
                }
            target_before = older.id
        current_id = current_snap.id
        network_name = network.name

    diff_result = compare(owner, target_before, current_id)
    # 裁剪超大差异列表，保证稳稳控制在问答 24KB 证据快照预算内
    compact_devices = []
    for entry in diff_result.get("device_changes") or []:
        compact_entry = {
            k: v
            for k, v in entry.items()
            if not isinstance(v, list)
        }
        for key, value in entry.items():
            if isinstance(value, list):
                compact_entry[key] = value[:15]
                if len(value) > 15:
                    compact_entry[f"{key}_total"] = len(value)
        compact_devices.append(compact_entry)
    diff_result["network"] = network_name
    diff_result["device_changes"] = compact_devices[:20]
    if len(compact_devices) > 20:
        diff_result["device_changes_total"] = len(compact_devices)
    diff_result["available_snapshots"] = history_list[:6]
    return diff_result


def export(owner, snapshot_id):
    graph = snapshot(owner, snapshot_id)
    # Snapshots before the SIMAP builder keep their original RFC 8345 base export.
    return graph["simap"] if "simap" in graph else rfc8345(graph)


def collection_issues(owner, network_id=None, include_cleared=False):
    """What nodes could not give over SSH or NETCONF, newest first (issues.py)."""
    with sessions() as session:
        if network_id:
            owned(session, Network, network_id, owner)
        return issues.listing(
            session, owner, network_id=network_id, include_cleared=include_cleared
        )


def reconcile_issues(owner, network_id):
    """Clear stale issues already superseded by the network's current snapshot."""
    with sessions() as session:
        owned(session, Network, network_id, owner)
        return issues.reconcile_from_snapshot(session, owner=owner, network_id=network_id)


def dismiss_issue(owner, issue_id):
    with sessions() as session:
        item = issues.dismiss(session, owner=owner, issue_id=issue_id)
        if item is None:
            raise HTTPException(404, "采集缺口记录不存在")
        return item


def _evidence_slice(payload, section=None, max_chars=None):
    if section is None and max_chars is None:
        return payload
    if not isinstance(payload, dict):
        return payload
    outputs = payload.get("outputs") if isinstance(payload.get("outputs"), dict) else {}
    if section == "index":
        sections = []
        for key, value in outputs.items():
            raw = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
            sections.append(
                {
                    "key": f"outputs.{key}",
                    "name": key,
                    "kind": "output",
                    "chars": len(raw),
                }
            )
        for key, value in payload.items():
            if key == "outputs":
                continue
            raw = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
            sections.append({"key": key, "name": key, "kind": "meta", "chars": len(raw)})
        return {
            "mode": "index",
            "sections": sorted(sections, key=lambda item: (item["kind"] != "output", item["name"])),
        }
    target = payload
    if section:
        if section.startswith("outputs."):
            subkey = section.split(".", 1)[1]
            if subkey not in outputs:
                raise HTTPException(404, f"证据切片不存在：{section}")
            target = outputs[subkey]
        elif section in outputs:
            target = outputs[section]
        elif section in payload:
            target = payload[section]
        else:
            raise HTTPException(404, f"证据切片不存在：{section}")
    if max_chars is None:
        return {"section": section, "content": target}
    text = (
        target
        if isinstance(target, str)
        else json.dumps(target, ensure_ascii=False, indent=2)
    )
    truncated = len(text) > max_chars
    return {
        "section": section or "full",
        "total_chars": len(text),
        "truncated": truncated,
        "content": text[:max_chars],
    }


def evidence(owner, observation_id, section=None, max_chars=None):
    with sessions() as session:
        row = session.get(Observation, observation_id)
        if not row:
            raise HTTPException(404, "证据不存在")
        owned(session, Run, row.run_id, owner)
        key = row.evidence_key
    return _evidence_slice(storage.get(key), section=section, max_chars=max_chars)


def resolve(owner, run_id, target_id, body):
    ref = stale = None
    try:
        with sessions() as session:
            run = session.scalar(
                select(Run).where(Run.id == run_id, Run.owner_id == owner).with_for_update()
            )
            if not run:
                raise HTTPException(404, "任务不存在")
            target = session.get(Target, target_id)
            if not target or target.run_id != run.id:
                raise HTTPException(404, "目标不存在")
            digest = signature(body.model_dump(exclude={"credentials"}))
            old = session.get(Resolution, (target_id, body.request_id))
            if old:
                if old.input_hash != digest:
                    raise HTTPException(409, "请求编号已用于不同操作")
            else:
                if (
                    run.status not in ACTIVE
                    or target.status != "waiting_for_input"
                    or target.version != body.version
                ):
                    raise HTTPException(409, "节点状态已经变化，请刷新")
                if body.action == "retry":
                    if body.credentials:
                        # Only this node retries with the newly typed login.
                        ref = logins.put(owner, [target.address], body.credentials)
                        stale, target.credential_ref = target.credential_ref, ref
                    if body.profile_id is not None:
                        run.settings = {
                            **run.settings,
                            "target_profiles": {
                                **run.settings.get("target_profiles", {}),
                                target.id: body.profile_id,
                            },
                        }
                    target.status, target.reason = "queued", None
                else:
                    target.status, target.reason = "skipped", "human_skipped"
                target.version += 1
                session.add(
                    Resolution(target_id=target_id, request_id=body.request_id, input_hash=digest)
                )
                _finish(session, run)
    except Exception:
        if ref:
            CredentialStore().revoke(ref)
        raise
    if stale:
        try:
            CredentialStore().revoke(stale)
        except Exception:
            logger.warning("topology credential revocation deferred to TTL for run %s", run_id)
    dispatch_fanout(run_id)
    release_credentials(run_id)
    return read(owner, run_id)


def cancel(owner, run_id):
    with sessions() as session:
        run = session.scalar(
            select(Run).where(Run.id == run_id, Run.owner_id == owner).with_for_update()
        )
        if not run:
            raise HTTPException(404, "任务不存在")
        if run.status in ACTIVE:
            session.execute(
                update(Target)
                .where(Target.run_id == run_id, Target.status.in_(ACTIVE))
                .values(status="cancelled", lease_token=None, version=Target.version + 1)
            )
            _finish(session, run, "cancelled")
    release_credentials(run_id)
    return read(owner, run_id)


def _recorder():
    outputs, command_metadata = {}, []

    def capture(item):
        outputs[item.command_id] = item.output
        command_metadata.append(
            {key: value for key, value in asdict(item).items() if key != "output"}
        )

    return outputs, command_metadata, capture


def _failure(exc):
    return exc.failure_code if isinstance(exc, DeviceAccessError) else "execution_unavailable"


def _collect_lldp(job, choice):
    """Manual platform override: the original single-session LLDP plan."""
    plan = DiscoveryPlan(choice)
    outputs, command_metadata, capture = _recorder()
    data, reason = {"complete": False}, None
    try:
        commands = plan.commands
        access = _access(job)
        result = access.execute_batch(
            AccessContext(
                job.owner,
                APP_ID,
                (AccessGrant(job.target_id, job.target_id, frozenset(c.text for c in commands)),),
                job.run_id,
            ),
            BatchRequest(job.target_id, job.target_id, commands, budget_seconds=90),
            on_result=capture,
            should_continue=job.guard,
            command_filter=plan.select,
        )
        if result.execution_status != "succeeded":
            raise DeviceAccessError(
                result.failure_code or "output_incomplete", "设备采集未完整完成"
            )
        data = parse(plan.profile_id, plan.parser_outputs(outputs))
    except Exception as exc:
        reason = _failure(exc)
    return outputs, command_metadata, {**data, "platform": plan.metadata()}, reason


def _access(job):
    """One login for this node; a first-seen host key is recorded, a changed one stops it."""
    username, password = logins.resolve(
        job.owner, job.address, job.ref, job.settings.get("credential_ref")
    )
    trust = HostKeyStore()
    profile = ConnectionProfile(
        profile_id=job.target_id,
        username=username,
        password=password,
        port=job.settings["port"],
        max_output_bytes=_max_output_bytes(),
    )
    return DeviceAccessService(
        target_resolver=lambda _: AccessTarget(
            job.target_id, job.address, management_domain=DOMAIN
        ),
        profile_resolver=lambda _: profile,
        driver=ParamikoDriver(
            host_key_verifier=lambda target, port, key: trust.verify(
                target.host, port, key, auto_trust=True, accept_changed=True
            )
        ),
    )


def _collect_topology(job, choice):
    """Identify the platform, then collect every topology fact in one node budget."""
    outputs, command_metadata, capture = _recorder()
    data = {"complete": False, "platform": {"source": "version_probe", "status": "failed"}}
    reason = None
    try:
        access = _access(job)
        context = AccessContext(
            job.owner,
            APP_ID,
            (
                AccessGrant(job.target_id, job.target_id, command_allowlist()),
                # NETCONF first for the tables netconf-api publishes, on the same login.
                AccessGrant(job.target_id, job.target_id, action="device.netconf"),
            ),
            job.run_id,
        )
        trust = HostKeyStore()
        result = collect_node(
            access,
            context,
            job.target_id,
            job.target_id,
            mode="topology",
            budget_seconds=NODE_BUDGET_SECONDS,
            should_continue=job.guard,
            on_result=capture,
            known_hosts_provider=lambda target, port: trust.known_hosts(target.host, port),
            scoped_context=lambda capability, scopes, family: _scoped_context(
                context, job.target_id, job.target_id, scopes, capability, family
            ),
            netconf=job.settings.get("netconf", "prefer"),
        )
        data = topology_observation(result)
        reason = data.get("failure_code")
    except Exception as exc:
        reason = _failure(exc)
    return outputs, command_metadata, data, reason


def _scoped_context(context, target_ref, connection_profile_id, scopes, capability, family):
    """Issue exact backend grants for a bounded, validated per-VRF expansion.

    Target and connection come from the already authorized job, which must already be
    allowed the global command. Device-provided VRF names cannot introduce command
    syntax or broaden the target scope.
    """
    from src.platform.device_access.contracts import Command
    from src.platform.device_access.policy import authorize

    authorize(
        context,
        BatchRequest(
            target_ref,
            connection_profile_id,
            # The command the expansion extends (collect.scope_base); a Comware instance
            # detail extends the instance enumeration itself.
            (Command(capability, scope_base(capability, family)),),
        ),
    )
    if len(scopes) > 64:
        raise ValueError("VRF collection scope exceeds node limit")
    commands = frozenset(scoped_command(capability, scope, family) for scope in scopes)
    return replace(
        context,
        grants=(*context.grants, AccessGrant(target_ref, connection_profile_id, commands)),
    )


def topology_observation(result):
    """Parsed facts for the SIMAP builder plus LLDP neighbours for expansion.

    LLDP must be complete: it drives expansion and device adjacency. Other facts
    degrade the topology (no hosts or subnets) instead of failing the node.
    """
    status = {cap: parsed.status for cap, parsed in result.parsed.items()}
    facts = {
        cap: parsed.fact_summary()
        if cap in {"ospf_interfaces", "ospf_process"}
        else parsed.summary
        if cap in {"version", "lldp_local", "trunk", "switchport"}
        else parsed.records
        for cap, parsed in result.parsed.items()
        if cap in TOPOLOGY_FACTS
        and (
            parsed.status == "complete"
            # A partial binding table cannot say an interface has none; it stays unobserved.
            or (parsed.status == "partial" and cap not in POLICY_FACTS)
        )
    }
    for cap in ("bgp_peers", "bgp_vpnv4", "bgp_evpn"):
        if cap in facts:
            # The local identity (router ID, AS) and the peer rows belong together.
            facts[cap] = {**result.parsed[cap].summary, "peers": facts[cap]}
    vlan = result.parsed.get("vlan")
    if vlan is not None and vlan.status in {"complete", "partial"} and "members" in vlan.summary:
        facts["vlan_members"] = vlan.summary["members"]
    lldp = result.parsed.get("lldp")
    complete = lldp is not None and lldp.status == "complete"
    neighbors = [
        {
            "local_port": rec["local_if"],
            "chassis_id": rec["remote_chassis_id"],
            "chassis_subtype": rec.get("remote_chassis_subtype") or "unknown",
            "port_subtype": rec.get("remote_port_subtype") or "unknown",
            "remote_port": rec["remote_port_id"],
            "name": rec.get("remote_sysname") or rec["remote_chassis_id"],
            "system_description": (rec.get("remote_system_description") or None),
            "addresses": sorted(set(rec.get("remote_mgmt_addresses", []))),
        }
        for rec in (lldp.records if complete else [])
    ]
    return {
        "complete": complete,
        "parser": "topology-facts-v1",
        "neighbors": neighbors,
        "facts": facts,
        "capabilities": status,
        "fact_metadata": {
            cap: {
                "tier": parsed.tier,
                "confidence": parsed.confidence,
                "warnings": parsed.warnings,
                "sources": parsed.sources,
                "line_coordinates": "parser_text_v1_1based",
                "candidate_count": parsed.candidate_count,
                "rejected_count": parsed.rejected_count,
                **(
                    {"scope_coverage": parsed.summary["scope_coverage"]}
                    if "scope_coverage" in parsed.summary
                    else {}
                ),
                # Read over NETCONF, fallen back from it, or compared with it.
                **({"netconf": parsed.netconf} if parsed.netconf else {}),
            }
            for cap, parsed in result.parsed.items()
            if cap in TOPOLOGY_FACTS
        },
        # NETCONF tables as standard records, for the standard trees (netconf-api).
        **({"standard": result.standard} if getattr(result, "standard", None) else {}),
        "failure_code": None
        if complete
        else (
            "parse_incomplete" if lldp is not None and lldp.status == "partial" else "parse_failed"
        ),
        "platform": {
            "profile_id": result.profile_id,
            "source": (
                "netconf_yang"
                if any(
                    str(item.get("source", "")).startswith("netconf")
                    or item.get("source") in {"ietf-hardware", "openconfig-platform"}
                    for item in result.identity.evidence
                )
                else "version_probe"
            ),
            "status": "identified",
            "mode": result.mode,
            "driver": result.driver,
            "identity": asdict(result.identity),
        },
    }


def execute_run(run_id, authority):
    def authorize_owner(owner):
        decision = authority(owner, APP_ID)
        if decision is not None and not decision.can_execute_skills():
            raise HTTPException(403, "当前账号不能执行设备采集")

    with sessions() as session:
        run = session.get(Run, run_id)
        if not run or run.status not in ACTIVE:
            return
        owner = run.owner_id
    try:
        authorize_owner(owner)
    except Exception:
        # Authorization loss suspends the run; never repeatedly attempt a device.
        with sessions() as session:
            session.execute(
                update(Target)
                .where(Target.run_id == run_id, Target.status == "queued")
                .values(
                    status="waiting_for_input",
                    reason="authorization_unavailable",
                    version=Target.version + 1,
                )
            )
            run = session.get(Run, run_id)
            if run and run.status in ACTIVE:
                _finish(session, run)
        return
    with sessions() as session:
        run = session.get(Run, run_id)
        if not run or run.status not in ACTIVE:
            return
        target = session.scalar(
            select(Target)
            .where(Target.run_id == run_id, Target.status == "queued")
            .order_by(Target.depth, Target.id)
            .with_for_update(skip_locked=True)
            .limit(1)
        )
        if target is None:
            return
        token = uuid4().hex
        target.status, target.lease_token, target.lease_until = (
            "running",
            token,
            now() + timedelta(seconds=LEASE_SECONDS),
        )
        if run.status == "queued":
            session.execute(
                update(Run).where(Run.id == run_id, Run.status == "queued").values(status="running")
            )
        target_id, address, attempt, depth, ref = (
            target.id,
            target.address,
            target.version,
            target.depth,
            target.credential_ref,
        )
        settings = dict(run.settings)

    def guard():
        authorize_owner(owner)
        with sessions() as session:
            return (
                session.scalar(
                    select(Target.id)
                    .join(Run)
                    .where(
                        Target.id == target_id,
                        Target.lease_token == token,
                        Target.status == "running",
                        Target.lease_until > now(),
                        Run.status.in_(ACTIVE),
                    )
                )
                is not None
            )

    choice = settings.get("target_profiles", {}).get(
        target_id, settings.get("profile_id", "auto") if depth == 0 else "auto"
    )
    job = SimpleNamespace(
        owner=owner,
        run_id=run_id,
        target_id=target_id,
        address=address,
        ref=ref,
        settings=settings,
        guard=guard,
    )
    # Automatic identification collects every topology fact; a human-chosen platform
    # keeps the LLDP-only plan because collect_node never skips identification.
    collector = _collect_topology if choice == "auto" else _collect_lldp
    try:
        proceed = guard()
    except Exception as exc:
        proceed = True
        outputs, command_metadata, reason = {}, [], _failure(exc)
        data = {"complete": False, "platform": {"source": "version_probe", "status": "failed"}}
    else:
        if not proceed:
            return
        outputs, command_metadata, data, reason = collector(job, choice)
    observed_at = now()
    try:
        key = storage.put(
            run_id,
            target_id,
            attempt,
            {
                "outputs": outputs,
                "commands": command_metadata,
                "observed_at": observed_at.isoformat(),
                "profile_id": data["platform"].get("profile_id"),
                "platform": data["platform"],
                "complete": data.get("complete", False),
                "failure_code": reason,
            },
        )
    except Exception:
        key, reason, data = None, "evidence_unavailable", {"complete": False}
    with sessions() as session:
        run = session.get(Run, run_id)
        target = session.scalar(select(Target).where(Target.id == target_id).with_for_update())
        if (
            not run
            or run.status not in ACTIVE
            or not target
            or target.lease_token != token
            or target.status != "running"
        ):
            return
        expiry = (
            target.lease_until.replace(tzinfo=timezone.utc)
            if target.lease_until.tzinfo is None
            else target.lease_until
        )
        if expiry <= now():
            return
        target.lease_token, target.lease_until = None, None
        target.status, target.reason = (
            ("waiting_for_input", reason) if reason else ("succeeded", None)
        )
        observation_id = uuid4().hex if key else None
        if key:
            session.add(
                Observation(
                    id=observation_id,
                    run_id=run_id,
                    target_id=target_id,
                    attempt=attempt,
                    observed_at=observed_at,
                    data=data,
                    evidence_key=key,
                )
            )
        issues.record(
            session,
            owner=owner,
            network_id=run.network_id,
            run_id=run_id,
            observation_id=observation_id,
            address=address,
            data=data,
            reason=reason,
        )
        if not reason:
            count = session.scalar(
                select(func.count()).select_from(Target).where(Target.run_id == run_id)
            )
            for neighbor in data["neighbors"]:
                for candidate in neighbor["addresses"]:
                    if (
                        depth >= settings["max_depth"]
                        or count >= settings["max_targets"]
                        or not scope(candidate, settings["allowed_cidrs"])
                    ):
                        continue
                    target_key = f"{DOMAIN}|{candidate}|{settings['port']}"
                    if session.scalar(
                        select(Target.id).where(
                            Target.run_id == run_id, Target.target_key == target_key
                        )
                    ):
                        continue
                    # Concurrent workers may discover the same neighbor simultaneously; a
                    # savepoint cleanly ignores duplicate (run_id, target_key) inserts.
                    try:
                        with session.begin_nested():
                            session.add(
                                Target(
                                    id=uuid4().hex,
                                    run_id=run_id,
                                    target_key=target_key,
                                    address=candidate,
                                    depth=depth + 1,
                                    status="queued",
                                )
                            )
                            session.flush()
                        count += 1
                    except IntegrityError:
                        pass
        session.flush()
        has_pending = (
            session.scalar(
                select(Target.id)
                .where(Target.run_id == run_id, Target.status.in_(("queued", "running")))
                .limit(1)
            )
            is not None
        )
        if not has_pending:
            locked_run = session.scalar(select(Run).where(Run.id == run_id).with_for_update())
            if locked_run and locked_run.status in ACTIVE:
                _finish(session, locked_run)
    release_credentials(run_id)
    dispatch_fanout(run_id)


def import_captures(owner, body):
    if (
        sum(len(value.encode()) for capture in body.captures for value in capture.outputs.values())
        > 4 * 1024 * 1024
    ):
        raise HTTPException(413, "一次离线观测导入不能超过 4 MB")
    if len({c.address for c in body.captures}) != len(body.captures):
        raise HTTPException(422, "一次导入不能包含重复设备地址")
    # Validate the entire bundle before creating its task.
    parsed = [
        parse(body.profile_id, capture.outputs, capture.complete) for capture in body.captures
    ]
    settings = body.model_dump(exclude={"request_id", "captures"})
    settings["capture_digest"] = signature([c.model_dump() for c in body.captures])
    with sessions() as session:
        run, created = _new_run(session, owner, body, settings, "offline")
        run_id = run.id
        if created:
            for capture, data in zip(body.captures, parsed):
                target = Target(
                    id=uuid4().hex,
                    run_id=run_id,
                    address=capture.address,
                    target_key=f"{DOMAIN}|{capture.address}",
                    depth=0,
                    status="succeeded",
                    version=1,
                )
                session.add(target)
                session.flush()
                key = storage.put(
                    run_id,
                    target.id,
                    1,
                    {"outputs": capture.outputs, "complete": True, "source": "user_import"},
                )
                session.add(
                    Observation(
                        id=uuid4().hex,
                        run_id=run_id,
                        target_id=target.id,
                        attempt=1,
                        observed_at=datetime.fromisoformat(capture.observed_at),
                        data={**data, "source": "user_import"},
                        evidence_key=key,
                    )
                )
            session.flush()
            _finish(session, run)
    return read(owner, run_id)


def reconcile():
    with sessions() as session:
        # A lost executor may have reached the device. Only a human may authorize another attempt.
        session.execute(
            update(Target)
            .where(Target.status == "running", Target.lease_until < now())
            .values(
                status="waiting_for_input",
                reason="worker_interrupted",
                lease_token=None,
                version=Target.version + 1,
            )
        )
        ids = []
        for run in session.scalars(select(Run).where(Run.status.in_(ACTIVE)).with_for_update()):
            _finish(session, run)
            if run.status == "running":
                ids.append(run.id)
    for run_id in ids:
        dispatch_fanout(run_id)
    return len(ids)


def pending():
    with sessions() as session:
        return session.scalar(select(func.count()).select_from(Run).where(Run.status.in_(ACTIVE)))


def drain():
    with sessions() as session:
        items = [
            (r.owner_id, r.id) for r in session.scalars(select(Run).where(Run.status.in_(ACTIVE)))
        ]
    for owner, run_id in items:
        cancel(owner, run_id)
    return pending()
