// SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
// SPDX-License-Identifier: Apache-2.0

import { api } from '@netops/config/api'
import { createOfflineJobApi } from '@netops/services/offlineJobApi'
import type {
  AdapterFieldsSaved,
  AdapterFieldsState,
  AdapterProjectionCandidateInput,
  AdapterProjectionCandidateResult,
  AdapterProjectionPreviewResult,
  CanonicalObservationCatalog,
  CanonicalRuleCandidates,
  CheckItemCatalogChange,
  CheckItemCatalogCheckItemDeleteResult,
  CheckItemDeletePreview,
  CheckItemRollbackPreview,
  RuleGenerationGuide,
  CheckItemEventList,
  CheckItemEventTally,
  CheckItemCatalogCheckItemDraftInput,
  CheckItemCatalogImpact,
  CheckItemCatalogImplementationDeleteResult,
  CheckItemCatalogImplementationDraftInput,
  CheckItemProductionGroupPage,
  CheckItemRulePreview,
  CheckItemOverview,
  CheckItemReleasePreview,
  CheckItemRulesInForce,
  OfflineCommandAssetUnitDetail,
  OfflineCommandAssetUnitPage,
  OfflineRuleAssetPipeline,
  ParserApprovalAuditPage,
  ParserBackfillJob,
  ParserChangePolicy,
  ParserCheckItem,
  ParserCommandAlias,
  ParserCommandProfile,
  ParserCommandProfileImpactPreview,
  ParserCoverage,
  ParserDatasetCoverage,
  ParserEventRule,
  ParserGenerationAttempt,
  ParserImportPreview,
  ParserJobItem,
  ParserPage,
  ParserPageParams,
  ParserTemplateComparison,
  ParserTemplateItem,
  ParserTemplatePreview,
} from '@netops/services/api'

