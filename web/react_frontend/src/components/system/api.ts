import { api } from '../../config/api'

export interface GroupRecord { id: number; name: string; member_ids: number[]; app_ids: string[]; protected: boolean; revision: string }
export interface GroupData { items: GroupRecord[]; users: { id: number; username: string; is_active: boolean }[] }
export interface AppRecord { id: string; name: string; state: string; revision: string; grants: { user_id: number | null; group_id: number | null }[] }
export interface AccessUser { id: number; username: string; is_active: boolean; role: string; group_ids: number[] }
export interface AccessData { items: AppRecord[]; users: AccessUser[]; groups: { id: number; name: string; protected: boolean }[] }
export interface Principal { id: number; name: string; email?: string; is_active?: boolean; role?: string; protected?: boolean; member_count?: number; sources?: string[] }
export interface DirectoryRequest { kind: 'user' | 'group'; search?: string; page?: number; page_size?: number; ids?: number[]; exclude_ids?: number[]; access?: { user_ids: number[]; group_ids: number[] } }

export interface AiLogItem {
  run_id: string
  owner_id: string
  username: string
  conversation_id: string
  conversation_title: string
  status: string
  error_code: string | null
  status_message: string
  created_at: string | null
  ended_at: string | null
  elapsed_ms: number | null
  model: string | null
  reasoning_effort: string | null
  model_rounds: number
  tool_calls: number
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  step_count: number
  has_trace: boolean
  has_requests: boolean
}

export interface AiLogSummary {
  total_runs: number
  completed_runs: number
  failed_runs: number
  cancelled_runs: number
  active_runs: number
  success_rate: number
  total_tokens: number
  prompt_tokens: number
  completion_tokens: number
  avg_elapsed_ms: number
  avg_tool_calls: number
  models: string[]
  users: { id: string; username: string }[]
}

export interface AiLogListResponse {
  items: AiLogItem[]
  total: number
  page: number
  page_size: number
  summary: AiLogSummary
}

export interface AiLogTimelineCall {
  id: string
  tool: string
  arguments: unknown
  ok: boolean | null
  result: string
}

export interface AiLogTimelineStep {
  step: number | null
  at: number
  said: string
  reasoning: string
  calls: AiLogTimelineCall[]
}

export interface AiLogRequestMessage {
  role: string
  content: string
  total_chars: number
  truncated: boolean
  tool_call_id?: string
  reasoning?: string
  reasoning_chars?: number
  tool_calls?: { id?: string | null; name?: string | null; arguments: string }[]
}

export interface AiLogRequestRound {
  round: number | null
  at: string | null
  seconds: number | null
  finish_reason: string | null
  usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
  error: string | null
  settings: Record<string, unknown>
  tool_count: number
  tool_names: string[]
  tools_changed: boolean
  system_chars: number
  system_changed: boolean
  system_prompt: string | null
  system_diff: string[] | null
  total_messages: number
  history_rewritten: boolean
  new_messages: AiLogRequestMessage[]
}

export interface AiLogDetailResponse {
  summary: AiLogItem & {
    authorization_checks: number
    timings_ms: Record<string, number>
    model_finish_reason: string | null
    sdk_finish_reason: string | null
  }
  question: string | null
  answer: string | null
  timeline: {
    model: string | null
    question: string | null
    answer: string | null
    end: string | null
    steps: AiLogTimelineStep[]
  } | null
  requests: AiLogRequestRound[]
  progress: {
    steps?: Array<{
      id: string
      label: string
      tool?: string
      detail?: string
      status: string
      summary?: string
      subagent?: boolean
      started_at?: string
      ended_at?: string
    }>
    todos?: Array<{ content: string; status: string }>
    metrics?: Record<string, unknown>
    message?: string
  }
}

export interface AiLogQueryParams {
  user_id?: string
  date_from?: string
  date_to?: string
  status?: string
  model?: string
  search?: string
  page?: number
  page_size?: number
}

export const systemApi = {
  directory: async (body: DirectoryRequest): Promise<{ items: Principal[]; total: number }> => (await api.post('/platform/principals/', body)).data,
  groups: async (): Promise<GroupData> => (await api.get('/platform/groups/?compact=1')).data,
  saveGroup: async (data: { name: string; member_ids: number[]; revision?: string }, id?: number) =>
    (id ? await api.patch(`/platform/groups/${id}/`, data) : await api.post('/platform/groups/', data)).data,
  deleteGroup: async (id: number, revision: string) => (await api.delete(`/platform/groups/${id}/`, { data: { revision } })).data,
  access: async (): Promise<AccessData> => (await api.get('/platform/apps/admin/?compact=1')).data,
  saveAccess: async (appId: string, user_ids: number[], group_ids: number[], revision: string) =>
    (await api.put(`/platform/apps/admin/${appId}/`, { user_ids, group_ids, revision })).data,
  aiLogs: async (params: AiLogQueryParams): Promise<AiLogListResponse> =>
    (await api.get('/apps/assistant/admin/logs', { params })).data,
  aiLogDetail: async (runId: string): Promise<AiLogDetailResponse> =>
    (await api.get(`/apps/assistant/admin/logs/${encodeURIComponent(runId)}`)).data,
  exportAiLog: async (runId: string): Promise<Blob> =>
    (await api.get(`/apps/assistant/admin/logs/${encodeURIComponent(runId)}/export`, { responseType: 'blob' })).data,
}
export const systemError = (error: unknown) => error instanceof Error ? error.message : '操作失败，请重试'
export function accessSources(user: AccessUser, users: number[], groups: number[], availableGroups: AccessData['groups']): string[] {
  if (user.role === 'admin') return ['平台管理员默认权限']
  return [ ...(users.includes(user.id) ? ['直接授权'] : []),
    ...availableGroups.filter(g => groups.includes(g.id) && user.group_ids.includes(g.id)).map(g => `用户组：${g.name}`) ]
}
