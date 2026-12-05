"""Safe migration and candidate tooling for CommandAdapter V2 projections.

This module deliberately owns no persistence model.  A projection is part of an
immutable ``CollectionImplementationVersion`` and therefore must be reviewed,
published and rolled back with that implementation.  The helpers below only
produce a candidate and a deterministic readiness report; they never infer a
new canonical meaning or mutate an ObservationContract.
"""

from __future__ import annotations

import hashlib
import json
import uuid
from collections.abc import Callable, Mapping, Sequence
from contextlib import AbstractContextManager
from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Any

from src.apps.rule_governance.backend.rule_control.generation_agent import (
    DEFAULT_RULE_GENERATION_PROVIDERS,
    RuleGenerationAgent,
)
from src.core.check_items.command_adapter import (
    ADAPTER_SCHEMA_VERSION,
    LEGACY_ADAPTER_SCHEMA_VERSION,
    CommandAdapterError,
    direct_projection_manifest,
    direct_projection_source_field_errors,
    validate_adapter_spec,
)


def _canonical_json(value: Any) -> str:
    return json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        default=str,
    )


def _digest(value: Any) -> str:
    return hashlib.sha256(_canonical_json(value).encode("utf-8")).hexdigest()


def _issue(code: str, message: str, **context: Any) -> dict[str, Any]:
    payload = {"code": code, "message": message}
    payload.update({key: value for key, value in context.items() if value is not None})
    return payload


def _as_mapping(value: Any) -> dict[str, Any]:
    return dict(value) if isinstance(value, Mapping) else {}


_REPLAY_ATTESTATION_FIELDS = (
    "success",
    "status",
    "collected_sample_count",
    "sample_count",
    "standard_records_verified",
    "primary_keys_verified",
    "quality_status_verified",
    "rule_results_verified",
    "evidence_summary_verified",
    "evidence_digest",
)


def _sanitize_replay_attestation(value: Any) -> dict[str, Any]:
    """Keep only the fixed proof summary; raw evidence must never enter audit/UI."""

    raw = _as_mapping(value)
    return {
        field: raw[field]
        for field in _REPLAY_ATTESTATION_FIELDS
        if field in raw
    }


def _canonical_rows(check_item: Mapping[str, Any]) -> list[dict[str, Any]]:
    contract = _as_mapping(check_item.get("canonical_contract"))
    return [
        dict(item)
        for item in contract.get("observations") or []
        if isinstance(item, Mapping)
        and str(item.get("canonical_field") or "").strip()
    ]


def _primary_fields(check_item: Mapping[str, Any]) -> list[str]:
    contract = _as_mapping(check_item.get("canonical_contract"))
    return [
        str(value)
        for value in (
            contract.get("primary_keys")
            or contract.get("identity_dimensions")
            or []
        )
        if str(value).strip() and str(value) != "device_id"
    ]


def _selected_check_item(
    raw: Mapping[str, Any],
    *,
    check_item_id: str | None = None,
) -> tuple[str, dict[str, Any]]:
    item = dict(raw)
    item_id = str(check_item_id or item.get("id") or item.get("check_item_id") or "").strip()
    if not item_id:
        raise ValueError("selected CheckItem id is required")
    version_id = str(item.get("version_id") or item.get("check_item_version_id") or "").strip()
    if not version_id:
        raise ValueError("selected CheckItem version_id is required")
    contract = _as_mapping(item.get("canonical_contract"))
    if not contract:
        raise ValueError("selected CheckItem canonical_contract is required")
    if not _canonical_rows({"canonical_contract": contract}):
        raise ValueError("selected CheckItem must declare canonical observations")
    return item_id, {"version_id": version_id, "canonical_contract": contract}


