"""An online patrol batch, described by the fact model of an offline patrol job.

Online and offline patrols end in one result page and one Word template. The
offline side builds its facts from the job's periods; this builds the same
model from the batch's device runs, and marks it online so the shared text says
how the data was collected.
"""

from __future__ import annotations

from copy import deepcopy
from typing import Any

BATCH_PREFIXES = ("patrol-batch-", "patrol-current-offline-")


def is_batch(identifier: Any) -> bool:
    text = str(identifier or "")
    return text.startswith(BATCH_PREFIXES)


def batch_snapshot_run_ids(batch_id: str) -> list[str]:
    """Resolve all PatrolRun IDs belonging to an online/attested batch without recomputing summary."""
    from src.infrastructure.db.models import (
        PatrolBatchDeviceRecord,
        PatrolBatchRecord,
        PatrolRun,
        WorkflowStepRecord,
    )
    from src.infrastructure.db.postgres import get_db_session

    with get_db_session() as db:
        batch = db.get(PatrolBatchRecord, batch_id)
        if batch is None:
            return []
        targets = (
            db.query(PatrolBatchDeviceRecord)
            .filter(PatrolBatchDeviceRecord.patrol_batch_id == batch_id)
            .all()
        )
        run_ids: set[str] = set()
        candidate_direct = [
            f"patrol-{t.celery_task_id}" for t in targets if getattr(t, "celery_task_id", None)
        ]
        if candidate_direct:
            for (rid,) in (
                db.query(PatrolRun.id).filter(PatrolRun.id.in_(candidate_direct)).all()
            ):
                run_ids.add(str(rid))
        wf_ids = [str(t.workflow_run_id) for t in targets if getattr(t, "workflow_run_id", None)]
        if wf_ids:
            for (result,) in (
                db.query(WorkflowStepRecord.result)
                .filter(
                    WorkflowStepRecord.run_id.in_(wf_ids),
                    WorkflowStepRecord.skill_name == "device-patrol",
                )
                .all()
            ):
                rid = str((result or {}).get("snapshot_run_id") or "").strip()
                if rid:
                    run_ids.add(rid)
        return sorted(run_ids)


def _capture_window(batch_id: str, summary: dict[str, Any]) -> dict[str, Any]:
    from src.infrastructure.db.models import PatrolBatchRecord
    from src.infrastructure.db.postgres import get_db_session

    with get_db_session() as db:
        batch = db.get(PatrolBatchRecord, batch_id)
        started = (batch.dispatch_started_at or batch.created_at) if batch is not None else None
        ended = (batch.dispatch_completed_at or batch.report_completed_at) if batch is not None else None
    finished = [str(run.get("completed_at")) for run in summary.get("runs") or [] if run.get("completed_at")]
    return {
        "started_at": started.isoformat() if started is not None else None,
        "completed_at": max(finished) if finished else (ended.isoformat() if ended is not None else None),
    }


