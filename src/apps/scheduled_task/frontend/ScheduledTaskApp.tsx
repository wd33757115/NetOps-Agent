import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  Alert,
  Button,
  Dropdown,
  Input,
  Modal,
  Switch,
  Table,
  Tag,
  Tooltip,
  message,
} from 'antd'
import type { ColumnsType } from 'antd/es/table'
import type { ApiError } from '@netops/config/api'
import {
  AppstoreOutlined,
  CalendarOutlined,
  ClockCircleOutlined,
  DeleteOutlined,
  HistoryOutlined,
  LeftOutlined,
  PlusOutlined,
  ThunderboltOutlined,
  UnorderedListOutlined,
} from '@ant-design/icons'
import { useAuth } from '@netops/context/AuthContext'
import {
  fmtBj,
  scheduledTaskApi,
  type ScheduleEvent,
  type ScheduledActionInfo,
  type ScheduledTask,
  type ScheduledTaskOverviewStats,
  type ScheduledTaskRun,
  type SchedulerHealth,
  type TaskAuditEntry,
  type TaskDefinition,
} from './api'
import {
  CONCURRENCY_TAGS,
  MISFIRE_TAGS,
  RUN_BADGES,
  fireTime,
  fmtDuration,
  runDetailLink,
  secondsAgoText,
  untilText,
} from './utils'
import TodayRail from './components/TodayRail'
import DefinitionDetail from './components/DefinitionDetail'
import TaskDrawer from './components/TaskDrawer'
import RunsDrawer from './components/RunsDrawer'
import './scheduledTask.css'

interface DrawerState {
  open: boolean
  editing: ScheduledTask | null
  initialActionId: string
}