export const parserApi = {
  publishedAssetAction: async (data: {
    kind: 'parser' | 'policy' | 'event'
    action: 'deprecate' | 'delete'
    ids: string[]
    reason?: string
  }): Promise<{ succeeded: number; failed: number; results: Array<{ id: string; success: boolean; error?: string }> }> => (
    await api.post('/parser/published-assets/bulk-action/', data)
  ).data,
  templates: async (params: ParserPageParams = {}): Promise<ParserPage<ParserTemplateItem>> => {
    const response = await api.get<ParserPage<ParserTemplateItem>>('/parser/templates/', { params })
    return response.data
  },
  jobs: async (params: ParserPageParams = {}): Promise<ParserPage<ParserJobItem>> => {
    const response = await api.get<ParserPage<ParserJobItem>>('/parser/jobs/', { params })
    return response.data
  },
  backfills: async (params: ParserPageParams = {}): Promise<ParserPage<ParserBackfillJob>> => {
    const response = await api.get<ParserPage<ParserBackfillJob>>('/parser/backfills/', { params })
    return response.data
  },
  changePolicies: async (params: ParserPageParams = {}): Promise<ParserPage<ParserChangePolicy>> => {
    const response = await api.get<ParserPage<ParserChangePolicy>>('/parser/change-policies/', { params })
    return response.data
  },
  approvalAudit: async (params: ParserPageParams = {}): Promise<ParserApprovalAuditPage> => {
    const response = await api.get<ParserApprovalAuditPage>('/parser/approval-audit/', { params })
    return response.data
  },
  job: async (id: string) => {
    const response = await api.get<ParserJobItem>(`/parser/jobs/${id}/`)
    return response.data
  },
  jobAttempts: async (id: string, includeTemplate = false) => {
    const response = await api.get<{ items: ParserGenerationAttempt[] }>(
      `/parser/jobs/${id}/attempts/`,
      { params: { include_template: includeTemplate } },
    )
    return response.data.items
  },
  submitManualCandidate: async (
    id: string,
    data: {
      template_text: string
      based_on_template_id?: string
      reason?: string
    },
  ) => (await api.post(`/parser/jobs/${id}/manual-candidate/`, data)).data,
  updateJobSpec: async (
    id: string,
    data: { parser_spec: Record<string, unknown>; confirmed: boolean; reason: string },
  ) => (await api.put(`/parser/jobs/${id}/spec/`, data)).data,
  suggestJobSpec: async (id: string, revisionInstruction = '', checkItemId = '') => (
    await api.post(`/parser/jobs/${id}/suggest-spec/`, {
      reason: revisionInstruction.trim()
        ? 'Engineer requested a natural-language ParserSpec revision'
        : 'Generate ParserSpec draft from sanitized samples',
      revision_instruction: revisionInstruction.trim() || undefined,
      check_item_id: checkItemId.trim() || undefined,
    })
  ).data,
  updateJobSampleRole: async (
    jobId: string,
    sampleId: string,
    data: {
      role: 'unassigned' | 'generation' | 'acceptance' | 'negative'
      expectation?: { record_count: number; primary_keys: string[][] }
      reason: string
    },
  ) => (await api.put(`/parser/jobs/${jobId}/samples/${sampleId}/role/`, data)).data,
  aliases: async (params: ParserPageParams = {}): Promise<ParserPage<ParserCommandAlias>> => {
    const response = await api.get<ParserPage<ParserCommandAlias>>('/parser/aliases/', { params })
    return response.data
  },
  coverage: async (params: { by_effective_plan?: boolean } = {}) => {
    const response = await api.get<ParserCoverage>('/parser/coverage/', { params })
    return response.data
  },
  preview: async (id: string) => {
    const response = await api.get<ParserTemplatePreview>(`/parser/templates/${id}/preview/`)
    return response.data
  },
  comparison: async (id: string) => {
    const response = await api.get<ParserTemplateComparison>(`/parser/templates/${id}/comparison/`)
    return response.data
  },
  datasets: async (datasetIds: string[] = []) => {
    const response = await api.get<{ items: ParserDatasetCoverage[] }>('/parser/datasets/', {
      params: datasetIds.length ? { dataset_ids: datasetIds.join(',') } : undefined,
    })
    return response.data.items
  },
  previewImport: async (data: { source_path: string; dataset_id?: string }) => (
    await api.post<ParserImportPreview>('/parser/import-preview/', data)
  ).data,
  semanticReview: async (
    id: string,
    data: {
      reason: string
      result_confirmed: boolean
      primary_key_confirmed: boolean
    },
  ) => (await api.post(`/parser/templates/${id}/semantic-review/`, data)).data,
  activate: async (id: string, reason: string) => (
    await api.post(`/parser/templates/${id}/activate/`, { reason })
  ).data,
  reject: async (id: string, reason: string) => (await api.post(`/parser/templates/${id}/reject/`, { reason })).data,
  deprecate: async (id: string, reason: string) => (await api.post(`/parser/templates/${id}/deprecate/`, { reason })).data,
  retryAndDispatchJob: async (id: string) => (
    await api.post(`/parser/jobs/${id}/retry-dispatch/`)
  ).data,
  cancelJob: async (id: string) => (await api.post(`/parser/jobs/${id}/cancel/`)).data,
  recoverJob: async (id: string, reason?: string) => (
    await api.post(`/parser/jobs/${id}/recover/`, reason ? { reason } : {})
  ).data,
  dispatchJob: async (id: string) => (await api.post(`/parser/jobs/${id}/dispatch/`)).data,
  dispatch: async () => (await api.post('/parser/dispatch/')).data,
  eventRules: async (params: ParserPageParams = {}): Promise<ParserPage<ParserEventRule>> => {
    const response = await api.get<ParserPage<ParserEventRule>>('/parser/event-rules/', { params })
    return response.data
  },
  commandProfiles: async (params: ParserPageParams = {}): Promise<ParserPage<ParserCommandProfile>> => {
    const response = await api.get<ParserPage<ParserCommandProfile>>('/parser/command-profiles/', { params })
    return response.data
  },
  upsertCommandProfile: async (data: {
    name: string
    action?: string
    commands?: string[]
    check_item_ids?: string[]
    status?: string
  }) => (await api.post('/parser/command-profiles/', data)).data,
  checkItems: async (params: ParserPageParams & { category?: string } = {}): Promise<ParserPage<ParserCheckItem>> => {
    const response = await api.get<ParserPage<ParserCheckItem>>('/parser/check-items/', { params })
    return response.data
  },
  catalogChanges: async (params: ParserPageParams = {}): Promise<ParserPage<CheckItemCatalogChange>> => {
    const response = await api.get<ParserPage<CheckItemCatalogChange>>('/parser/catalog/changes/', { params })
    return response.data
  },
  getCatalogChange: async (changeId: string): Promise<CheckItemCatalogChange> => (
    await api.get<CheckItemCatalogChange>(`/parser/catalog/changes/${changeId}/`)
  ).data,
  canonicalObservations: async (): Promise<CanonicalObservationCatalog> => (
    await api.get<CanonicalObservationCatalog>('/parser/catalog/canonical-observations/')
  ).data,
  createCheckItemRuleCandidateDrafts: async (
    checkItemVersionId: string,
  ): Promise<CanonicalRuleCandidates> => (
    await api.post<CanonicalRuleCandidates>(
      `/parser/catalog/check-item-versions/${checkItemVersionId}/rule-candidates/drafts/`,
    )
  ).data,
  previewCheckItemRules: async (data: {
    id: string
    result_mode: CheckItemCatalogCheckItemDraftInput['result_mode']
    canonical_contract: Record<string, unknown>
  }): Promise<CheckItemRulePreview> => (
    await api.post<CheckItemRulePreview>('/parser/catalog/check-items/rule-preview/', data)
  ).data,
  checkItemOverview: async (checkItemId: string): Promise<CheckItemOverview> => (
    await api.get<CheckItemOverview>(
      `/parser/catalog/check-items/${encodeURIComponent(checkItemId)}/overview/`,
    )
  ).data,
  checkItemEvents: async (checkItemId: string, eventType: string): Promise<CheckItemEventList> => (
    await api.get<CheckItemEventList>(
      `/parser/catalog/check-items/${encodeURIComponent(checkItemId)}/events/`,
      { params: { event_type: eventType, limit: 10 } },
    )
  ).data,
  closeRetiredRuleEvents: async (checkItemId: string): Promise<{ events_closed: CheckItemEventTally[] }> => (
    await api.post<{ events_closed: CheckItemEventTally[] }>(
      `/parser/catalog/check-items/${encodeURIComponent(checkItemId)}/retired-events/close/`,
    )
  ).data,
  ruleGenerationGuide: async (): Promise<RuleGenerationGuide> => (
    await api.get<RuleGenerationGuide>('/parser/catalog/rule-generation-guide/')
  ).data,
  adapterFields: async (implementationId: string, checkItemId: string): Promise<AdapterFieldsState> => (
    await api.get<AdapterFieldsState>(
      `/parser/catalog/adapters/${encodeURIComponent(implementationId)}/fields/`,
      { params: { check_item_id: checkItemId } },
    )
  ).data,
  tryAdapterFields: async (
    implementationId: string, checkItemId: string, fields: string[],
  ): Promise<AdapterFieldsState> => (
    await api.post<AdapterFieldsState>(
      `/parser/catalog/adapters/${encodeURIComponent(implementationId)}/fields/trial/`,
      { check_item_id: checkItemId, fields },
    )
  ).data,
  saveAdapterFields: async (
    implementationId: string, checkItemId: string, fields: string[],
  ): Promise<AdapterFieldsSaved> => (
    await api.post<AdapterFieldsSaved>(
      `/parser/catalog/adapters/${encodeURIComponent(implementationId)}/fields/save/`,
      { check_item_id: checkItemId, fields },
    )
  ).data,
  previewCheckItemRollback: async (checkItemId: string): Promise<CheckItemRollbackPreview> => (
    await api.post<CheckItemRollbackPreview>(
      `/parser/catalog/check-items/${encodeURIComponent(checkItemId)}/rollback-preview/`,
    )
  ).data,
  discardCatalogDraft: async (changeId: string): Promise<CheckItemCatalogChange> => (
    await api.post<CheckItemCatalogChange>(`/parser/catalog/changes/${changeId}/discard/`)
  ).data,
  previewCheckItemDelete: async (checkItemId: string): Promise<CheckItemDeletePreview> => (
    await api.post<CheckItemDeletePreview>(
      `/parser/catalog/check-items/${encodeURIComponent(checkItemId)}/delete-preview/`,
    )
  ).data,
  checkItemRulesInForce: async (checkItemId: string): Promise<CheckItemRulesInForce> => (
    await api.get<CheckItemRulesInForce>(
      `/parser/catalog/check-items/${encodeURIComponent(checkItemId)}/active-rules/`,
    )
  ).data,
  createCheckItemDraft: async (
    data: CheckItemCatalogCheckItemDraftInput,
    idempotencyKey: string,
  ): Promise<CheckItemCatalogChange> => (
    await api.post<CheckItemCatalogChange>('/parser/catalog/check-items/drafts/', data, {
      headers: { 'Idempotency-Key': idempotencyKey },
    })
  ).data,
  deleteCheckItem: async (
    checkItemId: string,
    reason: string | undefined,
    idempotencyKey: string,
  ): Promise<CheckItemCatalogCheckItemDeleteResult> => (
    await api.delete<CheckItemCatalogCheckItemDeleteResult>(
      `/parser/catalog/check-items/${checkItemId}/`,
      {
        data: { reason: reason?.trim() || '' },
        headers: { 'Idempotency-Key': idempotencyKey },
      },
    )
  ).data,
  createCollectionImplementationDraft: async (
    data: CheckItemCatalogImplementationDraftInput,
    idempotencyKey: string,
  ): Promise<CheckItemCatalogChange> => (
    await api.post<CheckItemCatalogChange>('/parser/catalog/implementations/drafts/', data, {
      headers: { 'Idempotency-Key': idempotencyKey },
    })
  ).data,
  previewCommandAdapter: async (data: {
    adapter_spec: Record<string, unknown>
    record_sets: Record<string, Array<Record<string, unknown>>>
    device_id?: string
    adapter_version_id?: string
  }): Promise<AdapterProjectionPreviewResult> => (
    await api.post<AdapterProjectionPreviewResult>('/parser/catalog/command-adapters/preview/', data)
  ).data,
  generateAdapterProjectionCandidate: async (
    data: AdapterProjectionCandidateInput,
  ): Promise<AdapterProjectionCandidateResult> => (
    await api.post<AdapterProjectionCandidateResult>(
      '/parser/catalog/adapter-projections/candidates/',
      data,
    )
  ).data,
  validateAdapterProjection: async (
    data: Omit<AdapterProjectionCandidateInput, 'generation_provider' | 'max_agent_attempts'> & {
      proposal: Record<string, unknown>
    },
  ): Promise<AdapterProjectionCandidateResult> => (
    await api.post<AdapterProjectionCandidateResult>(
      '/parser/catalog/adapter-projections/validate/',
      data,
    )
  ).data,
  deleteCollectionImplementation: async (
    implementationId: string,
    reason: string | undefined,
    idempotencyKey: string,
  ): Promise<CheckItemCatalogImplementationDeleteResult> => (
    await api.delete<CheckItemCatalogImplementationDeleteResult>(
      `/parser/catalog/implementations/${implementationId}/`,
      {
        data: { reason: reason?.trim() || '' },
        headers: { 'Idempotency-Key': idempotencyKey },
      },
    )
  ).data,
  previewCatalogChange: async (changeId: string): Promise<CheckItemCatalogImpact> => (
    await api.post<CheckItemCatalogImpact>(`/parser/catalog/changes/${changeId}/impact-preview/`)
  ).data,
  previewCheckItemRelease: async (changeId: string): Promise<CheckItemReleasePreview> => (
    await api.post<CheckItemReleasePreview>(`/parser/catalog/changes/${changeId}/release-preview/`)
  ).data,
  submitCatalogChange: async (
    changeId: string,
    data: { reason?: string; expected_impact_digest: string },
    idempotencyKey: string,
  ): Promise<CheckItemCatalogChange> => (
    await api.post<CheckItemCatalogChange>(`/parser/catalog/changes/${changeId}/submit/`, data, {
      headers: { 'Idempotency-Key': idempotencyKey },
    })
  ).data,
  decideCatalogChange: async (
    changeId: string,
    decision: 'approve' | 'reject',
    data: {
      reason?: string
      expected_impact_digest: string
      rollout_campaign_id?: string
    },
    idempotencyKey: string,
  ): Promise<CheckItemCatalogChange> => (
    await api.post<CheckItemCatalogChange>(`/parser/catalog/changes/${changeId}/${decision}/`, data, {
      headers: { 'Idempotency-Key': idempotencyKey },
    })
  ).data,
  activateCommandProfile: async (profileVersionId: string, reason: string) =>
    (await api.post(`/parser/command-profiles/${profileVersionId}/activate/`, { reason })).data,
  upsertCommandProfileBinding: async (data: {
    profile_version_id: string
    selector: Record<string, unknown>
    priority?: number
    status?: string
  }) => (await api.post('/parser/command-profile-bindings/', data)).data,
  enableCommandProfileBinding: async (bindingId: string, reason: string) =>
    (await api.post(`/parser/command-profile-bindings/${bindingId}/enable/`, { reason })).data,
  disableCommandProfileBinding: async (bindingId: string, reason: string) =>
    (await api.post(`/parser/command-profile-bindings/${bindingId}/disable/`, { reason })).data,
  commandProfileImpactPreview: async (data: {
    profile_version_id?: string
    profile_name?: string
    action?: string
    commands?: string[]
    selector?: Record<string, unknown>
    mode?: string
    limit?: number
    save_evidence?: boolean
  }) => {
    const response = await api.post<ParserCommandProfileImpactPreview>(
      '/parser/command-profiles/impact-preview/',
      data,
    )
    return response.data
  },
}

