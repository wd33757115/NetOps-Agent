import { bjParts, type ConcurrencyPolicy, type MisfirePolicy, type ScheduledTaskRunStatus } from './api'

export const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']

export const RUN_BADGES: Record<ScheduledTaskRunStatus, { text: string; className: string }> = {
  dispatched: { text: '执行中', className: 'is-running' },
  success: { text: '成功', className: 'is-success' },
  failed: { text: '失败', className: 'is-failed' },
  stopped: { text: '已停止', className: 'is-stopped' },
  skipped: { text: '已跳过', className: 'is-skipped' },
}

export const MISFIRE_OPTIONS: { value: MisfirePolicy; label: string }[] = [
  { value: 'fire_once', label: '停机恢复后补发一次（默认）' },
  { value: 'skip', label: '错过即跳过' },
  { value: 'catch_up', label: '逐次补齐（上限 10 次）' },
  { value: 'latest_only', label: '只执行最新一次' },
]

export const CONCURRENCY_OPTIONS: { value: ConcurrencyPolicy; label: string }[] = [
  { value: 'forbid', label: '禁止并发：上次未完成则跳过本次（默认）' },
  { value: 'allow', label: '允许并发执行' },
]

/** 调度计划表格用的策略短文案（Tag 展示）。 */
export const MISFIRE_TAGS: Record<MisfirePolicy, { label: string; color?: string }> = {
  skip: { label: '跳过' },
  fire_once: { label: '补发一次', color: 'blue' },
  catch_up: { label: '按序补齐', color: 'purple' },
  latest_only: { label: '最近一次', color: 'cyan' },
}

export const CONCURRENCY_TAGS: Record<ConcurrencyPolicy, { label: string; color?: string }> = {
  forbid: { label: '禁止并发', color: 'orange' },
  allow: { label: '允许并发', color: 'green' },
}

export const AUDIT_ACTION_LABELS: Record<string, string> = {
  create: '创建任务',
  update: '更新任务',
  pause: '暂停任务',
  resume: '恢复任务',
  enable: '恢复任务',
  disable: '暂停任务',
  delete: '删除任务',
  trigger: '手动触发',
  admin_pause: '管理员暂停',
  admin_trigger: '管理员触发',
  system_pause: '系统自动暂停',
  schedule_pause: '暂停计划',
  schedule_resume: '恢复计划',
  schedule_update: '修改计划',
}

export function auditActionLabel(action: string): string {
  if (AUDIT_ACTION_LABELS[action]) return AUDIT_ACTION_LABELS[action]
  const readable = action.replace(/[_-]+/g, ' ').trim()
  return readable || action || '未知操作'
}

/** 审计详情安全格式化：后端返回 JSON 对象或字符串，避免直接渲染对象导致 React 崩溃。 */
export function formatAuditDetail(detail: Record<string, unknown> | string | null | undefined): string {
  if (detail == null) return ''
  if (typeof detail === 'string') return detail
  if (typeof detail.reason === 'string' && detail.reason.trim()) return detail.reason
  const parts = Object.entries(detail)
    .filter(([, value]) => value != null && value !== '')
    .map(([key, value]) => `${key}=${typeof value === 'object' ? JSON.stringify(value) : String(value)}`)
  return parts.join(' · ')
}

/** 相对当前时刻的"xx 秒前"文本。 */
export function secondsAgoText(seconds: number | null | undefined): string {
  if (seconds == null) return '—'
  if (seconds < 60) return `${seconds} 秒前`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时 ${minutes % 60} 分前`
  return `${Math.floor(hours / 24)} 天前`
}

export function fmtDuration(ms: number | null | undefined): string {
  if (ms == null || ms < 0) return ''
  const totalSeconds = Math.round(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return minutes > 0 ? `${minutes} 分 ${String(seconds).padStart(2, '0')} 秒` : `${seconds} 秒`
}

/** 时刻拆分：大号数字展示 HH:mm，小字展示"M 月 D 日"（北京时间）。 */
export function fireTime(iso: string | null | undefined): { date: string; time: string } | null {
  const parts = bjParts(iso)
  if (!parts) return null
  return { date: `${parts.m} 月 ${parts.d} 日`, time: `${parts.hh}:${parts.mm}` }
}

/** 距未来时刻的相对时间（"2 小时 06 分后"）。 */
export function untilText(iso: string | null | undefined, nowMs: number): string {
  const target = iso ? new Date(iso).getTime() : NaN
  if (Number.isNaN(target)) return ''
  const diffMin = Math.max(0, Math.round((target - nowMs) / 60000))
  if (diffMin < 1) return '即将执行'
  if (diffMin < 60) return `${diffMin} 分钟后`
  const hours = Math.floor(diffMin / 60)
  if (hours < 24) return `${hours} 小时 ${String(diffMin % 60).padStart(2, '0')} 分后`
  return `${Math.floor(hours / 24)} 天后`
}

/** 根据动作类型解析执行详情跳转链接，避免非巡检动作被写死跳到巡检报告。 */
export function runDetailLink(
  actionId: string | null | undefined,
  originRef: string | null | undefined,
): { to: string; label: string } | null {
  if (!originRef) return null
  if (
    actionId === 'inspection.launch_production'
    || (!actionId && originRef.startsWith('patrol-batch-'))
  ) {
    return {
      to: `/apps/inspection?patrol_batch_id=${originRef}&patrol_view=online`,
      label: '查看巡检报告',
    }
  }
  return null
}

export function shortCode(id: string | null | undefined): string {
  if (!id) return '—'
  const clean = id
    .replace(/^patrol-batch-/, '')
    .replace(/^schd-/, '')
    .replace(/^task-/, '')
    .replace(/^run-/, '')
  if (clean.length <= 10) return clean
  return `${clean.slice(0, 4)}…${clean.slice(-4)}`
}

export async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* fallback */
  }
  try {
    const el = document.createElement('textarea')
    el.value = text
    el.setAttribute('readonly', '')
    el.style.position = 'fixed'
    el.style.opacity = '0'
    document.body.appendChild(el)
    el.select()
    const ok = document.execCommand('copy')
    el.remove()
    return ok
  } catch {
    return false
  }
}

export function bjDateInfo(iso: string | null | undefined): {
  y: number
  m: number
  d: number
  hh: string
  mm: string
  dateKey: string
  weekday: string
} | null {
  const parts = bjParts(iso)
  if (!parts) return null
  const weekday = WEEKDAYS[(new Date(parts.y, parts.m - 1, parts.d).getDay() + 6) % 7] || ''
  return { ...parts, weekday }
}

export function diffDays(aKey: string, bKey: string): number {
  const [ay, am, ad] = aKey.split('-').map(Number)
  const [by, bm, bd] = bKey.split('-').map(Number)
  return Math.round((new Date(ay, am - 1, ad).getTime() - new Date(by, bm - 1, bd).getTime()) / 86400000)
}

export function medianNumber(values: number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2)
}
