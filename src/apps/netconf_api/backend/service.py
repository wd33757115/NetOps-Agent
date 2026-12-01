"""NETCONF API definitions: drafts, published versions, device capabilities and trials.

A definition is edited as a draft and published as an immutable version; consumers use
the published versions only (``published``). Publishing checks the definition against
its check item's Values in rule governance, so a published definition always yields the
same Value rows the CLI implementation does. A trial runs a definition (published or
draft) against one inventory device over the platform's read-only NETCONF session and
keeps the rows and problems it gave.

Devices come from the platform inventory: the App passes the device's username and
credential reference, and the platform resolves the password server-side. A first-seen
830 host key is recorded the way topology discovery records port 22 keys; a changed key
stops the session until it is confirmed in the SSH terminal App.
"""

from __future__ import annotations

import hashlib
import json
from contextlib import contextmanager
from dataclasses import asdict
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs
from uuid import uuid4
from xml.etree.ElementTree import Element, SubElement, tostring

from fastapi import HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import func, select

from . import mapping, schema_explorer, standard
from .models import (
    Capability,
    Definition,
    DefinitionVersion,
    StandardMappingRecord,
    StandardMappingVersion,
    Trial,
    now,
)

APP_ID = "netconf-api"
SEEDS = Path(__file__).resolve().parent / "seeds"
MAX_REPLY_BYTES = 16 * 1024 * 1024
TRIAL_ROWS = 5000  # rows kept per trial; the counts are always whole
RULES_SOURCE = "published"  # tests read the catalog shipped with rule governance ("shipped")


class Draft(BaseModel):
    body: dict[str, Any]
    revision: int = Field(ge=0)  # 0 creates a new definition


class Publish(BaseModel):
    revision: int = Field(ge=1)
    note: str = Field(default="", max_length=500)


class Discard(BaseModel):
    revision: int = Field(ge=1)


class BrowseRequest(BaseModel):
    namespace: str = Field(min_length=1, max_length=300)
    path: list[str] = Field(min_length=1, max_length=20)  # from the top element down
    datastore: str = "state"  # state: <get>; running: <get-config> of running


class TrialRequest(BaseModel):
    device_id: str = Field(min_length=1, max_length=64)
    definition_id: str = Field(min_length=1, max_length=120)
    draft: bool = False  # run the draft instead of the published version


class StandardDraft(BaseModel):
    body: dict[str, Any] | None = None
    yaml_text: str | None = None
    revision: int = Field(ge=0)  # 0 creates a new standard mapping


class StandardTrialRequest(BaseModel):
    device_id: str | None = Field(default=None, max_length=64)
    address: str | None = Field(default=None, max_length=128)
    port: int = Field(default=830, ge=1, le=65535)
    username: str | None = Field(default=None, max_length=128)
    password: str | None = Field(default=None, max_length=256)
    tables: list[str] | None = None  # None = all tables in the mapping
    draft: bool = False


class SchemaRequest(BaseModel):
    module: str = Field(min_length=1, max_length=128)
    revision: str | None = Field(default=None, max_length=32)


class ProbeRequest(BaseModel):
    address: str = Field(min_length=1, max_length=128)
    port: int = Field(default=830, ge=1, le=65535)
    username: str | None = Field(default=None, max_length=128)
    password: str | None = Field(default=None, max_length=256)


class DirectBrowseRequest(BaseModel):
    device_id: str | None = Field(default=None, max_length=64)
    address: str | None = Field(default=None, max_length=128)
    port: int = Field(default=830, ge=1, le=65535)
    username: str | None = Field(default=None, max_length=128)
    password: str | None = Field(default=None, max_length=256)
    namespace: str = Field(min_length=1, max_length=300)
    path: list[str] = Field(min_length=1, max_length=20)
    datastore: str = "state"


class DirectSchemaRequest(BaseModel):
    device_id: str | None = Field(default=None, max_length=64)
    address: str | None = Field(default=None, max_length=128)
    port: int = Field(default=830, ge=1, le=65535)
    username: str | None = Field(default=None, max_length=128)
    password: str | None = Field(default=None, max_length=256)
    module: str = Field(min_length=1, max_length=128)
    revision: str | None = Field(default=None, max_length=32)


class StandardImportRequest(BaseModel):
    id: str = Field(min_length=2, max_length=80)
    yaml_text: str = Field(min_length=1, max_length=500_000)
    overwrite: bool = False
    publish: bool = False
    note: str = Field(default="", max_length=500)


class SampleLeavesRequest(BaseModel):
    device_id: str | None = Field(default=None, max_length=64)
    address: str | None = Field(default=None, max_length=128)
    port: int = Field(default=830, ge=1, le=65535)
    username: str | None = Field(default=None, max_length=128)
    password: str | None = Field(default=None, max_length=256)
    namespace: str = Field(min_length=1, max_length=300)
    namespaces: dict[str, str] = Field(default_factory=dict)
    path: str = Field(min_length=1, max_length=300)


@contextmanager
def sessions():
    from sqlalchemy.orm import Session

    from src.platform.kernel.migrations import business_engine

    with Session(business_engine()) as session, session.begin():
        yield session


