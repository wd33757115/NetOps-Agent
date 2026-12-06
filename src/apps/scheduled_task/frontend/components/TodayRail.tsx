import { useMemo } from 'react'
import { Tooltip } from 'antd'
import {
  bjParts,
  type ScheduleEvent,
  type ScheduledTaskOverviewStats,
  type ScheduledTaskRunStatus,
} from '../api'
import { WEEKDAYS, untilText } from '../utils'

/** 执行带刻度：已执行为状态 LED，待执行为空心刻度。 */
interface RailMark {
  key: string
  iso: string
  minutes: number
  time: string
  status: ScheduledTaskRunStatus | 'planned'
  name: string
}

/** 密集刻度合并后的组：展示代表性状态与首个时刻，Tooltip 列明细。 */
interface RailGroup {
  key: string
  minutes: number
  time: string
  extra: number
  status: ScheduledTaskRunStatus | 'planned'
  lines: string[]
}

/** 组代表状态取"最需要关注"的一档；混合组中已执行(success)优先于待执行(planned)。 */
const RAIL_STATUS_PRIORITY: (ScheduledTaskRunStatus | 'planned')[] = [
  'failed',
  'dispatched',
  'success',
  'planned',
  'stopped',
  'skipped',
]

const RAIL_TICKS = [0, 3, 6, 9, 12, 15, 18, 21, 24]
const RAIL_HOURS = [0, 6, 12, 18, 24]

const RAIL_STATUS_TEXT: Record<ScheduledTaskRunStatus | 'planned', string> = {
  planned: '计划中',
  dispatched: '执行中',
  success: '成功',
  failed: '失败',
  stopped: '已停止',
  skipped: '已跳过',
}

function railStatusClass(status: ScheduledTaskRunStatus | 'planned'): string {
  return status === 'dispatched' ? 'is-running' : `is-${status}`
}

function railPct(minutes: number): number {
  return Math.min(99.2, Math.max(0.8, (minutes / 1440) * 100))
}

function groupRailMarks(marks: RailMark[]): RailGroup[] {
  const build = (gapPct: number): RailMark[][] => {
    const clusters: RailMark[][] = []
    for (const mark of marks) {
      const last = clusters[clusters.length - 1]
      if (last && railPct(mark.minutes) - railPct(last[0].minutes) < gapPct) last.push(mark)
      else clusters.push([mark])
    }
    return clusters
  }
  // 自适应合并：任何密度下最多 12 组（高频 cron 不再堆叠）
  let gap = 1.2
  let clusters = build(gap)
  while (clusters.length > 12 && gap < 20) {
    gap *= 1.6
    clusters = build(gap)
  }
  return clusters.map((cluster) => {
    const head = cluster[0]
    const status = [...cluster].sort(
      (a, b) => RAIL_STATUS_PRIORITY.indexOf(a.status) - RAIL_STATUS_PRIORITY.indexOf(b.status),
    )[0].status
    const lines = cluster
      .slice(0, 5)
      .map((mark) => `${mark.time} ${mark.name} · ${RAIL_STATUS_TEXT[mark.status]}`)
    if (cluster.length > 5) lines.push(`… 共 ${cluster.length} 次`)
    return {
      key: `grp-${head.key}`,
      minutes: head.minutes,
      time: head.time,
      extra: cluster.length - 1,
      status,
      lines,
    }
  })
}

export interface TodayRailProps {
  events: ScheduleEvent[]
  stats?: ScheduledTaskOverviewStats | null
  nowTick: number
  /** 当前用户身份尚未就绪时不渲染空态，避免首屏闪现"没有计划"。 */
  ownerReady: boolean
  /** 默认在暖调编辑风里由顶部 KPI 账簿承载汇总指标，不重复渲染底栏统计。 */
  showSummaryFooter?: boolean
}

