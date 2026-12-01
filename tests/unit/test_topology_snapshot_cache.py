"""Unit, concurrency, and scale-performance tests for the snapshot analysis LRU cache."""

from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor

from src.apps.topology.backend.cache import CompiledSnapshot, SnapshotAnalysisCache
from src.apps.topology.backend.model.path import compile_tracer, locate_with_exits, trace


def _dummy_bundle(snap_id: str, built_at: float = 0.0) -> CompiledSnapshot:
    return CompiledSnapshot(
        snapshot_id=snap_id,
        run_id=f"run-{snap_id}",
        network_id="net-1",
        network_name="TestNet",
        base="urn:test:cache:",
        snapshot_model_profile="profile-v2",
        hidden=frozenset(),
        devices={},
        observed={},
        device_meta={},
        built_at=built_at,
    )


def test_lru_eviction_order_and_stats():
    now = [100.0]
    cache = SnapshotAnalysisCache(max_entries=2, ttl_seconds=600, clock=lambda: now[0])
    loads = []

    def loader(snap_id):
        def _run():
            loads.append(snap_id)
            return _dummy_bundle(snap_id)

        return _run

    a = cache.get_or_load(("snap-a", "run-a", frozenset()), loader("snap-a"))
    b = cache.get_or_load(("snap-b", "run-b", frozenset()), loader("snap-b"))
    # Touch snap-a so snap-b becomes LRU.
    a2 = cache.get_or_load(("snap-a", "run-a", frozenset()), loader("snap-a"))
    assert a2 is a
    # Loading snap-c evicts snap-b, keeping snap-a and snap-c.
    cache.get_or_load(("snap-c", "run-c", frozenset()), loader("snap-c"))
    assert cache.get(("snap-b", "run-b", frozenset())) is None
    assert cache.get(("snap-a", "run-a", frozenset())) is a
    assert loads == ["snap-a", "snap-b", "snap-c"]
    stats = cache.stats()
    assert stats["entries"] == 2
    assert stats["hits"] == 2
    assert stats["misses"] == 3
    assert stats["evictions"] == 1
    assert b.snapshot_id == "snap-b"


def test_ttl_expiry_and_invalidate():
    now = [1000.0]
    cache = SnapshotAnalysisCache(max_entries=4, ttl_seconds=60, clock=lambda: now[0])
    calls = 0

    def loader():
        nonlocal calls
        calls += 1
        return _dummy_bundle("snap-1")

    key = ("snap-1", "run-1", frozenset())
    first = cache.get_or_load(key, loader)
    now[0] = 1059.0
    assert cache.get_or_load(key, loader) is first
    assert calls == 1

    # Past TTL: reloads cleanly.
    now[0] = 1060.0
    second = cache.get_or_load(key, loader)
    assert second is not first
    assert calls == 2

    # Invalidate by snapshot_id clears all hidden-fact variants for that snapshot.
    key_hidden = ("snap-1", "run-1", frozenset({"acl_rules"}))
    cache.get_or_load(key_hidden, loader)
    removed = cache.invalidate("snap-1")
    assert removed == 2
    assert cache.stats()["entries"] == 0


def test_cache_disabled_when_max_entries_zero():
    cache = SnapshotAnalysisCache(max_entries=0, ttl_seconds=60)
    calls = 0

    def loader():
        nonlocal calls
        calls += 1
        return _dummy_bundle("snap-0")

    key = ("snap-0", "run-0", frozenset())
    first = cache.get_or_load(key, loader)
    second = cache.get_or_load(key, loader)
    assert first is not second
    assert calls == 2
    assert cache.stats()["entries"] == 0


