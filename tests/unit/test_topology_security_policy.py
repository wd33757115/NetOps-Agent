"""Stage 2 tests: firewall zone security policy evaluation, L2 VLAN cross-check (F1),
and SVI down diagnostic calibration (F5)."""

from pathlib import Path

from src.apps.netconf_api.backend import standard
from src.apps.topology.backend.model.path import trace
from src.apps.topology.backend.model.security_policy import evaluate
from src.apps.topology.backend.model.standard_tables import zone_rows

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures" / "netconf" / "huawei-yunshan"
BASE = "urn:test:stage2:"


def _usg_zone_facts():
    mapping = standard.shipped()["huawei_yunshan"]
    replies = [
        (FIXTURES / "usg-security-policy.xml").read_text("utf-8"),
        (FIXTURES / "usg-address-set.xml").read_text("utf-8"),
        (FIXTURES / "usg-service-set.xml").read_text("utf-8"),
    ]
    records, problems = standard.convert(mapping, replies)
    assert problems == []
    facts = zone_rows(records)
    facts["security_zones"] = [
        {"ifname": "Eth-Trunk1.10", "zone": "trust"},
        {"ifname": "GE0/0/1", "zone": "untrust"},
    ]
    return facts


def test_security_policy_fixture_projection_and_evaluation():
    facts = _usg_zone_facts()
    rules = {r["name"]: r for r in facts["security_policies"]}
    assert list(rules) == ["ospf", "nay-any", "probe-deny-http", "probe-permit-sets"]
    assert facts["security_policy_default"] == {"action": "deny", "hit_count": 0}
    assert rules["probe-deny-http"]["sources"] == ["10.1.10.0/24"]
    assert rules["probe-deny-http"]["destinations"] == ["203.0.113.1/32"]
    assert rules["probe-deny-http"]["services"] == [{"protocol": 6, "dst_ports": [80, 80]}]
    assert rules["probe-permit-sets"]["sources"] == ["10.1.10.0/24"]
    assert {"protocol": 1} in rules["probe-permit-sets"]["services"]
    assert {"protocol": 6, "dst_ports": [80, 80]} in rules["probe-permit-sets"]["services"]
    assert {"protocol": 6, "dst_ports": [443, 443]} in rules["probe-permit-sets"]["services"]

    # Original order: nay-any permits TCP/80 before probe-deny-http is reached.
    outcome = evaluate(
        facts,
        "Eth-Trunk1.10",
        "GE0/0/1",
        {"src": "10.1.10.10", "dst": "203.0.113.1", "protocol": 6, "dst_port": 80},
    )
    assert outcome["result"] == "permit"
    assert outcome["rule"] == "nay-any"
    assert outcome["source_zone"] == "trust"
    assert outcome["destination_zone"] == "untrust"

    # Reorder probe-deny-http ahead of nay-any: HTTP is denied, HTTPS falls through to nay-any.
    reordered = {
        **facts,
        "security_policies": [
            {**rules["probe-deny-http"], "order": 0},
            {**rules["probe-permit-sets"], "order": 1},
            {**rules["nay-any"], "order": 2},
        ],
    }
    denied = evaluate(
        reordered,
        "Eth-Trunk1.10",
        "GE0/0/1",
        {"src": "10.1.10.10", "dst": "203.0.113.1", "protocol": 6, "dst_port": 80},
    )
    assert denied["result"] == "deny"
    assert denied["rule"] == "probe-deny-http"

    # Missing port when flow matches prefix & zone -> honest undetermined, never guess.
    undecided = evaluate(
        reordered,
        "Eth-Trunk1.10",
        "GE0/0/1",
        {"src": "10.1.10.10", "dst": "203.0.113.1", "protocol": 6, "dst_port": None},
    )
    assert undecided["result"] == "undetermined"
    assert undecided["rule"] == "probe-deny-http"
    assert "dst_port" in undecided["needs"]

    # HTTPS skips probe-deny-http and matches probe-permit-sets via expanded probe-web service-set.
    permitted_https = evaluate(
        reordered,
        "Eth-Trunk1.10",
        "GE0/0/1",
        {"src": "10.1.10.10", "dst": "203.0.113.1", "protocol": 6, "dst_port": 443},
    )
    assert permitted_https["result"] == "permit"
    assert permitted_https["rule"] == "probe-permit-sets"

    # Inter-zone fallthrough hits default deny; intra-zone fallthrough permits.
    strict = {**facts, "security_policies": [{**rules["probe-permit-sets"], "order": 0}]}
    default_denied = evaluate(
        strict,
        "Eth-Trunk1.10",
        "GE0/0/1",
        {"src": "10.1.20.10", "dst": "203.0.113.1", "protocol": 6, "dst_port": 443},
    )
    assert default_denied["result"] == "deny"
    assert default_denied["rule"] == "default"

    intra = evaluate(
        strict,
        "Eth-Trunk1.10",
        "Eth-Trunk1.10",
        {"src": "10.1.10.10", "dst": "10.1.10.20", "protocol": 6, "dst_port": 80},
    )
    assert intra["result"] == "permit"
    assert intra["rule"] == "intra-zone-default"


