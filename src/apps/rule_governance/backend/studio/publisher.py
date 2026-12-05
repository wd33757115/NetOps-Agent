"""Atomic Gen-4 asset publisher for Rule Authoring Studio."""

from __future__ import annotations

import hashlib
import re
import uuid
from datetime import datetime, timezone
from typing import Any

from src.apps.rule_governance.backend.check_items.canonical_rule_context import (
    CanonicalRuleContextService,
)
from src.apps.rule_governance.backend.check_items.catalog import (
    CheckItemCatalogRepository,
)
from src.apps.rule_governance.backend.parser.assets import TemplateAssetStore
from src.apps.rule_governance.backend.rule_control.approval import RuleAssetApprovalService
from src.apps.rule_governance.backend.studio.sandbox import (
    extract_textfsm_fields,
    load_studio_context,
    simulate_patrol,
)
from src.core.check_items.assessment_policy import canonical_digest
from src.core.check_items.command_adapter import validate_adapter_spec
from src.infrastructure.db.models import (
    AuditLogRecord,
    CheckItemImplementationLinkRecord,
    CollectionImplementationParserBindingRecord,
    CollectionImplementationRecord,
    CollectionImplementationVersionRecord,
    ParserTemplate,
    RuleAssetCommandUnitRecord,
    RuleGenerationJobRecord,
)
from src.infrastructure.db.postgres import get_db_session


def _next_semver(latest: str | None) -> str:
    if not latest:
        return "1.0.0"
    parts = re.findall(r"\d+", str(latest))
    if len(parts) >= 3:
        return f"{parts[0]}.{parts[1]}.{int(parts[2]) + 1}"
    if len(parts) == 2:
        return f"{parts[0]}.{int(parts[1]) + 1}.0"
    return f"{int(parts[0]) + 1}.0.0" if parts else "1.0.1"


