import type { OfflinePatrolReportRisk } from '@netops/services/api'

const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']

const BJ_FMT = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

export interface BjDateParts {
  y: number
  m: number
  d: number
  hh: string
  mm: string
  dateKey: string
  weekday: string
}

export function toBjParts(iso?: string | null): BjDateParts | null {
  if (!iso) return null
  const dt = new Date(iso)
  if (Number.isNaN(dt.getTime())) return null
  const map = Object.fromEntries(BJ_FMT.formatToParts(dt).map((p) => [p.type, p.value]))
  const y = Number(map.year)
  const m = Number(map.month)
  const d = Number(map.day)
  const hh = map.hour === '24' ? '00' : map.hour
  const mm = map.minute
  const weekday = WEEKDAYS[(new Date(y, m - 1, d).getDay() + 6) % 7] || ''
  return { y, m, d, hh, mm, dateKey: `${map.year}-${map.month}-${map.day}`, weekday }
}

export function todayBjParts(): BjDateParts {
  return toBjParts(new Date().toISOString()) || {
    y: new Date().getFullYear(),
    m: new Date().getMonth() + 1,
    d: new Date().getDate(),
    hh: '00',
    mm: '00',
    dateKey: '',
    weekday: '',
  }
}

export function fmtDuration(ms: number | null | undefined): string {
  if (ms == null || ms < 0) return ''
  const totalSec = Math.round(ms / 1000)
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return min > 0 ? `${min} 分 ${String(sec).padStart(2, '0')} 秒` : `${sec} 秒`
}

export function fmtCompactDuration(ms: number | null | undefined): string {
  if (ms == null || ms < 0) return '—'
  const totalSec = Math.round(ms / 1000)
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return min > 0 ? `${min}m ${String(sec).padStart(2, '0')}s` : `${sec}s`
}

export function compactTaskId(id: string): string {
  return shortTaskCode(id)
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* fallback below */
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

export function shortTaskCode(id: string): string {
  const clean = id
    .replace(/^patrol-batch-/, '')
    .replace(/^patrol-current-offline-/, '')
    .replace(/^offline-/, '')
  if (clean.length <= 10) return clean
  return `${clean.slice(0, 4)}…${clean.slice(-4)}`
}

export function diffDays(aKey: string, bKey: string): number {
  const [ay, am, ad] = aKey.split('-').map(Number)
  const [by, bm, bd] = bKey.split('-').map(Number)
  return Math.round((new Date(ay, am - 1, ad).getTime() - new Date(by, bm - 1, bd).getTime()) / 86400000)
}

export function triggerBlobDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

const EVENT_TYPE_LABELS: Record<string, string> = {
  NumericHealthAbnormal: '数值指标异常',
  OpticalPowerAbnormal: '光功率异常',
  InterfaceDown: '接口状态异常',
  InterfaceErrors: '接口错包异常',
  BgpPeerDown: 'BGP 邻居异常',
  OspfNeighborDown: 'OSPF 邻居异常',
  VrrpStateAbnormal: 'VRRP 状态异常',
  CpuHigh: 'CPU 占用异常',
  MemoryHigh: '内存占用异常',
  HardwareFault: '硬件状态异常',
  FanAbnormal: '风扇状态异常',
  PowerAbnormal: '电源状态异常',
  TemperatureAbnormal: '温度异常',
  ClockDrift: '时钟同步异常',
}

export function humanizeEventType(eventType: string): string {
  if (!eventType) return '检查项异常'
  const direct = EVENT_TYPE_LABELS[eventType]
  if (direct) return direct
  return eventType
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_.-]+/g, ' ')
    .trim()
}

export function formatEntityKey(raw?: string | null): string {
  if (!raw) return ''
  const trimmed = String(raw).trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) {
        const parts = parsed
          .map((item) => String(item ?? '').trim())
          .filter((item) => item && item !== 'aggregate' && item !== 'default' && item !== 'global')
        if (parts.length > 0) return parts.join(' / ')
        return parsed.map((item) => String(item ?? '').trim()).filter(Boolean).join(' / ')
      }
    } catch {
      /* fall through */
    }
  }
  return trimmed
}

export interface DeviceAnomalyGroup {
  device: string
  count: number
  descriptions: string[]
}

export interface TypeAnomalyGroup {
  typeLabel: string
  deviceCount: number
  itemCount: number
  sampleDevices: string[]
}

export interface AnomalySummaryResult {
  totalItems: number
  totalDevices: number
  mode: 'device' | 'type'
  byDevice: DeviceAnomalyGroup[]
  byType: TypeAnomalyGroup[]
  restItems: number
}

/** 异常项摘要：严格只统计“异常”不写严重级别；异常设备 <=3 台按设备展示，>3 台按异常类型聚合 TOP 3。 */
export function summarizeAnomalies(risks: OfflinePatrolReportRisk[] | undefined): AnomalySummaryResult {
  const list = Array.isArray(risks) ? risks : []
  if (list.length === 0) {
    return { totalItems: 0, totalDevices: 0, mode: 'device', byDevice: [], byType: [], restItems: 0 }
  }

  const deviceMap = new Map<string, { count: number; descriptions: Set<string> }>()
  const typeMap = new Map<string, { itemCount: number; devices: Set<string> }>()

  for (const item of list) {
    const devName = item.device_name || item.device_id || '未命名设备'
    const label = humanizeEventType(item.event_type)
    const entity = formatEntityKey(item.entity_key)
    const detail = entity ? `${label}（${entity}）` : label

    const devEntry = deviceMap.get(devName) || { count: 0, descriptions: new Set<string>() }
    devEntry.count += 1
    devEntry.descriptions.add(detail)
    deviceMap.set(devName, devEntry)

    const typeEntry = typeMap.get(label) || { itemCount: 0, devices: new Set<string>() }
    typeEntry.itemCount += 1
    typeEntry.devices.add(devName)
    typeMap.set(label, typeEntry)
  }

  const byDevice: DeviceAnomalyGroup[] = Array.from(deviceMap.entries())
    .map(([device, val]) => ({
      device,
      count: val.count,
      descriptions: Array.from(val.descriptions).slice(0, 2),
    }))
    .sort((a, b) => b.count - a.count)

  const byType: TypeAnomalyGroup[] = Array.from(typeMap.entries())
    .map(([typeLabel, val]) => ({
      typeLabel,
      deviceCount: val.devices.size,
      itemCount: val.itemCount,
      sampleDevices: Array.from(val.devices).slice(0, 2),
    }))
    .sort((a, b) => b.deviceCount - a.deviceCount || b.itemCount - a.itemCount)

  const mode = byDevice.length <= 3 ? 'device' : 'type'
  const shownItems = mode === 'device'
    ? byDevice.slice(0, 3).reduce((acc, g) => acc + g.count, 0)
    : byType.slice(0, 3).reduce((acc, g) => acc + g.itemCount, 0)

  return {
    totalItems: list.length,
    totalDevices: byDevice.length,
    mode,
    byDevice: byDevice.slice(0, 3),
    byType: byType.slice(0, 3),
    restItems: Math.max(0, list.length - shownItems),
  }
}

export function medianNumber(values: number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2)
}
