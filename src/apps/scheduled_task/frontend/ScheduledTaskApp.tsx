import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  Alert,
  ConfigProvider,
  Dropdown,
  Modal,
  Spin,
  Switch,
  Tooltip,
  message,
} from 'antd'
import type { ApiError } from '@netops/config/api'
import {
  AppstoreOutlined,
  ArrowLeftOutlined,
  ArrowRightOutlined,
  CalendarOutlined,
  CheckOutlined,
  CopyOutlined,
  DeleteOutlined,
  HistoryOutlined,
  MoreOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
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
  type ScheduledTaskRunStatus,
  type SchedulerHealth,
  type TaskAuditEntry,
  type TaskDefinition,
} from './api'
import {
  CONCURRENCY_TAGS,
  MISFIRE_TAGS,
  RUN_BADGES,
  auditActionLabel,
  bjDateInfo,
  copyToClipboard,
  diffDays,
  fireTime,
  fmtDuration,
  formatAuditDetail,
  medianNumber,
  runDetailLink,
  secondsAgoText,
  shortCode,
  untilText,
} from './utils'
import TodayRail from './components/TodayRail'
import DefinitionDetail from './components/DefinitionDetail'
import TaskDrawer from './components/TaskDrawer'
import RunsDrawer from './components/RunsDrawer'
import './scheduledTask.css'

const WARM_THEME = {
  token: {
    colorPrimary: '#C96442',
    colorSuccess: '#4E6E52',
    colorWarning: '#A87628',
    colorError: '#B54534',
    colorInfo: '#737067',
    colorText: '#141413',
    colorBorder: '#E5E0D5',
    colorBgContainer: '#FDFCF9',
    colorBgElevated: '#FDFCF9',
    borderRadius: 8,
    controlHeight: 36,
  },
}

interface DrawerState {
  open: boolean
  editing: ScheduledTask | null
  initialActionId: string
}

type RunFilterTab = 'all' | ScheduledTaskRunStatus