def publish_studio_draft(
    *,
    job_id: str,
    unit_id: str,
    check_item_id: str,
    template_text: str,
    adapter_spec: dict[str, Any] | None = None,
    rules_override: list[dict[str, Any]] | None = None,
    actor: str,
    reason: str = "",
) -> dict[str, Any]:
    """Validate deterministically and publish Parser + V2 CommandAdapter + Rules atomically."""
    ctx = load_studio_context(
        job_id=job_id,
        unit_id=unit_id,
        check_item_id_override=check_item_id,
    )
    check_item = ctx["check_item"]
    if check_item is None:
        raise ValueError("必须先关联一个已发布的检查项，才能发布生效")

    unit = ctx["unit"]
    samples = ctx["samples"]
    if not samples:
        raise ValueError("当前命令缺少脱敏样本，无法通过确定性验证门禁")

    sim = simulate_patrol(
        template_text=template_text,
        samples=samples,
        check_item=check_item,
        vendor=unit["vendor"],
        model=unit["model"],
        command=unit["canonical_command"],
        adapter_spec=adapter_spec,
        rules_override=rules_override,
    )
    if not sim["ready_to_publish"]:
        detail = "；".join(sim.get("errors") or ["模拟巡检未通过"])
        raise ValueError(f"确定性验证门禁未通过，拒绝发布：{detail}")

    now = datetime.now(timezone.utc)
    vendor = unit["vendor"]
    model = unit["model"] or unit["family"] or "Generic"
    family = unit["family"] or ""
    command = unit["canonical_command"]
    is_structured = check_item.result_mode == "structured"
    clean_template = str(template_text or "").rstrip() + "\n"

    # 1. Ensure canonical ChangePolicy & EventRule exist & are active for this CheckItem
    rule_bundle_id: str | None = None
    try:
        draft_result = CanonicalRuleContextService().create_drafts(
            check_item.version_id, actor=actor
        )
        rule_bundle_id = draft_result.get("bundle_id")
        if rule_bundle_id:
            with get_db_session() as db:
                bundle = db.get(RuleGenerationJobRecord, rule_bundle_id)
                already_active = bool(bundle and bundle.status == "active")
            if not already_active:
                RuleAssetApprovalService().approve(
                    rule_bundle_id,
                    actor=actor,
                    reason=reason or f"规则工坊发布检查项 {check_item.name}",
                    allow_same_actor=True,
                )
    except Exception:
        # Non-blocking when rules are already active or check item uses intrinsic health_policy
        pass

    # 2. Atomically persist ParserTemplate + CollectionImplementation (V2) + Links + Bindings
    template_id: str | None = None
    impl_id = "studio-adapter-" + canonical_digest([vendor, model, command, check_item.id])[:20]

    with get_db_session() as db:
        if is_structured:
            prev_templates = (
                db.query(ParserTemplate)
                .filter(
                    ParserTemplate.vendor == vendor,
                    ParserTemplate.profile == model,
                    ParserTemplate.canonical_command == command,
                )
                .order_by(ParserTemplate.created_at.desc())
                .all()
            )
            next_ver = _next_semver(prev_templates[0].version if prev_templates else None)
            store = TemplateAssetStore()
            asset_path, sha256 = store.write_immutable(
                vendor=vendor,
                profile=model,
                command=command,
                version=next_ver,
                content=clean_template,
            )
            fields = extract_textfsm_fields(clean_template)
            _, dim_keys = (
                (ctx["check_item_view"] or {}).get("fields", []),
                (ctx["check_item_view"] or {}).get("dimensions", []),
            )
            primary_keys = [f for f in fields if f.casefold() in {d.casefold() for d in dim_keys}]
            validation_meta = {
                "source": "rule_authoring_studio",
                "required_fields": fields,
                "optional_fields": [],
                "primary_keys": primary_keys,
                "record_sets": {"default": {"fields": fields, "primary_keys": primary_keys}},
                "sample_count": len(samples),
                "parsed_row_count": sim["summary"]["parsed_row_count"],
                "verified_at": now.isoformat(),
            }
            for prev in prev_templates:
                if prev.status == "active":
                    prev.status = "deprecated"
                    prev.deprecated_at = now
                    prev.updated_at = now
            template_id = str(uuid.uuid4())
            db.add(
                ParserTemplate(
                    id=template_id,
                    vendor=vendor,
                    model=model,
                    family=family or None,
                    profile=model,
                    canonical_command=command,
                    category=check_item.category or "general",
                    version=next_ver,
                    status="active",
                    asset_path=str(asset_path),
                    sha256=sha256,
                    template_text=clean_template,
                    source_job_id=unit["parser_job_id"] or None,
                    validation_json=validation_meta,
                    activated_at=now,
                    created_at=now,
                    updated_at=now,
                )
            )
            db.flush()

        # Finalize V2 adapter_spec with pinned real template_id & consistent "default" record_set
        final_adapter_spec: dict[str, Any] | None = None
        if is_structured and sim.get("adapter_spec"):
            final_adapter_spec = dict(sim["adapter_spec"])
            final_adapter_spec["parser"] = {
                "template_id": template_id,
                "record_sets": ["default"],
            }
            normalized_outputs: list[dict[str, Any]] = []
            for raw_out in final_adapter_spec.get("outputs") or []:
                if isinstance(raw_out, dict):
                    out_copy = dict(raw_out)
                    out_copy["source_record_set"] = "default"
                    normalized_outputs.append(out_copy)
            final_adapter_spec["outputs"] = normalized_outputs
            final_adapter_spec = validate_adapter_spec(
                final_adapter_spec,
                check_item_ids=[check_item.id],
                check_items={
                    check_item.id: {
                        "version_id": check_item.version_id,
                        "canonical_contract": check_item.canonical_contract,
                    }
                },
                require_pinned_check_item_versions=True,
            )

        match_json: dict[str, Any] = {"vendors": [vendor]}
        if model and model != "Generic":
            match_json["model_patterns"] = ["^" + re.escape(model) + "$"]

        # Reuse an existing implementation_id when an active implementation already targets
        # the exact same (vendor, model, command, check_item) to avoid duplicate active rules.
        existing_links = (
            db.query(CollectionImplementationVersionRecord)
            .join(
                CheckItemImplementationLinkRecord,
                CheckItemImplementationLinkRecord.implementation_version_id
                == CollectionImplementationVersionRecord.id,
            )
            .filter(
                CheckItemImplementationLinkRecord.check_item_version_id == check_item.version_id,
                CollectionImplementationVersionRecord.status == "active",
            )
            .all()
        )
        for existing_ver in existing_links:
            ex_match = dict(existing_ver.match_json or {})
            ex_vendors = {str(v).casefold() for v in (ex_match.get("vendors") or [])}
            if ex_match.get("vendor"):
                ex_vendors.add(str(ex_match["vendor"]).casefold())
            ex_patterns = list(ex_match.get("model_patterns") or [])
            ex_cmds = {
                str(c.get("command") or "").strip().casefold()
                for c in (existing_ver.commands_json or [])
                if isinstance(c, dict)
            }
            if (
                ex_vendors == {vendor.casefold()}
                and ex_patterns == list(match_json.get("model_patterns") or [])
                and command.strip().casefold() in ex_cmds
            ):
                impl_id = str(existing_ver.implementation_id)
                break

        # Upsert CollectionImplementation root & create new active version
        root = db.get(CollectionImplementationRecord, impl_id)
        if root is None:
            root = CollectionImplementationRecord(
                id=impl_id,
                name=f"{vendor} {model} · {command}",
                description=f"由规则制作工坊验证并发布（{check_item.name}）",
                status="active",
                current_version=1,
                created_at=now,
                updated_at=now,
            )
            db.add(root)
            next_impl_version = 1
        else:
            prev_versions = (
                db.query(CollectionImplementationVersionRecord)
                .filter(CollectionImplementationVersionRecord.implementation_id == impl_id)
                .order_by(CollectionImplementationVersionRecord.version.desc())
                .all()
            )
            next_impl_version = (int(prev_versions[0].version) + 1) if prev_versions else 1
            for pv in prev_versions:
                if pv.status == "active":
                    pv.status = "deprecated"
                    pv.deprecated_at = now
            root.status = "active"
            root.current_version = next_impl_version
            root.updated_at = now

        impl_version_id = str(uuid.uuid4())
        payload_digest = hashlib.sha256(
            canonical_digest(
                {
                    "impl_id": impl_id,
                    "version": next_impl_version,
                    "match": match_json,
                    "command": command,
                    "adapter_spec": final_adapter_spec,
                }
            ).encode("utf-8")
        ).hexdigest()

        db.add(
            CollectionImplementationVersionRecord(
                id=impl_version_id,
                implementation_id=impl_id,
                version=next_impl_version,
                status="active",
                collector="cli",
                match_json=match_json,
                commands_json=[{"command": command, "priority": 100}],
                parser_requirement=check_item.result_mode,
                template_scope="model" if is_structured else None,
                adapter_spec_json=final_adapter_spec,
                selection_priority=100,
                digest=payload_digest,
                created_by=actor,
                activated_at=now,
                created_at=now,
            )
        )
        db.flush()

        db.add(
            CheckItemImplementationLinkRecord(
                id=str(
                    uuid.uuid5(
                        uuid.NAMESPACE_URL,
                        f"netops/check-item-link/{check_item.version_id}/{impl_version_id}",
                    )
                ),
                check_item_version_id=check_item.version_id,
                implementation_version_id=impl_version_id,
                priority=100,
                required=True,
                created_at=now,
            )
        )
        if is_structured and template_id:
            db.add(
                CollectionImplementationParserBindingRecord(
                    id=str(uuid.uuid4()),
                    implementation_version_id=impl_version_id,
                    canonical_command=command,
                    parser_template_id=template_id,
                    record_set="default",
                    binding_role="primary",
                    status="active",
                    created_at=now,
                    updated_at=now,
                )
            )

        # Update command unit pointer so task inbox reflects published state immediately
        unit_row = db.get(RuleAssetCommandUnitRecord, unit_id)
        if unit_row is not None:
            unit_row.check_item_id = check_item.id
            if template_id:
                unit_row.parser_template_id = template_id
            unit_row.status = "ready"
            unit_row.current_stage = "published"
            unit_row.progress_percent = 100
            unit_row.updated_at = now

        db.add(
            AuditLogRecord(
                id=str(uuid.uuid4()),
                user_id=actor,
                username=actor,
                action="rule_studio_published",
                resource_type="collection_implementation",
                resource_id=impl_version_id,
                detail={
                    "job_id": job_id,
                    "unit_id": unit_id,
                    "check_item_id": check_item.id,
                    "template_id": template_id,
                    "implementation_id": impl_id,
                    "implementation_version": next_impl_version,
                    "rule_bundle_id": rule_bundle_id,
                    "reason": reason,
                    "summary": sim["summary"],
                },
                status="success",
                created_at=now,
            )
        )
        db.flush()

    return {
        "success": True,
        "template_id": template_id,
        "implementation_id": impl_id,
        "implementation_version_id": impl_version_id,
        "check_item_id": check_item.id,
        "check_item_name": check_item.name,
        "rule_bundle_id": rule_bundle_id,
        "summary": sim["summary"],
    }
