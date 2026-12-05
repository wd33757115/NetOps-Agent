"""Normalize structured parser output into stable field-level observations."""

from __future__ import annotations

import hashlib
import ipaddress
import json
import uuid
from dataclasses import replace
from typing import Any

from src.common.config import get_settings
from src.core.check_items.adapter_projection import (
    project_adapter_batches_to_observations,
)
from src.core.check_items.catalog import (
    CheckItemCatalogRepository,
    CheckItemDefinition,
)
from src.core.check_items.command_adapter import (
    CommandAdapterError,
    ObservationBatch,
    execute_adapter,
    is_direct_projection_adapter,
)
from src.core.observation.semantic_projection import SemanticProjectionError
from src.core.parser.key_contract import EntityKeyError
from src.core.parser.repository import ParserTemplateRepository
from src.core.patrol.command_splitter import canonicalize_command
from src.core.state.domain import StateObservation
from src.core.state.repository import StateRepository


class ObservationContractVersionError(ValueError):
    """Raised when replay cannot resolve the immutable contract version."""


class LegacyObservationRuntimeRetiredError(ValueError):
    """Raised when production attempts to use the retired V1 semantic bridge."""




def _adapter_record_sets(structured: Any) -> dict[str, list[dict[str, Any]]]:
    if isinstance(structured, dict) and isinstance(
        structured.get("record_sets"), dict
    ):
        return {
            str(name): _records(rows)
            for name, rows in structured["record_sets"].items()
        }
    if isinstance(structured, dict):
        candidate_sets = {
            str(name): _records(rows)
            for name, rows in structured.items()
            if isinstance(rows, list)
        }
        if candidate_sets:
            return candidate_sets
    return {"default": _records(structured)}




def _adapter_projection(
    snapshot: dict[str, Any],
    *,
    mode: str,
    source: str,
    dataset_id: str | None,
) -> tuple[list[StateObservation], tuple[ObservationBatch, ...]] | None:
    version_id = str(snapshot.get("implementation_version_id") or "").strip()
    if not version_id:
        return None
    context = CheckItemCatalogRepository().get_implementation_version_context(
        version_id
    )
    if context is None:
        return None
    implementation, check_items = context
    if not implementation.adapter_spec:
        return None
    parser_id = str(
        dict(implementation.adapter_spec.get("parser") or {}).get("template_id")
        or ""
    ).strip()
    snapshot_parser_id = str(snapshot.get("parser_template_id") or "").strip()
    if parser_id != snapshot_parser_id:
        raise SemanticProjectionError(
            "command adapter Parser binding does not match the snapshot Parser version"
        )

    items_by_id = {item.id: item for item in check_items}
    direct_projection = is_direct_projection_adapter(implementation.adapter_spec)
    if not direct_projection:
        raise LegacyObservationRuntimeRetiredError("旧语义投影已退役，请使用检查项 V2 命令适配器")
    batches = execute_adapter(
        implementation.adapter_spec,
        record_sets=_adapter_record_sets(snapshot.get("structured_json")),
        check_items={
            item.id: {
                "version_id": item.version_id,
                "canonical_contract": item.canonical_contract,
            }
            for item in check_items
        },
        device_id=str(snapshot.get("inventory_device_id") or snapshot["device_id"]),
        adapter_version_id=implementation.version_id,
        evidence={
            "snapshot_id": snapshot.get("id"),
            "parser_template_id": snapshot.get("parser_template_id"),
            "raw_text_hash": snapshot.get("raw_text_hash"),
            "canonical_command": snapshot.get("canonical_command"),
        },
        observed_at=snapshot.get("observed_at"),
        require_pinned_check_item_versions=direct_projection,
    )
    if direct_projection:
        observations = project_adapter_batches_to_observations(
            batches,
            check_items=items_by_id,
            snapshot=snapshot,
            mode=mode,
            source=source,
            dataset_id=dataset_id,
            command_adapter_id=implementation.id,
            command_adapter_version_id=implementation.version_id,
        )
        return _reconcile_snapshot_observations(observations), batches

def _records(value: Any) -> list[dict[str, Any]]:
    if value is None:
        return []
    if isinstance(value, dict):
        return [value]
    if isinstance(value, list):
        return [item for item in value if isinstance(item, dict)]
    return [{"value": value}]


