"""Unit tests for white-box NETCONF standard mappings, YANG schema explorer, and get-schema."""

from __future__ import annotations

from contextlib import contextmanager
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from src.apps.netconf_api.backend import models, schema_explorer, service, standard
from src.apps.netconf_api.runtime import StandardReader
from src.platform.device_access.contracts import DeviceAccessError
from src.platform.device_access.netconf import NetconfSession

SAMPLE_YANG = """
module huawei-demo-routing {
  namespace "urn:huawei:yang:huawei-demo-routing";
  prefix demo-rt;
  revision 2025-01-15 {
    description "Initial revision";
  }
  /* Multi-line comment */
  container routing {
    description "Routing " + "root container";
    list rib-route {
      key "destination protocol";
      leaf destination {
        type string;
      }
      leaf protocol {
        type enumeration {
          enum direct;
          enum static;
          enum ospf;
        }
      }
      leaf next-hop {
        type string;
      }
    }
  }
}
"""


def test_parse_yang_schema_extracts_tree_and_suggested_paths():
    parsed = schema_explorer.parse_yang_schema(SAMPLE_YANG)
    assert parsed["module"] == "huawei-demo-routing"
    assert parsed["namespace"] == "urn:huawei:yang:huawei-demo-routing"
    assert parsed["prefix"] == "demo-rt"
    assert parsed["revision"] == "2025-01-15"
    assert len(parsed["tree"]) == 1
    paths = {p["path"]: p for p in parsed["suggested_paths"]}
    assert "routing/rib-route" in paths
    rib = paths["routing/rib-route"]
    assert rib["kind"] == "list"
    assert rib["keys"] == ["destination", "protocol"]
    proto_leaf = next(l for l in rib["leaves"] if l["name"] == "protocol")
    assert proto_leaf["enums"] == ["direct", "static", "ospf"]


def test_classify_module_domains():
    assert schema_explorer.classify_module("huawei-ifm", "urn:huawei:yang:huawei-ifm")["category"] == "interfaces"
    assert schema_explorer.classify_module("huawei-sec-policy", "")["category"] == "security"
    assert schema_explorer.classify_module("openconfig-lldp", "")["is_standard"] is True
    assert schema_explorer.classify_module("openconfig-lldp", "")["category"] == "lldp"
    assert schema_explorer.classify_module("ietf-netconf-monitoring", "")["category"] == "monitoring"


def test_standard_read_subset_resolves_lookup_dependencies():
    comware = standard.shipped()["h3c_comware7"]
    # ipv4-address in h3c_comware7 looks up interface via if-index -> name
    deps = standard.table_dependencies(comware, ["ipv4-address"])
    assert deps == ["interface", "ipv4-address"]

    calls = []

    def fake_fetch(subtree: str) -> str:
        calls.append(subtree)
        if "Ifmgr" in subtree:
            return (
                '<data xmlns="urn:ietf:params:xml:ns:netconf:base:1.0">'
                '<top xmlns="http://www.h3c.com/netconf/data:1.0">'
                "<Ifmgr><Interfaces><Interface>"
                "<IfIndex>1</IfIndex><Name>GE1/0/1</Name><OperStatus>1</OperStatus><AdminStatus>1</AdminStatus>"
                "</Interface></Interfaces></Ifmgr></top></data>"
            )
        return (
            '<data xmlns="urn:ietf:params:xml:ns:netconf:base:1.0">'
            '<top xmlns="http://www.h3c.com/netconf/data:1.0">'
            "<IPV4ADDRESS><Ipv4Addresses><Ipv4Address>"
            "<IfIndex>1</IfIndex><Ipv4Address>10.0.0.1</Ipv4Address><Ipv4Mask>255.255.255.0</Ipv4Mask>"
            "</Ipv4Address></Ipv4Addresses></IPV4ADDRESS></top></data>"
        )

    res = standard.read_subset(comware, fake_fetch, table_names=["ipv4-address"])
    assert len(calls) == 2
    assert res["executed_tables"] == ["interface", "ipv4-address"]
    by_name = {item["table"]: item for item in res["tables"]}
    assert by_name["interface"]["requested"] is False
    assert by_name["ipv4-address"]["requested"] is True
    assert by_name["ipv4-address"]["status"] == "succeeded"
    assert by_name["ipv4-address"]["records"][0]["interface"] == "GE1/0/1"
    assert by_name["ipv4-address"]["records"][0]["prefix-length"] == 24


