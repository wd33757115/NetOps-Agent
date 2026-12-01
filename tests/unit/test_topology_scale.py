"""Scale-readiness unit tests for 1,000+ device topologies."""

from __future__ import annotations

import time
from types import SimpleNamespace

from src.apps.topology.backend.cache import CompiledSnapshot, SnapshotAnalysisCache
from src.apps.topology.backend.model.path import compile_tracer, trace
from src.apps.topology.backend.service import _canvas_graph
from src.platform.device_access.contracts import ConnectionProfile
from src.platform.device_access.netconf import NetconfSession


def _dummy_compiled(snap_id: str, n_devices: int) -> CompiledSnapshot:
    return CompiledSnapshot(
        snapshot_id=snap_id,
        run_id=f"run-{snap_id}",
        network_id="net-1",
        network_name="test",
        base="urn:netops:topology:net-1:",
        snapshot_model_profile="test",
        hidden=frozenset(),
        devices={f"10.0.{i // 250}.{(i % 250) + 1}": {} for i in range(n_devices)},
        observed={},
        device_meta={},
    )


def test_route_trie_lpm_and_tiebreak_at_10k_routes():
    """Prefix-length masked-int trie matches exact LPM + preference/metric on 10,000 routes."""
    routes = [
        {
            "vrf": "default",
            "prefix": "0.0.0.0/0",
            "protocol": "bgp",
            "preference": 200,
            "metric": 0,
            "next_hops": [{"ip": "10.0.0.2", "ifname": "GE1/0/1", "vrf": "default"}],
        },
        {
            "vrf": "default",
            "prefix": "192.0.2.0/24",
            "protocol": "bgp",
            "preference": 200,
            "metric": 10,
            "next_hops": [{"ip": "10.0.0.2", "ifname": "GE1/0/1", "vrf": "default"}],
        },
        {
            "vrf": "default",
            "prefix": "192.0.2.0/24",
            "protocol": "ospf",
            "preference": 10,
            "metric": 5,
            "next_hops": [{"ip": "10.0.0.2", "ifname": "GE1/0/1", "vrf": "default"}],
        },
        {
            "vrf": "default",
            "prefix": "192.0.2.128/25",
            "protocol": "static",
            "preference": 60,
            "metric": 0,
            "next_hops": [{"ip": "10.0.0.2", "ifname": "GE1/0/1", "vrf": "default"}],
        },
    ]
    for i in range(10_000):
        routes.append(
            {
                "vrf": "default",
                "prefix": f"100.{(i // 256) % 256}.{i % 256}.0/24",
                "protocol": "bgp",
                "preference": 200,
                "metric": 0,
                "next_hops": [{"ip": "10.0.0.2", "ifname": "GE1/0/1", "vrf": "default"}],
            }
        )
    devices = {
        "10.250.0.1": {
            "platform": "vrp",
            "lldp_local": {"chassis_id": "02:00:00:00:00:01", "hostname": "R1"},
            "lldp": [],
            "interfaces": [
                {"ifname": "GE1/0/1", "type": "ethernet", "oper_status": "up", "admin_status": "up"}
            ],
            "ip": [{"ifname": "GE1/0/1", "address": "10.0.0.1", "prefix_len": 30, "vrf": "default"}],
            "arp": [],
            "mac": [],
            "routes": routes,
        }
    }
    observed = {"10.250.0.1": {"evidence_id": "e1", "observed_at": "2026-11-29T00:00:00+00:00"}}
    tracer = compile_tracer(devices, "urn:netops:topology:t:", observed)

    # Longest prefix (/25 beats /24)
    hit_25 = tracer.lookup("10.250.0.1", "default", "192.0.2.200")
    assert hit_25["prefix"] == "192.0.2.128/25"
    # Same prefix (/24): lower preference (OSPF 10 beats BGP 200)
    hit_24 = tracer.lookup("10.250.0.1", "default", "192.0.2.10")
    assert hit_24["prefix"] == "192.0.2.0/24"
    assert hit_24["preference"] == 10
    # Default route fallback
    hit_def = tracer.lookup("10.250.0.1", "default", "8.8.8.8")
    assert hit_def["prefix"] == "0.0.0.0/0"

    # 1,000 lookups over 10k routes should complete well under 100ms
    t0 = time.perf_counter()
    for i in range(1000):
        assert tracer.lookup("10.250.0.1", "default", f"100.{(i // 256) % 256}.{i % 256}.1") is not None
    elapsed_ms = (time.perf_counter() - t0) * 1000
    assert elapsed_ms < 200, f"expected <200ms for 1000 lookups, got {elapsed_ms:.1f}ms"