def _digest(parts: list[Any]) -> str:
    encoded = json.dumps(
        parts,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        default=str,
    )
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()






def _reconcile_snapshot_observations(
    observations: list[StateObservation],
) -> list[StateObservation]:
    """Deduplicate one canonical fact and reject ambiguous same-snapshot values."""

    by_state_key: dict[str, StateObservation] = {}
    by_observation_id: dict[str, StateObservation] = {}
    for observation in observations:
        existing = by_state_key.get(observation.state_key)
        if (
            existing is not None
            and existing.observation_id != observation.observation_id
        ):
            raise SemanticProjectionError(
                "one snapshot produced conflicting canonical values for "
                f"{observation.observation_type or observation.field_name} "
                f"at entity {observation.entity_key}"
            )
        by_state_key[observation.state_key] = observation
        by_observation_id.setdefault(
            observation.observation_id,
            observation,
        )
    # Preserve the contract/record traversal order.  Reconciliation must not
    # silently reorder fields consumed by reports or downstream integrations.
    return list(by_observation_id.values())


def _raw_hash_observations(
    snapshot: dict[str, Any],
    *,
    mode: str,
    source: str,
    dataset_id: str | None,
    parser_failure_text_comparison: bool,
) -> list[StateObservation]:
    raw_hash = str(snapshot.get("raw_text_hash") or "").strip()
    if not raw_hash:
        return []
    metadata_json = dict(snapshot.get("metadata_json") or {})
    external_device_id = str(snapshot["device_id"])
    state_device_id = str(snapshot.get("inventory_device_id") or external_device_id)
    entity_type = "raw_command_output"
    entity_key = json.dumps(
        [canonicalize_command(snapshot["canonical_command"])],
        ensure_ascii=False,
        separators=(",", ":"),
    )
    observation_type = "raw.command.hash"
    state_key = _digest([state_device_id, entity_type, entity_key, observation_type, ""])
    observation_key = _digest(
        [snapshot["id"], state_device_id, entity_type, entity_key, "raw_text_hash", "", raw_hash]
    )
    observation_id = str(uuid.uuid5(uuid.NAMESPACE_URL, observation_key))
    execution_item_id = str(snapshot.get("execution_item_id") or "")
    command_ordinal = int(metadata_json.get("command_ordinal") or 0)
    fact_order_key = f"{command_ordinal:020d}|{execution_item_id}|{observation_id}"
    return [
        StateObservation(
            observation_id=observation_id,
            idempotency_key=observation_key,
            state_key=state_key,
            run_id=snapshot["run_id"],
            snapshot_id=snapshot["id"],
            dataset_id=dataset_id,
            mode=mode,
            source=source,
            source_type=str(snapshot.get("source_type") or "cli"),
            evidence_id=snapshot.get("evidence_id"),
            schema_id=snapshot.get("schema_id") or snapshot.get("parser_template_id"),
            device_id=state_device_id,
            vendor=snapshot.get("vendor"),
            model=snapshot.get("model"),
            canonical_command=snapshot["canonical_command"],
            entity_type=entity_type,
            entity_key=entity_key,
            field_name="raw_text_hash",
            observation_type=observation_type,
            semantic_type="sha256",
            unit=None,
            dimensions={},
            dimension_signature="",
            value=raw_hash,
            value_text=raw_hash,
            value_number=None,
            value_type="string",
            observation_kind="state",
            observed_at=str(snapshot["observed_at"]),
            parser_template_id=snapshot.get("parser_template_id"),
            parser_version=snapshot.get("parser_version"),
            contract_version=None,
            execution_item_id=execution_item_id,
            fact_order_key=fact_order_key,
            confidence=1.0,
            metadata={
                "canonical_command": snapshot["canonical_command"],
                "primary_keys": [],
                "source_entity_type": entity_type,
                "source_entity_key": entity_key,
                "canonical_entity_type": entity_type,
                "entity_identity_fields": [],
                "canonical_identity": None,
                "evidence_id": snapshot.get("evidence_id"),
                "source_type": str(snapshot.get("source_type") or "cli"),
                "external_device_id": external_device_id,
                "inventory_device_id": snapshot.get("inventory_device_id"),
                "execution_item_id": snapshot.get("execution_item_id"),
                "collection_item_id": metadata_json.get("collection_item_id"),
                "command_ordinal": metadata_json.get("command_ordinal"),
                "historical_backfill": bool(metadata_json.get("historical_backfill")),
                "backfill_job_id": metadata_json.get("backfill_job_id"),
                "identity_status": (
                    "inventory_bound" if snapshot.get("inventory_device_id") else "external_fallback"
                ),
                "observation_type": observation_type,
                "semantic_type": "sha256",
                "availability": "available",
                "parser_contract_version": snapshot.get("contract_version"),
                "unstructured_comparison": {
                    "profile": metadata_json.get("comparison_profile"),
                    "profile_version": metadata_json.get("comparison_profile_version"),
                },
                "parser_failure_text_comparison": parser_failure_text_comparison,
                "dimensions": {},
            },
        )
    ]