def test_standard_mapping_db_lifecycle(monkeypatch):
    engine = create_engine("sqlite:///:memory:")
    models.Base.metadata.create_all(engine)

    @contextmanager
    def mem_sessions():
        with Session(engine) as session, session.begin():
            yield session

    monkeypatch.setattr(service, "sessions", mem_sessions)
    actor = SimpleNamespace(user_id="tester")

    with mem_sessions() as session:
        seeded = service.import_standard_seeds(session)
    assert "huawei_yunshan" in seeded
    assert "h3c_comware7" in seeded

    listed = service.list_standard_mappings(actor)
    assert any(item["id"] == "huawei_yunshan" and item["published_version"] == 1 for item in listed)

    detail = service.read_standard_mapping(actor, "huawei_yunshan")
    assert detail["published"]["version"] == 1
    assert len(detail["table_previews"]) >= 25
    assert any(t["table"] == "security-policy-rule" and "<filter" not in t["filter_xml"] and t["filter_xml"] for t in detail["table_previews"])

    # Create a custom mapping via YAML draft, then publish
    custom_yaml = """
vendor: TestVendor
platforms:
  - testos
namespace: urn:test:if
tables:
  interface:
    path: interfaces/interface
    fields:
      name: name
"""
    saved = service.save_standard_draft(actor, "test_vendor", service.StandardDraft(yaml_text=custom_yaml, revision=0))
    assert saved["revision"] == 1
    pub = service.publish_standard_mapping(actor, "test_vendor", service.Publish(revision=1, note="initial"))
    assert pub["version"] == 1

    # Duplicate vendor+platform on another mapping ID is rejected on publish
    service.save_standard_draft(actor, "test_vendor_dup", service.StandardDraft(yaml_text=custom_yaml, revision=0))
    with pytest.raises(HTTPException) as exc:
        service.publish_standard_mapping(actor, "test_vendor_dup", service.Publish(revision=1, note="dup"))
    assert exc.value.status_code == 409

    # StandardReader resolves DB published version
    reader = StandardReader()
    sel = reader.select({"vendor": "TestVendor", "platform": "testos"})
    assert sel is not None
    assert sel.ref == "test_vendor@v1"


def test_netconf_session_get_schema_validation_and_rpc():
    sent = []

    class FakeChannel:
        def settimeout(self, _):
            pass

        def sendall(self, data):
            sent.append(data.decode("utf-8"))

        def recv(self, _):
            return (
                '<rpc-reply message-id="1" xmlns="urn:ietf:params:xml:ns:netconf:base:1.0">'
                '<data xmlns="urn:ietf:params:xml:ns:yang:ietf-netconf-monitoring">'
                "module demo { namespace urn:demo; }"
                "</data></rpc-reply>]]>]]>"
            ).encode("utf-8")

    op = SimpleNamespace(event=lambda *a, **kw: None)
    profile = SimpleNamespace(max_output_bytes=1024 * 1024)
    session = NetconfSession(None, FakeChannel(), profile, op)

    with pytest.raises(DeviceAccessError):
        session.get_schema("bad<xml>")

    yang = session.get_schema("demo", version="2025-01-15")
    assert "module demo" in yang
    assert "<get-schema xmlns=\"urn:ietf:params:xml:ns:yang:ietf-netconf-monitoring\">" in sent[0]
    assert "<identifier>demo</identifier>" in sent[0]
    assert "<version>2025-01-15</version>" in sent[0]


def test_standard_reader_match_device_by_identity_and_modules():
    custom = standard.load(
        {
            "vendor": "Juniper",
            "platforms": ["junos"],
            "match": {
                "vendor_pattern": "^juniper",
                "module_pattern": "^junos-",
            },
            "namespace": "http://xml.juniper.net/xnm/1.1/xnm",
            "tables": {
                "interface": {"path": "interfaces/interface", "fields": {"name": "name"}},
            },
        },
        id="juniper_junos",
    )
    reader = StandardReader(loader=lambda: {"juniper_junos": (custom, 2), **standard.shipped()})

    # 1. Matches by RFC 8348 / OpenConfig vendor + hello modules (no netconf_identity.yaml needed)
    hit = reader.match_device(vendor="Juniper Networks", model="MX480", software="22.4R1", modules=["junos-conf-root"])
    assert hit is not None
    assert hit.ref == "juniper_junos@v2"

    # 2. Matches Huawei YunShan purely by hello modules even if hardware model is absent
    hw = reader.match_device(modules=["huawei-ifm", "huawei-routing"])
    assert hw is not None
    assert hw.mapping.id == "huawei_yunshan"

    # 3. Unknown vendor & modules returns None cleanly
    assert reader.match_device(vendor="UnknownCorp", modules=["unknown-mod"]) is None


