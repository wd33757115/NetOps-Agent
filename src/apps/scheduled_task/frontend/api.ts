/** 定时任务应用 API 客户端 + 类型。 */
import { api } from '@netops/config/api'
import { inspectionDeviceApi } from '../../inspection/frontend/api'
import type { DevicePatrolLaunchRequest, DevicePatrolPreview, ManagedDevice } from '@netops/services/api'

const BASE = '/apps/scheduled-task'

export interface ScheduledTaskSchedule {
  kind: 'daily' | 'weekly' | 'monthly' | 'cron'
  time_of_day: string
  weekday: number | null
  month_day: number | null
  cron_expr: string | null
  cron_effective: string
  label: string
}

export interface ScheduledTaskRun {
  id: string
  task_id: string
  task_name: string
  owner_id: string
  owner_name: string
  action_id?: string
  planned_at: string | null
  status: 'dispatched' | 'success' | 'failed' | 'stopped'
  origin_ref: string | null
  started_at: string | null
  finished_at: string | null
  duration_ms: number | null
  summary: Record<string, unknown> | null
  error: string | null
}

export interface ScheduledTask {
  id: string
  name: string
  description: string | null
  owner_id: string
  owner_name: string
  schedule: ScheduledTaskSchedule
  action_id: string
  params: Record<string, unknown>
  scope_summary: string
  enabled: boolean
  paused_at: string | null
  last_fired_at: string | null
  next_fire_at: string | null
  created_at: string
  updated_at: string
  last_run: ScheduledTaskRun | null
}

export interface ScheduledTaskUpsert {
  name: string
  description?: string | null
  schedule_kind: ScheduledTaskSchedule['kind']
  time_of_day: string
  weekday?: number | null
  month_day?: number | null
  cron_expr?: string | null
  action_id: string
  params: Record<string, unknown>
}

export interface ScheduledTaskOverview {
  stats: {
    enabled_count: number
    total_count: number
    today_planned: number
    last7_total: number
    last7_success: number
    last7_failed: number
    success_rate: number | null
  }
  tasks: ScheduledTask[]
}

export interface ScheduleEvent {
  type: 'planned' | 'run'
  planned_at: string | null
  task_id: string
  task_name: string
  owner_id: string
  owner_name: string
  frequency_label?: string
  scope_summary?: string
  status?: ScheduledTaskRun['status']
  batch_id?: string | null
  started_at?: string | null
  finished_at?: string | null
  duration_ms?: number | null
  error?: string | null
  summary?: Record<string, unknown> | null
}

export interface ScheduleCalendar {
  window: { start: string; end: string }
  events: ScheduleEvent[]
  truncated: boolean
}

export interface DeviceOption {
  device_id: string
  device_name: string
  ip?: string
  status?: string
  vendor?: string
  model?: string
}

export interface ScheduledActionInfo {
  full_id: string
  app_id: string
  name: string
  description: string
}

export const scheduledTaskApi = {
  actions: async (): Promise<ScheduledActionInfo[]> =>
    (await api.get<{ items: ScheduledActionInfo[] }>(`${BASE}/actions/`)).data.items,
  overview: async (): Promise<ScheduledTaskOverview> =>
    (await api.get<ScheduledTaskOverview>(`${BASE}/overview/`)).data,
  create: async (data: ScheduledTaskUpsert): Promise<ScheduledTask> =>
    (await api.post<ScheduledTask>(`${BASE}/tasks/`, data)).data,
  get: async (id: string): Promise<ScheduledTask> =>
    (await api.get<ScheduledTask>(`${BASE}/tasks/${id}/`)).data,
  update: async (id: string, data: ScheduledTaskUpsert): Promise<ScheduledTask> =>
    (await api.put<ScheduledTask>(`${BASE}/tasks/${id}/`, data)).data,
  remove: async (id: string): Promise<void> => {
    await api.delete(`${BASE}/tasks/${id}/`)
  },
  pause: async (id: string): Promise<ScheduledTask> =>
    (await api.post<ScheduledTask>(`${BASE}/tasks/${id}/pause/`)).data,
  resume: async (id: string): Promise<ScheduledTask> =>
    (await api.post<ScheduledTask>(`${BASE}/tasks/${id}/resume/`)).data,
  runs: async (id: string, limit = 50): Promise<ScheduledTaskRun[]> =>
    (await api.get<{ items: ScheduledTaskRun[] }>(`${BASE}/tasks/${id}/runs/`, { params: { limit } })).data.items,
  myRuns: async (limit = 50): Promise<ScheduledTaskRun[]> =>
    (await api.get<{ items: ScheduledTaskRun[] }>(`${BASE}/runs/`, { params: { limit } })).data.items,
  calendar: async (start: string, end: string): Promise<ScheduleCalendar> =>
    (await api.get<ScheduleCalendar>(`${BASE}/calendar/`, { params: { start, end } })).data,
}

/** 巡检范围：与巡检应用同一套设备数据与预检流程（原始设计）。 */
export const patrolScopeApi = {
  devices: async (): Promise<ManagedDevice[]> => {
    const response = await inspectionDeviceApi.list({ status: 'active', limit: 500 })
    return response.data?.items ?? []
  },
  preview: async (payload: DevicePatrolLaunchRequest): Promise<DevicePatrolPreview> =>
    inspectionDeviceApi.previewPatrol(payload),
}

/** 与后端 cronutil.build_cron 一致的频率编译（展示用预览）。 */
export function buildCronPreview(
  kind: ScheduledTaskUpsert['schedule_kind'],
  timeOfDay: string,
  weekday: number | null,
  monthDay: number | null,
  cronExpr: string | null,
): string | null {
  const [h, m] = timeOfDay.split(':').map((x) => parseInt(x, 10))
  if (Number.isNaN(h) || Number.isNaN(m)) return null
  const hm = `${m} ${h}`
  if (kind === 'daily') return `${hm} * * *`
  if (kind === 'weekly') return weekday == null ? null : `${hm} * * ${(weekday + 1) % 7}`
  if (kind === 'monthly') return monthDay == null ? null : `${hm} ${monthDay} * *`
  return cronExpr && cronExpr.trim() ? cronExpr.trim() : null
}
