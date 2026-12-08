# SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
# SPDX-License-Identifier: Apache-2.0

"""FastAPI 侧 BFF 内部请求校验。"""

from __future__ import annotations

import hashlib
import hmac
import os
import time
from collections.abc import Mapping

BFF_SIGNATURE_HEADER = "X-BFF-Signature"
BFF_TIMESTAMP_HEADER = "X-BFF-Timestamp"
BFF_SIGNATURE_TTL_SECONDS = 60

_SIGNED_IDENTITY_HEADERS = (
    "X-Forwarded-From",
    "X-Internal-Request",
    "X-User-Id",
    "X-User-Name",
    "X-User-Role",
    "X-User-Permissions",
    "X-User-Thread-Prefix",
    "X-Session-Id",
)

# 允许不经 BFF 直连的路径（外部 ITSM 等集成场景，可通过环境变量关闭）
_ITSM_DIRECT_PATHS = {
    "/api/v1/itsm/webhook/firewall-policy",
    "/api/v1/itsm/webhook/callback",
}


def is_enforce_bff_origin_enabled() -> bool:
    """是否启用「仅允许 Django BFF 转发」策略。"""
    value = os.getenv("ENFORCE_BFF_ORIGIN", "").strip().lower()
    if value in {"true", "1", "yes", "on"}:
        return True
    if value in {"false", "0", "no", "off"}:
        return False

    # 未显式配置时：DEBUG=false 默认开启，DEBUG=true 默认关闭（便于本地直连调试）
    debug = os.getenv("DEBUG", "false").strip().lower() in {"true", "1", "t", "yes"}
    return not debug


def allow_direct_itsm_access() -> bool:
    """是否允许 ITSM webhook 绕过 BFF 校验（默认关闭，统一走 Django）。"""
    return os.getenv("ALLOW_DIRECT_ITSM", "").strip().lower() in {"true", "1", "yes", "on"}


def _get_header(headers: Mapping[str, str], name: str) -> str:
    lowered = name.lower()
    for key, value in headers.items():
        if key.lower() == lowered:
            return value
    return ""


def _internal_secret(override: str | None = None) -> str:
    if override is not None:
        return override
    value = os.getenv("NETOPS_APP_INTERNAL_SECRET", "")
    if not value:
        try:
            from src.common.config import get_settings

            value = get_settings().NETOPS_APP_INTERNAL_SECRET
        except Exception:
            value = ""
    return value


def _canonical_bff_payload(headers: Mapping[str, str], timestamp: str) -> str:
    parts = [timestamp]
    for name in _SIGNED_IDENTITY_HEADERS:
        parts.append(_get_header(headers, name))
    return "\n".join(parts)


def sign_bff_headers(
    headers: Mapping[str, str],
    *,
    timestamp: int | None = None,
    secret: str | None = None,
) -> dict[str, str]:
    """为 Django BFF 转发头生成短期 HMAC-SHA256 签名，绑定身份上下文防伪造与篡改。"""
    signed = dict(headers)
    signed.pop(BFF_SIGNATURE_HEADER, None)
    signed.pop(BFF_TIMESTAMP_HEADER, None)
    key = _internal_secret(secret)
    if len(key) < 32:
        return signed
    ts = str(int(time.time()) if timestamp is None else int(timestamp))
    payload = _canonical_bff_payload(signed, ts).encode("utf-8")
    digest = hmac.new(key.encode("utf-8"), payload, hashlib.sha256).hexdigest()
    signed[BFF_TIMESTAMP_HEADER] = ts
    signed[BFF_SIGNATURE_HEADER] = digest
    return signed


def is_trusted_bff_request(
    headers: Mapping[str, str],
    *,
    now: float | None = None,
    secret: str | None = None,
) -> bool:
    """校验是否来自 Django BFF 的可信内部转发（必须通过 HMAC 签名与时间窗校验）。"""
    forwarded_from = _get_header(headers, "X-Forwarded-From")
    internal_request = _get_header(headers, "X-Internal-Request")
    if forwarded_from != "django-bff" or internal_request.lower() != "true":
        return False

    key = _internal_secret(secret)
    if len(key) < 32:
        return False

    ts_raw = _get_header(headers, BFF_TIMESTAMP_HEADER).strip()
    sig = _get_header(headers, BFF_SIGNATURE_HEADER).strip()
    if not ts_raw or not sig:
        return False
    try:
        ts = int(ts_raw)
    except ValueError:
        return False
    current = time.time() if now is None else now
    if abs(current - ts) > BFF_SIGNATURE_TTL_SECONDS:
        return False

    expected = hmac.new(
        key.encode("utf-8"),
        _canonical_bff_payload(headers, ts_raw).encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(sig, expected)


def is_local_health_probe(path: str, client_host: str | None) -> bool:
    """容器/宿主机本机环回对 /health 的就绪与存活探测无需经由 BFF 签名转发。"""
    return path == "/health" and (client_host or "").strip() in {"127.0.0.1", "::1"}


def is_bff_bypass_path(path: str) -> bool:
    """在启用 BFF 校验时，是否允许该路径直连 FastAPI。"""
    if not allow_direct_itsm_access():
        return False
    if path in _ITSM_DIRECT_PATHS:
        return True
    # 插件化 Webhook：/api/v1/itsm/webhook/{route_key}
    return path.startswith("/api/v1/itsm/webhook/")


def reject_envelope(*, request_id: str | None = None) -> dict:
    from src.core.exceptions import ErrorCode, error_envelope

    return error_envelope(
        code=ErrorCode.BFF_ORIGIN_REQUIRED,
        message="Access only allowed via Django BFF",
        request_id=request_id,
    )