def observations_from_snapshot(
    snapshot: dict[str, Any],
    *,
    mode: str,
    source: str,
    dataset_id: str | None,
    observation_contract_version: int | None = None,
    _contract_override: dict[str, Any] | None = None,
    _record_set_name: str | None = None,
) -> list[StateObservation]:
    del observation_contract_version, _record_set_name
    metadata_json = dict(snapshot.get("metadata_json") or {})
    parse_status = str(snapshot.get("parse_status") or "")
    parser_failure_text_comparison = parse_status in {"template_missing", "parse_failed"}
    raw_text_comparison = (
        metadata_json.get("handling") == "raw_hash_diff"
        or parser_failure_text_comparison
    )
    if raw_text_comparison:
        return _raw_hash_observations(
            snapshot,
            mode=mode,
            source=source,
            dataset_id=dataset_id,
            parser_failure_text_comparison=parser_failure_text_comparison,
        )
    if snapshot.get("structured_json") is None:
        return []
    if _contract_override is not None:
        raise LegacyObservationRuntimeRetiredError(
            "V1 ObservationContract 运行时已彻底退役，请使用 command-adapter/v2"
        )
    adapter_projection = _adapter_projection(
        snapshot,
        mode=mode,
        source=source,
        dataset_id=dataset_id,
    )
    if adapter_projection is not None:
        return adapter_projection[0]
    raise LegacyObservationRuntimeRetiredError(
        "缺少检查项 command-adapter/v2 命令适配器，无法生成标准数据"
    )