def _enrich_online_report_and_source(
    batch_id: str,
    report: dict[str, Any],
    summary: dict[str, Any],
) -> None:
    """Populate observations, periods, and CLI raw_text so online batches match offline report_service."""
    from src.core.patrol.report_drafting import digest, encoded
    from src.infrastructure.db.models import CommandSnapshot, StateObservationRecord
    from src.infrastructure.db.postgres import get_db_session
    from src.platform.evidence.offline_jobs import OfflinePatrolJobService

    run_ids = sorted(
        {
            str(run.get("snapshot_run_id") or run.get("run_id") or "")
            for run in summary.get("runs") or []
        }
        - {""}
    )
    if not run_ids:
        run_ids = batch_snapshot_run_ids(batch_id)

    window = summary.get("capture_window") or {}
    summary.setdefault(
        "periods",
        [
            {
                "role": "current",
                "patrol_run_id": rid,
                "observed_at": window.get("completed_at") or window.get("started_at"),
            }
            for rid in run_ids
        ],
    )

    items = report.setdefault("structured_event_evidence", {}).setdefault("items", [])
    for item in list(items):
        represented = (item.get("event") or {}).get("event_id")
        for event in summary.get("events") or []:
            change_id = event.get("source_change_id") or (event.get("evidence_chain") or {}).get(
                "change_id"
            )
            event_id = event.get("id") or event.get("event_id")
            if change_id and change_id == item.get("change_id") and event_id != represented:
                extra = deepcopy(item)
                extra["event"] = {
                    **event,
                    "event_id": event_id,
                    "event_label": event.get("event_type"),
                }
                items.append(extra)

    with get_db_session() as db:
        observations = (
            [
                row.to_dict()
                for row in db.query(StateObservationRecord)
                .filter(StateObservationRecord.run_id.in_(run_ids))
                .all()
            ]
            if run_ids
            else []
        )
        summary["observations"] = observations
        report["source_observations_digest"] = digest(sorted(observations, key=encoded))

        snapshot_ids: set[str] = {
            str(f["snapshot_id"])
            for f in summary.get("current_findings") or []
            if f.get("snapshot_id")
        }
        trend_ids = {
            t.get("observation_id")
            for t in (report.get("numeric_trends") or {}).get("items", [])
        }
        trend_observations = {
            o.get("id"): o for o in observations if o.get("id") in trend_ids
        }
        snapshot_ids.update(
            str(o["snapshot_id"])
            for o in trend_observations.values()
            if o.get("snapshot_id")
        )
        comparisons = list(items) + list(
            (report.get("unstructured_comparison") or {}).get("items") or []
        )
        for item in comparisons:
            for side in ("baseline", "current"):
                evidence = item.get(side) or item.get(side + "_evidence") or {}
                if evidence.get("snapshot_id"):
                    snapshot_ids.add(str(evidence["snapshot_id"]))

        snapshot_rows = (
            db.query(CommandSnapshot).filter(CommandSnapshot.id.in_(snapshot_ids)).all()
            if snapshot_ids
            else []
        )
        snapshots = {
            s.id: OfflinePatrolJobService._snapshot_comparison_evidence(s)
            for s in snapshot_rows
        }

    # Backfill baseline/current raw_text into comparison items.
    for item in comparisons:
        for side in ("baseline", "current"):
            evidence = item.get(side) or item.get(side + "_evidence")
            if isinstance(evidence, dict) and evidence.get("snapshot_id") in snapshots:
                snap = snapshots[evidence["snapshot_id"]]
                for field in ("raw_text", "observed_at", "command", "device_name", "snapshot_id"):
                    if evidence.get(field) is None and snap.get(field) is not None:
                        evidence[field] = snap[field]

    seen = {
        (
            i.get("device_id"),
            i.get("entity_key"),
            i.get("field"),
            (i.get("current") or {}).get("snapshot_id"),
        )
        for i in items
        if (i.get("event") or {}).get("event_id")
    }
    for f in summary.get("current_findings") or []:
        key = (f.get("device_id"), f.get("entity_key"), f.get("field"), f.get("snapshot_id"))
        if key in seen and not f.get("health_assessment"):
            continue
        current = dict(snapshots.get(f.get("snapshot_id")) or {})
        current["value"] = f.get("value")
        items.append(
            {
                "current_finding": True,
                "health_assessment": f.get("health_assessment"),
                "finding_id": f.get("observation_id"),
                "device_id": f.get("device_id"),
                "device_name": f.get("device_name"),
                "command": current.get("command") or f.get("command"),
                "entity_type": f.get("entity_type"),
                "entity_key": f.get("entity_key"),
                "field": f.get("field"),
                "current": current,
                "baseline": {},
                "event": {"event_label": "当前异常（不要求本期新增事件）"},
            }
        )
        seen.add(key)

    represented_observations = {
        (item.get("current") or {}).get("observation_id") or item.get("finding_id")
        for item in items
    }
    for trend in (report.get("numeric_trends") or {}).get("items", []):
        observation_id = trend.get("observation_id")
        observation = trend_observations.get(observation_id)
        if not observation or observation_id in represented_observations:
            continue
        snapshot_id = observation.get("snapshot_id")
        current = dict(snapshots.get(snapshot_id) or {})
        current.update(value=observation.get("value"), observation_id=observation_id)
        items.append(
            {
                "numeric_trend": True,
                "trend_explanation": trend.get("explanation"),
                "finding_id": observation_id,
                "device_id": observation.get("device_id"),
                "device_name": observation.get("device_name"),
                "command": current.get("command"),
                "entity_key": observation.get("entity_key"),
                "entity_type": observation.get("entity_type"),
                "field": observation.get("field"),
                "current": current,
                "baseline": {},
            }
        )


def _build(batch_id: str, *, include_evidence: bool = False) -> tuple[dict[str, Any], dict[str, Any]]:
    from src.apps.inspection.backend import batch_api
    from src.core.patrol.leadership_report import build_leadership_report

    runs = batch_api._list_patrol_batch_runs(batch_id)
    if not runs and not batch_api._patrol_batch_manifest_exists(batch_id):
        raise KeyError(batch_id)
    summary = batch_api._build_patrol_batch_summary(batch_id, runs)
    summary["collection_mode"] = "online"
    summary["capture_window"] = _capture_window(batch_id, summary)
    report = build_leadership_report(batch_id, summary, issuer="网络运维中心", recipient="项目建设单位")
    if include_evidence:
        _enrich_online_report_and_source(batch_id, report, summary)
    return report, summary


def batch_report_context(batch_id: str, *, owner_id: Any = None, is_admin: bool = False) -> tuple[dict, dict]:
    """``(report, source)`` for an online batch, as ``report_context`` returns them for an offline job."""

    report, summary = _build(batch_id, include_evidence=True)
    if (report.get("assessment") or {}).get("code") == "in_progress":
        raise ValueError("巡检完成后才能生成报告")
    return report, summary


def batch_result_summary(batch_id: str) -> dict[str, Any]:
    """The model the result page shows; a running batch is shown as running, not refused."""

    return _build(batch_id, include_evidence=False)[0]


def batch_comparison_evidence(batch_id: str, change_id: str) -> dict[str, Any]:
    """Baseline and current CLI of one change found in the batch's runs (direct DB lookup)."""

    from src.infrastructure.db.models import NetworkChangeRecord
    from src.infrastructure.db.postgres import get_db_session
    from src.platform.evidence.offline_jobs import OfflinePatrolJobService

    run_ids = batch_snapshot_run_ids(batch_id)
    if not run_ids:
        raise KeyError(f"batch not found or has no runs: {batch_id}")
    with get_db_session() as db:
        row = (
            db.query(NetworkChangeRecord)
            .filter(
                NetworkChangeRecord.id == change_id,
                NetworkChangeRecord.run_id.in_(run_ids),
            )
            .first()
        )
        if row is None:
            raise KeyError(f"change not found: {change_id}")
        change_dict = row.to_dict()
    return OfflinePatrolJobService._comparison_evidence_for_change(change_dict)


__all__ = [
    "batch_comparison_evidence",
    "batch_report_context",
    "batch_result_summary",
    "batch_snapshot_run_ids",
    "is_batch",
]
