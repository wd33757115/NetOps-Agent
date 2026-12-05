"""One SSH admission implementation for collection, probes and future terminals."""

import hashlib
from contextlib import contextmanager
from threading import Condition
from time import monotonic

from .concurrency import (
    ConcurrencyWaitTimeoutError,
    DistributedSSHQuota,
    HierarchicalSSHLeaseManager,
)


def _scope_key(prefix: str, value: str) -> str:
    digest = hashlib.sha256(value.encode("utf-8")).hexdigest()
    return f"{prefix}:{digest}"


def lease_manager(*, wait_seconds: int | None = None):
    from src.common.config import get_settings

    settings = get_settings()
    effective_wait = (
        max(1, int(wait_seconds))
        if wait_seconds is not None
        else settings.PATROL_CONCURRENCY_WAIT_SECONDS
    )
    options = dict(
        lease_seconds=settings.PATROL_CONCURRENCY_LEASE_SECONDS,
        wait_seconds=effective_wait,
        enabled=settings.PATROL_DISTRIBUTED_CONCURRENCY_ENABLED,
        # A new access path must never bypass admission when Redis is unavailable.
        fail_closed=True,
    )
    return HierarchicalSSHLeaseManager(
        global_semaphore=DistributedSSHQuota(limit=settings.PATROL_MAX_CONCURRENCY, **options),
        site_limit=settings.PATROL_SITE_MAX_CONCURRENCY,
        **options,
    )


# Shared across instances; the distributed deployment continues to use Redis.
_condition = Condition()
_active: dict[str, int] = {}


class SSHAdmission:
    @contextmanager
    def hold(
        self,
        target,
        profile,
        *,
        device_limit: int | None = None,
        wait_seconds: int | None = None,
    ):
        from src.common.config import get_settings

        settings = get_settings()
        # Inventory IDs deliberately retain the existing device fence identity.
        key = target.device_id or f"{target.management_domain}|{target.host}|{profile.port}"
        effective_device_limit = max(1, int(device_limit)) if device_limit is not None else 1
        effective_wait = (
            max(1, int(wait_seconds))
            if wait_seconds is not None
            else settings.PATROL_CONCURRENCY_WAIT_SECONDS
        )
        if settings.PATROL_DISTRIBUTED_CONCURRENCY_ENABLED:
            if effective_device_limit <= 1:
                manager = lease_manager(wait_seconds=effective_wait)
                with manager.reserve(device_id=key, site=target.site) as lease:
                    yield lambda: manager.assert_lease(lease)
                return
            options = dict(
                lease_seconds=settings.PATROL_CONCURRENCY_LEASE_SECONDS,
                wait_seconds=effective_wait,
                enabled=True,
                fail_closed=True,
            )
            global_sem = DistributedSSHQuota(limit=settings.PATROL_MAX_CONCURRENCY, **options)
            site_sem = DistributedSSHQuota(
                limit=settings.PATROL_SITE_MAX_CONCURRENCY,
                key="netops:patrol:ssh:site",
                **options,
            )
            device_sem = DistributedSSHQuota(
                limit=effective_device_limit,
                key="netops:patrol:ssh:device-quota",
                **options,
            )
            site_key = _scope_key("netops:patrol:ssh:site", str(target.site or "__unassigned__"))
            device_key = _scope_key("netops:patrol:ssh:device-quota", key)
            global_lease = global_sem.acquire()
            with global_sem.maintain(global_lease):
                site_lease = site_sem.acquire(key=site_key)
                with site_sem.maintain(site_lease):
                    device_lease = device_sem.acquire(key=device_key)
                    with device_sem.maintain(device_lease):

                        def assert_all():
                            global_sem.assert_lease(global_lease)
                            site_sem.assert_lease(site_lease)
                            device_sem.assert_lease(device_lease)

                        assert_all()
                        yield assert_all
            return
        device_scope = f"device-quota:{key}" if effective_device_limit > 1 else f"device:{key}"
        scopes = {
            "global": max(1, settings.PATROL_MAX_CONCURRENCY),
            f"site:{target.site}": max(1, settings.PATROL_SITE_MAX_CONCURRENCY),
            device_scope: effective_device_limit,
        }
        deadline = monotonic() + effective_wait
        with _condition:
            while any(_active.get(scope, 0) >= limit for scope, limit in scopes.items()):
                remaining = deadline - monotonic()
                if remaining <= 0:
                    raise ConcurrencyWaitTimeoutError("timed out waiting for local SSH admission")
                _condition.wait(remaining)
            for scope in scopes:
                _active[scope] = _active.get(scope, 0) + 1
        try:
            yield lambda: None
        finally:
            with _condition:
                for scope in scopes:
                    _active[scope] -= 1
                    if not _active[scope]:
                        del _active[scope]
                _condition.notify_all()

    @contextmanager
    def hold_interactive(self, target, profile):
        """Interactive human terminal / batch concurrency quota per device."""
        from src.common.config import get_settings

        settings = get_settings()
        device_limit = max(
            1, int(getattr(settings, "DEVICE_ACCESS_INTERACTIVE_DEVICE_CONCURRENCY", 4))
        )
        wait_seconds = max(
            1, int(getattr(settings, "DEVICE_ACCESS_INTERACTIVE_WAIT_SECONDS", 10))
        )
        with self.hold(
            target,
            profile,
            device_limit=device_limit,
            wait_seconds=wait_seconds,
        ) as lease:
            yield lease