/** 今日执行带：本人的 24h 时间轴——这个应用的本体就是"何时执行"。 */
export default function TodayRail({
  events,
  stats,
  nowTick,
  ownerReady,
  showSummaryFooter = false,
}: TodayRailProps) {
  const marks = useMemo<RailMark[]>(() => {
    // 日历投影会把窗口内全部槽位展开为 planned，已执行槽位会同时返回 run；
    // 同任务同槽位只保留 run（状态灯），避免空心刻度与 LED 重叠。
    const runSlots = new Set(
      events
        .filter((event) => event.type === 'run')
        .map((event) => {
          const parts = bjParts(event.planned_at)
          return parts ? `${event.task_id}-${parts.hh}:${parts.mm}` : ''
        })
        .filter(Boolean),
    )
    const list: RailMark[] = []
    for (const event of events) {
      const parts = bjParts(event.planned_at)
      if (!parts) continue
      const slotKey = `${event.task_id}-${parts.hh}:${parts.mm}`
      if (event.type === 'planned' && runSlots.has(slotKey)) continue
      list.push({
        key: `${event.type}-${event.task_id}-${event.planned_at}`,
        iso: event.planned_at as string,
        minutes: Number(parts.hh) * 60 + Number(parts.mm),
        time: `${parts.hh}:${parts.mm}`,
        status: event.type === 'planned' ? 'planned' : event.status || 'dispatched',
        name: event.task_name,
      })
    }
    return list.sort((a, b) => a.minutes - b.minutes)
  }, [events])

  const today = bjParts(new Date(nowTick).toISOString())
  const weekday = today ? WEEKDAYS[(new Date(today.y, today.m - 1, today.d).getDay() + 6) % 7] : ''
  const nowMinutes = today ? Number(today.hh) * 60 + Number(today.mm) : 0

  const next = marks.find((mark) => mark.status === 'planned' && mark.minutes > nowMinutes)
  const groups = useMemo(() => groupRailMarks(marks), [marks])

  return (
    <section className="schd-rail">
      <div className="schd-rail-head">
        <div className="schd-rail-date">
          今天{today ? ` · ${today.m} 月 ${today.d} 日 ${weekday}` : ''}
        </div>
        <div className="schd-rail-next">
          {next ? (
            <>
              下次执行 <b>{next.time}</b>
              <span>{untilText(next.iso, nowTick)}</span>
            </>
          ) : (
            ownerReady && <span>今天没有待执行的计划</span>
          )}
        </div>
      </div>
      <div className="schd-rail-track">
        <div className="schd-rail-axis" />
        {RAIL_TICKS.map((hour) => (
          <div key={hour} className="schd-rail-tick" style={{ left: `${(hour / 24) * 100}%` }} />
        ))}
        {RAIL_HOURS.map((hour, index) => (
          <div
            key={hour}
            className={`schd-rail-hour${index === 0 ? ' is-first' : ''}${index === RAIL_HOURS.length - 1 ? ' is-last' : ''}`}
            style={{ left: `${(hour / 24) * 100}%` }}
          >
            {String(hour).padStart(2, '0')}
          </div>
        ))}
        {today && (
          <div className="schd-rail-now" style={{ left: `${railPct(nowMinutes)}%` }}>
            <span className="schd-rail-now-label">{today.hh}:{today.mm}</span>
          </div>
        )}
        {groups.map((group, index) => (
          <Tooltip
            key={group.key}
            title={
              <div>
                {group.lines.map((line, lineIndex) => (
                  <div key={lineIndex}>{line}</div>
                ))}
              </div>
            }
          >
            <button
              type="button"
              className={`schd-rail-ev ${railStatusClass(group.status)} ${index % 2 === 0 ? 'is-high' : 'is-low'}`}
              style={{ left: `${railPct(group.minutes)}%` }}
            >
              <span className="t">
                {group.time}
                {group.extra > 0 && <em className="x">+{group.extra}</em>}
              </span>
              <span className="dot" />
            </button>
          </Tooltip>
        ))}
        {ownerReady && marks.length === 0 && <div className="schd-rail-empty">今天没有计划执行</div>}
      </div>
      {showSummaryFooter && stats && (
        <div className="schd-rail-foot">
          <span><b>{stats.enabled_count}</b>启用 / 共 {stats.total_count} 个</span>
          <span><b>{stats.today_planned}</b>今日将执行</span>
          <span>
            <b>{stats.last7_total}</b>近 7 天{stats.success_rate != null ? ` · 成功率 ${stats.success_rate}%` : ''}
          </span>
          <span><b className={stats.last7_failed ? 'is-danger' : ''}>{stats.last7_failed}</b>待处理失败</span>
        </div>
      )}
    </section>
  )
}
