"""Huawei YunShan NETCONF → standard records, on the eNSP Pro lab's real replies.

The lab (AR6700, USG6306F, CE6800, YunShan OS 1.25.1.1) announces no IETF data model:
every table reads Huawei's own modules, each its own XML namespace, with lists nested in
an interface. The records are checked against the CLI the devices printed.
"""

import re
from pathlib import Path

import pytest
import yaml

from src.apps.netconf_api.backend import standard
from src.apps.topology.backend.collectors import netconf as nc
from src.apps.topology.backend.collectors.identify import Identity
from src.apps.topology.backend.model.builder import device_node_ids
from src.apps.topology.backend.model.standard_tables import builder_rows, zone_rows
from src.apps.topology.backend.model.standard_trees import OC_LLDP, nat_section, openconfig_lldp_section

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = ROOT / "tests/fixtures/netconf/huawei-yunshan"
MAPPING = ROOT / "src/apps/netconf_api/backend/mappings/huawei_yunshan.yaml"
IFM = "urn:huawei:yang:huawei-ifm"


@pytest.fixture(scope="module")
def mapping():
    return standard.load(yaml.safe_load(MAPPING.read_text(encoding="utf-8")))


def replies(device):
    """{table: [reply]}, each table read from the reply to its own filter."""
    return {p.stem: [p.read_text(encoding="utf-8")] for p in sorted((FIXTURES / device).glob("*.xml"))}


@pytest.fixture(scope="module")
def converted(mapping):
    return {device: standard.convert(mapping, replies(device)) for device in ("usg-1", "ar-1", "ce-1")}


def cli_routes(device):
    """(instance, prefix, protocol, next hop, interface) of the CLI's routing tables."""
    found = set()
    for path in sorted((FIXTURES / device).glob("cli-display_ip_routing_table*.txt")):
        instance = "default"
        for line in path.read_text(encoding="utf-8").splitlines():
            if match := re.match(r"Routing Table\s*:\s*(\S+)", line):
                instance = "default" if match[1] == "_public_" else match[1]
            pattern = r"\s*(\d+\.\d+\.\d+\.\d+/\d+)\s+(\S+)\s+\d+\s+\d+\s+\S+\s+(\S+)\s+(\S+)\s*$"
            if match := re.match(pattern, line):
                found.add((instance, match[1], match[2].lower(), match[3], match[4]))
    return found


PROTOCOLS = {"ietf-routing:direct": "direct", "ietf-ospf:ospfv2": "ospf"}


def test_the_lab_converts_without_a_problem(converted):
    for device, (records, problems) in converted.items():
        assert problems == [], device
    usg = converted["usg-1"][0]
    assert {name: len(rows) for name, rows in usg.items()} == {
        "interface": 17,
        "ipv4-address": 5,
        "ipv4-neighbor": 4,
        "route": 20,
        "ospf-instance": 1,
        "ospf-area": 1,
        "ospf-neighbor": 1,
        "lldp-neighbor": 4,
        "lldp-management-address": 3,
        "lag": 1,
        "lag-member": 2,
        "security-zone": 4,
        "nat-policy-rule": 1,
        "nat-policy-source": 1,
        "nat-pool": 1,
    }


@pytest.mark.parametrize("device", ["usg-1", "ar-1", "ce-1"])
def test_routes_equal_the_cli_route_for_route(converted, device):
    records = converted[device][0]["route"]
    netconf = {
        (
            r["network-instance"],
            r["destination-prefix"],
            PROTOCOLS[r["source-protocol"]],
            r["next-hop-address"],
            r["outgoing-interface"],
        )
        for r in records
    }
    assert netconf == cli_routes(device)


def test_a_route_not_in_use_is_left_out(converted):
    # USG lists its OSPF route to its own connected 10.0.12.0/30 as invalid (active false).
    routes = converted["usg-1"][0]["route"]
    connected = [r for r in routes if r["destination-prefix"] == "10.0.12.0/30"]
    assert [r["source-protocol"] for r in connected] == ["ietf-routing:direct"]
    assert all("receive" == r["special-next-hop"] for r in routes if r["outgoing-interface"] == "InLoopBack0")


def test_interfaces_carry_their_instance_sub_interface_trunk_and_zone(converted):
    rows = {r["name"]: r for r in converted["usg-1"][0]["interface"]}
    assert rows["MEth0/0/0"]["network-instance"] == "_management_vpn_"
    assert rows["GE0/0/0"]["network-instance"] == "default"  # the device's "_public_"
    assert rows["GE0/0/0"]["security-zone"] == "untrust"
    assert rows["GE0/0/1"]["aggregate-interface"] == "Eth-Trunk1"
    sub = rows["Eth-Trunk1.10"]
    assert (sub["parent-interface"], sub["outer-vlan-id"], sub["security-zone"]) == ("Eth-Trunk1", 10, "trust")


