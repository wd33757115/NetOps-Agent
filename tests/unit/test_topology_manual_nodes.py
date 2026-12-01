"""Tests for operator-declared non-collectable manual nodes (WAF, load balancers, etc.)."""

from __future__ import annotations

from src.apps.topology.backend.model.manual_overlay import (
    annotate_locate,
    annotate_trace,
    overlay_graph,
)
from src.apps.topology.backend.schemas import ManualNodeCreate

BASE = "urn:test:manual:"


def _base_graph():
    return {
        "nodes": [
            {
                "id": BASE + "device:usg",
                "name": "USG-1",
                "address": "192.168.79.12",
                "identity_status": "collected",
                "freshness": "observed",
                "tps": [
                    {"id": BASE + "tp:usg:0", "name": "GE0/0/0"},
                    {"id": BASE + "tp:usg:1", "name": "GE0/0/1"},
                ],
            },
            {
                "id": BASE + "device:ce",
                "name": "CE-1",
                "address": "192.168.79.13",
                "identity_status": "collected",
                "freshness": "observed",
                "tps": [
                    {"id": BASE + "tp:ce:1", "name": "GE1/0/1"},
                    {"id": BASE + "tp:ce:5", "name": "GE1/0/5"},
                ],
            },
        ],
        "links": [
            {
                "id": BASE + "l2-link:usg-ce",
                "source": BASE + "device:usg",
                "target": BASE + "device:ce",
                "source_tp": BASE + "tp:usg:1",
                "target_tp": BASE + "tp:ce:1",
                "freshness": "observed",
                "label": "GE0/0/1 ⇄ GE1/0/1",
            }
        ],
    }


def test_inline_waf_splits_observed_link_and_flags_trace():
    waf = {
        "id": "waf001",
        "name": "生产 WAF-01",
        "role": "waf",
        "vendor": "长亭",
        "model": "SafeLine",
        "access_mode": "web_only",
        "deploy_mode": "inline",
        "management_ip": "192.168.79.50",
        "mgmt_url": "https://192.168.79.50:9443",
        "addresses": [],
        "vips": [],
        "connections": [
            {"local_port": "eth0", "peer_address": "192.168.79.12", "peer_port": "GE0/0/1"},
            {"local_port": "eth1", "peer_address": "192.168.79.13", "peer_port": "GE1/0/1"},
        ],
        "notes": "透明桥模式，拦截日志看 Web 控制台",
    }
    graph = overlay_graph(_base_graph(), [waf], BASE)
    assert len(graph["nodes"]) == 3
    manual_node = next(n for n in graph["nodes"] if n["identity_status"] == "manual")
    assert manual_node["manual_role"] == "waf"
    assert manual_node["deploy_mode"] == "inline"
    # Original observed link was split into 2 manual inline links connecting USG <-> WAF <-> CE.
    assert len(graph["links"]) == 2
    assert all(l["link_type"] == "manual_inline" for l in graph["links"])
    assert all(l["replaces_observed_link_id"] == BASE + "l2-link:usg-ce" for l in graph["links"])
    targets = {(l["source"], l["target"]) for l in graph["links"]}
    assert (BASE + "device:usg", BASE + "manual:waf001") in targets
    assert (BASE + "device:ce", BASE + "manual:waf001") in targets

    # Path trace crossing CE-1(GE1/0/1) -> USG-1(GE0/0/1) must attach manual_inline_device
    # and honestly downgrade complete -> partial!
    raw_trace = {
        "src": "10.1.10.10",
        "dst": "203.0.113.1",
        "forward": {
            "to": "203.0.113.1",
            "status": "complete",
            "paths": [
                {
                    "hops": [
                        {
                            "device": {"node_id": BASE + "device:ce", "name": "CE-1", "address": "192.168.79.13"},
                            "in_interface": "Vlanif10",
                            "out_interface": "GE1/0/1",
                        },
                        {
                            "device": {"node_id": BASE + "device:usg", "name": "USG-1", "address": "192.168.79.12"},
                            "in_interface": "GE0/0/1",
                            "out_interface": "GE0/0/0",
                        },
                    ],
                    "end": {"status": "delivered"},
                }
            ],
        },
        "reverse": {"to": "10.1.10.10", "status": "complete", "paths": []},
        "gaps": [],
    }
    annotated = annotate_trace(raw_trace, [waf], BASE)
    assert annotated["forward"]["status"] == "partial"
    hop0_gaps = annotated["forward"]["paths"][0]["hops"][0]["gaps"]
    assert any(g["status"] == "manual_inline_device" and g["manual_node"]["name"] == "生产 WAF-01" for g in hop0_gaps)
    assert any(g["status"] == "manual_inline_device" for g in annotated["gaps"])


