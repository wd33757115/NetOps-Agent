"""BFF proxy for system maintenance APIs."""

from __future__ import annotations

from django.http import HttpRequest, JsonResponse
from django.views.decorators.csrf import csrf_exempt

from ..decorators import require_jwt, require_role
from ..path_validation import valid_relative_path
from ..proxy_client import proxy_to_fastapi
from ..response import bff_error
from ..sync_async import sync_bff_view
from ._helpers import forward_client_headers, parse_json_body


@csrf_exempt
@require_jwt
@require_role("admin")
@sync_bff_view
async def proxy_maintenance_path(request: HttpRequest, path: str) -> JsonResponse:
    if not valid_relative_path(path):
        return bff_error("无效路径", 400)
    clean_path = path.strip("/")
    query = request.META.get("QUERY_STRING", "")
    fastapi_path = f"/api/v1/maintenance/{clean_path}" if clean_path else "/api/v1/maintenance"
    if query:
        fastapi_path += f"?{query}"
    return await proxy_to_fastapi(
        method=request.method,
        fastapi_path=fastapi_path,
        request_id=request.bff_request_id,
        data=parse_json_body(request) if request.method in {"POST", "PUT", "PATCH"} else None,
        extra_headers=forward_client_headers(request),
    )
