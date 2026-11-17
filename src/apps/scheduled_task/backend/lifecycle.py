"""应用停用排空：把仍在等待批次终态的执行投影落「已停止」终态。

drain/pending 运行在「代码新、库 schema 旧」的部署窗口，因此只用
显式列查询（不展开模型全列），跨 schema 版本稳定。
"""

from sqlalchemy import func, select, update

from .models import Run, now
from .repository import sessions


def pending() -> int:
    with sessions() as session:
        return int(
            session.scalar(
                select(func.count())
                .select_from(Run)
                .where(Run.status == "dispatched")
            )
        )


def drain() -> int:
    rows = 0
    with sessions() as session:
        ids = session.scalars(
            select(Run.id).where(Run.status == "dispatched")
        ).all()
        if ids:
            result = session.execute(
                update(Run)
                .where(Run.id.in_(ids))
                .values(
                    status="stopped",
                    error="平台停用定时任务应用，执行投影按停止结算；巡检批次以巡检应用自身的排空为准",
                    finished_at=now(),
                    updated_at=now(),
                )
            )
            rows = result.rowcount
    return rows