def test_nested_lists_name_their_interface(converted):
    usg = converted["usg-1"][0]
    addresses = {(r["interface"], r["ip"], r["prefix-length"]) for r in usg["ipv4-address"]}
    assert ("Eth-Trunk1.20", "10.1.20.1", 24) in addresses
    assert ("GE0/0/0", "10.0.12.2", 30) in addresses
    lldp = {(r["interface"], r["system-name"], r["port-id"]) for r in usg["lldp-neighbor"]}
    assert lldp >= {("GE0/0/0", "AR-1", "GE0/0/0"), ("GE0/0/1", "CE-1", "GE1/0/1"), ("GE0/0/2", "CE-1", "GE1/0/2")}
    # CE-1 advertises its management address, as IEEE 802.1AB octets.
    management = {(r["interface"], r["address"]) for r in usg["lldp-management-address"]}
    assert ("GE0/0/1", "C0A84F0D") in management  # 192.168.79.13


@pytest.mark.parametrize("device", ["usg-1", "ar-1"])
def test_huawei_private_lldp_projects_to_openconfig_state(converted, device):
    records = converted[device][0]
    section = openconfig_lldp_section(records, "vrp")
    tree = section["tree"][OC_LLDP]
    interfaces = tree["interfaces"]["interface"]
    neighbors = [
        (interface["name"], neighbor)
        for interface in interfaces
        for neighbor in interface["neighbors"]["neighbor"]
    ]
    assert neighbors
    assert all(neighbor["id"] == neighbor["state"]["id"] for _, neighbor in neighbors)
    assert all("port-id" in neighbor["state"] for _, neighbor in neighbors)
    assert section["metadata"]["device_module_advertised"] is None
    assert section["metadata"]["projection_only"] is True
    assert section["metadata"]["source_projection"] == "standard LLDP records"
    assert all(gap["code"] == "lldp_neighbor_interface_not_observed" for gap in section["gaps"])
    topology_neighbors = builder_rows(records, "vrp")["lldp"]
    assert topology_neighbors
    assert all(row["local_if"] in {name for name, _ in neighbors} for row in topology_neighbors)
    if device == "usg-1":
        assert any(
            address["state"]["address"] == "192.168.79.13"
            for _, neighbor in neighbors
            for address in neighbor.get("mgmt-addresses", {}).get("mgmt-address", [])
        )


def test_management_interface_addresses_join_lldp_peers_to_collected_devices(converted):
    addresses = {
        "ar-1": "192.168.79.11",
        "usg-1": "192.168.79.12",
        "ce-1": "192.168.79.13",
    }
    devices = {}
    for name, address in addresses.items():
        records = converted[name][0]
        rows = builder_rows(records, "vrp")
        assert {
            (row["ifname"], row["vrf"], row["address"])
            for row in rows["ip"]
        } >= {("MEth0/0/0", "_management_vpn_", address)}
        devices[address] = {"platform": "vrp", **rows}

    assert device_node_ids(devices, "urn:test:") == {
        "192.168.79.11": "urn:test:device:fa-c7-f4-60-00-40",
        "192.168.79.12": "urn:test:device:fa-c7-f4-60-00-31",
        "192.168.79.13": "urn:test:device:fa-c7-f4-60-00-61",
    }


def test_openconfig_lldp_yang_maps_native_neighbor_and_management_address():
    mapping = standard.shipped()["openconfig_lldp"]
    reply = """<data xmlns="urn:ietf:params:xml:ns:netconf:base:1.0">
      <lldp xmlns="http://openconfig.net/yang/lldp"><interfaces><interface><name>GE1/0/1</name>
        <neighbors><neighbor><id>7</id><state>
          <id>7</id><chassis-id>00:11:22:33:44:55</chassis-id><chassis-id-type>mac-address</chassis-id-type>
          <port-id>GE1/0/2</port-id><port-id-type>interface-name</port-id-type>
          <system-name>peer-1</system-name><management-address-type>ipv4</management-address-type>
          <management-address>192.0.2.7</management-address>
        </state></neighbor></neighbors>
      </interface></interfaces></lldp>
    </data>"""
    records, problems = standard.convert(mapping, [reply])
    assert problems == []
    assert records["lldp-neighbor"] == [
        {
            "interface": "GE1/0/1",
            "remote-index": 7,
            "chassis-id-subtype": "mac-address",
            "chassis-id": "00-11-22-33-44-55",
            "port-id-subtype": "interface-name",
            "port-id": "GE1/0/2",
            "system-name": "peer-1",
        }
    ]
    assert records["lldp-management-address"] == [
        {
            "interface": "GE1/0/1",
            "remote-index": 7,
            "address-subtype": "ietf-routing:ipv4",
            "address": "C0000207",
        }
    ]


