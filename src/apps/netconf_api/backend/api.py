from fastapi import APIRouter, Depends, Query

from src.platform.authorization.client import require_app

from . import service

router = APIRouter()
user = require_app(service.APP_ID)


@router.get("/definitions")
def definitions(actor=Depends(user)):
    return service.list_definitions(actor)


@router.get("/definitions/{definition_id}")
def definition(definition_id: str, actor=Depends(user)):
    return service.read_definition(actor, definition_id)


@router.get("/definitions/{definition_id}/versions/{version}")
def definition_version(definition_id: str, version: int, actor=Depends(user)):
    return service.read_version(actor, definition_id, version)


@router.get("/check-items/{check_item}/contract")
def contract(check_item: str, vendor: str, platform: str, actor=Depends(user)):
    return service.read_contract(actor, check_item, vendor, platform)


@router.put("/definitions/{definition_id}/draft")
def save_draft(definition_id: str, payload: service.Draft, actor=Depends(user)):
    return service.save_draft(actor, definition_id, payload)


@router.post("/definitions/{definition_id}/discard")
def discard_draft(definition_id: str, payload: service.Discard, actor=Depends(user)):
    return service.discard_draft(actor, definition_id, payload)


@router.post("/definitions/{definition_id}/publish")
def publish(definition_id: str, payload: service.Publish, actor=Depends(user)):
    return service.publish(actor, definition_id, payload)


@router.get("/devices")
def devices(actor=Depends(user)):
    return service.list_devices(actor)


@router.post("/devices/{device_id}/capabilities")
def discover(device_id: str, actor=Depends(user)):
    return service.discover(actor, device_id)


@router.post("/devices/{device_id}/browse")
def browse(device_id: str, payload: service.BrowseRequest, actor=Depends(user)):
    return service.browse(actor, device_id, payload)


@router.get("/devices/{device_id}/capabilities")
def capabilities(device_id: str, actor=Depends(user)):
    return service.read_capabilities(actor, device_id)


@router.post("/trials")
def trial(payload: service.TrialRequest, actor=Depends(user)):
    return service.trial(actor, payload)


@router.get("/trials")
def trials(
    definition_id: str | None = None, limit: int = Query(50, ge=1, le=200), actor=Depends(user)
):
    return service.list_trials(actor, definition_id, limit)


@router.get("/trials/{trial_id}")
def read_trial(trial_id: str, actor=Depends(user)):
    return service.read_trial(actor, trial_id)


# --- Standard Mappings (Digital Twin) & YANG Schema Explorer ---------------------------


@router.get("/standard-mappings/catalog")
def standard_catalog(actor=Depends(user)):
    return service.standard_catalog()


@router.get("/standard-mappings")
def list_standard_mappings(actor=Depends(user)):
    return service.list_standard_mappings(actor)


@router.get("/standard-mappings/{mapping_id}")
def read_standard_mapping(mapping_id: str, actor=Depends(user)):
    return service.read_standard_mapping(actor, mapping_id)


@router.get("/standard-mappings/{mapping_id}/versions/{version}")
def read_standard_mapping_version(mapping_id: str, version: int, actor=Depends(user)):
    return service.read_standard_mapping_version(actor, mapping_id, version)


@router.put("/standard-mappings/{mapping_id}/draft")
def save_standard_draft(mapping_id: str, payload: service.StandardDraft, actor=Depends(user)):
    return service.save_standard_draft(actor, mapping_id, payload)


@router.post("/standard-mappings/{mapping_id}/discard")
def discard_standard_draft(mapping_id: str, payload: service.Discard, actor=Depends(user)):
    return service.discard_standard_draft(actor, mapping_id, payload)


@router.post("/standard-mappings/{mapping_id}/publish")
def publish_standard_mapping(mapping_id: str, payload: service.Publish, actor=Depends(user)):
    return service.publish_standard_mapping(actor, mapping_id, payload)


@router.post("/standard-mappings/{mapping_id}/trial")
def trial_standard_mapping(
    mapping_id: str, payload: service.StandardTrialRequest, actor=Depends(user)
):
    return service.trial_standard_mapping(actor, mapping_id, payload)


@router.delete("/standard-mappings/{mapping_id}")
def delete_standard_mapping(mapping_id: str, actor=Depends(user)):
    return service.delete_standard_mapping(actor, mapping_id)


@router.get("/standard-mappings/{mapping_id}/export")
def export_standard_mapping(
    mapping_id: str, draft: bool = False, actor=Depends(user)
):
    return service.export_standard_mapping(actor, mapping_id, draft=draft)


@router.post("/standard-mappings/import")
def import_standard_mapping(payload: service.StandardImportRequest, actor=Depends(user)):
    return service.import_standard_mapping(actor, payload)


@router.post("/standard-mappings/sample-leaves")
def sample_leaves(payload: service.SampleLeavesRequest, actor=Depends(user)):
    return service.sample_leaves(actor, payload)


@router.post("/devices/{device_id}/schema")
def device_schema(device_id: str, payload: service.SchemaRequest, actor=Depends(user)):
    return service.read_device_schema(actor, device_id, payload)


@router.get("/default-login")
def default_login(actor=Depends(user)):
    return service.default_login_status(actor)


@router.post("/probe")
def probe(payload: service.ProbeRequest, actor=Depends(user)):
    return service.probe_address(actor, payload)


@router.post("/browse")
def browse_direct(payload: service.DirectBrowseRequest, actor=Depends(user)):
    return service.browse_direct(actor, payload)


@router.post("/schema")
def schema_direct(payload: service.DirectSchemaRequest, actor=Depends(user)):
    return service.read_schema_direct(actor, payload)
