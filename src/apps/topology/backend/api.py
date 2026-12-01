from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.exc import IntegrityError

from src.auth.models import CurrentUser
from src.platform.authorization.client import require_app
from src.platform.device_access.contracts import DeviceAccessError

from . import logins, service
from .schemas import (
    BatchResolve,
    Credentials,
    Discovery,
    Import,
    ManualNodeCreate,
    ManualNodeUpdate,
    Resolve,
)

router = APIRouter(tags=["Topology"])
actor = require_app("topology")


def mutation(user):
    if not user.can_execute_skills():
        raise HTTPException(403, "当前账号不能执行设备操作")


def call(fn, *args):
    try:
        return fn(*args)
    except DeviceAccessError as exc:
        raise HTTPException(422, {"code": exc.failure_code, "message": str(exc)}) from None
    except IntegrityError:
        raise HTTPException(409, "任务或节点状态已变化，请刷新后重试") from None


@router.get("/default-login")
def read_default(user: CurrentUser = Depends(actor)):
    return logins.read_default(user.user_id)


@router.put("/default-login")
def save_default(body: Credentials, user: CurrentUser = Depends(actor)):
    mutation(user)
    return call(logins.save_default, user.user_id, body)


@router.get("/networks")
def networks(user: CurrentUser = Depends(actor)):
    return service.networks(user.user_id)


@router.post("/networks/{network_id}/activate")
def activate(network_id: str, user: CurrentUser = Depends(actor)):
    return service.activate(user.user_id, network_id)


@router.get("/networks/{network_id}/runs")
def runs(network_id: str, user: CurrentUser = Depends(actor)):
    return service.runs(user.user_id, network_id)


@router.get("/networks/{network_id}/manual-nodes")
def list_manual_nodes(network_id: str, user: CurrentUser = Depends(actor)):
    return service.list_manual_nodes(user.user_id, network_id)


@router.post("/networks/{network_id}/manual-nodes", status_code=201)
def create_manual_node(
    network_id: str, body: ManualNodeCreate, user: CurrentUser = Depends(actor)
):
    return service.create_manual_node(user.user_id, network_id, body)


@router.put("/networks/{network_id}/manual-nodes/{manual_id}")
def update_manual_node(
    network_id: str, manual_id: str, body: ManualNodeUpdate, user: CurrentUser = Depends(actor)
):
    return service.update_manual_node(user.user_id, network_id, manual_id, body)


@router.delete("/networks/{network_id}/manual-nodes/{manual_id}")
def delete_manual_node(network_id: str, manual_id: str, user: CurrentUser = Depends(actor)):
    return service.delete_manual_node(user.user_id, network_id, manual_id)


@router.post("/runs", status_code=202)
def submit(body: Discovery, user: CurrentUser = Depends(actor)):
    mutation(user)
    return call(service.submit, user.user_id, body)


@router.post("/imports", status_code=201)
def import_data(body: Import, user: CurrentUser = Depends(actor)):
    mutation(user)
    return call(service.import_captures, user.user_id, body)


@router.get("/runs/{run_id}")
def read(
    run_id: str,
    view: str = Query(default="full", pattern="^(full|canvas)$"),
    user: CurrentUser = Depends(actor),
):
    return service.read(user.user_id, run_id, view=view)


@router.get("/runs/{run_id}/targets")
def run_targets(
    run_id: str,
    status: str | None = Query(default=None, max_length=32),
    q: str | None = Query(default=None, max_length=128),
    depth: int | None = Query(default=None, ge=0, le=32),
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=50, ge=1, le=200),
    user: CurrentUser = Depends(actor),
):
    return service.run_targets(
        user.user_id, run_id, status=status, q=q, depth=depth, offset=offset, limit=limit
    )


@router.post("/runs/{run_id}/targets/batch-resolve")
def batch_resolve(run_id: str, body: BatchResolve, user: CurrentUser = Depends(actor)):
    mutation(user)
    return call(service.batch_resolve, user.user_id, run_id, body)


@router.post("/runs/{run_id}/cancel")
def cancel(run_id: str, user: CurrentUser = Depends(actor)):
    mutation(user)
    return service.cancel(user.user_id, run_id)


@router.post("/runs/{run_id}/targets/{target_id}/resolve")
def resolve(run_id: str, target_id: str, body: Resolve, user: CurrentUser = Depends(actor)):
    mutation(user)
    return call(service.resolve, user.user_id, run_id, target_id, body)