def test_standard_trees_generic_and_explicit_interface_types():
    from src.apps.topology.backend.model.standard_trees import IF, device_tree

    records = {
        "interface": [
            {"name": "ge-0/0/0", "oper-status": "up"},
            {"name": "ae0", "oper-status": "up"},
            {"name": "irb.10", "oper-status": "up"},
            {"name": "lo0", "oper-status": "up"},
            {"name": "custom-port-1", "type": "ethernet", "oper-status": "up"},
            {"name": "MEth0/0/0", "oper-status": "up"},
        ]
    }
    res = device_tree(records, "junos")
    by_name = {item["name"]: item["type"] for item in res["tree"][IF]["interface"]}
    assert by_name["ge-0/0/0"] == "iana-if-type:ethernetCsmacd"
    assert by_name["ae0"] == "iana-if-type:ieee8023adLag"
    assert by_name["irb.10"] == "iana-if-type:l3ipvlan"
    assert by_name["lo0"] == "iana-if-type:softwareLoopback"
    assert by_name["custom-port-1"] == "iana-if-type:ethernetCsmacd"
    # MEth stays unmapped (management interface not forced into RFC 8343 data plane)
    assert "MEth0/0/0" not in by_name


def test_probe_address_reads_ietf_hardware_without_inventory(monkeypatch):
    class FakeSession:
        capabilities = (
            "urn:ietf:params:netconf:base:1.1",
            "urn:ietf:params:xml:ns:yang:ietf-hardware?module=ietf-hardware&revision=2018-03-13",
            "urn:ietf:params:xml:ns:yang:ietf-netconf-monitoring?module=ietf-netconf-monitoring",
            "urn:huawei:yang:huawei-ifm?module=huawei-ifm&revision=2020-01-01",
        )

        def get(self, subtree):
            assert "ietf-hardware" in subtree
            return (
                '<data xmlns="urn:ietf:params:xml:ns:netconf:base:1.0">'
                '<hardware xmlns="urn:ietf:params:xml:ns:yang:ietf-hardware">'
                "<component><name>chassis</name><mfg-name>Huawei</mfg-name>"
                "<model-name>AR6700</model-name><software-rev>1.25.1.1</software-rev></component>"
                "</hardware></data>"
            )

    @contextmanager
    def fake_target(actor, **kwargs):
        assert kwargs["address"] == "10.99.0.1"
        yield FakeSession(), (lambda: True), {"key": "ip:10.99.0.1", "address": "10.99.0.1", "display_name": "10.99.0.1"}

    recorded = {}
    monkeypatch.setattr(service, "_netconf_target", fake_target)
    monkeypatch.setattr(service, "_record_capabilities", lambda actor, key, caps, fc=None: recorded.update(key=key, count=len(caps)))

    actor = SimpleNamespace(user_id="tester")
    res = service.probe_address(actor, service.ProbeRequest(address="10.99.0.1"))
    assert res["status"] == "succeeded"
    assert res["identity"]["source"] == "ietf-hardware"
    assert res["identity"]["vendor"] == "Huawei"
    assert res["identity"]["model"] == "AR6700"
    assert res["identity"]["software"] == "1.25.1.1"
    assert res["supports_get_schema"] is True
    assert res["matched_mapping"]["id"] == "huawei_yunshan"
    assert recorded["key"] == "ip:10.99.0.1"


def test_extract_xml_leaves_and_parent_keys():
    xml = (
        '<data xmlns="urn:ietf:params:xml:ns:netconf:base:1.0">'
        '<ifm xmlns="urn:huawei:yang:huawei-ifm"><interfaces>'
        "<interface><name>GE0/0/0</name><admin-status>up</admin-status>"
        "<dynamic><oper-status>up</oper-status></dynamic></interface>"
        "<interface><name>GE0/0/1</name><admin-status>down</admin-status>"
        "<dynamic><oper-status>down</oper-status></dynamic></interface>"
        "</interfaces></ifm></data>"
    )
    out = schema_explorer.extract_xml_leaves(xml, "ifm/interfaces/interface", "urn:huawei:yang:huawei-ifm")
    assert out["row_count"] == 2
    by_leaf = {item["leaf"]: item for item in out["leaves"]}
    assert by_leaf["name"]["samples"] == ["GE0/0/0", "GE0/0/1"]
    assert by_leaf["dynamic/oper-status"]["samples"] == ["up", "down"]


