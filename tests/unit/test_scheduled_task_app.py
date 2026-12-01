"""定时任务应用：cron 语义、包迁移、注册表驱动的任务/调度计划 CRUD 与派发/结算。

阶段 1 可靠性核心：派发资格状态机（动作存在/版本匹配/owner 准入/并发
策略/misfire 策略）、结算三态契约、手动触发、审计与调度心跳。
0004 调度计划拆分：扫描扫 job_schedules，计划级启停/策略、任务定义 API
（/definitions 引用计数与版本失配）与 1:N 计划结构就绪。
"""

import hashlib
import json
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

import pytest
from alembic import command
from fastapi import HTTPException
from pydantic import BaseModel
from sqlalchemy import create_engine, inspect, select, text, update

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


def test_cron_semantics_honor_task_timezone():
    """时区参数化：同一 UTC 时刻在不同任务时区下推进到不同槽位。"""
    from zoneinfo import ZoneInfo

    from src.apps.scheduled_task.backend.cronutil import next_after, occurrences_between

    tokyo = ZoneInfo("Asia/Tokyo")
    # naive 视为该时区墙上时间：东京 11-17 02:10 之后的首个 02:00 是 11-18
    assert next_after(
        "0 2 * * *", datetime(2026, 11, 17, 2, 10), tokyo
    ) == datetime(2026, 11, 18, 2, 0)
    # aware 输入先换算到任务时区：UTC 17:10 = 东京次日 02:10
    aware = datetime(2026, 11, 16, 17, 10, tzinfo=timezone.utc)
    assert next_after("0 2 * * *", aware, tokyo) == datetime(2026, 11, 18, 2, 0)
    slots = occurrences_between(
        "0 2 * * *",
        datetime(2026, 11, 16, 0, 0),
        datetime(2026, 11, 18, 0, 0),
        tokyo,
    )
    assert slots == [datetime(2026, 11, 16, 2, 0), datetime(2026, 11, 17, 2, 0)]
    # 缺省 tz=北京：语义不变
    assert next_after("0 2 * * *", datetime(2026, 11, 17, 2, 10)) == datetime(2026, 11, 18, 2, 0)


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
        run_columns = {
            column["name"] for column in inspector.get_columns("app_scheduled_task_runs")
        }
    assert {"app_scheduled_task_tasks", "app_scheduled_task_runs"} <= tables
    assert "origin_ref" in run_columns and "batch_id" not in run_columns
    engine.dispose()


def test_migration_0003_adds_reliability_schema(tmp_path):
    """0003：策略/时区/版本/计数/暂停原因列 + 心跳与审计两张新表。"""
    db_path = tmp_path / "reliability.db"
    engine = create_engine(f"sqlite:///{db_path}")
    manifest = discover()["scheduled-task"]
    _upgrade_package(engine, manifest, "scheduled_task_0003")
    verify = create_engine(f"sqlite:///{db_path}")
    with verify.connect() as connection:
        inspector = inspect(connection)
        tables = set(inspector.get_table_names())
        task_columns = {
            column["name"] for column in inspector.get_columns("app_scheduled_task_tasks")
        }
        run_columns = {
            column["name"] for column in inspector.get_columns("app_scheduled_task_runs")
        }
        health_columns = {
            column["name"]
            for column in inspector.get_columns("app_scheduled_task_scheduler_health")
        }
        audit_columns = {
            column["name"] for column in inspector.get_columns("app_scheduled_task_job_audit_logs")
        }
        audit_indexes = {
            index["name"] for index in inspector.get_indexes("app_scheduled_task_job_audit_logs")
        }
    assert {"app_scheduled_task_scheduler_health", "app_scheduled_task_job_audit_logs"} <= tables
    assert {
        "misfire_policy",
        "concurrency_policy",
        "timezone",
        "action_version",
        "consecutive_failures",
        "paused_reason",
    } <= task_columns
    assert "trigger_type" in run_columns
    assert {
        "id",
        "instance",
        "last_dispatch_at",
        "last_sync_at",
        "dispatch_errors",
        "sync_errors",
        "updated_at",
    } <= health_columns
    assert {"id", "actor_id", "actor_name", "action", "task_id", "detail", "created_at"} <= (
        audit_columns
    )
    assert {
        "ix_app_scheduled_task_job_audit_logs_actor_id",
        "ix_app_scheduled_task_job_audit_logs_task_id",
    } <= audit_indexes
    engine.dispose()
    verify.dispose()


def _upgrade_package(engine, manifest, revision):
    with engine.connect() as connection:
        config, _ = configuration(manifest)
        config.attributes.update(
            connection=connection,
            version_table="alembic_app_scheduled_task",
        )
        command.upgrade(config, revision)