def test_announced_openconfig_lldp_is_read_before_private_mapping():
    selection = nc.standard_selection(Identity(vendor="Huawei", os_family="vrp"))
    assert selection is not None

    class Session:
        capabilities = (
            "urn:ietf:params:netconf:base:1.1",
            "http://openconfig.net/yang/lldp?module=openconfig-lldp&revision=2018-11-21",
        )

        def __init__(self):
            self.filters = []

        def get(self, subtree):
            self.filters.append(subtree)
            if "openconfig.net/yang/lldp" in subtree:
                return """<data xmlns="urn:ietf:params:xml:ns:netconf:base:1.0">
                  <lldp xmlns="http://openconfig.net/yang/lldp"><interfaces><interface><name>GE1/0/1</name>
                    <neighbors><neighbor><id>7</id><state>
                      <id>7</id><chassis-id>00:11:22:33:44:55</chassis-id><chassis-id-type>mac-address</chassis-id-type>
                      <port-id>GE1/0/2</port-id><port-id-type>interface-name</port-id-type><system-name>peer-1</system-name>
                    </state></neighbor></neighbors>
                  </interface></interfaces></lldp>
                </data>"""
            return '<data xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"/>'

    session = Session()
    result = nc.read_standard(session, None, selection)
    assert "openconfig.net/yang/lldp" in session.filters[0]
    assert not any("huawei-lldp" in item for item in session.filters)
    assert result["records"]["lldp-neighbor"][0]["system-name"] == "peer-1"
    assert result["source_attempts"]["lldp"][-1]["status"] == "used"


def test_announced_openconfig_lldp_with_no_neighbors_is_a_valid_empty_observation():
    selection = nc.standard_selection(Identity(vendor="Huawei", os_family="vrp"))
    assert selection is not None

    class Session:
        capabilities = (
            "http://openconfig.net/yang/lldp?module=openconfig-lldp&revision=2018-11-21",
        )

        def __init__(self):
            self.filters = []

        def get(self, subtree):
            self.filters.append(subtree)
            return '<data xmlns="urn:ietf:params:xml:ns:netconf:base:1.0" />'

    session = Session()
    result = nc.read_standard(session, None, selection)
    assert "openconfig.net/yang/lldp" in session.filters[0]
    assert not any("huawei-lldp" in item for item in session.filters)
    assert result["records"]["lldp-neighbor"] == []
    assert result["records"]["lldp-management-address"] == []
    assert result["source_attempts"]["lldp"][-1]["status"] == "used"
    assert result["source_attempts"]["lldp"][-1]["neighbor_count"] == 0


def test_openconfig_lldp_rpc_refusal_is_reported_before_private_fallback():
    from src.platform.device_access.contracts import DeviceAccessError

    selection = nc.standard_selection(Identity(vendor="Huawei", os_family="vrp"))

    class Session:
        capabilities = (
            "http://openconfig.net/yang/lldp?module=openconfig-lldp&revision=2018-11-21",
        )

        def get(self, subtree):
            if "openconfig.net/yang/lldp" in subtree:
                raise DeviceAccessError("netconf_rpc_error", "unknown element")
            return '<data xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"/>'

    result = nc.read_standard(Session(), None, selection)
    attempts = result["source_attempts"]["lldp"]
    assert attempts[1]["status"] == "unusable"
    assert attempts[1]["reason"] == "empty_or_incomplete_reply"
    assert attempts[2]["source"] == "vendor_private_yang"


def test_arp_has_neighbours_only_with_their_instance(converted):
    rows = converted["usg-1"][0]["ipv4-neighbor"]
    assert {(r["interface"], r["ip"], r["network-instance"]) for r in rows} == {
        ("MEth0/0/0", "192.168.79.1", "_management_vpn_"),
        ("GE0/0/0", "10.0.12.1", "default"),
        ("Eth-Trunk1.10", "10.1.10.10", "default"),
        ("Eth-Trunk1.20", "10.1.20.10", "default"),
    }


def test_layer_two_on_the_switch(converted):
    ce = converted["ce-1"][0]
    ports = {r["name"]: r for r in ce["bridge-port"]}
    assert (ports["Eth-Trunk1"]["link-type"], ports["Eth-Trunk1"]["trunk-vlans"]) == ("trunk", "1,10,20")
    assert (ports["GE1/0/3"]["link-type"], ports["GE1/0/3"]["pvid"]) == ("access", 10)
    members = {(r["vid"], r["interface"], r["tagged"]) for r in ce["vlan-member"]}
    assert {(10, "Eth-Trunk1", True), (10, "GE1/0/3", False), (20, "GE1/0/4", False)} <= members
    assert {(r["name"], r["selected"]) for r in ce["lag-member"]} == {("GE1/0/1", True), ("GE1/0/2", True)}


def test_nat_policy_rule_with_its_zones_and_sources(converted):
    usg = converted["usg-1"][0]
    (rule,) = usg["nat-policy-rule"]
    assert rule == {
        "name": "client-easy-ip",
        "enabled": True,
        "nat-type": "nat",
        "source-zone": ["trust"],
        "destination-zone": ["untrust"],
        "action": "source-nat-easy-ip",
    }
    assert usg["nat-policy-source"] == [{"rule": "client-easy-ip", "prefix": "10.1.10.0/24"}]


