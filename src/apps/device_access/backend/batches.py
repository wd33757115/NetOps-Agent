"""Bounded human batches. Durable progress, no automatic replay after interruption."""

import copy
import hashlib
import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from src.platform.authorization.client import sync_authority_session
from src.platform.device_access import AccessContext, AccessGrant
from src.platform.device_access.contracts import DeviceAccessError
from src.platform.device_access.governance import SSHOperation, write_event
from src.platform.device_access.human_cli import HumanCLI
from src.platform.kernel.runtime import invocation

from . import saved, service
from .models import Operation, now

PROFILE = "human-batch"
DEFAULT_MAX_WORKERS = 5
_AUTH_CHECK_INTERVAL = 3.0
_CANCEL_CHECK_INTERVAL = 0.5
_LEASE_CHECK_INTERVAL = 2.0


def _owned(session, owner, batch_id, *, lock=False):
    row = session.get(Operation, batch_id, with_for_update=lock)
    if row is None or row.owner_id != str(owner) or row.profile_id != PROFILE:
        raise HTTPException(404, "批量执行记录不存在")
    return row


def _view(row):
    return {
        "id": row.id,
        "status": row.status,
        "results": row.result.get("results", []),
        "cancel_requested": row.result.get("cancel_requested", False),
        "notice": row.result.get("notice"),
    }


def create(owner, body):
    ids = list(dict.fromkeys(body.session_ids))
    targets = [(sid, *saved.target(owner, sid)) for sid in ids]
    fingerprint = hashlib.sha256(
        json.dumps([targets, body.commands], ensure_ascii=False, separators=(",", ":")).encode()
    ).hexdigest()
    secrets = []
    for sid in ids:
        try:
            secrets.append(saved.login(owner, sid)[1])
        except DeviceAccessError as exc:
            if exc.failure_code != "credentials_required":
                raise
    redactor = SSHOperation(owner, service.APP_ID, "batch", "batch", secrets=secrets)
    safe_commands = [redactor.redact(command) for command in body.commands]
    # Raw commands live only in the current worker. All stored command text is
    # redacted against the selected sessions' credentials before insertion.
    results = [
        {
            "session_id": sid,
            "connection_session_id": None,
            "name": name,
            "host": host,
            "port": port,
            "status": "queued",
            "commands": [
                {"command": command, "status": "queued", "output": ""} for command in safe_commands
            ],
        }
        for sid, name, host, port in targets
    ]

    def insert():
        with service.sessions() as session:
            existing = session.scalar(
                select(Operation).where(
                    Operation.owner_id == str(owner), Operation.request_id == body.request_id
                )
            )
            if existing:
                if (
                    existing.profile_id != PROFILE
                    or existing.result.get("fingerprint") != fingerprint
                ):
                    raise HTTPException(409, "请求编号已用于不同目标或命令")
                return _view(existing), False
            row = Operation(
                id=uuid4().hex,
                owner_id=str(owner),
                host="batch",
                request_id=body.request_id,
                profile_id=PROFILE,
                status="running",
                created_at=now(),
                result={"fingerprint": fingerprint, "results": results, "cancel_requested": False},
            )
            session.add(row)
            write_event(
                actor_id=owner,
                source_app=service.APP_ID,
                kind="batch_requested",
                detail={"task_id": row.id, "session_ids": ids, "commands": safe_commands},
                session=session,
            )
            return _view(row), True

    try:
        view, created = insert()
    except IntegrityError:
        view, created = insert()  # Competing identical request returns the same operation.
    return view, created, targets


def read(owner, batch_id):
    service.read(owner, batch_id)  # Marks interrupted workers without replaying them.
    with service.sessions() as session:
        return _view(_owned(session, owner, batch_id))


