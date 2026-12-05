import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Button, Drawer, Modal, Spin, message } from 'antd'
import {
  InfoCircleOutlined,
  LeftOutlined,
  MenuOutlined,
  RightOutlined,
} from '@ant-design/icons'
import ChatShellSidebar from '../components/chat/ChatShellSidebar'
import NotificationBell from '../components/NotificationBell'
import { useIsMobile } from '../hooks/useBreakpoint'
import { useAuth } from '../context/AuthContext'
import {
  bjParts,
  scheduledTaskApi,
  type BjParts,
  type ScheduleEvent,
} from '../../../../src/apps/scheduled_task/frontend/api'
import {
  fmtDuration,
  runDetailLink,
  untilText,
} from '../../../../src/apps/scheduled_task/frontend/utils'
import './SchedulePage.css'

const WEEKDAY_HEADERS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
const WEEKDAY_SHORT = ['一', '二', '三', '四', '五', '六', '日']
const CN_MONTHS = [
  '一月', '二月', '三月', '四月', '五月', '六月',
  '七月', '八月', '九月', '十月', '十一月', '十二月',
]

type ViewMode = 'month' | 'week' | 'list'
type StatusFilter = 'all' | 'planned' | 'success' | 'failed' | 'stopped' | 'skipped'
type ListTab = 'all' | 'abnormal' | 'planned' | 'daily'
type EventStatus = 'planned' | 'dispatched' | 'success' | 'failed' | 'stopped' | 'skipped'

interface EnrichedEvent {
  uid: string
  raw: ScheduleEvent
  iso: string
  ts: number
  parts: BjParts
  minuteOfDay: number
  hhmm: string
  status: EventStatus
}

interface TaskSummary {
  taskId: string
  taskName: string
  ownerId: string
  ownerName: string
  frequencyLabel: string
  scopeSummary: string
  actionId?: string
  events: EnrichedEvent[]
  highFreq: boolean
  firstMinute: number
}

interface DayTaskGroup {
  taskId: string
  taskName: string
  ownerId: string
  ownerName: string
  frequencyLabel: string
  scopeSummary: string
  highFreq: boolean
  events: EnrichedEvent[]
  worstRank: number
  firstMinute: number
}

interface MonthCell {
  key: string
  day: number
  month: number
  year: number
  weekdayIndex: number
  dim: boolean
  weekend: boolean
  today: boolean
  future: boolean
  events: EnrichedEvent[]
  dailyTasks: DayTaskGroup[]
  hfEvents: EnrichedEvent[]
  failCount: number
  stopCount: number
  doneCount: number
  planCount: number
}

const STATUS_META: Record<EventStatus, { label: string; tone: string }> = {
  planned: { label: '计划中', tone: 'plan' },
  dispatched: { label: '运行中', tone: 'running' },
  success: { label: '成功', tone: 'ok' },
  failed: { label: '失败', tone: 'fail' },
  stopped: { label: '已停止', tone: 'stop' },
  skipped: { label: '已跳过', tone: 'skip' },
}

const STATUS_RANK: Record<EventStatus, number> = {
  failed: 0,
  stopped: 1,
  dispatched: 2,
  success: 3,
  skipped: 4,
  planned: 5,
}

function eventStatus(event: ScheduleEvent): EventStatus {
  if (event.type === 'planned') return 'planned'
  return event.status || 'dispatched'
}

function eventIso(event: ScheduleEvent): string | null {
  return event.planned_at || event.started_at || null
}

function weekdayIndexFromDateKey(dateKey: string): number {
  const [y, m, d] = dateKey.split('-').map(Number)
  return (new Date(y, m - 1, d).getDay() + 6) % 7
}

function isoWeekNumber(date: Date): number {
  const tmp = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()))
  const dayNum = tmp.getUTCDay() || 7
  tmp.setUTCDate(tmp.getUTCDate() + 4 - dayNum)
  const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1))
  return Math.ceil((((tmp.getTime() - yearStart.getTime()) / 86400000) + 1) / 7)
}

function fmtShortDuration(ms: number | null | undefined): string {
  if (ms == null || ms < 0) return '—'
  const totalSec = Math.round(ms / 1000)
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return min > 0 ? `${min}:${String(sec).padStart(2, '0')}` : `0:${String(sec).padStart(2, '0')}`
}

function fmtCompactDuration(ms: number | null | undefined): string {
  if (ms == null || ms < 0) return '—'
  const totalSec = Math.round(ms / 1000)
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return min > 0 ? `${min}m ${String(sec).padStart(2, '0')}s` : `${sec}s`
}

function parseDateKey(dateKey: string): { y: number; m: number; d: number; weekday: string } {
  const [y, m, d] = dateKey.split('-').map(Number)
  return { y, m, d, weekday: WEEKDAY_HEADERS[weekdayIndexFromDateKey(dateKey)] || '' }
}

function extractSummaryCounts(
  summary: Record<string, unknown> | null | undefined,
): { total: number; ok: number; abnormal: number } | null {
  if (!summary || typeof summary !== 'object') return null
  const num = (...keys: string[]): number | null => {
    for (const key of keys) {
      const val = summary[key]
      if (typeof val === 'number' && Number.isFinite(val)) return val
    }
    return null
  }
  const total = num('total', 'total_devices', 'device_count', 'target_count')
  const ok = num('succeeded', 'success', 'ok', 'completed', 'normal')
  const abnormal = num('failed', 'abnormal', 'error_count', 'errors')
  if (total == null && ok == null && abnormal == null) return null
  const resolvedAbnormal = abnormal ?? (total != null && ok != null ? Math.max(0, total - ok) : 0)
  const resolvedOk = ok ?? (total != null ? Math.max(0, total - resolvedAbnormal) : 0)
  const resolvedTotal = total ?? resolvedOk + resolvedAbnormal
  return { total: resolvedTotal, ok: resolvedOk, abnormal: resolvedAbnormal }
}

