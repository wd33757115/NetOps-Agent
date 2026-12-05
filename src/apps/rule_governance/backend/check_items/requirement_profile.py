"""Pure asset requirement derivation for check-item versions."""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from typing import Any

_ASSET_REQUIREMENT_ORDER = (
    "parser_template",
    "command_adapter_projection",
    "current_state_rule",
    "change_policy",
    "event_rule",
    "comparison_profile",
    "identity_policy",
)


def _event_constraints(row: Mapping[str, Any]) -> dict[str, Any]:
    constraints = row.get("event_constraints")
    if not isinstance(constraints, Mapping):
        return {
            "event_types": (),
            "event_classes": {},
            "event_severities": {},
            "recovery_pairs": (),
            "role_event_types": {},
            "evidence_bound_roles": False,
            "raw": {},
        }
    role_event_types = {
        str(role).strip(): str(event_type).strip()
        for role, event_type in dict(
            constraints.get("role_event_types") or {}
        ).items()
        if str(role).strip() and str(event_type).strip()
    }
    declared_required = constraints.get("required_event_types")
    if isinstance(declared_required, (list, tuple, set, frozenset)):
        required_event_types = {
            str(item).strip()
            for item in declared_required
            if str(item).strip()
        }
    else:
        required_event_types = set(role_event_types.values())
    event_classes = {
        str(event_type).strip(): str(event_class).strip()
        for event_type, event_class in dict(
            constraints.get("required_event_classes") or {}
        ).items()
        if str(event_type).strip() and str(event_class).strip()
    }
    event_severities = {
        str(event_type).strip(): str(severity).strip().casefold()
        for event_type, severity in dict(
            constraints.get("required_severities") or {}
        ).items()
        if str(event_type).strip() and str(severity).strip()
    }
    recovery_pairs = tuple(
        sorted(
            (
                {
                    "fault": str(item.get("fault") or "").strip(),
                    "recovery": str(item.get("recovery") or "").strip(),
                }
                for item in constraints.get("required_recovery_pairs") or []
                if isinstance(item, Mapping)
                and str(item.get("fault") or "").strip()
                and str(item.get("recovery") or "").strip()
            ),
            key=lambda item: (item["fault"], item["recovery"]),
        )
    )
    return {
        "event_types": tuple(sorted(required_event_types)),
        "event_classes": event_classes,
        "event_severities": event_severities,
        "recovery_pairs": recovery_pairs,
        "role_event_types": role_event_types,
        "evidence_bound_roles": constraints.get("evidence_bound_roles") is True,
        "raw": dict(constraints),
    }