def digest(body):
    text = json.dumps(body, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _load(body):
    try:
        return mapping.load(body)
    except mapping.DefinitionError as exc:
        raise HTTPException(422, f"定义不可用：{exc}") from None


def _published_bodies(session):
    rows = session.execute(
        select(DefinitionVersion)
        .join(
            Definition,
            (Definition.id == DefinitionVersion.definition_id)
            & (Definition.published_version == DefinitionVersion.version),
        )
        .order_by(DefinitionVersion.definition_id)
    ).scalars()
    return {row.definition_id: row for row in rows}


def published(session=None):
    """The published definitions by id (what consumers read)."""
    if session is None:
        with sessions() as session:
            return published(session)
    return mapping.load_all(row.body for row in _published_bodies(session).values())


def published_versions(session=None):
    """{id: (definition, version, sha256)} of the published definitions."""
    if session is None:
        with sessions() as session:
            return published_versions(session)
    rows = _published_bodies(session)
    definitions = mapping.load_all(row.body for row in rows.values())
    return {key: (definitions[key], row.version, row.sha256) for key, row in rows.items()}


def _owned(session, definition_id, *, lock=False):
    row = session.get(Definition, definition_id, with_for_update=lock)
    if row is None:
        raise HTTPException(404, "定义不存在")
    return row


def _stale(row, revision):
    if row.revision != revision:
        raise HTTPException(409, "定义已被修改，请刷新后重试")


def _summary(row, version):
    body = row.draft or (version.body if version else {})
    return {
        "id": row.id,
        "check_item": body.get("check_item"),
        "vendor": body.get("vendor"),
        "platforms": body.get("platforms") or [],
        "description": body.get("description") or "",
        "module": body.get("module"),
        "published_version": row.published_version,
        "has_draft": row.draft is not None,
        "revision": row.revision,
    }


def list_definitions(actor):
    with sessions() as session:
        versions = _published_bodies(session)
        rows = session.scalars(select(Definition).order_by(Definition.id))
        return [_summary(row, versions.get(row.id)) for row in rows]


def _version_view(row):
    return {
        "version": row.version,
        "sha256": row.sha256,
        "check_item": row.check_item,
        "published_by": row.published_by,
        "published_at": row.published_at.isoformat() if row.published_at else None,
        "note": row.note or "",
    }


def read_definition(actor, definition_id):
    with sessions() as session:
        row = _owned(session, definition_id)
        versions = list(
            session.scalars(
                select(DefinitionVersion)
                .where(DefinitionVersion.definition_id == definition_id)
                .order_by(DefinitionVersion.version.desc())
            )
        )
        current = next((v for v in versions if v.version == row.published_version), None)
        return {
            **_summary(row, current),
            "draft": row.draft,
            "draft_by": row.draft_by,
            "draft_at": row.draft_at.isoformat() if row.draft_at else None,
            "published": {**_version_view(current), "body": current.body} if current else None,
            "versions": [_version_view(v) for v in versions],
        }


def read_version(actor, definition_id, version):
    """One published version with its body (the history keeps every version whole)."""
    with sessions() as session:
        _owned(session, definition_id)
        row = session.get(DefinitionVersion, (definition_id, version))
        if row is None:
            raise HTTPException(404, "该版本不存在")
        return {**_version_view(row), "body": row.body}


def save_draft(actor, definition_id, payload: Draft):
    definition = _load(payload.body)
    if definition.id != definition_id:
        raise HTTPException(422, "定义的 id 与地址不一致")
    with sessions() as session:
        row = session.get(Definition, definition_id, with_for_update=True)
        if row is None:
            if payload.revision != 0:
                raise HTTPException(409, "定义已被删除或尚未创建，请刷新后重试")
            row = Definition(id=definition_id, revision=0)
            session.add(row)
        else:
            _stale(row, payload.revision)
        row.draft, row.draft_by, row.draft_at = payload.body, actor.user_id, now()
        row.revision += 1
        session.flush()
        return {"id": row.id, "revision": row.revision}


def discard_draft(actor, definition_id, payload: Discard):
    with sessions() as session:
        row = _owned(session, definition_id, lock=True)
        _stale(row, payload.revision)
        if row.published_version is None:
            raise HTTPException(409, "从未发布的定义没有可回退的版本")
        row.draft = row.draft_by = row.draft_at = None
        row.revision += 1
        return {"id": row.id, "revision": row.revision}


def _fields(check_item, vendor, platform, model=None):
    from src.apps.rule_governance.runtime import CheckItemSelectionReader, SelectionError

    device = {"vendor": vendor, "platform": platform}
    if model:
        device["model"] = model
    try:
        chosen = (
            CheckItemSelectionReader(source=RULES_SOURCE)
            .select([check_item], device)
            .get(check_item)
        )
    except SelectionError:
        return None
    return chosen.fields if chosen else None


def contract_fields(definition, platform, model=None):
    """The check item's Values (``Selection.fields``) for one device family, or None
    when rule governance publishes no implementation of it there."""
    return _fields(definition.check_item, definition.vendor, platform, model)


def read_contract(actor, check_item, vendor, platform):
    """The Values a definition for this check item must write on one device family, as
    publishing checks them: name, type, required, part of the entry's identity."""
    fields = _fields(check_item, vendor, platform)
    if fields is None:
        raise HTTPException(404, f"规则治理没有为 {vendor} {platform} 发布检查项 {check_item}")
    return {
        "check_item": check_item,
        "vendor": vendor,
        "platform": platform,
        "values": [
            {
                "name": name,
                "value_type": spec.get("value_type"),
                "required": bool(spec.get("required")),
                "identity": bool(spec.get("identity")),
            }
            for name, spec in fields.items()
        ],
    }


def publish(actor, definition_id, payload: Publish):
    with sessions() as session:
        row = _owned(session, definition_id, lock=True)
        _stale(row, payload.revision)
        if row.draft is None:
            raise HTTPException(409, "没有待发布的草稿")
        definition = _load(row.draft)
        bodies = {key: v.body for key, v in _published_bodies(session).items()}
        bodies[definition_id] = row.draft
        try:
            mapping.load_all(bodies.values())
        except mapping.DefinitionError as exc:
            raise HTTPException(422, f"定义不可用：{exc}") from None
        if definition.check_item:
            # One definition serves a check item on a device family: consumers pick it.
            for other in mapping.load_all(bodies.values()).values():
                if (
                    other.id != definition_id
                    and other.check_item == definition.check_item
                    and other.vendor.casefold() == definition.vendor.casefold()
                    and set(other.platforms) & set(definition.platforms)
                ):
                    raise HTTPException(
                        409, f"{other.id} 已为同一设备平台提供 {definition.check_item}"
                    )
            gaps = []
            for platform in definition.platforms:
                fields = contract_fields(definition, platform)
                if fields is None:
                    gaps.append(f"no_contract:{platform}")
                else:
                    gaps += [
                        f"{gap}:{platform}" for gap in mapping.contract_gaps(definition, fields)
                    ]
            if gaps:
                raise HTTPException(409, {"message": "定义与检查项的值不一致", "gaps": gaps})
        latest = session.scalar(
            select(func.max(DefinitionVersion.version)).where(
                DefinitionVersion.definition_id == definition_id
            )
        )
        version = DefinitionVersion(
            definition_id=definition_id,
            version=(latest or 0) + 1,
            body=row.draft,
            sha256=digest(row.draft),
            check_item=definition.check_item,
            published_by=actor.user_id,
            published_at=now(),
            note=payload.note or None,
        )
        session.add(version)
        row.published_version = version.version
        row.draft = row.draft_by = row.draft_at = None
        row.revision += 1
        session.flush()
        return {"id": row.id, "revision": row.revision, **_version_view(version)}


# --- devices ---------------------------------------------------------------------------


def _device(device_id):
    from src.platform.inventory.repository import DeviceRepository

    found = DeviceRepository().get_devices_by_filter(device_id=device_id, status="active")
    if not found:
        raise HTTPException(404, "设备不存在或未启用")
    device = found[0]
    if not device.get("ip") or not device.get("username") or not device.get("credential_ref"):
        raise HTTPException(409, "设备缺少管理地址、用户名或凭据引用")
    return device


def _access(device):
    """One device over NETCONF, logged in with its inventory credential reference."""
    from src.apps.device_access.backend.host_keys import HostKeyStore
    from src.apps.device_access.backend.models import DOMAIN
    from src.platform.device_access.contracts import ConnectionProfile, Target
    from src.platform.device_access.netconf import NETCONF_PORT, NetconfConnector
    from src.platform.device_access.service import DeviceAccessService

    trust = HostKeyStore()

    def verify(target, port, key):
        return trust.verify(target.host, port, key, auto_trust=True, accept_changed=True)

    ref = device["device_id"]
    target = Target(
        ref,
        device["ip"],
        device_id=ref,
        management_domain=DOMAIN,
        display_name=device.get("device_name"),
    )
    profile = ConnectionProfile(
        ref,
        device["username"],
        credential_ref=device["credential_ref"],
        port=NETCONF_PORT,
        max_output_bytes=MAX_REPLY_BYTES,
        platform=device.get("platform"),
    )
    return DeviceAccessService(
        target_resolver=lambda _: target,
        profile_resolver=lambda _: profile,
        netconf=NetconfConnector(host_key_verifier=verify),
    )


@contextmanager
def _netconf(actor, device):
    from src.platform.device_access.contracts import AccessContext, AccessGrant

    ref = device["device_id"]
    context = AccessContext(
        actor.user_id, APP_ID, (AccessGrant(ref, ref, action="device.netconf"),)
    )
    with _access(device).netconf(context, ref, ref) as (session, guard):
        yield session, guard


def _inventory():
    from src.platform.inventory.repository import DeviceRepository

    return DeviceRepository().get_devices_by_filter(status="active")


def _module_list(capabilities):
    """[{name, revision, namespace, category, category_label, is_standard, twin_relevant}]
    the device announces (RFC 6020 module capabilities)."""
    found = {}
    for capability in capabilities:
        namespace, _, query = capability.partition("?")
        params = parse_qs(query)
        for module in params.get("module", []):
            cls = schema_explorer.classify_module(module, namespace)
            found.setdefault(
                module,
                {
                    "name": module,
                    "revision": (params.get("revision") or [None])[0],
                    "namespace": namespace,
                    **cls,
                },
            )
    return [found[name] for name in sorted(found)]


def list_devices(actor):
    """The active inventory devices with their last capability discovery, if any: the
    modules announced, and for the device's vendor and platform which published
    definitions and standard mappings it can serve. No session is opened; discovery is ``discover``."""
    devices = _inventory()
    with sessions() as session:
        recorded = {row.device_id: row for row in session.scalars(select(Capability))}
        definitions = published(session)
        std_versions = _published_standard_bodies(session)
        found = []
        for device in devices:
            vendor = str(device.get("vendor") or "").casefold()
            platform = str(device.get("platform") or "")
            row = recorded.get(device["device_id"])
            capability = None
            matching_std = [
                {
                    "id": mid,
                    "version": v.version,
                    "vendor": v.vendor,
                    "platforms": v.platforms or [],
                    "table_count": v.table_count,
                }
                for mid, v in sorted(std_versions.items())
                if v.vendor.casefold() == vendor and platform in (v.platforms or [])
            ]
            if row is not None:
                capability = _capability_view(row, definitions)
                modules = _module_list(row.capabilities or ())
                announced = {module["name"] for module in modules}
                capability["modules"] = modules
                capability["supports_get_schema"] = "ietf-netconf-monitoring" in announced
                capability["standard_mappings"] = matching_std
                capability["unavailable"] = sorted(
                    (
                        {"id": definition.id, "module": definition.module}
                        for definition in definitions.values()
                        if definition.module
                        and definition.vendor.casefold() == vendor
                        and platform in definition.platforms
                        and definition.module not in announced
                    ),
                    key=lambda item: item["id"],
                )
            found.append(
                {
                    "device_id": device["device_id"],
                    "device_name": device.get("device_name"),
                    "ip": device.get("ip"),
                    "vendor": device.get("vendor"),
                    "platform": device.get("platform"),
                    "model": device.get("model"),
                    "standard_mappings": matching_std,
                    "capability": capability,
                }
            )
        return found


def announced_modules(capabilities):
    """{module: namespace} the device announces (RFC 6020 module capabilities)."""
    found = {}
    for capability in capabilities:
        namespace, _, query = capability.partition("?")
        for module in parse_qs(query).get("module", []):
            found.setdefault(module, namespace)
    return found


def _record_capabilities(actor, device_id, capabilities, failure_code=None):
    with sessions() as session:
        row = session.get(Capability, device_id, with_for_update=True)
        if row is None:
            row = Capability(device_id=device_id)
            session.add(row)
        row.status = "unavailable" if failure_code else "available"
        row.failure_code = failure_code
        if not failure_code:
            row.capabilities = list(capabilities)
        elif row.capabilities is None:
            row.capabilities = []
        row.checked_by, row.checked_at = actor.user_id, now()


def _capability_view(row, definitions):
    modules = announced_modules(row.capabilities or ())
    return {
        "device_id": row.device_id,
        "status": row.status,
        "failure_code": row.failure_code,
        "checked_at": row.checked_at.isoformat() if row.checked_at else None,
        "capability_count": len(row.capabilities or ()),
        "module_count": len(modules),
        # Published definitions whose module the device announces.
        "definitions": sorted(
            definition.id
            for definition in definitions.values()
            if definition.module and definition.module in modules
        ),
    }


def discover(actor, device_id):
    """Read the device's NETCONF hello and keep what it announces."""
    from src.platform.device_access.contracts import DeviceAccessError

    device = _device(device_id)
    try:
        with _netconf(actor, device) as (session, _):
            capabilities = session.capabilities
    except DeviceAccessError as exc:
        _record_capabilities(actor, device_id, (), exc.failure_code)
    else:
        _record_capabilities(actor, device_id, capabilities)
    return read_capabilities(actor, device_id)


def browse_filter(namespace, path):
    """The subtree filter selecting everything under one path: element names only, built
    as XML here (the same checks as a definition's), so nothing else reaches the RPC."""
    names = mapping._path(path, "path")
    namespace = mapping._text(namespace, "namespace", mapping.NAMESPACE)
    root = Element(names[0], xmlns=namespace)
    node = root
    for name in names[1:]:
        node = SubElement(node, name)
    return tostring(root, encoding="unicode")


def browse(actor, device_id, payload: BrowseRequest):
    """Read one subtree of a device as it is, to see what a definition would map. Read
    only: the platform session sends nothing but a filtered <get> or <get-config>."""
    from src.platform.device_access.contracts import DeviceAccessError

    if payload.datastore not in mapping.DATASTORES:
        raise HTTPException(422, f"数据源只能是 {'、'.join(sorted(mapping.DATASTORES))}")
    try:
        subtree = browse_filter(payload.namespace, payload.path)
    except mapping.DefinitionError as exc:
        raise HTTPException(422, f"路径不可用：{exc}") from None
    device = _device(device_id)
    started = now()
    try:
        with _netconf(actor, device) as (session, guard):
            guard()
            if payload.datastore == "running":
                data = session.get_config(subtree, source="running")
            else:
                data = session.get(subtree)
            capabilities = session.capabilities
    except DeviceAccessError as exc:
        return {
            "status": "failed",
            "failure_code": exc.failure_code,
            "message": str(exc)[:500],
            "filter": subtree,
        }
    _record_capabilities(actor, device_id, capabilities)
    finished = now()
    return {
        "status": "succeeded",
        "filter": subtree,
        "datastore": payload.datastore,
        "data": data,
        "reply_bytes": len(data.encode("utf-8")),
        "elapsed_ms": round((finished - started).total_seconds() * 1000),
    }


def read_capabilities(actor, device_id):
    with sessions() as session:
        row = session.get(Capability, device_id)
        if row is None:
            raise HTTPException(404, "尚未读取该设备的 NETCONF 能力")
        return _capability_view(row, published(session))


# --- trials ----------------------------------------------------------------------------


def _trial_view(row, *, rows=True):
    view = {
        key: getattr(row, key)
        for key in (
            "id",
            "device_id",
            "definition_id",
            "version",
            "body_sha256",
            "status",
            "failure_code",
            "message",
            "read_count",
            "row_count",
            "problem_count",
            "reply_bytes",
        )
    }
    view["started_at"] = row.started_at.isoformat() if row.started_at else None
    view["finished_at"] = row.finished_at.isoformat() if row.finished_at else None
    if rows:
        view.update(rows=row.rows, problems=row.problems, filters=row.filters)
    return view


def trial(actor, payload: TrialRequest):
    """Run one definition against one device and keep what it gave."""
    from src.platform.device_access.contracts import DeviceAccessError

    device = _device(payload.device_id)
    with sessions() as session:
        bodies = {key: v.body for key, v in _published_bodies(session).items()}
        version = None
        if payload.draft:
            row = _owned(session, payload.definition_id)
            if row.draft is None:
                raise HTTPException(409, "没有草稿可试运行")
            bodies[payload.definition_id] = row.draft
        elif payload.definition_id not in bodies:
            raise HTTPException(404, "定义尚未发布")
        else:
            version = _published_bodies(session)[payload.definition_id].version
    try:
        definitions = mapping.load_all(bodies.values())
    except mapping.DefinitionError as exc:
        raise HTTPException(422, f"定义不可用：{exc}") from None
    definition = definitions[payload.definition_id]
    vendor, platform = str(device.get("vendor") or ""), str(device.get("platform") or "")
    if vendor.casefold() != definition.vendor.casefold() or platform not in definition.platforms:
        raise HTTPException(
            409,
            f"定义适用于 {definition.vendor} {'/'.join(definition.platforms)}，"
            f"设备是 {vendor} {platform}",
        )
    fields = None
    if definition.check_item:
        fields = contract_fields(definition, platform, device.get("model"))
        if fields is None:
            raise HTTPException(
                409, f"规则治理没有为 {platform} 发布检查项 {definition.check_item}"
            )
    record = Trial(
        id=uuid4().hex,
        owner_id=actor.user_id,
        device_id=payload.device_id,
        definition_id=payload.definition_id,
        version=version,
        body_sha256=digest(bodies[payload.definition_id]),
        started_at=now(),
    )
    filters = []
    received = 0  # bytes of the <data> replies, lookups included
    capabilities = None
    try:
        with _netconf(actor, device) as (session, guard):
            capabilities = session.capabilities
            read = mapping.fetcher(session)

            def fetch(table, subtree):
                nonlocal received
                guard()
                filters.append({"definition": table.id, "filter": subtree})
                data = read(table, subtree)
                received += len(data.encode("utf-8"))
                return data

            mapped = mapping.collect(definitions, definition.id, fetch, fields=fields)
    except DeviceAccessError as exc:
        record.status, record.failure_code, record.message = (
            "failed",
            exc.failure_code,
            str(exc)[:500],
        )
        if capabilities is None:
            _record_capabilities(actor, payload.device_id, (), exc.failure_code)
    except mapping.MappingError as exc:
        record.status, record.failure_code, record.message = (
            "failed",
            "reply_unreadable",
            str(exc)[:500],
        )
    except mapping.DefinitionError as exc:
        record.status, record.failure_code, record.message = (
            "failed",
            "definition_invalid",
            str(exc)[:500],
        )
    else:
        record.status, record.read_count = "succeeded", mapped.read
        record.row_count, record.problem_count = len(mapped.rows), len(mapped.problems)
        record.rows = [{"ref": ref, **row} for ref, row in zip(mapped.refs, mapped.rows)][
            :TRIAL_ROWS
        ]
        record.problems = [asdict(problem) for problem in mapped.problems][:TRIAL_ROWS]
    if capabilities is not None:
        _record_capabilities(actor, payload.device_id, capabilities)
    record.filters, record.finished_at = filters, now()
    record.reply_bytes = received if filters else None
    record.rows, record.problems = record.rows or [], record.problems or []
    with sessions() as session:
        session.add(record)
        session.flush()
        return _trial_view(record)


def read_trial(actor, trial_id):
    with sessions() as session:
        row = session.get(Trial, trial_id)
        if row is None or row.owner_id != actor.user_id:
            raise HTTPException(404, "试运行记录不存在")
        return _trial_view(row)


def list_trials(actor, definition_id=None, limit=50):
    with sessions() as session:
        query = select(Trial).where(Trial.owner_id == actor.user_id)
        if definition_id:
            query = query.where(Trial.definition_id == definition_id)
        rows = session.scalars(query.order_by(Trial.started_at.desc()).limit(min(limit, 200)))
        return [_trial_view(row, rows=False) for row in rows]


# --- seeds -----------------------------------------------------------------------------


def seed_bodies():
    import yaml

    bodies = []
    for path in sorted(SEEDS.glob("*.yaml")):
        bodies += yaml.safe_load(path.read_text(encoding="utf-8"))["definitions"]
    mapping.load_all(bodies)  # a broken seed fails the bootstrap, not a later trial
    return bodies


def import_seeds(session):
    """Publish each seed definition that is new, or whose published version is an older
    seed; a version someone published themselves is kept."""
    added = []
    for body in seed_bodies():
        definition = mapping.load(body)
        row = session.get(Definition, definition.id, with_for_update=True)
        if row is None:
            row = Definition(id=definition.id, revision=0)
            session.add(row)
        current = (
            session.get(DefinitionVersion, (definition.id, row.published_version))
            if row.published_version
            else None
        )
        if current is not None and (
            current.published_by != "system" or current.sha256 == digest(body)
        ):
            continue
        latest = session.scalar(
            select(func.max(DefinitionVersion.version)).where(
                DefinitionVersion.definition_id == definition.id
            )
        )
        version = DefinitionVersion(
            definition_id=definition.id,
            version=(latest or 0) + 1,
            body=body,
            sha256=digest(body),
            check_item=definition.check_item,
            published_by="system",
            published_at=now(),
            note="seed",
        )
        session.add(version)
        session.flush()
        row.published_version = version.version
        row.revision = (row.revision or 0) + 1
        added.append(definition.id)
    return added


# --- YANG Schema Explorer (RFC 6022 get-schema) ----------------------------------------


def read_device_schema(actor, device_id: str, payload: SchemaRequest) -> dict[str, Any]:
    """Download one YANG module via read-only <get-schema> and parse its container/list/leaf tree."""
    from src.platform.device_access.contracts import DeviceAccessError

    device = _device(device_id)
    started = now()
    try:
        with _netconf(actor, device) as (session, guard):
            guard()
            raw_yang = session.get_schema(payload.module, version=payload.revision)
            capabilities = session.capabilities
    except DeviceAccessError as exc:
        return {
            "status": "failed",
            "module": payload.module,
            "revision": payload.revision,
            "failure_code": exc.failure_code,
            "message": str(exc)[:500],
        }
    _record_capabilities(actor, device_id, capabilities)
    parsed = schema_explorer.parse_yang_schema(raw_yang, payload.module)
    finished = now()
    max_raw = 120_000
    return {
        "status": "succeeded",
        **parsed,
        "raw_yang": raw_yang[:max_raw],
        "raw_truncated": len(raw_yang) > max_raw,
        "elapsed_ms": round((finished - started).total_seconds() * 1000),
    }


# --- Standard Mappings (Digital Twin) --------------------------------------------------

STANDARD_TRIAL_ROWS = 200
STANDARD_TRIAL_XML_LIMIT = 40_000


def _load_standard(body: dict[str, Any], mapping_id: str = "") -> standard.StandardMapping:
    try:
        return standard.load(body, mapping_id, digest(body))
    except standard.MappingError as exc:
        raise HTTPException(422, f"标准映射校验失败：{exc}") from None


def _published_standard_bodies(session) -> dict[str, StandardMappingVersion]:
    rows = session.execute(
        select(StandardMappingVersion)
        .join(
            StandardMappingRecord,
            (StandardMappingRecord.id == StandardMappingVersion.mapping_id)
            & (StandardMappingRecord.published_version == StandardMappingVersion.version),
        )
        .order_by(StandardMappingVersion.mapping_id)
    ).scalars()
    return {row.mapping_id: row for row in rows}


def published_standard_versions(session=None) -> dict[str, tuple[standard.StandardMapping, int, str]]:
    """{id: (StandardMapping, version, sha256)} of published DB standard mappings."""
    if session is None:
        with sessions() as session:
            return published_standard_versions(session)
    rows = _published_standard_bodies(session)
    found: dict[str, tuple[standard.StandardMapping, int, str]] = {}
    for key, row in rows.items():
        found[key] = (standard.load(row.body, key, row.sha256), row.version, row.sha256)
    return found


def import_standard_seeds(session) -> list[str]:
    """Seed shipped standard YAML mappings into DB as system versions without overwriting user edits."""
    added: list[str] = []
    for mapping_id, (body, _file_sha) in standard.shipped_raw().items():
        loaded = standard.load(body, mapping_id)
        body_sha = digest(body)
        row = session.get(StandardMappingRecord, mapping_id, with_for_update=True)
        if row is None:
            row = StandardMappingRecord(id=mapping_id, revision=0)
            session.add(row)
        current = (
            session.get(StandardMappingVersion, (mapping_id, row.published_version))
            if row.published_version
            else None
        )
        if current is not None and (current.published_by != "system" or current.sha256 == body_sha):
            continue
        latest = session.scalar(
            select(func.max(StandardMappingVersion.version)).where(
                StandardMappingVersion.mapping_id == mapping_id
            )
        )
        version = StandardMappingVersion(
            mapping_id=mapping_id,
            version=(latest or 0) + 1,
            body=body,
            sha256=body_sha,
            vendor=loaded.vendor,
            platforms=list(loaded.platforms),
            table_count=len(loaded.tables),
            published_by="system",
            published_at=now(),
            note="内置标准映射种子",
        )
        session.add(version)
        session.flush()
        row.published_version = version.version
        row.revision = (row.revision or 0) + 1
        added.append(mapping_id)
    return added


def _dump_yaml(body: dict[str, Any]) -> str:
    import yaml

    return yaml.safe_dump(body, sort_keys=False, allow_unicode=True, width=120)


def _standard_table_previews(body: dict[str, Any], mapping_id: str) -> list[dict[str, Any]]:
    try:
        loaded = standard.load(body, mapping_id)
    except standard.MappingError:
        return []
    raw_tables = body.get("tables") or {}
    previews = []
    for table in loaded.tables:
        try:
            flt = standard.subtree_filter(loaded, table)
        except standard.MappingError as exc:
            flt = f"<!-- filter error: {exc} -->"
        deps = [d for d in standard.table_dependencies(loaded, [table.name]) if d != table.name]
        raw_spec = raw_tables.get(table.name) or {}
        raw_fields = raw_spec.get("fields") or {}
        previews.append(
            {
                **schema_explorer.table_meta(table.name),
                "paths": ["/".join(p) for p in table.paths],
                "filter_xml": flt,
                "field_count": len(table.fields),
                "fields": raw_fields,
                "ignore": list(raw_spec.get("ignore") or []),
                "where": raw_spec.get("where"),
                "dependencies": deps,
            }
        )
    return previews


def _standard_summary(row: StandardMappingRecord, version: StandardMappingVersion | None) -> dict[str, Any]:
    body = row.draft or (version.body if version else {})
    tables = body.get("tables") or {}
    domains: dict[str, int] = {}
    for tname in tables:
        dom = schema_explorer.table_meta(tname)["domain"]
        domains[dom] = domains.get(dom, 0) + 1
    return {
        "id": row.id,
        "vendor": body.get("vendor") or (version.vendor if version else ""),
        "platforms": body.get("platforms") or (version.platforms if version else []),
        "namespace": body.get("namespace") or "",
        "table_count": len(tables),
        "domains": domains,
        "published_version": row.published_version,
        "has_draft": row.draft is not None,
        "revision": row.revision,
    }


def _standard_version_view(row: StandardMappingVersion) -> dict[str, Any]:
    return {
        "version": row.version,
        "sha256": row.sha256,
        "vendor": row.vendor,
        "platforms": row.platforms or [],
        "table_count": row.table_count,
        "published_by": row.published_by,
        "published_at": row.published_at.isoformat() if row.published_at else None,
        "note": row.note or "",
    }


def standard_catalog() -> dict[str, Any]:
    return schema_explorer.catalog_payload()


def list_standard_mappings(actor) -> list[dict[str, Any]]:
    with sessions() as session:
        rows = list(session.scalars(select(StandardMappingRecord).order_by(StandardMappingRecord.id)))
        if not rows:
            import_standard_seeds(session)
            rows = list(session.scalars(select(StandardMappingRecord).order_by(StandardMappingRecord.id)))
        versions = _published_standard_bodies(session)
        return [_standard_summary(row, versions.get(row.id)) for row in rows]


def read_standard_mapping(actor, mapping_id: str) -> dict[str, Any]:
    with sessions() as session:
        row = session.get(StandardMappingRecord, mapping_id)
        if row is None:
            raise HTTPException(404, "标准映射不存在")
        versions = list(
            session.scalars(
                select(StandardMappingVersion)
                .where(StandardMappingVersion.mapping_id == mapping_id)
                .order_by(StandardMappingVersion.version.desc())
            )
        )
        current = next((v for v in versions if v.version == row.published_version), None)
        active_body = row.draft or (current.body if current else {})
        return {
            **_standard_summary(row, current),
            "draft": row.draft,
            "draft_yaml": _dump_yaml(row.draft) if row.draft is not None else None,
            "draft_by": row.draft_by,
            "draft_at": row.draft_at.isoformat() if row.draft_at else None,
            "published": (
                {
                    **_standard_version_view(current),
                    "body": current.body,
                    "yaml": _dump_yaml(current.body),
                }
                if current
                else None
            ),
            "versions": [_standard_version_view(v) for v in versions],
            "table_previews": _standard_table_previews(active_body, mapping_id),
        }


def read_standard_mapping_version(actor, mapping_id: str, version: int) -> dict[str, Any]:
    with sessions() as session:
        if session.get(StandardMappingRecord, mapping_id) is None:
            raise HTTPException(404, "标准映射不存在")
        row = session.get(StandardMappingVersion, (mapping_id, version))
        if row is None:
            raise HTTPException(404, "该标准映射版本不存在")
        return {
            **_standard_version_view(row),
            "body": row.body,
            "yaml": _dump_yaml(row.body),
            "table_previews": _standard_table_previews(row.body, mapping_id),
        }


def save_standard_draft(actor, mapping_id: str, payload: StandardDraft) -> dict[str, Any]:
    import re
    import yaml

    if not re.fullmatch(r"[a-z][a-z0-9_-]{1,80}", mapping_id):
        raise HTTPException(422, "标准映射标识只能包含小写字母、数字、下划线和连字符")
    body = payload.body
    if body is None and payload.yaml_text is not None:
        try:
            body = yaml.safe_load(payload.yaml_text)
        except Exception as exc:
            raise HTTPException(422, f"YAML 语法错误：{exc}") from None
    if not isinstance(body, dict):
        raise HTTPException(422, "必须提供合法的映射配置对象或 YAML 文本")
    _load_standard(body, mapping_id)
    with sessions() as session:
        row = session.get(StandardMappingRecord, mapping_id, with_for_update=True)
        if row is None:
            if payload.revision != 0:
                raise HTTPException(409, "标准映射已被删除或尚未创建，请刷新后重试")
            row = StandardMappingRecord(id=mapping_id, revision=0)
            session.add(row)
        else:
            _stale(row, payload.revision)
        row.draft, row.draft_by, row.draft_at = body, actor.user_id, now()
        row.revision += 1
        session.flush()
        return {"id": row.id, "revision": row.revision}


def discard_standard_draft(actor, mapping_id: str, payload: Discard) -> dict[str, Any]:
    with sessions() as session:
        row = session.get(StandardMappingRecord, mapping_id, with_for_update=True)
        if row is None:
            raise HTTPException(404, "标准映射不存在")
        _stale(row, payload.revision)
        if row.published_version is None:
            raise HTTPException(409, "从未发布的标准映射没有可回退的版本")
        row.draft = row.draft_by = row.draft_at = None
        row.revision += 1
        return {"id": row.id, "revision": row.revision}


def publish_standard_mapping(actor, mapping_id: str, payload: Publish) -> dict[str, Any]:
    with sessions() as session:
        row = session.get(StandardMappingRecord, mapping_id, with_for_update=True)
        if row is None:
            raise HTTPException(404, "标准映射不存在")
        _stale(row, payload.revision)
        if row.draft is None:
            raise HTTPException(409, "没有待发布的草稿")
        loaded = _load_standard(row.draft, mapping_id)
        for other_id, other_ver in _published_standard_bodies(session).items():
            if other_id == mapping_id:
                continue
            if (
                loaded.vendor
                and other_ver.vendor.casefold() == loaded.vendor.casefold()
                and set(loaded.platforms) & set(other_ver.platforms or [])
            ):
                overlap = sorted(set(loaded.platforms) & set(other_ver.platforms or []))
                raise HTTPException(
                    409,
                    f"已发布的 {other_id} 已覆盖同一厂商与平台（{loaded.vendor} / {', '.join(overlap)}）",
                )
        latest = session.scalar(
            select(func.max(StandardMappingVersion.version)).where(
                StandardMappingVersion.mapping_id == mapping_id
            )
        )
        ver = StandardMappingVersion(
            mapping_id=mapping_id,
            version=(latest or 0) + 1,
            body=row.draft,
            sha256=digest(row.draft),
            vendor=loaded.vendor,
            platforms=list(loaded.platforms),
            table_count=len(loaded.tables),
            published_by=actor.user_id,
            published_at=now(),
            note=payload.note.strip() or None,
        )
        session.add(ver)
        session.flush()
        row.published_version = ver.version
        row.draft = row.draft_by = row.draft_at = None
        row.revision += 1
        return {"id": row.id, "revision": row.revision, **_standard_version_view(ver)}


def delete_standard_mapping(actor, mapping_id: str) -> dict[str, Any]:
    """Delete a standard mapping pack and all its stored versions."""
    from sqlalchemy import delete as sa_delete

    with sessions() as session:
        row = session.get(StandardMappingRecord, mapping_id, with_for_update=True)
        if row is None:
            raise HTTPException(404, "标准映射不存在")
        session.execute(
            sa_delete(StandardMappingVersion).where(StandardMappingVersion.mapping_id == mapping_id)
        )
        session.delete(row)
    return {"id": mapping_id, "deleted": True}


def export_standard_mapping(actor, mapping_id: str, draft: bool = False) -> dict[str, Any]:
    """Export a standard mapping pack (published or draft) as canonical YAML."""
    with sessions() as session:
        row = session.get(StandardMappingRecord, mapping_id)
        if row is None:
            raise HTTPException(404, "标准映射不存在")
        version = None
        if draft and row.draft is not None:
            body = row.draft
        elif row.published_version is not None:
            ver = session.get(StandardMappingVersion, (mapping_id, row.published_version))
            if ver is None:
                raise HTTPException(404, "已发布版本不存在")
            body = ver.body
            version = ver.version
        elif row.draft is not None:
            body = row.draft
        else:
            raise HTTPException(404, "该映射包暂无可导出的内容")
    return {
        "id": mapping_id,
        "version": version,
        "filename": f"{mapping_id}{f'-v{version}' if version else '-draft'}.yaml",
        "yaml_text": _dump_yaml(body),
    }


def import_standard_mapping(actor, payload: StandardImportRequest) -> dict[str, Any]:
    """Import a standard mapping pack from YAML (validated via standard.load)."""
    import re
    import yaml

    mapping_id = payload.id.strip().lower()
    if not re.fullmatch(r"[a-z][a-z0-9_-]{1,80}", mapping_id):
        raise HTTPException(422, "映射包标识只能包含小写字母、数字、下划线和连字符")
    try:
        body = yaml.safe_load(payload.yaml_text)
    except Exception as exc:
        raise HTTPException(422, f"YAML 语法错误：{exc}") from None
    if not isinstance(body, dict):
        raise HTTPException(422, "导入内容必须是合法的映射对象")
    loaded = _load_standard(body, mapping_id)

    with sessions() as session:
        row = session.get(StandardMappingRecord, mapping_id, with_for_update=True)
        if row is not None and not payload.overwrite:
            raise HTTPException(409, f"映射包 {mapping_id} 已存在，请更换标识或勾选覆盖")
        if row is None:
            row = StandardMappingRecord(id=mapping_id, revision=0)
            session.add(row)
        row.draft, row.draft_by, row.draft_at = body, actor.user_id, now()
        row.revision = (row.revision or 0) + 1
        session.flush()
        published_ver = None
        if payload.publish:
            for other_id, other_ver in _published_standard_bodies(session).items():
                if other_id == mapping_id:
                    continue
                if (
                    loaded.vendor
                    and other_ver.vendor.casefold() == loaded.vendor.casefold()
                    and set(loaded.platforms) & set(other_ver.platforms or [])
                ):
                    overlap = sorted(set(loaded.platforms) & set(other_ver.platforms or []))
                    raise HTTPException(
                        409,
                        f"已发布的 {other_id} 已覆盖同一厂商与平台（{loaded.vendor} / {', '.join(overlap)}）",
                    )
            latest = session.scalar(
                select(func.max(StandardMappingVersion.version)).where(
                    StandardMappingVersion.mapping_id == mapping_id
                )
            )
            ver = StandardMappingVersion(
                mapping_id=mapping_id,
                version=(latest or 0) + 1,
                body=body,
                sha256=digest(body),
                vendor=loaded.vendor,
                platforms=list(loaded.platforms),
                table_count=len(loaded.tables),
                published_by=actor.user_id,
                published_at=now(),
                note=(payload.note.strip() or "导入发布"),
            )
            session.add(ver)
            session.flush()
            row.published_version = ver.version
            row.draft = row.draft_by = row.draft_at = None
            row.revision += 1
            published_ver = ver.version
        return {
            "id": mapping_id,
            "revision": row.revision,
            "published_version": published_ver,
            "table_count": len(loaded.tables),
        }


def sample_leaves(actor, payload: SampleLeavesRequest) -> dict[str, Any]:
    """Fetch one live XML subtree for a table path and extract selectable leaf names + sample values."""
    from src.platform.device_access.contracts import DeviceAccessError

    steps = tuple(s.strip() for s in payload.path.split("/") if s.strip())
    if not steps:
        raise HTTPException(422, "请提供有效的采集路径")
    try:
        dummy_mapping = standard.StandardMapping(
            vendor="",
            namespace=payload.namespace.strip(),
            tables=(standard.Table("sample", (steps,), {}),),
            namespaces=dict(payload.namespaces or {}),
        )
        subtree = standard.subtree_filter(dummy_mapping, dummy_mapping.tables[0])
    except Exception as exc:
        raise HTTPException(422, f"无法构造过滤条件：{exc}") from None

    started = now()
    try:
        with _netconf_target(
            actor,
            device_id=payload.device_id,
            address=payload.address,
            port=payload.port,
            username=payload.username,
            password=payload.password,
        ) as (session, guard, _meta):
            guard()
            reply = session.get(subtree)
    except DeviceAccessError as exc:
        return {
            "status": "failed",
            "failure_code": exc.failure_code,
            "message": str(exc)[:500],
            "filter_xml": subtree,
            "row_count": 0,
            "leaves": [],
        }

    extracted = schema_explorer.extract_xml_leaves(
        reply, payload.path, payload.namespace.strip(), payload.namespaces
    )
    finished = now()
    return {
        "status": "succeeded",
        "filter_xml": subtree,
        "reply_bytes": len(reply.encode("utf-8")),
        "elapsed_ms": round((finished - started).total_seconds() * 1000),
        "row_count": extracted["row_count"],
        "leaves": extracted["leaves"],
    }


def _default_login_credentials(actor):
    """Read the owner's saved default login from device-access (if configured)."""
    try:
        from src.apps.device_access.backend.crypto import decrypt
        from src.apps.device_access.backend.models import DefaultLogin

        with sessions() as session:
            row = session.get(DefaultLogin, str(actor.user_id))
            if row is not None and row.username and row.secret_ciphertext:
                return row.username, decrypt(row.secret_ciphertext)
    except Exception:
        pass
    return None, None


def default_login_status(actor) -> dict[str, Any]:
    """Whether the current user has a reusable saved default login for direct-IP probing."""
    try:
        from src.apps.device_access.backend.models import DefaultLogin

        with sessions() as session:
            row = session.get(DefaultLogin, str(actor.user_id))
            if row is not None:
                return {"configured": True, "username": row.username, "source": "device_access"}
    except Exception:
        pass
    return {"configured": False, "username": None, "source": None}


def _validate_address(address: str) -> str:
    import ipaddress
    import re

    host = (address or "").strip()
    if not host or len(host) > 128:
        raise HTTPException(422, "请输入有效的设备管理 IP 或主机名")
    try:
        ipaddress.ip_address(host)
        return host
    except ValueError:
        if re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9.-]{0,126}[A-Za-z0-9])?", host):
            return host
    raise HTTPException(422, f"非法的管理地址：{host}")


