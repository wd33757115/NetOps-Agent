# SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
# SPDX-License-Identifier: Apache-2.0

"""Shared path traversal validation for BFF proxy views and proxy_client."""

from __future__ import annotations

from urllib.parse import unquote

_FORBIDDEN_CHARS = ("\\", "?", "#", "%", "\x00")


def _decode_nested(path: str, rounds: int = 4) -> str:
    for _ in range(rounds):
        decoded = unquote(path)
        if decoded == path:
            break
        path = decoded
    return path


def valid_relative_path(path: str) -> bool:
    """Validate a relative sub-path captured by a BFF route (rejects traversal and nested encoding)."""
    if not isinstance(path, str):
        return False
    decoded = _decode_nested(path)
    return (
        not any(part in (".", "..") for part in decoded.split("/"))
        and not any(ch in decoded for ch in _FORBIDDEN_CHARS)
        and not decoded.startswith("/")
    )


def valid_upstream_path(fastapi_path: str) -> bool:
    """Validate an upstream FastAPI path (query string stripped before path segment checks)."""
    if not isinstance(fastapi_path, str):
        return False
    raw_path = fastapi_path.split("?", 1)[0]
    if not raw_path.startswith("/"):
        return False
    decoded = _decode_nested(raw_path)
    if not decoded.startswith("/") or decoded.startswith("//"):
        return False
    return (
        not any(part in (".", "..") for part in decoded.split("/"))
        and not any(ch in decoded for ch in _FORBIDDEN_CHARS)
    )
