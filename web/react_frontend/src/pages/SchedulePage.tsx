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
  bjParts,
  scheduledTaskApi,
  type ScheduleEvent,
} from '../../../../src/apps/scheduled_task/frontend/api'
import { runDetailLink } from '../../../../src/apps/scheduled_task/frontend/utils'
import './SchedulePage.css'

const WEEKDAY_HEADERS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']

type StatusFilter = 'all' | 'planned' | 'success' | 'failed' | 'stopped' | 'skipped'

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
  skipped: { label: '已跳过', className: 'evt-skip' },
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

/** 日期组头：“M 月 D 日 · 周X”（dateKey 为北京时间 YYYY-MM-DD）。 */
function dayLabel(dateKey: string): string {
  const [y, m, d] = dateKey.split('-').map(Number)
  const weekday = WEEKDAY_HEADERS[(new Date(y, m - 1, d).getDay() + 6) % 7] ?? ''
  return `${m} 月 ${d} 日 · ${weekday}`
}

export default function SchedulePage() {
  const { user } = useAuth()
  const [mode, setMode] = useState<'month' | 'week' | 'list'>('month')
  const [anchor, setAnchor] = useState(() => new Date())
  const [events, setEvents] = useState<ScheduleEvent[]>([])
  const [truncated, setTruncated] = useState(false)
  const [loading, setLoading] = useState(true)
  const [selected, setSelected] = useState<ScheduleEvent | null>(null)
  const [ownerFilter, setOwnerFilter] = useState<string>('all')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  // 执行人选项累积自历次响应，避免按属主过滤后下拉只剩当前选中的人。
  const [ownerDirectory, setOwnerDirectory] = useState<Map<string, string>>(new Map())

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
      // 选中具体执行人时让后端只展开该属主的计划，避免高频 cron 全量展开。
      const calendar = await scheduledTaskApi.calendar(
        visibleWindow.start.toISOString(),
        visibleWindow.end.toISOString(),
        ownerFilter === 'all' ? undefined : ownerFilter,
      )
      setEvents(calendar.events)
      setTruncated(calendar.truncated)
      setOwnerDirectory((previous) => {
        const next = new Map(previous)
        for (const event of calendar.events) {
          if (event.owner_id && event.owner_name) next.set(event.owner_id, event.owner_name)
        }
        return next
      })
    } finally {
      setLoading(false)
    }
  }, [visibleWindow.start, visibleWindow.end, ownerFilter])

  useEffect(() => { void reload() }, [reload])

  const owners = useMemo(
    () => Array.from(ownerDirectory.entries()).map(([id, name]) => ({ id, name })),
    [ownerDirectory],
  )

  const visibleEvents = useMemo(
    () =>
      events.filter((event) => {
        if (statusFilter === 'all') return true
        return eventStatus(event) === statusFilter
      }),
    [events, statusFilter],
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
      map.set(parts.dateKey, [...(map.get(parts.dateKey) || []), event])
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
  const selectedParts = selected ? bjParts(selected.planned_at) : null

  return (
    <div className="schedule-page">
      <header className="schedule-head">
        <div>
          <h1>日程</h1>
          <p>
            平台共享 · 汇总所有用户的定时任务计划与执行结果，全员可观测
            <span className="schedule-tz-note">时间为北京时间（UTC+8）</span>
          </p>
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
            {owners.map((owner) => (
              <option key={owner.id} value={owner.id}>{owner.name}</option>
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
            <option value="skipped">已跳过</option>
          </select>
          <div className="schedule-legend">
            <span><i className="dot dot-plan" />计划中</span>
            <span><i className="dot dot-done" />已完成</span>
            <span><i className="dot dot-fail" />失败</span>
            <span><i className="dot dot-stopped" />已停止</span>
            <span><i className="dot dot-skipped" />已跳过</span>
          </div>
        </div>
      </div>

      {truncated && !loading && (
        <div className="schedule-truncated">
          本窗口事件超过 2000 条，仅显示其中一部分；可按执行人或状态筛选缩小范围。
        </div>
      )}

      {loading ? (
        <div className="schedule-loading"><Spin /></div>
      ) : mode === 'list' ? (
        <div className="schedule-list">
          {grouped.length === 0 && <p className="schedule-empty">所选窗口内暂无计划与执行记录</p>}
          {grouped.map(([dateKey, items]) => (
            <section key={dateKey} className="schedule-list-group">
              <h3>
                {dateKey === todayKey && <span className="is-today-flag">今天</span>}
                {dayLabel(dateKey)}
              </h3>
              {items.map((event, index) => {
                const status = eventStatus(event)
                const meta = STATUS_META[status]
                const parts = bjParts(event.planned_at)
                return (
                  <button
                    key={`${event.type}-${event.planned_at}-${index}`}
                    className="schedule-tt-row"
                    onClick={() => setSelected(event)}
                  >
                    <span className="schedule-tt-time">{parts?.hh}:{parts?.mm}</span>
                    <span className="schedule-tt-main">
                      <span className="schedule-tt-name">{event.task_name}</span>
                      <span className="schedule-tt-sub">
                        <span className="schedule-tt-who">{event.owner_name}</span>
                        {event.scope_summary && <span className="schedule-tt-scope">{event.scope_summary}</span>}
                        {event.type === 'run' && event.duration_ms != null && (
                          <span>{fmtDuration(event.duration_ms)}</span>
                        )}
                      </span>
                    </span>
                    <span className={`evt ${meta.className} is-static`}>{meta.label}</span>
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
              <span className="v schedule-inspector-fire">
                <b>{selectedParts ? `${selectedParts.hh}:${selectedParts.mm}` : '—'}</b>
                {selectedParts && <i>{selectedParts.m} 月 {selectedParts.d} 日</i>}
              </span>
            </div>
            {selected.type === 'planned' && selected.frequency_label && (
              <div className="schedule-meta">
                <span className="k">执行频率</span>
                <span className="v">{selected.frequency_label}</span>
              </div>
            )}
            {selected.scope_summary && (
              <div className="schedule-meta">
                <span className="k">执行范围</span>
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
              selected.owner_id === String(user?.id || '') || user?.role === 'admin' ? (
                <Button icon={<PauseOutlined />} onClick={() => void pausePlanned(selected)}>
                  暂停任务
                </Button>
              ) : (
                <span className="schedule-owner-hint">
                  <InfoCircleOutlined /> 仅任务创建人或管理员可暂停
                </span>
              )
            )}
            {selected.type === 'run' && (() => {
              const detail = runDetailLink(selected.action_id, selected.origin_ref)
              return detail ? (
                <Link className="schedule-batch-link" to={detail.to}>
                  {detail.label}
                </Link>
              ) : null
            })()}
            <Link className="schedule-batch-link" to="/apps/scheduled-task">
              <CalendarOutlined /> 打开定时任务
            </Link>
          </div>
        </aside>
      )}
    </div>
  )
}