def test_migration_0004_splits_schedule_and_backfills(tmp_path):
    """0004：新表 job_schedules、tasks 调度列已删、runs 加 schedule_id、存量回填。"""
    db_path = tmp_path / "split.db"
    engine = create_engine(f"sqlite:///{db_path}")
    manifest = discover()["scheduled-task"]
    _upgrade_package(engine, manifest, "scheduled_task_0003")

    # 存量数据（0003 形状）：一个启用任务 + 一个软删除任务，各带一条历史投影
    legacy_task_columns = (
        "id, owner_id, owner_name, name, description, schedule_kind, time_of_day, weekday, "
        "month_day, cron_expr, cron_effective, frequency_label, action_id, params, "
        "scope_summary, misfire_policy, concurrency_policy, timezone, action_version, "
        "consecutive_failures, enabled, paused_at, paused_reason, last_fired_at, next_fire_at, "
        "created_at, updated_at, deleted_at"
    )
    legacy_tasks = [
        {
            "id": "job-old-1",
            "owner_id": "u-1",
            "owner_name": "王东",
            "name": "存量任务一",
            "description": None,
            "schedule_kind": "cron",
            "time_of_day": "00:00",
            "weekday": None,
            "month_day": None,
            "cron_expr": "*/15 * * * *",
            "cron_effective": "*/15 * * * *",
            "frequency_label": "自定义 */15 * * * *",
            "action_id": "inspection.launch_production",
            "params": json.dumps({"device_ids": []}),
            "scope_summary": "0 台设备",
            "misfire_policy": "catch_up",
            "concurrency_policy": "forbid",
            "timezone": "UTC",
            "action_version": "1",
            "consecutive_failures": 0,
            "enabled": True,
            "paused_at": None,
            "paused_reason": None,
            "last_fired_at": "2026-01-01 00:00:00.000000+00:00",
            "next_fire_at": "2026-01-02 00:00:00.000000+00:00",
            "created_at": "2026-01-01 00:00:00.000000+00:00",
            "updated_at": "2026-01-01 00:00:00.000000+00:00",
            "deleted_at": None,
        },
        {
            "id": "job-old-2",
            "owner_id": "u-2",
            "owner_name": "李静",
            "name": "存量任务二",
            "description": None,
            "schedule_kind": "daily",
            "time_of_day": "02:00",
            "weekday": None,
            "month_day": None,
            "cron_expr": None,
            "cron_effective": "0 2 * * *",
            "frequency_label": "每天 02:00",
            "action_id": "inspection.launch_production",
            "params": json.dumps({"device_ids": []}),
            "scope_summary": "0 台设备",
            "misfire_policy": "fire_once",
            "concurrency_policy": "forbid",
            "timezone": "Asia/Shanghai",
            "action_version": "1",
            "consecutive_failures": 0,
            "enabled": False,
            "paused_at": None,
            "paused_reason": None,
            "last_fired_at": None,
            "next_fire_at": None,
            "created_at": "2026-01-01 00:00:00.000000+00:00",
            "updated_at": "2026-01-01 00:00:00.000000+00:00",
            "deleted_at": "2026-01-03 00:00:00.000000+00:00",
        },
    ]
    insert = (
        f"INSERT INTO app_scheduled_task_tasks ({legacy_task_columns}) VALUES "
        "(:id, :owner_id, :owner_name, :name, :description, :schedule_kind, :time_of_day, "
        ":weekday, :month_day, :cron_expr, :cron_effective, :frequency_label, :action_id, "
        ":params, :scope_summary, :misfire_policy, :concurrency_policy, :timezone, "
        ":action_version, :consecutive_failures, :enabled, :paused_at, :paused_reason, "
        ":last_fired_at, :next_fire_at, :created_at, :updated_at, :deleted_at)"
    )
    with engine.begin() as connection:
        for task in legacy_tasks:
            connection.execute(text(insert), task)
        connection.execute(
            text(
                "INSERT INTO app_scheduled_task_runs (id, task_id, owner_id, owner_name, "
                "task_name, planned_at, status, trigger_type, origin_ref, created_at, updated_at)"
                " VALUES ('run-old-1', 'job-old-1', 'u-1', '王东', '存量任务一', "
                "'2026-01-01 00:00:00.000000+00:00', 'success', 'schedule', 'origin-ref-old', "
                "'2026-01-01 00:00:00.000000+00:00', '2026-01-01 00:00:00.000000+00:00')"
            )
        )

    _upgrade_package(engine, manifest, "scheduled_task_0004")

    # alembic 关闭注入连接；断言改用新引擎
    verify = create_engine(f"sqlite:///{db_path}")
    with verify.connect() as connection:
        inspector = inspect(connection)
        tables = set(inspector.get_table_names())
        task_columns = {
            column["name"] for column in inspector.get_columns("app_scheduled_task_tasks")
        }
        schedule_columns = {
            column["name"] for column in inspector.get_columns("app_scheduled_task_job_schedules")
        }
        run_columns = {
            column["name"] for column in inspector.get_columns("app_scheduled_task_runs")
        }
        schedule_indexes = {
            index["name"] for index in inspector.get_indexes("app_scheduled_task_job_schedules")
        }
        run_indexes = {
            index["name"] for index in inspector.get_indexes("app_scheduled_task_runs")
        }
        task_indexes = {
            index["name"] for index in inspector.get_indexes("app_scheduled_task_tasks")
        }
        assert "app_scheduled_task_job_schedules" in tables
        assert {
            "id",
            "job_id",
            "name",
            "schedule_kind",
            "time_of_day",
            "weekday",
            "month_day",
            "cron_expr",
            "cron_effective",
            "frequency_label",
            "misfire_policy",
            "timezone",
            "enabled",
            "next_fire_at",
            "last_fired_at",
            "created_at",
            "updated_at",
        } <= schedule_columns
        # tasks：调度列已删，任务定义列保留
        assert not {
            "schedule_kind",
            "time_of_day",
            "weekday",
            "month_day",
            "cron_expr",
            "cron_effective",
            "frequency_label",
            "misfire_policy",
            "next_fire_at",
            "last_fired_at",
            "timezone",
        } & task_columns
        assert {
            "name",
            "description",
            "owner_id",
            "owner_name",
            "action_id",
            "params",
            "scope_summary",
            "enabled",
            "concurrency_policy",
            "action_version",
            "consecutive_failures",
            "paused_reason",
            "paused_at",
            "deleted_at",
            "created_at",
            "updated_at",
        } <= task_columns
        assert "ix_app_scheduled_task_tasks_next_fire_at" not in task_indexes
        # runs：schedule_id 列 + 索引
        assert "schedule_id" in run_columns
        assert "ix_app_scheduled_task_runs_schedule_id" in run_indexes
        assert "ix_app_scheduled_task_job_schedules_job_id" in schedule_indexes
        assert "ix_app_scheduled_task_job_schedules_next_fire_at" in schedule_indexes

        # 回填：每个存量任务（含软删除）一条主计划，id=md5(job_id)，参数原值平移
        rows = connection.execute(
            text(
                "SELECT id, job_id, name, schedule_kind, cron_effective, misfire_policy, "
                "timezone, enabled, next_fire_at, last_fired_at FROM "
                "app_scheduled_task_job_schedules ORDER BY job_id"
            )
        ).mappings().all()
        assert len(rows) == 2
        assert {row["job_id"] for row in rows} == {"job-old-1", "job-old-2"}
        by_job = {row["job_id"]: row for row in rows}
        assert by_job["job-old-1"]["id"] == hashlib.md5(b"job-old-1").hexdigest()
        assert by_job["job-old-2"]["id"] == hashlib.md5(b"job-old-2").hexdigest()
        assert all(row["name"] == "主计划" for row in rows)
        assert by_job["job-old-1"]["schedule_kind"] == "cron"
        assert by_job["job-old-1"]["cron_effective"] == "*/15 * * * *"
        assert by_job["job-old-1"]["misfire_policy"] == "catch_up"
        assert by_job["job-old-1"]["timezone"] == "UTC"
        assert by_job["job-old-1"]["enabled"] in (True, 1)
        assert by_job["job-old-1"]["next_fire_at"] == "2026-01-02 00:00:00.000000+00:00"
        assert by_job["job-old-1"]["last_fired_at"] == "2026-01-01 00:00:00.000000+00:00"
        assert by_job["job-old-2"]["cron_effective"] == "0 2 * * *"
        assert by_job["job-old-2"]["misfire_policy"] == "fire_once"
        assert by_job["job-old-2"]["next_fire_at"] is None

        # 存量 run 行在 runs 表重建后保留，schedule_id 为 NULL（历史不归属计划）
        run_row = connection.execute(
            text("SELECT schedule_id, status FROM app_scheduled_task_runs WHERE id='run-old-1'")
        ).one()
        assert run_row.schedule_id is None
        assert run_row.status == "success"
    engine.dispose()
    verify.dispose()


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
    def __init__(self, user_id="u-1", username="王东", role="operator"):
        self.user_id = user_id
        self.username = username
        self.role = role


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
    "version": "1",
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


@pytest.fixture()
def owner_ok(monkeypatch):
    """owner 准入放行（worker 环境授权服务的桩）。"""
    from src.apps.scheduled_task.backend import service

    monkeypatch.setattr(service, "authorize_worker", lambda user_id, app_id: None)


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


def _every_minute_data(**overrides):
    data = _task_data(schedule_kind="cron", cron_expr="* * * * *")
    data.update(overrides)
    return data


def _main_schedule_of(task_id):
    """取作业的主计划行（0004 起槽位/策略在 job_schedules）；显式列避免
    会话提交后 ORM 实体过期。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.repository import sessions

    with sessions() as session:
        return session.execute(
            select(
                service.JobSchedule.id,
                service.JobSchedule.enabled,
                service.JobSchedule.next_fire_at,
                service.JobSchedule.last_fired_at,
            )
            .where(service.JobSchedule.job_id == task_id)
            .order_by(service.JobSchedule.created_at.asc(), service.JobSchedule.id.asc())
            .limit(1)
        ).first()


def _due(task_id, minutes_ago=1):
    """把主计划槽位拨到过去（到期）。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.repository import sessions

    with sessions() as session:
        session.execute(
            update(service.JobSchedule)
            .where(service.JobSchedule.job_id == task_id)
            .values(
                next_fire_at=datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)
            )
        )


def _aware_value(value):
    return value if value is None or value.tzinfo else value.replace(tzinfo=timezone.utc)


def _moment(value):
    """序列化后的 ISO 文本（或 datetime）→ aware datetime，供断言比较。"""
    if value is None:
        return None
    if isinstance(value, datetime):
        return _aware_value(value)
    return datetime.fromisoformat(str(value))


