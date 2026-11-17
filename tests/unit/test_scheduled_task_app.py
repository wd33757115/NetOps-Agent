"""定时任务应用：cron 语义、包迁移、注册表驱动的任务 CRUD 与派发/结算。"""

import os
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

import pytest
from alembic import command
from pydantic import BaseModel
from sqlalchemy import create_engine, inspect, text

from src.platform.kernel.migrations import configuration
from src.platform.kernel.registry import discover


# ---------- cron 语义（celery crontab_parser 支撑） ----------


def test_build_cron_presets():
    from src.apps.scheduled_task.backend.cronutil import build_cron, describe

    assert build_cron("daily", time_of_day="02:00") == "0 2 * * *"
    # 平台内部 0=周一 → cron 1=周一
    assert build_cron("weekly", time_of_day="09:00", weekday=0) == "0 9 * * 1"
    assert build_cron("weekly", time_of_day="09:00", weekday=6) == "0 9 * * 0"
    assert build_cron("monthly", time_of_day="03:30", month_day=1) == "30 3 1 * *"
    assert describe("weekly", time_of_day="09:00", weekday=0) == "每周一 09:00"


def test_next_after_dow_uses_cron_convention():
    from src.apps.scheduled_task.backend.cronutil import next_after

    # 2026-11-17 是周二：周一(1)任务 → 11-23；周日(0)任务 → 11-22
    assert next_after("0 9 * * 1", datetime(2026, 11, 17, 10, 0)) == datetime(2026, 11, 23, 9, 0)
    assert next_after("0 9 * * 0", datetime(2026, 11, 17, 10, 0)) == datetime(2026, 11, 22, 9, 0)
    # dom 与 dow 同时受限时按并集匹配（标准 cron）
    assert next_after("0 2 13 * 1", datetime(2026, 11, 17, 3, 0)) == datetime(2026, 11, 23, 2, 0)
    # 31 号跳过 2 月
    assert next_after("0 3 31 * *", datetime(2026, 1, 31, 4, 0)) == datetime(2026, 3, 31, 3, 0)


def test_next_after_accepts_aware_and_naive():
    from src.apps.scheduled_task.backend.cronutil import next_after

    aware = datetime(2026, 11, 16, 18, 10, tzinfo=timezone.utc)  # 北京 11-17 02:10
    assert next_after("0 2 * * *", aware) == datetime(2026, 11, 18, 2, 0)
    naive = datetime(2026, 11, 17, 2, 10)  # 视为北京墙上时间
    assert next_after("0 2 * * *", naive) == datetime(2026, 11, 18, 2, 0)


def test_parse_normalizes_single_value_steps_and_dow7():
    """celery crontab_parser 只认 */step 与 range/step；单值步长与 dow 7 需规范化。"""
    from src.apps.scheduled_task.backend.cronutil import parse

    assert sorted(parse("5/15 * * * *")["minute"]) == [5, 20, 35, 50]
    assert sorted(parse("*/15 * * * *")["minute"]) == [0, 15, 30, 45]
    assert sorted(parse("* * * * 7")["dow"]) == [0]  # 7 视作周日
    assert sorted(parse("* * * * 1-5")["dow"]) == [1, 2, 3, 4, 5]


def test_occurrences_between_steps_minutes():
    from src.apps.scheduled_task.backend.cronutil import occurrences_between

    result = occurrences_between(
        "0 9 * * 1-5",
        datetime(2026, 11, 20, 0, 0),
        datetime(2026, 11, 24, 0, 0),
    )
    assert result == [datetime(2026, 11, 20, 9, 0), datetime(2026, 11, 23, 9, 0)]


def test_invalid_cron_raises_user_facing_error():
    from src.apps.scheduled_task.backend.cronutil import CronError, parse

    with pytest.raises(CronError):
        parse("0 2 * *")
    with pytest.raises(CronError):
        parse("99 2 * * *")


# ---------- 包迁移 ----------
# 注意：batch_alter_table（SQLite 表重建）会自行提交事务，不能用 engine.begin() 包裹


