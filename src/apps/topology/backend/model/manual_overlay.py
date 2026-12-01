"""Pure overlay & annotation of operator-declared non-collectable nodes (WAF, LB, IPS).

Epistemic contract:
- Manual nodes are operator declarations (``basis="manual_declaration"``), NEVER
  device-observed evidence.
- On the canvas, ``attached`` nodes connect via explicit manual links; ``inline`` nodes
  with two peer connections split the corresponding observed link (or bridge an LLDP
  blind spot) so operators and AI see the middlebox in its true physical position.
- On ``locate`` and ``trace_path``, manual nodes enrich answers with device identity,
  Web console URL, VIP-to-backend mapping and inline inspection warnings, and an
  inline opaque middlebox honestly downgrades ``complete`` to ``partial``.
"""

from __future__ import annotations

from copy import deepcopy
from typing import Any

ROLE_LABELS = {
    "waf": "WAF",
    "lb": "负载均衡",
    "ips": "IPS / 入侵防御",
    "firewall": "防火墙（非采集）",
    "proxy": "代理 / 网关",
    "bastion": "堡垒机 / VPN",
    "appliance": "专用网络设备",
    "router": "路由器（非采集）",
    "switch": "交换机（非采集）",
    "other": "其他设备",
}

ACCESS_LABELS = {
    "web_only": "仅 Web 管理",
    "no_collection": "无采集接口",
    "opaque": "第三方/黑盒托管",
}


def manual_node_id(base: str, manual_id: str) -> str:
    return f"{base}manual:{manual_id}"


def manual_summary(node: dict[str, Any], base: str) -> dict[str, Any]:
    """Compact, AI- and UI-friendly representation of a manual node declaration."""
    return {
        "node_id": manual_node_id(base, node["id"]),
        "manual_id": node["id"],
        "name": node["name"],
        "role": node.get("role") or "appliance",
        "role_label": ROLE_LABELS.get(node.get("role") or "appliance", node.get("role") or "设备"),
        "vendor": node.get("vendor") or None,
        "model": node.get("model") or None,
        "access_mode": node.get("access_mode") or "web_only",
        "access_label": ACCESS_LABELS.get(node.get("access_mode") or "web_only", "人工登记"),
        "deploy_mode": node.get("deploy_mode") or "attached",
        "management_ip": node.get("management_ip") or None,
        "mgmt_url": node.get("mgmt_url") or None,
        "addresses": list(node.get("addresses") or []),
        "vips": list(node.get("vips") or []),
        "connections": list(node.get("connections") or []),
        "notes": node.get("notes") or None,
        "collected": False,
        "basis": "manual_declaration",
    }


def _norm_port(name: str | None) -> str:
    return (name or "").strip().casefold()


def _port_matches(declared: str | None, observed: str | None) -> bool:
    if not declared:
        return True  # Omitted peer_port matches any port on the declared peer device.
    if not observed:
        return False
    return _norm_port(declared) == _norm_port(observed)


def _node_all_ips(node: dict[str, Any]) -> list[str]:
    ips: list[str] = []
    if node.get("management_ip"):
        ips.append(node["management_ip"])
    for addr in node.get("addresses") or []:
        if addr and addr not in ips:
            ips.append(addr)
    for item in node.get("vips") or []:
        vip = item.get("vip") if isinstance(item, dict) else None
        if vip and vip not in ips:
            ips.append(vip)
    return ips


def _match_graph_node(nodes: list[dict[str, Any]], peer_address: str) -> dict[str, Any] | None:
    target = (peer_address or "").strip()
    if not target:
        return None
    for node in nodes:
        if node.get("address") == target:
            return node
    for node in nodes:
        if target in (node.get("addresses") or []):
            return node
    return None


def _find_tp(node: dict[str, Any], port_name: str | None) -> tuple[str, str]:
    tps = node.get("tps") or []
    if port_name:
        want = _norm_port(port_name)
        for tp in tps:
            if _norm_port(tp.get("name")) == want:
                return tp["id"], tp["name"]
        return f"{node['id']}:manual-tp:{port_name}", port_name
    return f"{node['id']}:manual-tp:uplink", "端口未指定"


def _link_port_name(node_by_id: dict[str, dict[str, Any]], node_id: str, tp_id: str) -> str | None:
    node = node_by_id.get(node_id)
    if not node:
        return None
    for tp in node.get("tps") or []:
        if tp.get("id") == tp_id:
            return tp.get("name")
    return None