def test_an_unknown_code_is_reported_not_dropped(mapping):
    texts = replies("usg-1")
    texts["interface"] = [texts["interface"][0].replace(">down</ns1:oper-status>", ">testing</ns1:oper-status>", 1)]
    records, problems = standard.convert(mapping, texts)
    assert {(p["table"], p["field"], p["problem"], p["device_value"]) for p in problems} == {
        ("interface", "oper-status", "unmapped_code", "testing")
    }
    assert any("oper-status" in r.get("problem_fields", []) for r in records["interface"])


def test_an_unread_nat_condition_is_listed(mapping):
    texts = replies("usg-1")
    texts["nat-policy-rule"] = [
        texts["nat-policy-rule"][0].replace(
            "</ns1:source-zone>",
            "</ns1:source-zone><ns1:service><ns1:service-items>http</ns1:service-items></ns1:service>",
            1,
        )
    ]
    records, _ = standard.convert(mapping, texts)
    (rule,) = records["nat-policy-rule"]
    assert rule["unread"] == ["service/service-items=http"]


def test_filters_switch_namespace_and_bring_the_owning_interface(mapping):
    tables = {table.name: table for table in mapping.tables}
    assert standard.subtree_filter(mapping, tables["ipv4-address"]) == (
        f'<ifm xmlns="{IFM}"><interfaces><interface><ipv4 xmlns="urn:huawei:yang:huawei-ip">'
        "<state><addresses><address /></addresses></state></ipv4><name /></interface></interfaces></ifm>"
    )
    route = standard.subtree_filter(mapping, tables["route"])
    assert route.startswith('<network-instance xmlns="urn:huawei:yang:huawei-network-instance"><instances><instance>')
    assert '<afs xmlns="urn:huawei:yang:huawei-l3vpn">' in route and route.endswith("<name /></instance></instances></network-instance>")


def test_namespaces_parents_lists_and_presence_in_a_small_mapping():
    mapping = standard.load(
        {
            "vendor": "Test",
            "namespace": "urn:a",
            "namespaces": {"b": "urn:b"},
            "tables": {
                "port": {
                    "path": "top/ports/port/b:extra/item",
                    "fields": {
                        "owner": "../../name",
                        "value": "value",
                        "tags": {"leaf": "tag", "list": True},
                        "flag": {"leaf": "on", "exists": True},
                        "hex": {"leaf": "address", "convert": "address-hex"},
                    },
                }
            },
        }
    )
    reply = (
        '<top xmlns="urn:a"><ports><port><name>p1</name><extra xmlns="urn:b">'
        "<item><value>1</value><tag>x</tag><tag>y</tag><on/><address>10.0.0.1</address></item>"
        "<item><value>2</value></item></extra></port></ports></top>"
    )
    records, problems = standard.convert(mapping, [reply])
    assert problems == []
    assert records["port"] == [
        {"owner": "p1", "value": "1", "tags": ["x", "y"], "flag": True, "hex": "0A000001"},
        {"owner": "p1", "value": "2"},
    ]


def test_an_undeclared_prefix_or_a_parent_step_in_a_table_path_is_refused():
    with pytest.raises(standard.MappingError, match="undeclared namespace prefix"):
        standard.load({"vendor": "T", "namespace": "urn:a", "tables": {"t": {"path": "top/x:row", "fields": {"a": "a"}}}})
    with pytest.raises(standard.MappingError, match="not a leaf path"):
        standard.load({"vendor": "T", "namespace": "urn:a", "tables": {"t": {"path": "top/../row", "fields": {"a": "a"}}}})


def test_a_static_route_maps_to_the_standard_static_protocol(mapping):
    """CE-1's default route is static (ip route-static toward the firewall); the row
    must convert with its protocol, not as an unmapped-code problem that would fail
    the whole critical route table and drop the device back to the CLI."""
    reply = """<data xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"
        xmlns:ns1="urn:huawei:yang:huawei-network-instance"
        xmlns:ns2="urn:huawei:yang:huawei-l3vpn"
        xmlns:ns3="urn:huawei:yang:huawei-routing">
      <ns1:network-instance><ns1:instances><ns1:instance><ns1:name>_public_</ns1:name>
        <ns2:afs><ns2:af><ns3:routing><ns3:routing-manage><ns3:topologys><ns3:topology>
          <ns3:routes><ns3:ipv4-unicast-routes><ns3:ipv4-unicast-route>
            <ns3:prefix>0.0.0.0</ns3:prefix><ns3:mask-length>0</ns3:mask-length>
            <ns3:protocol-type>static</ns3:protocol-type>
            <ns3:active>true</ns3:active>
            <ns3:interface-name>Vlanif100</ns3:interface-name>
            <ns3:preference>60</ns3:preference><ns3:cost>0</ns3:cost>
            <ns3:nexthop>10.0.100.2</ns3:nexthop>
          </ns3:ipv4-unicast-route></ns3:ipv4-unicast-routes></ns3:routes>
        </ns3:topology></ns3:topologys></ns3:routing-manage></ns3:routing></ns2:af></ns2:afs>
      </ns1:instance></ns1:instances></ns1:network-instance>
    </data>"""
    records, problems = standard.convert(mapping, {"route": [reply]})
    assert problems == []
    assert records["route"] == [
        {
            "network-instance": "default",
            "destination-prefix": "0.0.0.0/0",
            "source-protocol": "ietf-routing:static",
            "route-preference": 60,
            "next-hop-address": "10.0.100.2",
            "outgoing-interface": "Vlanif100",
        }
    ]