def test_migration_creates_only_owned_tables(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'apps.db'}")
    manifest = discover()["scheduled-task"]
    with engine.connect() as connection:
        config, _ = configuration(manifest)
        config.attributes.update(
            connection=connection,
            version_table="alembic_app_scheduled_task",
        )
        command.upgrade(config, manifest.data["database"]["head"])
    # alembic 结束迁移时会关闭注入的连接，断言改用新引擎打开同一文件
    verify = create_engine(f"sqlite:///{tmp_path / 'apps.db'}")
    with verify.connect() as connection:
        inspector = inspect(connection)
        tables = set(inspector.get_table_names())
        columns = {
            column["name"] for column in inspector.get_columns("app_scheduled_task_tasks")
        }
        run_columns = {
            column["name"] for column in inspector.get_columns("app_scheduled_task_runs")
        }
    assert {"app_scheduled_task_tasks", "app_scheduled_task_runs"} <= tables
    assert "origin_ref" in run_columns and "batch_id" not in run_columns
    engine.dispose()


# ---------- 服务层（注册表驱动） ----------


@pytest.fixture()
def business_db(tmp_path, monkeypatch):
    db_path = tmp_path / "business.db"
    monkeypatch.setenv("NETOPS_PACKAGE_DATABASE_URL", f"sqlite:///{db_path}")
    engine = create_engine(f"sqlite:///{db_path}")
    manifest = discover()["scheduled-task"]
    with engine.connect() as connection:
        config, _ = configuration(manifest)
        config.attributes.update(
            connection=connection,
            version_table="alembic_app_scheduled_task",
        )
        command.upgrade(config, manifest.data["database"]["head"])
    engine.dispose()
    return f"sqlite:///{db_path}"


class FakeUser:
    def __init__(self, user_id="u-1", username="王东"):
        self.user_id = user_id
        self.username = username


class FakeActionParams(BaseModel):
    device_ids: list[str] = []
    mode: str = "production"
    save_baseline: bool = False


FAKE_ACTION = {
    "full_id": "fakeapp.do_thing",
    "app_id": "fakeapp",
    "action_id": "do_thing",
    "name": "干一件事",
    "description": "测试动作",
    "task": "fakeapp.tasks.do_thing",
    "queue": "fakeapp",
    "params_model": "tests:FakeActionParams",
    "describe": "tests:describe",
    "status_query": "tests:query",
}


@pytest.fixture()
def fake_registry(monkeypatch):
    """注册表与属主符号的桩：调度器不感知任何真实业务。"""
    from src.apps.scheduled_task.backend import service

    describe_calls: list[dict] = []
    status_results: list[dict | None] = []

    def fake_describe(params):
        describe_calls.append(params)
        return f"{len(params.get('device_ids') or [])} 台设备"

    def fake_status(params, owner_id, origin):
        if status_results:
            return status_results.pop(0)
        return None

    def fake_load_symbol(reference):
        return {
            "tests:FakeActionParams": FakeActionParams,
            "tests:describe": fake_describe,
            "tests:query": fake_status,
        }[reference]

    monkeypatch.setattr(service, "_registry", lambda: {FAKE_ACTION["full_id"]: FAKE_ACTION})
    monkeypatch.setattr(service, "load_symbol", fake_load_symbol)
    return {
        "describe_calls": describe_calls,
        "status_results": status_results,
        "action": FAKE_ACTION,
    }


def _task_data(**overrides):
    data = {
        "name": "核心交换机例行巡检",
        "schedule_kind": "daily",
        "time_of_day": "02:00",
        "action_id": FAKE_ACTION["full_id"],
        "params": {"device_ids": ["dev-1", "dev-2"]},
    }
    data.update(overrides)
    return data


