# SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
# SPDX-License-Identifier: Apache-2.0

import logging

from django.http import HttpRequest
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_http_methods

from ..proxy_client import proxy_stream_binary_to_fastapi
from ..sync_async import release_proxy_connections

logger = logging.getLogger("bff.views.artifacts")


@csrf_exempt
@require_http_methods(["GET"])
def proxy_artifact_download(request: HttpRequest):
    """Skill/Workflow 产物下载（HMAC 签名，流式代理，无需 JWT）。"""
    release_proxy_connections()
    qs = request.META.get("QUERY_STRING", "")
    path = "/api/v1/artifacts/download"
    if qs:
        path = f"{path}?{qs}"
    return proxy_stream_binary_to_fastapi(
        method="GET",
        fastapi_path=path,
        request_id=getattr(request, "bff_request_id", "artifact-download"),
        timeout=300,
    )