def test_security_policy_unsupported_condition_marks_undetermined():
    facts = {
        "security_zones": [
            {"ifname": "GE0/0/1", "zone": "trust"},
            {"ifname": "GE0/0/2", "zone": "untrust"},
        ],
        "security_policies": [
            {
                "name": "app-filter",
                "order": 0,
                "enabled": True,
                "action": "deny",
                "source_zones": ["trust"],
                "destination_zones": ["untrust"],
                "sources": [],
                "destinations": [],
                "services": [],
                "unsupported": ["unread:application=wechat"],
            }
        ],
        "security_policy_default": {"action": "deny"},
    }
    outcome = evaluate(
        facts,
        "GE0/0/1",
        "GE0/0/2",
        {"src": "10.0.0.1", "dst": "203.0.113.1", "protocol": 6, "dst_port": 443},
    )
    assert outcome["result"] == "undetermined"
    assert outcome["rule"] == "app-filter"
    assert "unread:application=wechat" in outcome["needs"]


def _fw_router_pair(security_policies=None, default_action="deny"):
    """Minimal 2-device topology: client(10.1.10.10) -> FW -> R1 -> server(10.1.20.20)."""
    fw = {
        "platform": "vrp",
        "lldp_local": {"chassis_id": "00:11:22:33:44:01", "hostname": "USG-1"},
        "lldp": [
            {
                "local_if": "GE0/0/1",
                "remote_chassis_id": "00:11:22:33:44:02",
                "remote_port_id": "GE0/0/0",
                "remote_sysname": "AR-1",
            }
        ],
        "interfaces": [
            {"ifname": "GE0/0/0", "type": "ethernet", "admin_status": "up", "oper_status": "up"},
            {"ifname": "GE0/0/1", "type": "ethernet", "admin_status": "up", "oper_status": "up"},
        ],
        "ip": [
            {"ifname": "GE0/0/0", "vrf": "default", "address": "10.1.10.1", "prefix_len": 24},
            {"ifname": "GE0/0/1", "vrf": "default", "address": "10.0.12.1", "prefix_len": 30},
        ],
        "arp": [
            {"ifname": "GE0/0/0", "vrf": "default", "ip": "10.1.10.10", "mac": "aa:bb:cc:00:00:10"},
            {"ifname": "GE0/0/1", "vrf": "default", "ip": "10.0.12.2", "mac": "00:11:22:33:44:02"},
        ],
        "routes": [
            {
                "vrf": "default",
                "prefix": "10.1.10.0/24",
                "protocol": "direct",
                "next_hops": [{"ip": "10.1.10.1", "ifname": "GE0/0/0", "vrf": "default"}],
            },
            {
                "vrf": "default",
                "prefix": "10.1.20.0/24",
                "protocol": "ospf",
                "next_hops": [{"ip": "10.0.12.2", "ifname": "GE0/0/1", "vrf": "default"}],
            },
        ],
        "acl_rules": [],
        "acl_bindings": [],
        "nat_rules": [],
        "nat_bindings": [],
        "pbr_rules": [],
        "pbr_bindings": [],
        "security_zones": [
            {"ifname": "GE0/0/0", "zone": "trust"},
            {"ifname": "GE0/0/1", "zone": "untrust"},
        ],
    }
    if security_policies is not None:
        fw["security_policies"] = security_policies
        fw["security_policy_default"] = {"action": default_action}

    r1 = {
        "platform": "vrp",
        "lldp_local": {"chassis_id": "00:11:22:33:44:02", "hostname": "AR-1"},
        "lldp": [
            {
                "local_if": "GE0/0/0",
                "remote_chassis_id": "00:11:22:33:44:01",
                "remote_port_id": "GE0/0/1",
                "remote_sysname": "USG-1",
            }
        ],
        "interfaces": [
            {"ifname": "GE0/0/0", "type": "ethernet", "admin_status": "up", "oper_status": "up"},
            {"ifname": "GE0/0/1", "type": "ethernet", "admin_status": "up", "oper_status": "up"},
        ],
        "ip": [
            {"ifname": "GE0/0/0", "vrf": "default", "address": "10.0.12.2", "prefix_len": 30},
            {"ifname": "GE0/0/1", "vrf": "default", "address": "10.1.20.1", "prefix_len": 24},
        ],
        "arp": [
            {"ifname": "GE0/0/0", "vrf": "default", "ip": "10.0.12.1", "mac": "00:11:22:33:44:01"},
            {"ifname": "GE0/0/1", "vrf": "default", "ip": "10.1.20.20", "mac": "aa:bb:cc:00:00:20"},
        ],
        "routes": [
            {
                "vrf": "default",
                "prefix": "10.1.20.0/24",
                "protocol": "direct",
                "next_hops": [{"ip": "10.1.20.1", "ifname": "GE0/0/1", "vrf": "default"}],
            },
            {
                "vrf": "default",
                "prefix": "10.1.10.0/24",
                "protocol": "ospf",
                "next_hops": [{"ip": "10.0.12.1", "ifname": "GE0/0/0", "vrf": "default"}],
            },
        ],
        "acl_rules": [],
        "acl_bindings": [],
        "nat_rules": [],
        "nat_bindings": [],
        "pbr_rules": [],
        "pbr_bindings": [],
        "security_zones": [],
    }
    return {"192.168.79.12": fw, "192.168.79.11": r1}