def test_create_and_list_task(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service

    user = FakeUser()
    created = service.create_task(user, _task_data())
    assert created["enabled"] is True
    assert created["action_id"] == FAKE_ACTION["full_id"]
    assert created["scope_summary"] == "2 台设备"
    assert created["params"]["device_ids"] == ["dev-1", "dev-2"]
    assert created["action_version"] == "1"
    assert created["concurrency_policy"] == "forbid"
    assert created["consecutive_failures"] == 0
    assert created["paused_reason"] is None
    # 主计划快照（调度字段归属计划）
    schedule = created["schedules"][0]
    assert created["schedules"] and len(created["schedules"]) == 1  # v1 每作业一条主计划
    assert schedule["name"] == "主计划"
    assert schedule["job_id"] == created["id"]
    assert schedule["job_name"] == created["name"]
    assert schedule["cron_effective"] == "0 2 * * *"
    assert schedule["enabled"] is True
    assert schedule["next_fire_at"]  # 已计算下次执行
    assert schedule["misfire_policy"] == "fire_once"
    assert schedule["timezone"] == "Asia/Shanghai"

    items = service.list_tasks(user)
    assert [task["id"] for task in items] == [created["id"]]
    assert items[0]["params"]["device_ids"] == ["dev-1", "dev-2"]
    assert items[0]["schedules"][0]["id"] == schedule["id"]

    # 其他用户看不到
    assert service.list_tasks(FakeUser("u-2", "李静")) == []


def test_list_tasks_scope_all_requires_admin(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service

    created = service.create_task(FakeUser(), _task_data())
    assert [t["id"] for t in service.list_tasks(FakeUser())] == [created["id"]]
    with pytest.raises(HTTPException) as exc_info:
        service.list_tasks(FakeUser("u-2", "李静"), scope="all")
    assert exc_info.value.status_code == 403
    admin = FakeUser("admin-1", "管理员", role="admin")
    assert [t["id"] for t in service.list_tasks(admin, scope="all")] == [created["id"]]


def test_create_rejects_unknown_action(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service

    with pytest.raises(Exception, match="未知的定时动作"):
        service.create_task(FakeUser(), _task_data(action_id="nosuch.action"))


def test_create_rejects_invalid_params(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service

    with pytest.raises(Exception, match="动作参数非法"):
        service.create_task(FakeUser(), _task_data(params={"device_ids": "not-a-list"}))


def test_create_rejects_invalid_policies_and_timezone(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service

    with pytest.raises(Exception, match="misfire_policy"):
        service.create_task(FakeUser(), _task_data(misfire_policy="sometimes"))
    with pytest.raises(Exception, match="concurrency_policy"):
        service.create_task(FakeUser(), _task_data(concurrency_policy="maybe"))
    with pytest.raises(Exception, match="时区非法"):
        service.create_task(FakeUser(), _task_data(timezone="Mars/Olympus"))
    created = service.create_task(
        FakeUser(),
        _task_data(misfire_policy="catch_up", concurrency_policy="allow", timezone="UTC"),
    )
    # misfire/时区归属计划，并发策略归属作业
    assert created["schedules"][0]["misfire_policy"] == "catch_up"
    assert created["schedules"][0]["timezone"] == "UTC"
    assert created["concurrency_policy"] == "allow"


def test_pause_resume_updates_next_fire(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service

    user = FakeUser()
    created = service.create_task(user, _task_data())
    paused = service.pause_task(user, created["id"])
    assert paused["enabled"] is False
    assert paused["schedules"][0]["next_fire_at"] is None
    assert paused["params"]["device_ids"] == ["dev-1", "dev-2"]

    resumed = service.resume_task(user, created["id"])
    assert resumed["enabled"] is True
    assert resumed["schedules"][0]["next_fire_at"]


def test_audit_rows_written_for_task_changes(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import JobAuditLog
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    service.update_task(user, created["id"], _task_data(name="改名后的任务"))
    service.pause_task(user, created["id"])
    service.resume_task(user, created["id"])

    rows = service.task_audit(user, created["id"])
    assert [row["action"] for row in rows] == ["resume", "pause", "update", "create"]  # 倒序
    assert all(row["actor_id"] == "u-1" for row in rows)
    assert all(row["task_id"] == created["id"] for row in rows)
    assert rows[0]["created_at"]

    # 删除也落审计（删除后 owned 校验不可达，直接查表）
    service.delete_task(user, created["id"])
    with sessions() as session:
        actions = [
            row.action
            for row in session.query(JobAuditLog).order_by(JobAuditLog.created_at.asc()).all()
        ]
    assert actions == ["create", "update", "pause", "resume", "delete"]


def test_resave_migrates_version_and_resumes_paused_task(business_db, fake_registry, owner_ok):
    """版本失配系统暂停的任务重新保存后：版本迁移 + 恢复调度。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    with sessions() as session:
        session.execute(
            update(service.Task)
            .where(service.Task.id == created["id"])
            .values(action_version="0")
        )
    _due(created["id"])
    assert service.dispatch_due()["system_paused"] == 1

    updated = service.update_task(user, created["id"], _task_data())
    assert updated["enabled"] is True
    assert updated["action_version"] == "1"
    assert updated["paused_reason"] is None
    assert updated["schedules"][0]["next_fire_at"]


# ---------- 派发状态机 ----------


def test_dispatch_due_sends_to_action_queue(business_db, fake_registry, owner_ok):
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    _due(created["id"])

    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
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
        assert run.trigger_type == "schedule"
        assert run.action_id == FAKE_ACTION["full_id"]
        assert run.schedule_id == created["schedules"][0]["id"]  # 投影记计划
        schedule = _main_schedule_of(created["id"])
        next_fire = schedule.next_fire_at
        if next_fire.tzinfo is None:  # SQLite 不保留时区；生产 Postgres 为 timestamptz
            next_fire = next_fire.replace(tzinfo=timezone.utc)
        assert next_fire > datetime.now(timezone.utc) - timedelta(seconds=5)
        assert schedule.last_fired_at is not None

    # 重复派发不会再次触发（计划槽位已前进）
    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        assert service.dispatch_due()["fired"] == 0
        send_task.assert_not_called()


def test_dispatch_is_fire_and_forget_without_sync_wait(business_db, fake_registry, owner_ok):
    """即发即忘：不同步等待动作结果，投影保持 dispatched 由 sync 结算。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    _due(created["id"])

    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        service.dispatch_due()

    send_task.return_value.get.assert_not_called()  # 禁止 result.get 同步等待
    with sessions() as session:
        run = session.query(Run).one()
        assert run.status == "dispatched"  # 未被同步结算
        assert run.trigger_type == "schedule"


def test_dispatch_pauses_on_action_version_mismatch(business_db, fake_registry, owner_ok):
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import JobAuditLog, Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    with sessions() as session:
        session.execute(
            update(service.Task)
            .where(service.Task.id == created["id"])
            .values(action_version="0")
        )
    _due(created["id"])

    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        result = service.dispatch_due()

    assert result["fired"] == 0
    assert result["system_paused"] == 1
    send_task.assert_not_called()
    with sessions() as session:
        task = session.get(service.Task, created["id"])
        assert task.enabled is False
        assert "0 → 1" in task.paused_reason
        assert "重新保存" in task.paused_reason
        assert task.paused_at is not None
        assert session.query(Run).count() == 0
        pause_rows = session.query(JobAuditLog).filter_by(action="system_pause").all()
        assert len(pause_rows) == 1
        assert pause_rows[0].task_id == created["id"]
        assert pause_rows[0].actor_id == "u-1"
        assert pause_rows[0].detail["reason"] == task.paused_reason


def test_dispatch_pauses_when_action_offline(business_db, fake_registry, owner_ok, monkeypatch):
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import JobAuditLog, Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    _due(created["id"])
    monkeypatch.setattr(service, "_registry", lambda: {})

    result = service.dispatch_due()

    assert result["system_paused"] == 1
    with sessions() as session:
        task = session.get(service.Task, created["id"])
        assert task.enabled is False
        assert task.paused_reason == "动作已下线，请联系管理员"
        assert session.query(Run).count() == 0
        pause_row = session.query(JobAuditLog).filter_by(action="system_pause").one()
        assert pause_row.task_id == created["id"]


def test_dispatch_pauses_on_owner_forbidden(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import JobAuditLog, Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    _due(created["id"])

    with patch(
        "src.apps.scheduled_task.backend.service.authorize_worker"
    ) as authorize_worker:
        authorize_worker.side_effect = HTTPException(403, "无访问权限")
        with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
            result = service.dispatch_due()

    assert result["system_paused"] == 1
    send_task.assert_not_called()
    with sessions() as session:
        task = session.get(service.Task, created["id"])
        assert task.enabled is False
        assert task.paused_reason == "创建人身份失效或失去访问权限"
        assert session.query(Run).count() == 0
        assert session.query(JobAuditLog).filter_by(action="system_pause").count() == 1


def test_dispatch_skips_temporary_auth_503_without_pause(business_db, fake_registry):
    """owner 准入 503 属暂时性：跳过本轮不暂停，心跳错误计数累计。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    _due(created["id"])

    with patch(
        "src.apps.scheduled_task.backend.service.authorize_worker"
    ) as authorize_worker:
        authorize_worker.side_effect = HTTPException(503, "应用授权服务暂不可用")
        with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
            result = service.dispatch_due()
            assert result["fired"] == 0
            assert result["dispatch_errors"] == 1
            send_task.assert_not_called()

    with sessions() as session:
        task = session.get(service.Task, created["id"])
        assert task.enabled is True  # 未暂停
        assert task.paused_reason is None
        assert session.query(Run).count() == 0

    health = service.scheduler_health()
    assert health["dispatch_errors"] == 1
    assert health["last_dispatch_at"]

    # 第二轮 503：错误按 tick 累计
    with patch(
        "src.apps.scheduled_task.backend.service.authorize_worker"
    ) as authorize_worker:
        authorize_worker.side_effect = HTTPException(503, "应用授权服务暂不可用")
        result = service.dispatch_due()
    assert result["dispatch_errors"] == 1
    assert service.scheduler_health()["dispatch_errors"] == 2


def test_forbid_concurrency_skips_when_previous_dispatched(business_db, fake_registry, owner_ok):
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    planned = datetime.now(timezone.utc)
    with sessions() as session:
        session.add(
            Run(
                id="running-1",
                task_id=created["id"],
                owner_id="u-1",
                owner_name="王东",
                task_name=created["name"],
                action_id=FAKE_ACTION["full_id"],
                planned_at=planned,
                status="dispatched",
                trigger_type="schedule",
                created_at=planned,
                updated_at=planned,
            )
        )
    _due(created["id"])

    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        result = service.dispatch_due()

    assert result["fired"] == 0
    assert result["skipped"] == 1
    send_task.assert_not_called()
    with sessions() as session:
        runs = session.query(Run).all()
        assert len(runs) == 2
        skipped = [r for r in runs if r.status == "skipped"]
        assert len(skipped) == 1
        assert skipped[0].trigger_type == "schedule"
        assert "并发策略 forbid" in skipped[0].error
        assert skipped[0].schedule_id == created["schedules"][0]["id"]
        schedule = _main_schedule_of(created["id"])
        next_fire = _aware_value(schedule.next_fire_at)
        assert next_fire > datetime.now(timezone.utc)


def test_forbid_skips_even_when_skipped_projection_is_newest(business_db, fake_registry, owner_ok):
    """回归：skipped 投影排在 dispatched 老 run 之前时，并发判断不能被击穿。

    修复前按"最新一条 run 的状态"判断，skipped 投影（planned_at=当前槽位）
    会掩盖仍在执行的老 run，导致重复派发真并发。
    """
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    now_utc = datetime.now(timezone.utc)
    with sessions() as session:
        session.add(
            Run(
                id="running-old",
                task_id=created["id"],
                owner_id="u-1",
                owner_name="王东",
                task_name=created["name"],
                action_id=FAKE_ACTION["full_id"],
                planned_at=now_utc - timedelta(minutes=10),
                status="dispatched",
                trigger_type="schedule",
                created_at=now_utc - timedelta(minutes=10),
                updated_at=now_utc - timedelta(minutes=10),
            )
        )
        session.add(
            Run(
                id="skipped-newer",
                task_id=created["id"],
                owner_id="u-1",
                owner_name="王东",
                task_name=created["name"],
                action_id=FAKE_ACTION["full_id"],
                planned_at=now_utc - timedelta(minutes=2),
                status="skipped",
                trigger_type="schedule",
                error="并发策略 forbid：上次执行未完成，本次跳过",
                created_at=now_utc - timedelta(minutes=2),
                updated_at=now_utc - timedelta(minutes=2),
            )
        )
    _due(created["id"])

    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        result = service.dispatch_due()

    assert result["fired"] == 0
    send_task.assert_not_called()
    with sessions() as session:
        statuses = [r.status for r in session.query(Run).all()]
        assert statuses.count("dispatched") == 1  # 老执行仍在跑，没有新增


def test_forbid_dispatches_again_after_previous_finished(business_db, fake_registry, owner_ok):
    """上次执行已成功结束 → 新槽位正常派发（存在性判断不误伤）。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    now_utc = datetime.now(timezone.utc)
    with sessions() as session:
        session.add(
            Run(
                id="finished-old",
                task_id=created["id"],
                owner_id="u-1",
                owner_name="王东",
                task_name=created["name"],
                action_id=FAKE_ACTION["full_id"],
                planned_at=now_utc - timedelta(minutes=10),
                status="success",
                trigger_type="schedule",
                created_at=now_utc - timedelta(minutes=10),
                updated_at=now_utc - timedelta(minutes=10),
            )
        )
    _due(created["id"])

    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        result = service.dispatch_due()

    assert result["fired"] == 1
    send_task.assert_called_once()


def test_misfire_skip_advances_without_firing(business_db, fake_registry, owner_ok):
    """misfire=skip（计划级）：错过的槽位只推进不补发，不留执行投影。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _every_minute_data(misfire_policy="skip"))
    _due(created["id"], minutes_ago=10)

    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        result = service.dispatch_due()

    assert result["fired"] == 0
    assert result["skipped"] == 1
    send_task.assert_not_called()
    with sessions() as session:
        assert session.query(Run).count() == 0
        schedule = _main_schedule_of(created["id"])
        assert _aware_value(schedule.next_fire_at) > datetime.now(timezone.utc)


def test_misfire_fire_once_fires_latest_missed_slot(business_db, fake_registry, owner_ok):
    """misfire=fire_once（默认）：补发最近一个错过的槽位并推进到未来。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _every_minute_data())  # 默认 fire_once
    planned = datetime.now(timezone.utc) - timedelta(minutes=10)
    with sessions() as session:
        session.execute(
            update(service.JobSchedule)
            .where(service.JobSchedule.job_id == created["id"])
            .values(next_fire_at=planned)
        )

    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        result = service.dispatch_due()

    assert result["fired"] == 1
    send_task.assert_called_once()
    with sessions() as session:
        run = session.query(Run).one()
        assert run.status == "dispatched"
        assert run.trigger_type == "schedule"
        assert run.schedule_id == created["schedules"][0]["id"]
        run_planned = _aware_value(run.planned_at)
        assert planned < run_planned <= datetime.now(timezone.utc)  # 最近一个错过槽位
        schedule = _main_schedule_of(created["id"])
        assert _aware_value(schedule.next_fire_at) > datetime.now(timezone.utc)


def test_misfire_catch_up_fires_oldest_ten_slots(business_db, fake_registry, owner_ok):
    """misfire=catch_up（计划级）：按槽位序补发最旧的最多 10 个错过槽位，其余丢弃。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _every_minute_data(misfire_policy="catch_up"))
    planned = datetime.now(timezone.utc) - timedelta(minutes=30)
    with sessions() as session:
        session.execute(
            update(service.JobSchedule)
            .where(service.JobSchedule.job_id == created["id"])
            .values(next_fire_at=planned)
        )

    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        result = service.dispatch_due()

    assert result["fired"] == 10  # 补发上限 10（错过 31 个）
    assert send_task.call_count == 10
    origin_stamps = {
        call.kwargs["args"][2]["planned_stamp"] for call in send_task.call_args_list
    }
    assert len(origin_stamps) == 10  # 每个槽位独立 origin stamp
    with sessions() as session:
        runs = session.query(Run).order_by(Run.planned_at.asc()).all()
        assert len(runs) == 10
        assert all(run.status == "dispatched" for run in runs)
        assert all(run.schedule_id == created["schedules"][0]["id"] for run in runs)
        oldest = _aware_value(runs[0].planned_at)
        # 最旧的错过槽位（planned 的分钟对齐起点）
        assert planned - timedelta(minutes=1) <= oldest <= planned
        schedule = _main_schedule_of(created["id"])
        # 剩余槽位丢弃：推进到未来最近槽位
        assert _aware_value(schedule.next_fire_at) > datetime.now(timezone.utc)


def test_dispatch_skips_slots_overdue_beyond_grace(business_db, fake_registry, owner_ok):
    """misfire=skip + 长期停用：补发风暴防护只推进不执行。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data(misfire_policy="skip"))
    _due(created["id"], minutes_ago=360)

    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        assert service.dispatch_due()["fired"] == 0
        send_task.assert_not_called()

    # 槽位已推进到未来，且没有产生执行投影
    with sessions() as session:
        schedule = _main_schedule_of(created["id"])
        next_fire = schedule.next_fire_at
        if next_fire.tzinfo is None:
            next_fire = next_fire.replace(tzinfo=timezone.utc)
        assert next_fire > datetime.now(timezone.utc)
        assert session.query(Run).count() == 0


# ---------- 执行投影结算 ----------


def _seed_dispatched_run(run_id, task, *, planned, trigger_type="schedule", created=None):
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    with sessions() as session:
        session.add(
            Run(
                id=run_id,
                task_id=task["id"],
                owner_id="u-1",
                owner_name="王东",
                task_name=task["name"],
                action_id=FAKE_ACTION["full_id"],
                planned_at=planned,
                status="dispatched",
                trigger_type=trigger_type,
                created_at=created or planned,
                updated_at=created or planned,
            )
        )


def test_sync_settles_via_status_query(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    planned = datetime.now(timezone.utc)
    _seed_dispatched_run("run-1", created, planned=planned)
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


def test_sync_success_resets_consecutive_failures(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    planned = datetime.now(timezone.utc)
    with sessions() as session:
        session.execute(
            update(service.Task)
            .where(service.Task.id == created["id"])
            .values(consecutive_failures=3)
        )
    _seed_dispatched_run("run-ok", created, planned=planned)
    fake_registry["status_results"].append({"status": "success", "origin_ref": "ref-1"})
    assert service.sync_runs()["updated"] == 1
    with sessions() as session:
        task = session.get(service.Task, created["id"])
        assert task.consecutive_failures == 0


def test_sync_keeps_dispatched_when_owner_still_running(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    planned = datetime.now(timezone.utc)
    _seed_dispatched_run("run-2", created, planned=planned)
    # status_query 返回 None（批次存在仍在运行）
    assert service.sync_runs()["updated"] == 0
    with sessions() as session:
        run = session.get(Run, "run-2")
        assert run.status == "dispatched"


def test_sync_missing_batch_timeout_settles_failed(business_db, fake_registry):
    """批次缺失超过 10 分钟 → failed（投递丢失或执行前失败）并累计失败计数。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    planned = datetime.now(timezone.utc) - timedelta(minutes=11)
    _seed_dispatched_run("run-missing", created, planned=planned)
    fake_registry["status_results"].append({"found": False})

    assert service.sync_runs()["updated"] == 1
    with sessions() as session:
        run = session.get(Run, "run-missing")
        assert run.status == "failed"
        assert "批次未创建" in run.error
        assert run.finished_at is not None
        assert run.duration_ms >= 10 * 60 * 1000
        task = session.get(service.Task, created["id"])
        assert task.consecutive_failures == 1


def test_sync_missing_batch_grace_counts_from_dispatch_time(business_db, fake_registry):
    """补发 run 的 planned_at 在超时窗口外，但派发时刻在窗口内 → 等待不误判。

    回归：缺失宽限曾按 planned_at 起算，misfire 补发（fire_once/catch_up）
    的 run 在队列正常积压下会被首轮 sync 全部误判 failed。
    """
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    planned = datetime.now(timezone.utc) - timedelta(minutes=30)
    _seed_dispatched_run(
        "run-backfill",
        created,
        planned=planned,
        created=datetime.now(timezone.utc) - timedelta(minutes=1),
    )
    fake_registry["status_results"].append({"found": False})

    assert service.sync_runs()["updated"] == 0
    with sessions() as session:
        run = session.get(Run, "run-backfill")
        assert run.status == "dispatched"
        task = session.get(service.Task, created["id"])
        assert task.consecutive_failures == 0


def test_sync_missing_batch_times_out_after_dispatch_grace(business_db, fake_registry):
    """派发时刻也超过缺失窗口 → 仍判 failed（宽限语义不放松）。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    planned = datetime.now(timezone.utc) - timedelta(minutes=30)
    _seed_dispatched_run(
        "run-stale",
        created,
        planned=planned,
        created=datetime.now(timezone.utc) - timedelta(minutes=11),
    )
    fake_registry["status_results"].append({"found": False})

    assert service.sync_runs()["updated"] == 1
    with sessions() as session:
        run = session.get(Run, "run-stale")
        assert run.status == "failed"
        assert "批次未创建" in run.error


def test_sync_missing_recent_batch_keeps_waiting(business_db, fake_registry):
    """批次刚投递（<10 分钟）缺失：继续等待，不误判、不累计失败。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    planned = datetime.now(timezone.utc) - timedelta(minutes=2)
    _seed_dispatched_run("run-young", created, planned=planned)
    fake_registry["status_results"].append({"found": False})

    assert service.sync_runs()["updated"] == 0
    with sessions() as session:
        run = session.get(Run, "run-young")
        assert run.status == "dispatched"
        task = session.get(service.Task, created["id"])
        assert task.consecutive_failures == 0
    health = service.scheduler_health()
    assert health["last_sync_at"]


def test_sync_failed_run_increments_consecutive_failures(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    planned = datetime.now(timezone.utc)
    _seed_dispatched_run("run-fail", created, planned=planned)
    fake_registry["status_results"].append({"status": "failed", "error": "设备不可达"})
    assert service.sync_runs()["updated"] == 1
    with sessions() as session:
        task = session.get(service.Task, created["id"])
        assert task.consecutive_failures == 1
        assert task.enabled is True  # 业务失败不自动暂停


def test_sync_status_query_error_counts_to_health(business_db, fake_registry, monkeypatch):
    """status_query 异常：计入心跳 sync_errors，本轮跳过。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    planned = datetime.now(timezone.utc)
    _seed_dispatched_run("run-err", created, planned=planned)

    def boom(params, owner_id, origin):
        raise RuntimeError("属主状态服务不可用")

    monkeypatch.setattr(service, "load_symbol", lambda reference: boom)
    result = service.sync_runs()
    assert result["updated"] == 0
    assert result["sync_errors"] == 1
    assert service.scheduler_health()["sync_errors"] == 1
    with sessions() as session:
        from src.apps.scheduled_task.backend.models import Run

        assert session.get(Run, "run-err").status == "dispatched"  # 异常不结算


def test_scheduler_health_heartbeat_updated_each_tick(business_db, fake_registry, owner_ok):
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import SchedulerHealth
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    _due(created["id"])
    with patch("src.core.celery_tasks.celery_app.celery.send_task"):
        service.dispatch_due()
    service.sync_runs()

    health = service.scheduler_health()
    assert health["instance"]
    assert health["last_dispatch_at"]
    assert health["last_sync_at"]
    assert health["dispatch_errors"] == 0
    assert health["sync_errors"] == 0
    with sessions() as session:
        rows = session.query(SchedulerHealth).all()
        assert len(rows) == 1  # 固定单行
        assert rows[0].id == "heartbeat"


# ---------- 手动触发 ----------


def test_manual_trigger_dispatches_with_unique_stamp(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import JobAuditLog, Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data(concurrency_policy="allow"))

    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        snapshot = service.trigger_task(user, created["id"])
    assert snapshot["status"] == "dispatched"
    assert snapshot["trigger_type"] == "manual"
    assert snapshot["schedule_id"] is None  # 手动触发不属于任何计划
    send_task.assert_called_once()
    origin = send_task.call_args.kwargs["args"][2]
    assert origin["planned_stamp"].startswith("m")  # 手动 stamp 绕开分钟级幂等
    with sessions() as session:
        run = session.query(Run).one()
        assert run.trigger_type == "manual"
        assert run.status == "dispatched"
        assert run.schedule_id is None
        audit_row = session.query(JobAuditLog).filter_by(action="trigger").one()
        assert audit_row.task_id == created["id"]
        assert audit_row.actor_id == "u-1"

    # 第二次手动触发同样真实执行（stamp 唯一，不受分钟级幂等影响）
    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        service.trigger_task(user, created["id"])
        service.trigger_task(user, created["id"])
        assert send_task.call_count == 2
        stamps = {
            call.kwargs["args"][2]["planned_stamp"] for call in send_task.call_args_list
        }
        assert len(stamps) == 2
    with sessions() as session:
        assert session.query(Run).count() == 3  # 首次 1 条 + 再次两次各 1 条


def test_manual_trigger_conflicts_when_previous_running(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import JobAuditLog, Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())  # 默认 forbid
    planned = datetime.now(timezone.utc)
    _seed_dispatched_run("running-manual", created, planned=planned)

    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        with pytest.raises(HTTPException) as exc_info:
            service.trigger_task(user, created["id"])
    assert exc_info.value.status_code == 409
    assert "上次执行尚未完成" in str(exc_info.value.detail)
    send_task.assert_not_called()
    with sessions() as session:
        assert session.query(Run).count() == 1  # 未新增投影
        assert session.query(JobAuditLog).filter_by(action="trigger").count() == 0


# ---------- 调度计划（0004 拆分） ----------


def test_schedule_level_pause_blocks_dispatch_independently(business_db, fake_registry, owner_ok):
    """计划级启停：停用主计划不派发，作业仍启用；恢复后照常派发。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    schedule_id = created["schedules"][0]["id"]

    paused = service.pause_schedule(user, schedule_id)
    assert paused["enabled"] is False
    assert paused["next_fire_at"] is None
    _due(created["id"])
    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        result = service.dispatch_due()
    assert result["fired"] == 0  # 禁用的计划不参与扫描
    send_task.assert_not_called()
    with sessions() as session:
        assert session.get(service.Task, created["id"]).enabled is True  # 作业不受计划启停影响

    resumed = service.resume_schedule(user, schedule_id)
    assert resumed["enabled"] is True
    assert resumed["next_fire_at"]
    _due(created["id"])
    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        assert service.dispatch_due()["fired"] == 1
        send_task.assert_called_once()


def test_schedule_pause_resume_writes_audit_and_conflicts(business_db, fake_registry):
    """计划级启停写审计（action=schedule_pause/schedule_resume）；重复操作 409。"""
    from src.apps.scheduled_task.backend import service

    user = FakeUser()
    created = service.create_task(user, _task_data())
    schedule_id = created["schedules"][0]["id"]

    paused = service.pause_schedule(user, schedule_id)
    assert paused["name"] == "主计划"
    with pytest.raises(HTTPException) as exc_info:
        service.pause_schedule(user, schedule_id)
    assert exc_info.value.status_code == 409
    resumed = service.resume_schedule(user, schedule_id)
    assert resumed["enabled"] is True
    with pytest.raises(HTTPException) as exc_info:
        service.resume_schedule(user, schedule_id)
    assert exc_info.value.status_code == 409

    rows = service.task_audit(user, created["id"])
    assert rows[0]["action"] == "schedule_resume"  # 倒序
    assert rows[1]["action"] == "schedule_pause"
    assert all(row["task_id"] == created["id"] for row in rows[:2])

    # 他人（非属主）不能操作也不能看到 404 之外的信息
    stranger = FakeUser("u-2", "李静")
    with pytest.raises(HTTPException) as exc_info:
        service.pause_schedule(stranger, schedule_id)
    assert exc_info.value.status_code == 404


def test_schedules_view_mine_and_admin_sorted(business_db, fake_registry):
    """/schedules 视图：mine 只看自己的；admin 全量；next_fire_at 升序。"""
    from src.apps.scheduled_task.backend import service

    u1 = FakeUser("u-1", "王东")
    u2 = FakeUser("u-2", "李静")
    t1 = service.create_task(u1, _task_data(schedule_kind="cron", cron_expr="*/5 * * * *"))
    service.create_task(u2, _task_data(name="李静的任务"))

    mine = service.list_schedules(u1)
    assert len(mine) == 1
    assert mine[0]["job_id"] == t1["id"]
    assert mine[0]["job_name"] == "核心交换机例行巡检"
    assert mine[0]["owner_id"] == "u-1"
    assert mine[0]["schedule_kind"] == "cron"

    admin = service.list_schedules(FakeUser("admin-1", "管理员", role="admin"), scope="all")
    assert len(admin) == 2
    moments = [item["next_fire_at"] for item in admin]
    assert all(moments)
    assert moments == sorted(moments)  # next_fire_at 升序（同区同时刻格式，字典序=时间序）

    with pytest.raises(HTTPException) as exc_info:
        service.list_schedules(u2, scope="all")
    assert exc_info.value.status_code == 403


def test_patch_schedule_updates_policy_and_recomputes_next_fire(business_db, fake_registry):
    """PATCH /schedules：仅 enabled 切换与 misfire_policy；改后重算 next_fire_at。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import JobAuditLog
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    schedule_id = created["schedules"][0]["id"]

    # 把槽位拨到过去：策略修改后必须重算到未来
    past = datetime.now(timezone.utc) - timedelta(minutes=30)
    with sessions() as session:
        session.execute(
            update(service.JobSchedule)
            .where(service.JobSchedule.id == schedule_id)
            .values(next_fire_at=past)
        )

    updated = service.update_schedule(user, schedule_id, {"misfire_policy": "catch_up"})
    assert updated["misfire_policy"] == "catch_up"
    assert _moment(updated["next_fire_at"]) > datetime.now(timezone.utc)

    disabled = service.update_schedule(user, schedule_id, {"enabled": False})
    assert disabled["enabled"] is False
    assert disabled["next_fire_at"] is None

    enabled = service.update_schedule(user, schedule_id, {"enabled": True})
    assert enabled["enabled"] is True
    assert _moment(enabled["next_fire_at"]) > datetime.now(timezone.utc)

    with pytest.raises(Exception, match="misfire_policy"):
        service.update_schedule(user, schedule_id, {"misfire_policy": "sometimes"})

    with sessions() as session:
        rows = session.query(JobAuditLog).filter_by(task_id=created["id"]).all()
        updates = [row for row in rows if row.action == "schedule_update"]
        assert len(updates) == 3  # catch_up / 停用 / 启用；非法取值不落账
        assert {row.detail["misfire_policy"] for row in updates if "misfire_policy" in row.detail}
        assert any(
            row.detail.get("enabled") is False for row in updates
        )


def test_multi_schedule_structure_one_to_many(business_db, fake_registry, owner_ok):
    """1:N 结构就绪：同作业两条计划并存且互不冲突（各自派发、各自推进）。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data(concurrency_policy="allow"))
    job_id = created["id"]
    main_schedule_id = created["schedules"][0]["id"]
    moment = datetime.now(timezone.utc)
    with sessions() as session:
        session.add(
            service.JobSchedule(
                id="sched-second",
                job_id=job_id,
                name="备用计划",
                schedule_kind="cron",
                time_of_day="00:00",
                weekday=None,
                month_day=None,
                cron_expr="*/10 * * * *",
                cron_effective="*/10 * * * *",
                frequency_label="自定义 */10 * * * *",
                misfire_policy="skip",
                timezone="Asia/Shanghai",
                enabled=True,
                next_fire_at=moment - timedelta(seconds=30),
                last_fired_at=None,
                created_at=moment,
                updated_at=moment,
            )
        )
    # 两条计划都到期（不同分钟槽位，互不触发幂等）
    with sessions() as session:
        session.execute(
            update(service.JobSchedule)
            .where(service.JobSchedule.id == main_schedule_id)
            .values(next_fire_at=moment - timedelta(seconds=90))
        )

    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        result = service.dispatch_due()
    assert result["fired"] == 2  # 两条计划各自派发
    assert send_task.call_count == 2

    with sessions() as session:
        runs = session.query(Run).all()
        assert {run.schedule_id for run in runs} == {main_schedule_id, "sched-second"}
        schedules = session.query(service.JobSchedule).all()
        assert len(schedules) == 2
        # 每分钟 cron 的下一槽位可能仍落在当前分钟（派发耗时跨过整分），
        # 断言与"当前整分钟"比较而不是 now()，避免秒级时间抖动。
        current_minute = datetime.now(timezone.utc).replace(second=0, microsecond=0)
        for schedule in schedules:
            assert _aware_value(schedule.next_fire_at) >= current_minute

    payload = service.get_task(user, job_id)
    assert len(payload["schedules"]) == 2
    assert {s["id"] for s in payload["schedules"]} == {main_schedule_id, "sched-second"}
    listing = service.list_schedules(user)
    assert {item["name"] for item in listing} == {"主计划", "备用计划"}


def test_run_schedule_id_bookkeeping(business_db, fake_registry, owner_ok):
    """schedule 派发的 run 记 schedule_id；manual run 的 schedule_id 为 NULL。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data(concurrency_policy="allow"))
    schedule_id = created["schedules"][0]["id"]

    _due(created["id"])
    with patch("src.core.celery_tasks.celery_app.celery.send_task"):
        service.dispatch_due()
    with patch("src.core.celery_tasks.celery_app.celery.send_task"):
        service.trigger_task(user, created["id"])

    with sessions() as session:
        runs = {run.trigger_type: run for run in session.query(Run).all()}
        assert runs["schedule"].schedule_id == schedule_id
        assert runs["manual"].schedule_id is None


def test_job_pause_still_blocks_dispatch_with_schedule_enabled(
    business_db, fake_registry, owner_ok
):
    """作业级暂停语义不变：作业暂停后计划保留但不派发；恢复后照常。"""
    from src.apps.scheduled_task.backend import service

    user = FakeUser()
    created = service.create_task(user, _task_data())

    paused = service.pause_task(user, created["id"])
    assert paused["enabled"] is False
    assert paused["schedules"][0]["enabled"] is True  # 计划级状态未被作业暂停改动
    assert paused["schedules"][0]["next_fire_at"] is None

    _due(created["id"])
    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        assert service.dispatch_due()["fired"] == 0  # 作业门控拦截
        send_task.assert_not_called()

    resumed = service.resume_task(user, created["id"])
    assert resumed["enabled"] is True
    assert resumed["schedules"][0]["next_fire_at"]
    _due(created["id"])
    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        assert service.dispatch_due()["fired"] == 1
        send_task.assert_called_once()


def test_list_tasks_embeds_main_schedule_snapshot(business_db, fake_registry):
    """/tasks 响应含 schedules（主计划快照）；作业序列化不再含调度字段。"""
    from src.apps.scheduled_task.backend import service

    user = FakeUser()
    created = service.create_task(user, _task_data())
    items = service.list_tasks(user)
    assert len(items) == 1
    item = items[0]
    assert "schedule" not in item  # 调度字段已从作业序列化中移除
    assert "next_fire_at" not in item
    assert "misfire_policy" not in item
    assert "cron_effective" not in item
    schedule = item["schedules"][0]
    assert schedule["id"] == created["schedules"][0]["id"]
    assert schedule["name"] == "主计划"
    assert schedule["job_name"] == item["name"]
    assert schedule["job_id"] == created["id"]
    assert schedule["schedule_kind"] == "daily"
    assert schedule["time_of_day"] == "02:00"
    assert schedule["frequency_label"] == "每天 02:00"

    single = service.get_task(user, created["id"])
    assert single["schedules"][0]["id"] == schedule["id"]
    assert single["last_run"] is None


def test_definitions_reference_counts_and_version_mismatch(business_db, fake_registry):
    """任务定义 API：注册表动作 + 引用计数（软删除不计）+ 版本失配状态。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    t1 = service.create_task(user, _task_data())
    t2 = service.create_task(user, _task_data(name="第二个任务"))
    service.create_task(FakeUser("u-2", "李静"), _task_data(name="他人任务"))
    service.delete_task(user, t1["id"])  # 软删除不计入引用
    with sessions() as session:
        session.execute(
            update(service.Task)
            .where(service.Task.id == t2["id"])
            .values(action_version="0")
        )

    items = service.list_definitions()
    item = {entry["full_id"]: entry for entry in items}[FAKE_ACTION["full_id"]]
    assert item["version"] == "1"
    assert item["app_id"] == "fakeapp"
    assert item["reference_count"] == 2  # t2 + 他人任务
    assert item["versions_in_use"] == ["0", "1"]
    assert item["version_mismatch"] is True  # 存量任务存在与当前版本不一致的记录

    # 重新保存 t2 → 版本迁移到当前契约，失配消除
    service.update_task(user, t2["id"], _task_data(name="第二个任务"))
    item = {entry["full_id"]: entry for entry in service.list_definitions()}[
        FAKE_ACTION["full_id"]
    ]
    assert item["reference_count"] == 2
    assert item["versions_in_use"] == ["1"]
    assert item["version_mismatch"] is False

    # 未被引用的动作也出现在定义清单（引用计数 0、无失配）
    empty = {entry["full_id"]: entry for entry in service.list_definitions()}
    assert empty[FAKE_ACTION["full_id"]]["reference_count"] == 2


def test_calendar_planned_events_follow_schedule_enabled(business_db, fake_registry):
    """日历计划事件来源改为 job_schedules：停用计划后计划事件消失，历史保留。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    planned = datetime.now(timezone.utc) - timedelta(days=1)
    with sessions() as session:
        session.add(
            Run(
                id="run-hist",
                task_id=created["id"],
                owner_id="u-1",
                owner_name="王东",
                task_name=created["name"],
                action_id=FAKE_ACTION["full_id"],
                planned_at=planned,
                status="success",
                trigger_type="schedule",
                created_at=planned,
                updated_at=planned,
            )
        )

    window_start = datetime.now(timezone.utc) - timedelta(days=3)
    window_end = datetime.now(timezone.utc) + timedelta(days=3)

    before = service.calendar_events(window_start, window_end)["events"]
    planned_before = [e for e in before if e["type"] == "planned"]
    assert planned_before
    assert all(e["task_id"] == created["id"] for e in before)

    service.pause_schedule(user, created["schedules"][0]["id"])
    after = service.calendar_events(window_start, window_end)["events"]
    assert not [e for e in after if e["type"] == "planned"]  # 计划事件消失
    history = [e for e in after if e["type"] == "run"]
    assert len(history) == 1  # runs 历史不受计划启停影响


# ---------- 日程聚合与生命周期 ----------


def test_calendar_events_mixes_planned_and_history(business_db, fake_registry):
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    planned = datetime.now(timezone.utc) - timedelta(days=1)
    with sessions() as session:
        from src.apps.scheduled_task.backend.models import Run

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
                trigger_type="schedule",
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
    assert history[0]["trigger_type"] == "schedule"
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
    # 软删除作业的计划也退出调度视图
    assert service.list_schedules(user) == []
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
    _seed_dispatched_run("run-4", created, planned=planned)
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
    assert {
        "app_scheduled_task_tasks",
        "app_scheduled_task_job_schedules",
        "app_scheduled_task_runs",
        "app_scheduled_task_scheduler_health",
        "app_scheduled_task_job_audit_logs",
    } <= tables
    engine.dispose()


# ---------- 平台注册表（真实 manifest） ----------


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
    assert action["version"] == "1"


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
    assert (
        batch_status_projection("completed", {"cancelled": 1, "completed": 1}, "completed")
        == "stopped"
    )
    assert (
        batch_status_projection("completed", {"failed": 1, "completed": 1}, "completed") == "failed"
    )
    assert batch_status_projection("cancelled", {}, None) == "stopped"
    assert batch_status_projection("dispatching", {"dispatching": 2}, None) is None


def test_cron_dow_seven_syntaxes():
    """dow 的 7（周日）在值位置全部规范化；步长位置与混合端点保持报错。"""
    from src.apps.scheduled_task.backend.cronutil import CronError, parse

    assert sorted(parse("0 2 * * 7")["dow"]) == [0]
    assert sorted(parse("0 2 * * 7/2")["dow"]) == [0, 2, 4, 6]
    assert sorted(parse("0 2 * * 1-7")["dow"]) == [0, 1, 2, 3, 4, 5, 6]
    assert sorted(parse("0 2 * * 0-7")["dow"]) == [0, 1, 2, 3, 4, 5, 6]
    assert sorted(parse("0 2 * * 1,3,7")["dow"]) == [0, 1, 3]
    assert sorted(parse("0 2 * * 7-7")["dow"]) == [0]
    assert sorted(parse("30 4 * * */7")["dow"]) == [0]
    with pytest.raises(CronError):
        parse("30 4 * * 5-7/2")  # 范围+步长混合端点：celery 语义无法表达，保持报错


def test_last_before_finds_nearest_slot():
    """反向查找最近槽位：高频表达式回看命中，低频超窗返回 None。"""
    from datetime import datetime

    from src.apps.scheduled_task.backend.cronutil import last_before

    assert last_before("*/2 * * * *", datetime(2026, 11, 23, 2, 30)) == datetime(2026, 11, 23, 2, 28)
    assert last_before("0 * * * *", datetime(2026, 11, 23, 2, 30)) == datetime(2026, 11, 23, 2, 0)
    # 周一 04:30 距周二 06:00 为 25.5 小时，超过 1500 分钟回看窗口 → 放弃补发
    assert last_before("30 4 * * 1", datetime(2026, 11, 24, 6, 0)) is None


def test_fire_schedule_slot_not_absorbed_by_manual_run(business_db, fake_registry):
    """回归：manual run 不再参与槽位幂等——同分钟的定时槽位照常派发。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    planned = _aware_value(_main_schedule_of(created["id"]).next_fire_at)
    with sessions() as session:
        session.add(
            Run(
                id="manual-1",
                task_id=created["id"],
                owner_id="u-1",
                owner_name="王东",
                task_name=created["name"],
                action_id=FAKE_ACTION["full_id"],
                # 手动触发 planned_at 带秒（与定时槽位整分不同值，绕开
                # (task_id, planned_at) 唯一约束——真实场景正是如此）
                planned_at=planned + timedelta(seconds=37),
                status="dispatched",
                trigger_type="manual",
                created_at=planned + timedelta(seconds=37),
                updated_at=planned + timedelta(seconds=37),
            )
        )
    item = {
        "task_id": created["id"],
        "schedule_id": created["schedules"][0]["id"],
        "owner_id": "u-1",
        "owner_name": "王东",
        "task_name": created["name"],
        "action": FAKE_ACTION,
        "params": {"device_ids": ["dev-1"]},
        "planned_at": planned,
        "origin": {"scheduled_task_id": created["id"], "planned_stamp": "202611230200"},
        "trigger_type": "schedule",
    }
    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        service._fire(item)
        send_task.assert_called_once()  # 修复前：被 manual run 幂等吞掉，不投递
    with sessions() as session:
        statuses = [r.trigger_type for r in session.query(Run).all()]
        assert statuses.count("schedule") == 1


def test_sync_offline_action_run_settles_failed_after_grace(business_db, fake_registry, monkeypatch):
    """动作下线（注册表摘除）的 dispatched run：缺失超时后兜底判 failed。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    created = service.create_task(user, _task_data())
    planned = datetime.now(timezone.utc) - timedelta(minutes=11)
    _seed_dispatched_run("run-offline", created, planned=planned)
    # 任务建好之后再摘除动作（create_task 自身校验动作存在）
    monkeypatch.setattr(service, "_registry", lambda: {})

    assert service.sync_runs()["updated"] == 1
    with sessions() as session:
        run = session.get(Run, "run-offline")
        assert run.status == "failed"
        assert "兜底" in run.error


def test_sync_settlement_error_does_not_poison_tick(business_db, fake_registry):
    """畸形结算结构只作废该条 run：同 tick 内其余 run 照常结算。"""
    from src.apps.scheduled_task.backend import service
    from src.apps.scheduled_task.backend.models import Run
    from src.apps.scheduled_task.backend.repository import sessions

    user = FakeUser()
    bad = service.create_task(user, _task_data(name="畸形结算任务"))
    good = service.create_task(user, _task_data(name="正常任务"))
    planned = datetime.now(timezone.utc)
    _seed_dispatched_run("run-bad", bad, planned=planned)
    _seed_dispatched_run("run-good", good, planned=planned)
    # 畸形：started_at 为字符串（_aware 遇到不可解析形状应被 per-target try 捕获）
    fake_registry["status_results"].extend(
        [
            {"status": "success", "started_at": "not-a-datetime", "finished_at": None},
            {"status": "success", "error": None},
        ]
    )

    result = service.sync_runs()  # 修复前：AttributeError 冒出毒化整个 tick
    assert result["updated"] >= 1
    with sessions() as session:
        good_run = session.get(Run, "run-good")
        assert good_run.status == "success"


def test_admin_update_preserves_task_owner(business_db, fake_registry):
    """管理员代编辑他人任务时，保留原任务的 owner_id/owner_name，审计记管理员。"""
    from src.apps.scheduled_task.backend import service

    owner = FakeUser("u-1", "王东")
    admin = FakeUser("admin-1", "管理员", role="admin")
    created = service.create_task(owner, _task_data(name="原任务"))

    updated = service.update_task(admin, created["id"], _task_data(name="管理员代改"))
    assert updated["name"] == "管理员代改"
    assert updated["owner_id"] == "u-1"
    assert updated["owner_name"] == "王东"
    audit = service.task_audit(admin, created["id"])
    assert audit[0]["action"] == "update"
    assert audit[0]["actor_id"] == "admin-1"


def test_admin_can_manage_other_user_schedule(business_db, fake_registry):
    """管理员可代为启停/修改他人调度计划；非属主普通用户仍返回 404。"""
    from fastapi import HTTPException
    from src.apps.scheduled_task.backend import service

    owner = FakeUser("u-1", "王东")
    other = FakeUser("u-2", "李静")
    admin = FakeUser("admin-1", "管理员", role="admin")
    created = service.create_task(owner, _task_data())
    schedule_id = created["schedules"][0]["id"]

    with pytest.raises(HTTPException) as exc_info:
        service.pause_schedule(other, schedule_id)
    assert exc_info.value.status_code == 404

    paused = service.pause_schedule(admin, schedule_id)
    assert paused["enabled"] is False
    resumed = service.resume_schedule(admin, schedule_id)
    assert resumed["enabled"] is True
    patched = service.update_schedule(admin, schedule_id, {"misfire_policy": "skip"})
    assert patched["misfire_policy"] == "skip"


def test_dispatch_due_authorizes_outside_db_transaction_and_deduplicates(
    business_db, fake_registry, monkeypatch
):
    """dispatch_due 事务外做 owner HTTP 鉴权，且同 owner 多到期任务去重只鉴权一次。"""
    from contextlib import contextmanager
    from src.apps.scheduled_task.backend import service

    owner = FakeUser("u-1", "王东")
    t1 = service.create_task(owner, _task_data(name="任务 A"))
    t2 = service.create_task(owner, _task_data(name="任务 B"))
    _due(t1["id"])
    _due(t2["id"])

    in_tx = {"depth": 0}
    real_sessions = service.sessions

    @contextmanager
    def tracked_sessions():
        in_tx["depth"] += 1
        try:
            with real_sessions() as s:
                yield s
        finally:
            in_tx["depth"] -= 1

    auth_calls: list[tuple[str, int]] = []

    def fake_auth(owner_id: str, app_id: str):
        auth_calls.append((owner_id, in_tx["depth"]))

    monkeypatch.setattr(service, "sessions", tracked_sessions)
    monkeypatch.setattr(service, "authorize_worker", fake_auth)

    with patch("src.core.celery_tasks.celery_app.celery.send_task") as send_task:
        result = service.dispatch_due()

    assert result["fired"] == 2
    assert send_task.call_count == 2
    assert auth_calls == [("u-1", 0)]  # 去重只调一次，且不在任何 DB 事务内


def test_list_schedules_includes_concurrency_and_failure_count(business_db, fake_registry):
    """调度计划列表携带作业级 concurrency_policy 与 consecutive_failures。"""
    from src.apps.scheduled_task.backend import service

    user = FakeUser("u-1", "王东")
    service.create_task(user, _task_data(concurrency_policy="allow"))
    plans = service.list_schedules(user)
    assert len(plans) == 1
    assert plans[0]["concurrency_policy"] == "allow"
    assert plans[0]["consecutive_failures"] == 0