def build_projection_generation_context(
    *,
    check_item_id: str,
    check_item: Mapping[str, Any],
    parser_template_id: str,
    source_record_set: str,
    parser_source_fields: Sequence[str],
) -> dict[str, Any]:
    """Build the only context that a projection candidate generator may see.

    Raw CLI and parsed values are intentionally excluded.  A model can choose
    a binding among known Parser columns, but cannot mint a semantic field or
    observation type outside the selected CheckItem contract.
    """

    item_id, item = _selected_check_item(check_item, check_item_id=check_item_id)
    template_id = str(parser_template_id or "").strip()
    record_set = str(source_record_set or "").strip()
    source_fields = sorted(
        {
            str(field).strip()
            for field in parser_source_fields
            if str(field).strip()
        }
    )
    if not template_id:
        raise ValueError("Parser template_id is required")
    if not record_set:
        raise ValueError("Parser source_record_set is required")
    if not source_fields:
        raise ValueError("Parser source fields are required")

    rows = _canonical_rows(item)
    primary_fields = _primary_fields(item)
    canonical_by_field = {
        str(row["canonical_field"]): row
        for row in rows
    }
    allowed_target_fields = sorted(set(primary_fields) | set(canonical_by_field))
    required_target_fields = sorted(
        set(primary_fields)
        | {
            field
            for field, row in canonical_by_field.items()
            if row.get("required", True) is not False
        }
    )
    return {
        "schema_version": "adapter-projection-generation/v1",
        "selected_check_item": {
            "id": item_id,
            "version_id": item["version_id"],
            "entity_type": str(
                item["canonical_contract"].get("canonical_entity_type")
                or item["canonical_contract"].get("entity_type")
                or item_id
            ),
            "identity_fields": primary_fields,
        },
        "parser": {
            "template_id": template_id,
            "source_record_set": record_set,
            "source_fields": source_fields,
        },
        "allowed_target_fields": allowed_target_fields,
        "required_target_fields": required_target_fields,
        "observation_targets": [
            {
                key: row.get(key)
                for key in (
                    "canonical_field",
                    "observation_type",
                    "semantic_type",
                    "value_type",
                    "unit",
                    "canonical_unit",
                    "allowed_values",
                    "dimensions",
                    "mapping_guidance",
                    "policy_constraints",
                )
                if row.get(key) is not None
            }
            for row in rows
        ],
    }


def _candidate_spec(
    candidate: Mapping[str, Any],
    *,
    context: Mapping[str, Any],
) -> dict[str, Any]:
    raw = dict(candidate)
    selected = _as_mapping(context.get("selected_check_item"))
    parser = _as_mapping(context.get("parser"))
    if raw.get("outputs") is not None or raw.get("schema_version") is not None:
        return raw
    projection = _as_mapping(raw.get("projection"))
    fields = projection.get("fields") if projection else raw.get("fields")
    return {
        "schema_version": ADAPTER_SCHEMA_VERSION,
        "parser": {"template_id": parser.get("template_id")},
        "outputs": [
            {
                "check_item_id": selected.get("id"),
                "check_item_version_id": selected.get("version_id"),
                "source_record_set": parser.get("source_record_set"),
                "projection": {"fields": fields or {}},
            }
        ],
    }


def _enum_mapping_errors(
    adapter_spec: Mapping[str, Any],
    *,
    check_item: Mapping[str, Any],
) -> list[str]:
    rows = {
        str(item["canonical_field"]): item
        for item in _canonical_rows(check_item)
    }
    errors: list[str] = []
    for output in adapter_spec.get("outputs") or []:
        if not isinstance(output, Mapping):
            continue
        fields = _as_mapping(_as_mapping(output.get("projection")).get("fields"))
        for field, declaration in rows.items():
            if not declaration.get("allowed_values") or field not in fields:
                continue
            binding = _as_mapping(fields[field])
            if not binding.get("value_mapping"):
                errors.append(
                    f"enum target {field} requires an explicit fail-closed value_mapping"
                )
            elif str(binding.get("on_unmapped") or "reject").casefold() != "reject":
                errors.append(
                    f"enum target {field} must use on_unmapped=reject"
                )
    return errors