def test_standard_mapping_import_export_delete(monkeypatch):
    engine = create_engine("sqlite:///:memory:")
    models.Base.metadata.create_all(engine)

    @contextmanager
    def mem_sessions():
        with Session(engine) as session, session.begin():
            yield session

    monkeypatch.setattr(service, "sessions", mem_sessions)
    actor = SimpleNamespace(user_id="tester")

    yaml_text = """
vendor: DemoNet
platforms: [demonos]
match:
  module_pattern: '^demonet-'
namespace: urn:demonet:if
tables:
  interface:
    path: interfaces/interface
    fields:
      name: name
"""
    imp = service.import_standard_mapping(
        actor,
        service.StandardImportRequest(id="demo_net", yaml_text=yaml_text, publish=True),
    )
    assert imp["id"] == "demo_net"
    assert imp["published_version"] == 1

    exp = service.export_standard_mapping(actor, "demo_net")
    assert exp["filename"] == "demo_net-v1.yaml"
    assert "DemoNet" in exp["yaml_text"]

    # Overwrite rejected unless overwrite=True
    with pytest.raises(HTTPException) as exc:
        service.import_standard_mapping(
            actor,
            service.StandardImportRequest(id="demo_net", yaml_text=yaml_text, overwrite=False),
        )
    assert exc.value.status_code == 409

    deleted = service.delete_standard_mapping(actor, "demo_net")
    assert deleted == {"id": "demo_net", "deleted": True}
    with pytest.raises(HTTPException) as exc2:
        service.read_standard_mapping(actor, "demo_net")
    assert exc2.value.status_code == 404


def test_probe_address_tier3_vendor_platform_component_fallback(monkeypatch):
    """When ietf-hardware is absent and openconfig-platform omits chassis info,
    probe falls back to the matched mapping's ``platform-component`` table."""

    class FakeCE1Session:
        capabilities = (
            "urn:ietf:params:netconf:base:1.1",
            "http://openconfig.net/yang/platform?module=openconfig-platform&revision=2020-01-01",
            "urn:ietf:params:xml:ns:yang:ietf-netconf-monitoring?module=ietf-netconf-monitoring",
            "urn:huawei:yang:huawei-ifm?module=huawei-ifm&revision=2020-01-01",
            "urn:huawei:yang:huawei-system?module=huawei-system&revision=2020-01-01",
        )

        def get(self, subtree):
            if "openconfig.net/yang/platform" in subtree:
                return (
                    '<data xmlns="urn:ietf:params:xml:ns:netconf:base:1.0">'
                    '<components xmlns="http://openconfig.net/yang/platform">'
                    "<component><name>FAN:1</name></component>"
                    "<component><name>TRANSCEIVER:GE1/0/1</name></component>"
                    "</components></data>"
                )
            if "huawei-system" in subtree:
                return (
                    '<data xmlns="urn:ietf:params:xml:ns:netconf:base:1.0">'
                    '<system xmlns="urn:huawei:yang:huawei-system"><system-info>'
                    "<sys-name>CE-1</sys-name>"
                    "<platform-name>YunShan OS</platform-name>"
                    "<product-name>CE6800</product-name>"
                    "<product-version>V300R025C10SPC500</product-version>"
                    "<hardware-model>CE</hardware-model>"
                    "<esn>\\0</esn>"
                    "</system-info></system></data>"
                )
            raise AssertionError(f"unexpected subtree: {subtree}")

    @contextmanager
    def fake_target(actor, **kwargs):
        yield FakeCE1Session(), (lambda: True), {"key": "ip:192.168.79.13", "address": "192.168.79.13", "display_name": "192.168.79.13"}

    monkeypatch.setattr(service, "_netconf_target", fake_target)
    monkeypatch.setattr(service, "_record_capabilities", lambda *a, **kw: None)
    monkeypatch.setattr(service, "published_standard_versions", lambda *a, **kw: {})

    actor = SimpleNamespace(user_id="tester")
    res = service.probe_address(actor, service.ProbeRequest(address="192.168.79.13"))
    assert res["status"] == "succeeded"
    assert res["identity"]["vendor"] == "Huawei"
    assert res["identity"]["model"] == "CE6800"
    assert res["identity"]["software"] == "YunShan OS V300R025C10SPC500"
    assert res["identity"]["source"] == "vendor_mapping:huawei_yunshan"
    assert res["identity"]["serial"] is None
    assert [a["source"] for a in res["identity"]["attempts"]][:2] == [
        "ietf-hardware",
        "openconfig-platform",
    ]
    assert "platform-component" in res["identity"]["attempts"][2]["source"]



