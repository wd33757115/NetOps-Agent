/** 定时任务应用 API 客户端 + 类型。 */
import { api } from '@netops/config/api'
import { inspectionDeviceApi } from '../../inspection/frontend/api'
import type { DevicePatrolLaunchRequest, DevicePatrolPreview, ManagedDevice } from '@netops/services/api'

const BASE = '/apps/scheduled-task'

export type ScheduleKind = 'daily' | 'weekly' | 'monthly' | 'cron'

export type ScheduledTaskRunStatus = 'dispatched' | 'success' | 'failed' | 'stopped' | 'skipped'

export interface ScheduledTaskRun {
  id: string
  task_id: string
  schedule_id?: string | null
  task_name: string
  owner_id: string
  owner_name: string
  action_id?: string
  planned_at: string | null
  status: ScheduledTaskRunStatus
  origin_ref: string | null
  started_at: string | null
  finished_at: string | null
  duration_ms: number | null
  summary: Record<string, unknown> | null
  error: string | null
  trigger_type?: 'schedule' | 'manual'
}

/** 错过执行策略：调度器停摆恢复后，对错过时间窗的处理方式。 */
export type MisfirePolicy = 'skip' | 'fire_once' | 'catch_up' | 'latest_only'

/** 并发策略：上一次执行尚未完成时的处理方式。 */
export type ConcurrencyPolicy = 'forbid' | 'allow'

/** 作业定义（0004 起调度字段全部归属 schedules 数组）。 */
export interface ScheduledTask {
  id: string
  name: string
  description: string | null
  owner_id: string
  owner_name: string
  action_id: string
  action_version: string
  params: Record<string, unknown>
  scope_summary: string
  concurrency_policy: ConcurrencyPolicy
  enabled: boolean
  paused_at: string | null
  /** 系统自动暂停原因（版本失配 / 身份失效 / 动作下线），null = 非系统暂停。 */
  paused_reason: string | null
  consecutive_failures: number
  created_at: string
  updated_at: string
  last_run: ScheduledTaskRun | null
  /** 任务的全部调度计划快照（主计划在前）。 */
  schedules: SchedulePlan[]
}

export interface ScheduledTaskUpsert {
  name: string
  description?: string | null
  schedule_kind: ScheduleKind
  time_of_day: string
  weekday?: number | null
  month_day?: number | null
  cron_expr?: string | null
  action_id: string
  params: Record<string, unknown>
  misfire_policy?: MisfirePolicy
  concurrency_policy?: ConcurrencyPolicy
  timezone?: string
}

/** 调度器心跳（无行时后端返回 {}，字段均可缺省）。 */
export interface SchedulerHealth {
  instance?: string
  last_dispatch_at?: string | null
  last_sync_at?: string | null
  dispatch_errors?: number
  sync_errors?: number
  updated_at?: string | null
}

/** 任务操作审计（创建/修改/暂停/恢复/删除/触发/计划变更/系统暂停）。 */
export interface TaskAuditEntry {
  id: string
  actor_id: string
  actor_name: string
  action: string
  task_id: string
  detail: Record<string, unknown> | string | null
  created_at: string
}

/** 任务定义的 JSON Schema 属性（带 x-widget / x-preview 平台扩展注解）。 */
export interface TaskDefinitionSchemaProperty {
  type?: string
  title?: string
  description?: string
  enum?: unknown[]
  default?: unknown
  'x-widget'?: string
  'x-preview'?: unknown
  [key: string]: unknown
}

/** 任务定义的 input_schema（JSON Schema 对象）。 */
export interface TaskDefinitionInputSchema {
  type?: string
  properties?: Record<string, TaskDefinitionSchemaProperty>
  required?: string[]
  [key: string]: unknown
}

/** 平台注册表中的任务定义：由各应用在部署中声明，前端只读。 */
export interface TaskDefinition {
  full_id: string
  app_id: string
  action_id: string
  name: string
  description: string | null
  version: string
  /** Celery 调度入口任务路径。 */
  task: string
  /** 执行队列。 */
  queue: string
  input_schema: TaskDefinitionInputSchema | null
  /** 引用该动作的存量定时任务数量。 */
  reference_count: number
  versions_in_use?: string[]
  version_mismatch?: boolean
}

/** 调度计划快照（concurrency_policy / consecutive_failures 属作业级，随行带出）。 */
export interface SchedulePlan {
  id: string
  job_id: string
  job_name: string | null
  owner_id: string | null
  owner_name: string | null
  name: string
  schedule_kind: ScheduleKind
  time_of_day: string
  weekday: number | null
  month_day: number | null
  cron_expr: string | null
  cron_effective: string
  frequency_label: string
  timezone: string
  misfire_policy: MisfirePolicy
  concurrency_policy?: ConcurrencyPolicy | null
  enabled: boolean
  next_fire_at: string | null
  last_fired_at: string | null
  consecutive_failures?: number
  created_at?: string | null
  updated_at?: string | null
}

/** 调度计划部分更新载荷（当前仅支持启停与错过策略）。 */
export interface SchedulePlanPatch {
  enabled?: boolean
  misfire_policy?: MisfirePolicy
}