export default function ScheduledTaskApp() {
  const { user } = useAuth()
  const isAdmin = user?.role === 'admin'
  const [view, setView] = useState<'tasks' | 'runs' | 'definitions'>('tasks')
  const [tasks, setTasks] = useState<ScheduledTask[]>([])
  const [stats, setStats] = useState<ScheduledTaskOverviewStats | null>(null)
  const [runs, setRuns] = useState<ScheduledTaskRun[]>([])
  const [todayEvents, setTodayEvents] = useState<ScheduleEvent[]>([])
  const [definitions, setDefinitions] = useState<TaskDefinition[]>([])
  const [definitionsLoading, setDefinitionsLoading] = useState(true)
  const [defSearch, setDefSearch] = useState('')
  const [loading, setLoading] = useState(false)
  const [search, setSearch] = useState('')
  const [scope, setScope] = useState<'mine' | 'all'>('mine')
  const [filter, setFilter] = useState<'all' | 'enabled' | 'paused'>('all')
  const [drawer, setDrawer] = useState<DrawerState>({ open: false, editing: null, initialActionId: '' })
  const [runsDrawerTask, setRunsDrawerTask] = useState<ScheduledTask | null>(null)
  const [drawerRuns, setDrawerRuns] = useState<ScheduledTaskRun[]>([])
  const [auditEntries, setAuditEntries] = useState<TaskAuditEntry[]>([])
  const [auditLoading, setAuditLoading] = useState(false)
  const [actions, setActions] = useState<ScheduledActionInfo[]>([])
  const [health, setHealth] = useState<SchedulerHealth | null>(null)
  const [nowTick, setNowTick] = useState(() => Date.now())

  /** 今日执行带数据：calendar 投影（planned+run 混排）只展开本人的今日事件。 */
  const loadToday = useCallback(async () => {
    const ownerId = String(user?.id ?? '')
    if (!ownerId) {
      setTodayEvents([])
      return
    }
    const start = new Date()
    start.setHours(0, 0, 0, 0)
    const end = new Date(start)
    end.setDate(end.getDate() + 1)
    try {
      const calendar = await scheduledTaskApi.calendar(start.toISOString(), end.toISOString(), ownerId)
      setTodayEvents(calendar.events)
    } catch {
      setTodayEvents([])
    }
  }, [user?.id])

  const reload = useCallback(async () => {
    setLoading(true)
    try {
      // scope=mine 时 overview 已包含本人任务列表，避免重复查 list_tasks
      const [overview, allTasks, myRuns] = await Promise.all([
        scheduledTaskApi.overview(),
        scope === 'all' ? scheduledTaskApi.tasks('all') : Promise.resolve(null),
        scheduledTaskApi.myRuns(50),
      ])
      setStats(overview.stats)
      setTasks(allTasks ?? overview.tasks)
      setRuns(myRuns)
      if (scope === 'mine') await loadToday()
    } finally {
      setLoading(false)
    }
  }, [scope, loadToday])

  useEffect(() => { void reload() }, [reload])
  useEffect(() => {
    scheduledTaskApi.actions()
      .then((items) => setActions(items))
      .catch(() => setActions([]))
  }, [])
  /** 任务定义注册表：只读，挂载即拉取；接口暂不可用时静默降级为空态。 */
  useEffect(() => {
    setDefinitionsLoading(true)
    scheduledTaskApi.definitions()
      .then((items) => setDefinitions(items))
      .catch(() => setDefinitions([]))
      .finally(() => setDefinitionsLoading(false))
  }, [])

  /** 调度器心跳：挂载即拉取，之后每 60 秒轮询；接口不可用时静默降级。 */
  useEffect(() => {
    let cancelled = false
    const loadHealth = async () => {
      try {
        const data = await scheduledTaskApi.health()
        if (!cancelled) setHealth(data)
      } catch {
        if (!cancelled) setHealth(null)
      }
    }
    void loadHealth()
    const timer = window.setInterval(() => void loadHealth(), 60000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [])
  /** 相对时间（"xx 秒前"）每 15 秒重算一次，保证横幅及时出现/消失。 */
  useEffect(() => {
    const timer = window.setInterval(() => setNowTick(Date.now()), 15000)
    return () => window.clearInterval(timer)
  }, [])
  /** 今日执行带每 5 分钟自刷新（run 结算由 sync_runs 每 60 秒落库）。 */
  useEffect(() => {
    const timer = window.setInterval(() => { if (scope === 'mine') void loadToday() }, 300000)
    return () => window.clearInterval(timer)
  }, [scope, loadToday])

  const heartbeat = useMemo(() => {
    if (!health) return null
    const stamps = [health.last_dispatch_at, health.last_sync_at].filter(
      (value): value is string => Boolean(value),
    )
    if (stamps.length === 0) {
      return { stale: true, secondsAgo: null as number | null, hasStamp: false }
    }
    const lastMs = Math.max(...stamps.map((value) => new Date(value).getTime()))
    const secondsAgo = Math.max(0, Math.round((nowTick - lastMs) / 1000))
    return { stale: secondsAgo > 90, secondsAgo, hasStamp: true }
  }, [health, nowTick])

  const heartbeatAlert = heartbeat?.stale
    ? heartbeat.hasStamp && heartbeat.secondsAgo != null
      ? `调度器心跳异常（最后活跃 ${secondsAgoText(heartbeat.secondsAgo)}）— 任务可能不会按时触发`
      : '调度器心跳异常（暂无心跳记录）— 任务可能不会按时触发'
    : null

  const heartbeatText = !heartbeat
    ? '—'
    : heartbeat.hasStamp && heartbeat.secondsAgo != null
      ? secondsAgoText(heartbeat.secondsAgo)
      : '暂无记录'

  const actionNameMap = useMemo(
    () => new Map(actions.map((item) => [item.full_id, item.name])),
    [actions],
  )

  /** 管理员代操作（操作他人任务）时，确认弹窗需注明记入审计。 */
  const proxyNote = useCallback(
    (task: ScheduledTask): string =>
      isAdmin && task.owner_id !== String(user?.id ?? '') ? '管理员代操作将记入审计。' : '',
    [isAdmin, user?.id],
  )

  const openCreate = () => {
    setDrawer({ open: true, editing: null, initialActionId: actions[0]?.full_id || '' })
  }

  /** 任务定义行快捷入口：预选该动作并打开新建抽屉。 */
  const openCreateForDefinition = (definition: TaskDefinition) => {
    setDrawer({ open: true, editing: null, initialActionId: definition.full_id })
  }

  const openEdit = (task: ScheduledTask) => {
    setDrawer({ open: true, editing: task, initialActionId: task.action_id })
  }

  /** 唯一启停开关：同步作业与主计划状态，消除双开关割裂。 */
  const toggleEnabled = async (task: ScheduledTask, enabled: boolean) => {
    if (proxyNote(task)) {
      const ok = await new Promise<boolean>((resolve) => {
        Modal.confirm({
          title: `${enabled ? '恢复' : '暂停'}任务「${task.name}」？`,
          content: `该任务由 ${task.owner_name} 创建；管理员代操作将记入审计。`,
          okText: enabled ? '恢复任务' : '暂停任务',
          okButtonProps: enabled ? undefined : { danger: true },
          cancelText: '取消',
          onOk: () => resolve(true),
          onCancel: () => resolve(false),
        })
      })
      if (!ok) return
    }
    const main = task.schedules?.[0]
    if (enabled) {
      if (!task.enabled) await scheduledTaskApi.resume(task.id)
      if (main && !main.enabled) await scheduledTaskApi.updateSchedule(main.id, { enabled: true })
    } else if (task.enabled) {
      await scheduledTaskApi.pause(task.id)
    }
    message.success(enabled ? '任务已恢复' : '任务已暂停')
    await reload()
  }

  const removeTask = async (task: ScheduledTask) => {
    await scheduledTaskApi.remove(task.id)
    message.success('任务已删除')
    await reload()
  }

  /** 手动触发一次执行；409 = 上次执行尚未完成（并发策略拦截）。 */
  const triggerTask = async (task: ScheduledTask) => {
    try {
      await scheduledTaskApi.trigger(task.id)
      message.success('已触发手动执行，结果稍后可在执行历史中查看')
      await reload()
      if (runsDrawerTask?.id === task.id) {
        setDrawerRuns(await scheduledTaskApi.runs(task.id, 50))
      }
    } catch (error) {
      const status = (error as ApiError).status
      if (status === 409) {
        message.warning('上次执行尚未完成，请等待其结束后再手动触发')
      } else if (status !== 401 && status !== 403 && !(status && status >= 500)) {
        message.error((error as ApiError).message || '手动触发失败')
      }
    }
  }

  const openRuns = async (task: ScheduledTask) => {
    setRunsDrawerTask(task)
    setDrawerRuns([])
    setAuditEntries([])
    setAuditLoading(true)
    try {
      const [runItems, auditItems] = await Promise.all([
        scheduledTaskApi.runs(task.id, 50),
        scheduledTaskApi.audit(task.id).catch(() => [] as TaskAuditEntry[]),
      ])
      setDrawerRuns(runItems)
      setAuditEntries(auditItems)
    } finally {
      setAuditLoading(false)
    }
  }

  const filteredTasks = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    return tasks.filter((task) => {
      const isActive = task.enabled && (task.schedules?.[0]?.enabled ?? true)
      if (filter === 'enabled' && !isActive) return false
      if (filter === 'paused' && isActive) return false
      if (!keyword) return true
      return (
        task.name.toLowerCase().includes(keyword) ||
        task.scope_summary.toLowerCase().includes(keyword) ||
        (actionNameMap.get(task.action_id) || task.action_id).toLowerCase().includes(keyword)
      )
    })
  }, [tasks, search, filter, actionNameMap])

  const filteredDefinitions = useMemo(() => {
    const keyword = defSearch.trim().toLowerCase()
    if (!keyword) return definitions
    return definitions.filter(
      (definition) =>
        definition.name.toLowerCase().includes(keyword) ||
        definition.full_id.toLowerCase().includes(keyword) ||
        definition.app_id.toLowerCase().includes(keyword),
    )
  }, [definitions, defSearch])

  const columns: ColumnsType<ScheduledTask> = [
    {
      title: '任务名称',
      width: '27%',
      render: (_, task) => {
        const actionLabel = actionNameMap.get(task.action_id) || task.action_id
        return (
          <div>
            <div className="schd-cell-main">{task.name}</div>
            <div className="schd-cell-sub">
              {actionLabel}
              {task.scope_summary ? ` · ${task.scope_summary}` : ''}
              {` · 执行人 ${task.owner_name}`}
            </div>
            {task.paused_reason && (
              <div className="schd-paused-row">
                <Tooltip title={task.paused_reason}>
                  <Tag color="warning" className="schd-paused-tag">自动暂停</Tag>
                </Tooltip>
                {task.paused_reason.includes('版本') && (
                  <Button type="link" size="small" className="schd-migrate-btn" onClick={() => openEdit(task)}>
                    重新保存以迁移
                  </Button>
                )}
              </div>
            )}
            {task.consecutive_failures > 0 && (
              <Tooltip title="请检查任务参数与执行环境">
                <div className="schd-fail-note">连续失败 {task.consecutive_failures} 次</div>
              </Tooltip>
            )}
          </div>
        )
      },
    },
    {
      title: '调度规则与策略',
      width: '21%',
      render: (_, task) => {
        const main = task.schedules?.[0]
        const misfire = main ? MISFIRE_TAGS[main.misfire_policy] : undefined
        const concurrency = CONCURRENCY_TAGS[task.concurrency_policy]
        return (
          <div>
            <div>{main?.frequency_label || '—'}</div>
            {main?.cron_effective && (
              <div className="schd-cell-sub schd-mono">
                {main.cron_effective}
                {main.timezone && main.timezone !== 'Asia/Shanghai' ? ` · ${main.timezone}` : ''}
              </div>
            )}
            <div className="schd-policy-tags">
              {misfire && <Tag color={misfire.color}>{misfire.label}</Tag>}
              {concurrency && <Tag color={concurrency.color}>{concurrency.label}</Tag>}
            </div>
          </div>
        )
      },
    },
    {
      title: '下次执行',
      width: '15%',
      render: (_, task) => {
        const main = task.schedules?.[0]
        if (!task.enabled || (main && !main.enabled)) return <span className="schd-dim">已暂停</span>
        const fire = fireTime(main?.next_fire_at)
        if (!fire) return <span className="schd-dim">待排期</span>
        return (
          <div className="schd-fire">
            <div className="schd-time-big">{fire.time}</div>
            <div className="schd-fire-sub">{fire.date} · {untilText(main?.next_fire_at, nowTick)}</div>
          </div>
        )
      },
    },
    {
      title: '上次执行',
      width: '20%',
      render: (_, task) => {
        const run = task.last_run
        if (!run) return <span className="schd-dim">尚未执行</span>
        const badge = RUN_BADGES[run.status]
        const fire = fireTime(run.planned_at)
        return (
          <div className="schd-fire">
            <div className="schd-fire-main">
              <span className="schd-time-big">{fire?.time ?? '—'}</span>
              <span className={`schd-badge ${badge.className}`}>
                {badge.text}{run.duration_ms ? ` · ${fmtDuration(run.duration_ms)}` : ''}
              </span>
            </div>
            <div className="schd-fire-sub">{fire?.date}</div>
          </div>
        )
      },
    },
    {
      title: '状态',
      width: '8%',
      render: (_, task) => {
        const isActive = task.enabled && (task.schedules?.[0]?.enabled ?? true)
        return <Switch checked={isActive} onChange={(checked) => void toggleEnabled(task, checked)} />
      },
    },
    {
      title: '操作',
      width: '9%',
      align: 'right',
      render: (_, task) => (
        <span className="schd-row-actions">
          <Button type="text" size="small" onClick={() => openEdit(task)}>编辑</Button>
          <Dropdown
            menu={{
              items: [
                {
                  key: 'trigger',
                  icon: <ThunderboltOutlined />,
                  label: '立即执行',
                  onClick: () =>
                    Modal.confirm({
                      title: `立即执行「${task.name}」？`,
                      content: `将按当前参数立即发起一次手动执行，不影响原定计划。${proxyNote(task)}`,
                      okText: '立即执行',
                      cancelText: '取消',
                      onOk: () => void triggerTask(task),
                    }),
                },
                {
                  key: 'runs',
                  icon: <HistoryOutlined />,
                  label: '执行历史',
                  onClick: () => void openRuns(task),
                },
                { type: 'divider' as const },
                {
                  key: 'delete',
                  icon: <DeleteOutlined />,
                  label: '删除',
                  danger: true,
                  onClick: () =>
                    Modal.confirm({
                      title: `删除任务「${task.name}」？`,
                      content: `删除后不再自动执行；日程上的历史执行记录保留。${proxyNote(task)}`,
                      okText: '删除',
                      okButtonProps: { danger: true },
                      cancelText: '取消',
                      onOk: () => void removeTask(task),
                    }),
                },
              ],
            }}
          >
            <Button type="text" size="small">···</Button>
          </Dropdown>
        </span>
      ),
    },
  ]

  const definitionColumns: ColumnsType<TaskDefinition> = [
    {
      title: '任务类型',
      width: 230,
      render: (_, definition) => (
        <div>
          <div className="schd-cell-main">{definition.name}</div>
          <div className="schd-cell-sub schd-mono">{definition.full_id}</div>
        </div>
      ),
    },
    {
      title: '所属应用',
      width: 112,
      render: (_, definition) => <code className="schd-inline-code">{definition.app_id}</code>,
    },
    {
      title: '版本',
      width: 88,
      render: (_, definition) => (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span className="schd-version-pill">v{definition.version}</span>
          {definition.version_mismatch && (
            <Tooltip title="存在使用旧版本契约的存量任务，需重新保存迁移">
              <Tag color="warning" style={{ marginInlineEnd: 0 }}>待迁移</Tag>
            </Tooltip>
          )}
        </span>
      ),
    },
    {
      title: '引用任务数',
      width: 96,
      render: (_, definition) =>
        definition.reference_count > 0 ? (
          <span className="schd-num">{definition.reference_count}</span>
        ) : (
          <span className="schd-dim">未引用</span>
        ),
    },
    {
      title: '描述',
      ellipsis: true,
      render: (_, definition) => (
        <span className="schd-def-desc" title={definition.description || undefined}>
          {definition.description || '—'}
        </span>
      ),
    },
    {
      title: '操作',
      width: 96,
      align: 'right',
      render: (_, definition) => (
        <Button
          size="small"
          type="link"
          onClick={(event) => {
            event.stopPropagation()
            openCreateForDefinition(definition)
          }}
        >
          去创建
        </Button>
      ),
    },
  ]

  const runColumns: ColumnsType<ScheduledTaskRun> = [
    {
      title: '计划时间',
      width: '18%',
      render: (_, run) => {
        const fire = fireTime(run.planned_at)
        return (
          <div className="schd-fire">
            <div className="schd-fire-main">
              <span className="schd-time-big">{fire?.time ?? '—'}</span>
              {run.trigger_type === 'manual' && <span className="schd-run-trigger">手动</span>}
            </div>
            <div className="schd-fire-sub">{fire?.date}</div>
          </div>
        )
      },
    },
    { title: '任务', width: '26%', render: (_, run) => run.task_name },
    {
      title: '结果',
      width: '30%',
      render: (_, run) => {
        const badge = RUN_BADGES[run.status]
        return (
          <span>
            <span className={`schd-badge ${badge.className}`}>{badge.text}</span>
            {run.duration_ms != null && <span className="schd-dim"> {fmtDuration(run.duration_ms)}</span>}
            {run.error && <div className="schd-cell-sub">{run.error}</div>}
          </span>
        )
      },
    },
    {
      title: '执行详情',
      width: '24%',
      render: (_, run) => {
        const detail = runDetailLink(run.action_id, run.origin_ref)
        if (detail) {
          return (
            <Link className="schd-report-link" to={detail.to}>
              {detail.label}
            </Link>
          )
        }
        return run.origin_ref ? (
          <code className="schd-inline-code">{run.origin_ref}</code>
        ) : (
          <span className="schd-dim">—</span>
        )
      },
    },
  ]

  return (
    <div className="schd-app">
      <header className="schd-toolbar">
        <div className="schd-breadcrumb">
          <Link className="schd-back" to="/workbench"><LeftOutlined /> 工作台</Link>
          <span className="schd-divider">/</span>
          <span className="schd-toolbar-title schd-title">定时任务</span>
        </div>
        <div className="schd-toolbar-right">
          <span className="schd-account" title={user?.username}>
            {(user?.username || 'U').slice(0, 1).toUpperCase()}
          </span>
        </div>
      </header>

      {heartbeatAlert && (
        <div className="schd-alert-banner">
          <Alert type="warning" showIcon message={heartbeatAlert} />
        </div>
      )}

      <div className="schd-window">
        <aside className="schd-sidebar">
          <div className="schd-product">
            <span className="schd-product-icon is-clock"><ClockCircleOutlined /></span>
            <strong>定时任务</strong>
          </div>
          <div className="schd-nav-label">自动化调度</div>
          <nav className="schd-nav">
            <button className={view === 'tasks' ? 'active' : ''} onClick={() => setView('tasks')}>
              <UnorderedListOutlined />
              <div>
                <strong>{scope === 'all' ? '全部任务' : '定时任务'}</strong>
                <small>
                  {scope === 'all'
                    ? `${tasks.length} 个任务 · 管理员视图`
                    : stats
                      ? `${stats.total_count} 个任务 · ${stats.enabled_count} 个启用中`
                      : '加载中…'}
                </small>
              </div>
            </button>
            <button className={view === 'runs' ? 'active' : ''} onClick={() => setView('runs')}>
              <HistoryOutlined />
              <div>
                <strong>执行历史</strong>
                <small>最近 {runs.length} 次执行</small>
              </div>
            </button>
            <button className={view === 'definitions' ? 'active' : ''} onClick={() => setView('definitions')}>
              <AppstoreOutlined />
              <div>
                <strong>任务定义</strong>
                <small>可用类型 · {definitions.length} 种</small>
              </div>
            </button>
          </nav>
          <div className="schd-sidebar-bottom">
            <div className={`schd-side-note${heartbeat?.stale ? ' is-stale' : ''}`}>
              <span className={`schd-heart-led${heartbeat?.stale ? ' is-stale' : ''}`} />
              <span>
                最后心跳：<b>{heartbeatText}</b>
              </span>
            </div>
            <div className="schd-side-note">
              <CalendarOutlined />
              <span>
                启用中的任务自动汇总到聊天左侧<b>「日程」</b>，执行时间线全员可见；此处暂停 / 恢复实时同步。
              </span>
            </div>
          </div>
        </aside>

        <main className="schd-main">
          {view === 'tasks' ? (
            <>
              <div className="schd-heading">
                <div>
                  <h1>{scope === 'all' ? '全部定时任务' : '定时任务'}</h1>
                  <p>
                    {scope === 'all'
                      ? '管理员视图 · 全部用户的定时任务与调度规则，可代为编辑 / 暂停 / 删除，操作将记入审计'
                      : '统一管理你的自动化定时任务与调度策略 · 仅本人可管理，执行时间线已向全员公开'}
                  </p>
                </div>
                <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
                  新建任务
                </Button>
              </div>
              {scope === 'mine' && (
                <TodayRail events={todayEvents} stats={stats} nowTick={nowTick} ownerReady={user?.id != null} />
              )}
              <div className="schd-table-tools">
                <div className="schd-tools-left">
                  <Input
                    className="schd-search"
                    placeholder="搜索任务名称 / 类型 / 范围…"
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    allowClear
                  />
                  {isAdmin && (
                    <div className="schd-modes" aria-label="任务范围">
                      {([['mine', '我的任务'], ['all', '全部任务']] as const).map(([value, label]) => (
                        <button key={value} className={scope === value ? 'active' : ''} onClick={() => setScope(value)}>
                          {label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <div className="schd-tools-right">
                  <span className="schd-tz-note">时间为北京时间（UTC+8）</span>
                  <div className="schd-modes">
                    {([['all', '全部'], ['enabled', '启用中'], ['paused', '已暂停']] as const).map(
                      ([value, label]) => (
                        <button
                          key={value}
                          className={filter === value ? 'active' : ''}
                          onClick={() => setFilter(value)}
                        >
                          {label}
                        </button>
                      ),
                    )}
                  </div>
                </div>
              </div>
              <div className="schd-card">
                <Table
                  rowKey="id"
                  size="middle"
                  loading={loading}
                  columns={columns}
                  dataSource={filteredTasks}
                  pagination={false}
                  locale={{ emptyText: '还没有定时任务；点右上角「新建任务」创建第一个自动化任务' }}
                />
              </div>
              <div className="schd-hint">
                <CalendarOutlined />
                任务启用后，其执行计划自动汇总到聊天左侧导航的「日程」，全员可见；此处暂停 / 恢复会实时同步到日程。
              </div>
            </>
          ) : view === 'runs' ? (
            <>
              <div className="schd-heading">
                <div>
                  <h1>执行历史</h1>
                  <p>你的定时任务全部执行记录 · 支持跳转至对应应用的执行详情 · 时间为北京时间（UTC+8）</p>
                </div>
              </div>
              <div className="schd-card">
                <Table
                  rowKey="id"
                  size="middle"
                  loading={loading}
                  columns={runColumns}
                  dataSource={runs}
                  pagination={{ pageSize: 12, hideOnSinglePage: true }}
                />
              </div>
            </>
          ) : (
            <>
              <div className="schd-heading">
                <div>
                  <h1>任务定义</h1>
                  <p>
                    平台支持的可调度任务类型 · 由各应用注册声明，点行可展开查看可配置参数与契约详情
                  </p>
                </div>
              </div>
              <div className="schd-table-tools">
                <div className="schd-tools-left">
                  <Input
                    className="schd-search"
                    placeholder="搜索任务类型 / full_id / 所属应用…"
                    value={defSearch}
                    onChange={(event) => setDefSearch(event.target.value)}
                    allowClear
                  />
                </div>
                <div className="schd-tools-right">
                  <span className="schd-dim">共 {filteredDefinitions.length} 种类型</span>
                </div>
              </div>
              <div className="schd-card">
                <Table
                  rowKey="full_id"
                  size="middle"
                  tableLayout="fixed"
                  loading={definitionsLoading}
                  columns={definitionColumns}
                  dataSource={filteredDefinitions}
                  pagination={false}
                  expandable={{
                    expandedRowRender: (definition) => <DefinitionDetail definition={definition} />,
                    expandRowByClick: true,
                  }}
                  locale={{ emptyText: '暂无已注册的任务类型；由各应用在部署中声明并注册到平台' }}
                />
              </div>
            </>
          )}
        </main>
      </div>

      <TaskDrawer
        open={drawer.open}
        editing={drawer.editing}
        initialActionId={drawer.initialActionId}
        actions={actions}
        definitions={definitions}
        username={user?.username}
        onClose={() => setDrawer({ open: false, editing: null, initialActionId: '' })}
        onSaved={reload}
      />

      <RunsDrawer
        task={runsDrawerTask}
        runs={drawerRuns}
        runColumns={runColumns}
        auditEntries={auditEntries}
        auditLoading={auditLoading}
        onClose={() => setRunsDrawerTask(null)}
      />
    </div>
  )
}

export { RUN_BADGES, fmtBj, fmtDuration }