def _policy_dimension_errors(
    adapter_spec: Mapping[str, Any],
    *,
    check_item: Mapping[str, Any],
) -> list[str]:
    """Reject a static dimension value which contradicts the CheckItem policy.

    The projection is allowed to select a Parser source for a dimension when
    its value is only known at collection time.  A literal is different: it is
    a concrete A→B claim and must already satisfy the selected CheckItem's
    declared policy scope.  Keeping this check here makes the same invariant
    apply to both generated and manually edited projections.
    """

    rows = {
        str(row["canonical_field"]): row
        for row in _canonical_rows(check_item)
    }
    errors: list[str] = []
    for output in adapter_spec.get("outputs") or []:
        if not isinstance(output, Mapping):
            continue
        fields = _as_mapping(_as_mapping(output.get("projection")).get("fields"))
        for field, declaration in rows.items():
            constraints = _as_mapping(
                _as_mapping(declaration.get("policy_constraints")).get(
                    "applies_to_dimensions"
                )
            )
            binding = _as_mapping(fields.get(field))
            dimensions = _as_mapping(binding.get("dimensions"))
            for dimension, permitted_values in constraints.items():
                permitted = {
                    str(value)
                    for value in permitted_values
                    if str(value).strip()
                } if isinstance(permitted_values, Sequence) and not isinstance(
                    permitted_values, (str, bytes)
                ) else set()
                if not permitted:
                    continue
                resolved = _as_mapping(dimensions.get(str(dimension)))
                if set(resolved) == {"literal"} and str(resolved["literal"]) not in permitted:
                    errors.append(
                        f"{field} dimension {dimension} literal "
                        f"{resolved['literal']!r} is not permitted by CheckItem policy "
                        f"({', '.join(sorted(permitted))})"
                    )
    return errors


def validate_projection_candidate(
    candidate: Mapping[str, Any],
    *,
    context: Mapping[str, Any],
    check_item: Mapping[str, Any],
) -> dict[str, Any]:
    """Validate a candidate against one frozen CheckItem and Parser schema."""

    selected = _as_mapping(context.get("selected_check_item"))
    parser = _as_mapping(context.get("parser"))
    check_item_id = str(selected.get("id") or "").strip()
    errors: list[str] = []
    if not check_item_id:
        return {"success": False, "errors": ["selected CheckItem id is missing"]}
    try:
        raw_spec = _candidate_spec(candidate, context=context)
        normalized = validate_adapter_spec(
            raw_spec,
            check_item_ids=(check_item_id,),
            check_items={check_item_id: check_item},
            require_pinned_check_item_versions=True,
        )
        if normalized.get("schema_version") != ADAPTER_SCHEMA_VERSION:
            errors.append("candidate must use command-adapter/v2")
        if str(normalized.get("parser", {}).get("template_id") or "") != str(
            parser.get("template_id") or ""
        ):
            errors.append("candidate Parser template differs from the selected Parser")
        output = next(
            (
                item
                for item in normalized.get("outputs") or []
                if str(item.get("check_item_id") or "") == check_item_id
            ),
            None,
        )
        if output is None:
            errors.append("candidate has no output for the selected CheckItem")
        elif str(output.get("source_record_set") or "") != str(
            parser.get("source_record_set") or ""
        ):
            errors.append("candidate source_record_set differs from the selected Parser record set")
        manifest = direct_projection_manifest(
            normalized,
            check_item_id=check_item_id,
            check_item=check_item,
            require_pinned_check_item_version=True,
        )
        errors.extend(
            direct_projection_source_field_errors(
                manifest,
                parser_field_contract={
                    "parser_spec_record_sets": {
                        str(parser.get("source_record_set") or ""): list(
                            parser.get("source_fields") or []
                        )
                    }
                },
            )
        )
        errors.extend(_enum_mapping_errors(normalized, check_item=check_item))
        errors.extend(_policy_dimension_errors(normalized, check_item=check_item))
    except (CommandAdapterError, ValueError) as exc:
        return {"success": False, "errors": [str(exc)]}
    return {
        "success": not errors,
        "errors": list(dict.fromkeys(errors)),
        "adapter_spec": normalized,
        "projection_manifest": manifest,
    }


def deterministic_projection_candidate(
    *,
    context: Mapping[str, Any],
) -> dict[str, Any]:
    """Offer only exact-name bindings; aliases require a human/LLM proposal."""

    parser = _as_mapping(context.get("parser"))
    source_fields = {str(item) for item in parser.get("source_fields") or []}
    fields = {
        field: {"source": field}
        for field in context.get("allowed_target_fields") or []
        if str(field) in source_fields
    }
    return _candidate_spec({"fields": fields}, context=context)