def test_attached_load_balancer_vip_and_backend_enrichment():
    lb = {
        "id": "lb001",
        "name": "F5-业务负载",
        "role": "lb",
        "vendor": "F5",
        "model": "BIG-IP i5800",
        "access_mode": "web_only",
        "deploy_mode": "attached",
        "management_ip": "192.168.79.60",
        "mgmt_url": "https://192.168.79.60",
        "addresses": ["10.1.20.50"],
        "vips": [
            {
                "vip": "10.1.20.100",
                "protocol": "https",
                "port": 443,
                "backends": ["10.1.20.10", "10.1.20.11"],
                "note": "门户 HTTPS",
            }
        ],
        "connections": [
            {"local_port": "1.1", "peer_address": "192.168.79.13", "peer_port": "GE1/0/5", "vlan": 20}
        ],
        "notes": "单臂旁挂在 CE-1",
    }
    graph = overlay_graph(_base_graph(), [lb], BASE)
    # Observed link stays intact + 1 attached link to CE-1.
    assert len(graph["links"]) == 2
    assert any(l["id"] == BASE + "l2-link:usg-ce" for l in graph["links"])
    manual_link = next(l for l in graph["links"] if l["freshness"] == "manual")
    assert manual_link["link_type"] == "manual_attached"
    assert "VLAN 20" in manual_link["label"]

    # Locating VIP 10.1.20.100 upgrades not_found -> manual_node with VIP backends.
    loc_vip = annotate_locate(
        {"query": "10.1.20.100", "kind": "ip", "status": "not_found", "router_interfaces": [], "locations": []},
        [lb],
        BASE,
    )
    assert loc_vip["status"] == "manual_node"
    assert loc_vip["manual_nodes"][0]["name"] == "F5-业务负载"
    assert loc_vip["manual_nodes"][0]["matched_as"] == ["vip"]
    assert loc_vip["manual_nodes"][0]["matched_vips"][0]["backends"] == ["10.1.20.10", "10.1.20.11"]

    # Locating backend server 10.1.20.10 attaches behind_manual_services without overwriting confirmed status.
    loc_backend = annotate_locate(
        {"query": "10.1.20.10", "kind": "ip", "status": "confirmed", "router_interfaces": [], "locations": []},
        [lb],
        BASE,
    )
    assert loc_backend["status"] == "confirmed"
    assert loc_backend["behind_manual_services"][0]["vip"] == "10.1.20.100"

    # Trace ending at unmanaged_next_hop 10.1.20.50 identifies F5-业务负载 on the end node.
    raw_trace = {
        "src": "10.1.10.10",
        "dst": "10.1.20.100",
        "forward": {
            "to": "10.1.20.100",
            "status": "partial",
            "paths": [
                {
                    "hops": [
                        {
                            "device": {"node_id": BASE + "device:ce", "name": "CE-1", "address": "192.168.79.13"},
                            "in_interface": "Vlanif10",
                            "out_interface": "Vlanif20",
                        }
                    ],
                    "end": {"status": "unmanaged_next_hop", "next_hop": "10.1.20.50"},
                }
            ],
        },
        "reverse": {"to": "10.1.10.10", "status": "no_gateway", "paths": []},
        "gaps": [],
    }
    traced = annotate_trace(raw_trace, [lb], BASE)
    assert traced["forward"]["paths"][0]["end"]["manual_node"]["name"] == "F5-业务负载"
    assert traced["manual_endpoints"]["dst"][0]["matched_as"] == ["vip"]


def test_manual_node_schema_validation():
    payload = ManualNodeCreate(
        name=" 生产WAF ",
        role="waf",
        deploy_mode="inline",
        access_mode="web_only",
        management_ip="192.168.79.50",
        mgmt_url="https://192.168.79.50:9443",
        addresses=["10.1.20.50", "10.1.20.50"],
        vips=[{"vip": "10.1.20.100", "protocol": "https", "port": 443, "backends": ["10.1.20.10"]}],
        connections=[{"local_port": "eth0", "peer_address": "192.168.79.12", "peer_port": "GE0/0/1"}],
    )
    assert payload.name == "生产WAF"
    assert payload.addresses == ["10.1.20.50"]