def overlay_graph(
    graph: dict[str, Any], manual_nodes: list[dict[str, Any]], base: str
) -> dict[str, Any]:
    """Return a copy of ``graph`` with manual nodes and links cleanly projected for the canvas."""
    if not manual_nodes:
        return graph
    nodes = [dict(n) for n in graph.get("nodes") or []]
    links = [dict(l) for l in graph.get("links") or []]
    node_by_id = {n["id"]: n for n in nodes}
    split_link_ids: set[str] = set()
    added_links: list[dict[str, Any]] = []

    for m in manual_nodes:
        m_id = manual_node_id(base, m["id"])
        conns = list(m.get("connections") or [])
        all_ips = _node_all_ips(m)
        tps = [
            {
                "id": f"{m_id}:tp:{idx}",
                "name": (c.get("local_port") or f"port{idx + 1}").strip(),
            }
            for idx, c in enumerate(conns)
        ]
        if not tps:
            tps = [{"id": f"{m_id}:tp:0", "name": "mgmt"}]

        canvas_node = {
            "id": m_id,
            "name": m["name"],
            "address": m.get("management_ip") or (all_ips[0] if all_ips else None),
            "addresses": all_ips,
            "vendor": m.get("vendor") or None,
            "model_family": m.get("model") or m.get("vendor") or None,
            "identity_status": "manual",
            "freshness": "manual",
            "manual_id": m["id"],
            "manual_role": m.get("role") or "appliance",
            "deploy_mode": m.get("deploy_mode") or "attached",
            "access_mode": m.get("access_mode") or "web_only",
            "mgmt_url": m.get("mgmt_url") or None,
            "vips": list(m.get("vips") or []),
            "connections": conns,
            "notes": m.get("notes") or None,
            "observed_at": m.get("updated_at") or m.get("created_at"),
            "tps": tps,
        }
        nodes.append(canvas_node)
        node_by_id[m_id] = canvas_node

        resolved_peers: list[tuple[int, dict[str, Any], dict[str, Any], str, str]] = []
        for idx, conn in enumerate(conns):
            peer = _match_graph_node(nodes, conn.get("peer_address", ""))
            if peer is None or peer["id"] == m_id:
                continue
            peer_tp_id, peer_port_label = _find_tp(peer, conn.get("peer_port"))
            resolved_peers.append((idx, conn, peer, peer_tp_id, peer_port_label))

        replaced_link_id: str | None = None
        if m.get("deploy_mode") == "inline" and len(resolved_peers) == 2:
            (_, c1, peer1, _, _), (_, c2, peer2, _, _) = resolved_peers
            pair = {peer1["id"], peer2["id"]}
            for link in links:
                if link["id"] in split_link_ids:
                    continue
                if {link.get("source"), link.get("target")} != pair:
                    continue
                src_port = _link_port_name(node_by_id, link["source"], link.get("source_tp", ""))
                dst_port = _link_port_name(node_by_id, link["target"], link.get("target_tp", ""))
                if link["source"] == peer1["id"]:
                    p1_ok = _port_matches(c1.get("peer_port"), src_port)
                    p2_ok = _port_matches(c2.get("peer_port"), dst_port)
                else:
                    p1_ok = _port_matches(c1.get("peer_port"), dst_port)
                    p2_ok = _port_matches(c2.get("peer_port"), src_port)
                if p1_ok and p2_ok:
                    replaced_link_id = link["id"]
                    split_link_ids.add(link["id"])
                    break

        for idx, conn, peer, peer_tp_id, peer_port_label in resolved_peers:
            local_tp = tps[idx]
            vlan_tag = f" · VLAN {conn['vlan']}" if conn.get("vlan") is not None else ""
            added_links.append(
                {
                    "id": f"{base}manual-link:{m['id']}:{idx}",
                    "source": peer["id"],
                    "target": m_id,
                    "source_tp": peer_tp_id,
                    "target_tp": local_tp["id"],
                    "freshness": "manual",
                    "observed_at": m.get("updated_at") or m.get("created_at"),
                    "link_type": "manual_inline" if m.get("deploy_mode") == "inline" else "manual_attached",
                    "direction": "bi",
                    "label": f"{peer_port_label} ⇄ {local_tp['name']}{vlan_tag}",
                    "ends": [
                        f"{peer.get('name') or peer.get('address')}:{peer_port_label}",
                        f"{m['name']}:{local_tp['name']}",
                    ],
                    "evidence": ["manual_declaration"],
                    "state": "manual",
                    "available": None,
                    "manual_id": m["id"],
                    **(
                        {"replaces_observed_link_id": replaced_link_id}
                        if replaced_link_id
                        else {}
                    ),
                }
            )

    kept_links = [l for l in links if l["id"] not in split_link_ids] + added_links
    return {
        **graph,
        "nodes": nodes,
        "links": kept_links,
        "manual_nodes": [manual_summary(m, base) for m in manual_nodes],
    }