@router.get("/snapshots/{snapshot_id}")
def snapshot(
    snapshot_id: str,
    view: str = Query(default="full", pattern="^(full|canvas)$"),
    user: CurrentUser = Depends(actor),
):
    return service.snapshot(user.user_id, snapshot_id, view=view)


@router.get("/snapshots/{snapshot_id}/locate")
def locate(
    snapshot_id: str,
    q: str = Query(min_length=1, max_length=64),
    user: CurrentUser = Depends(actor),
):
    return service.locate(user.user_id, snapshot_id, q)


@router.get("/snapshots/{snapshot_id}/state")
def snapshot_state(snapshot_id: str, user: CurrentUser = Depends(actor)):
    return service.snapshot_state(user.user_id, snapshot_id)


@router.get("/snapshots/{snapshot_id}/devices/{address}")
def device_model(snapshot_id: str, address: str, user: CurrentUser = Depends(actor)):
    return service.device_model(user.user_id, snapshot_id, address)


@router.get("/snapshots/{snapshot_id}/devices/{address}/tables")
def device_tables(
    snapshot_id: str,
    address: str,
    table: str = Query(default="summary", min_length=1, max_length=32),
    q: str | None = Query(default=None, max_length=128),
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=100, ge=1, le=500),
    user: CurrentUser = Depends(actor),
):
    return service.device_tables(
        user.user_id, snapshot_id, address, table=table, q=q, offset=offset, limit=limit
    )


@router.get("/snapshots/{snapshot_id}/devices/{address}/collection-trace")
def device_collection_trace(
    snapshot_id: str,
    address: str,
    table: str | None = Query(default=None, max_length=64),
    user: CurrentUser = Depends(actor),
):
    return service.device_collection_trace(user.user_id, snapshot_id, address, table=table)


@router.get("/snapshots/{snapshot_id}/path")
def trace(
    snapshot_id: str,
    src: str = Query(min_length=1, max_length=64),
    dst: str = Query(min_length=1, max_length=64),
    src_vrf: str | None = Query(default=None, min_length=1, max_length=64),
    dst_vrf: str | None = Query(default=None, min_length=1, max_length=64),
    protocol: str | None = Query(default=None, min_length=1, max_length=8),
    src_port: int | None = Query(default=None, ge=1, le=65535),
    dst_port: int | None = Query(default=None, ge=1, le=65535),
    user: CurrentUser = Depends(actor),
):
    return service.trace(
        user.user_id,
        snapshot_id,
        src,
        dst,
        src_vrf,
        dst_vrf,
        flow={"protocol": protocol, "src_port": src_port, "dst_port": dst_port},
    )


@router.get("/snapshots/{snapshot_id}/services")
def services(snapshot_id: str, user: CurrentUser = Depends(actor)):
    return service.services(user.user_id, snapshot_id)


@router.get("/snapshots/{snapshot_id}/rfc8345")
def export(snapshot_id: str, user: CurrentUser = Depends(actor)):
    return service.export(user.user_id, snapshot_id)


@router.get("/snapshots/{snapshot_id}/diff/{before_id}")
def compare(snapshot_id: str, before_id: str, user: CurrentUser = Depends(actor)):
    return service.compare(user.user_id, before_id, snapshot_id)


@router.get("/issues")
def collection_issues(
    network_id: str | None = None,
    include_cleared: bool = False,
    user: CurrentUser = Depends(actor),
):
    return service.collection_issues(user.user_id, network_id, include_cleared)


@router.post("/issues/reconcile")
def reconcile_issues(
    network_id: str = Query(min_length=1, max_length=64),
    user: CurrentUser = Depends(actor),
):
    mutation(user)
    return service.reconcile_issues(user.user_id, network_id)


@router.post("/issues/{issue_id}/dismiss")
def dismiss_issue(issue_id: str, user: CurrentUser = Depends(actor)):
    mutation(user)
    return service.dismiss_issue(user.user_id, issue_id)


@router.get("/evidence/{observation_id}")
def evidence(
    observation_id: str,
    section: str | None = Query(default=None, max_length=128),
    max_chars: int | None = Query(default=None, ge=100, le=200000),
    user: CurrentUser = Depends(actor),
):
    return call(service.evidence, user.user_id, observation_id, section, max_chars)
