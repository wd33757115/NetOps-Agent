"""Deterministic TextFSM + Gen-4 patrol simulation sandbox for Rule Authoring Studio."""

from __future__ import annotations

import hashlib
import io
import re
from datetime import datetime, timezone
from typing import Any

import textfsm

from src.apps.rule_governance.backend.check_items.canonical_rule_context import (
    CanonicalRuleContextService,
)
from src.apps.rule_governance.backend.check_items.catalog import (
    CheckItemCatalogRepository,
    CheckItemDefinition,
)
from src.apps.rule_governance.backend.parser.parser_bundle import parse_parser_bundle
from src.apps.rule_governance.backend.parser.repository import (
    ParserJobRepository,
    ParserSampleRepository,
)
from src.apps.rule_governance.backend.parser.sanitization import sanitize_parser_sample
from src.core.check_items.adapter_projection import (
    project_adapter_batches_to_observations,
)
from src.core.check_items.command_adapter import (
    ADAPTER_SCHEMA_VERSION,
    CommandAdapterError,
    execute_adapter,
    validate_adapter_spec,
)
from src.core.patrol.event_rules import EventRuleRepository
from src.core.patrol.modes import PRODUCTION_MODE
from src.infrastructure.db.models import (
    CheckItemImplementationLinkRecord,
    CollectionImplementationRecord,
    CollectionImplementationVersionRecord,
    CommandSnapshot,
    OfflinePatrolJobRecord,
    OfflinePatrolPeriodRecord,
    ParserTemplate,
    RuleAssetCommandUnitRecord,
)
from src.infrastructure.db.postgres import get_db_session

_VALUE_DECL_RE = re.compile(
    r"^\s*Value(?:\s+[A-Za-z,]+)?\s+([A-Za-z_][A-Za-z0-9_]*)\s+\(.+\)\s*$"
)
_SEPARATOR_LINE_RE = re.compile(r"^[\s\-=_+*#~:|/\\]+$")


def _unwrap_template_text(raw: str) -> str:
    """Unwrap netops.parser_bundle/v1 JSON envelopes into raw TextFSM text."""
    text = str(raw or "").strip()
    if not text:
        return ""
    try:
        bundle = parse_parser_bundle(text)
    except Exception:
        bundle = None
    if bundle and bundle.record_sets:
        return str(bundle.record_sets[0].template_text or "").strip()
    return text


def extract_textfsm_fields(template_text: str) -> list[str]:
    """Extract ordered Value field names declared in a TextFSM template."""
    unwrapped = _unwrap_template_text(template_text)
    fields: list[str] = []
    seen: set[str] = set()
    for line in unwrapped.splitlines():
        match = _VALUE_DECL_RE.match(line)
        if match:
            name = match.group(1)
            if name not in seen:
                seen.add(name)
                fields.append(name)
    return fields


