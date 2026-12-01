from contextlib import contextmanager

from fastapi import HTTPException
from sqlalchemy import func, select
from sqlalchemy.orm import Session, aliased

from .models import Run, Task, now


@contextmanager
def sessions():
    from src.platform.kernel.migrations import business_engine

    with Session(business_engine()) as session, session.begin():
        yield session


def owned_task(session: Session, task_id: str, owner_id: str, *, admin: bool = False) -> Task:
    """属主任务；admin=True 时放行平台管理员代操作（审计仍记操作者本人）。"""
    row = session.get(Task, task_id)
    if not row or row.deleted_at is not None or (not admin and row.owner_id != str(owner_id)):
        raise HTTPException(404, "定时任务不存在")
    return row


def active_tasks(session: Session):
    return session.scalars(
        select(Task).where(Task.deleted_at.is_(None)).order_by(Task.created_at.desc())
    ).all()


def task_runs(session: Session, task_id: str, limit: int = 20):
    return list(
        session.scalars(
            select(Run)
            .where(Run.task_id == task_id)
            .order_by(Run.planned_at.desc())
            .limit(limit)
        ).all()
    )


def latest_run(session: Session, task_id: str) -> Run | None:
    return session.scalars(
        select(Run).where(Run.task_id == task_id).order_by(Run.planned_at.desc()).limit(1)
    ).first()


def latest_runs(session: Session, task_ids: list[str]) -> dict[str, Run]:
    """Latest run per task in one query; keyed by task_id. Ties break on id."""
    if not task_ids:
        return {}
    ranked = (
        select(
            Run,
            func.row_number()
            .over(partition_by=Run.task_id, order_by=(Run.planned_at.desc(), Run.id.desc()))
            .label("rn"),
        )
        .where(Run.task_id.in_(task_ids))
        .subquery()
    )
    run_alias = aliased(Run, ranked)
    rows = session.scalars(select(run_alias).where(ranked.c.rn == 1)).all()
    return {run.task_id: run for run in rows}