def test_trace_path_security_policy_deny_and_stateful_permit():
    deny_http = [
        {
            "name": "block-http",
            "order": 0,
            "enabled": True,
            "action": "deny",
            "source_zones": ["trust"],
            "destination_zones": ["untrust"],
            "sources": ["10.1.10.0/24"],
            "destinations": ["10.1.20.0/24"],
            "services": [{"protocol": 6, "dst_ports": [80, 80]}],
        },
        {
            "name": "allow-https",
            "order": 1,
            "enabled": True,
            "action": "permit",
            "source_zones": ["trust"],
            "destination_zones": ["untrust"],
            "sources": ["10.1.10.0/24"],
            "destinations": ["10.1.20.0/24"],
            "services": [{"protocol": 6, "dst_ports": [443, 443]}],
        },
    ]
    devices = _fw_router_pair(security_policies=deny_http, default_action="deny")

    # HTTP is blocked by security policy.
    blocked = trace(devices, BASE, "10.1.10.10", "10.1.20.20", protocol="tcp", dst_port=80)
    assert blocked["forward"]["status"] == "blocked"
    assert blocked["forward"]["paths"][0]["end"]["status"] == "denied_by_security_policy"
    assert blocked["forward"]["paths"][0]["end"]["rule"] == "block-http"
    assert not any(g["status"] == "security_policy_not_evaluated" for g in blocked["gaps"])

    # HTTPS is permitted forward AND reply passes firewall via stateful session (despite default deny!).
    allowed = trace(devices, BASE, "10.1.10.10", "10.1.20.20", protocol="tcp", dst_port=443)
    assert allowed["forward"]["status"] == "complete"
    fw_fwd = allowed["forward"]["paths"][0]["hops"][0]
    assert fw_fwd["security_policy"]["result"] == "permit"
    assert fw_fwd["security_policy"]["rule"] == "allow-https"

    assert allowed["reverse"]["status"] == "complete"
    fw_rev = allowed["reverse"]["paths"][0]["hops"][1]
    assert fw_rev["security_policy"]["result"] == "permit"
    assert fw_rev["security_policy"]["basis"] == "stateful_session"

    # Backward compatibility: device without security_policies still reports security_policy_not_evaluated.
    legacy = _fw_router_pair(security_policies=None)
    legacy_trace = trace(legacy, BASE, "10.1.10.10", "10.1.20.20", protocol="tcp", dst_port=443)
    assert any(g["status"] == "security_policy_not_evaluated" for g in legacy_trace["gaps"])