def _resolve_direct_login(actor, address: str, username: str | None, password: str | None):
    """Resolve credentials for direct-IP NETCONF without requiring Device Management."""
    if username and password:
        return username.strip(), password, None
    # 1. Owner's saved default login (device-access)
    def_user, def_pass = _default_login_credentials(actor)
    if def_user and def_pass:
        return def_user, def_pass, None
    # 2. Optional match by IP in inventory if user omitted credentials
    try:
        matches = [d for d in _inventory() if d.get("ip") == address and d.get("username") and d.get("credential_ref")]
        if matches:
            return matches[0]["username"], None, matches[0]["credential_ref"]
    except Exception:
        pass
    raise HTTPException(
        409,
        "未提供用户名/密码，且未配置默认登录凭据；请在页面输入本次用户名密码后重试",
    )


@contextmanager
def _netconf_target(
    actor,
    *,
    device_id: str | None = None,
    address: str | None = None,
    port: int = 830,
    username: str | None = None,
    password: str | None = None,
):
    """Open a read-only NETCONF session by direct IP (preferred) or inventory device_id."""
    from src.apps.device_access.backend.host_keys import HostKeyStore
    from src.apps.device_access.backend.models import DOMAIN
    from src.platform.device_access.contracts import (
        AccessContext,
        AccessGrant,
        ConnectionProfile,
        Target,
    )
    from src.platform.device_access.netconf import NetconfConnector
    from src.platform.device_access.service import DeviceAccessService

    if device_id and not address:
        device = _device(device_id)
        with _netconf(actor, device) as pair:
            yield pair[0], pair[1], {
                "key": device["device_id"],
                "address": device.get("ip"),
                "display_name": device.get("device_name") or device.get("ip"),
            }
        return

    if not address:
        raise HTTPException(422, "请提供目标设备管理 IP（address）或设备 ID（device_id）")

    host = _validate_address(address)
    user, pwd, cred_ref = _resolve_direct_login(actor, host, username, password)
    trust = HostKeyStore()

    def verify(target, p, key):
        return trust.verify(target.host, p, key, auto_trust=True, accept_changed=True)

    ref = f"ip:{host}"
    target = Target(
        ref,
        host,
        device_id=ref,
        management_domain=DOMAIN,
        display_name=host,
    )
    profile = ConnectionProfile(
        ref,
        user,
        password=pwd,
        credential_ref=cred_ref,
        port=port,
        ssh_strict=True,
        connection_attempts=1,
        max_output_bytes=MAX_REPLY_BYTES,
    )
    svc = DeviceAccessService(
        target_resolver=lambda _: target,
        profile_resolver=lambda _: profile,
        netconf=NetconfConnector(host_key_verifier=verify),
    )
    context = AccessContext(
        actor.user_id, APP_ID, (AccessGrant(ref, ref, action="device.netconf"),)
    )
    with svc.netconf(context, ref, ref) as (session, guard):
        yield session, guard, {
            "key": ref,
            "address": host,
            "display_name": host,
        }


