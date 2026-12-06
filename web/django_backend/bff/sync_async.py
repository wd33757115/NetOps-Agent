# SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
# SPDX-License-Identifier: Apache-2.0

"""将 async BFF 视图暴露为 Django 同步视图（Daphne 兼容）。"""

from __future__ import annotations

import asyncio
from asgiref.sync import SyncToAsync, async_to_sync
from functools import wraps
from typing import Callable, TypeVar
from django.db import connections

F = TypeVar("F", bound=Callable)


def release_proxy_connections():
    """Do not hold authentication DB connections while awaiting the Gateway.

    Its authorization callback needs another connection. Preserve explicit
    transactions (including TestCase); close only on the owning sync thread.
    """
    for connection in connections.all(initialized_only=True):
        if not connection.in_atomic_block:
            connection.close()


def sync_bff_view(async_view: F) -> F:
    @wraps(async_view)
    def wrapper(*args, **kwargs):
        release_proxy_connections()
        parent_loop = getattr(SyncToAsync.threadlocal, "main_event_loop", None)

        async def _run_and_cleanup():
            try:
                return await async_view(*args, **kwargs)
            finally:
                # 仅在 async_to_sync 创建临时事件循环（WSGI / 同步单测）时回收客户端；
                # ASGI（Daphne）下会调度到全局共享主事件循环，关闭客户端会直接中断并发中的其他代理请求。
                if asyncio.get_running_loop() is not parent_loop:
                    from .proxy_client import close_loop_client

                    await close_loop_client()

        return async_to_sync(_run_and_cleanup)()

    return wrapper  # type: ignore[return-value]
