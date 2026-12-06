# SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
# SPDX-License-Identifier: Apache-2.0

import asyncio
import ipaddress
import logging
import time
import uuid
from collections import defaultdict
from functools import lru_cache

from asgiref.sync import async_to_sync, sync_to_async
from django.conf import settings
from django.http import HttpRequest, JsonResponse

from .response import bff_error

logger = logging.getLogger("bff.middleware")

_DEFAULT_TRUSTED_PROXY_CIDRS = (
    "127.0.0.0/8",
    "::1/128",
    "10.0.0.0/8",
    "172.16.0.0/12",
    "192.168.0.0/16",
)
_LOCAL_WINDOW_MAX_BUCKETS = 10_000


@lru_cache(maxsize=16)
def _parse_proxy_networks(cidrs: tuple[str, ...]) -> tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]:
    nets: list[ipaddress.IPv4Network | ipaddress.IPv6Network] = []
    for item in cidrs:
        text = item.strip()
        if not text:
            continue
        try:
            nets.append(ipaddress.ip_network(text, strict=False))
        except ValueError:
            logger.warning("Ignoring invalid trusted proxy CIDR: %r", text)
    return tuple(nets)


def _trusted_proxy_networks() -> tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]:
    configured = getattr(settings, "BFF_TRUSTED_PROXIES", None)
    if configured is None:
        return _parse_proxy_networks(_DEFAULT_TRUSTED_PROXY_CIDRS)
    if isinstance(configured, str):
        cidrs = tuple(p.strip() for p in configured.split(",") if p.strip())
    else:
        cidrs = tuple(str(p).strip() for p in configured if str(p).strip())
    return _parse_proxy_networks(cidrs)


def _is_in_networks(ip_str: str, networks: tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]) -> bool:
    try:
        addr = ipaddress.ip_address(ip_str.strip())
    except ValueError:
        return False
    return any(addr in net for net in networks)


def _valid_ip(value: str) -> str | None:
    text = value.strip()
    if not text:
        return None
    try:
        ipaddress.ip_address(text)
        return text
    except ValueError:
        return None


def get_client_ip(request: HttpRequest) -> str:
    remote_addr = (request.META.get("REMOTE_ADDR") or "").strip()
    trusted_nets = _trusted_proxy_networks()

    # Only trust proxy-injected forwarding headers when the immediate peer is a trusted proxy.
    if not remote_addr or not _is_in_networks(remote_addr, trusted_nets):
        return remote_addr or "unknown"

    xff = request.META.get("HTTP_X_FORWARDED_FOR")
    if xff:
        hops = [ip for part in xff.split(",") if (ip := _valid_ip(part))]
        if hops:
            proxy_count = int(getattr(settings, "BFF_TRUSTED_PROXY_COUNT", 0) or 0)
            if proxy_count > 0:
                idx = max(0, len(hops) - proxy_count)
                return hops[idx]
            # Walk right-to-left to strip trusted reverse proxies and prevent left-side header spoofing.
            for ip in reversed(hops):
                if not _is_in_networks(ip, trusted_nets):
                    return ip
            # All hops are private/trusted (e.g. LAN client behind reverse proxy): prefer rightmost hop.
            for ip in reversed(hops):
                if not ipaddress.ip_address(ip).is_loopback:
                    return ip
            return hops[-1]

    real_ip = _valid_ip(request.META.get("HTTP_X_REAL_IP", ""))
    if real_ip:
        return real_ip
    return remote_addr or "unknown"


def _resolve_response(response):
    if asyncio.iscoroutine(response):
        async def _await_coro():
            return await response

        return async_to_sync(_await_coro)()
    return response


def _attach_request_meta(request: HttpRequest) -> str:
    request_id = request.META.get("HTTP_X_REQUEST_ID") or str(uuid.uuid4())
    request.bff_request_id = request_id
    request.bff_start_time = time.monotonic()
    return request_id


def _log_request(request: HttpRequest, response, request_id: str) -> None:
    duration_ms = (time.monotonic() - request.bff_start_time) * 1000
    response["X-Request-ID"] = request_id
    logger.info(
        "bff_request",
        extra={
            "request_id": request_id,
            "method": request.method,
            "path": request.path,
            "status": response.status_code,
            "duration_ms": round(duration_ms, 2),
            "client_ip": get_client_ip(request),
        },
    )


class BFFRequestIDMiddleware:
    sync_capable = True
    async_capable = True

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request: HttpRequest):
        if asyncio.iscoroutinefunction(self.get_response):
            return self.__acall__(request)
        request_id = _attach_request_meta(request)
        response = _resolve_response(self.get_response(request))
        _log_request(request, response, request_id)
        return response

    async def __acall__(self, request: HttpRequest):
        request_id = _attach_request_meta(request)
        response = await self.get_response(request)
        _log_request(request, response, request_id)
        return response