export interface ScheduledTaskOverviewStats {
  enabled_count: number
  total_count: number
  today_planned: number
  last7_total: number
  last7_success: number
  last7_failed: number
  success_rate: number | null
}

export interface ScheduledTaskOverview {
  stats: ScheduledTaskOverviewStats
  tasks: ScheduledTask[]
}

export interface ScheduleEvent {
  type: 'planned' | 'run'
  planned_at: string | null
  task_id: string
  task_name: string
  owner_id: string
  owner_name: string
  action_id?: string
  frequency_label?: string
  scope_summary?: string
  status?: ScheduledTaskRun['status']
  origin_ref?: string | null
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
  /** 任务列表；scope=all 仅管理员可用。 */
  tasks: async (scope: 'mine' | 'all' = 'mine'): Promise<ScheduledTask[]> =>
    (await api.get<{ items: ScheduledTask[] }>(`${BASE}/tasks/`, { params: { scope } })).data.items,
  /** 平台任务定义注册表（由各应用在部署中声明，只读）。 */
  definitions: async (): Promise<TaskDefinition[]> =>
    (await api.get<{ items: TaskDefinition[] }>(`${BASE}/definitions/`)).data.items,
  /** 调度计划列表；scope=all 仅管理员可用。 */
  schedules: async (scope: 'mine' | 'all' = 'mine'): Promise<SchedulePlan[]> =>
    (await api.get<{ items: SchedulePlan[] }>(`${BASE}/schedules/`, { params: { scope } })).data.items,
  /** 部分更新调度计划（启停 / 错过策略）；返回更新后的计划。 */
  updateSchedule: async (id: string, body: SchedulePlanPatch): Promise<SchedulePlan> =>
    (await api.patch<SchedulePlan>(`${BASE}/schedules/${id}/`, body)).data,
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
  /** 手动触发一次执行；409 = 上次执行尚未完成（并发策略 forbid）。 */
  trigger: async (id: string): Promise<ScheduledTaskRun> =>
    (await api.post<ScheduledTaskRun>(`${BASE}/tasks/${id}/trigger/`)).data,
  runs: async (id: string, limit = 50): Promise<ScheduledTaskRun[]> =>
    (await api.get<{ items: ScheduledTaskRun[] }>(`${BASE}/tasks/${id}/runs/`, { params: { limit } })).data.items,
  audit: async (id: string, limit = 50): Promise<TaskAuditEntry[]> =>
    (await api.get<{ items: TaskAuditEntry[] }>(`${BASE}/tasks/${id}/audit/`, { params: { limit } })).data.items,
  myRuns: async (limit = 50): Promise<ScheduledTaskRun[]> =>
    (await api.get<{ items: ScheduledTaskRun[] }>(`${BASE}/runs/`, { params: { limit } })).data.items,
  calendar: async (start: string, end: string, ownerId?: string): Promise<ScheduleCalendar> =>
    (await api.get<ScheduleCalendar>(`${BASE}/calendar/`, {
      params: ownerId ? { start, end, owner_id: ownerId } : { start, end },
    })).data,
  /** 调度器心跳；进程尚无心跳行时返回 {}。 */
  health: async (): Promise<SchedulerHealth> =>
    (await api.get<SchedulerHealth>(`${BASE}/health/`)).data,
}

/* ------------------------------------------------------------------ */
/* 北京时间（UTC+8）统一时间格式化：平台约定所有展示时间均为北京时间。   */
/* ------------------------------------------------------------------ */

const BJ_FORMATTER = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

export interface BjParts {
  y: number
  m: number
  d: number
  hh: string
  mm: string
  dateKey: string
}

/** 北京时区的日历字段：日程与任务列表的时间轴按北京时间展开。 */
export function bjParts(iso: string | null | undefined): BjParts | null {
  if (!iso) return null
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return null
  const parts = Object.fromEntries(
    BJ_FORMATTER.formatToParts(date).map((part) => [part.type, part.value]),
  )
  return {
    y: Number(parts.year),
    m: Number(parts.month),
    d: Number(parts.day),
    hh: parts.hour === '24' ? '00' : parts.hour,
    mm: parts.minute,
    dateKey: `${parts.year}-${parts.month}-${parts.day}`,
  }
}

/** 统一展示格式：`M 月 D 日 HH:mm`（北京时间）；withTime=false 时仅日期。 */
export function fmtBj(iso: string | null | undefined, withTime = true): string {
  const parts = bjParts(iso)
  if (!parts) return '—'
  const dateText = `${parts.m} 月 ${parts.d} 日`
  return withTime ? `${dateText} ${parts.hh}:${parts.mm}` : dateText
}

/** 巡检范围：与巡检应用同一套设备数据与预检流程（原始设计）。 */
export const patrolScopeApi = {
  devices: async (): Promise<ManagedDevice[]> => {
    // inspectionDeviceApi.list 已返回响应 body（含 items），此处不再二次解包。
    const response = await inspectionDeviceApi.list({ status: 'active', limit: 500 })
    return response.items ?? []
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