def test_trace_path_f1_l2_vlan_crosscheck_catches_unforwarded_vlan():
    """F1 regression: L3 SVI/subinterface route still up while L2 trunk drops VLAN 100."""
    def build(allowed_vlans):
        ce = {
            "platform": "vrp",
            "lldp_local": {"chassis_id": "00:11:22:33:44:13", "hostname": "CE-1"},
            "lldp": [
                {
                    "local_if": "GE1/0/1",
                    "remote_chassis_id": "00:11:22:33:44:12",
                    "remote_port_id": "GE0/0/1",
                    "remote_sysname": "USG-1",
                }
            ],
            "interfaces": [
                {"ifname": "GE1/0/1", "type": "ethernet", "admin_status": "up", "oper_status": "up"},
                {"ifname": "GE1/0/3", "type": "ethernet", "admin_status": "up", "oper_status": "up", "access_vlan": 10},
                {"ifname": "Eth-Trunk1", "type": "lag", "admin_status": "up", "oper_status": "up"},
                {"ifname": "Vlanif10", "type": "vlanif", "admin_status": "up", "oper_status": "up"},
                {"ifname": "Vlanif100", "type": "vlanif", "admin_status": "up", "oper_status": "up", "mac": "00:11:22:33:44:13"},
            ],
            "lag": [
                {
                    "ifname": "Eth-Trunk1",
                    "members": ["GE1/0/1"],
                    "bundled": ["GE1/0/1"],
                    "member_flags": {"GE1/0/1": "selected"},
                }
            ],
            "vlan": [{"vlan_id": 10}, {"vlan_id": 100}],
            "trunk": {
                "ports": [
                    {
                        "ifname": "Eth-Trunk1",
                        "raw_name": "Eth-Trunk1",
                        "l2_mode": "trunk",
                        "encapsulation": "dot1q",
                        "native_vlan": 1,
                        "trunk_vlans": allowed_vlans,
                    }
                ],
                "invalid_ports": [],
            },
            "ip": [
                {"ifname": "Vlanif10", "vrf": "default", "address": "10.1.10.1", "prefix_len": 24},
                {"ifname": "Vlanif100", "vrf": "default", "address": "10.1.100.2", "prefix_len": 30},
            ],
            "arp": [
                {"ifname": "Vlanif10", "vrf": "default", "ip": "10.1.10.10", "mac": "aa:bb:cc:00:00:10"},
                {"ifname": "Vlanif100", "vrf": "default", "ip": "10.1.100.1", "mac": "00:11:22:33:44:12"},
            ],
            "routes": [
                {
                    "vrf": "default",
                    "prefix": "10.1.10.0/24",
                    "protocol": "direct",
                    "next_hops": [{"ip": "10.1.10.1", "ifname": "Vlanif10", "vrf": "default"}],
                },
                {
                    "vrf": "default",
                    "prefix": "10.1.20.0/24",
                    "protocol": "ospf",
                    "next_hops": [{"ip": "10.1.100.1", "ifname": "Vlanif100", "vrf": "default"}],
                },
            ],
            "acl_rules": [],
            "acl_bindings": [],
            "nat_rules": [],
            "nat_bindings": [],
            "pbr_rules": [],
            "pbr_bindings": [],
            "security_zones": [],
        }
        usg = {
            "platform": "vrp",
            "lldp_local": {"chassis_id": "00:11:22:33:44:12", "hostname": "USG-1"},
            "lldp": [
                {
                    "local_if": "GE0/0/1",
                    "remote_chassis_id": "00:11:22:33:44:13",
                    "remote_port_id": "GE1/0/1",
                    "remote_sysname": "CE-1",
                }
            ],
            "interfaces": [
                {"ifname": "GE0/0/1", "type": "ethernet", "admin_status": "up", "oper_status": "up"},
                {"ifname": "Eth-Trunk1", "type": "lag", "admin_status": "up", "oper_status": "up"},
                {
                    "ifname": "Eth-Trunk1.100",
                    "type": "ethernet",
                    "admin_status": "up",
                    "oper_status": "up",
                    "mac": "00:11:22:33:44:12",
                    "parent_interface": "Eth-Trunk1",
                    "outer_vlan_id": 100,
                },
                {"ifname": "GE0/0/2", "type": "ethernet", "admin_status": "up", "oper_status": "up"},
            ],
            "lag": [
                {
                    "ifname": "Eth-Trunk1",
                    "members": ["GE0/0/1"],
                    "bundled": ["GE0/0/1"],
                    "member_flags": {"GE0/0/1": "selected"},
                }
            ],
            "ip": [
                {"ifname": "Eth-Trunk1.100", "vrf": "default", "address": "10.1.100.1", "prefix_len": 30},
                {"ifname": "GE0/0/2", "vrf": "default", "address": "10.1.20.1", "prefix_len": 24},
            ],
            "arp": [
                {"ifname": "Eth-Trunk1.100", "vrf": "default", "ip": "10.1.100.2", "mac": "00:11:22:33:44:13"},
                {"ifname": "GE0/0/2", "vrf": "default", "ip": "10.1.20.20", "mac": "aa:bb:cc:00:00:20"},
            ],
            "routes": [
                {
                    "vrf": "default",
                    "prefix": "10.1.20.0/24",
                    "protocol": "direct",
                    "next_hops": [{"ip": "10.1.20.1", "ifname": "GE0/0/2", "vrf": "default"}],
                },
                {
                    "vrf": "default",
                    "prefix": "10.1.10.0/24",
                    "protocol": "ospf",
                    "next_hops": [{"ip": "10.1.100.2", "ifname": "Eth-Trunk1.100", "vrf": "default"}],
                },
            ],
            "acl_rules": [],
            "acl_bindings": [],
            "nat_rules": [],
            "nat_bindings": [],
            "pbr_rules": [],
            "pbr_bindings": [],
            "security_zones": [],
        }
        return {"192.168.79.13": ce, "192.168.79.12": usg}

    ok = trace(build("1,10,100"), BASE, "10.1.10.10", "10.1.20.20")
    assert ok["forward"]["paths"][0]["end"]["status"] == "delivered"
    assert not any(g["status"] == "l2_vlan_not_forwarded" for g in ok["gaps"])

    broken = trace(build("1,10"), BASE, "10.1.10.10", "10.1.20.20")
    assert broken["forward"]["status"] == "partial"
    l2_gaps = [g for g in broken["gaps"] if g["status"] == "l2_vlan_not_forwarded"]
    assert len(l2_gaps) == 2  # caught on both forward (CE->USG) and reverse (USG->CE)
    assert l2_gaps[0]["vlan"] == 100
    assert l2_gaps[0]["port"] == "Eth-Trunk1"