class BFFRateLimitMiddleware:
    """限流：优先 Redis 滑动窗口，不可用时进程内计数。"""

    sync_capable = True
    async_capable = True

    def __init__(self, get_response):
        self.get_response = get_response
        self._window: dict[str, list[float]] = defaultdict(list)
        self._last_gc_at = time.monotonic()
        self._limit_chat = getattr(settings, "BFF_RATE_LIMIT_CHAT", 30)
        self._limit_default = getattr(settings, "BFF_RATE_LIMIT_DEFAULT", 600)
        self._window_seconds = getattr(settings, "BFF_RATE_LIMIT_WINDOW", 60)

    def _identity(self, request):
        # Validate the signature before using a claimed user ID as a quota key.
        # The view still checks account status, revocation and App grants.
        from rest_framework_simplejwt.tokens import AccessToken
        from rest_framework_simplejwt.exceptions import TokenError
        header = request.META.get("HTTP_AUTHORIZATION", "")
        if header.lower().startswith("bearer "):
            try:
                token = AccessToken(header[7:])
                claim = settings.SIMPLE_JWT.get("USER_ID_CLAIM", "user_id")
                if token.get(claim) is not None:
                    return f"user:{token[claim]}"
            except TokenError:
                pass
        return "ip:" + get_client_ip(request)

    def _limit(self, identity, path):
        if "/chat/" in path:
            return self._limit_chat
        return self._limit_default if identity.startswith("user:") else min(60, self._limit_default)

    def _redis_rate_limit(self, ip: str, path: str) -> tuple[bool, bool, int]:
        """Return (used_redis, limited, retry_after_seconds)."""
        try:
            import sys
            from pathlib import Path

            root = Path(__file__).resolve().parents[3]
            if str(root) not in sys.path:
                sys.path.insert(0, str(root))
            from src.auth.token_store import get_redis, invalidate_redis_client

            client = get_redis()
            if not client:
                return False, False, 0
            limit = self._limit(ip, path)
            bucket = int(time.time()) // self._window_seconds
            key = f"ratelimit:bff:{ip}:{bucket}:{ 'chat' if '/chat/' in path else 'default'}"
            try:
                count = client.incr(key)
                if count == 1:
                    client.expire(key, self._window_seconds + 1)
                if count > limit:
                    ttl = client.ttl(key)
                    return True, True, ttl if isinstance(ttl, int) and ttl > 0 else self._window_seconds
                return True, False, 0
            except Exception as exc:
                invalidate_redis_client(exc)
                return False, False, 0
        except Exception:
            return False, False, 0

    def _gc_local_windows(self, now: float) -> None:
        if now - self._last_gc_at < self._window_seconds and len(self._window) < _LOCAL_WINDOW_MAX_BUCKETS:
            return
        self._last_gc_at = now
        cutoff = now - self._window_seconds
        expired_keys = []
        for bucket, timestamps in list(self._window.items()):
            kept = [t for t in timestamps if t > cutoff]
            if kept:
                self._window[bucket] = kept
            else:
                expired_keys.append(bucket)
        for bucket in expired_keys:
            self._window.pop(bucket, None)
        if len(self._window) > _LOCAL_WINDOW_MAX_BUCKETS:
            overflow = len(self._window) - _LOCAL_WINDOW_MAX_BUCKETS
            for bucket in list(self._window.keys())[:overflow]:
                self._window.pop(bucket, None)

    def _clean_window(self, bucket: str, now: float) -> list[float]:
        cutoff = now - self._window_seconds
        timestamps = self._window.get(bucket)
        if not timestamps:
            self._window.pop(bucket, None)
            return []
        kept = [t for t in timestamps if t > cutoff]
        if kept:
            self._window[bucket] = kept
        else:
            self._window.pop(bucket, None)
        return kept

    def _is_rate_limited(self, ip: str, path: str, now: float | None = None) -> bool:
        current = time.monotonic() if now is None else now
        bucket = f"{ip}:{'chat' if '/chat/' in path else 'default'}"
        kept = self._clean_window(bucket, current)
        limit = self._limit(ip, path)
        return len(kept) >= limit

    def _check_rate_limit(self, request: HttpRequest):
        # Each external App request already consumes the user-facing budget.
        # Only a cryptographically authenticated service can avoid counting its
        # internal authorization callback a second time; the view still checks
        # the original user/worker token, current App grant and package digest.
        runtime = request.path == "/api/platform/apps/runtime/"
        if request.method == "POST" and request.path.startswith("/api/platform/apps/") and (
            runtime or request.path.endswith("/authorize/") or request.path.endswith("/worker-authorize/")
        ):
            import jwt
            from src.platform.kernel.runtime import authenticate

            try:
                authenticate(request.headers.get("Authorization" if runtime else "X-Netops-App-Service", ""))
            except (ValueError, jwt.InvalidTokenError):
                pass
            else:
                return None
        if settings.DEBUG and not getattr(settings, "BFF_RATE_LIMIT_IN_DEBUG", False):
            return None
        ip = self._identity(request)
        used_redis, limited, retry_after = self._redis_rate_limit(ip, request.path)
        if used_redis:
            if limited:
                return bff_error(
                    "Rate limit exceeded. Please try again later.",
                    429,
                    data={"retry_after_seconds": retry_after or self._window_seconds},
                )
            return None

        now = time.monotonic()
        self._gc_local_windows(now)
        if self._is_rate_limited(ip, request.path, now=now):
            return bff_error(
                "Rate limit exceeded. Please try again later.",
                429,
                data={"retry_after_seconds": self._window_seconds},
            )
        bucket = f"{ip}:{'chat' if '/chat/' in request.path else 'default'}"
        self._window[bucket].append(now)
        return None

    def __call__(self, request: HttpRequest):
        if asyncio.iscoroutinefunction(self.get_response):
            return self.__acall__(request)
        limited = self._check_rate_limit(request)
        if limited is not None:
            return limited
        response = _resolve_response(self.get_response(request))
        return response

    async def __acall__(self, request: HttpRequest):
        limited = await sync_to_async(self._check_rate_limit, thread_sensitive=False)(request)
        if limited is not None:
            return limited
        return await self.get_response(request)