function formatDateRangeShort(start: Date, endExclusive: Date): string {
  const end = new Date(endExclusive.getTime() - 86400000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(start.getMonth() + 1)}.${pad(start.getDate())} – ${pad(end.getMonth() + 1)}.${pad(end.getDate())}`
}

function makeDateKey(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function addDays(dateKey: string, delta: number): string {
  const [y, m, d] = dateKey.split('-').map(Number)
  const dt = new Date(y, m - 1, d + delta)
  return makeDateKey(dt)
}

function diffDateDays(aKey: string, bKey: string): number {
  const [ay, am, ad] = aKey.split('-').map(Number)
  const [by, bm, bd] = bKey.split('-').map(Number)
  return Math.round((new Date(ay, am - 1, ad).getTime() - new Date(by, bm - 1, bd).getTime()) / 86400000)
}

function renderHfStrip(
  events: EnrichedEvent[],
  isToday: boolean,
  nowMinute: number,
  denseThreshold = 30,
) {
  const dense = events.length > denseThreshold
  const nodes: React.ReactNode[] = []
  let insertedNow = false
  events.forEach((ev, idx) => {
    if (isToday && !insertedNow && ev.minuteOfDay > nowMinute) {
      nodes.push(<i key={`now-${idx}`} className="sch-bar-seg is-now" />)
      insertedNow = true
    }
    const tone = STATUS_META[ev.status].tone
    nodes.push(
      <i
        key={ev.uid}
        className={`sch-bar-seg is-${tone}`}
        title={`${ev.hhmm} · ${STATUS_META[ev.status].label}`}
      />,
    )
  })
  if (isToday && !insertedNow && events.length > 0) {
    nodes.push(<i key="now-end" className="sch-bar-seg is-now" />)
  }
  return <div className={`sch-hf-bar${dense ? ' is-dense' : ''}`}>{nodes}</div>
}

export default function SchedulePage() {
  const { user } = useAuth()
  const isMobile = useIsMobile()
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [mode, setMode] = useState<ViewMode>('month')
  const [anchor, setAnchor] = useState(() => new Date())
  const [events, setEvents] = useState<ScheduleEvent[]>([])
  const [truncated, setTruncated] = useState(false)
  const [loading, setLoading] = useState(true)
  const [ownerFilter, setOwnerFilter] = useState<string>('all')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [ownerDirectory, setOwnerDirectory] = useState<Map<string, string>>(new Map())

  // 实时时钟（每分钟刷新一次，用于此刻竖线与倒计时）
  const [nowMs, setNowMs] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 60000)
    return () => window.clearInterval(timer)
  }, [])

  const nowParts = useMemo(() => bjParts(new Date(nowMs).toISOString()), [nowMs])
  const todayKey = nowParts?.dateKey || makeDateKey(new Date(nowMs))
  const nowMinute = nowParts ? Number(nowParts.hh) * 60 + Number(nowParts.mm) : 0
  const nowHhmm = nowParts ? `${nowParts.hh}:${nowParts.mm}` : '00:00'

  // 三视图各自的交互选中态
  const [selectedDayKey, setSelectedDayKey] = useState<string>(() => todayKey)
  const [selectedEventUid, setSelectedEventUid] = useState<string | null>(null)
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [listTab, setListTab] = useState<ListTab>('all')
  const [foldHighFreq, setFoldHighFreq] = useState(true)
  const [showFutureDays, setShowFutureDays] = useState(false)
  const [expandedDays, setExpandedDays] = useState<Record<string, boolean>>({})
  const [expandedHfKeys, setExpandedHfKeys] = useState<Record<string, boolean>>({})

  const visibleWindow = useMemo(() => {
    if (mode === 'week') {
      const offset = (anchor.getDay() + 6) % 7
      const start = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() - offset)
      const end = new Date(start)
      end.setDate(end.getDate() + 7)
      return {
        start,
        end,
        heroNum: String(isoWeekNumber(start)),
        heroTitle: `第 ${isoWeekNumber(start)} 周`,
        heroSub: formatDateRangeShort(start, end),
      }
    }
    const start = new Date(anchor.getFullYear(), anchor.getMonth(), 1)
    const end = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 1)
    const monthNum = anchor.getMonth() + 1
    return {
      start,
      end,
      heroNum: String(monthNum).padStart(2, '0'),
      heroTitle: mode === 'list' ? `${CN_MONTHS[monthNum - 1]} · 流水` : CN_MONTHS[monthNum - 1],
      heroSub: String(anchor.getFullYear()),
    }
  }, [mode, anchor])

  const reload = useCallback(async () => {
    setLoading(true)
    try {
      const calendar = await scheduledTaskApi.calendar(
        visibleWindow.start.toISOString(),
        visibleWindow.end.toISOString(),
        ownerFilter === 'all' ? undefined : ownerFilter,
      )
      setEvents(calendar.events)
      setTruncated(calendar.truncated)
      setOwnerDirectory((previous) => {
        const next = new Map(previous)
        for (const ev of calendar.events) {
          if (ev.owner_id && ev.owner_name) next.set(ev.owner_id, ev.owner_name)
        }
        return next
      })
    } finally {
      setLoading(false)
    }
  }, [visibleWindow.start, visibleWindow.end, ownerFilter])

  useEffect(() => {
    void reload()
  }, [reload])

  // 切换月份时把选中日期对齐到本月（今天在当月则选今天，否则选 1 号）
  useEffect(() => {
    if (mode !== 'month') return
    const winStartKey = makeDateKey(visibleWindow.start)
    const winEndKey = makeDateKey(new Date(visibleWindow.end.getTime() - 86400000))
    if (selectedDayKey < winStartKey || selectedDayKey > winEndKey) {
      setSelectedDayKey(todayKey >= winStartKey && todayKey <= winEndKey ? todayKey : winStartKey)
      setSelectedEventUid(null)
    }
  }, [mode, visibleWindow.start, visibleWindow.end, todayKey, selectedDayKey])

  const owners = useMemo(
    () => Array.from(ownerDirectory.entries()).map(([id, name]) => ({ id, name })),
    [ownerDirectory],
  )

  // 同槽位去重 + 结构化事件（按时间升序）
  const enrichedEvents = useMemo<EnrichedEvent[]>(() => {
    const slotMap = new Map<string, ScheduleEvent>()
    const deduped: ScheduleEvent[] = []
    for (const ev of events) {
      const iso = eventIso(ev)
      const parts = bjParts(iso)
      if (!iso || !parts) continue
      const slotKey = `${ev.task_id}|${parts.dateKey}|${parts.hh}:${parts.mm}`
      const existing = slotMap.get(slotKey)
      if (!existing) {
        slotMap.set(slotKey, ev)
      } else if (existing.type === 'planned' && ev.type === 'run') {
        slotMap.set(slotKey, ev)
      }
    }
    for (const ev of slotMap.values()) deduped.push(ev)

    const list: EnrichedEvent[] = []
    deduped.forEach((raw, idx) => {
      const st = eventStatus(raw)
      if (statusFilter !== 'all' && st !== statusFilter) return
      const iso = eventIso(raw)
      const parts = bjParts(iso)
      if (!iso || !parts) return
      const ts = new Date(iso).getTime()
      const minuteOfDay = Number(parts.hh) * 60 + Number(parts.mm)
      list.push({
        uid: `${raw.type}-${raw.task_id}-${iso}-${idx}`,
        raw,
        iso,
        ts,
        parts,
        minuteOfDay,
        hhmm: `${parts.hh}:${parts.mm}`,
        status: st,
      })
    })
    list.sort((a, b) => a.ts - b.ts)
    return list
  }, [events, statusFilter])

  // 自动判定高频任务（窗口内任意单日 >= 6 次即归类为高频）
  const highFreqTaskIds = useMemo(() => {
    const counts = new Map<string, Map<string, number>>()
    for (const ev of enrichedEvents) {
      let dayMap = counts.get(ev.raw.task_id)
      if (!dayMap) {
        dayMap = new Map()
        counts.set(ev.raw.task_id, dayMap)
      }
      dayMap.set(ev.parts.dateKey, (dayMap.get(ev.parts.dateKey) || 0) + 1)
    }
    const set = new Set<string>()
    for (const [taskId, dayMap] of counts.entries()) {
      for (const cnt of dayMap.values()) {
        if (cnt >= 6) {
          set.add(taskId)
          break
        }
      }
    }
    return set
  }, [enrichedEvents])

  // 窗口级汇总读数 + 下一次即将执行
  const windowStats = useMemo(() => {
    let executed = 0
    let okLike = 0
    let failed = 0
    let stopped = 0
    let planned = 0
    const taskIds = new Set<string>()
    let nextPlanned: EnrichedEvent | null = null

    for (const ev of enrichedEvents) {
      taskIds.add(ev.raw.task_id)
      if (ev.status === 'planned') {
        planned += 1
        if (ev.ts >= nowMs - 60000 && (!nextPlanned || ev.ts < nextPlanned.ts)) {
          nextPlanned = ev
        }
      } else {
        executed += 1
        if (ev.status === 'failed') failed += 1
        else if (ev.status === 'stopped') stopped += 1
        else okLike += 1
      }
    }
    const rate = executed > 0 ? ((okLike / executed) * 100).toFixed(1) : null
    return {
      executed,
      rate,
      failed,
      stopped,
      planned,
      activeTasks: taskIds.size,
      nextPlanned,
    }
  }, [enrichedEvents, nowMs])

  // 按日期聚合事件
  const eventsByDate = useMemo(() => {
    const map = new Map<string, EnrichedEvent[]>()
    for (const ev of enrichedEvents) {
      const list = map.get(ev.parts.dateKey)
      if (list) list.push(ev)
      else map.set(ev.parts.dateKey, [ev])
    }
    return map
  }, [enrichedEvents])

  // 按任务汇总（供周视图矩阵 & 任务档案 & 近 7 天趋势使用）
  const taskSummaries = useMemo<TaskSummary[]>(() => {
    const map = new Map<string, TaskSummary>()
    for (const ev of enrichedEvents) {
      const existing = map.get(ev.raw.task_id)
      if (!existing) {
        map.set(ev.raw.task_id, {
          taskId: ev.raw.task_id,
          taskName: ev.raw.task_name,
          ownerId: ev.raw.owner_id,
          ownerName: ev.raw.owner_name,
          frequencyLabel: ev.raw.frequency_label || '',
          scopeSummary: ev.raw.scope_summary || '',
          actionId: ev.raw.action_id,
          events: [ev],
          highFreq: highFreqTaskIds.has(ev.raw.task_id),
          firstMinute: ev.minuteOfDay,
        })
      } else {
        existing.events.push(ev)
        if (ev.minuteOfDay < existing.firstMinute) existing.firstMinute = ev.minuteOfDay
        if (!existing.frequencyLabel && ev.raw.frequency_label) existing.frequencyLabel = ev.raw.frequency_label
        if (!existing.scopeSummary && ev.raw.scope_summary) existing.scopeSummary = ev.raw.scope_summary
        if (!existing.actionId && ev.raw.action_id) existing.actionId = ev.raw.action_id
      }
    }
    return Array.from(map.values()).sort((a, b) => {
      if (a.highFreq !== b.highFreq) return a.highFreq ? 1 : -1
      return a.firstMinute - b.firstMinute || a.taskName.localeCompare(b.taskName, 'zh-CN')
    })
  }, [enrichedEvents, highFreqTaskIds])

  const taskSummaryMap = useMemo(() => {
    const map = new Map<string, TaskSummary>()
    for (const item of taskSummaries) map.set(item.taskId, item)
    return map
  }, [taskSummaries])

  const resolveTaskMeta = useCallback(
    (ev: EnrichedEvent) => {
      const summary = taskSummaryMap.get(ev.raw.task_id)
      return {
        frequencyLabel: ev.raw.frequency_label || summary?.frequencyLabel || '',
        scopeSummary: ev.raw.scope_summary || summary?.scopeSummary || '',
        hasPlanned: ev.raw.type === 'planned' || Boolean(summary?.events.some((e) => e.status === 'planned')),
      }
    },
    [taskSummaryMap],
  )

  // 工具：将某一天的事件按任务分组（缺失频率/范围时从窗口内同任务计划自动补齐）
  const groupDayEvents = useCallback(
    (dayEvents: EnrichedEvent[]): DayTaskGroup[] => {
      const map = new Map<string, DayTaskGroup>()
      for (const ev of dayEvents) {
        const rank = STATUS_RANK[ev.status]
        const taskMeta = taskSummaryMap.get(ev.raw.task_id)
        const existing = map.get(ev.raw.task_id)
        if (!existing) {
          map.set(ev.raw.task_id, {
            taskId: ev.raw.task_id,
            taskName: ev.raw.task_name,
            ownerId: ev.raw.owner_id,
            ownerName: ev.raw.owner_name,
            frequencyLabel: ev.raw.frequency_label || taskMeta?.frequencyLabel || '',
            scopeSummary: ev.raw.scope_summary || taskMeta?.scopeSummary || '',
            highFreq: highFreqTaskIds.has(ev.raw.task_id),
            events: [ev],
            worstRank: rank,
            firstMinute: ev.minuteOfDay,
          })
        } else {
          existing.events.push(ev)
          if (rank < existing.worstRank) existing.worstRank = rank
          if (ev.minuteOfDay < existing.firstMinute) existing.firstMinute = ev.minuteOfDay
          if (!existing.frequencyLabel && ev.raw.frequency_label) existing.frequencyLabel = ev.raw.frequency_label
          if (!existing.scopeSummary && ev.raw.scope_summary) existing.scopeSummary = ev.raw.scope_summary
        }
      }
      return Array.from(map.values()).sort((a, b) => {
        if (a.worstRank !== b.worstRank) return a.worstRank - b.worstRank
        if (a.highFreq !== b.highFreq) return a.highFreq ? 1 : -1
        return a.firstMinute - b.firstMinute
      })
    },
    [highFreqTaskIds, taskSummaryMap],
  )

  // 月视图单元格（自动 5 或 6 行）
  const monthCells = useMemo<MonthCell[]>(() => {
    if (mode !== 'month') return []
    const gridStart = new Date(visibleWindow.start)
    gridStart.setDate(gridStart.getDate() - ((gridStart.getDay() + 6) % 7))
    const monthEnd = new Date(visibleWindow.end.getTime() - 86400000)
    const endOffset = 6 - ((monthEnd.getDay() + 6) % 7)
    const gridEnd = new Date(monthEnd)
    gridEnd.setDate(gridEnd.getDate() + endOffset)
    const totalDays = Math.round((gridEnd.getTime() - gridStart.getTime()) / 86400000) + 1
    const targetMonth = visibleWindow.start.getMonth() + 1

    const list: MonthCell[] = []
    for (let i = 0; i < totalDays; i += 1) {
      const dt = new Date(gridStart)
      dt.setDate(gridStart.getDate() + i)
      const key = makeDateKey(dt)
      const dayEvents = eventsByDate.get(key) || []
      const groups = groupDayEvents(dayEvents)
      const dailyTasks = groups.filter((g) => !g.highFreq)
      const hfEvents = dayEvents.filter((e) => highFreqTaskIds.has(e.raw.task_id))
      let failCount = 0
      let stopCount = 0
      let doneCount = 0
      let planCount = 0
      for (const ev of dayEvents) {
        if (ev.status === 'planned') planCount += 1
        else {
          doneCount += 1
          if (ev.status === 'failed') failCount += 1
          else if (ev.status === 'stopped') stopCount += 1
        }
      }
      const weekdayIndex = i % 7
      list.push({
        key,
        day: dt.getDate(),
        month: dt.getMonth() + 1,
        year: dt.getFullYear(),
        weekdayIndex,
        dim: dt.getMonth() + 1 !== targetMonth,
        weekend: weekdayIndex >= 5,
        today: key === todayKey,
        future: key > todayKey,
        events: dayEvents,
        dailyTasks,
        hfEvents,
        failCount,
        stopCount,
        doneCount,
        planCount,
      })
    }
    return list
  }, [mode, visibleWindow, eventsByDate, groupDayEvents, highFreqTaskIds, todayKey])

  // 月视图右侧：选中日数据
  const selectedDayEvents = useMemo(
    () => eventsByDate.get(selectedDayKey) || [],
    [eventsByDate, selectedDayKey],
  )

  const selectedDayTasks = useMemo(
    () => groupDayEvents(selectedDayEvents),
    [groupDayEvents, selectedDayEvents],
  )

  const selectedDayMetrics = useMemo(() => {
    let ok = 0
    let fail = 0
    let plan = 0
    for (const ev of selectedDayEvents) {
      if (ev.status === 'planned') plan += 1
      else if (ev.status === 'failed') fail += 1
      else ok += 1
    }
    const total = selectedDayEvents.length
    const progress = total > 0 ? (ok + fail) / total : 0
    return { ok, fail, plan, total, progress }
  }, [selectedDayEvents])

  // 月视图中当前详情事件：优先手动选中，否则默认选中当日首个失败/停止/最近事件
  const activeMonthEvent = useMemo<EnrichedEvent | null>(() => {
    if (selectedDayEvents.length === 0) return null
    if (selectedEventUid) {
      const found = selectedDayEvents.find((e) => e.uid === selectedEventUid)
      if (found) return found
    }
    const abnormal = selectedDayEvents.find((e) => e.status === 'failed' || e.status === 'stopped')
    if (abnormal) return abnormal
    const running = selectedDayEvents.find((e) => e.status === 'dispatched')
    if (running) return running
    const upcoming = selectedDayEvents.find((e) => e.status === 'planned')
    return upcoming || selectedDayEvents[selectedDayEvents.length - 1]
  }, [selectedDayEvents, selectedEventUid])

  // 周视图 7 天列
  const weekDays = useMemo(() => {
    if (mode !== 'week') return []
    const list: {
      key: string
      date: Date
      day: number
      month: number
      weekday: string
      today: boolean
      weekend: boolean
      future: boolean
      dim: boolean
      failCount: number
      stopCount: number
      doneCount: number
      planCount: number
    }[] = []
    const anchorMonth = anchor.getMonth() + 1
    for (let i = 0; i < 7; i += 1) {
      const dt = new Date(visibleWindow.start)
      dt.setDate(visibleWindow.start.getDate() + i)
      const key = makeDateKey(dt)
      const dayEvents = eventsByDate.get(key) || []
      let failCount = 0
      let stopCount = 0
      let doneCount = 0
      let planCount = 0
      for (const ev of dayEvents) {
        if (ev.status === 'planned') planCount += 1
        else {
          doneCount += 1
          if (ev.status === 'failed') failCount += 1
          else if (ev.status === 'stopped') stopCount += 1
        }
      }
      list.push({
        key,
        date: dt,
        day: dt.getDate(),
        month: dt.getMonth() + 1,
        weekday: WEEKDAY_HEADERS[i],
        today: key === todayKey,
        weekend: i >= 5,
        future: key > todayKey,
        dim: dt.getMonth() + 1 !== anchorMonth,
        failCount,
        stopCount,
        doneCount,
        planCount,
      })
    }
    return list
  }, [mode, visibleWindow.start, anchor, eventsByDate, todayKey])

  // 周视图当前选中任务（优先手动选，否则选含异常的任务，否则第一个任务）
  const activeWeekTask = useMemo<TaskSummary | null>(() => {
    if (taskSummaries.length === 0) return null
    if (selectedTaskId) {
      const found = taskSummaryMap.get(selectedTaskId)
      if (found) return found
    }
    const withFail = taskSummaries.find((t) =>
      t.events.some((e) => e.status === 'failed' || e.status === 'stopped'),
    )
    return withFail || taskSummaries[0]
  }, [taskSummaries, selectedTaskId, taskSummaryMap])

  // 列表视图筛选与按日分组（倒序）
  const listTabCounts = useMemo(() => {
    let abnormal = 0
    let planned = 0
    for (const ev of enrichedEvents) {
      if (ev.status === 'failed' || ev.status === 'stopped') abnormal += 1
      if (ev.status === 'planned') planned += 1
    }
    return { all: enrichedEvents.length, abnormal, planned }
  }, [enrichedEvents])

  const listFilteredEvents = useMemo(() => {
    return enrichedEvents.filter((ev) => {
      if (listTab === 'abnormal') return ev.status === 'failed' || ev.status === 'stopped'
      if (listTab === 'planned') return ev.status === 'planned'
      if (listTab === 'daily') return !highFreqTaskIds.has(ev.raw.task_id)
      return true
    })
  }, [enrichedEvents, listTab, highFreqTaskIds])

  const listDayGroups = useMemo(() => {
    const map = new Map<string, EnrichedEvent[]>()
    for (const ev of listFilteredEvents) {
      const arr = map.get(ev.parts.dateKey)
      if (arr) arr.push(ev)
      else map.set(ev.parts.dateKey, [ev])
    }
    const keys = Array.from(map.keys())
    // 待执行 Tab 按时间正序（明天起顺着看）；其他 Tab 按今天及过去倒序，未来日期单独归组避免霸占首屏
    keys.sort((a, b) => (listTab === 'planned' ? a.localeCompare(b) : b.localeCompare(a)))
    return keys.map((dateKey) => {
      const items = [...(map.get(dateKey) || [])].sort((a, b) => b.ts - a.ts)
      const isToday = dateKey === todayKey
      const diff = diffDateDays(dateKey, todayKey)
      const parsed = parseDateKey(dateKey)
      let done = 0
      let fail = 0
      let stop = 0
      let skip = 0
      let plan = 0
      for (const ev of items) {
        if (ev.status === 'planned') plan += 1
        else {
          done += 1
          if (ev.status === 'failed') fail += 1
          else if (ev.status === 'stopped') stop += 1
          else if (ev.status === 'skipped') skip += 1
        }
      }
      const dailyItems = items.filter((e) => !highFreqTaskIds.has(e.raw.task_id))
      const hfItems = items.filter((e) => highFreqTaskIds.has(e.raw.task_id))
      const hfTaskGroups = groupDayEvents(hfItems)
      return {
        dateKey,
        parsed,
        isToday,
        isFuture: dateKey > todayKey,
        isYesterday: diff === -1,
        items,
        dailyItems,
        hfItems,
        hfTaskGroups,
        done,
        fail,
        stop,
        skip,
        plan,
      }
    })
  }, [listFilteredEvents, listTab, todayKey, highFreqTaskIds, groupDayEvents])

  const { listFutureDays, listMainDays } = useMemo(() => {
    if (listTab === 'planned') {
      return { listFutureDays: [] as typeof listDayGroups, listMainDays: listDayGroups }
    }
    const future = listDayGroups.filter((d) => d.isFuture).sort((a, b) => a.dateKey.localeCompare(b.dateKey))
    const main = listDayGroups.filter((d) => !d.isFuture)
    // 如果窗口全在未来（例如翻到下个月），直接按正序全部展开
    if (main.length === 0) {
      return { listFutureDays: [] as typeof listDayGroups, listMainDays: future }
    }
    return { listFutureDays: future, listMainDays: main }
  }, [listDayGroups, listTab])

  // 列表视图当前选中的单次执行凭单
  const activeListEvent = useMemo<EnrichedEvent | null>(() => {
    if (listFilteredEvents.length === 0) return null
    if (selectedEventUid) {
      const found = listFilteredEvents.find((e) => e.uid === selectedEventUid)
      if (found) return found
    }
    const descending = [...listFilteredEvents].sort((a, b) => b.ts - a.ts)
    const abnormal = descending.find((e) => e.status === 'failed' || e.status === 'stopped')
    return abnormal || descending[0]
  }, [listFilteredEvents, selectedEventUid])

  // 计算某任务近 7 天执行概览（用于列表右侧执行凭单）
  const activeListTask7Days = useMemo(() => {
    if (!activeListEvent) return null
    const taskId = activeListEvent.raw.task_id
    const endKey = activeListEvent.parts.dateKey
    const days: { dateKey: string; label: string; isCurrent: boolean; status: 'ok' | 'fail' | 'stop' | 'plan' | 'empty' }[] = []
    let executedDays = 0
    let okDays = 0
    for (let offset = -6; offset <= 0; offset += 1) {
      const k = addDays(endKey, offset)
      const dayEvs = (eventsByDate.get(k) || []).filter((e) => e.raw.task_id === taskId)
      let st: 'ok' | 'fail' | 'stop' | 'plan' | 'empty' = 'empty'
      if (dayEvs.length > 0) {
        if (dayEvs.some((e) => e.status === 'failed')) {
          st = 'fail'
          executedDays += 1
        } else if (dayEvs.some((e) => e.status === 'stopped')) {
          st = 'stop'
          executedDays += 1
        } else if (dayEvs.some((e) => e.status !== 'planned')) {
          st = 'ok'
          executedDays += 1
          okDays += 1
        } else {
          st = 'plan'
        }
      }
      const d = Number(k.slice(8, 10))
      days.push({
        dateKey: k,
        label: k === todayKey ? '今' : String(d),
        isCurrent: k === endKey,
        status: st,
      })
    }
    return { days, executedDays, okDays }
  }, [activeListEvent, eventsByDate, todayKey])

  const canPauseTask = useCallback(
    (ownerId: string) => ownerId === String(user?.id || '') || user?.role === 'admin',
    [user],
  )

  const pauseTask = useCallback(
    async (taskId: string, taskName: string) => {
      const ok = await new Promise<boolean>((resolve) => {
        Modal.confirm({
          title: `暂停任务「${taskName}」？`,
          content: '暂停后不再自动执行，日程计划实时同步；可回工作台恢复。',
          okText: '暂停任务',
          okButtonProps: { danger: true },
          cancelText: '取消',
          onOk: () => resolve(true),
          onCancel: () => resolve(false),
        })
      })
      if (!ok) return
      await scheduledTaskApi.pause(taskId)
      message.success('任务已暂停')
      setSelectedEventUid(null)
      await reload()
    },
    [reload],
  )

  const shiftWindow = (delta: number) => {
    const next = new Date(anchor)
    if (mode === 'week') next.setDate(next.getDate() + delta * 7)
    else next.setMonth(next.getMonth() + delta)
    setAnchor(next)
    setSelectedEventUid(null)
  }

  const jumpToday = () => {
    setAnchor(new Date())
    setSelectedDayKey(todayKey)
    setSelectedEventUid(null)
  }

  const toggleDayExpand = (dateKey: string) => {
    setExpandedDays((prev) => ({ ...prev, [dateKey]: !prev[dateKey] }))
  }

  const toggleHfExpand = (hfKey: string) => {
    setExpandedHfKeys((prev) => ({ ...prev, [hfKey]: !prev[hfKey] }))
  }

  const selectedDayParsed = parseDateKey(selectedDayKey)
  const monthGridRows = Math.max(5, Math.ceil(monthCells.length / 7))

  // 周视图右侧任务档案派生数据
  const weekTaskArchive = useMemo(() => {
    if (!activeWeekTask) return null
    const nextPlan = activeWeekTask.events.find((e) => e.status === 'planned' && e.ts >= nowMs - 60000) || null
    const recentRuns = [...activeWeekTask.events]
      .filter((e) => e.status !== 'planned')
      .sort((a, b) => b.ts - a.ts)
    const okCount = recentRuns.filter((e) => e.status === 'success' || e.status === 'skipped').length
    const hasPlanned = activeWeekTask.events.some((e) => e.status === 'planned')
    // 固定时刻点列表（用于常规任务 时刻 × 7 天矩阵）
    const slotSet = new Set<string>()
    if (!activeWeekTask.highFreq) {
      for (const ev of activeWeekTask.events) slotSet.add(ev.hhmm)
    }
    const slots = Array.from(slotSet).sort()
    return { nextPlan, recentRuns, okCount, hasPlanned, slots }
  }, [activeWeekTask, nowMs])

  const drawerWidth = Math.min(
    300,
    typeof window !== 'undefined' ? window.innerWidth * 0.88 : 300,
  )

  return (
    <div className="grok-shell sch-shell">
      {!isMobile && <ChatShellSidebar />}
      <Drawer
        title={null}
        placement="left"
        open={isMobile && sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        width={drawerWidth}
        styles={{ body: { padding: 0 } }}
        className="grok-sidebar-drawer"
      >
        <ChatShellSidebar embedded onNavigate={() => setSidebarOpen(false)} />
      </Drawer>

      <main className="grok-main sch-main">
        {isMobile && (
          <header className="grok-mobile-bar">
            <Button
              type="text"
              icon={<MenuOutlined />}
              aria-label="打开菜单"
              className="grok-mobile-bar-menu"
              onClick={() => setSidebarOpen(true)}
            />
            <span className="grok-mobile-bar-title">日程</span>
            <div className="grok-mobile-bar-actions">
              <NotificationBell />
            </div>
          </header>
        )}
        <div className="schedule-page">
      {/* 公共页头 */}
      <header className="sch-head">
        <div className="sch-hero-num sch-num">{visibleWindow.heroNum}</div>
        <div className="sch-hero-meta">
          <h1>
            {visibleWindow.heroTitle}
            <span className="sch-num">{visibleWindow.heroSub}</span>
          </h1>
          <p>日程 · 平台共享，汇总所有人的定时任务计划与执行结果 · 北京时间 UTC+8</p>
        </div>

        <div className="sch-tools">
          <div className="sch-nav-group">
            <button type="button" onClick={() => shiftWindow(-1)} aria-label="上一窗口">
              <LeftOutlined />
            </button>
            <button type="button" className="is-today-btn" onClick={jumpToday}>
              {mode === 'week' ? '本周' : '今天'}
            </button>
            <button type="button" onClick={() => shiftWindow(1)} aria-label="下一窗口">
              <RightOutlined />
            </button>
          </div>

          <div className="sch-modes" role="tablist" aria-label="视图切换">
            {(
              [
                ['month', '月'],
                ['week', '周'],
                ['list', '列表'],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                role="tab"
                aria-selected={mode === val}
                className={mode === val ? 'is-active' : ''}
                onClick={() => {
                  setMode(val)
                  setSelectedEventUid(null)
                }}
              >
                {label}
              </button>
            ))}
          </div>

          <label className="sch-select-wrap">
            <span className="sch-select-k">执行人</span>
            <select
              value={ownerFilter}
              onChange={(e) => setOwnerFilter(e.target.value)}
              aria-label="按执行人筛选"
            >
              <option value="all">全部</option>
              {owners.map((o) => (
                <option key={o.id} value={o.id}>{o.name}</option>
              ))}
            </select>
            <svg className="sch-select-chev" viewBox="0 0 10 10" aria-hidden="true">
              <path d="m2 4 3 3 3-3" />
            </svg>
          </label>

          <label className="sch-select-wrap">
            <span className="sch-select-k">状态</span>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
              aria-label="按状态筛选"
            >
              <option value="all">全部</option>
              <option value="planned">计划中</option>
              <option value="success">已完成</option>
              <option value="failed">失败</option>
              <option value="stopped">已停止</option>
              <option value="skipped">已跳过</option>
            </select>
            <svg className="sch-select-chev" viewBox="0 0 10 10" aria-hidden="true">
              <path d="m2 4 3 3 3-3" />
            </svg>
          </label>
        </div>
      </header>

      {/* 窗口读数条 */}
      <div className="sch-stats">
        <div className="sch-stat">
          <span className="k">{mode === 'week' ? '本周已执行' : '本月已执行'}</span>
          <b className="sch-num">
            {windowStats.executed.toLocaleString()}
            <small> 次</small>
          </b>
        </div>
        <div className="sch-stat">
          <span className="k">成功率</span>
          <b className="sch-num">
            {windowStats.rate ?? '—'}
            {windowStats.rate != null && <small>%</small>}
          </b>
        </div>
        <div className={`sch-stat${windowStats.failed > 0 ? ' is-bad' : ''}`}>
          <span className="k">失败</span>
          <b className="sch-num">{windowStats.failed}</b>
        </div>
        <div className="sch-stat">
          <span className="k">已停止</span>
          <b className="sch-num">{windowStats.stopped}</b>
        </div>
        <div className="sch-stat">
          <span className="k">{mode === 'week' ? '本周待执行' : '活跃任务'}</span>
          <b className="sch-num">
            {mode === 'week' ? windowStats.planned.toLocaleString() : windowStats.activeTasks}
          </b>
        </div>

        <div className="sch-nextup">
          {windowStats.nextPlanned ? (
            <>
              <i className="sch-pulse" />
              <span>下一次</span>
              <b className="sch-num">{windowStats.nextPlanned.hhmm}</b>
              <strong>{windowStats.nextPlanned.raw.task_name}</strong>
              <span className="sch-nextup-cd">· {untilText(windowStats.nextPlanned.iso, nowMs)}</span>
            </>
          ) : (
            <span className="sch-nextup-idle">本窗口暂无后续待执行计划</span>
          )}
        </div>
      </div>

      {truncated && !loading && (
        <div className="sch-truncated">
          本窗口事件超过 2000 条，仅展示前 2000 条；可按执行人或状态筛选缩小范围。
        </div>
      )}

      {/* 主体区 */}
      {loading ? (
        <div className="sch-loading"><Spin /></div>
      ) : mode === 'month' ? (
        /* ==================== 月视图 ==================== */
        <div className="sch-body">
          <section className="sch-panel sch-cal">
            <div className="sch-cal-wk">
              {WEEKDAY_HEADERS.map((label, idx) => (
                <div key={label} className={idx >= 5 ? 'is-we' : ''}>{label}</div>
              ))}
            </div>
            <div
              className="sch-cal-cells"
              style={{ gridTemplateRows: `repeat(${monthGridRows}, minmax(0, 1fr))` }}
            >
              {monthCells.map((cell) => {
                const isSelected = cell.key === selectedDayKey
                const visibleDaily = cell.dailyTasks.slice(0, 4)
                const moreCount = cell.dailyTasks.length - visibleDaily.length
                return (
                  <div
                    key={cell.key}
                    role="button"
                    tabIndex={0}
                    className={[
                      'sch-cell',
                      cell.dim ? 'is-dim' : '',
                      cell.weekend ? 'is-we' : '',
                      cell.today ? 'is-today' : '',
                      cell.future ? 'is-future' : '',
                      isSelected ? 'is-sel' : '',
                    ].filter(Boolean).join(' ')}
                    onClick={() => {
                      setSelectedDayKey(cell.key)
                      setSelectedEventUid(null)
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        setSelectedDayKey(cell.key)
                        setSelectedEventUid(null)
                      }
                    }}
                  >
                    <div className="sch-cell-head">
                      <span className="sch-day-num sch-num">
                        {cell.day}
                        {cell.today && <em className="sch-today-badge">今天</em>}
                      </span>
                      {cell.failCount > 0 ? (
                        <span className="sch-cell-tag is-bad">{cell.failCount} 失败</span>
                      ) : cell.stopCount > 0 ? (
                        <span className="sch-cell-tag is-stop">{cell.stopCount} 已停止</span>
                      ) : !cell.future && !cell.today && cell.doneCount > 0 ? (
                        <span className="sch-cell-tag is-ok" title={`当日完成 ${cell.doneCount} 次`}>✓</span>
                      ) : null}
                    </div>

                    <div className="sch-cell-rows">
                      {visibleDaily.map((group) => {
                        const lead = group.events.find(
                          (e) => e.status === 'failed' || e.status === 'stopped',
                        ) || group.events[0]
                        const rowTone = group.worstRank === 0
                          ? 'is-fail'
                          : group.worstRank === 1
                            ? 'is-stop'
                            : group.events.every((e) => e.status === 'planned')
                              ? 'is-plan'
                              : ''
                        return (
                          <button
                            key={group.taskId}
                            type="button"
                            className={`sch-c-row ${rowTone}`}
                            title={`${lead.hhmm} ${group.taskName} · ${group.ownerName}`}
                            onClick={(e) => {
                              e.stopPropagation()
                              setSelectedDayKey(cell.key)
                              setSelectedEventUid(lead.uid)
                            }}
                          >
                            <span className="t sch-num">{lead.hhmm}</span>
                            <span className="n">{group.taskName}</span>
                            {group.events.length > 1 && (
                              <span className="sch-c-dots">
                                {group.events.slice(0, 5).map((ev) => (
                                  <i key={ev.uid} className={`sch-dot is-${STATUS_META[ev.status].tone}`} />
                                ))}
                              </span>
                            )}
                          </button>
                        )
                      })}
                    </div>

                    {(moreCount > 0 || cell.hfEvents.length > 0) && (
                      <div className="sch-cell-foot">
                        <span>{moreCount > 0 ? `还有 ${moreCount} 项` : ''}</span>
                        {cell.hfEvents.length > 0 && (
                          <span className="sch-hf-tag sch-num" title="高频任务当日总次数">
                            ⟳ {cell.hfEvents.length}
                          </span>
                        )}
                      </div>
                    )}

                    {cell.today && (
                      <div className="sch-nowbar" aria-hidden="true">
                        <i style={{ width: `${(nowMinute / 1440) * 100}%` }} />
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </section>

          {/* 月视图右侧：当日详情（按任务分行） */}
          <aside className="sch-panel sch-ins">
            <div className="sch-ins-dayhead">
              <div className="sch-ins-big sch-num">
                {selectedDayParsed.d}
                <small>日</small>
              </div>
              <div className="sch-ins-w">
                {selectedDayKey === todayKey && <b>今天</b>}
                <span>{selectedDayParsed.m} 月 · {selectedDayParsed.weekday}</span>
              </div>
              <div className="sch-ring" title={`完成进度 ${Math.round(selectedDayMetrics.progress * 100)}%`}>
                <svg width="52" height="52" viewBox="0 0 52 52">
                  <circle cx="26" cy="26" r="22" fill="none" stroke="var(--sch-hair)" strokeWidth="4" />
                  <circle
                    cx="26"
                    cy="26"
                    r="22"
                    fill="none"
                    stroke="var(--sch-acc)"
                    strokeWidth="4"
                    strokeLinecap="round"
                    strokeDasharray={`${2 * Math.PI * 22 * selectedDayMetrics.progress} ${2 * Math.PI * 22}`}
                  />
                </svg>
                <span className="sch-num">
                  {selectedDayMetrics.total > 0 ? `${Math.round(selectedDayMetrics.progress * 100)}%` : '—'}
                </span>
              </div>
            </div>

            <div className="sch-ins-sum">
              <div><b className="sch-num">{selectedDayMetrics.ok}</b><span>已完成</span></div>
              <div className={selectedDayMetrics.fail > 0 ? 'is-bad' : ''}>
                <b className="sch-num">{selectedDayMetrics.fail}</b><span>失败</span>
              </div>
              <div><b className="sch-num">{selectedDayMetrics.plan}</b><span>待执行</span></div>
            </div>

            <div className="sch-ins-lh">
              <span>
                按任务 · <b className="sch-num">{selectedDayTasks.length}</b> 项
              </span>
              <span className="sch-ins-axis sch-num">
                <span>0</span><span>6</span><span>12</span><span>18</span><span>24</span>
              </span>
            </div>

            <div className="sch-ins-tl">
              {selectedDayTasks.length === 0 ? (
                <div className="sch-empty-mini">当日暂无定时计划或执行记录</div>
              ) : (
                selectedDayTasks.map((group) => {
                  const isHot = group.worstRank === 0
                  const isFocused = activeMonthEvent?.raw.task_id === group.taskId
                  const lead = group.events.find(
                    (e) => e.status === 'failed' || e.status === 'stopped',
                  ) || group.events[0]
                  return (
                    <div
                      key={group.taskId}
                      className={`sch-tl-row${isHot ? ' is-hot' : ''}${isFocused ? ' is-focus' : ''}`}
                      onClick={() => setSelectedEventUid(lead.uid)}
                    >
                      <div className="sch-tl-nm">
                        <b title={group.taskName}>{group.taskName}</b>
                        <small>{group.ownerName}{group.frequencyLabel ? ` · ${group.frequencyLabel}` : ''}</small>
                      </div>
                      <div className="sch-tl-strip">
                        {group.events.map((ev) => {
                          const left = `${(ev.minuteOfDay / 1440) * 100}%`
                          const tone = STATUS_META[ev.status].tone
                          const isSel = activeMonthEvent?.uid === ev.uid
                          return (
                            <button
                              key={ev.uid}
                              type="button"
                              className={`sch-mk ${group.highFreq ? 'is-tk' : 'is-dt'} is-${tone}${isSel ? ' is-sel' : ''}`}
                              style={{ left }}
                              title={`${ev.hhmm} · ${STATUS_META[ev.status].label}`}
                              onClick={(e) => {
                                e.stopPropagation()
                                setSelectedEventUid(ev.uid)
                              }}
                            />
                          )
                        })}
                        {selectedDayKey === todayKey && (
                          <i className="sch-tl-now" style={{ left: `${(nowMinute / 1440) * 100}%` }} />
                        )}
                      </div>
                    </div>
                  )
                })
              )}
            </div>

            {activeMonthEvent ? (() => {
              const meta = resolveTaskMeta(activeMonthEvent)
              const detail = activeMonthEvent.raw.type === 'run'
                ? runDetailLink(activeMonthEvent.raw.action_id, activeMonthEvent.raw.origin_ref)
                : null
              return (
              <div className="sch-run-card">
                <div className="sch-run-head">
                  <b title={activeMonthEvent.raw.task_name}>{activeMonthEvent.raw.task_name}</b>
                  <span className={`sch-pill is-${STATUS_META[activeMonthEvent.status].tone}`}>
                    {STATUS_META[activeMonthEvent.status].label}
                  </span>
                </div>
                <div className="sch-run-tm">
                  <b className="sch-num">{activeMonthEvent.hhmm}</b>
                  <span>
                    {selectedDayKey === todayKey ? '今天' : `${activeMonthEvent.parts.m} 月 ${activeMonthEvent.parts.d} 日`}
                    {activeMonthEvent.raw.type === 'run' && activeMonthEvent.raw.duration_ms != null
                      ? ` · 耗时 ${fmtDuration(activeMonthEvent.raw.duration_ms)}`
                      : ''}
                  </span>
                </div>
                <div className="sch-kv">
                  <span>执行人</span>
                  <em>
                    {activeMonthEvent.raw.owner_name}
                    {meta.hasPlanned ? '（以其权限执行）' : ''}
                  </em>
                  {meta.frequencyLabel && (
                    <>
                      <span>频率</span>
                      <em>{meta.frequencyLabel}</em>
                    </>
                  )}
                  {meta.scopeSummary && (
                    <>
                      <span>范围</span>
                      <em>{meta.scopeSummary}</em>
                    </>
                  )}
                </div>
                {activeMonthEvent.raw.error && (
                  <div className="sch-err-box">{activeMonthEvent.raw.error}</div>
                )}
                <div className="sch-acts">
                  {meta.hasPlanned && (
                    canPauseTask(activeMonthEvent.raw.owner_id) ? (
                      <button
                        type="button"
                        className="sch-btn"
                        onClick={() => void pauseTask(activeMonthEvent.raw.task_id, activeMonthEvent.raw.task_name)}
                      >
                        暂停任务
                      </button>
                    ) : (
                      <span className="sch-perm-hint">
                        <InfoCircleOutlined /> 仅创建人或管理员可暂停
                      </span>
                    )
                  )}
                  {detail ? (
                    <Link className="sch-btn is-pri" to={detail.to}>
                      {detail.label}
                    </Link>
                  ) : (
                    <Link className="sch-btn is-pri" to="/apps/scheduled-task">
                      打开定时任务
                    </Link>
                  )}
                </div>
              </div>
              )
            })() : (
              <div className="sch-ins-foot-only">
                <Link className="sch-btn is-pri" to="/apps/scheduled-task">
                  打开定时任务
                </Link>
              </div>
            )}
          </aside>
        </div>
      ) : mode === 'week' ? (
        /* ==================== 周视图：任务 × 七日矩阵 ==================== */
        <div className="sch-body">
          <section className="sch-panel sch-wv">
            <div className="sch-wv-scroll">
              <div className="sch-mx">
                {/* 列头 */}
                <div className="sch-mx-hd is-corner">
                  <b>任务 · <span className="sch-num">{taskSummaries.length}</span> 项</b>
                  <small>按每日首次执行排序</small>
                </div>
                {weekDays.map((day) => (
                  <div
                    key={day.key}
                    className={[
                      'sch-mx-hd',
                      day.today ? 'is-today' : '',
                      day.weekend ? 'is-we' : '',
                      day.dim ? 'is-dim' : '',
                    ].filter(Boolean).join(' ')}
                  >
                    <span className="w">
                      {day.weekday}{day.today ? ' · 今天' : ''}
                    </span>
                    <div className="bot">
                      <span className="dn sch-num">{day.day}</span>
                      {day.failCount > 0 ? (
                        <span className="sm is-bad"><i className="sch-dot is-fail" />{day.failCount} 失败</span>
                      ) : day.stopCount > 0 ? (
                        <span className="sm is-stop"><i className="sch-dot is-stop" />{day.stopCount} 已停止</span>
                      ) : day.future ? (
                        <span className="sm sch-num">计划 {day.planCount}</span>
                      ) : day.today ? (
                        <span className="sm sch-num">{day.doneCount} / {day.doneCount + day.planCount}</span>
                      ) : day.doneCount > 0 ? (
                        <span className="sm sch-num">✓ {day.doneCount}</span>
                      ) : (
                        <span className="sm">—</span>
                      )}
                    </div>
                  </div>
                ))}

                {taskSummaries.length === 0 ? (
                  <div className="sch-mx-empty">本周暂无定时任务计划或执行记录</div>
                ) : (
                  <>
                    {/* 常规任务区 */}
                    {taskSummaries.filter((t) => !t.highFreq).map((task) => {
                      const isSel = activeWeekTask?.taskId === task.taskId
                      return (
                        <React.Fragment key={task.taskId}>
                          <button
                            type="button"
                            className={`sch-mx-tn${isSel ? ' is-sel' : ''}`}
                            onClick={() => setSelectedTaskId(task.taskId)}
                          >
                            <b title={task.taskName}>{task.taskName}</b>
                            <small>{task.ownerName}{task.frequencyLabel ? ` · ${task.frequencyLabel}` : ''}</small>
                          </button>
                          {weekDays.map((day) => {
                            const dayEvs = task.events.filter((e) => e.parts.dateKey === day.key)
                            return (
                              <div
                                key={`${task.taskId}-${day.key}`}
                                className={[
                                  'sch-mx-cell',
                                  day.today ? 'is-today' : '',
                                  day.weekend ? 'is-we' : '',
                                  isSel ? 'is-sel' : '',
                                ].filter(Boolean).join(' ')}
                                onClick={() => setSelectedTaskId(task.taskId)}
                              >
                                {dayEvs.length === 0 ? (
                                  <span className="sch-mx-none">—</span>
                                ) : (
                                  dayEvs.map((ev) => (
                                    <button
                                      key={ev.uid}
                                      type="button"
                                      className={`sch-chip is-${STATUS_META[ev.status].tone}${selectedEventUid === ev.uid ? ' is-focus' : ''}`}
                                      title={`${ev.hhmm} · ${STATUS_META[ev.status].label}`}
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        setSelectedTaskId(task.taskId)
                                        setSelectedEventUid(ev.uid)
                                      }}
                                    >
                                      <span className="sch-num">{ev.hhmm}</span>
                                    </button>
                                  ))
                                )}
                              </div>
                            )
                          })}
                        </React.Fragment>
                      )
                    })}

                    {/* 高频任务分隔行 + 高频区 */}
                    {taskSummaries.some((t) => t.highFreq) && (
                      <>
                        <div className="sch-mx-sep">
                          高频任务 <i>· 每格一条 24 小时执行带，蓝线为此刻</i>
                        </div>
                        {taskSummaries.filter((t) => t.highFreq).map((task) => {
                          const isSel = activeWeekTask?.taskId === task.taskId
                          return (
                            <React.Fragment key={task.taskId}>
                              <button
                                type="button"
                                className={`sch-mx-tn${isSel ? ' is-sel' : ''}`}
                                onClick={() => setSelectedTaskId(task.taskId)}
                              >
                                <b title={task.taskName}>{task.taskName}</b>
                                <small>{task.ownerName}{task.frequencyLabel ? ` · ${task.frequencyLabel}` : ''}</small>
                              </button>
                              {weekDays.map((day) => {
                                const dayEvs = task.events.filter((e) => e.parts.dateKey === day.key)
                                const done = dayEvs.filter((e) => e.status !== 'planned').length
                                const skip = dayEvs.filter((e) => e.status === 'skipped').length
                                const fail = dayEvs.filter((e) => e.status === 'failed').length
                                return (
                                  <div
                                    key={`${task.taskId}-${day.key}`}
                                    className={[
                                      'sch-mx-cell',
                                      day.today ? 'is-today' : '',
                                      day.weekend ? 'is-we' : '',
                                      isSel ? 'is-sel' : '',
                                    ].filter(Boolean).join(' ')}
                                    onClick={() => setSelectedTaskId(task.taskId)}
                                  >
                                    {dayEvs.length === 0 ? (
                                      <div className="sch-mx-hatch" />
                                    ) : (
                                      <>
                                        {renderHfStrip(dayEvs, day.today, nowMinute, 24)}
                                        <div className="sch-mx-bl sch-num">
                                          <span>
                                            {done === 0
                                              ? `计划 ${dayEvs.length}`
                                              : done < dayEvs.length
                                                ? <><b>{done}</b> / {dayEvs.length}</>
                                                : <><b>{done}</b> 次</>}
                                          </span>
                                          {fail > 0 ? (
                                            <span className="is-bad">{fail} 失败</span>
                                          ) : skip > 0 ? (
                                            <span>{skip} 跳过</span>
                                          ) : null}
                                        </div>
                                      </>
                                    )}
                                  </div>
                                )
                              })}
                            </React.Fragment>
                          )
                        })}
                      </>
                    )}
                  </>
                )}
              </div>
            </div>

            <div className="sch-panel-foot">
              <div className="sch-legend">
                <span><i className="sch-dot is-ok" />成功</span>
                <span><i className="sch-dot is-fail" />失败</span>
                <span><i className="sch-dot is-stop" />已停止</span>
                <span><i className="sch-dot is-skip" />已跳过</span>
                <span><i className="sch-dot is-plan" />计划中</span>
                <span><i className="sch-now-mk" />此刻 {nowHhmm}</span>
              </div>
              <span>点击任意任务或时刻查看详情 · 高频任务按 24 小时浓缩展示</span>
            </div>
          </section>

          {/* 周视图右侧：任务档案 */}
          <aside className="sch-panel sch-ins">
            {activeWeekTask && weekTaskArchive ? (
              <>
                <div className="sch-tp-head">
                  <div className="sch-tp-meta">
                    <span className="sch-live-dot">
                      {weekTaskArchive.hasPlanned ? '启用中' : '历史记录'}
                    </span>
                    <span>· {activeWeekTask.ownerName}创建，以其权限执行</span>
                  </div>
                  <h2>{activeWeekTask.taskName}</h2>
                  {weekTaskArchive.nextPlan ? (
                    <div className="sch-tp-next">
                      <b className="sch-num">{weekTaskArchive.nextPlan.hhmm}</b>
                      <div>
                        <em>下一次执行</em>
                        <span>
                          {weekTaskArchive.nextPlan.parts.dateKey === todayKey
                            ? '今天'
                            : `${weekTaskArchive.nextPlan.parts.m} 月 ${weekTaskArchive.nextPlan.parts.d} 日`}
                          {' · '}
                          {untilText(weekTaskArchive.nextPlan.iso, nowMs)}
                        </span>
                      </div>
                    </div>
                  ) : weekTaskArchive.recentRuns[0] ? (
                    <div className="sch-tp-next">
                      <b className="sch-num">{weekTaskArchive.recentRuns[0].hhmm}</b>
                      <div>
                        <em>最近一次执行</em>
                        <span>
                          {weekTaskArchive.recentRuns[0].parts.m} 月 {weekTaskArchive.recentRuns[0].parts.d} 日 · {STATUS_META[weekTaskArchive.recentRuns[0].status].label}
                        </span>
                      </div>
                    </div>
                  ) : null}
                </div>

                <div className="sch-ins-blk">
                  <div className="sch-kv">
                    {activeWeekTask.frequencyLabel && (
                      <>
                        <span>频率</span>
                        <em>{activeWeekTask.frequencyLabel}</em>
                      </>
                    )}
                    {activeWeekTask.scopeSummary && (
                      <>
                        <span>范围</span>
                        <em>{activeWeekTask.scopeSummary}</em>
                      </>
                    )}
                    <span>执行人</span>
                    <em>{activeWeekTask.ownerName}</em>
                  </div>
                </div>

                <div className="sch-ins-blk">
                  <div className="sch-sec">
                    <span>本周执行</span>
                    <span>
                      <b className="sch-num">{weekTaskArchive.okCount}</b> / {weekTaskArchive.recentRuns.length} 成功
                    </span>
                  </div>
                  {!activeWeekTask.highFreq && weekTaskArchive.slots.length > 0 && weekTaskArchive.slots.length <= 5 ? (
                    <div className="sch-rel-grid">
                      <span />
                      {WEEKDAY_SHORT.map((w) => <span key={w} className="lb">{w}</span>)}
                      {weekTaskArchive.slots.map((slot) => (
                        <React.Fragment key={slot}>
                          <span className="lb sch-num">{slot.slice(0, 2)}</span>
                          {weekDays.map((day) => {
                            const matched = activeWeekTask.events.find(
                              (e) => e.parts.dateKey === day.key && e.hhmm === slot,
                            )
                            if (!matched) return <span key={day.key} className="sq is-empty" />
                            const tone = STATUS_META[matched.status].tone
                            return (
                              <span
                                key={day.key}
                                className={`sq is-${tone}${day.today ? ' is-today' : ''}`}
                                title={`${day.month}/${day.day} ${slot} · ${STATUS_META[matched.status].label}`}
                              />
                            )
                          })}
                        </React.Fragment>
                      ))}
                    </div>
                  ) : (
                    <div className="sch-w7-grid">
                      {weekDays.map((day) => {
                        const dayEvs = activeWeekTask.events.filter((e) => e.parts.dateKey === day.key)
                        const tone = dayEvs.length === 0
                          ? 'empty'
                          : dayEvs.some((e) => e.status === 'failed')
                            ? 'fail'
                            : dayEvs.some((e) => e.status === 'stopped')
                              ? 'stop'
                              : dayEvs.some((e) => e.status !== 'planned')
                                ? 'ok'
                                : 'plan'
                        return (
                          <div key={day.key} className={`sch-w7-item${day.today ? ' is-cur' : ''}`}>
                            <i className={`is-${tone}`} title={`${day.month}/${day.day} · ${dayEvs.length} 次`} />
                            <span className="sch-num">{day.day}</span>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>

                <div className="sch-ins-blk is-grow">
                  <div className="sch-sec" style={{ marginBottom: 6 }}>
                    <span>最近执行</span>
                    <span>耗时</span>
                  </div>
                  {weekTaskArchive.recentRuns.length === 0 ? (
                    <div className="sch-empty-mini">本周尚无已执行记录</div>
                  ) : (
                    <div className="sch-recent-list">
                      {weekTaskArchive.recentRuns.slice(0, 7).map((ev) => {
                        const isFail = ev.status === 'failed'
                        const detail = runDetailLink(ev.raw.action_id, ev.raw.origin_ref)
                        return (
                          <div key={ev.uid} className={`sch-rr${isFail ? ' is-hot' : ''}`}>
                            <span className="t sch-num">
                              {ev.parts.m}/{ev.parts.d} {ev.hhmm}
                            </span>
                            <span className="m">
                              <span className={`sch-pill is-${STATUS_META[ev.status].tone}`}>
                                {STATUS_META[ev.status].label}
                              </span>
                              {ev.raw.error && <span className="e" title={ev.raw.error}>{ev.raw.error}</span>}
                            </span>
                            <span className="d sch-num">
                              {detail ? (
                                <Link to={detail.to} title={detail.label}>
                                  {fmtShortDuration(ev.raw.duration_ms)}
                                </Link>
                              ) : (
                                fmtShortDuration(ev.raw.duration_ms)
                              )}
                            </span>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>

                <div className="sch-ins-actions">
                  {weekTaskArchive.hasPlanned && (
                    canPauseTask(activeWeekTask.ownerId) ? (
                      <button
                        type="button"
                        className="sch-btn"
                        onClick={() => void pauseTask(activeWeekTask.taskId, activeWeekTask.taskName)}
                      >
                        暂停任务
                      </button>
                    ) : (
                      <span className="sch-perm-hint">
                        <InfoCircleOutlined /> 仅创建人或管理员可暂停
                      </span>
                    )
                  )}
                  <Link className="sch-btn is-pri" to="/apps/scheduled-task">
                    打开定时任务
                  </Link>
                </div>
              </>
            ) : (
              <div className="sch-empty-mini" style={{ margin: 'auto' }}>暂无任务可展示</div>
            )}
          </aside>
        </div>
      ) : (
        /* ==================== 列表视图：瑞士编年时刻表 ==================== */
        <div className="sch-body">
          <section className="sch-panel sch-lv">
            <div className="sch-lv-bar">
              {(
                [
                  ['all', '全部记录', listTabCounts.all],
                  ['abnormal', '仅看异常', listTabCounts.abnormal],
                  ['planned', '待执行', listTabCounts.planned],
                  ['daily', '仅常规任务', null],
                ] as const
              ).map(([tabId, label, count]) => (
                <button
                  key={tabId}
                  type="button"
                  className={`sch-tab${listTab === tabId ? ' is-on' : ''}${tabId === 'abnormal' && (count || 0) > 0 ? ' is-bad' : ''}`}
                  onClick={() => {
                    setListTab(tabId)
                    setSelectedEventUid(null)
                  }}
                >
                  {tabId === 'abnormal' && <i className="sch-dot is-fail" />}
                  {label}
                  {count != null && <span className="cnt sch-num">{count}</span>}
                </button>
              ))}

              <button
                type="button"
                className="sch-fold-toggle"
                role="switch"
                aria-checked={foldHighFreq}
                onClick={() => setFoldHighFreq((v) => !v)}
              >
                <span>高频按任务折叠</span>
                <i className={`sch-sw${foldHighFreq ? ' is-on' : ''}`} />
              </button>
            </div>

            <div className="sch-stream">
              {listDayGroups.length === 0 ? (
                <div className="sch-empty-mini" style={{ padding: 48 }}>所选条件下暂无计划与执行记录</div>
              ) : (
                <>
                  {listFutureDays.length > 0 && (
                    <div className="sch-future-bar">
                      <button
                        type="button"
                        className="sch-future-toggle"
                        onClick={() => setShowFutureDays((v) => !v)}
                      >
                        <i className="sch-dot is-plan" />
                        <span>
                          未来计划 · {listFutureDays[0].parsed.m} 月 {listFutureDays[0].parsed.d} 日
                          {listFutureDays.length > 1
                            ? ` – ${listFutureDays[listFutureDays.length - 1].parsed.m} 月 ${listFutureDays[listFutureDays.length - 1].parsed.d} 日`
                            : ''}
                          {' · '}
                          <b className="sch-num">
                            {listFutureDays.reduce((acc, d) => acc + d.items.length, 0)}
                          </b> 条
                        </span>
                        <span className="act">{showFutureDays ? '收起未来计划 ▴' : '展开未来计划 ▾'}</span>
                      </button>
                    </div>
                  )}
                  {(showFutureDays ? [...listFutureDays, ...listMainDays] : listMainDays).map((day) => {
                  const isExpanded = !!expandedDays[day.dateKey]
                  const showFoldedHistory = !day.isToday && !isExpanded && day.items.length > 5 && listTab === 'all'
                  const rowsToRender = foldHighFreq
                    ? day.dailyItems
                    : day.items
                  const visibleRows = showFoldedHistory
                    ? (() => {
                      const abnormals = rowsToRender.filter((e) => e.status === 'failed' || e.status === 'stopped')
                      const normals = rowsToRender.filter((e) => e.status !== 'failed' && e.status !== 'stopped')
                      const keepNormals = normals.slice(0, Math.max(1, 3 - abnormals.length))
                      return [...abnormals, ...keepNormals].sort((a, b) => b.ts - a.ts)
                    })()
                    : rowsToRender
                  const hiddenDailyCount = Math.max(0, rowsToRender.length - visibleRows.length)

                  const futureRows = day.isToday ? visibleRows.filter((e) => e.status === 'planned') : []
                  const pastRows = day.isToday ? visibleRows.filter((e) => e.status !== 'planned') : visibleRows

                  const renderRow = (ev: EnrichedEvent) => {
                    const tone = STATUS_META[ev.status].tone
                    const isSel = activeListEvent?.uid === ev.uid
                    const meta = resolveTaskMeta(ev)
                    return (
                      <button
                        key={ev.uid}
                        type="button"
                        className={`sch-l-row is-${tone}${isSel ? ' is-sel' : ''}`}
                        onClick={() => setSelectedEventUid(ev.uid)}
                      >
                        <span className="tm sch-num">{ev.hhmm}</span>
                        <span className="info">
                          <b>{ev.raw.task_name}</b>
                          <span className="meta">
                            {ev.raw.owner_name}
                            {meta.scopeSummary ? ` · ${meta.scopeSummary}` : ''}
                          </span>
                          {ev.raw.error && <span className="err-s">· {ev.raw.error}</span>}
                        </span>
                        <span className="dur sch-num">
                          {ev.status === 'planned'
                            ? untilText(ev.iso, nowMs)
                            : fmtDuration(ev.raw.duration_ms) || '—'}
                        </span>
                        <span className="st-col">
                          <span className={`sch-pill is-${tone}`}>{STATUS_META[ev.status].label}</span>
                        </span>
                      </button>
                    )
                  }

                  return (
                    <div key={day.dateKey} className={`sch-day-grp${day.isToday ? ' is-today' : ''}`}>
                      <div className="sch-da">
                        <span className="num-d sch-num">{String(day.parsed.d).padStart(2, '0')}</span>
                        <span className="wd">
                          {day.parsed.weekday}
                          {day.isToday && <em>今天</em>}
                          {day.isYesterday && <span className="yest">· 昨天</span>}
                        </span>
                        <span className="sub sch-num">
                          {day.done > 0 && <>{day.done} 完</>}
                          {day.fail > 0 && <> · <b>{day.fail} 败</b></>}
                          {day.stop > 0 && <> · <i className="st-c">{day.stop} 停止</i></>}
                          {day.plan > 0 && (
                            <>
                              {day.done > 0 ? <br /> : null}
                              {day.plan} 待执行
                            </>
                          )}
                        </span>
                      </div>

                      <div className="sch-l-rows">
                        {day.isToday ? (
                          <>
                            {futureRows.map(renderRow)}
                            <div className="sch-now-div">
                              <span className="sch-now-pill sch-num">{nowHhmm} · 此刻</span>
                              <span className="sch-now-hint">以上待执行 · 以下已执行</span>
                            </div>
                            {pastRows.map(renderRow)}
                          </>
                        ) : (
                          pastRows.map(renderRow)
                        )}

                        {/* 高频按任务折叠带（今天或展开态时逐任务渲染 24h 条带） */}
                        {foldHighFreq && day.hfTaskGroups.length > 0 && !showFoldedHistory && (
                          <div className="sch-hf-box">
                            {day.hfTaskGroups.map((group) => {
                              const hfKey = `${day.dateKey}|${group.taskId}`
                              const isHfOpen = !!expandedHfKeys[hfKey]
                              const doneCnt = group.events.filter((e) => e.status !== 'planned').length
                              const skipCnt = group.events.filter((e) => e.status === 'skipped').length
                              const failCnt = group.events.filter((e) => e.status === 'failed').length
                              return (
                                <React.Fragment key={hfKey}>
                                  <div
                                    className="sch-hf-row"
                                    role="button"
                                    tabIndex={0}
                                    onClick={() => toggleHfExpand(hfKey)}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter' || e.key === ' ') {
                                        e.preventDefault()
                                        toggleHfExpand(hfKey)
                                      }
                                    }}
                                  >
                                    <div className="sch-hf-name">
                                      <b title={group.taskName}>{group.taskName}</b>
                                      <small>{group.ownerName}{group.frequencyLabel ? ` · ${group.frequencyLabel}` : ''}</small>
                                    </div>
                                    {renderHfStrip(group.events, day.isToday, nowMinute, 30)}
                                    <div className="sch-hf-stat sch-num">
                                      <span>
                                        <b>{doneCnt}</b> / {group.events.length}
                                        {failCnt > 0 ? <em className="is-bad"> · {failCnt} 败</em> : null}
                                        {skipCnt > 0 ? ` · ${skipCnt} 跳过` : ''}
                                      </span>
                                      <span className="exp">{isHfOpen ? '收起 ▴' : '展开 ▾'}</span>
                                    </div>
                                  </div>
                                  {isHfOpen && (
                                    <div className="sch-hf-expanded">
                                      {[...group.events].sort((a, b) => b.ts - a.ts).slice(0, 24).map(renderRow)}
                                    </div>
                                  )}
                                </React.Fragment>
                              )
                            })}
                          </div>
                        )}

                        {/* 历史日收口条 */}
                        {showFoldedHistory && (hiddenDailyCount > 0 || (foldHighFreq && day.hfItems.length > 0)) && (
                          <button
                            type="button"
                            className="sch-fold-line"
                            onClick={() => toggleDayExpand(day.dateKey)}
                          >
                            <span>
                              {hiddenDailyCount > 0 && <>其余 <b className="sch-num">{hiddenDailyCount}</b> 条常规记录</>}
                              {hiddenDailyCount > 0 && foldHighFreq && day.hfItems.length > 0 && ' · '}
                              {foldHighFreq && day.hfItems.length > 0 && (
                                <>高频 <b className="sch-num">{day.hfTaskGroups.length}</b> 项（<b className="sch-num">{day.hfItems.length}</b> 次）</>
                              )}
                            </span>
                            <span className="act">展开当日全部 ▾</span>
                          </button>
                        )}
                        {!day.isToday && isExpanded && (
                          <button
                            type="button"
                            className="sch-fold-line"
                            onClick={() => toggleDayExpand(day.dateKey)}
                          >
                            <span>已展示当日全部记录</span>
                            <span className="act">收起 ▴</span>
                          </button>
                        )}
                      </div>
                    </div>
                  )
                })}
                </>
              )}
            </div>

            <div className="sch-panel-foot">
              <div className="sch-legend">
                <span><i className="sch-dot is-ok" />成功</span>
                <span><i className="sch-dot is-fail" />失败</span>
                <span><i className="sch-dot is-stop" />已停止</span>
                <span><i className="sch-dot is-skip" />已跳过</span>
                <span><i className="sch-dot is-plan" />计划中</span>
              </div>
              <span>共 {listDayGroups.length} 天 · {foldHighFreq ? '高频任务已折叠为按日汇总带' : '已平铺全部记录'}</span>
            </div>
          </section>

          {/* 列表视图右侧：单次执行凭单 */}
          <aside className="sch-panel sch-ins">
            {activeListEvent ? (() => {
              const tone = STATUS_META[activeListEvent.status].tone
              const summaryCounts = extractSummaryCounts(activeListEvent.raw.summary)
              const detail = activeListEvent.raw.type === 'run'
                ? runDetailLink(activeListEvent.raw.action_id, activeListEvent.raw.origin_ref)
                : null
              const parsed = parseDateKey(activeListEvent.parts.dateKey)
              return (
                <>
                  <div className="sch-rc-head">
                    <div className="sch-rc-top">
                      <span className={`sch-pill is-${tone}`}>
                        {STATUS_META[activeListEvent.status].label}
                      </span>
                      <span className="sch-rc-id sch-num">
                        {activeListEvent.raw.type === 'planned' ? '定时计划' : '执行记录'}
                      </span>
                    </div>
                    <h2>{activeListEvent.raw.task_name}</h2>
                    <div className="sch-rc-time">
                      <b className={`sch-num is-${tone}`}>{activeListEvent.hhmm}</b>
                      <div className="sub">
                        <strong>
                          {activeListEvent.parts.dateKey === todayKey
                            ? '今天'
                            : `${parsed.m} 月 ${parsed.d} 日`}
                        </strong>
                        <span>{parsed.m} 月 {parsed.d} 日 · {parsed.weekday}</span>
                      </div>
                      {activeListEvent.raw.type === 'run' && activeListEvent.raw.duration_ms != null && (
                        <div className="sch-rc-dur">
                          <span>耗时</span>
                          <b className="sch-num">{fmtCompactDuration(activeListEvent.raw.duration_ms)}</b>
                        </div>
                      )}
                    </div>
                  </div>

                  {summaryCounts && (
                    <div className="sch-k3">
                      <div><b className="sch-num">{summaryCounts.ok}</b><span>完成设备</span></div>
                      <div className={summaryCounts.abnormal > 0 ? 'is-bad' : ''}>
                        <b className="sch-num">{summaryCounts.abnormal}</b><span>异常节点</span>
                      </div>
                      <div><b className="sch-num">{summaryCounts.total}</b><span>巡检范围</span></div>
                    </div>
                  )}

                  {(() => {
                    const meta = resolveTaskMeta(activeListEvent)
                    return (
                  <div className="sch-ins-blk">
                    <div className="sch-kv">
                      <span>执行人</span>
                      <em>
                        {activeListEvent.raw.owner_name}
                        {meta.hasPlanned ? '（创建者，以其权限执行）' : ''}
                      </em>
                      {meta.frequencyLabel && (
                        <>
                          <span>频率</span>
                          <em>{meta.frequencyLabel}</em>
                        </>
                      )}
                      {meta.scopeSummary && (
                        <>
                          <span>范围</span>
                          <em>{meta.scopeSummary}</em>
                        </>
                      )}
                    </div>
                  </div>
                    )
                  })()}

                  {activeListEvent.raw.error && (
                    <div className="sch-ins-blk">
                      <div className="sch-sec">
                        <span>异常备注</span>
                      </div>
                      <div className="sch-err-box">{activeListEvent.raw.error}</div>
                    </div>
                  )}

                  {activeListTask7Days && (
                    <div className="sch-ins-blk is-grow">
                      <div className="sch-sec">
                        <span>该任务近 7 天</span>
                        <span className="sch-num">
                          {activeListTask7Days.executedDays > 0
                            ? `${activeListTask7Days.okDays} / ${activeListTask7Days.executedDays} 成功`
                            : '暂无执行'}
                        </span>
                      </div>
                      <div className="sch-w7-grid">
                        {activeListTask7Days.days.map((d) => (
                          <div key={d.dateKey} className={`sch-w7-item${d.isCurrent ? ' is-cur' : ''}`}>
                            <i className={`is-${d.status}`} title={d.dateKey} />
                            <span className="sch-num">{d.label}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="sch-ins-foot">
                    <div className="sch-acts">
                      {resolveTaskMeta(activeListEvent).hasPlanned && (
                        canPauseTask(activeListEvent.raw.owner_id) ? (
                          <button
                            type="button"
                            className="sch-btn"
                            onClick={() => void pauseTask(activeListEvent.raw.task_id, activeListEvent.raw.task_name)}
                          >
                            暂停任务
                          </button>
                        ) : (
                          <span className="sch-perm-hint">
                            <InfoCircleOutlined /> 仅创建人或管理员可暂停
                          </span>
                        )
                      )}
                      {detail ? (
                        <Link className="sch-btn is-pri" to={detail.to}>
                          {detail.label}
                        </Link>
                      ) : (
                        <Link className="sch-btn is-pri" to="/apps/scheduled-task">
                          打开定时任务
                        </Link>
                      )}
                    </div>
                    {detail && (
                      <Link className="sch-link-go" to="/apps/scheduled-task">
                        打开定时任务管理 →
                      </Link>
                    )}
                  </div>
                </>
              )
            })() : (
              <div className="sch-empty-mini" style={{ margin: 'auto' }}>选择一条记录查看执行凭单</div>
            )}
          </aside>
        </div>
      )}
        </div>
      </main>
    </div>
  )
}