def _synthetic_chain(device_count: int):
    """Build a linear routed chain of ``device_count`` devices with hosts on both ends."""
    devices = {}
    for i in range(device_count):
        addr = f"192.168.{i // 250}.{i % 250 + 1}"
        mac = f"00:aa:bb:cc:{i // 256:02x}:{i % 256:02x}"
        interfaces, ips, arps, lldps, routes = [], [], [], [], []
        if i == 0:
            interfaces.append({"ifname": "GE0/0/0", "type": "ethernet", "admin_status": "up", "oper_status": "up"})
            ips.append({"ifname": "GE0/0/0", "vrf": "default", "address": "10.10.0.1", "prefix_len": 24})
            arps.append({"ifname": "GE0/0/0", "vrf": "default", "ip": "10.10.0.10", "mac": "aa:00:00:00:00:01"})
            routes.append(
                {
                    "vrf": "default",
                    "prefix": "10.10.0.0/24",
                    "protocol": "direct",
                    "next_hops": [{"ip": "10.10.0.1", "ifname": "GE0/0/0", "vrf": "default"}],
                }
            )
        if i == device_count - 1:
            interfaces.append({"ifname": "GE0/0/2", "type": "ethernet", "admin_status": "up", "oper_status": "up"})
            ips.append({"ifname": "GE0/0/2", "vrf": "default", "address": "10.20.0.1", "prefix_len": 24})
            arps.append({"ifname": "GE0/0/2", "vrf": "default", "ip": "10.20.0.20", "mac": "aa:00:00:00:00:02"})
            routes.append(
                {
                    "vrf": "default",
                    "prefix": "10.20.0.0/24",
                    "protocol": "direct",
                    "next_hops": [{"ip": "10.20.0.1", "ifname": "GE0/0/2", "vrf": "default"}],
                }
            )
        if i > 0:
            prev_mac = f"00:aa:bb:cc:{(i - 1) // 256:02x}:{(i - 1) % 256:02x}"
            net_a, net_b = (i - 1) // 64, ((i - 1) % 64) * 4
            local_ip = f"172.16.{net_a}.{net_b + 2}"
            peer_ip = f"172.16.{net_a}.{net_b + 1}"
            interfaces.append({"ifname": "GE0/0/1", "type": "ethernet", "admin_status": "up", "oper_status": "up"})
            ips.append({"ifname": "GE0/0/1", "vrf": "default", "address": local_ip, "prefix_len": 30})
            arps.append({"ifname": "GE0/0/1", "vrf": "default", "ip": peer_ip, "mac": prev_mac})
            lldps.append(
                {
                    "local_if": "GE0/0/1",
                    "remote_chassis_id": prev_mac,
                    "remote_port_id": "GE0/0/3",
                    "remote_sysname": f"R-{i - 1}",
                }
            )
            routes.append(
                {
                    "vrf": "default",
                    "prefix": "10.10.0.0/24",
                    "protocol": "ospf",
                    "next_hops": [{"ip": peer_ip, "ifname": "GE0/0/1", "vrf": "default"}],
                }
            )
        if i < device_count - 1:
            next_mac = f"00:aa:bb:cc:{(i + 1) // 256:02x}:{(i + 1) % 256:02x}"
            net_a, net_b = i // 64, (i % 64) * 4
            local_ip = f"172.16.{net_a}.{net_b + 1}"
            peer_ip = f"172.16.{net_a}.{net_b + 2}"
            interfaces.append({"ifname": "GE0/0/3", "type": "ethernet", "admin_status": "up", "oper_status": "up"})
            ips.append({"ifname": "GE0/0/3", "vrf": "default", "address": local_ip, "prefix_len": 30})
            arps.append({"ifname": "GE0/0/3", "vrf": "default", "ip": peer_ip, "mac": next_mac})
            lldps.append(
                {
                    "local_if": "GE0/0/3",
                    "remote_chassis_id": next_mac,
                    "remote_port_id": "GE0/0/1",
                    "remote_sysname": f"R-{i + 1}",
                }
            )
            routes.append(
                {
                    "vrf": "default",
                    "prefix": "10.20.0.0/24",
                    "protocol": "ospf",
                    "next_hops": [{"ip": peer_ip, "ifname": "GE0/0/3", "vrf": "default"}],
                }
            )
        # Add realistic background routes to exercise pre-compiled route index.
        for r in range(25):
            routes.append(
                {
                    "vrf": "default",
                    "prefix": f"10.100.{i % 200}.{r * 4}/30",
                    "protocol": "static",
                    "next_hops": [{"ip": "10.10.0.1" if i == 0 else local_ip, "ifname": ips[0]["ifname"], "vrf": "default"}],
                }
            )
        devices[addr] = {
            "platform": "vrp",
            "lldp_local": {"chassis_id": mac, "hostname": f"R-{i}"},
            "lldp": lldps,
            "interfaces": interfaces,
            "ip": ips,
            "arp": arps,
            "routes": routes,
            "acl_rules": [],
            "acl_bindings": [],
            "nat_rules": [],
            "nat_bindings": [],
            "pbr_rules": [],
            "pbr_bindings": [],
            "security_zones": [],
        }
    return devices