def _match_ip(manual_nodes: list[dict[str, Any]], ip: str, base: str) -> list[dict[str, Any]]:
    hits = []
    for m in manual_nodes:
        matched_as = []
        vip_hits = []
        if m.get("management_ip") == ip:
            matched_as.append("management_ip")
        if ip in (m.get("addresses") or []):
            matched_as.append("address")
        for vip in m.get("vips") or []:
            if isinstance(vip, dict) and vip.get("vip") == ip:
                matched_as.append("vip")
                vip_hits.append(vip)
        if matched_as:
            hits.append(
                {
                    **manual_summary(m, base),
                    "matched_as": sorted(set(matched_as)),
                    **({"matched_vips": vip_hits} if vip_hits else {}),
                }
            )
    return hits


def _match_backend(manual_nodes: list[dict[str, Any]], ip: str, base: str) -> list[dict[str, Any]]:
    services = []
    for m in manual_nodes:
        for vip in m.get("vips") or []:
            if isinstance(vip, dict) and ip in (vip.get("backends") or []):
                services.append(
                    {
                        "manual_node": manual_summary(m, base),
                        "vip": vip.get("vip"),
                        "port": vip.get("port"),
                        "protocol": vip.get("protocol"),
                        "backends": list(vip.get("backends") or []),
                        "note": vip.get("note"),
                    }
                )
    return services


def annotate_locate(
    result: dict[str, Any], manual_nodes: list[dict[str, Any]], base: str
) -> dict[str, Any]:
    """Enrich a ``locate`` result with matching manual nodes or VIP/backend declarations."""
    if not manual_nodes or result.get("kind") != "ip":
        return result
    query = result.get("query")
    if not query:
        return result
    ip_hits = _match_ip(manual_nodes, query, base)
    backend_hits = _match_backend(manual_nodes, query, base)
    if not ip_hits and not backend_hits:
        return result
    enriched = deepcopy(result)
    if ip_hits:
        enriched["manual_nodes"] = ip_hits
        for hit in ip_hits:
            enriched.setdefault("locations", []).append(
                {
                    "status": "manual_node",
                    "device": hit,
                    "matched_as": hit["matched_as"],
                    **({"matched_vips": hit["matched_vips"]} if hit.get("matched_vips") else {}),
                    "basis": "manual_declaration",
                }
            )
        if enriched.get("status") in {"not_found", "external"}:
            enriched["status"] = "manual_node"
            enriched["note"] = (
                "该地址匹配人工登记的非采集设备（如 WAF/负载均衡/仅 Web 设备），"
                "其内部转发与策略未通过 SSH/NETCONF 采集，请结合 Web 控制台人工核查。"
            )
    if backend_hits:
        enriched["behind_manual_services"] = backend_hits
    return enriched


def _inline_matches_hop(
    m: dict[str, Any],
    a_addr: str | None,
    a_port: str | None,
    b_addr: str | None,
    b_port: str | None,
) -> bool:
    if m.get("deploy_mode") != "inline" or not a_addr or not b_addr:
        return False
    conns = list(m.get("connections") or [])
    if len(conns) != 2:
        return False
    c1, c2 = conns[0], conns[1]
    p1_addr, p2_addr = c1.get("peer_address"), c2.get("peer_address")
    if p1_addr == a_addr and p2_addr == b_addr:
        return _port_matches(c1.get("peer_port"), a_port) and _port_matches(
            c2.get("peer_port"), b_port
        )
    if p1_addr == b_addr and p2_addr == a_addr:
        return _port_matches(c1.get("peer_port"), b_port) and _port_matches(
            c2.get("peer_port"), a_port
        )
    return False


def _attached_on_port(m: dict[str, Any], dev_addr: str | None, port: str | None) -> bool:
    if not dev_addr:
        return False
    for conn in m.get("connections") or []:
        if conn.get("peer_address") == dev_addr and _port_matches(conn.get("peer_port"), port):
            return True
    return False