def test_trace_path_f5_svi_down_reports_no_active_vlan_members():
    """F5 calibration: down SVI with no UP member ports carries vlan_diag hint."""
    ce = {
        "platform": "vrp",
        "lldp_local": {"chassis_id": "00:11:22:33:44:13", "hostname": "CE-1"},
        "lldp": [],
        "interfaces": [
            {"ifname": "GE1/0/3", "type": "ethernet", "admin_status": "up", "oper_status": "up", "access_vlan": 10},
            {"ifname": "GE1/0/4", "type": "ethernet", "admin_status": "up", "oper_status": "up", "access_vlan": 30},
            {"ifname": "Vlanif10", "type": "vlanif", "admin_status": "up", "oper_status": "up"},
            {"ifname": "Vlanif20", "type": "vlanif", "admin_status": "up", "oper_status": "down"},
        ],
        "vlan": [{"vlan_id": 10}, {"vlan_id": 20}, {"vlan_id": 30}],
        "ip": [
            {"ifname": "Vlanif10", "vrf": "default", "address": "10.1.10.1", "prefix_len": 24},
            {"ifname": "Vlanif20", "vrf": "default", "address": "10.1.20.1", "prefix_len": 24},
        ],
        "arp": [
            {"ifname": "Vlanif10", "vrf": "default", "ip": "10.1.10.10", "mac": "aa:bb:cc:00:00:10"},
        ],
        "routes": [
            {
                "vrf": "default",
                "prefix": "10.1.10.0/24",
                "protocol": "direct",
                "next_hops": [{"ip": "10.1.10.1", "ifname": "Vlanif10", "vrf": "default"}],
            },
            {
                "vrf": "default",
                "prefix": "10.1.20.0/24",
                "protocol": "direct",
                "next_hops": [{"ip": "10.1.20.1", "ifname": "Vlanif20", "vrf": "default"}],
            },
        ],
        "acl_rules": [],
        "acl_bindings": [],
        "nat_rules": [],
        "nat_bindings": [],
        "pbr_rules": [],
        "pbr_bindings": [],
        "security_zones": [],
    }
    res = trace({"192.168.79.13": ce}, BASE, "10.1.10.10", "10.1.20.20")
    end = res["forward"]["paths"][0]["end"]
    assert end["status"] == "interface_unavailable"
    assert end["interface"] == "Vlanif20"
    assert end["vlan_diag"] == "no_active_vlan_members"

    # Real device behavior when Vlanif20 goes down: connected 10.1.20.0/24 route is withdrawn.
    ce_withdrawn = {**ce, "routes": [ce["routes"][0]]}
    res2 = trace({"192.168.79.13": ce_withdrawn}, BASE, "10.1.10.10", "10.1.20.20")
    end_fwd = res2["forward"]["paths"][0]["end"]
    assert end_fwd["status"] == "no_route"
    assert end_fwd["down_connected_interface"]["interface"] == "Vlanif20"
    assert end_fwd["down_connected_interface"]["vlan_diag"] == "no_active_vlan_members"
    end_rev = res2["reverse"]["paths"][0]["end"]
    assert end_rev["status"] == "interface_unavailable"
    assert end_rev["interface"] == "Vlanif20"
    assert end_rev["vlan_diag"] == "no_active_vlan_members"