def cancel(owner, batch_id):
    with service.sessions() as session:
        row = _owned(session, owner, batch_id, lock=True)
        if row.status == "running":
            row.result = {**row.result, "cancel_requested": True}
            write_event(
                actor_id=owner,
                source_app=service.APP_ID,
                kind="batch_cancel_requested",
                detail={"task_id": batch_id},
                session=session,
            )
        return _view(row)


def _publish(owner, batch_id, results, status=None):
    with service.sessions() as session:
        row = _owned(session, owner, batch_id, lock=True)
        if row.status != "running":
            raise DeviceAccessError("cancelled", "批量执行已结束")
        row.result = {**row.result, "results": copy.deepcopy(results)}
        if status:
            row.status, row.finished_at = status, now()


def run(owner, batch_id, targets, commands, *, max_workers=None):
    results = read(owner, batch_id)["results"]
    deadline = time.monotonic() + 900
    guard_access = service._guard(owner, "账号不能执行 SSH 命令")
    state_lock = threading.Lock()
    publish_lock = threading.Lock()
    stop_event = threading.Event()
    state = {"cancelled": False, "total_bytes": 0}

    def publish(status=None):
        with publish_lock:
            with state_lock:
                snapshot = copy.deepcopy(results)
            _publish(owner, batch_id, snapshot, status)

    def run_device(index, sid, _name, host, port):
        if stop_event.is_set():
            return
        last_cancel_check = 0.0
        last_auth_check = 0.0

        def guard(*, force_cancel=False, force_auth=False):
            nonlocal last_cancel_check, last_auth_check
            if stop_event.is_set():
                raise DeviceAccessError("cancelled", "批量执行已停止")
            now_ts = time.monotonic()
            if now_ts >= deadline:
                raise DeviceAccessError("budget_exceeded", "批量执行超过 15 分钟时限")
            if force_auth or (now_ts - last_auth_check >= _AUTH_CHECK_INTERVAL):
                guard_access()
                last_auth_check = time.monotonic()
            if force_cancel or (now_ts - last_cancel_check >= _CANCEL_CHECK_INTERVAL):
                with service.sessions() as session:
                    row = _owned(session, owner, batch_id)
                    if row.status != "running" or row.result.get("cancel_requested"):
                        raise DeviceAccessError("cancelled", "批量执行已停止")
                last_cancel_check = time.monotonic()

        device = results[index]
        op = None
        with invocation(service.APP_ID), sync_authority_session():
            try:
                guard(force_cancel=True, force_auth=True)
                username, password = saved.login(owner, sid)
                op = SSHOperation(
                    owner,
                    service.APP_ID,
                    sid,
                    host,
                    port,
                    task_id=batch_id,
                    secrets=(password,),
                    device_name=_name,
                )
                with state_lock:
                    for item in device["commands"]:
                        item["command"] = op.redact(item["command"])
                    device["status"] = "running"
                publish()
                access = service.access(
                    sid,
                    host,
                    port,
                    username,
                    password,
                    auto_trust=True,
                    accept_changed=True,
                    device_name=_name,
                )
                context = AccessContext(
                    owner,
                    service.APP_ID,
                    (AccessGrant(sid, sid, action="device.terminal"),),
                    batch_id,
                )
                with (
                    op.activate(),
                    access.terminal(context, sid, sid, should_continue=guard) as (
                        channel,
                        lease,
                    ),
                ):
                    if op.connection_started:
                        with state_lock:
                            device["connection_session_id"] = op.session_id
                    last_lease = time.monotonic()

                    def checkpoint():
                        nonlocal last_lease
                        now_ts = time.monotonic()
                        if now_ts - last_lease >= _LEASE_CHECK_INTERVAL:
                            lease()
                            last_lease = time.monotonic()
                        guard()

                    def before_send():
                        nonlocal last_lease
                        now_ts = time.monotonic()
                        if now_ts - last_lease >= _LEASE_CHECK_INTERVAL:
                            lease()
                            last_lease = time.monotonic()
                        guard(force_cancel=True)

                    cli = HumanCLI(channel, op, checkpoint, before_send=before_send)
                    cli.initialize()
                    for number, command in enumerate(commands):
                        guard(force_cancel=True)
                        with state_lock:
                            item = device["commands"][number]
                            item["status"] = "running"
                        publish()
                        try:
                            result = cli.execute(
                                command, command_id=f"{batch_id}:{index}:{number}"
                            )
                        except Exception as exc:
                            with state_lock:
                                item.update(
                                    status="failed"
                                    if getattr(exc, "sent", False)
                                    else "not_executed",
                                    output=op.redact(getattr(exc, "output", ""))[:32768],
                                    error=op.redact(str(exc)),
                                    failure_code=getattr(exc, "failure_code", "connection_failed"),
                                    output_complete=False,
                                )
                            raise
                        out_len = len(result["output"].encode())
                        with state_lock:
                            state["total_bytes"] += out_len
                            over_limit = state["total_bytes"] > 4 * 1024 * 1024
                            item.update(result)
                            item["truncated"] = len(item["output"]) > 32768
                            item["output"] = item["output"][:32768]
                            cmd_status = item["status"]
                        publish()
                        if cmd_status != "succeeded":
                            raise DeviceAccessError("command_failed", "设备返回命令错误")
                        if over_limit:
                            raise DeviceAccessError("output_limit", "批量执行输出超过总上限")
                with state_lock:
                    device["status"] = "succeeded"
            except Exception as exc:
                code = getattr(exc, "failure_code", "connection_failed")
                is_cancelled = code in {
                    "cancelled",
                    "not_authorized",
                    "budget_exceeded",
                    "output_limit",
                }
                with state_lock:
                    if op is not None and op.connection_started:
                        device["connection_session_id"] = op.session_id
                    if is_cancelled:
                        state["cancelled"] = True
                    device["status"] = "cancelled" if is_cancelled else "failed"
                    device["error"] = (
                        code  # Never persist driver exceptions containing credentials.
                    )
                    for item in device["commands"]:
                        if item["status"] in {"queued", "running"}:
                            item.update(status="not_executed", error=code)
                    audit_commands = copy.deepcopy(device["commands"])
                    conn_sid = device.get("connection_session_id")
                if is_cancelled:
                    stop_event.set()
                write_event(
                    actor_id=owner,
                    source_app=service.APP_ID,
                    kind="batch_device_finished",
                    status="failed",
                    detail={
                        "task_id": batch_id,
                        "host": host,
                        "failure_code": code,
                        "results": audit_commands,
                        **({"session_id": conn_sid} if conn_sid else {}),
                    },
                )
            publish()

    try:
        worker_count = max(
            1, min(int(max_workers or DEFAULT_MAX_WORKERS), len(targets) or 1)
        )
        if worker_count == 1:
            for index, (sid, _name, host, port) in enumerate(targets):
                run_device(index, sid, _name, host, port)
                if stop_event.is_set():
                    break
        else:
            with ThreadPoolExecutor(max_workers=worker_count) as pool:
                futures = [
                    pool.submit(run_device, index, sid, _name, host, port)
                    for index, (sid, _name, host, port) in enumerate(targets)
                ]
                for future in as_completed(futures):
                    future.result()
    finally:
        with state_lock:
            for device in results:
                if device["status"] == "queued":
                    device["status"] = "not_executed"
                    for item in device["commands"]:
                        item.update(status="not_executed", error="批量执行已停止")
            cancelled = state["cancelled"]
            status = (
                "cancelled"
                if cancelled
                else ("completed" if all(d["status"] == "succeeded" for d in results) else "failed")
            )
            summary = [{"host": d["host"], "status": d["status"]} for d in results]
        try:
            write_event(
                actor_id=owner,
                source_app=service.APP_ID,
                kind="batch_finished",
                status=status,
                detail={
                    "task_id": batch_id,
                    "devices": summary,
                },
            )
        except DeviceAccessError:
            status = "failed"
        publish(status)