def derive_asset_requirement_profile(
    *,
    result_mode: str,
    assessment_mode: str,
    canonical_rows: Iterable[Mapping[str, Any]],
    canonical_catalog: Any,
    direct_projection: bool = False,
) -> dict[str, Any]:
    """Derive the immutable asset contract for one check-item version."""

    rows = [
        dict(item)
        for item in canonical_rows
        if isinstance(item, Mapping)
        and str(item.get("observation_type") or "").strip()
    ]
    required_types = {
        str(item["observation_type"]).strip()
        for item in rows
        if item.get("required", True) is not False
    }
    optional_types = {
        str(item["observation_type"]).strip()
        for item in rows
        if item.get("required", True) is False
    }
    declared_roles = {
        str(item["observation_type"]).strip(): {
            str(role) for role in item.get("assessment_roles") or [] if str(role)
        }
        for item in rows
        if "assessment_roles" in item
    }

    def types_with_role(values: set[str], role: str) -> set[str]:
        return {
            observation_type
            for observation_type in values
            if role != "change"
            or all(
                row.get("change_tracking", True) is not False
                for row in rows
                if row["observation_type"] == observation_type
            )
            if (
                role in declared_roles[observation_type]
                if observation_type in declared_roles
                else (definition := canonical_catalog.get(observation_type))
                is not None
                and role in definition.assessment_roles
            )
        }

    structured = result_mode == "structured"
    comparison = result_mode in {"normalized_diff", "hash_only"}
    evaluates_state = assessment_mode == "health"
    evaluates_change = assessment_mode in {"health", "change"}

    intrinsic_health = {
        str(row["observation_type"]).strip()
        for row in rows
        if "semantic_definition" in row and row.get("health_policy")
    }
    current_required = (
        types_with_role(required_types, "current_state") - intrinsic_health
        if structured and evaluates_state
        else set()
    )
    current_conditional = (
        types_with_role(optional_types, "current_state") - intrinsic_health
        if structured and evaluates_state
        else set()
    )
    change_required = (
        types_with_role(required_types, "change")
        if structured and evaluates_change
        else set()
    )
    change_conditional = (
        types_with_role(optional_types, "change")
        if structured and evaluates_change
        else set()
    )

    required_events: dict[str, list[str]] = {}
    conditional_events: dict[str, list[str]] = {}
    required_event_classes: dict[str, str] = {}
    required_event_severities: dict[str, str] = {}
    required_recovery_pairs: dict[str, list[dict[str, str]]] = {}
    evidence_bound_event_constraints: dict[str, dict[str, Any]] = {}
    if structured and evaluates_change:
        for row in rows:
            observation_type = str(row["observation_type"]).strip()
            event_constraints = _event_constraints(row)
            event_types = tuple(event_constraints["event_types"])
            if not event_types:
                continue
            if event_constraints["evidence_bound_roles"]:
                evidence_bound_event_constraints[observation_type] = {
                    "constraints": dict(event_constraints["raw"]),
                    "required_observation": row.get("required", True) is not False,
                }
            else:
                target = (
                    conditional_events
                    if row.get("required", True) is False
                    else required_events
                )
                target[observation_type] = list(event_types)
            required_event_classes.update(event_constraints["event_classes"])
            required_event_severities.update(event_constraints["event_severities"])
            recovery_pairs = list(event_constraints["recovery_pairs"])
            if recovery_pairs:
                required_recovery_pairs[observation_type] = recovery_pairs

    requirements: dict[str, dict[str, Any]] = {
        "parser_template": {
            "required": structured,
            "reason_code": (
                "structured_output_requires_parser"
                if structured
                else "result_mode_does_not_use_parser"
            ),
        },
        "command_adapter_projection": {
            "required": structured and direct_projection,
            "reason_code": (
                "structured_output_uses_command_adapter_projection"
                if structured and direct_projection
                else "legacy_or_non_structured_route_does_not_use_direct_projection"
            ),
            "required_observation_types": sorted(required_types),
            "conditional_observation_types": sorted(optional_types),
        },
        "current_state_rule": {
            "required": bool(current_required),
            "reason_code": (
                "health_assessment_requires_current_state_evaluation"
                if current_required
                else "check_item_does_not_require_current_state_evaluation"
            ),
            "required_observation_types": sorted(current_required),
            "conditional_observation_types": sorted(current_conditional),
        },
        "change_policy": {
            "required": bool(change_required),
            "reason_code": (
                "canonical_change_semantics_require_policy"
                if change_required
                else (
                    "text_comparison_profile_owns_change_policy"
                    if comparison
                    else "check_item_does_not_emit_canonical_changes"
                )
            ),
            "required_observation_types": sorted(change_required),
            "conditional_observation_types": sorted(change_conditional),
        },
        "event_rule": {
            "required": bool(required_events or evidence_bound_event_constraints),
            "reason_code": (
                "catalog_declares_required_event_outcomes"
                if required_events or evidence_bound_event_constraints
                else "catalog_declares_no_required_event_outcomes"
            ),
            "required_event_types_by_observation": dict(sorted(required_events.items())),
            "conditional_event_types_by_observation": dict(sorted(conditional_events.items())),
            "required_event_classes": dict(sorted(required_event_classes.items())),
            "required_event_severities": dict(sorted(required_event_severities.items())),
            "required_recovery_pairs_by_observation": dict(sorted(required_recovery_pairs.items())),
            "evidence_bound_event_constraints_by_observation": dict(
                sorted(evidence_bound_event_constraints.items())
            ),
        },
        "comparison_profile": {
            "required": comparison,
            "reason_code": (
                "text_result_requires_frozen_comparison_policy"
                if comparison
                else "result_mode_does_not_use_text_comparison"
            ),
        },
        "identity_policy": {
            "required": True,
            "reason_code": "all_evidence_requires_stable_entity_identity",
        },
    }
    required_asset_types = [
        asset_type
        for asset_type in _ASSET_REQUIREMENT_ORDER
        if requirements[asset_type]["required"]
    ]
    not_required = {
        asset_type: str(requirements[asset_type]["reason_code"])
        for asset_type in _ASSET_REQUIREMENT_ORDER
        if not requirements[asset_type]["required"]
    }
    runtime_facts = [
        "evidence_qualification",
        "coverage_decision",
        "check_assessment",
    ]
    if structured:
        runtime_facts.append("state_observation")
    elif comparison:
        runtime_facts.extend(["comparison_context", "network_change"])
    else:
        runtime_facts.append("qualified_evidence")

    return {
        "schema_version": "asset-requirement-profile/v1",
        "result_mode": result_mode,
        "assessment_mode": assessment_mode,
        "requirements": requirements,
        "required_asset_types": required_asset_types,
        "not_required": not_required,
        "required_runtime_facts": runtime_facts,
    }