def annotate_trace(
    result: dict[str, Any], manual_nodes: list[dict[str, Any]], base: str
) -> dict[str, Any]:
    """Attach inline/endpoint manual-device warnings to a path trace (never faking complete)."""
    if not manual_nodes:
        return result
    enriched = deepcopy(result)
    extra_gaps: list[dict[str, Any]] = []

    src_hits = _match_ip(manual_nodes, enriched.get("src", ""), base)
    dst_hits = _match_ip(manual_nodes, enriched.get("dst", ""), base)
    src_backends = _match_backend(manual_nodes, enriched.get("src", ""), base)
    dst_backends = _match_backend(manual_nodes, enriched.get("dst", ""), base)
    if src_hits or dst_hits or src_backends or dst_backends:
        enriched["manual_endpoints"] = {
            **({"src": src_hits} if src_hits else {}),
            **({"dst": dst_hits} if dst_hits else {}),
            **({"src_behind_services": src_backends} if src_backends else {}),
            **({"dst_behind_services": dst_backends} if dst_backends else {}),
        }

    for dir_name in ("forward", "reverse"):
        direction = enriched.get(dir_name)
        if not isinstance(direction, dict):
            continue
        dir_dst = direction.get("to") or (enriched["dst"] if dir_name == "forward" else enriched["src"])
        dir_dst_hits = _match_ip(manual_nodes, dir_dst, base) if dir_dst else []
        added_gap_in_dir = False

        for branch in direction.get("paths") or []:
            hops = branch.get("hops") or []
            # 1. Check inline transparent middleboxes sitting between consecutive L3 hops.
            for idx in range(len(hops) - 1):
                hop = hops[idx]
                nxt = hops[idx + 1]
                a_addr = (hop.get("device") or {}).get("address")
                b_addr = (nxt.get("device") or {}).get("address")
                a_port = hop.get("out_interface")
                b_port = nxt.get("in_interface")
                for m in manual_nodes:
                    if _inline_matches_hop(m, a_addr, a_port, b_addr, b_port):
                        summary = manual_summary(m, base)
                        gap = {
                            "status": "manual_inline_device",
                            "manual_node": summary,
                            "between": [
                                f"{(hop.get('device') or {}).get('name') or a_addr}:{a_port or '?'}",
                                f"{(nxt.get('device') or {}).get('name') or b_addr}:{b_port or '?'}",
                            ],
                            "reason": (
                                f"链路经过人工登记的透明串接设备 {summary['name']}"
                                f"（{summary['role_label']} · {summary['access_label']}），"
                                "设备内部策略与转发状态无法采集，请人工登录 Web 核查"
                            ),
                        }
                        hop.setdefault("gaps", []).append(gap)
                        extra_gaps.append({"direction": dir_name, "device": hop["device"], **gap})
                        added_gap_in_dir = True

            # 2. Check branch termination against manual next-hop / VIP / attached appliance.
            end = branch.get("end") or {}
            last_hop = hops[-1] if hops else None
            end_status = end.get("status")
            matched_end: list[dict[str, Any]] = []
            if end_status == "unmanaged_next_hop" and end.get("next_hop"):
                matched_end = _match_ip(manual_nodes, end["next_hop"], base)
            elif end_status in {"endpoint_unresolved", "delivered"} and dir_dst_hits:
                matched_end = dir_dst_hits
            elif end_status == "endpoint_unresolved" and last_hop:
                last_addr = (last_hop.get("device") or {}).get("address")
                last_out = end.get("interface") or last_hop.get("out_interface")
                matched_end = [
                    manual_summary(m, base)
                    for m in manual_nodes
                    if _attached_on_port(m, last_addr, last_out)
                ]

            if matched_end:
                end["manual_node"] = matched_end[0]
                if len(matched_end) > 1:
                    end["manual_nodes"] = matched_end
                if end_status == "delivered" and last_hop:
                    gap = {
                        "status": "manual_endpoint_uncollected",
                        "manual_node": matched_end[0],
                        "reason": (
                            f"目的地址归属人工登记设备 {matched_end[0]['name']}"
                            f"（{matched_end[0]['role_label']} · {matched_end[0]['access_label']}），"
                            "其内部转发、VIP 负载或安全策略未采集，请登录 Web 控制台核查"
                        ),
                    }
                    last_hop.setdefault("gaps", []).append(gap)
                    extra_gaps.append({"direction": dir_name, "device": last_hop["device"], **gap})
                    added_gap_in_dir = True

        if added_gap_in_dir and direction.get("status") == "complete":
            direction["status"] = "partial"

    if extra_gaps:
        enriched["gaps"] = [*(enriched.get("gaps") or []), *extra_gaps]
    return enriched
