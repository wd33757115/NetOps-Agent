import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Button, Modal, Spin, message } from 'antd'
import {
  CalendarOutlined,
  InfoCircleOutlined,
  LeftOutlined,
  PauseOutlined,
  RightOutlined,
} from '@ant-design/icons'
import { useAuth } from '../context/AuthContext'
import {
  scheduledTaskApi,
  type ScheduleEvent,
} from '../../../../src/apps/scheduled_task/frontend/api'
import './SchedulePage.css'

const WEEKDAY_HEADERS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']

type StatusFilter = 'all' | 'planned' | 'success' | 'failed' | 'stopped'

interface GridCell {
  key: string
  day: number
  dim: boolean
  today: boolean
  events: ScheduleEvent[]
}

const STATUS_META: Record<string, { label: string; className: string }> = {
  planned: { label: '计划中', className: 'evt-plan' },
  dispatched: { label: '运行中', className: 'evt-running' },
  success: { label: '成功', className: 'evt-done' },
  failed: { label: '失败', className: 'evt-fail' },
  stopped: { label: '已停止', className: 'evt-stopped' },
}

/** 北京时区的日历字段：日程的时间轴按北京时间展开。 */
function bjParts(iso: string | null | undefined) {
  if (!iso) return null
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return null
  const formatter = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  const parts = Object.fromEntries(
    formatter.formatToParts(date).map((part) => [part.type, part.value]),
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

function fmtBj(iso: string | null | undefined): string {
  const parts = bjParts(iso)
  if (!parts) return '—'
  return `${parts.m} 月 ${parts.d} 日 ${parts.hh}:${parts.mm}`
}

function fmtDuration(ms: number | null | undefined): string {
  if (ms == null || ms < 0) return ''
  const totalSeconds = Math.round(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return minutes > 0 ? `${minutes} 分 ${String(seconds).padStart(2, '0')} 秒` : `${seconds} 秒`
}

function eventStatus(event: ScheduleEvent): string {
  if (event.type === 'planned') return 'planned'
  return event.status || 'dispatched'
}

export default function SchedulePage() {
  const { user } = useAuth()
  const [mode, setMode] = useState<'month' | 'week' | 'list'>('month')
  const [anchor, setAnchor] = useState(() => new Date())
  const [events, setEvents] = useState<ScheduleEvent[]>([])
  const [loading, setLoading] = useState(true)
  const [selected, setSelected] = useState<ScheduleEvent | null>(null)
  const [ownerFilter, setOwnerFilter] = useState<string>('all')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')

  const visibleWindow = useMemo(() => {
    if (mode === 'week') {
      const day = (anchor.getDay() + 6) % 7
      const start = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() - day)
      const end = new Date(start)
      end.setDate(end.getDate() + 7)
      return {
        start,
        end,
        title: `${start.getMonth() + 1} 月 ${start.getDate()} 日 - ${end.getMonth() + 1} 月 ${end.getDate()} 日`,
      }
    }
    const start = new Date(anchor.getFullYear(), anchor.getMonth(), 1)
    const end = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 1)
    return { start, end, title: `${anchor.getFullYear()} 年 ${anchor.getMonth() + 1} 月` }
  }, [mode, anchor])

  const reload = useCallback(async () => {
    setLoading(true)
    try {
      const calendar = await scheduledTaskApi.calendar(
        visibleWindow.start.toISOString(),
        visibleWindow.end.toISOString(),
      )
      setEvents(calendar.events)
    } finally {
      setLoading(false)
    }
  }, [visibleWindow.start, visibleWindow.end])

  useEffect(() => { void reload() }, [reload])

  const owners = useMemo(
    () => Array.from(new Set(events.map((event) => event.owner_name).filter(Boolean))),
    [events],
  )

  const visibleEvents = useMemo(
    () =>
      events.filter((event) => {
        if (ownerFilter !== 'all' && event.owner_name !== ownerFilter) return false
        if (statusFilter === 'all') return true
        return eventStatus(event) === statusFilter
      }),
    [events, ownerFilter, statusFilter],
  )

  const eventsByDate = useMemo(() => {
    const map = new Map<string, ScheduleEvent[]>()
    for (const event of visibleEvents) {
      const parts = bjParts(event.planned_at)
      if (!parts) continue
      map.set(parts.dateKey, [...(map.get(parts.dateKey) || []), event])
    }
    return map
  }, [visibleEvents])

  const todayKey = useMemo(() => {
    const parts = bjParts(new Date().toISOString())
    return parts ? parts.dateKey : ''
  }, [])

  const cells: GridCell[] = useMemo(() => {
    const start = new Date(visibleWindow.start)
    start.setDate(start.getDate() - ((start.getDay() + 6) % 7))
    const totalDays = mode === 'week' ? 7 : Math.round((new Date(visibleWindow.end).getTime() - start.getTime()) / 86400000)
    const list: GridCell[] = []
    for (let index = 0; index < totalDays; index += 1) {
      const day = new Date(start)
      day.setDate(start.getDate() + index)
      const parts = bjParts(day.toISOString())
      if (!parts) continue
      const key = parts.dateKey
      list.push({
        key,
        day: parts.d,
        dim: mode === 'month' && parts.m !== visibleWindow.start.getMonth() + 1,
        today: key === todayKey,
        events: eventsByDate.get(key) || [],
      })
    }
    return list
  }, [visibleWindow, mode, eventsByDate, todayKey])

  const pausePlanned = async (event: ScheduleEvent) => {
    const ok = await new Promise<boolean>((resolve) => {
      Modal.confirm({
        title: `暂停任务「${event.task_name}」？`,
        content: '暂停后不再自动执行，日程计划实时同步；可回工作台恢复。',
        okText: '暂停任务',
        okButtonProps: { danger: true },
        cancelText: '取消',
        onOk: () => resolve(true),
        onCancel: () => resolve(false),
      })
    })
    if (!ok) return
    await scheduledTaskApi.pause(event.task_id)
    message.success('任务已暂停')
    setSelected(null)
    await reload()
  }

  const grouped = useMemo(() => {
    const map = new Map<string, ScheduleEvent[]>()
    for (const event of visibleEvents) {
      const parts = bjParts(event.planned_at)
      if (!parts) continue
      const key = `${parts.m} 月 ${parts.d} 日`
      map.set(key, [...(map.get(key) || []), event])
    }
    return Array.from(map.entries())
  }, [visibleEvents])

  const shift = (delta: number) => {
    const next = new Date(anchor)
    if (mode === 'week') next.setDate(next.getDate() + delta * 7)
    else next.setMonth(next.getMonth() + delta)
    setAnchor(next)
    setSelected(null)
  }

  const selectedStatus = selected ? eventStatus(selected) : null

  return (
    <div className="schedule-page">
      <header className="schedule-head">
        <div>
          <div className="schedule-eyebrow">PLATFORM SCHEDULE</div>
          <h1>日程</h1>
          <p>平台共享 · 汇总所有用户的定时巡检计划与执行结果，全员可观测</p>
        </div>
      </header>

      <div className="schedule-toolbar">
        <div className="schedule-modes">
          {(
            [
              ['month', '月视图'],
              ['week', '周视图'],
              ['list', '列表'],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              className={mode === value ? 'active' : ''}
              onClick={() => { setMode(value); setSelected(null) }}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="schedule-nav">
          {mode !== 'list' && (
            <>
              <button className="schedule-arrow" onClick={() => shift(-1)} aria-label="上一页">
                <LeftOutlined />
              </button>
              <button
                className="schedule-today-btn"
                onClick={() => { setAnchor(new Date()); setSelected(null) }}
              >
                今天
              </button>
              <button className="schedule-arrow" onClick={() => shift(1)} aria-label="下一页">
                <RightOutlined />
              </button>
            </>
          )}
          <span className="schedule-title">{mode === 'list' ? '全部记录' : visibleWindow.title}</span>
        </div>
        <div className="schedule-filters">
          <select value={ownerFilter} onChange={(event) => setOwnerFilter(event.target.value)} className="schedule-select">
            <option value="all">全部执行人</option>
            {owners.map((name) => (
              <option key={name} value={name}>{name}</option>
            ))}
          </select>
          <select
            value={statusFilter}
            onChange={(event) => setStatusFilter(event.target.value as StatusFilter)}
            className="schedule-select"
          >
            <option value="all">全部状态</option>
            <option value="planned">计划中</option>
            <option value="success">已完成</option>
            <option value="failed">失败</option>
            <option value="stopped">已停止</option>
          </select>
          <div className="schedule-legend">
            <span><i className="dot dot-plan" />计划中</span>
            <span><i className="dot dot-done" />已完成</span>
            <span><i className="dot dot-fail" />失败</span>
            <span><i className="dot dot-stopped" />已停止</span>
          </div>
        </div>
      </div>

      {loading ? (
        <div className="schedule-loading"><Spin /></div>
      ) : mode === 'list' ? (
        <div className="schedule-list">
          {grouped.length === 0 && <p className="schedule-empty">窗口内没有执行记录</p>}
          {grouped.map(([dateLabel, items]) => (
            <section key={dateLabel} className="schedule-list-group">
              <h3>{dateLabel}</h3>
              {items.map((event, index) => {
                const status = eventStatus(event)
                const meta = STATUS_META[status]
                return (
                  <button
                    key={`${event.type}-${event.planned_at}-${index}`}
                    className="schedule-list-row"
                    onClick={() => setSelected(event)}
                  >
                    <span className={`evt ${meta.className} is-static`}>
                      <i className="t">{bjParts(event.planned_at)?.hh}:{bjParts(event.planned_at)?.mm}</i>
                      {event.task_name}
                    </span>
                    <span className="schedule-list-who">{event.owner_name}</span>
                    <span className="schedule-list-scope">{event.scope_summary || ''}</span>
                  </button>
                )
              })}
            </section>
          ))}
        </div>
      ) : (
        <div className="schedule-grid-wrap">
          <div className={`schedule-grid ${mode === 'week' ? 'is-week' : ''}`}>
            <div className="schedule-week-row">
              {WEEKDAY_HEADERS.map((label) => (
                <div key={label}>{label}</div>
              ))}
            </div>
            <div className={`schedule-cells ${mode === 'week' ? 'is-week' : ''}`}>
              {cells.map((cell) => (
                <div
                  key={cell.key}
                  className={`schedule-cell${cell.dim ? ' dim' : ''}${cell.today ? ' today' : ''}`}
                >
                  <span className="schedule-day">{cell.day}</span>
                  {cell.events.slice(0, 3).map((event, index) => {
                    const status = eventStatus(event)
                    const meta = STATUS_META[status]
                    const parts = bjParts(event.planned_at)
                    return (
                      <button
                        key={`${event.type}-${event.planned_at}-${index}`}
                        className={`evt ${meta.className}`}
                        onClick={() => setSelected(event)}
                        title={`${event.task_name} · ${event.owner_name}`}
                      >
                        <i className="t">{parts?.hh}:{parts?.mm}</i>
                        <span className="n">{event.task_name}</span>
                        <span className="who">{event.owner_name}</span>
                      </button>
                    )
                  })}
                  {cell.events.length > 3 && <span className="schedule-more">+{cell.events.length - 3} 更多</span>}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {selected && (
        <aside className="schedule-inspector">
          <div className="schedule-inspector-head">
            <h3>{selected.task_name}</h3>
            <button className="schedule-close" onClick={() => setSelected(null)}>×</button>
          </div>
          <div className="schedule-inspector-body">
            <div className="schedule-meta">
              <span className="k">状态</span>
              <span className={`evt ${STATUS_META[selectedStatus || 'planned'].className} is-static`}>
                {STATUS_META[selectedStatus || 'planned'].label}
              </span>
            </div>
            <div className="schedule-meta">
              <span className="k">执行人</span>
              <span className="v">
                {selected.owner_name}
                {selected.type === 'planned' ? '（任务创建者，以其权限执行）' : ''}
              </span>
            </div>
            <div className="schedule-meta">
              <span className="k">{selected.type === 'planned' ? '计划时间' : '执行时间'}</span>
              <span className="v">{fmtBj(selected.planned_at)}</span>
            </div>
            {selected.type === 'planned' && selected.frequency_label && (
              <div className="schedule-meta">
                <span className="k">执行频率</span>
                <span className="v">{selected.frequency_label}</span>
              </div>
            )}
            {selected.scope_summary && (
              <div className="schedule-meta">
                <span className="k">巡检范围</span>
                <span className="v">{selected.scope_summary}</span>
              </div>
            )}
            {selected.type === 'run' && selected.duration_ms != null && (
              <div className="schedule-meta">
                <span className="k">耗时</span>
                <span className="v">{fmtDuration(selected.duration_ms)}</span>
              </div>
            )}
            {selected.error && (
              <div className="schedule-meta">
                <span className="k">备注</span>
                <span className="v is-error">{selected.error}</span>
              </div>
            )}
          </div>
          <div className="schedule-inspector-actions">
            {selected.type === 'planned' && (
              selected.owner_id === String(user?.id || '') ? (
                <Button icon={<PauseOutlined />} onClick={() => void pausePlanned(selected)}>
                  暂停任务
                </Button>
              ) : (
                <span className="schedule-owner-hint">
                  <InfoCircleOutlined /> 仅任务创建人可暂停
                </span>
              )
            )}
            {selected.type === 'run' && selected.origin_ref && (
              <Link
                className="schedule-batch-link"
                to={`/apps/inspection?patrol_batch_id=${selected.origin_ref}&patrol_view=online`}
              >
                查看批次报告
              </Link>
            )}
            <Link className="schedule-batch-link" to="/apps/scheduled-task">
              <CalendarOutlined /> 打开定时任务
            </Link>
          </div>
        </aside>
      )}
    </div>
  )
}

export { fmtBj, fmtDuration }