const RULE_ASSET_SOURCE_JOBS_BASE = '/parser/asset-source-jobs'

export const ruleAssetSourceApi = {
  ...createOfflineJobApi(RULE_ASSET_SOURCE_JOBS_BASE),
  assetPipeline: async (id: string): Promise<OfflineRuleAssetPipeline> => (
    await api.get<OfflineRuleAssetPipeline>(
      `${RULE_ASSET_SOURCE_JOBS_BASE}/${id}/asset-production-pipeline/`,
    )
  ).data,
  refreshCommandAssetUnits: async (id: string): Promise<{ unit_count: number }> => (
    await api.post(
      `${RULE_ASSET_SOURCE_JOBS_BASE}/${id}/command-asset-units/refresh/`,
      {},
    )
  ).data,
  commandAssetUnits: async (id: string, params: {
    page?: number
    page_size?: number
    search?: string
    status?: string
    stage?: string
    vendor?: string
    model?: string
    asset_mode?: string
  } = {}): Promise<OfflineCommandAssetUnitPage> => (
    await api.get<OfflineCommandAssetUnitPage>(
      `${RULE_ASSET_SOURCE_JOBS_BASE}/${id}/command-asset-units/`,
      { params },
    )
  ).data,
  checkItemProductionGroups: async (params: {
    page?: number
    page_size?: number
    search?: string
    bucket?: string
    governance_status?: string
    stage?: string
    vendor?: string
    model?: string
    asset_mode?: string
    offline_job_id?: string
  } = {}): Promise<CheckItemProductionGroupPage> => (
    await api.get<CheckItemProductionGroupPage>(
      '/parser/asset-production/check-items/',
      { params },
    )
  ).data,
  commandAssetUnit: async (id: string, unitId: string, params: {
    evidence_page?: number
    evidence_page_size?: number
  } = {}): Promise<OfflineCommandAssetUnitDetail> => (
    await api.get<OfflineCommandAssetUnitDetail>(
      `${RULE_ASSET_SOURCE_JOBS_BASE}/${id}/command-asset-units/${unitId}/`,
      { params },
    )
  ).data,
  confirmCommandAssetNotApplicable: async (
    id: string,
    unitId: string,
    payload: { reason: string },
  ): Promise<{ success: boolean }> => (
    await api.post(
      `${RULE_ASSET_SOURCE_JOBS_BASE}/${id}/command-asset-units/${unitId}/confirm-not-applicable/`,
      payload,
    )
  ).data,
  associateUnclassifiedCommandAsset: async (
    id: string,
    unitId: string,
    payload: { check_item_id: string; auto_continue?: boolean },
  ): Promise<{
    success: boolean
    association: {
      check_item_id: string
      check_item_version_id: string
    }
    parser_job_id?: string | null
    autopilot_error?: string
  }> => (
    await api.post(
      `${RULE_ASSET_SOURCE_JOBS_BASE}/${id}/command-asset-units/${unitId}/check-item-association/`,
      payload,
    )
  ).data,
  deleteUnclassifiedCommandAsset: async (
    id: string,
    unitId: string,
  ): Promise<{ success: boolean; unit_id: string; asset_key: string }> => (
    await api.delete(
      `${RULE_ASSET_SOURCE_JOBS_BASE}/${id}/command-asset-units/${unitId}/`,
    )
  ).data,
}