def _read_standard_identity(session, guard) -> dict[str, Any]:
    """Read device-reported vendor / model / software via standard RFC 8348 & OpenConfig."""
    from defusedxml import ElementTree
    from src.platform.device_access.contracts import DeviceAccessError

    ietf_hw = "urn:ietf:params:xml:ns:yang:ietf-hardware"
    oc_plat = "http://openconfig.net/yang/platform"
    modules = announced_modules(session.capabilities)
    attempts = []

    def _find_text(elem, *names):
        wanted = set(names)
        for child in elem.iter():
            if child.tag.rpartition("}")[2] in wanted and (child.text or "").strip():
                return child.text.strip()
        return None

    queries = (
        (
            "ietf-hardware",
            f'<hardware xmlns="{ietf_hw}"><component><name/><class/><mfg-name/>'
            "<model-name/><software-rev/><serial-number/></component></hardware>",
        ),
        (
            "openconfig-platform",
            f'<components xmlns="{oc_plat}"><component><name/><state><type/><mfg-name/>'
            "<model-name/><software-version/><serial-no/></state></component></components>",
        ),
    )
    for mod_name, subtree in queries:
        if mod_name not in modules:
            attempts.append({"source": mod_name, "status": "module_not_announced"})
            continue
        guard()
        try:
            reply = session.get(subtree)
        except DeviceAccessError as exc:
            if exc.failure_code != "netconf_rpc_error":
                raise
            attempts.append({"source": mod_name, "status": "rpc_error", "detail": str(exc)[:200]})
            continue
        try:
            root = ElementTree.fromstring(reply)
        except Exception:
            attempts.append({"source": mod_name, "status": "invalid_xml"})
            continue
        components = []
        for elem in root.iter():
            if elem.tag.rpartition("}")[2] != "component":
                continue
            comp = {
                "name": _find_text(elem, "name"),
                "class": _find_text(elem, "class", "type"),
                "vendor": _find_text(elem, "mfg-name"),
                "model": _find_text(elem, "model-name"),
                "software": _find_text(elem, "software-rev", "software-version"),
                "serial": _find_text(elem, "serial-number", "serial-no"),
            }
            if any(comp.values()):
                components.append(comp)
        scored = sorted(
            components,
            key=lambda c: sum(1 for k in ("vendor", "model", "software") if c.get(k)),
            reverse=True,
        )
        best = scored[0] if scored else {}
        attempts.append(
            {
                "source": mod_name,
                "status": "used" if any(best.get(k) for k in ("vendor", "model", "software")) else "empty",
                "component_count": len(components),
            }
        )
        if any(best.get(k) for k in ("vendor", "model", "software")):
            return {
                "source": mod_name,
                "vendor": best.get("vendor"),
                "model": best.get("model"),
                "software": best.get("software"),
                "serial": best.get("serial"),
                "components": components[:20],
                "attempts": attempts,
            }
    return {
        "source": "hello_only",
        "vendor": None,
        "model": None,
        "software": None,
        "serial": None,
        "components": [],
        "attempts": attempts,
    }


