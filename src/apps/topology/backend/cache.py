"""Thread-safe in-memory LRU cache for immutable topology snapshot analysis models.

Snapshots are immutable once written by ``service._finish``. Re-querying the same
snapshot across ``locate``, ``trace_path``, ``vpn_services`` and ``device_tables``
previously reloaded every device's JSONB observation from PostgreSQL and rebuilt
the RFC 8349 route trees, SIMAP L2/L3 topology graph and L2 forwarding state on
every single call.

This module caches the compiled read-only bundle per ``(snapshot_id, run_id, hidden)``
in a bounded, TTL-expiring LRU store. Compiled models are never mutated by queries
(lazy ACL/PBR tables inside ``_Tracer`` are protected by a per-tracer lock, and
cached ``services`` results are returned as deep copies).
"""

from __future__ import annotations

import os
import threading
import time
from collections import OrderedDict
from copy import deepcopy
from dataclasses import dataclass, field
from typing import Any, Callable


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        return int(raw.strip())
    except ValueError:
        return default


DEFAULT_MAX_ENTRIES = 16
DEFAULT_TTL_SECONDS = 1800  # 30 minutes
DEFAULT_MAX_TOTAL_DEVICES = 2500  # Memory-bounded device budget across all cached snapshots


@dataclass
class CompiledSnapshot:
    """Immutable snapshot facts plus lazily compiled, thread-safe query models."""

    snapshot_id: str
    run_id: str
    network_id: str
    network_name: str
    base: str
    snapshot_model_profile: str | None
    hidden: frozenset[str]
    devices: dict[str, dict[str, Any]]
    observed: dict[str, dict[str, Any]]
    device_meta: dict[str, dict[str, Any]]
    manual_nodes: list[dict[str, Any]] = field(default_factory=list)
    built_at: float = field(default_factory=time.monotonic)
    _lock: threading.RLock = field(default_factory=threading.RLock, repr=False, compare=False)
    _locator: Any = field(default=None, repr=False, compare=False)
    _tracer: Any = field(default=None, repr=False, compare=False)
    _services: dict[str, Any] | None = field(default=None, repr=False, compare=False)

    def get_locator(self):
        if self._locator is not None:
            return self._locator
        with self._lock:
            if self._locator is None:
                from .model.locate import _Locator

                self._locator = _Locator(self.devices, self.base, self.observed)
            return self._locator

    def get_tracer(self):
        if self._tracer is not None:
            return self._tracer
        with self._lock:
            if self._tracer is None:
                from .model.path import compile_tracer

                self._tracer = compile_tracer(self.devices, self.base, self.observed)
            return self._tracer

    def get_services(self) -> dict[str, Any]:
        if self._services is None:
            with self._lock:
                if self._services is None:
                    from .model.services import project_services

                    self._services = project_services(self.devices, self.base)
        return deepcopy(self._services)


class SnapshotAnalysisCache:
    """Bounded, thread-safe, TTL-aware LRU cache keyed by immutable snapshot identity."""

    def __init__(
        self,
        *,
        max_entries: int | None = None,
        ttl_seconds: float | None = None,
        max_total_devices: int | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._max_entries = max_entries
        self._ttl_seconds = ttl_seconds
        self._max_total_devices = max_total_devices
        self._clock = clock
        self._lock = threading.RLock()
        self._entries: OrderedDict[tuple[Any, ...], CompiledSnapshot] = OrderedDict()
        self._hits = 0
        self._misses = 0
        self._evictions = 0

    @property
    def max_entries(self) -> int:
        if self._max_entries is not None:
            return max(0, self._max_entries)
        return max(0, _env_int("NETOPS_TOPOLOGY_CACHE_SIZE", DEFAULT_MAX_ENTRIES))

    @property
    def ttl_seconds(self) -> float:
        if self._ttl_seconds is not None:
            return float(self._ttl_seconds)
        return float(_env_int("NETOPS_TOPOLOGY_CACHE_TTL_SECONDS", DEFAULT_TTL_SECONDS))

    @property
    def max_total_devices(self) -> int:
        if self._max_total_devices is not None:
            return max(0, self._max_total_devices)
        return max(0, _env_int("NETOPS_TOPOLOGY_CACHE_MAX_DEVICES", DEFAULT_MAX_TOTAL_DEVICES))

    def _expired(self, entry: CompiledSnapshot, now_ts: float) -> bool:
        ttl = self.ttl_seconds
        return ttl > 0 and (now_ts - entry.built_at) >= ttl

    def get(self, key: tuple[Any, ...]) -> CompiledSnapshot | None:
        if self.max_entries <= 0:
            return None
        now_ts = self._clock()
        with self._lock:
            entry = self._entries.get(key)
            if entry is None:
                return None
            if self._expired(entry, now_ts):
                self._entries.pop(key, None)
                self._evictions += 1
                return None
            self._entries.move_to_end(key)
            self._hits += 1
            return entry

    def get_or_load(
        self, key: tuple[Any, ...], loader: Callable[[], CompiledSnapshot]
    ) -> CompiledSnapshot:
        cap = self.max_entries
        if cap <= 0:
            with self._lock:
                self._misses += 1
            return loader()

        hit = self.get(key)
        if hit is not None:
            return hit

        # Build outside the global LRU lock so a cold snapshot never blocks hot hits.
        built = loader()
        built.built_at = self._clock()
        now_ts = built.built_at
        with self._lock:
            self._misses += 1
            existing = self._entries.get(key)
            if existing is not None and not self._expired(existing, now_ts):
                self._entries.move_to_end(key)
                return existing
            self._entries[key] = built
            self._entries.move_to_end(key)
            dev_cap = self.max_total_devices
            while len(self._entries) > cap or (
                dev_cap > 0
                and len(self._entries) > 1
                and sum(len(e.devices) for e in self._entries.values()) > dev_cap
            ):
                self._entries.popitem(last=False)
                self._evictions += 1
            return built

    def invalidate(self, snapshot_id: str | None = None) -> int:
        with self._lock:
            if snapshot_id is None:
                removed = len(self._entries)
                self._entries.clear()
                return removed
            keys = [k for k in self._entries if k and k[0] == snapshot_id]
            for k in keys:
                self._entries.pop(k, None)
            return len(keys)

    def invalidate_network(self, network_id: str) -> int:
        with self._lock:
            keys = [
                k for k, entry in self._entries.items() if entry.network_id == network_id
            ]
            for k in keys:
                self._entries.pop(k, None)
            return len(keys)

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()
            self._hits = 0
            self._misses = 0
            self._evictions = 0

    def stats(self) -> dict[str, Any]:
        with self._lock:
            return {
                "entries": len(self._entries),
                "max_entries": self.max_entries,
                "total_devices": sum(len(e.devices) for e in self._entries.values()),
                "max_total_devices": self.max_total_devices,
                "ttl_seconds": self.ttl_seconds,
                "hits": self._hits,
                "misses": self._misses,
                "evictions": self._evictions,
            }


SNAPSHOT_CACHE = SnapshotAnalysisCache()
