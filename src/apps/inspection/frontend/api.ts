import { api, API_BASE_URL } from '@netops/config/api'
import { createOfflineJobApi } from '@netops/services/offlineJobApi'
import type { DeviceListResponse, DevicePatrolLaunchRequest, DevicePatrolPreview, PatrolProductionReadiness, DevicePatrolLaunchResult, DeviceConnectionHealthResponse, DeviceExecutionPlanResponse, DeviceEvidenceTimelineResponse, DeviceDynamicGroup, WorkflowRunSummary, PatrolBatchPage, PatrolBatchGovernanceResult, PatrolBatchCancellationResult, PatrolBatchResultSummary, PatrolBatchDevicePage, PatrolReportDownload, OfflinePatrolAnalysisSummary, OfflinePatrolComparisonEvidence } from '@netops/services/api'
const responseFilename = (contentDisposition: unknown, fallback: string) => {
  const value = String(contentDisposition || '');
  const encoded = value.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded.replace(/^["']|["']$/g, ''));
    } catch {
      return encoded;
    }
  }
  return value.match(/filename="?([^";]+)"?/i)?.[1] || fallback;
};
const OFFLINE_PATROL_JOBS_BASE = "/apps/inspection/patrol/offline-jobs";
export const offlinePatrolApi = {
  ...createOfflineJobApi(OFFLINE_PATROL_JOBS_BASE),
};
export const inspectionDeviceApi = {
  list: async (params: Record<string, string | number | undefined> = {}) => {
    const response = await api.get<DeviceListResponse>("/apps/inspection/devices/", {
      params
    });
    return response.data;
  },
  groups: async () => {
    const response = await api.get<{
      items: string[];
    }>("/apps/inspection/devices/groups/");
    return response.data.items;
  },
  previewPatrol: async (data: DevicePatrolLaunchRequest) => {
    const response = await api.post<DevicePatrolPreview>("/apps/inspection/devices/patrol/preview/", data);
    return response.data;
  },
  patrolReadiness: async (params: {
    workflow_name?: string;
    launch_mode?: string;
  } = {}) => {
    const response = await api.get<PatrolProductionReadiness>("/apps/inspection/devices/patrol/readiness/", {
      params
    });
    return response.data;
  },
  launchPatrol: async (data: DevicePatrolLaunchRequest) => {
    const response = await api.post<DevicePatrolLaunchResult>("/apps/inspection/devices/patrol/launch/", data);
    return response.data;
  },
  getPatrolBatchLiveEventsUrl: (batchId: string) => `${API_BASE_URL}/apps/inspection/devices/patrol/batches/${batchId}/events/`,
  connectionHealth: async (deviceId: string, params: {
    limit?: number;
  } = {}) => {
    const response = await api.get<DeviceConnectionHealthResponse>(`/apps/inspection/devices/${deviceId}/connection-health/`, {
      params
    });
    return response.data;
  },
  executionPlans: async (deviceId: string, params: {
    limit?: number;
  } = {}) => {
    const response = await api.get<DeviceExecutionPlanResponse>(`/apps/inspection/devices/${deviceId}/execution-plans/`, {
      params
    });
    return response.data;
  },
  evidenceTimeline: async (deviceId: string, params: {
    limit?: number;
    workflow_run_id?: string;
    patrol_batch_id?: string;
  } = {}) => {
    const response = await api.get<DeviceEvidenceTimelineResponse>(`/apps/inspection/devices/${deviceId}/evidence-timeline/`, {
      params
    });
    return response.data;
  },
  dynamicGroups: async (params: {
    status?: string;
  } = {}) => {
    const response = await api.get<{
      items: DeviceDynamicGroup[];
    }>("/apps/inspection/devices/dynamic-groups/", {
      params
    });
    return response.data.items;
  }
};
export const inspectionBatchApi = {
  listRuns: async (params?: {
    limit?: number;
    template_name?: string;
    ticket_id?: string;
    source?: string;
    status?: string;
    device_id?: string;
    patrol_batch_id?: string;
  }): Promise<WorkflowRunSummary[]> => {
    const response = await api.get<WorkflowRunSummary[]>("/apps/inspection/legacy-runs", {
      params
    });
    return response.data;
  },
  listPatrolBatches: async (params?: {
    limit?: number;
    offset?: number;
    include_archived?: boolean;
    search?: string;
    status?: string;
  }): Promise<PatrolBatchPage> => {
    const response = await api.get<PatrolBatchPage>("/apps/inspection/batches/", {
      params
    });
    const items = response.data.items || [];
    const limit = response.data.limit || params?.limit || 25;
    const offset = response.data.offset || params?.offset || 0;
    const total = response.data.total ?? items.length;
    return {
      ...response.data,
      items,
      total,
      limit,
      offset,
      page: response.data.page || Math.floor(offset / limit) + 1,
      page_size: response.data.page_size || limit,
      page_count: response.data.page_count ?? (total ? Math.ceil(total / limit) : 0)
    };
  },
  archivePatrolBatch: async (batchId: string, data?: {
    reason?: string;
    keep_until?: string;
    force?: boolean;
  }): Promise<PatrolBatchGovernanceResult> => {
    const response = await api.post<PatrolBatchGovernanceResult>(`/apps/inspection/batches/${batchId}/archive/`, data || {});
    return response.data;
  },
  restorePatrolBatch: async (batchId: string, data?: {
    reason?: string;
    keep_until?: string;
  }): Promise<PatrolBatchGovernanceResult> => {
    const response = await api.post<PatrolBatchGovernanceResult>(`/apps/inspection/batches/${batchId}/restore/`, data || {});
    return response.data;
  },
  cancelPatrolBatch: async (batchId: string, data: {
    reason: string;
  }): Promise<PatrolBatchCancellationResult> => {
    const response = await api.post<PatrolBatchCancellationResult>(`/apps/inspection/batches/${batchId}/cancel/`, data);
    return response.data;
  },
  cancelPatrolBatchDevice: async (batchId: string, deviceId: string, data: {
    reason: string;
  }): Promise<{ success: boolean; device_id: string; status: string; finalization_errors?: { device_id: string; error: string }[] }> => {
    const response = await api.post(`/apps/inspection/batches/${batchId}/devices/${deviceId}/cancel/`, data);
    return response.data;
  },
  getPatrolBatchSummary: async (batchId: string): Promise<PatrolBatchResultSummary> => {
    const response = await api.get<PatrolBatchResultSummary>(`/apps/inspection/batches/${batchId}/summary/`);
    return response.data;
  },
  /** The result model an offline job's result page reads, built from this batch's device runs. */
  getPatrolBatchResultSummary: async (batchId: string): Promise<OfflinePatrolAnalysisSummary> => (
    await api.get<OfflinePatrolAnalysisSummary>(`/apps/inspection/batches/${batchId}/result-summary`, { timeout: 300000 })
  ).data,
  getPatrolBatchComparisonEvidence: async (batchId: string, changeId: string): Promise<OfflinePatrolComparisonEvidence> => (
    await api.get<OfflinePatrolComparisonEvidence>(
      `/apps/inspection/batches/${batchId}/comparison-evidence/${encodeURIComponent(changeId)}`,
      { timeout: 300000 },
    )
  ).data,
  listPatrolBatchDevices: async (batchId: string, params?: {
    limit?: number;
    offset?: number;
    search?: string;
    selection_status?: string;
  }): Promise<PatrolBatchDevicePage> => {
    const response = await api.get<PatrolBatchDevicePage>(`/apps/inspection/batches/${batchId}/devices`, {
      params
    });
    return response.data;
  },
  retryPatrolBatch: async (batchId: string, deviceId?: string): Promise<{
    success: boolean;
    patrol_batch_id: string;
    retryable_count: number;
    retried_count: number;
    new_patrol_batch_id?: string;
    runs: Array<{
      run_id: string;
      retry_of_run_id: string;
      device_id?: string;
      device_name?: string;
    }>;
  }> => {
    const requestId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const response = await api.post(`/apps/inspection/batches/${batchId}/retry/`, {
      request_id: requestId,
      ...(deviceId ? { device_id: deviceId } : {})
    });
    return response.data;
  },
  rerunPatrolBatch: async (batchId: string): Promise<{
    success: boolean;
    patrol_batch_id: string;
    new_patrol_batch_id: string;
    source_run_count: number;
    deduplicated_device_count: number;
    rerun_count: number;
    runs: Array<{
      run_id: string;
      rerun_of_run_id: string;
      device_id?: string;
      device_name?: string;
    }>;
  }> => {
    const response = await api.post(`/apps/inspection/batches/${batchId}/rerun/`, {
      request_id: crypto.randomUUID()
    });
    return response.data;
  },
  exportPatrolBatch: async (batchId: string): Promise<Blob> => {
    const response = await api.get(`/apps/inspection/batches/${batchId}/export.csv`, {
      responseType: 'blob'
    });
    return response.data;
  },
  exportPatrolBatchReport: async (batchId: string, reportManifestId?: string): Promise<PatrolReportDownload> => {
    const response = await api.get(`/apps/inspection/batches/${batchId}/report.docx`, {
      responseType: 'blob',
      params: reportManifestId ? {
        report_manifest_id: reportManifestId
      } : undefined
    });
    return {
      blob: response.data,
      filename: responseFilename(response.headers['content-disposition'], `${batchId}-patrol-report.docx`),
      status: response.headers['x-netops-report-status']
    };
  },
  exportPatrolBatchTechnicalWorkbook: async (batchId: string): Promise<PatrolReportDownload> => {
    const response = await api.get(`/apps/inspection/batches/${batchId}/report.xlsx`, {
      responseType: 'blob'
    });
    return {
      blob: response.data,
      filename: responseFilename(response.headers['content-disposition'], `${batchId}-technical-report.xlsx`),
      status: response.headers['x-netops-report-status']
    };
  },
  exportPatrolBatchRawData: async (batchId: string): Promise<Blob> => {
    const response = await api.get(`/apps/inspection/batches/${batchId}/raw-data.jsonl`, {
      responseType: 'blob'
    });
    return response.data;
  },
  exportPatrolBatchRawCli: async (batchId: string, reportManifestId?: string): Promise<Blob> => {
    const response = await api.get(`/apps/inspection/batches/${batchId}/raw-cli.zip`, {
      responseType: 'blob',
      params: reportManifestId ? {
        report_manifest_id: reportManifestId
      } : undefined
    });
    return response.data;
  },
  exportPatrolBatchEvents: async (batchId: string): Promise<Blob> => {
    const response = await api.get(`/apps/inspection/batches/${batchId}/events.csv`, {
      responseType: 'blob'
    });
    return response.data;
  }
};