def test_create_and_list_task(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service

    user = FakeUser()
    created = service.create_task(user, _task_data())
    assert created["enabled"] is True
    assert created["schedule"]["cron_effective"] == "0 2 * * *"
    assert created["action_id"] == FAKE_ACTION["full_id"]
    assert created["scope_summary"] == "2 台设备"
    assert created["params"]["device_ids"] == ["dev-1", "dev-2"]
    assert created["next_fire_at"]  # 已计算下次执行

    items = service.list_tasks(user)
    assert [task["id"] for task in items] == [created["id"]]
    assert items[0]["params"]["device_ids"] == ["dev-1", "dev-2"]

    # 其他用户看不到
    assert service.list_tasks(FakeUser("u-2", "李静")) == []


def test_create_rejects_unknown_action(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service

    with pytest.raises(Exception, match="未知的定时动作"):
        service.create_task(FakeUser(), _task_data(action_id="nosuch.action"))


def test_create_rejects_invalid_params(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service

    with pytest.raises(Exception, match="动作参数非法"):
        service.create_task(FakeUser(), _task_data(params={"device_ids": "not-a-list"}))


def test_pause_resume_updates_next_fire(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service

    user = FakeUser()
    created = service.create_task(user, _task_data())
    paused = service.pause_task(user, created["id"])
    assert paused["enabled"] is False
    assert paused["next_fire_at"] is None
    assert paused["params"]["device_ids"] == ["dev-1", "dev-2"]

    resumed = service.resume_task(user, created["id"])
    assert resumed["enabled"] is True
    assert resumed["next_fire_at"]


def test_dispatch_due_sends_to_action_queue(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())

    with sessions() as session:
        from sqlalchemy import update

        session.execute(
            update(service.Task)
            .where(service.Task.id == created["id"])
            .values(next_fire_at=datetime.now(timezone.utc) - timedelta(minutes=1))
        )

    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        send_task.return_value.get.return_value = {
            "status": "dispatched",
            "origin_ref": "origin-ref-1",
        }
        result = service.dispatch_due()
    assert result["fired"] == 1
    send_task.assert_called_once()
    kwargs = send_task.call_args.kwargs
    assert send_task.call_args.args[0] == FAKE_ACTION["task"]
    assert kwargs["queue"] == FAKE_ACTION["queue"]
    owner_id, params, origin = kwargs["args"]
    assert owner_id == "u-1"
    assert params["device_ids"] == ["dev-1", "dev-2"]
    assert origin["scheduled_task_id"] == created["id"]
    assert origin["planned_stamp"].isdigit()

    with sessions() as session:
        run = session.query(Run).one()
        assert run.status == "dispatched"
        assert run.action_id == FAKE_ACTION["full_id"]
        assert run.origin_ref == "origin-ref-1"
        task = session.get(service.Task, created["id"])
        next_fire = task.next_fire_at
        if next_fire.tzinfo is None:  # SQLite 不保留时区；生产 Postgres 为 timestamptz
            next_fire = next_fire.replace(tzinfo=timezone.utc)
        assert next_fire > datetime.now(timezone.utc) - timedelta(seconds=5)
        assert task.last_fired_at is not None

    # 重复派发不会再次触发（next_fire_at 已前进）
    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        assert service.dispatch_due()["fired"] == 0
        send_task.assert_not_called()


def test_dispatch_records_sync_rejection_as_failed(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    with sessions() as session:
        from sqlalchemy import update

        session.execute(
            update(service.Task)
            .where(service.Task.id == created["id"])
            .values(next_fire_at=datetime.now(timezone.utc) - timedelta(minutes=1))
        )

    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        send_task.return_value.get.return_value = {
            "status": "failed",
            "error": "巡检平台未就绪",
        }
        service.dispatch_due()

    with sessions() as session:
        run = session.query(Run).one()
        assert run.status == "failed"
        assert "未就绪" in (run.error or "")


def test_dispatch_skips_slots_overdue_beyond_grace(business_db, fake_registry):
    """长期停用后的补发风暴防护：过期超过宽限期的槽位只推进不执行。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    with sessions() as session:
        from sqlalchemy import update

        session.execute(
            update(service.Task)
            .where(service.Task.id == created["id"])
            .values(next_fire_at=datetime.now(timezone.utc) - timedelta(hours=6))
        )

    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        assert service.dispatch_due()["fired"] == 0
        send_task.assert_not_called()

    # 槽位已推进到未来，且没有产生执行投影
    with sessions() as session:
        task = session.get(service.Task, created["id"])
        next_fire = task.next_fire_at
        if next_fire.tzinfo is None:
            next_fire = next_fire.replace(tzinfo=timezone.utc)
        assert next_fire > datetime.now(timezone.utc)
        assert session.query(Run).count() == 0


def test_sync_settles_via_status_query(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    planned = datetime.now(timezone.utc)
    with sessions() as session:
        session.add(
            Run(
                id="run-1",
                task_id=created["id"],
                owner_id="u-1",
                owner_name="王东",
                task_name=created["name"],
                action_id=FAKE_ACTION["full_id"],
                planned_at=planned,
                status="dispatched",
                created_at=planned,
                updated_at=planned,
            )
        )
    fake_registry["status_results"].append(
        {
            "status": "success",
            "origin_ref": "origin-ref-9",
            "summary": {"target_count": 2},
            "started_at": planned - timedelta(minutes=13),
            "finished_at": planned,
        }
    )
    assert service.sync_runs()["updated"] == 1

    with sessions() as session:
        run = session.get(Run, "run-1")
        assert run.status == "success"
        assert run.duration_ms == 13 * 60 * 1000
        assert run.origin_ref == "origin-ref-9"
        assert run.summary == {"target_count": 2}


def test_sync_keeps_dispatched_when_owner_still_running(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    planned = datetime.now(timezone.utc)
    with sessions() as session:
        session.add(
            Run(
                id="run-2",
                task_id=created["id"],
                owner_id="u-1",
                owner_name="王东",
                task_name=created["name"],
                action_id=FAKE_ACTION["full_id"],
                planned_at=planned,
                status="dispatched",
                created_at=planned,
                updated_at=planned,
            )
        )
    # status_query 返回 None（仍在运行）
    assert service.sync_runs()["updated"] == 0
    with sessions() as session:
        run = session.get(Run, "run-2")
        assert run.status == "dispatched"


def test_calendar_events_mixes_planned_and_history(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    planned = datetime.now(timezone.utc) - timedelta(days=1)
    with sessions() as session:
        session.add(
            Run(
                id="run-3",
                task_id=created["id"],
                owner_id="u-1",
                owner_name="王东",
                task_name=created["name"],
                action_id=FAKE_ACTION["full_id"],
                planned_at=planned,
                status="success",
                created_at=planned,
                updated_at=planned,
            )
        )

    window_start = datetime.now(timezone.utc) - timedelta(days=3)
    window_end = datetime.now(timezone.utc) + timedelta(days=3)
    events = service.calendar_events(window_start, window_end)["events"]

    history = [e for e in events if e["type"] == "run"]
    planned_events = [e for e in events if e["type"] == "planned"]
    assert len(history) == 1
    assert history[0]["owner_name"] == "王东"
    assert planned_events, "三天窗口内至少应有明天的计划执行"
    assert all(e["task_id"] == created["id"] for e in events)


def test_soft_deleted_tasks_hidden_everywhere(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    service.delete_task(user, created["id"])
    assert service.list_tasks(user) == []
    with pytest.raises(Exception):
        service.get_task(user, created["id"])
    with sessions() as session:
        task = session.get(service.Task, created["id"])
        assert task.deleted_at is not None
        assert task.enabled is False


def test_lifecycle_drain_settles_dispatched_runs(business_db, fake_registry):
    from src.apps.scheduled_task.backend import lifecycle, service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    planned = datetime.now(timezone.utc)
    with sessions() as session:
        session.add(
            Run(
                id="run-4",
                task_id=created["id"],
                owner_id="u-1",
                owner_name="王东",
                task_name=created["name"],
                action_id=FAKE_ACTION["full_id"],
                planned_at=planned,
                status="dispatched",
                created_at=planned,
                updated_at=planned,
            )
        )
    assert lifecycle.pending() == 1
    assert lifecycle.drain() == 1
    with sessions() as session:
        run = session.get(Run, "run-4")
        assert run.status == "stopped"


def test_tables_exist_in_business_db(business_db):
    engine = create_engine(business_db)
    with engine.connect() as connection:
        tables = {
            row[0]
            for row in connection.execute(text("SELECT name FROM sqlite_master WHERE type='table'"))
        }
    assert {"app_scheduled_task_tasks", "app_scheduled_task_runs"} <= tables
    engine.dispose()


def test_kernel_registry_exposes_scheduled_actions():
    """巡检动作已按新契约进入平台注册表（真实 manifest）。"""
    from src.platform.kernel.registry import scheduled_actions

    actions = {action["full_id"]: action for action in scheduled_actions()}
    action = actions["inspection.launch_production"]
    assert action["name"] == "发起在线巡检"
    assert action["queue"] == "netops.patrol"
    assert action["task"] == "netops.scheduled.patrol_launch"
    assert action["params_model"].endswith(":PatrolLaunchParams")
    assert action["describe"].endswith(":describe_params")
    assert action["status_query"].endswith(":query_status")


def test_patrol_action_roundtrip():
    """巡检动作：确定性 request_id / batch_id 与状态映射。"""
    from src.apps.inspection.backend.scheduled_actions import (
        batch_id_for,
        batch_status_projection,
        planned_request_id,
    )

    assert planned_request_id("t1", "202611180200") == "schd-t1-202611180200"
    assert batch_id_for("u-1", "schd-t1-202611180200").startswith("patrol-batch-")
    # 状态映射：巡检语义归巡检
    assert batch_status_projection("completed", {"dispatched": 2}, "completed") == "success"
    assert batch_status_projection("completed", {"cancelled": 1, "completed": 1}, "completed") == "stopped"
    assert batch_status_projection("completed", {"failed": 1, "completed": 1}, "completed") == "failed"
    assert batch_status_projection("cancelled", {}, None) == "stopped"
    assert batch_status_projection("dispatching", {"dispatching": 2}, None) is None