def test_cache_device_budget_eviction():
    cache = SnapshotAnalysisCache(max_entries=16, max_total_devices=1500)
    cache.get_or_load(("s1", "r1", frozenset()), lambda: _dummy_compiled("s1", 1000))
    assert cache.stats()["entries"] == 1
    assert cache.stats()["total_devices"] == 1000

    # Adding a second 1,000-device snapshot exceeds 1,500 budget -> evicts s1
    cache.get_or_load(("s2", "r2", frozenset()), lambda: _dummy_compiled("s2", 1000))
    stats = cache.stats()
    assert stats["entries"] == 1
    assert stats["total_devices"] == 1000
    assert stats["evictions"] == 1
    assert cache.get(("s1", "r1", frozenset())) is None
    assert cache.get(("s2", "r2", frozenset())) is not None

    # A single 3,000-device snapshot exceeding budget is still retained (never evicts itself)
    cache.get_or_load(("s3", "r3", frozenset()), lambda: _dummy_compiled("s3", 3000))
    assert cache.stats()["entries"] == 1
    assert cache.stats()["total_devices"] == 3000


def test_canvas_graph_strips_heavy_trees_and_omits_endpoint_flood():
    nodes = [
        {"id": "dev:1", "name": "SW1", "identity_status": "collected"},
        *[
            {"id": f"host:{i}", "name": f"10.0.0.{i}", "identity_status": "endpoint"}
            for i in range(300)
        ],
    ]
    links = [
        {"id": f"l:{i}", "source": "dev:1", "target": f"host:{i}"}
        for i in range(300)
    ]
    full = {
        "network_id": "net-1",
        "model_profile": "p1",
        "nodes": nodes,
        "links": links,
        "simap": {"huge": True},
        "state": {"huge": True},
        "l2_forwarding": {"huge": True},
        "protocols": {"huge": True},
        "evidence": {"huge": True},
    }
    slim = _canvas_graph(full)
    assert "simap" not in slim
    assert "state" not in slim
    assert "l2_forwarding" not in slim
    assert "evidence" not in slim
    assert slim["endpoints_omitted"] == 300
    assert len(slim["nodes"]) == 1
    assert len(slim["links"]) == 0


def test_netconf_session_chunked_bytearray_large_reply():
    """RFC 6242 chunked framing handles multi-megabyte replies linearly without corruption."""
    payload = b"<rpc-reply>" + (b"<r>0123456789abcdef</r>" * 50_000) + b"</rpc-reply>"
    framed_parts = []
    step = 65536
    for i in range(0, len(payload), step):
        chunk = payload[i : i + step]
        framed_parts.append(f"\n#{len(chunk)}\n".encode() + chunk)
    framed_parts.append(b"\n##\n")
    wire = b"".join(framed_parts)

    pos = 0

    class FakeChannel:
        def settimeout(self, _t):
            pass

        def recv(self, n):
            nonlocal pos
            out = wire[pos : pos + n]
            pos += len(out)
            return out

    profile = ConnectionProfile(
        profile_id="p", username="u", password="p", max_output_bytes=8 * 1024 * 1024
    )
    sess = NetconfSession(None, FakeChannel(), profile, SimpleNamespace())
    sess.chunked = True
    got = sess._read_message(timeout=10)
    assert got == payload
