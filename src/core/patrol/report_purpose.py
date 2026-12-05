"""Canonical report-purpose constants shared across online/offline patrol."""

from __future__ import annotations

PRODUCTION_CURRENT = "production_current"
OFFLINE_HISTORICAL = "offline_historical"
SHADOW_VALIDATION = "shadow_validation"
PARSER_VALIDATION = "parser_validation"

VALID_REPORT_PURPOSES = frozenset(
    {
        PRODUCTION_CURRENT,
        OFFLINE_HISTORICAL,
        SHADOW_VALIDATION,
        PARSER_VALIDATION,
    }
)


def normalize_report_purpose(
    value: str | None,
    *,
    default: str | None = None,
) -> str:
    normalized = str(value or "").strip().lower()
    if normalized in VALID_REPORT_PURPOSES:
        return normalized
    if normalized in {"production", "online", "current"}:
        return PRODUCTION_CURRENT
    if normalized in {"offline", "historical"}:
        return OFFLINE_HISTORICAL
    if normalized in {"shadow", "canary"}:
        return SHADOW_VALIDATION
    if normalized in {"parser", "validation", "sample"}:
        return PARSER_VALIDATION
    if default and str(default).strip().lower() in VALID_REPORT_PURPOSES:
        return str(default).strip().lower()
    return PRODUCTION_CURRENT


def report_purpose_for_patrol_mode(mode: str | None) -> str:
    normalized = str(mode or "").strip().lower()
    if normalized == "parser_validation":
        return PARSER_VALIDATION
    if normalized in {"shadow", "shadow_validation"}:
        return SHADOW_VALIDATION
    return PRODUCTION_CURRENT


def report_purpose_is_consistent_with_source(
    *,
    report_purpose: str,
    patrol_mode: str | None = None,
    source: str | None = None,
    **_extra: object,
) -> bool:
    purpose = normalize_report_purpose(report_purpose)
    mode = str(patrol_mode or "").strip().lower()
    src = str(source or "").strip().lower()
    if purpose == PRODUCTION_CURRENT and mode == "parser_validation":
        return False
    if purpose == OFFLINE_HISTORICAL and src == "device-management":
        return False
    return True