def probe_address(actor, payload: ProbeRequest) -> dict[str, Any]:
    """Directly probe ANY management IP over NETCONF: hello modules + RFC 8348 / OpenConfig identity."""
    from src.platform.device_access.contracts import DeviceAccessError
    from ..runtime import StandardReader

    host = _validate_address(payload.address)
    started = now()
    reader = StandardReader()
    matched = None
    try:
        with _netconf_target(
            actor,
            address=host,
            port=payload.port,
            username=payload.username,
            password=payload.password,
        ) as (session, guard, meta):
            capabilities = list(session.capabilities)
            identity = _read_standard_identity(session, guard)
            mod_names = [m["name"] for m in _module_list(capabilities)]
            matched = reader.match_device(
                vendor=identity.get("vendor"),
                model=identity.get("model"),
                software=identity.get("software"),
                modules=mod_names,
            )
            # Tier 3 fallback: when ietf-hardware & openconfig-platform omit chassis/version,
            # read the matched mapping's optional ``platform-component`` table over the same session.
            if (
                (not identity.get("model") or not identity.get("software"))
                and matched is not None
                and any(t.name == "platform-component" for t in matched.mapping.tables)
            ):
                class _Refused(Exception):
                    pass

                def _fetch_plat(subtree: str) -> str:
                    guard()
                    try:
                        return session.get(subtree)
                    except DeviceAccessError as exc:
                        if exc.failure_code == "netconf_rpc_error":
                            raise _Refused(str(exc)) from exc
                        raise

                sub = standard.read_subset(
                    matched.mapping,
                    _fetch_plat,
                    table_names=["platform-component"],
                    refused=(_Refused,),
                )
                plat_rows = sub["records"].get("platform-component") or []
                if plat_rows:
                    scored = sorted(
                        plat_rows,
                        key=lambda r: sum(
                            1 for k in ("mfg-name", "model-name", "software-rev") if r.get(k)
                        ),
                        reverse=True,
                    )
                    best = scored[0]
                    identity["vendor"] = identity.get("vendor") or best.get("mfg-name")
                    identity["model"] = identity.get("model") or best.get("model-name")
                    identity["software"] = identity.get("software") or best.get("software-rev")
                    identity["serial"] = identity.get("serial") or best.get("serial-number")
                    identity["source"] = f"vendor_mapping:{matched.mapping.id}"
                    identity["components"] = [
                        {
                            "name": r.get("name"),
                            "class": r.get("class"),
                            "vendor": r.get("mfg-name"),
                            "model": r.get("model-name"),
                            "software": r.get("software-rev"),
                            "serial": r.get("serial-number"),
                        }
                        for r in plat_rows[:20]
                    ]
                    identity.setdefault("attempts", []).append(
                        {
                            "source": f"vendor_mapping:{matched.ref}:platform-component",
                            "status": "used",
                            "component_count": len(plat_rows),
                        }
                    )
                else:
                    identity.setdefault("attempts", []).append(
                        {
                            "source": f"vendor_mapping:{matched.ref}:platform-component",
                            "status": "failed" if sub["failed"] else "empty",
                        }
                    )
    except DeviceAccessError as exc:
        _record_capabilities(actor, f"ip:{host}", (), exc.failure_code)
        return {
            "status": "failed",
            "address": host,
            "port": payload.port,
            "failure_code": exc.failure_code,
            "message": str(exc)[:500],
        }

    _record_capabilities(actor, f"ip:{host}", capabilities)
    modules = _module_list(capabilities)
    mod_names = [m["name"] for m in modules]
    if matched is None:
        matched = reader.match_device(
            vendor=identity.get("vendor"),
            model=identity.get("model"),
            software=identity.get("software"),
            modules=mod_names,
        )
    # Build a suggested mapping draft starter based on what the device actually reported
    first_if_mod = next((m for m in modules if m.get("category") == "interfaces"), None) or (
        modules[0] if modules else None
    )
    vendor_guess = identity.get("vendor") or (
        first_if_mod["name"].split("-")[0].capitalize() if first_if_mod and "-" in first_if_mod["name"] else "CustomVendor"
    )
    platform_slug = "".join(ch for ch in vendor_guess.lower() if ch.isalnum()) or "custom"
    vendor_prefix = first_if_mod["name"].split("-")[0] if first_if_mod and "-" in first_if_mod["name"] else ""
    suggested_yaml = _dump_yaml(
        {
            "vendor": vendor_guess,
            "platforms": [platform_slug],
            "match": {
                **({"vendor_pattern": f"^{vendor_guess}"} if identity.get("vendor") else {}),
                **({"module_pattern": f"^{vendor_prefix}-"} if vendor_prefix and vendor_prefix not in ("ietf", "openconfig") else {}),
            },
            "namespace": (first_if_mod or {}).get("namespace") or "urn:ietf:params:xml:ns:yang:ietf-interfaces",
            "namespaces": {},
            "tables": {
                "interface": {
                    "path": "interfaces/interface",
                    "fields": {"name": "name", "oper-status": "oper-status"},
                }
            },
        }
    )
    finished = now()
    return {
        "status": "succeeded",
        "address": host,
        "port": payload.port,
        "elapsed_ms": round((finished - started).total_seconds() * 1000),
        "identity": identity,
        "supports_get_schema": "ietf-netconf-monitoring" in set(mod_names),
        "module_count": len(modules),
        "modules": modules,
        "matched_mapping": (
            {
                "id": matched.mapping.id,
                "version": matched.version,
                "ref": matched.ref,
                "vendor": matched.mapping.vendor,
                "platforms": list(matched.mapping.platforms),
                "table_count": len(matched.mapping.tables),
            }
            if matched
            else None
        ),
        "suggested_mapping_id": f"{platform_slug}_netconf",
        "suggested_yaml": suggested_yaml,
    }


