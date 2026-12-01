"""Unit tests for Stage 1 workbench APIs: structured diff, device table slices, evidence slices."""

from __future__ import annotations

import pytest
from fastapi import HTTPException

from src.apps.topology.backend import issues, normalize, schemas, service


def test_structured_diff_keeps_compat_and_adds_readable_details():
    before = {
        "nodes": [
            {"id": "n1", "name": "CE-1", "address": "10.0.0.1", "identity_status": "collected", "freshness": "observed"},
            {"id": "n2", "name": "USG-1", "address": "10.0.0.2", "identity_status": "collected", "freshness": "observed"},
        ],
        "links": [
            {"id": "l1", "source": "n1", "target": "n2", "label": "GE1/0/1", "state": "up", "available": True, "freshness": "observed"},
        ],
    }
    after = {
        "nodes": [
            {"id": "n1", "name": "CE-1", "address": "10.0.0.1", "identity_status": "collected", "freshness": "observed"},
            {"id": "n2", "name": "USG-1", "address": "10.0.0.2", "identity_status": "collected", "freshness": "not_observed"},
            {"id": "n3", "name": "AR-1", "address": "10.0.0.3", "identity_status": "collected", "freshness": "observed"},
        ],
        "links": [
            {"id": "l1", "source": "n1", "target": "n2", "label": "GE1/0/1", "state": "down", "available": False, "freshness": "observed"},
            {"id": "l2", "source": "n2", "target": "n3", "label": "GE0/0/0", "state": "up", "available": True, "freshness": "observed"},
        ],
    }

    diff = normalize.diff(before, after)

    assert diff["nodes"] == {"added": ["n3"], "removed": [], "changed": ["n2"]}
    assert diff["links"] == {"added": ["l2"], "removed": [], "changed": ["l1"]}
    assert diff["summary"] == {
        "nodes_added": 1,
        "nodes_removed": 0,
        "nodes_changed": 1,
        "links_added": 1,
        "links_removed": 0,
        "links_changed": 1,
    }
    assert diff["node_details"]["added"][0]["name"] == "AR-1"
    assert diff["node_details"]["changed"][0]["changes"] == [
        {"field": "freshness", "before": "observed", "after": "not_observed"}
    ]
    assert diff["link_details"]["changed"][0]["source"] == "CE-1"
    assert diff["link_details"]["changed"][0]["target"] == "USG-1"
    fields = {c["field"] for c in diff["link_details"]["changed"][0]["changes"]}
    assert fields == {"state", "available"}


def test_device_diff_entry_detects_interface_route_and_count_changes():
    old_obs = {
        "observed_at": "2026-11-28T01:00:00+00:00",
        "data": {
            "facts": {
                "version": {"hostname": "USG-1"},
                "interfaces": [{"ifname": "GE0/0/0", "oper_status": "up", "admin_status": "up"}],
                "routes": [
                    {"vrf": "default", "prefix": "203.0.113.1/32", "protocol": "ospf", "next_hops": [{"ip": "10.0.12.1", "ifname": "GE0/0/0"}]}
                ],
                "nat_rules": [{"type": "policy", "name": "client-easy-ip"}],
            }
        },
    }
    new_obs = {
        "observed_at": "2026-11-28T02:00:00+00:00",
        "data": {
            "facts": {
                "version": {"hostname": "USG-1"},
                "interfaces": [{"ifname": "GE0/0/0", "oper_status": "down", "admin_status": "down"}],
                "routes": [],
                "nat_rules": [],
            }
        },
    }

    entry = service._device_diff_entry("192.168.79.12", old_obs, new_obs)

    assert entry is not None
    assert entry["name"] == "USG-1"
    assert entry["interfaces"][0]["change"] == "status_changed"
    assert entry["routes"]["removed"] == [{"vrf": "default", "prefix": "203.0.113.1/32"}]
    assert entry["counts"]["nat_rules"] == {"before": 1, "after": 0}


def test_evidence_slice_supports_index_section_and_truncation():
    payload = {
        "address": "192.168.79.12",
        "outputs": {
            "interfaces": "GE0/0/0 up\n" * 20,
            "routes": "0.0.0.0/0 via 10.0.100.2",
        },
    }

    assert service._evidence_slice(payload) == payload

    index = service._evidence_slice(payload, section="index")
    assert index["mode"] == "index"
    keys = [item["key"] for item in index["sections"]]
    assert "outputs.interfaces" in keys
    assert "outputs.routes" in keys

    sliced = service._evidence_slice(payload, section="outputs.interfaces", max_chars=25)
    assert sliced["truncated"] is True
    assert len(sliced["content"]) == 25
    assert sliced["total_chars"] == len(payload["outputs"]["interfaces"])

    with pytest.raises(HTTPException) as exc:
        service._evidence_slice(payload, section="outputs.missing")
    assert exc.value.status_code == 404


def test_issues_derive_clears_node_and_cross_transport_stale_issues():
    # Clean NETCONF observation should clear prior node-level blockers and SSH fallback gaps.
    data = {
        "complete": True,
        "standard": {"records": {"interface": [{"name": "GE0/0/0"}], "lldp-neighbor": [], "route": []}},
        "capabilities": {},
        "fact_metadata": {},
    }
    found, clean = issues.derive(data, reason=None)
    assert found == []
    assert ("node", "ssh") in clean
    assert ("interfaces", "ssh") in clean
    assert ("lldp", "ssh") in clean
    assert ("routes", "ssh") in clean
    assert ("version", "ssh") in clean

    text = issues.explain("interfaces", "ssh", "partial", {"warnings": ["line:1:unrecognized_table_line"]})
    assert "CLI 解析模板" in text


def test_discovery_schema_allows_thousand_plus_scale():
    body = schemas.Discovery(
        request_id="req-scale-1500",
        seeds=["10.0.0.1"],
        allowed_cidrs=["10.0.0.0/16"],
        max_targets=1500,
    )
    assert body.max_targets == 1500