def test_announced_ietf_hardware_is_read_before_openconfig_platform():
    class Session:
        capabilities = (
            "urn:ietf:params:netconf:base:1.1",
            "urn:ietf:params:xml:ns:yang:ietf-hardware?module=ietf-hardware&revision=2018-03-13",
            "http://openconfig.net/yang/platform?module=openconfig-platform&revision=2019-04-16",
        )

        def __init__(self):
            self.filters = []

        def get(self, subtree):
            self.filters.append(subtree)
            if "ietf-hardware" in subtree:
                return """<data xmlns="urn:ietf:params:xml:ns:netconf:base:1.0">
                  <hardware xmlns="urn:ietf:params:xml:ns:yang:ietf-hardware">
                    <component><name>CHASSIS:1</name><class>chassis</class>
                      <mfg-name>Huawei</mfg-name><model-name>CE12800</model-name>
                      <software-rev>V200R021C00</software-rev>
                      <serial-number>2102351xyz</serial-number>
                    </component>
                  </hardware>
                </data>"""
            return '<data xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"/>'

    session = Session()
    result = nc.read_standard(session, None, nc.standard_selection(Identity(vendor="Huawei", os_family="vrp")))
    assert any("ietf-hardware" in item for item in session.filters)
    assert not any("openconfig.net/yang/platform" in item for item in session.filters)
    assert result["records"]["platform-component"] == [
        {
            "name": "CHASSIS:1",
            "class": "chassis",
            "mfg-name": "Huawei",
            "model-name": "CE12800",
            "software-rev": "V200R021C00",
            "serial-number": "2102351xyz",
            "hardware-rev": None,
        }
    ]
    assert result["source_attempts"]["platform"][0]["status"] == "used"


def test_announced_openconfig_platform_rows_are_renamed_to_the_rfc_leaves():
    class Session:
        capabilities = (
            "http://openconfig.net/yang/platform?module=openconfig-platform&revision=2019-04-16",
        )

        def __init__(self):
            self.filters = []

        def get(self, subtree):
            self.filters.append(subtree)
            if "openconfig.net/yang/platform" in subtree:
                return """<data xmlns="urn:ietf:params:xml:ns:netconf:base:1.0">
                  <components xmlns="http://openconfig.net/yang/platform">
                    <component><name>CHASSIS:1</name><state>
                      <type>openconfig-platform-types:CHASSIS</type>
                      <mfg-name>Huawei</mfg-name><model-name>USG6306F</model-name>
                      <software-version>V600R025C10SPC100</software-version>
                      <serial-no>2102351abc</serial-no>
                    </state></component>
                    <component><name>FAN:1</name></component>
                  </components>
                </data>"""
            return '<data xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"/>'

    session = Session()
    result = nc.read_standard(session, None, nc.standard_selection(Identity(vendor="Huawei", os_family="vrp")))
    rows = result["records"]["platform-component"]
    assert rows[0] == {
        "name": "CHASSIS:1",
        "class": "openconfig-platform-types:CHASSIS",
        "mfg-name": "Huawei",
        "model-name": "USG6306F",
        "software-rev": "V600R025C10SPC100",
        "serial-number": "2102351abc",
        "hardware-rev": None,
    }
    # A component the device named but did not describe is still an observation.
    assert rows[1]["name"] == "FAN:1" and rows[1]["model-name"] is None
    assert result["source_attempts"]["platform"][-1]["status"] == "used"


def test_no_platform_module_is_an_empty_observation_with_the_reason():
    class Session:
        capabilities = ("urn:ietf:params:netconf:base:1.1",)

        def __init__(self):
            self.filters = []

        def get(self, subtree):
            self.filters.append(subtree)
            return '<data xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"/>'

    session = Session()
    result = nc.read_standard(session, None, nc.standard_selection(Identity(vendor="Huawei", os_family="vrp")))
    assert result["records"]["platform-component"] == []
    assert result["source_attempts"]["platform"] == [
        {"source": "ietf_yang", "status": "module_not_announced"},
        {"source": "openconfig_yang", "status": "module_not_announced"},
    ]


# --- ACL (RFC 8519) and SNAT address groups, added 2026-11-21. The lab data was
# injected for the capture (ACL 2000/3002 on AR-1, an address group on USG-1) and the
# devices restored afterwards; every row is checked against the CLI printed next to it.
# Two platform facts the mapping records: the traffic-filter binding is not in the
# NETCONF datastore at all (no acl-attachment table), and policy-based-route is not a
# CLI on the AR6700 (no pbr tables).