function runStatusKind(status: ScheduledTaskRunStatus): 'active' | 'completed' | 'abnormal' | 'attention' | 'archived' {
  if (status === 'dispatched') return 'active'
  if (status === 'success') return 'completed'
  if (status === 'failed') return 'abnormal'
  if (status === 'stopped') return 'attention'
  return 'archived'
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
  const [loading, setLoading] = useState(false)

  // Filters & selections
  const [search, setSearch] = useState('')
  const [runSearch, setRunSearch] = useState('')
  const [defSearch, setDefSearch] = useState('')
  const [scope, setScope] = useState<'mine' | 'all'>('mine')
  const [filter, setFilter] = useState<'all' | 'enabled' | 'paused'>('all')
  const [runStatusTab, setRunStatusTab] = useState<RunFilterTab>('all')

  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [taskDossierTab, setTaskDossierTab] = useState<'overview' | 'activity'>('overview')
  const [selectedTaskRuns, setSelectedTaskRuns] = useState<ScheduledTaskRun[]>([])
  const [selectedTaskAudits, setSelectedTaskAudits] = useState<TaskAuditEntry[]>([])
  const [selectedTaskActivityLoading, setSelectedTaskActivityLoading] = useState(false)

  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [selectedDefId, setSelectedDefId] = useState<string | null>(null)

  // Drawers & misc
  const [drawer, setDrawer] = useState<DrawerState>({ open: false, editing: null, initialActionId: '' })
  const [runsDrawerTask, setRunsDrawerTask] = useState<ScheduledTask | null>(null)
  const [drawerRuns, setDrawerRuns] = useState<ScheduledTaskRun[]>([])
  const [auditEntries, setAuditEntries] = useState<TaskAuditEntry[]>([])
  const [auditLoading, setAuditLoading] = useState(false)
  const [actions, setActions] = useState<ScheduledActionInfo[]>([])
  const [health, setHealth] = useState<SchedulerHealth | null>(null)
  const [nowTick, setNowTick] = useState(() => Date.now())
  const [copiedId, setCopiedId] = useState<string | null>(null)

  const handleCopy = async (id: string, label = '编号') => {
    const ok = await copyToClipboard(id)
    if (ok) {
      setCopiedId(id)
      message.success(`已复制完整${label}`)
      window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1600)
    } else {
      message.error('复制失败，请手动选中复制')
    }
  }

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

  useEffect(() => {
    const timer = window.setInterval(() => setNowTick(Date.now()), 15000)
    return () => window.clearInterval(timer)
  }, [])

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

  const proxyNote = useCallback(
    (task: ScheduledTask): string =>
      isAdmin && task.owner_id !== String(user?.id ?? '') ? '管理员代操作将记入审计。' : '',
    [isAdmin, user?.id],
  )

  const openCreate = () => {
    setDrawer({ open: true, editing: null, initialActionId: actions[0]?.full_id || '' })
  }

  const openCreateForDefinition = (definition: TaskDefinition) => {
    setDrawer({ open: true, editing: null, initialActionId: definition.full_id })
  }

  const openEdit = (task: ScheduledTask) => {
    setDrawer({ open: true, editing: task, initialActionId: task.action_id })
  }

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

  // Computed lists & counts
  const taskCounts = useMemo(() => {
    let enabled = 0
    let paused = 0
    for (const task of tasks) {
      const isActive = task.enabled && (task.schedules?.[0]?.enabled ?? true)
      if (isActive) enabled += 1
      else paused += 1
    }
    return { total: tasks.length, enabled, paused }
  }, [tasks])

  const filteredTasks = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    return tasks.filter((task) => {
      const isActive = task.enabled && (task.schedules?.[0]?.enabled ?? true)
      if (filter === 'enabled' && !isActive) return false
      if (filter === 'paused' && isActive) return false
      if (!keyword) return true
      return (
        task.name.toLowerCase().includes(keyword)
        || task.scope_summary.toLowerCase().includes(keyword)
        || (actionNameMap.get(task.action_id) || task.action_id).toLowerCase().includes(keyword)
      )
    })
  }, [tasks, search, filter, actionNameMap])

  const selectedTask = useMemo(
    () => filteredTasks.find((t) => t.id === selectedTaskId) || filteredTasks[0] || null,
    [filteredTasks, selectedTaskId],
  )

  // Lazy load activity (runs + audit) when viewing the 'activity' dossier tab
  useEffect(() => {
    if (view !== 'tasks' || taskDossierTab !== 'activity' || !selectedTask?.id) return
    let cancelled = false
    setSelectedTaskActivityLoading(true)
    Promise.all([
      scheduledTaskApi.runs(selectedTask.id, 12).catch(() => [] as ScheduledTaskRun[]),
      scheduledTaskApi.audit(selectedTask.id, 12).catch(() => [] as TaskAuditEntry[]),
    ])
      .then(([runItems, auditItems]) => {
        if (!cancelled) {
          setSelectedTaskRuns(runItems)
          setSelectedTaskAudits(auditItems)
        }
      })
      .finally(() => {
        if (!cancelled) setSelectedTaskActivityLoading(false)
      })
    return () => { cancelled = true }
  }, [view, taskDossierTab, selectedTask?.id])

  const runStats = useMemo(() => {
    let success = 0
    let failed = 0
    let running = 0
    let skipped = 0
    let stopped = 0
    const durations: number[] = []
    for (const run of runs) {
      if (run.status === 'success') success += 1
      else if (run.status === 'failed') failed += 1
      else if (run.status === 'dispatched') running += 1
      else if (run.status === 'skipped') skipped += 1
      else if (run.status === 'stopped') stopped += 1
      if (run.duration_ms != null && run.duration_ms >= 0) durations.push(run.duration_ms)
    }
    return {
      total: runs.length,
      success,
      failed,
      running,
      skipped,
      stopped,
      medianMs: medianNumber(durations),
    }
  }, [runs])

  const filteredRuns = useMemo(() => {
    const keyword = runSearch.trim().toLowerCase()
    return runs.filter((run) => {
      if (runStatusTab !== 'all' && run.status !== runStatusTab) return false
      if (!keyword) return true
      return (
        run.task_name.toLowerCase().includes(keyword)
        || (run.origin_ref || '').toLowerCase().includes(keyword)
        || (run.error || '').toLowerCase().includes(keyword)
      )
    })
  }, [runs, runStatusTab, runSearch])

  const selectedRun = useMemo(
    () => filteredRuns.find((r) => r.id === selectedRunId) || filteredRuns[0] || null,
    [filteredRuns, selectedRunId],
  )

  const todayInfo = useMemo(() => bjDateInfo(new Date(nowTick).toISOString()), [nowTick])

  const runDateGroups = useMemo(() => {
    const map = new Map<string, ScheduledTaskRun[]>()
    for (const run of filteredRuns) {
      const key = bjDateInfo(run.planned_at || run.started_at)?.dateKey || 'unknown'
      const arr = map.get(key)
      if (arr) arr.push(run)
      else map.set(key, [run])
    }
    const todayKey = todayInfo?.dateKey || ''
    return Array.from(map.entries()).map(([dateKey, items]) => {
      const sample = bjDateInfo(items[0]?.planned_at || items[0]?.started_at)
      const isToday = dateKey === todayKey && dateKey !== 'unknown'
      const isYesterday = dateKey !== 'unknown' && todayKey !== '' && diffDays(dateKey, todayKey) === -1
      return {
        dateKey,
        dayNum: sample ? String(sample.d).padStart(2, '0') : '—',
        dateSub: sample ? `${sample.m}月 · ${sample.weekday}` : '时间未记录',
        isToday,
        isYesterday,
        items,
      }
    })
  }, [filteredRuns, todayInfo?.dateKey])

  const filteredDefinitions = useMemo(() => {
    const keyword = defSearch.trim().toLowerCase()
    if (!keyword) return definitions
    return definitions.filter(
      (definition) =>
        definition.name.toLowerCase().includes(keyword)
        || definition.full_id.toLowerCase().includes(keyword)
        || definition.app_id.toLowerCase().includes(keyword),
    )
  }, [definitions, defSearch])

  const selectedDefinition = useMemo(
    () => filteredDefinitions.find((d) => d.full_id === selectedDefId) || filteredDefinitions[0] || null,
    [filteredDefinitions, selectedDefId],
  )

  const defStats = useMemo(() => {
    const apps = new Set(definitions.map((d) => d.app_id))
    const totalRefs = definitions.reduce((acc, d) => acc + d.reference_count, 0)
    const mismatchCount = definitions.filter((d) => d.version_mismatch).length
    return { total: definitions.length, appsCount: apps.size, totalRefs, mismatchCount }
  }, [definitions])

  const nextUpcomingTask = useMemo(() => {
    const candidates = tasks
      .filter((t) => t.enabled && (t.schedules?.[0]?.enabled ?? true) && t.schedules?.[0]?.next_fire_at)
      .map((t) => ({ task: t, ts: Date.parse(t.schedules[0].next_fire_at!) }))
      .filter((x) => !Number.isNaN(x.ts) && x.ts >= nowTick)
      .sort((a, b) => a.ts - b.ts)
    return candidates[0]?.task || null
  }, [tasks, nowTick])

  const todayHeaderDate = todayInfo
    ? `${todayInfo.y}年${todayInfo.m}月${todayInfo.d}日 · ${todayInfo.weekday}`
    : '北京时间 UTC+8'

  const confirmTrigger = (task: ScheduledTask) => {
    Modal.confirm({
      title: `立即执行「${task.name}」？`,
      content: `将按当前参数立即发起一次手动执行，不影响原定计划。${proxyNote(task)}`,
      okText: '立即执行',
      cancelText: '取消',
      onOk: () => void triggerTask(task),
    })
  }

  const confirmDelete = (task: ScheduledTask) => {
    Modal.confirm({
      title: `删除任务「${task.name}」？`,
      content: `删除后不再自动执行；日程上的历史执行记录保留。${proxyNote(task)}`,
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => void removeTask(task),
    })
  }

  return (
    <ConfigProvider theme={WARM_THEME} button={{ autoInsertSpace: false }}>
      <div className="schd-app">
        <div className="schd-window">
          {/* 全高燕麦档案侧栏 */}
          <aside className="schd-sidebar">
            <div className="schd-brand">
              <span className="schd-brand-mark" aria-hidden="true">N</span>
              <div>
                <strong>NetOps</strong>
                <small>SCHEDULED OPS</small>
              </div>
            </div>

            <div className="schd-nav-label">自动化调度</div>
            <nav className="schd-nav" aria-label="定时任务导航">
              <button
                type="button"
                aria-current={view === 'tasks' ? 'page' : undefined}
                onClick={() => setView('tasks')}
              >
                <UnorderedListOutlined aria-hidden="true" />
                <span>{scope === 'all' ? '全部任务' : '定时任务'}</span>
                <em className="schd-nav-cnt schd-mono">
                  {scope === 'all' ? tasks.length : (stats?.total_count ?? tasks.length)}
                </em>
              </button>
              <button
                type="button"
                aria-current={view === 'runs' ? 'page' : undefined}
                onClick={() => setView('runs')}
              >
                <HistoryOutlined aria-hidden="true" />
                <span>执行历史</span>
                <em className="schd-nav-cnt schd-mono">{runs.length}</em>
              </button>
              <button
                type="button"
                aria-current={view === 'definitions' ? 'page' : undefined}
                onClick={() => setView('definitions')}
              >
                <AppstoreOutlined aria-hidden="true" />
                <span>任务定义</span>
                <em className="schd-nav-cnt schd-mono">{definitions.length}</em>
              </button>
            </nav>

            <div className="schd-sidebar-foot">
              <div className={`schd-heart-row${heartbeat?.stale ? ' is-stale' : ''}`}>
                <span className={`schd-heart-led${heartbeat?.stale ? ' is-stale' : ''}`} />
                <span>调度心跳 · <b>{heartbeatText}</b></span>
              </div>
              <Link className="schd-side-link" to="/schedule">
                <CalendarOutlined aria-hidden="true" />
                <span>查看公开日程</span>
                <ArrowRightOutlined aria-hidden="true" className="schd-side-arrow" />
              </Link>
            </div>
          </aside>

          {/* 右侧主工作区（顶部极简栏 + 全宽流式内容） */}
          <div className="schd-right-pane">
            <header className="schd-toolbar">
              <Link to="/workbench">
                <ArrowLeftOutlined aria-hidden="true" /> 工作台
              </Link>
              <span className="schd-crumb-sep" aria-hidden="true">/</span>
              <strong className="schd-crumb-cur">定时任务</strong>
              <Link className="schd-toolbar-link-right" to="/">
                知识问答 <ArrowRightOutlined aria-hidden="true" />
              </Link>
            </header>

            <main className="schd-main">
              {heartbeatAlert && (
                <Alert
                  className="schd-alert"
                  type="warning"
                  showIcon
                  message={heartbeatAlert}
                />
              )}

              {/* ==================== 视图 1：定时任务 ==================== */}
              {view === 'tasks' && (
                <section className="we-workspace" aria-label="定时任务工作区">
                  <header className="we-masthead">
                    <div className="we-masthead-left">
                      <div className="we-kicker">
                        <span>SCHEDULED TASKS</span>
                        <i className="we-kicker-dot" />
                        <span>{todayHeaderDate}</span>
                        <i className="we-kicker-dot" />
                        <span>北京时间 UTC+8</span>
                      </div>
                      <div className="we-title-row">
                        <h1>{scope === 'all' ? '全部定时任务' : '定时任务'}</h1>
                        {heartbeat?.stale ? (
                          <span className="we-live-pill">
                            <i className="we-pulse-dot" />
                            <span>调度心跳异常 · {heartbeatText}</span>
                          </span>
                        ) : (
                          <span className="we-subtle-pill">
                            {scope === 'all' ? '管理员视图 · 变更记入审计' : '启用计划实时同步至公开日程'}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="we-masthead-actions">
                      <div className="we-search-box">
                        <SearchOutlined aria-hidden="true" />
                        <input
                          type="search"
                          aria-label="搜索定时任务"
                          placeholder="搜索任务名称、类型或范围…"
                          value={search}
                          onChange={(event) => setSearch(event.target.value)}
                        />
                      </div>
                      <button type="button" className="we-btn we-btn-ghost" onClick={() => void reload()}>
                        <ReloadOutlined spin={loading} /> 刷新
                      </button>
                      <button type="button" className="we-btn we-btn-primary" onClick={openCreate}>
                        <PlusOutlined aria-hidden="true" /> 新建任务
                      </button>
                    </div>
                  </header>

                  {/* 4 列杂志账簿 KPI */}
                  <div className="we-kpi-ledger" aria-label="定时任务统计">
                    <div className="we-kpi-cell">
                      <div className="we-kpi-label"><span>启用任务</span><span className="we-kpi-en">ACTIVE</span></div>
                      <div className="we-kpi-val">
                        <span className="we-kpi-num">{stats ? stats.enabled_count : taskCounts.enabled}</span>
                        <span className="we-kpi-unit">/ {stats ? stats.total_count : taskCounts.total} 个</span>
                      </div>
                      <div className="we-kpi-note">{taskCounts.paused} 个已暂停 · 暂停与日程实时同步</div>
                    </div>
                    <div className="we-kpi-cell">
                      <div className="we-kpi-label"><span>今日计划</span><span className="we-kpi-en">TODAY</span></div>
                      <div className="we-kpi-val">
                        <span className="we-kpi-num">{stats ? stats.today_planned : '—'}</span>
                        <span className="we-kpi-unit">次</span>
                      </div>
                      <div className="we-kpi-note">
                        {nextUpcomingTask?.schedules?.[0]?.next_fire_at
                          ? `下次 ${fireTime(nextUpcomingTask.schedules[0].next_fire_at)?.time} · ${nextUpcomingTask.name}`
                          : '暂无即将触发的计划'}
                      </div>
                    </div>
                    <div className="we-kpi-cell">
                      <div className="we-kpi-label"><span>近 7 天执行</span><span className="we-kpi-en">LAST 7D</span></div>
                      <div className="we-kpi-val">
                        <span className="we-kpi-num">{stats ? stats.last7_total : '—'}</span>
                        <span className="we-kpi-unit">次</span>
                      </div>
                      <div className="we-kpi-note">
                        {stats?.success_rate != null ? `成功率 ${stats.success_rate}%` : '暂无近 7 天执行记录'}
                      </div>
                    </div>
                    <div className="we-kpi-cell">
                      <div className="we-kpi-label"><span>待处理失败</span><span className="we-kpi-en">ATTENTION</span></div>
                      <div className="we-kpi-val">
                        <span className={`we-kpi-num${(stats?.last7_failed ?? 0) > 0 ? ' is-alert' : ''}`}>
                          {stats ? stats.last7_failed : '—'}
                        </span>
                        <span className="we-kpi-unit">次</span>
                      </div>
                      <div className="we-kpi-note">近 7 天失败执行，可进入卷宗核查原因</div>
                    </div>
                  </div>

                  {/* 暖纸 24h 今日执行带（本人视角） */}
                  {scope === 'mine' && (
                    <TodayRail
                      events={todayEvents}
                      stats={stats}
                      nowTick={nowTick}
                      ownerReady={user?.id != null}
                      showSummaryFooter={false}
                    />
                  )}

                  {/* 非对称双栏：左侧任务账簿 + 右侧定时任务卷宗 */}
                  <div className="we-split-grid">
                    <section className="we-paper-sheet we-ledger-sheet" aria-busy={loading}>
                      <div className="we-ledger-toolbar">
                        <div className="we-filter-tabs">
                          {(
                            [
                              ['all', '全部', taskCounts.total],
                              ['enabled', '启用中', taskCounts.enabled],
                              ['paused', '已暂停', taskCounts.paused],
                            ] as const
                          ).map(([tabKey, label, cnt]) => (
                            <button
                              key={tabKey}
                              type="button"
                              className={`we-filter-tab${filter === tabKey ? ' is-active' : ''}`}
                              onClick={() => setFilter(tabKey)}
                            >
                              {label}
                              <span className="we-cnt schd-mono">{cnt}</span>
                            </button>
                          ))}
                        </div>

                        <div className="we-toolbar-right">
                          {isAdmin && (
                            <div className="we-source-switch" role="tablist" aria-label="任务范围">
                              {(
                                [
                                  ['mine', '我的任务'],
                                  ['all', '全部任务'],
                                ] as const
                              ).map(([val, label]) => (
                                <button
                                  key={val}
                                  type="button"
                                  role="tab"
                                  aria-selected={scope === val}
                                  className={scope === val ? 'is-on' : ''}
                                  onClick={() => setScope(val)}
                                >
                                  {label}
                                </button>
                              ))}
                            </div>
                          )}
                          <span className="we-toolbar-meta">共 {filteredTasks.length} 个任务</span>
                        </div>
                      </div>

                      <div className="we-stream">
                        {loading && !tasks.length ? (
                          <div className="we-empty-state"><Spin /><p>正在加载定时任务…</p></div>
                        ) : filteredTasks.length === 0 ? (
                          <div className="we-empty-state">
                            <h3>{search || filter !== 'all' ? '没有匹配的定时任务' : '还没有定时任务'}</h3>
                            <p>
                              {search || filter !== 'all'
                                ? '尝试清空搜索关键词或切换启用状态筛选。'
                                : '点击右上角“新建任务”创建第一个自动化巡检或调度计划。'}
                            </p>
                            {!search && filter === 'all' && (
                              <button type="button" className="we-btn we-btn-primary" onClick={openCreate}>
                                <PlusOutlined /> 新建第一个任务
                              </button>
                            )}
                          </div>
                        ) : (
                          filteredTasks.map((task) => {
                            const isSel = selectedTask?.id === task.id
                            const isActive = task.enabled && (task.schedules?.[0]?.enabled ?? true)
                            const main = task.schedules?.[0]
                            const nextFire = isActive ? fireTime(main?.next_fire_at) : null
                            const actionLabel = actionNameMap.get(task.action_id) || task.action_id
                            const misfire = main ? MISFIRE_TAGS[main.misfire_policy] : undefined
                            const concurrency = CONCURRENCY_TAGS[task.concurrency_policy]
                            const lastRun = task.last_run
                            const lastBadge = lastRun ? RUN_BADGES[lastRun.status] : null
                            const lastFire = lastRun ? fireTime(lastRun.planned_at) : null

                            return (
                              <div
                                key={task.id}
                                role="button"
                                tabIndex={0}
                                className={`schd-task-row${isSel ? ' is-selected' : ''}${!isActive ? ' is-paused' : ''}`}
                                onClick={() => {
                                  setSelectedTaskId(task.id)
                                  setTaskDossierTab('overview')
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault()
                                    setSelectedTaskId(task.id)
                                    setTaskDossierTab('overview')
                                  }
                                }}
                              >
                                {/* 左列：下次触发时刻主角 */}
                                <div className="schd-task-clock">
                                  {nextFire ? (
                                    <>
                                      <div className="schd-clock-big schd-mono">{nextFire.time}</div>
                                      <div className="schd-clock-sub">
                                        {untilText(main?.next_fire_at, nowTick)}
                                      </div>
                                    </>
                                  ) : (
                                    <>
                                      <div className="schd-clock-muted">{isActive ? '待排期' : '已暂停'}</div>
                                      <div className="schd-clock-sub">{main?.frequency_label || '—'}</div>
                                    </>
                                  )}
                                </div>

                                {/* 中列：任务标题、范围与策略胶囊 */}
                                <div className="schd-task-main">
                                  <div className="we-row-title-line">
                                    <span className="we-row-title" title={task.name}>{task.name}</span>
                                    <span className="we-row-source">{actionLabel}</span>
                                    {task.paused_reason && (
                                      <Tooltip title={task.paused_reason}>
                                        <span className="we-pill we-pill-warn">自动暂停</span>
                                      </Tooltip>
                                    )}
                                  </div>
                                  <div className="we-row-scope">
                                    {[task.scope_summary, `执行人 ${task.owner_name}`, main?.frequency_label].filter(Boolean).join(' · ')}
                                  </div>
                                  <div className="schd-task-meta-pills">
                                    {main?.cron_effective && (
                                      <span className="schd-cron-chip schd-mono">{main.cron_effective}</span>
                                    )}
                                    {misfire && <span className="we-pill we-pill-muted">{misfire.label}</span>}
                                    {concurrency && (
                                      <span className={`we-pill ${task.concurrency_policy === 'forbid' ? 'we-pill-warn' : 'we-pill-ok'}`}>
                                        {concurrency.label}
                                      </span>
                                    )}
                                    {task.consecutive_failures > 0 && (
                                      <span className="we-pill we-pill-bad">连续失败 {task.consecutive_failures} 次</span>
                                    )}
                                  </div>
                                </div>

                                {/* 右列：上次结果 + 启停开关 */}
                                <div className="schd-task-right">
                                  <div className="schd-last-run-box">
                                    {lastRun && lastBadge ? (
                                      <>
                                        <span className={`schd-badge ${lastBadge.className}`}>
                                          {lastBadge.text}
                                          {lastRun.duration_ms ? ` · ${fmtDuration(lastRun.duration_ms)}` : ''}
                                        </span>
                                        <span className="schd-last-time schd-mono">
                                          {lastFire ? `${lastFire.date} ${lastFire.time}` : '—'}
                                        </span>
                                      </>
                                    ) : (
                                      <span className="schd-last-time">尚未执行</span>
                                    )}
                                  </div>

                                  <div
                                    className="schd-row-switch"
                                    onClick={(event) => event.stopPropagation()}
                                  >
                                    <Switch
                                      size="small"
                                      checked={isActive}
                                      aria-label={`${isActive ? '暂停' : '启用'}任务 ${task.name}`}
                                      onChange={(checked) => void toggleEnabled(task, checked)}
                                    />
                                  </div>
                                </div>
                              </div>
                            )
                          })
                        )}
                      </div>
                    </section>

                    {/* 右侧：定时任务统一卷宗卡 */}
                    <aside className="we-paper-sheet we-dossier" aria-label="定时任务卷宗">
                      {selectedTask ? (() => {
                        const task = selectedTask
                        const isActive = task.enabled && (task.schedules?.[0]?.enabled ?? true)
                        const main = task.schedules?.[0]
                        const nextFire = isActive ? fireTime(main?.next_fire_at) : null
                        const actionLabel = actionNameMap.get(task.action_id) || task.action_id
                        const lastRun = task.last_run
                        const lastBadge = lastRun ? RUN_BADGES[lastRun.status] : null
                        const lastDetail = lastRun ? runDetailLink(lastRun.action_id || task.action_id, lastRun.origin_ref) : null
                        const badgeCls = task.paused_reason
                          ? 'badge-attention'
                          : isActive
                            ? 'badge-completed'
                            : 'badge-archived'
                        const badgeText = task.paused_reason ? '自动暂停' : isActive ? '启用中' : '已暂停'
                        const misfire = main ? MISFIRE_TAGS[main.misfire_policy] : undefined
                        const concurrency = CONCURRENCY_TAGS[task.concurrency_policy]

                        const moreItems = [
                          { key: 'runs', icon: <HistoryOutlined />, label: '全部执行历史与审计' },
                          { key: 'toggle', label: isActive ? '暂停任务' : '恢复任务' },
                          { type: 'divider' as const },
                          { key: 'delete', icon: <DeleteOutlined />, label: '删除任务', danger: true },
                        ]

                        return (
                          <>
                            <div className="we-dossier-head">
                              <div className="we-dossier-top">
                                <span className={`we-dossier-badge ${badgeCls}`}>
                                  <i className="we-status-dot" />
                                  {badgeText}
                                </span>
                                <span className="we-dossier-id schd-mono">
                                  {actionLabel} · #{shortCode(task.id)}
                                </span>
                              </div>

                              <h2 className="we-dossier-title" title={task.name}>{task.name}</h2>
                              <p className="we-dossier-subtitle">
                                {[main?.frequency_label, `执行人 ${task.owner_name}`].filter(Boolean).join(' · ')}
                              </p>

                              <div className="we-dossier-facts">
                                <div className="we-fact-item">
                                  <span>下次执行</span>
                                  <strong className="schd-mono">{nextFire ? nextFire.time : '已暂停'}</strong>
                                </div>
                                <div className="we-fact-item">
                                  <span>最近结果</span>
                                  <strong className={lastRun?.status === 'failed' ? 'is-bad' : ''}>
                                    {lastBadge ? lastBadge.text : '未执行'}
                                  </strong>
                                </div>
                                <div className="we-fact-item">
                                  <span>连续失败</span>
                                  <strong className={`schd-mono${task.consecutive_failures > 0 ? ' is-bad' : ''}`}>
                                    {task.consecutive_failures} 次
                                  </strong>
                                </div>
                              </div>
                            </div>

                            <div className="we-dossier-tabs">
                              <button
                                type="button"
                                className={`we-d-tab${taskDossierTab === 'overview' ? ' is-active' : ''}`}
                                onClick={() => setTaskDossierTab('overview')}
                              >
                                任务概览
                              </button>
                              <button
                                type="button"
                                className={`we-d-tab${taskDossierTab === 'activity' ? ' is-active' : ''}`}
                                onClick={() => setTaskDossierTab('activity')}
                              >
                                执行与审计
                              </button>
                            </div>

                            <div className="we-dossier-body">
                              {taskDossierTab === 'overview' ? (
                                <>
                                  {task.paused_reason && (
                                    <div className="we-d-section">
                                      <div className="schd-warn-box">
                                        <div className="schd-warn-head">系统已自动暂停</div>
                                        <div className="schd-warn-body">{task.paused_reason}</div>
                                        {task.paused_reason.includes('版本') && (
                                          <button
                                            type="button"
                                            className="we-text-link"
                                            onClick={() => openEdit(task)}
                                          >
                                            重新保存以迁移至新契约版本 →
                                          </button>
                                        )}
                                      </div>
                                    </div>
                                  )}

                                  <div className="we-d-section">
                                    <div className="we-kv">
                                      <span>巡检范围</span><em>{task.scope_summary || '—'}</em>
                                      <span>执行频率</span><em>{main?.frequency_label || '—'}</em>
                                      <span>Cron 表达</span>
                                      <em className="schd-mono">
                                        {main?.cron_effective || '—'}
                                        {main?.timezone && main.timezone !== 'Asia/Shanghai' ? ` (${main.timezone})` : ''}
                                      </em>
                                      <span>调度策略</span>
                                      <em>{[misfire?.label, concurrency?.label].filter(Boolean).join(' · ') || '—'}</em>
                                      <span>下次时间</span>
                                      <em className="schd-mono">
                                        {nextFire ? `${nextFire.date} ${nextFire.time}（${untilText(main?.next_fire_at, nowTick)}）` : '已暂停'}
                                      </em>
                                      <span>任务编号</span>
                                      <em className="we-id-copy-wrap" title={task.id}>
                                        <span className="schd-mono">{shortCode(task.id)}</span>
                                        <button
                                          type="button"
                                          className={`we-copy-btn${copiedId === task.id ? ' is-copied' : ''}`}
                                          aria-label="复制完整任务编号"
                                          onClick={() => void handleCopy(task.id, '任务编号')}
                                        >
                                          {copiedId === task.id ? <><CheckOutlined /> 已复制</> : <><CopyOutlined /> 复制</>}
                                        </button>
                                      </em>
                                    </div>
                                  </div>

                                  <div className="we-d-section is-last">
                                    <div className="we-d-sec-head">
                                      <span>最近一次执行</span>
                                      <span className={lastRun?.status === 'failed' ? 'we-sec-bad' : 'schd-mono'}>
                                        {lastRun ? fmtBj(lastRun.planned_at) : '暂无记录'}
                                      </span>
                                    </div>

                                    {lastRun && lastBadge ? (
                                      <div className={`schd-last-card${lastRun.status === 'failed' ? ' is-bad' : ''}`}>
                                        <div className="schd-last-card-head">
                                          <span className={`schd-badge ${lastBadge.className}`}>{lastBadge.text}</span>
                                          {lastRun.duration_ms != null && (
                                            <span className="schd-mono schd-last-dur">耗时 {fmtDuration(lastRun.duration_ms)}</span>
                                          )}
                                          {lastRun.trigger_type === 'manual' && <span className="schd-run-trigger">手动</span>}
                                        </div>
                                        {lastRun.error ? (
                                          <div className="schd-last-err">{lastRun.error}</div>
                                        ) : (
                                          <p className="we-d-note" style={{ marginTop: 6 }}>
                                            {lastRun.status === 'success'
                                              ? '本次调度已正常完成并同步至公开日程。'
                                              : '任务执行状态将随后台结算自动更新。'}
                                          </p>
                                        )}
                                        {lastDetail && (
                                          <Link className="we-text-link" style={{ display: 'inline-block', marginTop: 6 }} to={lastDetail.to}>
                                            {lastDetail.label} →
                                          </Link>
                                        )}
                                      </div>
                                    ) : (
                                      <p className="we-d-note">
                                        该任务尚未触发执行，可点击左下角“立即执行”做一次手动验证。
                                      </p>
                                    )}
                                  </div>
                                </>
                              ) : (
                                <>
                                  {selectedTaskActivityLoading ? (
                                    <div className="we-d-loading"><Spin size="small" /><span>加载执行与审计记录…</span></div>
                                  ) : (
                                    <>
                                      <div className="we-d-section">
                                        <div className="we-d-sec-head">
                                          <span>近期执行</span>
                                          <button type="button" className="we-text-link" style={{ padding: 0 }} onClick={() => void openRuns(task)}>
                                            展开全部 →
                                          </button>
                                        </div>
                                        {selectedTaskRuns.length === 0 ? (
                                          <p className="we-d-note">暂无执行记录。</p>
                                        ) : (
                                          <div className="schd-mini-list">
                                            {selectedTaskRuns.slice(0, 6).map((run) => {
                                              const badge = RUN_BADGES[run.status]
                                              const detail = runDetailLink(run.action_id || task.action_id, run.origin_ref)
                                              return (
                                                <div key={run.id} className="schd-mini-item">
                                                  <div className="schd-mini-top">
                                                    <span className="schd-mono">{fmtBj(run.planned_at)}</span>
                                                    <span className={`schd-badge ${badge.className}`}>{badge.text}</span>
                                                    {detail && <Link className="schd-report-link" to={detail.to}>报告 →</Link>}
                                                  </div>
                                                  {run.error && <div className="schd-mini-err">{run.error}</div>}
                                                </div>
                                              )
                                            })}
                                          </div>
                                        )}
                                      </div>

                                      <div className="we-d-section is-last">
                                        <div className="we-d-sec-head">
                                          <span>操作审计</span>
                                          <span className="schd-mono">{selectedTaskAudits.length} 条</span>
                                        </div>
                                        {selectedTaskAudits.length === 0 ? (
                                          <p className="we-d-note">暂无操作审计记录。</p>
                                        ) : (
                                          <div className="schd-mini-list">
                                            {selectedTaskAudits.slice(0, 6).map((entry) => {
                                              const detail = formatAuditDetail(entry.detail)
                                              return (
                                                <div key={entry.id} className="schd-mini-item">
                                                  <div className="schd-mini-top">
                                                    <strong>{auditActionLabel(entry.action)}</strong>
                                                    <span>{entry.actor_name}</span>
                                                    <span className="schd-mono" style={{ marginLeft: 'auto' }}>{fmtBj(entry.created_at)}</span>
                                                  </div>
                                                  {detail && <div className="schd-mini-sub">{detail}</div>}
                                                </div>
                                              )
                                            })}
                                          </div>
                                        )}
                                      </div>
                                    </>
                                  )}
                                </>
                              )}
                            </div>

                            <div className="we-dossier-foot">
                              <div className="we-foot-left">
                                <button
                                  type="button"
                                  className="we-btn we-btn-ghost"
                                  onClick={() => confirmTrigger(task)}
                                >
                                  <ThunderboltOutlined aria-hidden="true" /> 立即执行
                                </button>
                                <Dropdown
                                  trigger={['click']}
                                  menu={{
                                    items: moreItems,
                                    onClick: ({ key }) => {
                                      if (key === 'runs') void openRuns(task)
                                      if (key === 'toggle') void toggleEnabled(task, !isActive)
                                      if (key === 'delete') confirmDelete(task)
                                    },
                                  }}
                                >
                                  <button type="button" className="we-btn we-btn-ghost we-btn-icon" aria-label="更多任务操作">
                                    <MoreOutlined />
                                  </button>
                                </Dropdown>
                              </div>
                              <div className="we-foot-right">
                                <button
                                  type="button"
                                  className="we-btn we-btn-dossier-primary"
                                  onClick={() => openEdit(task)}
                                >
                                  编辑任务 →
                                </button>
                              </div>
                            </div>
                          </>
                        )
                      })() : (
                        <div className="we-empty-state" style={{ margin: 'auto' }}>
                          <h3>选择一个定时任务</h3>
                          <p>点击左侧任意任务，在此查看调度规则、最近结果与审计记录。</p>
                        </div>
                      )}
                    </aside>
                  </div>
                </section>
              )}

              {/* ==================== 视图 2：执行历史 ==================== */}
              {view === 'runs' && (
                <section className="we-workspace" aria-label="定时任务执行历史">
                  <header className="we-masthead">
                    <div className="we-masthead-left">
                      <div className="we-kicker">
                        <span>EXECUTION HISTORY</span>
                        <i className="we-kicker-dot" />
                        <span>{todayHeaderDate}</span>
                        <i className="we-kicker-dot" />
                        <span>北京时间 UTC+8</span>
                      </div>
                      <div className="we-title-row">
                        <h1>执行历史</h1>
                        <span className="we-subtle-pill">最近 50 次调度记录 · 支持直达业务报告</span>
                      </div>
                    </div>

                    <div className="we-masthead-actions">
                      <div className="we-search-box">
                        <SearchOutlined aria-hidden="true" />
                        <input
                          type="search"
                          aria-label="搜索执行历史"
                          placeholder="搜索任务名、批次号或错误信息…"
                          value={runSearch}
                          onChange={(event) => setRunSearch(event.target.value)}
                        />
                      </div>
                      <button type="button" className="we-btn we-btn-ghost" onClick={() => void reload()}>
                        <ReloadOutlined spin={loading} /> 刷新
                      </button>
                    </div>
                  </header>

                  <div className="we-kpi-ledger">
                    <div className="we-kpi-cell">
                      <div className="we-kpi-label"><span>近期执行</span><span className="we-kpi-en">RUNS</span></div>
                      <div className="we-kpi-val">
                        <span className="we-kpi-num">{runStats.total}</span>
                        <span className="we-kpi-unit">次</span>
                      </div>
                      <div className="we-kpi-note">{runStats.running > 0 ? `${runStats.running} 次正在运行` : '按计划触发时间倒序'}</div>
                    </div>
                    <div className="we-kpi-cell">
                      <div className="we-kpi-label"><span>执行成功</span><span className="we-kpi-en">SUCCESS</span></div>
                      <div className="we-kpi-val">
                        <span className="we-kpi-num">{runStats.success}</span>
                        <span className="we-kpi-unit">次</span>
                      </div>
                      <div className="we-kpi-note">
                        {runStats.total > 0 ? `占比 ${Math.round((runStats.success / runStats.total) * 100)}%` : '暂无数据'}
                      </div>
                    </div>
                    <div className="we-kpi-cell">
                      <div className="we-kpi-label"><span>失败记录</span><span className="we-kpi-en">FAILED</span></div>
                      <div className="we-kpi-val">
                        <span className={`we-kpi-num${runStats.failed > 0 ? ' is-alert' : ''}`}>{runStats.failed}</span>
                        <span className="we-kpi-unit">次</span>
                      </div>
                      <div className="we-kpi-note">含停止 {runStats.stopped} 次 · 跳过 {runStats.skipped} 次</div>
                    </div>
                    <div className="we-kpi-cell">
                      <div className="we-kpi-label"><span>中位耗时</span><span className="we-kpi-en">MEDIAN</span></div>
                      <div className="we-kpi-val">
                        <span className="we-kpi-num">
                          {runStats.medianMs != null ? Math.round(runStats.medianMs / 1000) : '—'}
                        </span>
                        {runStats.medianMs != null && <span className="we-kpi-unit">秒</span>}
                      </div>
                      <div className="we-kpi-note">基于近期已完成执行记录计算</div>
                    </div>
                  </div>

                  <div className="we-split-grid">
                    <section className="we-paper-sheet we-ledger-sheet" aria-busy={loading}>
                      <div className="we-ledger-toolbar">
                        <div className="we-filter-tabs">
                          {(
                            [
                              ['all', '全部', runStats.total],
                              ['failed', '失败', runStats.failed],
                              ['dispatched', '执行中', runStats.running],
                              ['success', '成功', runStats.success],
                              ['skipped', '已跳过', runStats.skipped],
                            ] as const
                          ).map(([tabKey, label, cnt]) => (
                            <button
                              key={tabKey}
                              type="button"
                              className={`we-filter-tab${runStatusTab === tabKey ? ' is-active' : ''}${tabKey === 'failed' && cnt > 0 ? ' has-alert' : ''}`}
                              onClick={() => setRunStatusTab(tabKey)}
                            >
                              {label}
                              <span className="we-cnt schd-mono">{cnt}</span>
                            </button>
                          ))}
                        </div>
                        <span className="we-toolbar-meta">共 {filteredRuns.length} 条记录</span>
                      </div>

                      <div className="we-stream">
                        {loading && !runs.length ? (
                          <div className="we-empty-state"><Spin /><p>正在加载执行历史…</p></div>
                        ) : runDateGroups.length === 0 ? (
                          <div className="we-empty-state">
                            <h3>暂无符合条件的执行记录</h3>
                            <p>定时任务触发后，所有调度与手动执行历史将按日期编年汇总于此。</p>
                          </div>
                        ) : (
                          runDateGroups.map((group) => (
                            <div key={group.dateKey} className={`we-date-group${group.isToday ? ' is-today' : ''}`}>
                              <div className="we-date-gutter">
                                <div className="we-date-gutter-inner">
                                  <div className="we-date-day">{group.dayNum}</div>
                                  <div className="we-date-sub">{group.dateSub}</div>
                                  {group.isToday && <span className="we-date-tag">今日</span>}
                                  {group.isYesterday && <span className="we-date-tag is-muted">昨日</span>}
                                </div>
                              </div>

                              <div className="we-batch-rows">
                                {group.items.map((run) => {
                                  const isSel = selectedRun?.id === run.id
                                  const parts = bjDateInfo(run.planned_at || run.started_at)
                                  const kind = runStatusKind(run.status)
                                  const badge = RUN_BADGES[run.status]
                                  const barColor = kind === 'active'
                                    ? 'var(--we-accent)'
                                    : kind === 'abnormal'
                                      ? 'var(--we-bad)'
                                      : kind === 'completed'
                                        ? 'var(--we-ok)'
                                        : kind === 'attention'
                                          ? 'var(--we-warn)'
                                          : 'var(--we-ink-4)'
                                  return (
                                    <div
                                      key={run.id}
                                      role="button"
                                      tabIndex={0}
                                      className={`we-batch-row${isSel ? ' is-selected' : ''}`}
                                      onClick={() => setSelectedRunId(run.id)}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter' || e.key === ' ') {
                                          e.preventDefault()
                                          setSelectedRunId(run.id)
                                        }
                                      }}
                                    >
                                      <div className="we-row-time schd-mono">
                                        {parts ? `${parts.hh}:${parts.mm}` : '—'}
                                      </div>

                                      <div className="we-row-main">
                                        <div className="we-row-title-line">
                                          <span className="we-row-title" title={run.task_name}>{run.task_name}</span>
                                          {run.trigger_type === 'manual' && <span className="schd-run-trigger">手动</span>}
                                          {run.origin_ref && (
                                            <span className="we-row-source schd-mono">#{shortCode(run.origin_ref)}</span>
                                          )}
                                        </div>
                                        <div className="we-row-scope">
                                          {run.error
                                            ? run.error
                                            : [
                                              run.action_id ? (actionNameMap.get(run.action_id) || run.action_id) : '定时调度',
                                              `执行人 ${run.owner_name}`,
                                            ].join(' · ')}
                                        </div>
                                      </div>

                                      <div className="we-row-right">
                                        <div className={`we-row-status st-${kind}`}>
                                          <i className="we-status-dot" />
                                          <span>{badge.text}</span>
                                        </div>
                                        <div className="we-progress-text schd-mono">
                                          {run.duration_ms != null ? fmtDuration(run.duration_ms) : kind === 'active' ? '运行中' : '—'}
                                        </div>
                                        <div className="we-hair-bar">
                                          <div
                                            className="we-hair-bar-fill"
                                            style={{ width: kind === 'active' ? '45%' : '100%', background: barColor }}
                                          />
                                        </div>
                                      </div>
                                    </div>
                                  )
                                })}
                              </div>
                            </div>
                          ))
                        )}
                      </div>
                    </section>

                    {/* 右侧：执行记录卷宗 */}
                    <aside className="we-paper-sheet we-dossier" aria-label="执行记录卷宗">
                      {selectedRun ? (() => {
                        const run = selectedRun
                        const kind = runStatusKind(run.status)
                        const badge = RUN_BADGES[run.status]
                        const fire = fireTime(run.planned_at)
                        const detail = runDetailLink(run.action_id, run.origin_ref)
                        const linkedTask = tasks.find((t) => t.id === run.task_id) || null

                        return (
                          <>
                            <div className="we-dossier-head">
                              <div className="we-dossier-top">
                                <span className={`we-dossier-badge badge-${kind}`}>
                                  <i className="we-status-dot" />
                                  {badge.text}
                                </span>
                                <span className="we-dossier-id schd-mono">
                                  {run.trigger_type === 'manual' ? '手动触发' : '定时调度'} · #{shortCode(run.id)}
                                </span>
                              </div>

                              <h2 className="we-dossier-title" title={run.task_name}>{run.task_name}</h2>
                              <p className="we-dossier-subtitle">
                                {fire ? `${fire.date} ${fire.time}` : '时间未记录'} · 执行人 {run.owner_name}
                              </p>

                              <div className="we-dossier-facts">
                                <div className="we-fact-item">
                                  <span>计划时刻</span>
                                  <strong className="schd-mono">{fire?.time ?? '—'}</strong>
                                </div>
                                <div className="we-fact-item">
                                  <span>执行耗时</span>
                                  <strong className="schd-mono">
                                    {run.duration_ms != null ? fmtDuration(run.duration_ms) : kind === 'active' ? '运行中' : '—'}
                                  </strong>
                                </div>
                                <div className="we-fact-item">
                                  <span>触发方式</span>
                                  <strong>{run.trigger_type === 'manual' ? '手动' : '定时'}</strong>
                                </div>
                              </div>
                            </div>

                            <div className="we-dossier-body">
                              <div className="we-d-section">
                                <div className="we-kv">
                                  <span>所属任务</span><em>{run.task_name}</em>
                                  <span>开始时间</span><em className="schd-mono">{fmtBj(run.started_at)}</em>
                                  <span>完成时间</span><em className="schd-mono">{fmtBj(run.finished_at)}</em>
                                  <span>执行编号</span>
                                  <em className="we-id-copy-wrap" title={run.id}>
                                    <span className="schd-mono">{shortCode(run.id)}</span>
                                    <button
                                      type="button"
                                      className={`we-copy-btn${copiedId === run.id ? ' is-copied' : ''}`}
                                      onClick={() => void handleCopy(run.id, '执行编号')}
                                    >
                                      {copiedId === run.id ? <><CheckOutlined /> 已复制</> : <><CopyOutlined /> 复制</>}
                                    </button>
                                  </em>
                                  {run.origin_ref && (
                                    <>
                                      <span>关联批次</span>
                                      <em className="we-id-copy-wrap" title={run.origin_ref}>
                                        <span className="schd-mono">{shortCode(run.origin_ref)}</span>
                                        <button
                                          type="button"
                                          className={`we-copy-btn${copiedId === run.origin_ref ? ' is-copied' : ''}`}
                                          onClick={() => void handleCopy(run.origin_ref!, '批次编号')}
                                        >
                                          {copiedId === run.origin_ref ? <><CheckOutlined /> 已复制</> : <><CopyOutlined /> 复制</>}
                                        </button>
                                      </em>
                                    </>
                                  )}
                                </div>
                              </div>

                              <div className="we-d-section is-last">
                                <div className="we-d-sec-head">
                                  <span>执行结论</span>
                                  <span className={run.status === 'failed' ? 'we-sec-bad' : ''}>{badge.text}</span>
                                </div>
                                {run.error ? (
                                  <div className="we-finding-card">
                                    <div className="we-finding-head">
                                      <span>失败原因</span>
                                    </div>
                                    <div className="we-finding-body">{run.error}</div>
                                  </div>
                                ) : (
                                  <p className="we-d-note">
                                    {run.status === 'success'
                                      ? '本次执行已完成结算，点击右下角可直接进入对应应用查看完整结果与报告。'
                                      : run.status === 'dispatched'
                                        ? '任务已派发至对应应用执行中，结算结果将自动回写。'
                                        : '本次计划未产出失败异常记录。'}
                                  </p>
                                )}
                              </div>
                            </div>

                            <div className="we-dossier-foot">
                              <div className="we-foot-left">
                                {linkedTask && (
                                  <button
                                    type="button"
                                    className="we-btn we-btn-ghost"
                                    onClick={() => {
                                      setSelectedTaskId(linkedTask.id)
                                      setView('tasks')
                                    }}
                                  >
                                    查看所属任务
                                  </button>
                                )}
                              </div>
                              <div className="we-foot-right">
                                {detail ? (
                                  <Link className="we-btn we-btn-dossier-primary" to={detail.to}>
                                    {detail.label} →
                                  </Link>
                                ) : linkedTask ? (
                                  <button
                                    type="button"
                                    className="we-btn we-btn-dossier-primary"
                                    onClick={() => void openRuns(linkedTask)}
                                  >
                                    完整历史 →
                                  </button>
                                ) : null}
                              </div>
                            </div>
                          </>
                        )
                      })() : (
                        <div className="we-empty-state" style={{ margin: 'auto' }}>
                          <h3>选择一条执行记录</h3>
                          <p>点击左侧任意历史记录，在此查看耗时、批次编号与结果详情入口。</p>
                        </div>
                      )}
                    </aside>
                  </div>
                </section>
              )}

              {/* ==================== 视图 3：任务定义 ==================== */}
              {view === 'definitions' && (
                <section className="we-workspace" aria-label="任务定义注册表">
                  <header className="we-masthead">
                    <div className="we-masthead-left">
                      <div className="we-kicker">
                        <span>TASK DEFINITIONS</span>
                        <i className="we-kicker-dot" />
                        <span>{todayHeaderDate}</span>
                        <i className="we-kicker-dot" />
                        <span>应用声明契约</span>
                      </div>
                      <div className="we-title-row">
                        <h1>任务定义</h1>
                        <span className="we-subtle-pill">由各应用部署注册 · 只读契约目录</span>
                      </div>
                    </div>

                    <div className="we-masthead-actions">
                      <div className="we-search-box">
                        <SearchOutlined aria-hidden="true" />
                        <input
                          type="search"
                          aria-label="搜索任务定义"
                          placeholder="搜索任务类型、full_id 或所属应用…"
                          value={defSearch}
                          onChange={(event) => setDefSearch(event.target.value)}
                        />
                      </div>
                    </div>
                  </header>

                  <div className="we-kpi-ledger">
                    <div className="we-kpi-cell">
                      <div className="we-kpi-label"><span>可用类型</span><span className="we-kpi-en">DEFINITIONS</span></div>
                      <div className="we-kpi-val">
                        <span className="we-kpi-num">{defStats.total}</span>
                        <span className="we-kpi-unit">种</span>
                      </div>
                      <div className="we-kpi-note">各应用通过 manifest 声明注册</div>
                    </div>
                    <div className="we-kpi-cell">
                      <div className="we-kpi-label"><span>所属应用</span><span className="we-kpi-en">APPS</span></div>
                      <div className="we-kpi-val">
                        <span className="we-kpi-num">{defStats.appsCount}</span>
                        <span className="we-kpi-unit">个</span>
                      </div>
                      <div className="we-kpi-note">已接入平台统一调度总线</div>
                    </div>
                    <div className="we-kpi-cell">
                      <div className="we-kpi-label"><span>累计引用</span><span className="we-kpi-en">REFERENCES</span></div>
                      <div className="we-kpi-val">
                        <span className="we-kpi-num">{defStats.totalRefs}</span>
                        <span className="we-kpi-unit">个任务</span>
                      </div>
                      <div className="we-kpi-note">正在使用上述契约的存量定时任务</div>
                    </div>
                    <div className="we-kpi-cell">
                      <div className="we-kpi-label"><span>待迁移契约</span><span className="we-kpi-en">MIGRATION</span></div>
                      <div className="we-kpi-val">
                        <span className={`we-kpi-num${defStats.mismatchCount > 0 ? ' is-alert' : ''}`}>
                          {defStats.mismatchCount}
                        </span>
                        <span className="we-kpi-unit">项</span>
                      </div>
                      <div className="we-kpi-note">存在旧版契约任务时需重新保存迁移</div>
                    </div>
                  </div>

                  <div className="we-split-grid">
                    <section className="we-paper-sheet we-ledger-sheet" aria-busy={definitionsLoading}>
                      <div className="we-ledger-toolbar">
                        <span className="we-toolbar-heading">已注册任务类型</span>
                        <span className="we-toolbar-meta">共 {filteredDefinitions.length} 种类型</span>
                      </div>

                      <div className="we-stream">
                        {definitionsLoading && !definitions.length ? (
                          <div className="we-empty-state"><Spin /><p>正在加载任务定义…</p></div>
                        ) : filteredDefinitions.length === 0 ? (
                          <div className="we-empty-state">
                            <h3>暂无已注册的任务类型</h3>
                            <p>由各应用在部署时声明并注册到平台调度中心。</p>
                          </div>
                        ) : (
                          filteredDefinitions.map((def) => {
                            const isSel = selectedDefinition?.full_id === def.full_id
                            return (
                              <div
                                key={def.full_id}
                                role="button"
                                tabIndex={0}
                                className={`schd-def-row${isSel ? ' is-selected' : ''}`}
                                onClick={() => setSelectedDefId(def.full_id)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault()
                                    setSelectedDefId(def.full_id)
                                  }
                                }}
                              >
                                <div className="we-row-main">
                                  <div className="we-row-title-line">
                                    <span className="we-row-title">{def.name}</span>
                                    <span className="schd-cron-chip schd-mono">{def.app_id}</span>
                                    <span className="we-pill we-pill-accent schd-mono">v{def.version}</span>
                                    {def.version_mismatch && <span className="we-pill we-pill-warn">待迁移</span>}
                                  </div>
                                  <div className="we-row-scope">{def.description || def.full_id}</div>
                                </div>

                                <div className="schd-def-row-right">
                                  <span className="schd-mono schd-def-ref">
                                    {def.reference_count > 0 ? `引用 ${def.reference_count} 个任务` : '未引用'}
                                  </span>
                                  <button
                                    type="button"
                                    className="we-link-btn"
                                    onClick={(event) => {
                                      event.stopPropagation()
                                      openCreateForDefinition(def)
                                    }}
                                  >
                                    去创建
                                  </button>
                                </div>
                              </div>
                            )
                          })
                        )}
                      </div>
                    </section>

                    <aside className="we-paper-sheet we-dossier" aria-label="任务定义卷宗">
                      {selectedDefinition ? (
                        <>
                          <div className="we-dossier-head">
                            <div className="we-dossier-top">
                              <span className={`we-dossier-badge ${selectedDefinition.version_mismatch ? 'badge-attention' : 'badge-completed'}`}>
                                <i className="we-status-dot" />
                                {selectedDefinition.version_mismatch ? '存在待迁移任务' : '契约就绪'}
                              </span>
                              <span className="we-dossier-id schd-mono">
                                {selectedDefinition.app_id} · v{selectedDefinition.version}
                              </span>
                            </div>

                            <h2 className="we-dossier-title">{selectedDefinition.name}</h2>
                            <p className="we-dossier-subtitle">
                              {selectedDefinition.description || selectedDefinition.full_id}
                            </p>

                            <div className="we-dossier-facts">
                              <div className="we-fact-item">
                                <span>契约版本</span>
                                <strong className="schd-mono">v{selectedDefinition.version}</strong>
                              </div>
                              <div className="we-fact-item">
                                <span>引用任务</span>
                                <strong className="schd-mono">{selectedDefinition.reference_count} 个</strong>
                              </div>
                              <div className="we-fact-item">
                                <span>执行队列</span>
                                <strong className="schd-mono" title={selectedDefinition.queue}>
                                  {selectedDefinition.queue.split('.').pop() || selectedDefinition.queue}
                                </strong>
                              </div>
                            </div>
                          </div>

                          <div className="we-dossier-body">
                            <div className="we-d-section">
                              <div className="we-kv">
                                <span>动作标识</span>
                                <em className="we-id-copy-wrap" title={selectedDefinition.full_id}>
                                  <span className="schd-mono">{selectedDefinition.full_id}</span>
                                  <button
                                    type="button"
                                    className={`we-copy-btn${copiedId === selectedDefinition.full_id ? ' is-copied' : ''}`}
                                    onClick={() => void handleCopy(selectedDefinition.full_id, '动作标识')}
                                  >
                                    {copiedId === selectedDefinition.full_id ? <><CheckOutlined /> 已复制</> : <><CopyOutlined /> 复制</>}
                                  </button>
                                </em>
                                <span>所属应用</span><em className="schd-mono">{selectedDefinition.app_id}</em>
                                <span>执行队列</span><em className="schd-mono">{selectedDefinition.queue}</em>
                              </div>
                            </div>

                            <div className="we-d-section is-last">
                              <DefinitionDetail definition={selectedDefinition} />
                            </div>
                          </div>

                          <div className="we-dossier-foot">
                            <div className="we-foot-left" />
                            <div className="we-foot-right">
                              <button
                                type="button"
                                className="we-btn we-btn-dossier-primary"
                                onClick={() => openCreateForDefinition(selectedDefinition)}
                              >
                                使用此类型新建 →
                              </button>
                            </div>
                          </div>
                        </>
                      ) : (
                        <div className="we-empty-state" style={{ margin: 'auto' }}>
                          <h3>选择一种任务定义</h3>
                          <p>点击左侧任务类型，在此查看可配置参数与契约详情。</p>
                        </div>
                      )}
                    </aside>
                  </div>
                </section>
              )}
            </main>
          </div>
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
          auditEntries={auditEntries}
          auditLoading={auditLoading}
          onClose={() => setRunsDrawerTask(null)}
        />
      </div>
    </ConfigProvider>
  )
}

export { RUN_BADGES, fmtBj, fmtDuration }