def _build_snapshot_normalization(
    repository: StateRepository,
    snapshot_id: str,
    *,
    update_current_state: bool | None,
    include_observations: bool = True,
) -> tuple[dict[str, Any], list[StateObservation], bool]:
    context = repository.get_snapshot_context(snapshot_id)
    if context is None:
        raise ValueError(f"snapshot not found: {snapshot_id}")
    mode = str(context["mode"])
    should_update_current = (
        mode == "production" if update_current_state is None else update_current_state
    )
    if mode == "parser_validation" and should_update_current:
        raise ValueError("parser_validation snapshots cannot update CurrentState")
    snapshot = context["snapshot"]
    metadata_json = dict(snapshot.get("metadata_json") or {})
    parse_status = str(
        snapshot.get("parse_status")
        or ("parsed" if snapshot.get("structured_json") is not None else "parse_failed")
    )
    parser_failure_text_comparison = parse_status in {
        "template_missing",
        "parse_failed",
    }
    gated = {
        "identity_unknown": ("blocked", "blocked_by_identity", "blocked_by_identity"),
        "ignored": ("skipped", "ignored_by_policy", "ignored"),
        "not_applicable": ("skipped", "not_applicable", "not_applicable"),
        "empty_unverified": ("blocked", "empty_unverified", "blocked_by_output"),
        "command_error": ("blocked", "command_error", "blocked_by_output"),
        "truncated": ("blocked", "truncated", "blocked_by_output"),
        "paged": ("blocked", "paged", "blocked_by_output"),
    }.get(parse_status)
    if gated is not None:
        normalization_status, reason, fact_status = gated
        return (
            {
                "success": True,
                "snapshot_id": snapshot_id,
                "mode": mode,
                "parse_status": parse_status,
                "normalization_status": normalization_status,
                "fact_status": fact_status,
                "failure_code": reason,
                "no_observation_reason": reason,
                "observation_count": 0,
                "created_count": 0,
                "current_state_updates": 0,
                "updated_current_state": False,
                "observations": [],
            },
            [],
            False,
        )
    if parser_failure_text_comparison:
        observations = observations_from_snapshot(
            snapshot,
            mode=mode,
            source=str(context["source"]),
            dataset_id=context["dataset_id"],
        )
        return (
            {
                # The normalizer successfully classified this as a data-quality
                # result.  It is not an observation success and must not update
                # CurrentState, but callers must be able to distinguish that
                # controlled outcome from a normalization crash.
                "success": True,
                "snapshot_id": snapshot_id,
                "mode": mode,
                "parse_status": parse_status,
                "normalization_status": "blocked",
                "fact_status": "blocked_by_parser",
                "failure_code": parse_status,
                "error": (
                    "Parser is unavailable; raw CLI text is retained for "
                    "text comparison only"
                ),
                "no_observation_reason": "blocked_by_parser",
                "comparison_mode": "raw_text_only",
                "observation_count": len(observations),
                "created_count": 0,
                "current_state_updates": 0,
                "updated_current_state": False,
                "observations": [item.to_dict() for item in observations] if include_observations else [],
            },
            observations,
            False,
        )
    if parse_status == "parse_empty" and not snapshot.get(
        "implementation_version_id"
    ):
        return (
            {
                "success": True,
                "snapshot_id": snapshot_id,
                "mode": mode,
                "parse_status": parse_status,
                "normalization_status": "empty",
                "fact_status": "empty",
                "no_observation_reason": "legitimate_empty",
                "observation_count": 0,
                "created_count": 0,
                "current_state_updates": 0,
                "updated_current_state": should_update_current,
                "observations": [],
            },
            [],
            should_update_current,
        )
    # ``raw_hashed`` snapshots intentionally have no Parser payload.  Their
    # immutable CommandSnapshot digest is projected into the text-diff
    # observation below; requiring structured JSON here would discard the
    # configured non-structured path.
    if (
        snapshot.get("structured_json") is None
        and not (
            metadata_json.get("handling") == "raw_hash_diff"
            or parse_status == "raw_hashed"
        )
    ):
        return (
            {
                "success": False,
                "snapshot_id": snapshot_id,
                "mode": mode,
                "parse_status": parse_status,
                "normalization_status": "failed",
                "fact_status": "normalization_failed",
                "failure_code": "structured_payload_missing",
                "error": "parsed snapshot has no structured payload",
                "no_observation_reason": "normalization_failed",
                "observation_count": 0,
                "created_count": 0,
                "current_state_updates": 0,
            },
            [],
            should_update_current,
        )
    try:
        adapter_projection = _adapter_projection(
            context["snapshot"],
            mode=mode,
            source=str(context["source"]),
            dataset_id=context["dataset_id"],
        )
        if adapter_projection is None:
            observations = observations_from_snapshot(
                context["snapshot"],
                mode=mode,
                source=str(context["source"]),
                dataset_id=context["dataset_id"],
            )
            batches: tuple[ObservationBatch, ...] = ()
        else:
            observations, batches = adapter_projection
    except (
        CommandAdapterError,
        EntityKeyError,
        LegacyObservationRuntimeRetiredError,
        ObservationContractVersionError,
        SemanticProjectionError,
    ) as exc:
        failure_code = (
            "legacy_runtime_retired"
            if isinstance(exc, LegacyObservationRuntimeRetiredError)
            else
            "contract_version_unavailable"
            if isinstance(exc, ObservationContractVersionError)
            else "adapter_mapping_invalid"
            if isinstance(exc, CommandAdapterError)
            else "semantic_projection_invalid"
            if isinstance(exc, SemanticProjectionError)
            else "entity_key_invalid"
        )
        return (
            {
                "success": False,
                "snapshot_id": snapshot_id,
                "error": str(exc),
                "failure_code": failure_code,
                "normalization_status": "failed",
                "fact_status": "blocked_by_contract",
                "no_observation_reason": "blocked_by_contract",
                "observation_count": 0,
                "created_count": 0,
                "current_state_updates": 0,
            },
            [],
            should_update_current,
        )
    batch_rows = [batch.to_dict() for batch in batches]
    quality_statuses = {batch.quality_status for batch in batches}
    if batches and not observations:
        if quality_statuses == {"not_applicable"}:
            normalization_status = "skipped"
            fact_status = "not_applicable"
            no_observation_reason = "not_applicable"
            success = True
        elif quality_statuses <= {"valid_empty"}:
            normalization_status = "empty"
            fact_status = "empty"
            no_observation_reason = "legitimate_empty"
            success = True
        else:
            normalization_status = "failed"
            fact_status = "blocked_by_contract"
            no_observation_reason = "adapter_output_unavailable"
            success = False
        return (
            {
                "success": success,
                "snapshot_id": snapshot_id,
                "mode": mode,
                "parse_status": parse_status,
                "normalization_status": normalization_status,
                "fact_status": fact_status,
                "failure_code": (
                    None if success else "adapter_output_unavailable"
                ),
                "no_observation_reason": no_observation_reason,
                "observation_count": 0,
                "created_count": 0,
                "current_state_updates": 0,
                "updated_current_state": should_update_current and success,
                "observations": [],
                "observation_batches": batch_rows,
                "authoritative_for_deletion": bool(
                    batches and quality_statuses <= {"complete", "valid_empty"}
                ),
            },
            [],
            should_update_current and success,
        )
    normalization_status = "normalized" if observations else "empty"
    return (
        {
            "success": True,
            "snapshot_id": snapshot_id,
            "mode": mode,
            "parse_status": parse_status,
            "normalization_status": normalization_status,
            "fact_status": "ready" if observations else "empty",
            **({"no_observation_reason": "legitimate_empty"} if not observations else {}),
            "observation_count": len(observations),
            "created_count": 0,
            "current_state_updates": 0,
            "updated_current_state": should_update_current,
            "observations": [item.to_dict() for item in observations] if include_observations else [],
            "observation_batches": batch_rows,
            "partial": bool(
                batches
                and any(
                    batch.quality_status
                    not in {"complete", "valid_empty", "not_applicable"}
                    for batch in batches
                )
            ),
            "authoritative_for_deletion": bool(
                not batches
                or quality_statuses <= {"complete", "valid_empty"}
            ),
        },
        observations,
        should_update_current,
    )