def browse_direct(actor, payload: DirectBrowseRequest) -> dict[str, Any]:
    """Read one subtree by direct IP or device_id."""
    from src.platform.device_access.contracts import DeviceAccessError

    if payload.datastore not in mapping.DATASTORES:
        raise HTTPException(422, f"数据源只能是 {'、'.join(sorted(mapping.DATASTORES))}")
    try:
        subtree = browse_filter(payload.namespace, payload.path)
    except mapping.DefinitionError as exc:
        raise HTTPException(422, f"路径不可用：{exc}") from None
    started = now()
    try:
        with _netconf_target(
            actor,
            device_id=payload.device_id,
            address=payload.address,
            port=payload.port,
            username=payload.username,
            password=payload.password,
        ) as (session, guard, meta):
            guard()
            if payload.datastore == "running":
                data = session.get_config(subtree, source="running")
            else:
                data = session.get(subtree)
            capabilities = session.capabilities
            target_key = meta["key"]
    except DeviceAccessError as exc:
        return {
            "status": "failed",
            "failure_code": exc.failure_code,
            "message": str(exc)[:500],
            "filter": subtree,
        }
    _record_capabilities(actor, target_key, capabilities)
    finished = now()
    return {
        "status": "succeeded",
        "filter": subtree,
        "datastore": payload.datastore,
        "data": data,
        "reply_bytes": len(data.encode("utf-8")),
        "elapsed_ms": round((finished - started).total_seconds() * 1000),
    }