def _norm_key(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", str(name or "").casefold())


def _extract_value_tokens(rows: list[dict[str, Any]]) -> set[str]:
    tokens: set[str] = set()
    for row in rows:
        for val in row.values():
            if isinstance(val, list):
                for item in val:
                    s = str(item or "").strip()
                    if len(s) >= 2:
                        tokens.add(s)
            else:
                s = str(val or "").strip()
                if len(s) >= 2:
                    tokens.add(s)
    return tokens


def _find_unmatched_lines(
    raw_text: str,
    rows: list[dict[str, Any]],
    *,
    limit: int = 30,
) -> list[dict[str, Any]]:
    """Heuristic indicator of non-empty lines whose tokens do not appear in parsed rows."""
    tokens = _extract_value_tokens(rows)
    unmatched: list[dict[str, Any]] = []
    for idx, raw_line in enumerate(str(raw_text or "").splitlines(), start=1):
        stripped = raw_line.strip()
        if not stripped or _SEPARATOR_LINE_RE.match(stripped):
            continue
        if tokens and any(tok in stripped for tok in tokens):
            continue
        unmatched.append({"line_no": idx, "text": stripped[:200]})
        if len(unmatched) >= limit:
            break
    return unmatched


def test_textfsm(
    template_text: str,
    samples: list[dict[str, Any]],
    *,
    max_rows_per_sample: int = 50,
) -> dict[str, Any]:
    """Compile a TextFSM template and execute it against every sample."""
    text = _unwrap_template_text(template_text)
    if not text:
        return {
            "compiled": False,
            "error": "TextFSM 模板内容为空",
            "fields": [],
            "samples": [],
            "total_rows": 0,
            "negative_violations": 0,
            "empty_positive_samples": 0,
        }
    try:
        fsm_check = textfsm.TextFSM(io.StringIO(text + "\n"))
        fields = list(fsm_check.header)
    except Exception as exc:
        return {
            "compiled": False,
            "error": f"TextFSM 编译失败：{exc}",
            "fields": extract_textfsm_fields(text),
            "samples": [],
            "total_rows": 0,
            "negative_violations": 0,
            "empty_positive_samples": 0,
        }

    sample_results: list[dict[str, Any]] = []
    total_rows = 0
    negative_violations = 0
    empty_positive_samples = 0

    for idx, sample in enumerate(samples):
        raw_text = str(sample.get("sanitized_text") or sample.get("raw_text") or "")
        role = str(sample.get("sample_role") or "generation")
        is_negative = role == "negative"
        try:
            fsm = textfsm.TextFSM(io.StringIO(text + "\n"))
            parsed_raw = fsm.ParseText(raw_text)
            rows = [dict(zip(fsm.header, row)) for row in parsed_raw]
        except Exception as exc:
            sample_results.append(
                {
                    "sample_id": str(sample.get("id") or f"sample-{idx + 1}"),
                    "device_name": str(sample.get("device_name") or sample.get("device_id") or f"样本 {idx + 1}"),
                    "role": role,
                    "error": f"解析执行报错：{exc}",
                    "row_count": 0,
                    "rows": [],
                    "unmatched_lines": [],
                    "negative_violation": False,
                }
            )
            continue

        neg_violation = is_negative and len(rows) > 0
        if neg_violation:
            negative_violations += 1
        if not is_negative and len(rows) == 0:
            empty_positive_samples += 1
        if not is_negative:
            total_rows += len(rows)

        sample_results.append(
            {
                "sample_id": str(sample.get("id") or f"sample-{idx + 1}"),
                "device_name": str(sample.get("device_name") or sample.get("device_id") or f"样本 {idx + 1}"),
                "device_id": str(sample.get("device_id") or f"sample-device-{idx + 1}"),
                "role": role,
                "error": None,
                "row_count": len(rows),
                "rows": rows[:max_rows_per_sample],
                "truncated": len(rows) > max_rows_per_sample,
                "unmatched_lines": [] if is_negative else _find_unmatched_lines(raw_text, rows),
                "negative_violation": neg_violation,
            }
        )

    return {
        "compiled": True,
        "error": None,
        "fields": fields,
        "samples": sample_results,
        "total_rows": total_rows,
        "negative_violations": negative_violations,
        "empty_positive_samples": empty_positive_samples,
    }


def _contract_target_fields(
    check_item: CheckItemDefinition,
) -> tuple[list[dict[str, Any]], list[str]]:
    """Return (target_field_specs, primary_keys) with full Value semantics from CheckItem."""
    contract = dict(check_item.canonical_contract or {})
    rows = [dict(item) for item in contract.get("observations") or [] if isinstance(item, dict)]
    vocab = dict(contract.get("parser_field_vocabulary") or {})
    snapshot_obs = {
        str(item.get("id") or "").strip(): dict(item)
        for item in (contract.get("rule_semantics_snapshot") or {}).get("observations") or []
        if isinstance(item, dict) and str(item.get("id") or "").strip()
    }
    raw_pks = contract.get("primary_keys") or contract.get("identity_dimensions") or []
    primary_keys = [
        str(pk).strip()
        for pk in raw_pks
        if str(pk).strip() and str(pk).strip() != "device_id"
    ]
    specs: list[dict[str, Any]] = []
    for row in rows:
        obs_type = str(row.get("observation_type") or "").strip()
        canonical_field = str(row.get("canonical_field") or row.get("field") or "").strip()
        if not obs_type and not canonical_field:
            continue
        target_name = canonical_field or obs_type
        raw_dims = row.get("dimensions") or []
        dims = [str(d).strip() for d in raw_dims if str(d).strip()]
        vocab_entry = vocab.get(target_name) if isinstance(vocab.get(target_name), dict) else {}
        aliases = [str(a).strip() for a in vocab_entry.get("aliases") or [] if str(a).strip()]
        sem_def = (
            dict(row.get("semantic_definition") or {})
            if isinstance(row.get("semantic_definition"), dict)
            else dict(snapshot_obs.get(obs_type) or {})
        )
        allowed_values = list(row.get("allowed_values") or sem_def.get("allowed_values") or [])
        state_groups = dict(row.get("state_groups") or sem_def.get("state_groups") or {})
        unavailable_values = list(row.get("unavailable_values") or [])
        description = str(
            row.get("description") or sem_def.get("description") or ""
        ).strip()
        mapping_guidance = str(row.get("mapping_guidance") or "").strip()
        required_when = (
            dict(row["required_when"])
            if isinstance(row.get("required_when"), dict)
            else None
        )
        specs.append(
            {
                "canonical_field": target_name,
                "field": target_name,
                "observation_type": obs_type,
                "required": row.get("required", True) is not False,
                "required_when": required_when,
                "value_type": str(
                    row.get("value_type")
                    or (sem_def.get("value_types")[0] if sem_def.get("value_types") else "string")
                ),
                "unit": row.get("canonical_unit") or row.get("unit") or sem_def.get("canonical_unit"),
                "dimensions": dims,
                "aliases": aliases,
                "description": description,
                "mapping_guidance": mapping_guidance,
                "allowed_values": allowed_values,
                "state_groups": state_groups,
                "unavailable_values": unavailable_values,
                "semantic_definition": row.get("semantic_definition"),
                "health_policy": row.get("health_policy"),
            }
        )
    return specs, primary_keys


def auto_build_v2_adapter(
    template_text: str,
    check_item: CheckItemDefinition,
    *,
    template_id: str = "studio-preview",
) -> dict[str, Any]:
    """Build a command-adapter/v2 spec aligned with CheckItem canonical_field & same-name/v1."""
    contract = dict(check_item.canonical_contract or {})
    is_same_name = contract.get("value_contract") == "same-name/v1"
    vocab = dict(contract.get("parser_field_vocabulary") or {})
    source_fields = extract_textfsm_fields(template_text)
    by_exact = {f: f for f in source_fields}
    by_lower = {f.casefold(): f for f in source_fields}
    by_norm = {_norm_key(f): f for f in source_fields}

    def match_source(candidates: list[str]) -> str | None:
        for cand in candidates:
            c = str(cand or "").strip()
            if not c:
                continue
            if c in by_exact:
                return by_exact[c]
            if c.casefold() in by_lower:
                return by_lower[c.casefold()]
            nk = _norm_key(c)
            if nk in by_norm:
                return by_norm[nk]
        return None

    specs, primary_keys = _contract_target_fields(check_item)
    projection_fields: dict[str, dict[str, Any]] = {}

    for pk in primary_keys:
        if is_same_name:
            projection_fields[pk] = {"source": pk}
        else:
            pk_vocab = vocab.get(pk) if isinstance(vocab.get(pk), dict) else {}
            pk_aliases = [str(a).strip() for a in pk_vocab.get("aliases") or [] if str(a).strip()]
            src = match_source([pk, *pk_aliases, f"{pk}_name", f"{pk}_id"]) or pk
            projection_fields[pk] = {"source": src}

    for spec in specs:
        target = spec["canonical_field"]
        obs_type = spec["observation_type"]
        dims = spec["dimensions"]
        if is_same_name:
            # Under same-name/v1, Value names in TextFSM must match canonical_field verbatim.
            if not spec["required"] and target not in by_exact:
                continue
            binding: dict[str, Any] = {"source": target}
            if dims:
                binding["dimensions"] = {dim: {"field": dim} for dim in dims}
            projection_fields[target] = binding
            continue

        suffix = obs_type.split(".")[-1] if "." in obs_type else obs_type
        src = match_source(
            [target, *spec.get("aliases", []), obs_type, suffix, obs_type.replace(".", "_")]
        )
        if src is None:
            if spec["required"]:
                src = target
            else:
                continue
        binding = {"source": src}
        if dims:
            dims_map: dict[str, dict[str, Any]] = {}
            for dim in dims:
                dim_vocab = vocab.get(dim) if isinstance(vocab.get(dim), dict) else {}
                dim_aliases = [str(a).strip() for a in dim_vocab.get("aliases") or [] if str(a).strip()]
                dim_src = match_source([dim, *dim_aliases, f"{dim}_name", f"{dim}_id"]) or dim
                dims_map[dim] = {"field": dim_src}
            binding["dimensions"] = dims_map
        projection_fields[target] = binding

    return {
        "schema_version": ADAPTER_SCHEMA_VERSION,
        "parser": {"template_id": template_id, "record_sets": ["default"]},
        "outputs": [
            {
                "check_item_id": check_item.id,
                "check_item_version_id": check_item.version_id,
                "source_record_set": "default",
                "empty_status": "valid_empty",
                "projection": {"fields": projection_fields},
            }
        ],
    }


def _load_rules_for_check_item(
    check_item: CheckItemDefinition,
    *,
    rules_override: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Load active or compiled EventRules for simulation, applying any user-requested overrides."""
    if rules_override:
        return [dict(r) for r in rules_override if isinstance(r, dict)]
    active_rules = [
        dict(r)
        for r in EventRuleRepository().list_versions(status="active", limit=500)
        if str(r.get("check_item_version_id") or "") == str(check_item.version_id)
        or str(r.get("check_item_id") or "") == str(check_item.id)
    ]
    if active_rules:
        return active_rules
    try:
        candidates = CanonicalRuleContextService().generate_candidates(check_item.version_id)
        return [dict(r) for r in candidates.get("event_rules") or [] if isinstance(r, dict)]
    except Exception:
        return []


def simulate_patrol(
    *,
    template_text: str,
    samples: list[dict[str, Any]],
    check_item: CheckItemDefinition | None,
    vendor: str,
    model: str,
    command: str,
    adapter_spec: dict[str, Any] | None = None,
    rules_override: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Run the real Gen-4 patrol pipeline (TextFSM -> V2 Adapter -> Normalizer -> CurrentState) in memory."""
    from src.apps.inspection.backend.patrol_batch_service import evaluate_current_state

    errors: list[str] = []
    warnings: list[str] = []

    is_structured = check_item is None or check_item.result_mode == "structured"
    if not is_structured:
        return {
            "mode": check_item.result_mode if check_item else "normalized_diff",
            "textfsm": None,
            "adapter_spec": None,
            "adapter_valid": True,
            "observations": [],
            "findings": [],
            "rules_used": [],
            "summary": {
                "sample_count": len(samples),
                "parsed_row_count": 0,
                "observation_count": 0,
                "abnormal_count": 0,
                "unmatched_line_count": 0,
            },
            "errors": [],
            "warnings": ["当前检查项为文本对比/哈希模式，无需 TextFSM 解析，可直接发布适配。"],
            "ready_to_publish": bool(check_item),
        }

    textfsm_result = test_textfsm(template_text, samples)
    if not textfsm_result["compiled"]:
        errors.append(str(textfsm_result["error"]))
    for s_res in textfsm_result["samples"]:
        if s_res.get("error"):
            errors.append(f"样本 {s_res['device_name']} {s_res['error']}")
    if textfsm_result["negative_violations"] > 0:
        errors.append(f"有 {textfsm_result['negative_violations']} 份负样本被误匹配为业务数据")
    if (
        textfsm_result["total_rows"] == 0
        and textfsm_result["compiled"]
        and not any(s_res.get("error") for s_res in textfsm_result["samples"])
    ):
        errors.append("所有正样本均未提取到任何结构化记录，请检查 TextFSM 规则")

    if check_item is None:
        return {
            "mode": "structured",
            "textfsm": textfsm_result,
            "adapter_spec": None,
            "adapter_valid": False,
            "observations": [],
            "findings": [],
            "rules_used": [],
            "summary": {
                "sample_count": len(samples),
                "parsed_row_count": textfsm_result["total_rows"],
                "observation_count": 0,
                "abnormal_count": 0,
                "unmatched_line_count": sum(
                    len(s.get("unmatched_lines") or []) for s in textfsm_result["samples"]
                ),
            },
            "errors": [*errors, "尚未绑定目标检查项，请在顶部选择一个检查项后再验证发布"],
            "warnings": warnings,
            "ready_to_publish": False,
        }

    # Build or normalize V2 CommandAdapter
    effective_adapter = dict(adapter_spec) if adapter_spec else auto_build_v2_adapter(template_text, check_item)
    check_item_meta = {
        check_item.id: {
            "version_id": check_item.version_id,
            "canonical_contract": check_item.canonical_contract,
        }
    }
    adapter_valid = False
    try:
        effective_adapter = validate_adapter_spec(
            effective_adapter,
            check_item_ids=[check_item.id],
            check_items=check_item_meta,
            require_pinned_check_item_versions=True,
        )
        adapter_valid = True
    except CommandAdapterError as exc:
        errors.append(f"V2 命令适配器校验未通过：{exc}")

    observations_out: list[dict[str, Any]] = []
    if textfsm_result["compiled"] and adapter_valid:
        now_iso = datetime.now(timezone.utc).isoformat()
        for sample_res in textfsm_result["samples"]:
            if sample_res["role"] == "negative" or sample_res.get("error"):
                continue
            device_id = str(sample_res.get("device_id") or sample_res["sample_id"])
            rs_names = {"default"}
            for rs in (effective_adapter.get("parser") or {}).get("record_sets") or []:
                if str(rs).strip():
                    rs_names.add(str(rs).strip())
            for out in effective_adapter.get("outputs") or []:
                if isinstance(out, dict) and str(out.get("source_record_set") or "").strip():
                    rs_names.add(str(out["source_record_set"]).strip())
            record_sets_payload = {name: sample_res["rows"] for name in rs_names}
            try:
                batches = execute_adapter(
                    effective_adapter,
                    record_sets=record_sets_payload,
                    check_items=check_item_meta,
                    device_id=device_id,
                    adapter_version_id="studio-preview",
                    require_pinned_check_item_versions=True,
                )
            except CommandAdapterError as exc:
                errors.append(f"样本 {sample_res['device_name']} 适配映射报错：{exc}")
                continue
            for batch in batches:
                if batch.quality_status != "complete":
                    errors.append(
                        f"样本 {sample_res['device_name']} 标准映射不完整 ({batch.quality_status})："
                        + "; ".join(batch.errors or ("字段缺失或值无效",))
                    )
            snapshot_stub = {
                "id": sample_res["sample_id"],
                "device_id": device_id,
                "device_name": sample_res["device_name"],
                "vendor": vendor,
                "model": model,
                "command": command,
                "canonical_command": command,
                "collected_at": now_iso,
                "observed_at": now_iso,
            }
            try:
                obs_objs = project_adapter_batches_to_observations(
                    batches,
                    check_items={check_item.id: check_item},
                    snapshot=snapshot_stub,
                    mode=PRODUCTION_MODE,
                    source="studio_simulation",
                    dataset_id=None,
                    command_adapter_id="studio-preview",
                    command_adapter_version_id="studio-preview",
                )
                for obs in obs_objs:
                    observations_out.append(
                        {
                            "device_id": obs.device_id,
                            "device_name": sample_res["device_name"],
                            "entity_type": obs.entity_type,
                            "entity_key": obs.entity_key,
                            "field": obs.field_name,
                            "observation_type": obs.observation_type,
                            "value": obs.value,
                            "unit": obs.unit,
                            "dimensions": dict(obs.dimensions or {}),
                            "observed_at": obs.observed_at,
                            "command": command,
                            "check_item_id": check_item.id,
                            "check_item_version_id": check_item.version_id,
                        }
                    )
            except Exception as exc:
                errors.append(f"样本 {sample_res['device_name']} 标准化投影失败：{exc}")

    rules_used = _load_rules_for_check_item(check_item, rules_override=rules_override)
    findings: list[dict[str, Any]] = []
    if observations_out:
        eval_res = evaluate_current_state(
            observations_out,
            rules_used,
            rule_source="studio_simulation",
        )
        for finding in eval_res.get("findings") or []:
            findings.append(
                {
                    "device_id": finding.get("device_id"),
                    "entity_type": finding.get("entity_type"),
                    "entity_key": finding.get("entity_key"),
                    "field": finding.get("field"),
                    "value": finding.get("value"),
                    "status": "异常",
                    "event_type": finding.get("event_type"),
                    "message": finding.get("message") or finding.get("summary") or "触发异常规则",
                    "rule_name": finding.get("rule_name") or finding.get("name"),
                }
            )

    unmatched_count = sum(
        len(s.get("unmatched_lines") or []) for s in textfsm_result["samples"]
    )
    if unmatched_count > 0:
        warnings.append(f"样本中有 {unmatched_count} 行非空原文未进入结构化结果（如表头/汇总行可忽略，请人工确认）。")

    return {
        "mode": "structured",
        "textfsm": textfsm_result,
        "adapter_spec": effective_adapter,
        "adapter_valid": adapter_valid,
        "observations": observations_out[:200],
        "findings": findings[:200],
        "rules_used": [
            {
                "name": str(r.get("rule_name") or r.get("name") or r.get("event_type") or ""),
                "event_type": str(r.get("event_type") or ""),
                "condition": r.get("condition") or r.get("condition_json") or {},
                "description": str(r.get("description") or ""),
            }
            for r in rules_used[:20]
        ],
        "summary": {
            "sample_count": len(samples),
            "parsed_row_count": textfsm_result["total_rows"],
            "observation_count": len(observations_out),
            "abnormal_count": len(findings),
            "unmatched_line_count": unmatched_count,
        },
        "errors": errors,
        "warnings": warnings,
        "ready_to_publish": len(errors) == 0 and len(observations_out) > 0,
    }


def search_existing_templates(
    *,
    vendor: str = "",
    query: str = "",
    limit: int = 5,
) -> list[dict[str, Any]]:
    """Search active TextFSM templates in DB to reuse or learn vendor syntax patterns."""
    q_norm = str(query or "").strip().casefold()
    v_norm = str(vendor or "").strip().casefold()
    with get_db_session() as db:
        rows = (
            db.query(ParserTemplate)
            .filter(ParserTemplate.status == "active")
            .order_by(ParserTemplate.updated_at.desc())
            .limit(200)
            .all()
        )
        scored: list[tuple[int, dict[str, Any]]] = []
        for row in rows:
            score = 0
            if v_norm and v_norm in str(row.vendor or "").casefold():
                score += 3
            cmd = str(row.canonical_command or "").casefold()
            if q_norm:
                if q_norm == cmd:
                    score += 10
                elif q_norm in cmd:
                    score += 5
                else:
                    tokens = [t for t in q_norm.split() if len(t) >= 3]
                    score += sum(1 for t in tokens if t in cmd)
            if score > 0 or not q_norm:
                scored.append(
                    (
                        score,
                        {
                            "template_id": str(row.id),
                            "vendor": str(row.vendor or ""),
                            "model": str(row.model or row.profile or ""),
                            "canonical_command": str(row.canonical_command or ""),
                            "version": str(row.version or ""),
                            "template_text": _unwrap_template_text(str(row.template_text or "")),
                        },
                    )
                )
        scored.sort(key=lambda pair: pair[0], reverse=True)
        return [item for _, item in scored[:limit]]


def load_studio_context(
    *,
    job_id: str,
    unit_id: str,
    check_item_id_override: str | None = None,
) -> dict[str, Any]:
    """Load complete studio context for one command production unit."""
    catalog = CheckItemCatalogRepository().load_active()
    catalog_by_id = {item.id: item for item in catalog.check_items}

    with get_db_session() as db:
        unit = db.get(RuleAssetCommandUnitRecord, unit_id)
        if unit is None or str(unit.offline_job_id) != str(job_id):
            raise ValueError("命令制作单元不存在")
        unit_dict = {
            "id": str(unit.id),
            "offline_job_id": str(unit.offline_job_id),
            "vendor": str(unit.vendor or ""),
            "model": str(unit.model or unit.family or ""),
            "family": str(unit.family or ""),
            "canonical_command": str(unit.canonical_command or ""),
            "parser_job_id": str(unit.parser_job_id or ""),
            "parser_template_id": str(unit.parser_template_id or ""),
            "sample_count": int(unit.sample_count or 0),
            "device_count": int(unit.device_count or 0),
        }
        source_job = db.get(OfflinePatrolJobRecord, str(unit.offline_job_id))
        assoc: dict[str, Any] = {}
        if source_job is not None:
            from src.apps.rule_governance.backend.rule_control.command_asset_units import (
                RuleAssetCommandUnitService,
            )

            assoc = dict(
                RuleAssetCommandUnitService._preproduction_association_for_row(unit, source_job)
                or {}
            )
        linked_check_item_id = (
            str(check_item_id_override or "").strip()
            or str(unit.check_item_id or "").strip()
            or str(assoc.get("check_item_id") or "").strip()
        )
        # Also look up active implementation link if already published
        existing_template_text = ""
        existing_adapter_spec: dict[str, Any] | None = None
        if unit.parser_template_id:
            tpl = db.get(ParserTemplate, str(unit.parser_template_id))
            if tpl and tpl.template_text:
                existing_template_text = _unwrap_template_text(str(tpl.template_text))
        if not existing_template_text:
            tpl = (
                db.query(ParserTemplate)
                .filter(
                    ParserTemplate.vendor == unit.vendor,
                    ParserTemplate.canonical_command == unit.canonical_command,
                    ParserTemplate.status == "active",
                )
                .order_by(ParserTemplate.created_at.desc())
                .first()
            )
            if tpl and tpl.template_text:
                existing_template_text = _unwrap_template_text(str(tpl.template_text))

        # Look up an active implementation serving this vendor + command (for default check item / adapter)
        for impl in catalog.implementations:
            vendors = {str(v).casefold() for v in impl.match.get("vendors") or []}
            cmds = {str(c.command).strip().casefold() for c in impl.commands}
            if (
                unit_dict["vendor"].casefold() in vendors
                and unit_dict["canonical_command"].strip().casefold() in cmds
                and impl.check_item_ids
            ):
                if not linked_check_item_id:
                    linked_check_item_id = impl.check_item_ids[0]
                if existing_adapter_spec is None and (
                    not linked_check_item_id or linked_check_item_id in impl.check_item_ids
                ):
                    if (
                        isinstance(impl.adapter_spec, dict)
                        and impl.adapter_spec.get("schema_version") == ADAPTER_SCHEMA_VERSION
                        and impl.adapter_spec.get("outputs")
                    ):
                        existing_adapter_spec = dict(impl.adapter_spec)
                if linked_check_item_id and existing_adapter_spec is not None:
                    break

    samples: list[dict[str, Any]] = []
    if unit_dict["parser_job_id"]:
        try:
            ParserSampleRepository().sanitize_pending_samples(
                job_id=unit_dict["parser_job_id"], limit=200
            )
        except Exception:
            pass
        job = ParserJobRepository().get_job(
            unit_dict["parser_job_id"], include_sanitized_payload=True
        )
        if job:
            for item in job.get("samples") or []:
                samples.append(
                    {
                        "id": str(item.get("id") or ""),
                        "device_id": str(item.get("device_id") or ""),
                        "device_name": str(item.get("device_name") or item.get("device_id") or "样本设备"),
                        "sample_role": str(item.get("sample_role") or "generation"),
                        "sanitized_text": str(item.get("sanitized_text") or ""),
                        "line_count": len(str(item.get("sanitized_text") or "").splitlines()),
                        "sha256": hashlib.sha256(
                            str(item.get("sanitized_text") or "").encode("utf-8")
                        ).hexdigest()[:12],
                    }
                )

    if not samples:
        # Fallback: load sanitized CLI snapshots directly from the offline source job periods
        with get_db_session() as db:
            periods = (
                db.query(OfflinePatrolPeriodRecord)
                .filter(OfflinePatrolPeriodRecord.job_id == str(job_id))
                .all()
            )
            run_ids = [str(p.patrol_run_id) for p in periods if p.patrol_run_id]
            dataset_ids = [str(p.dataset_id) for p in periods if p.dataset_id]
            snap_query = db.query(CommandSnapshot)
            if run_ids:
                snap_query = snap_query.filter(CommandSnapshot.run_id.in_(run_ids))
            elif dataset_ids:
                snap_query = snap_query.filter(CommandSnapshot.dataset_id.in_(dataset_ids))
            else:
                snap_query = None

            if snap_query is not None:
                target_cmd = unit_dict["canonical_command"].strip().casefold()
                target_vendor = unit_dict["vendor"].strip().casefold()
                target_model = unit_dict["model"].strip().casefold()
                all_snaps = (
                    snap_query.order_by(CommandSnapshot.created_at.desc()).limit(500).all()
                )
                matched_exact: list[CommandSnapshot] = []
                matched_vendor: list[CommandSnapshot] = []
                for snap in all_snaps:
                    snap_cmd = str(snap.canonical_command or snap.command or "").strip().casefold()
                    if snap_cmd != target_cmd:
                        continue
                    snap_vendor = str(snap.vendor or "").strip().casefold()
                    if target_vendor and snap_vendor and snap_vendor != target_vendor:
                        continue
                    snap_model = str(snap.model or "").strip().casefold()
                    if target_model and snap_model == target_model:
                        matched_exact.append(snap)
                    else:
                        matched_vendor.append(snap)
                chosen = matched_exact or matched_vendor
                seen_hashes: set[str] = set()
                for snap in chosen[:20]:
                    prep = (
                        (snap.metadata_json or {}).get("rule_source_preparation")
                        if isinstance(snap.metadata_json, dict)
                        else None
                    )
                    if isinstance(prep, dict) and prep.get("text") is not None:
                        sanitized_text = str(prep.get("text") or "")
                    else:
                        sanitized_text = sanitize_parser_sample(str(snap.raw_text or "")).text
                    digest = hashlib.sha256(sanitized_text.encode("utf-8")).hexdigest()[:12]
                    dedup_key = f"{snap.device_id}:{digest}"
                    if dedup_key in seen_hashes:
                        continue
                    seen_hashes.add(dedup_key)
                    samples.append(
                        {
                            "id": str(snap.id),
                            "device_id": str(snap.device_id or ""),
                            "device_name": str(snap.device_name or snap.device_id or "样本设备"),
                            "sample_role": "generation",
                            "sanitized_text": sanitized_text,
                            "line_count": len(sanitized_text.splitlines()),
                            "sha256": digest,
                        }
                    )

    check_item = catalog_by_id.get(linked_check_item_id) if linked_check_item_id else None
    check_item_view: dict[str, Any] | None = None
    if check_item is not None:
        fields_spec, dim_keys = _contract_target_fields(check_item)
        contract = dict(check_item.canonical_contract or {})
        check_item_view = {
            "id": check_item.id,
            "version_id": check_item.version_id,
            "name": check_item.name,
            "category": check_item.category,
            "description": check_item.description,
            "result_mode": check_item.result_mode,
            "assessment_mode": check_item.assessment_mode,
            "value_contract": contract.get("value_contract"),
            "primary_keys": dim_keys,
            "identity_dimension_rules": dict(contract.get("identity_dimension_rules") or {}),
            "fields": fields_spec,
            "dimensions": dim_keys,
        }

    available_check_items = [
        {
            "id": item.id,
            "name": item.name,
            "category": item.category,
            "result_mode": item.result_mode,
        }
        for item in sorted(catalog.check_items, key=lambda x: (x.category, x.name))
    ]

    return {
        "unit": unit_dict,
        "samples": samples,
        "check_item": check_item,
        "check_item_view": check_item_view,
        "available_check_items": available_check_items,
        "existing_template_text": existing_template_text,
        "existing_adapter_spec": existing_adapter_spec,
    }