def test_acl_entries_read_rules_basic_and_advance(converted):
    records = converted["ar-1"][0]["acl-entry"]
    assert records == [
        {
            "acl": "2000",
            "sequence": 5,
            "action": "permit",
            "source-address": "10.0.12.0",
            "source-wildcard": "0.0.0.255",
            "network-instance": "default",
        },
        {
            "acl": "3002",
            "sequence": 5,
            "action": "permit",
            "protocol": 6,
            "source-address": "10.0.12.0",
            "source-wildcard": "0.0.0.255",
            "destination-address": "10.1.20.0",
            "destination-wildcard": "0.0.0.255",
            "destination-port-operator": "range",
            "destination-port": 80,
            "destination-upper-port": 80,
            "network-instance": "default",
        },
        {
            "acl": "3002",
            "sequence": 10,
            "action": "deny",
            "protocol": 6,
            "source-address": "10.0.12.0",
            "source-wildcard": "0.0.0.255",
            "destination-address": "10.1.20.0",
            "destination-wildcard": "0.0.0.255",
            "destination-port-operator": "range",
            "destination-port": 1000,
            "destination-upper-port": 2000,
            "network-instance": "default",
        },
        {
            "acl": "3002",
            "sequence": 15,
            "action": "permit",
            "protocol": 6,
            "source-address": "10.0.12.2",
            "source-wildcard": "0.0.0.0",
            "destination-address": "10.1.20.10",
            "destination-wildcard": "0.0.0.0",
            "established": True,
            "network-instance": "default",
        },
    ]
    # a basic rule has no protocol and no destination: none of it is invented
    assert "protocol" not in records[0] and "destination-address" not in records[0]


def test_acl_entries_equal_the_cli_display(converted):
    """Every NETCONF rule row is the CLI's rule, with "eq www" read as the port 80 the
    device stores (a degenerate range) and "tcp-flag established" as the empty leaf."""
    acl = None
    found = set()
    for line in (FIXTURES / "ar-1/cli-display_acl_all.txt").read_text(encoding="utf-8").splitlines():
        if match := re.match(r"(?:Basic|Advanced) ACL (\d+), \d+ rule", line):
            acl = match[1]
        elif match := re.match(r" rule (\d+) (permit|deny) (.*) \(\d+ times matched\)$", line):
            seq, action, rest = match[1], match[2], match[3]
            # a basic rule spells no protocol; an advanced one leads with its name
            known = {"tcp": 6, "udp": 17, "icmp": 1}
            first = rest.split(" ")[0]
            rule_protocol, rest = (known[first], rest[len(first) + 1:]) if first in known else (None, rest)
            source = re.search(r"source (\S+) (\S+)", rest)
            destination = re.search(r"destination (\S+) (\S+)", rest)
            # the CLI shortens the wildcard 0.0.0.0 to "0"; the device writes it whole
            wildcard = {"0": "0.0.0.0"}.get
            ports = re.search(r"destination-port (eq|range) ([^ ]+)(?: (\d+))?", rest)
            names = {"www": 80}
            if ports:
                low = int(names.get(ports[2], ports[2]))
                pair = (low, low if ports[1] == "eq" else int(ports[3]))
            else:
                pair = None
            found.add(
                (
                    acl,
                    int(seq),
                    action,
                    rule_protocol,
                    source[1],
                    wildcard(source[2], source[2]),
                    destination[1] if destination else None,
                    wildcard(destination[2], destination[2]) if destination else None,
                    pair,
                    "tcp-flag established" in rest,
                )
            )
    netconf = set()
    for r in converted["ar-1"][0]["acl-entry"]:
        netconf.add(
            (
                r["acl"],
                r["sequence"],
                r["action"],
                r.get("protocol"),
                r["source-address"],
                r["source-wildcard"],
                r.get("destination-address"),
                r.get("destination-wildcard"),
                (r["destination-port"], r["destination-upper-port"])
                if "destination-port-operator" in r
                else None,
                bool(r.get("established")),
            )
        )
    assert netconf == found


def test_acl_group_rows_carry_their_match_order(converted):
    groups = converted["ar-1"][0]["acl-group"]
    assert [{k: g[k] for k in ("acl", "match-order")} for g in groups] == [
        {"acl": "2000", "match-order": "config"},
        {"acl": "3002", "match-order": "config"},
    ]
    # the group row carries its rules as descendants; their leaves stay unread (noise
    # nothing reads), while the row's own fields are complete
    assert all("unread" in g for g in groups)


def test_a_device_without_acl_configuration_has_no_acl_records(converted):
    # CE-1 announces huawei-acl but holds none; USG-1's ACL get is empty alike.
    assert "acl-group" not in converted["ce-1"][0] and "acl-entry" not in converted["ce-1"][0]


def test_the_acl_filter_reads_both_rule_lists_and_the_owning_group(mapping):
    tables = {t.name: t for t in mapping.tables}
    acl_filter = standard.subtree_filter(mapping, tables["acl-entry"])
    assert 'xmlns="urn:huawei:yang:huawei-acl"' in acl_filter
    assert "rule-basics" in acl_filter and "rule-advances" in acl_filter
    assert "<identity />" in acl_filter  # the ancestor leaf the acl field reads up to


