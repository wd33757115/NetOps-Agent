import { API_BASE_URL, api, getAccessToken } from '@netops/config/api'
import { parseSseBuffer } from '@netops/services/authenticatedSse'

const ROOT = '/apps/rule-governance/studio'

export interface StudioUnitInfo {
  id: string
  offline_job_id: string
  vendor: string
  model: string
  family: string
  canonical_command: string
  parser_job_id: string
  parser_template_id: string
  sample_count: number
  device_count: number
}

export interface StudioSample {
  id: string
  device_id: string
  device_name: string
  sample_role: string
  sanitized_text: string
  line_count: number
  sha256: string
}

export interface StudioCheckItemField {
  observation_type: string
  field: string
  required: boolean
  value_type: string
  unit?: string | null
  dimensions: string[]
}

export interface StudioCheckItemView {
  id: string
  version_id: string
  name: string
  category: string
  description: string
  result_mode: string
  assessment_mode: string
  fields: StudioCheckItemField[]
  dimensions: string[]
}

export interface StudioAvailableCheckItem {
  id: string
  name: string
  category: string
  result_mode: string
}

export interface StudioTextFsmSampleResult {
  sample_id: string
  device_name: string
  device_id?: string
  role: string
  error: string | null
  row_count: number
  rows: Array<Record<string, unknown>>
  truncated?: boolean
  unmatched_lines: Array<{ line_no: number; text: string }>
  negative_violation: boolean
}

export interface StudioSimulation {
  mode: string
  textfsm: {
    compiled: boolean
    error: string | null
    fields: string[]
    samples: StudioTextFsmSampleResult[]
    total_rows: number
    negative_violations: number
    empty_positive_samples: number
  } | null
  adapter_spec: Record<string, unknown> | null
  adapter_valid: boolean
  observations: Array<{
    device_id: string
    device_name: string
    entity_type: string
    entity_key: string
    field: string
    observation_type: string
    value: unknown
    unit?: string | null
    dimensions: Record<string, unknown>
  }>
  findings: Array<{
    device_id: string
    entity_type: string
    entity_key: string
    field: string
    value: unknown
    status: string
    event_type?: string
    message: string
    rule_name?: string
  }>
  rules_used: Array<{
    name: string
    event_type: string
    condition: Record<string, unknown>
    description: string
  }>
  summary: {
    sample_count: number
    parsed_row_count: number
    observation_count: number
    abnormal_count: number
    unmatched_line_count: number
  }
  errors: string[]
  warnings: string[]
  ready_to_publish: boolean
}

export interface StudioToolEvent {
  id: string
  name: string
  call_summary: string
  ok?: boolean
  result_summary?: string
}

export interface StudioMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  tool_events?: StudioToolEvent[]
  created_at?: string
}

export interface StudioState {
  unit: StudioUnitInfo
  samples: StudioSample[]
  check_item: StudioCheckItemView | null
  available_check_items: StudioAvailableCheckItem[]
  draft: {
    template_text: string
    adapter_spec: Record<string, unknown> | null
    rules_override: Array<Record<string, unknown>> | null
  }
  simulation: StudioSimulation | null
  messages: StudioMessage[]
  updated_at?: string | null
}

export interface StudioPublishResult {
  success: boolean
  template_id: string | null
  implementation_id: string
  implementation_version_id: string
  check_item_id: string
  check_item_name: string
  rule_bundle_id: string | null
  summary: StudioSimulation['summary']
}

export const ruleStudioApi = {
  get: async (jobId: string, unitId: string): Promise<StudioState> => (
    await api.get<StudioState>(`${ROOT}/units/${encodeURIComponent(jobId)}/${encodeURIComponent(unitId)}`)
  ).data,

  bindCheckItem: async (jobId: string, unitId: string, checkItemId: string): Promise<StudioState> => (
    await api.post<StudioState>(
      `${ROOT}/units/${encodeURIComponent(jobId)}/${encodeURIComponent(unitId)}/check-item`,
      { check_item_id: checkItemId },
    )
  ).data,

  simulate: async (
    jobId: string,
    unitId: string,
    data: {
      template_text: string
      adapter_spec?: Record<string, unknown> | null
      rules_override?: Array<Record<string, unknown>> | null
      check_item_id?: string | null
    },
  ): Promise<{ draft: StudioState['draft']; simulation: StudioSimulation }> => (
    await api.post(
      `${ROOT}/units/${encodeURIComponent(jobId)}/${encodeURIComponent(unitId)}/simulate`,
      data,
    )
  ).data,

  publish: async (
    jobId: string,
    unitId: string,
    data: {
      check_item_id: string
      template_text: string
      adapter_spec?: Record<string, unknown> | null
      rules_override?: Array<Record<string, unknown>> | null
      reason?: string
    },
  ): Promise<StudioPublishResult> => (
    await api.post<StudioPublishResult>(
      `${ROOT}/units/${encodeURIComponent(jobId)}/${encodeURIComponent(unitId)}/publish`,
      data,
    )
  ).data,

  reset: async (jobId: string, unitId: string): Promise<StudioState> => (
    await api.post<StudioState>(
      `${ROOT}/units/${encodeURIComponent(jobId)}/${encodeURIComponent(unitId)}/reset`,
      {},
    )
  ).data,

  streamChat: (
    jobId: string,
    unitId: string,
    message: string,
    handlers: {
      onStatus?: (text: string) => void
      onToolCall?: (ev: { id: string; name: string; summary: string }) => void
      onToolResult?: (ev: { id: string; name: string; ok: boolean; summary: string }) => void
      onDraft?: (payload: {
        template_text: string
        adapter_spec: Record<string, unknown> | null
        rules_override: Array<Record<string, unknown>> | null
        check_item: StudioCheckItemView | null
        simulation: StudioSimulation | null
      }) => void
      onMessage?: (payload: { content: string; tool_events: StudioToolEvent[] }) => void
      onDone?: (payload: { ready_to_publish: boolean }) => void
      onError?: (err: string) => void
    },
  ): (() => void) => {
    const controller = new AbortController()
    const url = `${API_BASE_URL}${ROOT}/units/${encodeURIComponent(jobId)}/${encodeURIComponent(unitId)}/chat`

    void (async () => {
      const token = getAccessToken()
      const response = await fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ message }),
        signal: controller.signal,
      })
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        throw new Error(text || `请求失败 (${response.status})`)
      }
      if (!response.body) {
        throw new Error('流式响应不可用')
      }
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''

      const dispatch = (ev: { event: string; data: string }) => {
        try {
          const parsed = JSON.parse(ev.data)
          if (ev.event === 'status') handlers.onStatus?.(parsed.text || '')
          else if (ev.event === 'tool_call') handlers.onToolCall?.(parsed)
          else if (ev.event === 'tool_result') handlers.onToolResult?.(parsed)
          else if (ev.event === 'draft') handlers.onDraft?.(parsed)
          else if (ev.event === 'message') handlers.onMessage?.(parsed)
          else if (ev.event === 'done') handlers.onDone?.(parsed)
          else if (ev.event === 'error') handlers.onError?.(parsed.message || '执行出错')
        } catch {
          // ignore malformed SSE frame
        }
      }

      while (!controller.signal.aborted) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const parsed = parseSseBuffer(buffer)
        buffer = parsed.rest
        parsed.events.forEach(dispatch)
      }
      buffer += decoder.decode()
      parseSseBuffer(buffer, true).events.forEach(dispatch)
    })().catch((error: unknown) => {
      if (controller.signal.aborted) return
      handlers.onError?.(error instanceof Error ? error.message : String(error))
    })

    return () => controller.abort()
  },
}