def normalize_snapshot(
    snapshot_id: str,
    *,
    update_current_state: bool | None = None,
) -> dict[str, Any]:
    repository = StateRepository()
    result, observations, should_update_current = _build_snapshot_normalization(
        repository,
        snapshot_id,
        update_current_state=update_current_state,
    )
    context = repository.get_snapshot_context(snapshot_id)
    if context is not None:
        from src.core.patrol.repository import PatrolRepository

        PatrolRepository().update_collection_normalization_status(
            run_id=str(context["snapshot"]["run_id"]),
            snapshot_id=snapshot_id,
            normalization_status=str(result["normalization_status"]),
            fact_status=str(result["fact_status"]),
            failure_code=result.get("failure_code"),
            authoritative_for_deletion=(
                False
                if result.get("authoritative_for_deletion") is False
                else None
            ),
            metadata={
                "observation_batches": result.get("observation_batches") or [],
            }
            if "observation_batches" in result
            else None,
        )
    if observations:
        created, current_updates = repository.save_observations(
            observations,
            update_current_state=should_update_current,
        )
        result["created_count"] = created
        result["current_state_updates"] = current_updates
    if not result["success"]:
        return result
    return result


def normalize_run(
    run_id: str,
    *,
    update_current_state: bool | None = None,
    device_ids: list[str] | None = None,
    include_observations: bool = True,
) -> dict[str, Any]:
    repository = StateRepository()
    from src.core.patrol.repository import (
        AnalysisAttemptFencedError,
        AnalysisAttemptInProgressError,
        AnalysisLeaseHeartbeat,
        PatrolRepository,
    )

    snapshot_ids = (
        repository.list_run_snapshot_ids(run_id, device_ids=device_ids)
        if device_ids
        else repository.list_run_snapshot_ids(run_id)
    )
    input_revision_digest = _digest(["normalization-input-v1", run_id, sorted(snapshot_ids)])
    updates_run_status = not bool(device_ids)
    patrol_repository = PatrolRepository()
    attempt = patrol_repository.begin_analysis_attempt(
        run_id=run_id,
        stage="normalizing",
        scope={
            "device_ids": sorted({str(item) for item in device_ids or []}),
            "full_run": not bool(device_ids),
            "update_current_state": update_current_state,
            "input_revision_digest": input_revision_digest,
        },
        rule_bundle={"observation_contracts": "snapshot_bound"},
    )
    if attempt["reused"]:
        return {
            **dict(attempt["result"] or {}),
            "results": [],
            "reused_analysis_attempt": True,
        }
    if attempt["in_progress"]:
        raise AnalysisAttemptInProgressError(f"normalization already running for {run_id}")
    heartbeat = AnalysisLeaseHeartbeat(patrol_repository, attempt)

    if updates_run_status:
        try:
            patrol_repository.update_analysis_status(
                run_id,
                analysis_status="normalizing",
                baseline_eligible=False,
            )
        except ValueError:
            pass
    heartbeat.start()
    try:
        result = _normalize_run_impl(
            run_id,
            snapshot_ids=snapshot_ids,
            update_current_state=update_current_state,
            device_ids=device_ids,
            update_run_status=updates_run_status,
            heartbeat=heartbeat,
            include_observations=include_observations,
        )
        heartbeat.stop()
        patrol_repository.complete_analysis_attempt(
            str(attempt["attempt_id"]),
            attempt_number=int(attempt["attempt_number"]),
            owner_token=str(attempt["owner_token"]),
            result=result,
        )
        return result
    except Exception as exc:
        heartbeat.stop()
        try:
            patrol_repository.fail_analysis_attempt(
                str(attempt["attempt_id"]),
                attempt_number=int(attempt["attempt_number"]),
                owner_token=str(attempt["owner_token"]),
                error=str(exc),
            )
        except AnalysisAttemptFencedError:
            raise
        if updates_run_status:
            try:
                patrol_repository.update_analysis_status(
                    run_id,
                    analysis_status="failed",
                    baseline_eligible=False,
                    metadata={
                        "analysis_failure_stage": "normalizing",
                        "analysis_failure": str(exc),
                    },
                )
            except ValueError:
                pass
        raise


