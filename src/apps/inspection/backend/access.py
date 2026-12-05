"""One application admission; business validation remains in the services."""

import re

from fastapi import Depends, HTTPException

from src.auth.models import CurrentUser
from src.platform.authorization.client import authorize_worker, require_app

APP_ID = "inspection"
app_user = require_app(APP_ID)

_SENSITIVE_PATTERNS = (
    # Cisco / Huawei / H3C passwords, ciphers, secrets, SNMP communities, keys
    (
        re.compile(
            r"(?im)^(\s*(?:local-user\s+\S+|password|secret|key|pre-shared-key|cipher|simple|md5|sha256|"
            r"snmp-agent\s+community\s+(?:read|write)|snmp-server\s+community|"
            r"enable\s+(?:secret|password)|username\s+\S+\s+(?:secret|password))\b[^\r\n]*)$"
        ),
        lambda m: re.sub(
            r"(\b(?:password|secret|community|pre-shared-key|key|irreversible-cipher|cipher|simple|md5|sha256)\b\s+"
            r"(?:(?:read|write|irreversible-cipher|cipher|simple|md5|sha256|\d+)\s+)*)(\S+)",
            r"\1***REDACTED***",
            m.group(1),
            flags=re.I,
        ),
    ),
    (
        re.compile(
            r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
            re.M,
        ),
        lambda _m: "-----BEGIN PRIVATE KEY-----\n***REDACTED***\n-----END PRIVATE KEY-----",
    ),
)


def redact_sensitive_cli(text: str) -> str:
    """Redact credentials, SNMP communities, and private keys before returning CLI text."""
    if not text:
        return ""
    result = text
    for pattern, repl in _SENSITIVE_PATTERNS:
        result = pattern.sub(repl, result)
    return result


def require_admin_user(user: CurrentUser = Depends(app_user)) -> CurrentUser:
    if not user.is_admin():
        raise HTTPException(403, "此操作需要管理员权限")
    return user


def require_operator_user(user: CurrentUser = Depends(app_user)) -> CurrentUser:
    role = str(getattr(user, "role", "") or "").lower()
    if not user.is_admin() and role not in {"operator", "admin", "maintainer"}:
        raise HTTPException(403, "只读用户无权执行写操作")
    return user


def authorize(user_id):
    if not user_id:
        from fastapi import HTTPException

        raise HTTPException(403, "历史任务缺少执行用户，请由有应用权限的用户重新提交")
    return authorize_worker(str(user_id), APP_ID)


def require_running():
    """System maintenance may run only for the enabled deployed package."""
    import httpx
    from fastapi import HTTPException

    from src.platform.authorization.client import authority_url
    from src.platform.kernel.runtime import snapshot, token

    try:
        response = httpx.post(
            authority_url() + "/api/platform/apps/runtime/",
            json={"app_id": APP_ID, "digest": snapshot().get(APP_ID)},
            headers={"Authorization": "Bearer " + token()},
            timeout=5,
        )
        response.raise_for_status()
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(503, "巡检应用未启用或授权服务不可用") from exc


def maintenance(fn):
    from functools import wraps

    @wraps(fn)
    def run(*args, **kwargs):
        with execution_lock():
            require_running()
            return fn(*args, **kwargs)

    return run


from contextlib import contextmanager


@contextmanager
def execution_lock(*, exclusive=False):
    """Shared execution / exclusive drain session lock without idle-in-transaction."""
    from sqlalchemy import text

    from src.infrastructure.db.postgres import engine

    if engine.dialect.name != "postgresql":
        yield
        return

    lock_sql = (
        "SELECT pg_try_advisory_lock(728031925)"
        if exclusive
        else "SELECT pg_try_advisory_lock_shared(728031925)"
    )
    unlock_sql = (
        "SELECT pg_advisory_unlock(728031925)"
        if exclusive
        else "SELECT pg_advisory_unlock_shared(728031925)"
    )
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as connection:
        if not connection.scalar(text(lock_sql)):
            raise ValueError("巡检仍在执行或正在排空，请稍后重试")
        try:
            yield
        finally:
            try:
                connection.scalar(text(unlock_sql))
            except Exception:
                pass


def inspection_batch(batch_id):
    from src.infrastructure.db.models import PatrolBatchRecord
    from src.infrastructure.db.postgres import get_db_session

    with get_db_session() as db:
        batch = db.get(PatrolBatchRecord, batch_id)
        return bool(batch and not (batch.selector_json or {}).get("rollout_stage_execution_id"))


def authorize_batch(batch_id):
    from fastapi import HTTPException

    from src.infrastructure.db.models import PatrolBatchRecord
    from src.infrastructure.db.postgres import get_db_session

    with get_db_session() as db:
        batch = db.get(PatrolBatchRecord, batch_id)
        if not batch or (batch.selector_json or {}).get("rollout_stage_execution_id"):
            raise HTTPException(403, "任务不属于巡检应用")
        actor = ((batch.selector_json or {}).get("inspection") or {}).get("user_id")
    return authorize(actor)


def authorize_authority_request(request_id):
    from src.infrastructure.db.models import PatrolCurrentAuthorityRequestRecord
    from src.infrastructure.db.postgres import get_db_session

    with get_db_session() as db:
        row = db.get(PatrolCurrentAuthorityRequestRecord, request_id)
        actor = row.requested_by_principal_id if row else None
    return authorize(actor)


@contextmanager
def diagnostic_admission(plan_id):
    from fastapi import HTTPException

    from src.infrastructure.db.models import CollectionExecutionPlanRecord
    from src.infrastructure.db.postgres import get_db_session

    with execution_lock():
        with get_db_session() as db:
            plan = db.get(CollectionExecutionPlanRecord, plan_id) if plan_id else None
            if plan is None or plan.mode == "production":
                raise HTTPException(403, "正式巡检必须使用已冻结的固定执行任务")
            batch_id = plan.patrol_batch_id
        yield authorize_batch(batch_id)