def test_builder_rows_carry_the_huawei_acl_rules(converted):
    rows = builder_rows(converted["ar-1"][0], "vrp")["acl_rules"]
    assert rows[0] == {
        "acl": "2000",
        "seq": 5,
        "family": "ipv4",
        "action": "permit",
        "src": {"address": "10.0.12.0", "wildcard": "0.0.0.255"},
        "vrf": "default",
    }
    assert rows[2]["dst_ports"] == {"op": "range", "ports": [1000, 2000]}
    assert rows[3]["established"] is True


def test_nat_pool_reads_the_address_group(converted):
    assert converted["usg-1"][0]["nat-pool"] == [
        {
            "name": "pool-out",
            "pool-id": 0,
            "mode": "pat",
            "start-address": "10.0.12.2",
            "end-address": "10.0.12.2",
        }
    ]


def test_nat_pool_equals_the_cli_display(converted):
    cli = set()
    name = number = None
    for line in (FIXTURES / "usg-1/cli-display_nat_address_group.txt").read_text(encoding="utf-8").splitlines():
        if match := re.match(r"nat address-group (\S+) (\d+)$", line):
            name, number = match[1], int(match[2])
        elif match := re.match(r" section \d+ (\d+\.\d+\.\d+\.\d+) (\d+\.\d+\.\d+\.\d+)$", line):
            cli.add((name, number, match[1], match[2]))
    netconf = {
        (r["name"], r["pool-id"], r["start-address"], r["end-address"])
        for r in converted["usg-1"][0]["nat-pool"]
    }
    assert netconf == cli


def test_a_nat_policy_rule_with_a_pool_is_read_not_guessed(mapping):
    """The address-group action is read into its field (never as an easy-ip); zone_rows
    turns the rule into a source rule that names the group, and the group's own rows
    carry the range and the mode that decides the translated port."""
    rule_reply = """<data xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"
        xmlns:ns1="urn:huawei:yang:huawei-nat-policy">
      <ns1:nat-policy><ns1:rules><ns1:rule>
        <ns1:name>pool-out-test</ns1:name><ns1:enable>true</ns1:enable>
        <ns1:nat-type>nat</ns1:nat-type>
        <ns1:action><ns1:source-nat><ns1:address-group-name>pool-out</ns1:address-group-name></ns1:source-nat></ns1:action>
        <ns1:source-zone>trust</ns1:source-zone><ns1:destination-zone>untrust</ns1:destination-zone>
        <ns1:source-address><ns1:address-ipv4s><ns1:address-ipv4>
          <ns1:ipv4>10.1.99.0</ns1:ipv4><ns1:mask>255.255.255.0</ns1:mask>
        </ns1:address-ipv4></ns1:address-ipv4s></ns1:source-address>
      </ns1:rule></ns1:rules></ns1:nat-policy>
    </data>"""
    source_reply = """<data xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"
        xmlns:ns1="urn:huawei:yang:huawei-nat-policy">
      <ns1:nat-policy><ns1:rules><ns1:rule><ns1:name>pool-out-test</ns1:name>
        <ns1:source-address><ns1:address-ipv4s><ns1:address-ipv4>
          <ns1:ipv4>10.1.99.0</ns1:ipv4><ns1:mask>255.255.255.0</ns1:mask>
        </ns1:address-ipv4></ns1:address-ipv4s></ns1:source-address>
      </ns1:rule></ns1:rules></ns1:nat-policy>
    </data>"""
    pool_reply = """<data xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"
        xmlns:ns1="urn:huawei:yang:huawei-nat-address-group">
      <ns1:nat-address-group><ns1:snat-address-groups><ns1:snat-address-group>
        <ns1:name>pool-out</ns1:name><ns1:id>0</ns1:id><ns1:mode>pat</ns1:mode>
        <ns1:sections><ns1:section><ns1:id>1</ns1:id>
          <ns1:start-ip>10.0.12.2</ns1:start-ip><ns1:end-ip>10.0.12.2</ns1:end-ip>
        </ns1:section></ns1:sections>
      </ns1:snat-address-group></ns1:snat-address-groups></ns1:nat-address-group>
    </data>"""
    records, problems = standard.convert(
        mapping,
        {
            "nat-policy-rule": [rule_reply],
            "nat-policy-source": [source_reply],
            "nat-pool": [pool_reply],
        },
    )
    assert problems == []
    assert records["nat-policy-rule"] == [
        {
            "name": "pool-out-test",
            "enabled": True,
            "nat-type": "nat",
            "source-zone": ["trust"],
            "destination-zone": ["untrust"],
            "source-nat-pool": "pool-out",
        }
    ]
    rows = zone_rows(records)["nat_rules"]
    assert rows == [
        {
            "kind": "address group",
            "type": "pool",
            "pool": "pool-out",
            "start": "10.0.12.2",
            "end": "10.0.12.2",
        },
        {
            "kind": "nat-policy",
            "type": "policy",
            "name": "pool-out-test",
            "order": 0,
            "enabled": True,
            "source_zones": ["trust"],
            "destination_zones": ["untrust"],
            "sources": ["10.1.99.0/24"],
            "destinations": [],
            "non_standard": "zone-based NAT policy: RFC 8512 has no security zone",
            "pool": "pool-out",
            "port_translation": True,
            "action": "source",
        },
    ]