def generate_projection_candidate(
    params: Mapping[str, Any], *, execution_validator: Callable[[dict[str, Any]], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Generate or validate a V2 projection candidate with a three-round cap."""

    raw = dict(params)
    selected_raw = _as_mapping(
        raw.get("selected_check_item") or raw.get("check_item")
    )
    check_item_id = str(raw.get("check_item_id") or selected_raw.get("id") or "").strip()
    parser_raw = _as_mapping(raw.get("parser"))
    context = build_projection_generation_context(
        check_item_id=check_item_id,
        check_item=selected_raw,
        parser_template_id=str(
            parser_raw.get("template_id")
            or raw.get("parser_template_id")
            or ""
        ),
        source_record_set=str(
            parser_raw.get("source_record_set")
            or raw.get("source_record_set")
            or ""
        ),
        parser_source_fields=(
            parser_raw.get("source_fields")
            or raw.get("parser_source_fields")
            or []
        ),
    )
    _, check_item = _selected_check_item(selected_raw, check_item_id=check_item_id)
    strict = check_item["canonical_contract"].get("value_contract") == "same-name/v1"
    def validate(candidate):
        validation = validate_projection_candidate(candidate, context=context, check_item=check_item)
        if validation.get("success") and execution_validator:
            executed = execution_validator(validation["adapter_spec"])
            validation["execution"] = executed
            if executed.get("success") is not True:
                validation["success"] = False
                validation["errors"] = [*validation.get("errors", []), *executed.get("errors", [])]
        return validation
    mode = str(raw.get("mode") or "projection_candidate").strip().casefold()
    proposal = _as_mapping(raw.get("proposal") or raw.get("adapter_spec"))
    if strict:
        from src.core.check_items.value_contract import same_name_fields
        try:
            fields = same_name_fields(check_item["canonical_contract"], context["parser"]["source_fields"])
            direct = {"schema_version": "command-adapter/v2", "parser": {"template_id": context["parser"]["template_id"]}, "outputs": [{"check_item_id": check_item_id, "check_item_version_id": check_item["version_id"], "source_record_set": context["parser"]["source_record_set"], "projection": {"fields": fields}}]}
            if proposal and proposal != direct:
                raise ValueError("同名 Value 契约不允许改名或转换，请修正 TextFSM")
            validation = validate(direct)
            return {"success": validation["success"], "mode": "same_name_values", "proposal": direct, "validation": validation, "generation_provider": "same_name", "generation_context": context}
        except ValueError as exc:
            return {"success": False, "mode": "same_name_values", "proposal": {}, "validation": {"success": False, "errors": [str(exc)]}, "generation_provider": "same_name"}
    if mode in {"projection_validate", "validate_projection"}:
        if not proposal:
            raise ValueError("projection_validate requires proposal or adapter_spec")
        validation = validate(proposal)
        return {
            "success": validation["success"],
            "mode": "projection_validate",
            "proposal": validation.get("adapter_spec") or proposal,
            "validation": validation,
            "generation_context": context,
        }

    provider_name = str(raw.get("generation_provider") or "").strip().casefold()
    if provider_name == "llm":
        generated = RuleGenerationAgent(
            DEFAULT_RULE_GENERATION_PROVIDERS.create(provider_name),
            max_attempts=min(3, max(1, int(raw.get("max_agent_attempts") or 3))),
        ).run(
            stage="adapter_projection",
            context=context,
            validator=validate,
        )
        validation = dict(generated.get("validation") or {})
        return {
            "success": generated.get("success") is True,
            "mode": "projection_candidate",
            "proposal": validation.get("adapter_spec") or generated.get("candidate"),
            "validation": validation,
            "agent_loop": generated.get("agent_loop"),
            "generation_provider": provider_name,
            "generation_context": context,
        }

    candidate = proposal or deterministic_projection_candidate(context=context)
    validation = validate(candidate)
    return {
        "success": validation["success"],
        "mode": "projection_candidate",
        "proposal": validation.get("adapter_spec") or candidate,
        "validation": validation,
        "generation_context": context,
        "generation_provider": "deterministic",
    }
