from contextlib import contextmanager

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from .models import Run, Task, now


@contextmanager
def sessions():
    from src.platform.kernel.migrations import business_engine

    with Session(business_engine()) as session, session.begin():
        yield session


def owned_task(session: Session, task_id: str, owner_id: str) -> Task:
    row = session.get(Task, task_id)
    if not row or row.owner_id != str(owner_id) or row.deleted_at is not None:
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