def _normalize_run_impl(
    run_id: str,
    *,
    snapshot_ids: list[str],
    update_current_state: bool | None,
    device_ids: list[str] | None,
    update_run_status: bool = True,
    heartbeat: Any | None = None,
    include_observations: bool = True,
) -> dict[str, Any]:
    repository = StateRepository()
    from src.core.patrol.repository import PatrolRepository

    results: list[dict[str, Any]] = []
    evidence_only_observations: list[StateObservation] = []
    current_state_observations: list[StateObservation] = []
    created = 0
    current_updates = 0
    patrol_repository = PatrolRepository()
    for index, snapshot_id in enumerate(snapshot_ids):
        if heartbeat is not None:
            heartbeat()
        snapshot_result, observations, update_current = _build_snapshot_normalization(
            repository,
            snapshot_id,
            update_current_state=update_current_state,
            include_observations=include_observations,
        )
        if not include_observations:
            snapshot_result.pop("observations", None)
        results.append(snapshot_result)
        update_status = getattr(
            patrol_repository,
            "update_collection_normalization_status",
            None,
        )
        if callable(update_status):
            update_status(
                run_id=run_id,
                snapshot_id=snapshot_id,
                normalization_status=str(snapshot_result["normalization_status"]),
                fact_status=str(snapshot_result["fact_status"]),
                failure_code=snapshot_result.get("failure_code"),
                authoritative_for_deletion=(
                    False
                    if snapshot_result.get("authoritative_for_deletion") is False
                    else None
                ),
                metadata={
                    "observation_batches": snapshot_result.get(
                        "observation_batches"
                    )
                    or [],
                }
                if "observation_batches" in snapshot_result
                else None,
            )
        if observations:
            if not include_observations:
                # Offline tasks consume only counts. Flush each command's facts
                # instead of keeping every device's observations in memory.
                count, updates = repository.save_observations(
                    observations,
                    update_current_state=bool(snapshot_result["success"] and update_current),
                )
                created += count
                current_updates += updates
                snapshot_result["created_count"] = count
                snapshot_result["current_state_updates"] = updates
            elif snapshot_result["success"] and update_current:
                current_state_observations.extend(observations)
            else:
                evidence_only_observations.extend(observations)
        else:
            patrol_repository.mark_collection_analysis_failed(
                run_id=run_id,
                snapshot_id=snapshot_id,
                failure_code=str(snapshot_result.get("failure_code") or "normalize_failed"),
                error=str(snapshot_result.get("error") or "normalization failed"),
            )
    if evidence_only_observations:
        created, _ = repository.save_observations(
            evidence_only_observations,
            update_current_state=False,
        )
    if current_state_observations:
        current_created, current_updates = repository.save_observations(
            current_state_observations,
            update_current_state=True,
        )
        created += current_created
        remaining_created = created
        remaining_updates = current_updates
        for snapshot_result in results:
            if (
                not snapshot_result["success"]
                and not snapshot_result.get("observation_count")
            ):
                continue
            count = int(snapshot_result["observation_count"])
            snapshot_result["created_count"] = min(count, remaining_created)
            remaining_created -= snapshot_result["created_count"]
            snapshot_result["current_state_updates"] = min(count, remaining_updates)
            remaining_updates -= snapshot_result["current_state_updates"]
    failed_count = sum(not item.get("success") for item in results)
    successful_count = len(results) - failed_count
    result = {
        "success": successful_count > 0 or not results,
        "partial": failed_count > 0 and successful_count > 0,
        "run_id": run_id,
        "device_ids": device_ids or [],
        "snapshot_count": len(results),
        "observation_count": sum(int(r.get("observation_count") or 0) for r in results),
        "created_count": created,
        "current_state_updates": current_updates,
        "successful_snapshot_count": successful_count,
        "failed_snapshot_count": failed_count,
        "normalized_snapshot_count": sum(
            item.get("normalization_status") == "normalized" for item in results
        ),
        "empty_snapshot_count": sum(
            item.get("normalization_status") == "empty" for item in results
        ),
        "ignored_snapshot_count": sum(
            item.get("normalization_status") == "skipped" for item in results
        ),
        "blocked_snapshot_count": sum(
            item.get("normalization_status") == "blocked" for item in results
        ),
        "blocked_by_parser_count": sum(
            item.get("no_observation_reason") == "blocked_by_parser" for item in results
        ),
        "blocked_by_contract_count": sum(
            item.get("no_observation_reason") == "blocked_by_contract" for item in results
        ),
        "results": results,
    }
    if update_run_status and not result["success"]:
        try:
            PatrolRepository().update_analysis_status(
                run_id,
                analysis_status="failed",
                baseline_eligible=False,
                metadata={"analysis_failure_stage": "normalizing"},
            )
        except ValueError:
            pass
    elif update_run_status and result["partial"]:
        try:
            PatrolRepository().update_analysis_status(
                run_id,
                analysis_status="normalized_partial",
                baseline_eligible=False,
                metadata={
                    "normalization_failed_snapshot_count": failed_count,
                    "normalization_successful_snapshot_count": successful_count,
                },
            )
        except ValueError:
            pass
    elif update_run_status:
        try:
            PatrolRepository().update_analysis_status(
                run_id,
                analysis_status="normalized",
                baseline_eligible=False,
                metadata={
                    "normalization_failed_snapshot_count": 0,
                    "normalization_successful_snapshot_count": successful_count,
                },
            )
        except ValueError:
            pass
    return result


def normalize_state_from_params(params: dict[str, Any]) -> dict[str, Any]:
    if params.get("snapshot_id"):
        return normalize_snapshot(
            str(params["snapshot_id"]),
            update_current_state=params.get("update_current_state"),
        )
    if params.get("run_id"):
        return normalize_run(
            str(params["run_id"]),
            update_current_state=params.get("update_current_state"),
            device_ids=params.get("device_ids"),
            include_observations=params.get("include_observations", True),
        )
    raise ValueError("provide snapshot_id or run_id")