def read_schema_direct(actor, payload: DirectSchemaRequest) -> dict[str, Any]:
    """Download & parse one YANG module via <get-schema> by direct IP or device_id."""
    from src.platform.device_access.contracts import DeviceAccessError

    started = now()
    try:
        with _netconf_target(
            actor,
            device_id=payload.device_id,
            address=payload.address,
            port=payload.port,
            username=payload.username,
            password=payload.password,
        ) as (session, guard, meta):
            guard()
            raw_yang = session.get_schema(payload.module, version=payload.revision)
            capabilities = session.capabilities
            target_key = meta["key"]
    except DeviceAccessError as exc:
        return {
            "status": "failed",
            "module": payload.module,
            "revision": payload.revision,
            "failure_code": exc.failure_code,
            "message": str(exc)[:500],
        }
    _record_capabilities(actor, target_key, capabilities)
    parsed = schema_explorer.parse_yang_schema(raw_yang, payload.module)
    finished = now()
    max_raw = 120_000
    return {
        "status": "succeeded",
        **parsed,
        "raw_yang": raw_yang[:max_raw],
        "raw_truncated": len(raw_yang) > max_raw,
        "elapsed_ms": round((finished - started).total_seconds() * 1000),
    }


def trial_standard_mapping(
    actor, mapping_id: str, payload: StandardTrialRequest
) -> dict[str, Any]:
    """Run selected tables (or all tables) of a standard mapping live against ANY IP or inventory device."""
    from src.platform.device_access.contracts import DeviceAccessError

    with sessions() as session:
        row = session.get(StandardMappingRecord, mapping_id)
        if row is None:
            raise HTTPException(404, "标准映射不存在")
        version = None
        if payload.draft:
            if row.draft is None:
                raise HTTPException(409, "没有草稿可试运行")
            body = row.draft
        else:
            if row.published_version is None:
                raise HTTPException(409, "标准映射尚未发布，请勾选试运行草稿")
            ver = session.get(StandardMappingVersion, (mapping_id, row.published_version))
            if ver is None:
                raise HTTPException(404, "已发布版本不存在")
            body = ver.body
            version = ver.version
    loaded = _load_standard(body, mapping_id)
    if payload.tables:
        valid_names = {t.name for t in loaded.tables}
        unknown = [t for t in payload.tables if t not in valid_names]
        if unknown:
            raise HTTPException(422, f"映射中不存在表：{', '.join(unknown)}")

    started = now()
    capabilities = None
    target_meta: dict[str, Any] = {
        "key": payload.device_id or (f"ip:{payload.address}" if payload.address else ""),
        "address": payload.address,
        "display_name": payload.address or payload.device_id,
    }

    class RefusedError(Exception):
        pass

    try:
        with _netconf_target(
            actor,
            device_id=payload.device_id,
            address=payload.address,
            port=payload.port,
            username=payload.username,
            password=payload.password,
        ) as (session, guard, meta):
            target_meta = meta
            capabilities = session.capabilities

            def fetch(subtree: str) -> str:
                guard()
                try:
                    return session.get(subtree)
                except DeviceAccessError as exc:
                    if exc.failure_code == "netconf_rpc_error":
                        raise RefusedError(str(exc)) from exc
                    raise

            result = standard.read_subset(
                loaded,
                fetch,
                table_names=payload.tables,
                refused=(RefusedError,),
            )
    except DeviceAccessError as exc:
        if capabilities is None and target_meta.get("key"):
            _record_capabilities(actor, target_meta["key"], (), exc.failure_code)
        return {
            "status": "failed",
            "mapping_id": mapping_id,
            "version": version,
            "device_id": payload.device_id,
            "device_name": target_meta.get("display_name"),
            "device_ip": target_meta.get("address"),
            "failure_code": exc.failure_code,
            "message": str(exc)[:500],
            "tables": [],
        }
    except standard.MappingError as exc:
        return {
            "status": "failed",
            "mapping_id": mapping_id,
            "version": version,
            "device_id": payload.device_id,
            "device_name": target_meta.get("display_name"),
            "device_ip": target_meta.get("address"),
            "failure_code": "reply_unreadable",
            "message": str(exc)[:500],
            "tables": [],
        }
    if capabilities is not None and target_meta.get("key"):
        _record_capabilities(actor, target_meta["key"], capabilities)

    finished = now()
    tables_out = []
    for item in result["tables"]:
        raw_xml = item["reply_xml"]
        tables_out.append(
            {
                **schema_explorer.table_meta(item["table"]),
                "requested": item["requested"],
                "status": item["status"],
                "filter_xml": item["filter_xml"],
                "reply_xml": raw_xml[:STANDARD_TRIAL_XML_LIMIT],
                "reply_truncated": len(raw_xml) > STANDARD_TRIAL_XML_LIMIT,
                "reply_bytes": item["reply_bytes"],
                "elapsed_ms": item["elapsed_ms"],
                "record_count": item["record_count"],
                "records": item["records"][:STANDARD_TRIAL_ROWS],
                "problem_count": item["problem_count"],
                "problems": item["problems"][:STANDARD_TRIAL_ROWS],
                "error": item["error"],
            }
        )
    return {
        "status": "succeeded",
        "mapping_id": mapping_id,
        "version": version,
        "draft": payload.draft,
        "device_id": payload.device_id,
        "device_name": target_meta.get("display_name"),
        "device_ip": target_meta.get("address"),
        "requested_tables": result["requested_tables"],
        "executed_tables": result["executed_tables"],
        "total_records": sum(t["record_count"] for t in tables_out),
        "total_problems": sum(t["problem_count"] for t in tables_out),
        "failed_count": sum(1 for t in tables_out if t["status"] == "failed"),
        "elapsed_ms": round((finished - started).total_seconds() * 1000),
        "tables": tables_out,
    }