def test_cached_tracer_matches_uncached_and_scales_on_100_devices():
    """Verify exact equivalence, thread safety, and <50ms hot trace latency on 100 devices."""
    devices = _synthetic_chain(100)
    base = "urn:test:scale100:"

    # Uncached cold baseline
    t0 = time.perf_counter()
    cold_trace = trace(devices, base, "10.10.0.10", "10.20.0.20", protocol="tcp", dst_port=443)
    cold_ms = (time.perf_counter() - t0) * 1000
    assert cold_trace["forward"]["paths"][0]["end"]["status"] == "loop" or len(cold_trace["forward"]["paths"][0]["hops"]) >= 32

    # Compile once and verify exact equality + fast hot hit on a 12-hop chain
    small = _synthetic_chain(12)
    uncached = trace(small, base, "10.10.0.10", "10.20.0.20", protocol="tcp", dst_port=443)
    assert uncached["forward"]["status"] == "complete"
    assert len(uncached["forward"]["paths"][0]["hops"]) == 12
    assert uncached["symmetric"] is True

    bundle = CompiledSnapshot(
        snapshot_id="snap-12",
        run_id="run-12",
        network_id="net-12",
        network_name="Chain12",
        base=base,
        snapshot_model_profile="profile-v2",
        hidden=frozenset(),
        devices=small,
        observed={},
        device_meta={},
    )
    cached_trace = trace(
        small, base, "10.10.0.10", "10.20.0.20", protocol="tcp", dst_port=443, tracer=bundle.get_tracer()
    )
    assert cached_trace == uncached

    uncached_loc = locate_with_exits(small, base, "10.10.0.10")
    cached_loc = locate_with_exits(
        small, base, "10.10.0.10", locator=bundle.get_locator(), tracer=bundle.get_tracer()
    )
    assert cached_loc == uncached_loc

    # Concurrent calls sharing one compiled tracer must all succeed identically.
    compiled_100 = compile_tracer(devices, base)
    barrier = threading.Barrier(6)

    def _worker(_):
        barrier.wait()
        t_start = time.perf_counter()
        res = trace(devices, base, "10.10.0.10", "10.20.0.20", protocol="tcp", dst_port=443, tracer=compiled_100)
        elapsed_ms = (time.perf_counter() - t_start) * 1000
        return res, elapsed_ms

    with ThreadPoolExecutor(max_workers=6) as pool:
        outcomes = list(pool.map(_worker, range(6)))

    for res, elapsed_ms in outcomes:
        assert res == cold_trace
        assert elapsed_ms < 200.0, f"Hot cached 100-device trace took {elapsed_ms:.1f}ms (cold was {cold_ms:.1f}ms)"

    # Single-thread hot measurement on 100 devices must be dramatically faster than cold.
    t1 = time.perf_counter()
    hot = trace(devices, base, "10.10.0.10", "10.20.0.20", protocol="tcp", dst_port=443, tracer=compiled_100)
    hot_ms = (time.perf_counter() - t1) * 1000
    assert hot == cold_trace
    assert hot_ms < 50.0, f"Expected <50ms hot trace on 100 devices, got {hot_ms:.2f}ms (cold: {cold_ms:.2f}ms)"
    assert hot_ms * 5 < cold_ms, f"Expected >=5x speedup: cold={cold_ms:.2f}ms, hot={hot_ms:.2f}ms"