def test_the_nat_section_renders_a_zone_policy(converted):
    """The USG's zone-based source NAT comes out as the same RFC 8512 outbound policy the
    H3C path builds: source subnets, the leaving interface from the destination zone's
    members, easy-ip left to the interface address in the metadata."""
    built = nat_section(converted["usg-1"][0], "vrp")
    tree = built["tree"]["ietf-nat:nat"]["instances"]["instance"][0]
    assert tree["policy"] == [
        {
            "id": 1,
            "subscriber-match": [{"match-id": 1, "subnet": "10.1.10.0/24"}],
            "external-realm": {"external-interface": "GE0/0/0"},
        }
    ]
    assert built["metadata"]["zone_policies"] == {
        "conditions": {
            "1": {"source_zones": ["trust"], "destination_zones": ["untrust"], "destination_addresses": []}
        },
        "note": "zone-based NAT policy: RFC 8512 has no security zone",
    }
    assert built["metadata"]["policy_types"] == {"1": "napt44"}
    assert built["metadata"]["translated_to_interface_address"] == [1]
    assert built["metadata"]["derived_keys"]["policy"].startswith("numbered")
    names = [i["name"] for i in built["tree"]["ietf-interfaces:interfaces"]["interface"]]
    assert names == ["GE0/0/0"]


def test_the_nat_section_renders_a_zone_policy_with_its_pool(converted):
    records = {**converted["usg-1"][0]}
    records["nat-policy-rule"] = [
        *records["nat-policy-rule"],
        {
            "name": "pool-out-test",
            "enabled": True,
            "nat-type": "nat",
            "source-zone": ["trust"],
            "destination-zone": ["untrust"],
            "source-nat-pool": "pool-out",
        },
    ]
    built = nat_section(records, "vrp")
    tree = built["tree"]["ietf-nat:nat"]["instances"]["instance"][0]
    assert tree["policy"] == [
        {
            "id": 1,
            "subscriber-match": [{"match-id": 1, "subnet": "10.1.10.0/24"}],
            "external-realm": {"external-interface": "GE0/0/0"},
        },
        {
            "id": 2,
            "external-ip-address-pool": [{"pool-id": 0, "external-ip-pool": "10.0.12.2/32"}],
            "external-realm": {"external-interface": "GE0/0/0"},
        },
    ]
    assert built["metadata"]["policy_types"] == {"1": "napt44", "2": "napt44"}
    assert built["metadata"]["zone_policies"]["conditions"]["2"]["source_zones"] == ["trust"]


def test_security_policy_address_and_service_sets_convert_cleanly(mapping):
    sp_xml = (FIXTURES / "usg-security-policy.xml").read_text(encoding="utf-8")
    as_xml = (FIXTURES / "usg-address-set.xml").read_text(encoding="utf-8")
    ss_xml = (FIXTURES / "usg-service-set.xml").read_text(encoding="utf-8")
    records, problems = standard.convert(
        mapping,
        {
            "security-policy-rule": [sp_xml],
            "security-policy-source": [sp_xml],
            "security-policy-destination": [sp_xml],
            "security-policy-service": [sp_xml],
            "security-policy-default": [sp_xml],
            "address-set-entry": [as_xml],
            "service-set-item": [ss_xml],
        },
    )
    assert problems == []
    rules = {r["name"]: r for r in records["security-policy-rule"]}
    assert set(rules) == {"ospf", "nay-any", "probe-deny-http", "probe-permit-sets"}
    for rule in rules.values():
        assert not rule.get("unread"), rule
    assert rules["probe-deny-http"]["action"] == "deny"
    assert rules["probe-deny-http"]["source-zone"] == ["trust"]
    assert rules["probe-deny-http"]["destination-zone"] == ["untrust"]
    assert rules["probe-permit-sets"]["source-address-object"] == ["probe-clients"]
    assert set(rules["probe-permit-sets"]["service-object"]) == {"icmp", "probe-web"}
    assert records["security-policy-source"] == [{"rule": "probe-deny-http", "prefix": "10.1.10.0/24"}]
    assert records["security-policy-destination"] == [{"rule": "probe-deny-http", "prefix": "203.0.113.1/32"}]
    assert records["security-policy-service"] == [
        {"rule": "probe-deny-http", "protocol": "tcp", "source-port": "0-65535", "dest-port": "80"}
    ]
    assert records["security-policy-default"] == [{"action": "deny", "hit-count": 0}]
    assert records["address-set-entry"] == [{"object": "probe-clients", "prefix": "10.1.10.0/24"}]
    web_items = [r for r in records["service-set-item"] if r["object"] == "probe-web"]
    assert [(r["protocol"], r["dest-port"]) for r in web_items] == [(6, "80"), (6, "443")]

