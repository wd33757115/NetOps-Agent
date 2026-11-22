import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  Alert,
  Button,
  Drawer,
  Dropdown,
  Input,
  InputNumber,
  Modal,
  Select,
  Switch,
  Table,
  Tag,
  Tooltip,
  message,
} from 'antd'
import type { ColumnsType } from 'antd/es/table'
import type { DeviceDynamicGroup, DevicePatrolPreview, ManagedDevice } from '@netops/services/api'
import type { ApiError } from '@netops/config/api'
import { inspectionDeviceApi } from '../../inspection/frontend/api'
import {
  AppstoreOutlined,
  CalendarOutlined,
  ClockCircleOutlined,
  DeleteOutlined,
  HistoryOutlined,
  InfoCircleOutlined,
  LeftOutlined,
  PlusOutlined,
  ScheduleOutlined,
  ThunderboltOutlined,
  UnorderedListOutlined,
} from '@ant-design/icons'
import { useAuth } from '@netops/context/AuthContext'
import PatrolDeviceSelector from '@netops/components/devices/PatrolDeviceSelector'
import {
  bjParts,
  buildCronPreview,
  fmtBj,
  patrolScopeApi,
  scheduledTaskApi,
  type ConcurrencyPolicy,
  type MisfirePolicy,
  type ScheduleEvent,
  type SchedulePlan,
  type ScheduledActionInfo,
  type ScheduledTask,
  type ScheduledTaskRun,
  type ScheduledTaskRunStatus,
  type ScheduledTaskSchedule,
  type ScheduledTaskUpsert,
  type SchedulerHealth,
  type TaskAuditEntry,
  type TaskDefinition,
} from './api'
import './scheduledTask.css'

const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']

const RUN_BADGES: Record<ScheduledTaskRunStatus, { text: string; className: string }> = {
  dispatched: { text: '执行中', className: 'is-running' },
  success: { text: '成功', className: 'is-success' },
  failed: { text: '失败', className: 'is-failed' },
  stopped: { text: '已停止', className: 'is-stopped' },
  skipped: { text: '已跳过', className: 'is-skipped' },
}

const MISFIRE_OPTIONS: { value: MisfirePolicy; label: string }[] = [
  { value: 'fire_once', label: '停机恢复后补发一次（默认）' },
  { value: 'skip', label: '错过即跳过' },
  { value: 'catch_up', label: '逐次补齐（上限 10 次）' },
  { value: 'latest_only', label: '只执行最新一次' },
]

const CONCURRENCY_OPTIONS: { value: ConcurrencyPolicy; label: string }[] = [
  { value: 'forbid', label: '禁止并发：上次未完成则跳过本次（默认）' },
  { value: 'allow', label: '允许并发执行' },
]

/** 调度计划表格用的策略短文案（Tag 展示）。 */
const MISFIRE_TAGS: Record<MisfirePolicy, { label: string; color?: string }> = {
  skip: { label: '跳过' },
  fire_once: { label: '补发一次', color: 'blue' },
  catch_up: { label: '按序补齐', color: 'purple' },
  latest_only: { label: '最近一次', color: 'cyan' },
}

const CONCURRENCY_TAGS: Record<ConcurrencyPolicy, { label: string; color?: string }> = {
  forbid: { label: '禁止并发', color: 'orange' },
  allow: { label: '允许并发', color: 'green' },
}

const AUDIT_ACTION_LABELS: Record<string, string> = {
  create: '创建任务',
  update: '更新任务',
  pause: '暂停任务',
  resume: '恢复任务',
  enable: '恢复任务',
  disable: '暂停任务',
  delete: '删除任务',
  trigger: '手动触发',
}

function auditActionLabel(action: string): string {
  if (AUDIT_ACTION_LABELS[action]) return AUDIT_ACTION_LABELS[action]
  const readable = action.replace(/[_-]+/g, ' ').trim()
  return readable || action || '未知操作'
}

/** 相对当前时刻的"xx 秒前"文本。 */
function secondsAgoText(seconds: number | null | undefined): string {
  if (seconds == null) return '—'
  if (seconds < 60) return `${seconds} 秒前`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时 ${minutes % 60} 分前`
  return `${Math.floor(hours / 24)} 天前`
}

function fmtDuration(ms: number | null | undefined): string {
  if (ms == null || ms < 0) return ''
  const totalSeconds = Math.round(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return minutes > 0 ? `${minutes} 分 ${String(seconds).padStart(2, '0')} 秒` : `${seconds} 秒`
}

/** 任务定义行展开详情：参数说明列表 + input_schema 格式化 JSON（只读）。 */
function DefinitionDetail({ definition }: { definition: TaskDefinition }) {
  const properties = useMemo(
    () => Object.entries(definition.input_schema?.properties ?? {}),
    [definition],
  )
  return (
    <div className="schd-def-detail">
      <div className="schd-def-meta">
        <span>调度入口</span>
        <code>{definition.task}</code>
        <span>队列</span>
        <code>{definition.queue}</code>
      </div>
      <div className="schd-def-block">
        <div className="schd-def-block-title">参数说明</div>
        {properties.length === 0 ? (
          <div className="schd-def-empty">该动作无输入参数</div>
        ) : (
          <ul className="schd-def-params">
            {properties.map(([key, prop]) => (
              <li key={key} className="schd-def-param">
                <div className="schd-def-param-head">
                  <code>{key}</code>
                  {prop.title && <span className="schd-def-param-name">{prop.title}</span>}
                  {prop['x-widget'] && <Tag className="schd-widget-tag">{prop['x-widget']}</Tag>}
                </div>
                {prop.description && <div className="schd-def-param-desc">{prop.description}</div>}
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="schd-def-block">
        <div className="schd-def-block-title">input_schema</div>
        <pre className="schd-json">{JSON.stringify(definition.input_schema ?? {}, null, 2)}</pre>
      </div>
    </div>
  )
}

interface DrawerState {
  open: boolean
  editing: ScheduledTask | null
}

const emptyForm = {
  name: '',
  description: '',
  schedule_kind: 'daily' as ScheduledTaskSchedule['kind'],
  time_of_day: '02:00',
  weekday: 0,
  month_day: 1,
  cron_expr: '',
  device_ids: [] as string[],
  group: '',
  dynamic_group_id: '',
  ticket_id: '',
  save_baseline: false,
  misfire_policy: 'fire_once' as MisfirePolicy,
  concurrency_policy: 'forbid' as ConcurrencyPolicy,
}

export default function ScheduledTaskApp() {
  const { user } = useAuth()
  const isAdmin = user?.role === 'admin'
  const [view, setView] = useState<'definitions' | 'tasks' | 'schedules' | 'runs'>('tasks')
  const [tasks, setTasks] = useState<ScheduledTask[]>([])
  const [stats, setStats] = useState<ScheduledTaskOverviewStats | null>(null)
  const [runs, setRuns] = useState<ScheduledTaskRun[]>([])
  const [definitions, setDefinitions] = useState<TaskDefinition[]>([])
  const [definitionsLoading, setDefinitionsLoading] = useState(true)
  const [schedules, setSchedules] = useState<SchedulePlan[]>([])
  const [scheduleTogglingId, setScheduleTogglingId] = useState<string | null>(null)
  const [defSearch, setDefSearch] = useState('')
  const [loading, setLoading] = useState(false)
  const [search, setSearch] = useState('')
  const [scope, setScope] = useState<'mine' | 'all'>('mine')
  const [filter, setFilter] = useState<'all' | 'enabled' | 'paused'>('all')
  const [drawer, setDrawer] = useState<DrawerState>({ open: false, editing: null })
  const [runsDrawerTask, setRunsDrawerTask] = useState<ScheduledTask | null>(null)
  const [drawerRuns, setDrawerRuns] = useState<ScheduledTaskRun[]>([])
  const [auditEntries, setAuditEntries] = useState<TaskAuditEntry[]>([])
  const [auditLoading, setAuditLoading] = useState(false)
  const [actions, setActions] = useState<ScheduledActionInfo[]>([])
  const [devices, setDevices] = useState<ManagedDevice[]>([])
  const [deviceGroups, setDeviceGroups] = useState<string[]>([])
  const [dynamicGroups, setDynamicGroups] = useState<DeviceDynamicGroup[]>([])
  const [form, setForm] = useState({ ...emptyForm })
  const [actionId, setActionId] = useState('')
  const [saving, setSaving] = useState(false)
  const [preview, setPreview] = useState<DevicePatrolPreview | null>(null)
  const [previewPayload, setPreviewPayload] = useState('')
  const [previewing, setPreviewing] = useState(false)
  const [health, setHealth] = useState<SchedulerHealth | null>(null)
  const [nowTick, setNowTick] = useState(() => Date.now())

  const reload = useCallback(async () => {
    setLoading(true)
    try {
      const [overview, list, plans, myRuns] = await Promise.all([
        scheduledTaskApi.overview(),
        scheduledTaskApi.tasks(scope),
        scheduledTaskApi.schedules(scope).catch(() => [] as SchedulePlan[]),
        scheduledTaskApi.myRuns(50),
      ])
      setStats(overview.stats)
      setTasks(list)
      setSchedules(plans)
      setRuns(myRuns)
    } finally {
      setLoading(false)
    }
  }, [scope])

  useEffect(() => { void reload() }, [reload])
  useEffect(() => {
    scheduledTaskApi.actions()
      .then((items) => {
        setActions(items)
        setActionId((current) => current || items[0]?.full_id || '')
      })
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
  useEffect(() => {
    if (!drawer.open) return
    // 与巡检应用同源的三份数据：设备清单、设备分组名、动态分组定义。失败静默降级为空选项。
    if (devices.length === 0) patrolScopeApi.devices().then(setDevices).catch(() => setDevices([]))
    if (deviceGroups.length === 0) {
      inspectionDeviceApi.groups().then(setDeviceGroups).catch(() => setDeviceGroups([]))
    }
    if (dynamicGroups.length === 0) {
      inspectionDeviceApi.dynamicGroups({ status: 'active' }).then(setDynamicGroups).catch(() => setDynamicGroups([]))
    }
  }, [drawer.open])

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

  /** 管理员代操作（操作他人任务）时，确认弹窗需注明记入审计。 */
  const proxyNote = useCallback(
    (task: ScheduledTask): string =>
      isAdmin && task.owner_id !== String(user?.id ?? '') ? '管理员代操作将记入审计。' : '',
    [isAdmin, user?.id],
  )

  const openCreate = () => {
    setForm({ ...emptyForm })
    setPreview(null)
    setPreviewPayload('')
    setDrawer({ open: true, editing: null })
  }

  /** 任务定义行入口：预选该动作后直接进入创建表单。 */
  const openCreateForDefinition = (definition: TaskDefinition) => {
    setForm({ ...emptyForm })
    setActionId(definition.full_id)
    setPreview(null)
    setPreviewPayload('')
    setDrawer({ open: true, editing: null })
  }

  const openEdit = (task: ScheduledTask) => {
    const paramsFilters = (task.params?.filters ?? null) as { group?: string } | null
    setForm({
      name: task.name,
      description: task.description || '',
      schedule_kind: task.schedules?.[0]?.schedule_kind ?? task.schedule_kind ?? 'daily',
      time_of_day: task.schedules?.[0]?.time_of_day ?? '02:00',
      weekday: task.schedules?.[0]?.weekday ?? 0,
      month_day: task.schedules?.[0]?.month_day ?? 1,
      cron_expr: task.schedules?.[0]?.cron_expr || '',
      device_ids: Array.isArray(task.params?.device_ids) ? (task.params.device_ids as string[]) : [],
      group: paramsFilters?.group || '',
      dynamic_group_id:
        typeof task.params?.dynamic_group_id === 'string' ? (task.params.dynamic_group_id as string) : '',
      ticket_id: typeof task.params?.ticket_id === 'string' ? (task.params.ticket_id as string) : '',
      save_baseline: Boolean(task.params?.save_baseline),
      misfire_policy: task.misfire_policy ?? 'fire_once',
      concurrency_policy: task.concurrency_policy ?? 'forbid',
    })
    setActionId(task.action_id)
    setPreview(null)
    setPreviewPayload('')
    setDrawer({ open: true, editing: task })
  }

  const cronPreview = useMemo(
    () =>
      buildCronPreview(
        form.schedule_kind,
        form.time_of_day,
        form.schedule_kind === 'weekly' ? form.weekday : null,
        form.schedule_kind === 'monthly' ? form.month_day : null,
        form.schedule_kind === 'cron' ? form.cron_expr : null,
      ),
    [form.schedule_kind, form.time_of_day, form.weekday, form.month_day, form.cron_expr],
  )

  /** 与巡检应用 buildPatrolPayload 同构的发起载荷（原始设计）：设备 / 动态分组 / 设备分组三种范围互斥。 */
  const buildPayload = useCallback(
    () => ({
      device_ids: form.device_ids.length ? form.device_ids : undefined,
      dynamic_group_id: form.device_ids.length ? undefined : form.dynamic_group_id || undefined,
      filters:
        form.device_ids.length || form.dynamic_group_id
          ? undefined
          : form.group
            ? { group: form.group }
            : undefined,
      mode: 'production',
      save_baseline: form.save_baseline,
      ticket_id: form.ticket_id.trim() || undefined,
      launch_mode: 'direct',
      workflow_name: 'patrol-change-event',
    }),
    [form.device_ids, form.dynamic_group_id, form.group, form.save_baseline, form.ticket_id],
  )

  const scopeReady = form.device_ids.length > 0 || Boolean(form.dynamic_group_id) || Boolean(form.group)

  const formError = useMemo(() => {
    if (!actionId) return '请选择任务类型'
    if (!form.name.trim()) return '请填写任务名称'
    if (!scopeReady) return '请选择巡检范围：指定设备或按分组发起'
    if (form.schedule_kind === 'cron' && !form.cron_expr.trim()) return '请填写 cron 表达式'
    return null
  }, [form, actionId, scopeReady])

  const payloadKey = useMemo(() => JSON.stringify(buildPayload()), [buildPayload])

  /** 范围/选项字段变更后作废预检结果（payload 指纹变化也会兜底拦截）。 */
  const updateScope = (patch: Partial<typeof emptyForm>) => {
    setForm((current) => ({ ...current, ...patch }))
    setPreview(null)
    setPreviewPayload('')
  }

  const runPreview = async () => {
    if (!scopeReady) {
      message.warning('请先选择巡检范围：指定设备或按分组发起')
      return
    }
    setPreviewing(true)
    try {
      const result = await patrolScopeApi.preview(buildPayload())
      setPreview(result)
      setPreviewPayload(payloadKey)
    } finally {
      setPreviewing(false)
    }
  }

  const previewReady = Boolean(
    preview
      && previewPayload === payloadKey
      && preview.platform_readiness?.can_launch
      && preview.ready_count > 0
      // 生产发起的第三道门禁：未发布检查项的设备每次触发都会 409，预检时直接拦截。
      && preview.check_item_mode !== false,
  )

  const submit = async () => {
    if (formError) { message.warning(formError); return }
    if (!previewReady) {
      message.warning('请先完成巡检预检，预检通过后才能保存任务')
      return
    }
    setSaving(true)
    try {
      const payload: ScheduledTaskUpsert = {
        name: form.name.trim(),
        description: form.description.trim() || null,
        schedule_kind: form.schedule_kind,
        time_of_day: form.time_of_day,
        weekday: form.schedule_kind === 'weekly' ? form.weekday : null,
        month_day: form.schedule_kind === 'monthly' ? form.month_day : null,
        cron_expr: form.schedule_kind === 'cron' ? form.cron_expr.trim() : null,
        action_id: actionId,
        params: buildPayload(),
        misfire_policy: form.misfire_policy,
        concurrency_policy: form.concurrency_policy,
      }
      if (drawer.editing) {
        await scheduledTaskApi.update(drawer.editing.id, payload)
        message.success('任务已更新，自动暂停状态将随保存清除')
      } else {
        await scheduledTaskApi.create(payload)
        message.success('任务已创建并启用')
      }
      setDrawer({ open: false, editing: null })
      await reload()
    } finally {
      setSaving(false)
    }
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
    if (enabled) await scheduledTaskApi.resume(task.id)
    else await scheduledTaskApi.pause(task.id)
    message.success(enabled ? '任务已恢复' : '任务已暂停')
    await reload()
  }

  /** 调度计划启停：PATCH schedules/{id}，成功后就地替换该行（并静默同步任务列表）。 */
  const toggleSchedule = async (plan: SchedulePlan, enabled: boolean) => {
    setScheduleTogglingId(plan.id)
    try {
      const updated = await scheduledTaskApi.updateSchedule(plan.id, { enabled })
      setSchedules((current) => current.map((item) => (item.id === updated.id ? updated : item)))
      message.success(enabled ? '计划已启用' : '计划已暂停')
      scheduledTaskApi.tasks(scope)
        .then((list) => setTasks(list))
        .catch(() => undefined)
    } catch (error) {
      const status = (error as ApiError).status
      if (status !== 401 && status !== 403 && !(status && status >= 500)) {
        message.error((error as ApiError).message || '更新调度计划失败')
      }
    } finally {
      setScheduleTogglingId(null)
    }
  }

  /** 从调度计划跳转作业列表：切到任务列表视图并按作业名过滤。 */
  const jumpToTasks = (plan: SchedulePlan) => {
    setSearch(plan.job_name)
    setView('tasks')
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
      if (filter === 'enabled' && !task.enabled) return false
      if (filter === 'paused' && task.enabled) return false
      if (!keyword) return true
      return (
        task.name.toLowerCase().includes(keyword) ||
        task.scope_summary.toLowerCase().includes(keyword)
      )
    })
  }, [tasks, search, filter])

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

  /** 调度计划按 next_fire_at 升序（暂停/待排期的排在最后）。 */
  const sortedSchedules = useMemo(() => {
    const withTime: SchedulePlan[] = []
    const withoutTime: SchedulePlan[] = []
    for (const plan of schedules) {
      if (plan.next_fire_at) withTime.push(plan)
      else withoutTime.push(plan)
    }
    withTime.sort(
      (a, b) => new Date(a.next_fire_at as string).getTime() - new Date(b.next_fire_at as string).getTime(),
    )
    return [...withTime, ...withoutTime]
  }, [schedules])

  const columns: ColumnsType<ScheduledTask> = [
    {
      title: '任务名称',
      width: '28%',
      render: (_, task) => (
        <div>
          <div className="schd-cell-main">{task.name}</div>
          <div className="schd-cell-sub">{task.scope_summary} · 执行人 {task.owner_name}</div>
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
        </div>
      ),
    },
    { title: '执行频率', width: '13%', render: (_, task) => task.schedules?.[0]?.frequency_label ?? task.frequency_label ?? '' },
    {
      title: '下次执行',
      width: '16%',
      render: (_, task) =>
        task.enabled ? (
          <span className="schd-num">{fmtBj(task.schedules?.[0]?.next_fire_at)}</span>
        ) : (
          <span className="schd-dim">已暂停</span>
        ),
    },
    {
      title: '上次执行',
      width: '25%',
      render: (_, task) => {
        const run = task.last_run
        if (!run) return <span className="schd-dim">尚未执行</span>
        const badge = RUN_BADGES[run.status]
        return (
          <span>
            <span className="schd-num">{fmtBj(run.planned_at)}</span>{' '}
            <span className={`schd-badge ${badge.className}`}>{badge.text}{run.duration_ms ? ` · ${fmtDuration(run.duration_ms)}` : ''}</span>
          </span>
        )
      },
    },
    {
      title: '状态',
      width: '9%',
      render: (_, task) => (
        <Switch checked={task.enabled} onChange={(checked) => void toggleEnabled(task, checked)} />
      ),
    },
    {
      title: '操作',
      width: '9%',
      align: 'right',
      render: (_, task) => (
        <span className="schd-row-actions">
          <Button type="text" size="small" onClick={() => void openEdit(task)}>编辑</Button>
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
                { key: 'runs', icon: <HistoryOutlined />, label: '执行历史' },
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
      title: '动作名称',
      width: '30%',
      render: (_, definition) => (
        <div>
          <div className="schd-cell-main">{definition.name}</div>
          <div className="schd-cell-sub schd-mono">{definition.full_id}</div>
        </div>
      ),
    },
    {
      title: '应用',
      width: '14%',
      render: (_, definition) => <code className="schd-inline-code">{definition.app_id}</code>,
    },
    {
      title: '版本',
      width: '9%',
      render: (_, definition) => <span className="schd-version-pill">v{definition.version}</span>,
    },
    {
      title: '引用任务数',
      width: '11%',
      render: (_, definition) =>
        definition.refs > 0 ? (
          <span className="schd-num">{definition.refs}</span>
        ) : (
          <span className="schd-dim">未引用</span>
        ),
    },
    {
      title: '描述',
      render: (_, definition) => (
        <span className="schd-def-desc" title={definition.description || undefined}>
          {definition.description || '—'}
        </span>
      ),
    },
    {
      title: '操作',
      width: '12%',
      render: (_, definition) => (
        <Button
          size="small"
          type="link"
          icon={<PlusOutlined />}
          onClick={() => openCreateForDefinition(definition)}
        >
          创建任务
        </Button>
      ),
    },
  ]

  const scheduleColumns: ColumnsType<SchedulePlan> = [
    {
      title: '任务名称',
      width: '14%',
      render: (_, plan) => (
        <div>
          <div className="schd-cell-main">{plan.job_name}</div>
          <div className="schd-cell-sub">执行人 {plan.owner_name}</div>
        </div>
      ),
    },
    {
      title: '计划名',
      width: '12%',
      render: (_, plan) => plan.name || <span className="schd-dim">—</span>,
    },
    {
      title: '频率',
      width: '14%',
      render: (_, plan) => (
        <div>
          <div>{plan.frequency_label}</div>
          <div className="schd-cell-sub schd-mono">{plan.cron_effective}</div>
        </div>
      ),
    },
    {
      title: '错过策略',
      width: '8%',
      render: (_, plan) => {
        const meta = MISFIRE_TAGS[plan.misfire_policy]
        return meta ? <Tag color={meta.color}>{meta.label}</Tag> : <span className="schd-dim">—</span>
      },
    },
    {
      title: '并发策略',
      width: '9%',
      render: (_, plan) => {
        const meta = CONCURRENCY_TAGS[plan.concurrency_policy]
        return meta ? <Tag color={meta.color}>{meta.label}</Tag> : <span className="schd-dim">—</span>
      },
    },
    {
      title: '时区',
      width: '8%',
      render: (_, plan) => <span className="schd-mono schd-dim">{plan.timezone || '—'}</span>,
    },
    {
      title: '下次执行',
      width: '12%',
      render: (_, plan) => {
        if (!plan.enabled) return <span className="schd-dim">已暂停</span>
        return plan.next_fire_at ? (
          <span className="schd-num">{fmtBj(plan.next_fire_at)}</span>
        ) : (
          <span className="schd-dim">待排期</span>
        )
      },
    },
    {
      title: '上次执行',
      width: '13%',
      render: (_, plan) => (
        <div>
          {plan.last_fired_at ? (
            <span className="schd-num">{fmtBj(plan.last_fired_at)}</span>
          ) : (
            <span className="schd-dim">尚未执行</span>
          )}
          {plan.consecutive_failures > 0 && (
            <Tooltip title="连续失败的任务可能不会恢复调度；请检查任务参数与执行环境">
              <div className="schd-fail-note">连续失败 {plan.consecutive_failures} 次</div>
            </Tooltip>
          )}
        </div>
      ),
    },
    {
      title: '计划启停',
      width: '6%',
      render: (_, plan) => (
        <Switch
          checked={plan.enabled}
          loading={scheduleTogglingId === plan.id}
          onChange={(checked) => void toggleSchedule(plan, checked)}
        />
      ),
    },
    {
      title: '操作',
      width: '4%',
      align: 'right',
      render: (_, plan) => (
        <Button type="link" size="small" className="schd-migrate-btn" onClick={() => jumpToTasks(plan)}>
          查看任务
        </Button>
      ),
    },
  ]

  const runColumns: ColumnsType<ScheduledTaskRun> = [
    {
      title: '计划时间',
      width: '20%',
      render: (_, run) => (
        <span className="schd-num">
          {fmtBj(run.planned_at)}
          {run.trigger_type === 'manual' && <span className="schd-run-trigger">手动</span>}
        </span>
      ),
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
      title: '报告',
      width: '24%',
      render: (_, run) =>
        run.origin_ref ? (
          <Link className="schd-report-link" to={`/apps/inspection?patrol_batch_id=${run.origin_ref}&patrol_view=online`}>
            查看批次报告
          </Link>
        ) : (
          <span className="schd-dim">—</span>
        ),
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
          <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>新建任务</Button>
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
            <div>
              <strong>定时任务</strong>
              <span>NETOPS WORKSPACE</span>
            </div>
          </div>
          <div className="schd-nav-label">巡检自动化</div>
          <nav className="schd-nav">
            <button className={view === 'definitions' ? 'active' : ''} onClick={() => setView('definitions')}>
              <AppstoreOutlined />
              <div>
                <strong>任务定义</strong>
                <small>平台注册表 · {definitions.length} 个动作</small>
              </div>
            </button>
            <button className={view === 'tasks' ? 'active' : ''} onClick={() => setView('tasks')}>
              <UnorderedListOutlined />
              <div>
                <strong>{scope === 'all' ? '全部任务' : '任务列表'}</strong>
                <small>
                  {scope === 'all'
                    ? `${tasks.length} 个任务 · 管理员视图`
                    : stats
                      ? `${stats.total_count} 个任务 · ${stats.enabled_count} 个启用中`
                      : '加载中…'}
                </small>
              </div>
            </button>
            <button className={view === 'schedules' ? 'active' : ''} onClick={() => setView('schedules')}>
              <ScheduleOutlined />
              <div>
                <strong>调度计划</strong>
                <small>
                  {scope === 'all'
                    ? `${schedules.length} 条计划 · 管理员视图`
                    : `${schedules.length} 条计划`}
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
          </nav>
          <div className="schd-sidebar-bottom">
            <div className={`schd-side-note${heartbeat?.stale ? ' is-stale' : ''}`}>
              <HeartOutlined />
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
          {view === 'definitions' ? (
            <>
              <div className="schd-heading">
                <div>
                  <div className="schd-eyebrow">TASK DEFINITIONS</div>
                  <h1>任务定义</h1>
                  <p>
                    各应用在部署中声明的可调度动作 · 点「创建任务」以此动作新建定时任务，点行展开参数说明与 input_schema
                  </p>
                </div>
              </div>
              <div className="schd-table-tools">
                <div className="schd-tools-left">
                  <Input
                    className="schd-search"
                    placeholder="搜索动作名称 / full_id / 应用…"
                    value={defSearch}
                    onChange={(event) => setDefSearch(event.target.value)}
                    allowClear
                  />
                </div>
                <div className="schd-tools-right">
                  <span className="schd-dim">共 {filteredDefinitions.length} 个动作</span>
                </div>
              </div>
              <div className="schd-card">
                <Table
                  rowKey="full_id"
                  size="middle"
                  loading={definitionsLoading}
                  columns={definitionColumns}
                  dataSource={filteredDefinitions}
                  pagination={false}
                  expandable={{
                    expandedRowRender: (definition) => <DefinitionDetail definition={definition} />,
                    expandRowByClick: true,
                  }}
                  locale={{ emptyText: '暂无任务定义；定义由各应用在部署中声明并注册到平台' }}
                />
              </div>
            </>
          ) : view === 'tasks' ? (
            <>
              <div className="schd-heading">
                <div>
                  <div className="schd-eyebrow">SCHEDULED TASKS</div>
                  <h1>定时任务</h1>
                  <p>
                    {scope === 'all'
                      ? '管理员视图 · 全部用户的定时任务，可代为编辑 / 暂停 / 删除，操作将记入审计'
                      : '你的巡检自动化计划 · 仅本人可管理，执行时间线已向全员公开'}
                  </p>
                </div>
              </div>
              {scope === 'mine' && stats && (
                <div className="schd-stat-strip">
                  <span className="schd-stat"><b>{stats.enabled_count}</b>启用中 / 共 {stats.total_count} 个</span>
                  <span className="schd-stat"><b>{stats.today_planned}</b>今日将执行</span>
                  <span className="schd-stat">
                    <b>{stats.last7_total}</b>最近 7 天{stats.success_rate != null ? ` · 成功率 ${stats.success_rate}%` : ''}
                  </span>
                  <span className="schd-stat">
                    <b className={stats.last7_failed ? 'is-danger' : ''}>{stats.last7_failed}</b>待处理失败
                  </span>
                </div>
              )}
              <div className="schd-table-tools">
                <div className="schd-tools-left">
                  <Input
                    className="schd-search"
                    placeholder="搜索任务名称 / 设备…"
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
                  locale={{ emptyText: '还没有定时任务；点右上角「新建任务」创建第一个巡检计划' }}
                />
              </div>
              <div className="schd-hint">
                <CalendarOutlined />
                任务启用后，其执行计划自动汇总到聊天左侧导航的「日程」，全员可见；此处暂停 / 恢复会实时同步到日程。
              </div>
            </>
          ) : view === 'schedules' ? (
            <>
              <div className="schd-heading">
                <div>
                  <div className="schd-eyebrow">SCHEDULE PLANS</div>
                  <h1>调度计划</h1>
                  <p>
                    {scope === 'all'
                      ? '管理员视图 · 全部用户的调度计划，可代为启停'
                      : '你的定时任务调度计划 · 按下次执行时间升序排列'}
                  </p>
                </div>
              </div>
              <div className="schd-table-tools">
                <div className="schd-tools-left">
                  {isAdmin && (
                    <div className="schd-modes" aria-label="计划范围">
                      {([['mine', '我的计划'], ['all', '全部计划']] as const).map(([value, label]) => (
                        <button key={value} className={scope === value ? 'active' : ''} onClick={() => setScope(value)}>
                          {label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <div className="schd-tools-right">
                  <span className="schd-tz-note">时间为北京时间（UTC+8）</span>
                </div>
              </div>
              <div className="schd-card">
                <Table
                  rowKey="id"
                  size="middle"
                  loading={loading}
                  columns={scheduleColumns}
                  dataSource={sortedSchedules}
                  pagination={false}
                  locale={{ emptyText: '暂无调度计划；创建定时任务后会在这里看到它的执行计划' }}
                />
              </div>
              <div className="schd-hint">
                <CalendarOutlined />
                暂停计划不会删除任务；恢复后调度器按错过策略继续排期，时间均为北京时间（UTC+8）。
              </div>
            </>
          ) : (
            <>
              <div className="schd-heading">
                <div>
                  <div className="schd-eyebrow">EXECUTION HISTORY</div>
                  <h1>执行历史</h1>
                  <p>你的定时任务全部执行投影 · 点击「查看批次报告」跳转巡检批次详情 · 时间为北京时间（UTC+8）</p>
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
          )}
        </main>
      </div>

      <Drawer
        title={drawer.editing ? '编辑定时任务' : '新建定时任务'}
        width={540}
        open={drawer.open}
        onClose={() => setDrawer({ open: false, editing: null })}
        footer={
          <div className="schd-drawer-footer">
            <Button onClick={() => setDrawer({ open: false, editing: null })}>取消</Button>
            <Button type="primary" loading={saving} onClick={() => void submit()}>
              {drawer.editing ? '保存修改' : '保存并启用'}
            </Button>
          </div>
        }
      >
        {drawer.editing?.paused_reason && (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 18 }}
            message="该任务已被系统自动暂停"
            description={`${drawer.editing.paused_reason}${
              drawer.editing.paused_reason.includes('版本')
                ? '；重新保存后将按当前动作版本迁移并恢复调度。'
                : ''
            }`}
          />
        )}
        <div className="schd-field">
          <label className="schd-label"><i className="schd-req">*</i>任务类型</label>
          <Select
            style={{ width: '100%' }}
            value={actionId || undefined}
            onChange={(value) => { setActionId(value); setPreview(null); setPreviewPayload('') }}
            options={actions.map((action) => ({ value: action.full_id, label: action.name }))}
            disabled={actions.length <= 1}
          />
          {actions.find((action) => action.full_id === actionId)?.description && (
            <div className="schd-hint-inline">{actions.find((action) => action.full_id === actionId)?.description}</div>
          )}
        </div>

        <div className="schd-field">
          <label className="schd-label"><i className="schd-req">*</i>任务名称</label>
          <Input
            value={form.name}
            onChange={(event) => setForm({ ...form, name: event.target.value })}
            placeholder="名称将展示在「日程」时间轴上，建议包含巡检对象"
          />
        </div>

        <div className="schd-field">
          <label className="schd-label"><i className="schd-req">*</i>巡检范围</label>
          <div className="schd-scope-help">指定设备，或使用分组发起；三者互斥，与「网络巡检」发起巡检同一条链路。</div>
          <PatrolDeviceSelector
            devices={devices}
            selected={form.device_ids}
            onChange={(ids) => updateScope({ device_ids: ids })}
          />
          <div className="schd-grid-2">
            <div>
              <label className="schd-label schd-label-sub">设备分组</label>
              <Select
                style={{ width: '100%' }}
                allowClear
                showSearch
                optionFilterProp="label"
                placeholder="按分组发起"
                value={form.group || undefined}
                disabled={form.device_ids.length > 0}
                onChange={(value) => updateScope({ group: value || '', dynamic_group_id: value ? '' : form.dynamic_group_id })}
                options={deviceGroups.map((group) => ({ value: group, label: group }))}
              />
            </div>
            <div>
              <label className="schd-label schd-label-sub">动态分组</label>
              <Select
                style={{ width: '100%' }}
                allowClear
                placeholder="按动态分组发起"
                value={form.dynamic_group_id || undefined}
                disabled={form.device_ids.length > 0}
                onChange={(value) => updateScope({ dynamic_group_id: value || '', group: value ? '' : form.group })}
                options={dynamicGroups.map((group) => ({ value: group.id, label: group.name }))}
              />
            </div>
          </div>
          <div className="schd-hint-inline">
            指定设备后分组自动失效；按分组发起时，每次执行按当期分组内设备解析范围。
          </div>
          <div style={{ marginTop: 10, display: 'flex', alignItems: 'center', gap: 10 }}>
            <Button size="small" loading={previewing} onClick={() => void runPreview()}>
              预检
            </Button>
            {preview && (
              <span className="schd-hint-inline">
                可巡检 {preview.ready_count} 台
                {preview.error_count ? ` · ${preview.error_count} 台未通过预检` : ''}
              </span>
            )}
          </div>
          {preview && previewReady && (
            <Alert type="success" showIcon style={{ marginTop: 10 }} message="预检通过，保存后将按此范围定时发起巡检" />
          )}
          {preview && !previewReady && (
            <Alert
              type="warning"
              showIcon
              style={{ marginTop: 10 }}
              message="预检未通过"
              description={
                <>
                  {preview.check_item_mode === false && (
                    <div>目标设备未发布检查项（无冻结运行包），生产巡检发起会被拒绝；请先在巡检应用完成检查项发布。</div>
                  )}
                  {(preview.errors || []).slice(0, 3).map((item, index) => (
                    <div key={index}>{typeof item === 'string' ? item : item.error || item.failure_code || '预检错误'}</div>
                  ))}
                </>
              }
            />
          )}
        </div>

        <div className="schd-field">
          <label className="schd-label">执行选项</label>
          <div className="schd-grid-2">
            <div>
              <label className="schd-label schd-label-sub">工单号</label>
              <Input
                placeholder="可选，随批次记录"
                value={form.ticket_id}
                onChange={(event) => updateScope({ ticket_id: event.target.value })}
              />
            </div>
            <div>
              <label className="schd-label schd-label-sub">保存为对比基线</label>
              <div className="schd-switch-row">
                <Switch checked={form.save_baseline} onChange={(checked) => updateScope({ save_baseline: checked })} />
                <span>本次结果存为后续对比基线</span>
              </div>
            </div>
          </div>
          <div className="schd-hint-inline">
            巡检命令沿用当前巡检模板；结果报告可在执行历史中按批次打开。
          </div>
        </div>

        <div className="schd-field">
          <label className="schd-label"><i className="schd-req">*</i>执行频率</label>
          <div className="schd-radio-cards">
            {(
              [
                ['daily', '每天'],
                ['weekly', '每周'],
                ['monthly', '每月'],
                ['cron', '自定义'],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={form.schedule_kind === value ? 'active' : ''}
                onClick={() => setForm({ ...form, schedule_kind: value })}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="schd-frequency-row">
            <span className="schd-dim">执行时间</span>
            <input
              type="time"
              className="schd-time"
              value={form.time_of_day}
              onChange={(event) => setForm({ ...form, time_of_day: event.target.value || '02:00' })}
            />
            {form.schedule_kind === 'weekly' && (
              <Select
                value={form.weekday}
                onChange={(value) => setForm({ ...form, weekday: value })}
                style={{ width: 110 }}
                options={WEEKDAYS.map((label, index) => ({ value: index, label }))}
              />
            )}
            {form.schedule_kind === 'monthly' && (
              <InputNumber
                min={1}
                max={31}
                value={form.month_day}
                onChange={(value) => setForm({ ...form, month_day: value ?? 1 })}
                addonAfter="日"
                style={{ width: 130 }}
              />
            )}
            <span className="schd-dim">Asia/Shanghai</span>
          </div>
          {form.schedule_kind === 'cron' && (
            <Input
              style={{ marginTop: 10 }}
              placeholder="cron 表达式：分 时 日 月 周（如 30 4 * * 1）"
              value={form.cron_expr}
              onChange={(event) => setForm({ ...form, cron_expr: event.target.value })}
            />
          )}
          {cronPreview && (
            <div className="schd-code">
              cron: {cronPreview}
              <span className="schd-dim">　（北京时间）</span>
            </div>
          )}
        </div>

        <div className="schd-field">
          <label className="schd-label">执行设置</label>
          <div className="schd-policy-grid">
            <div>
              <label className="schd-label">错过执行策略</label>
              <Select
                style={{ width: '100%' }}
                value={form.misfire_policy}
                onChange={(value) => setForm({ ...form, misfire_policy: value })}
                options={MISFIRE_OPTIONS}
              />
              <div className="schd-hint-inline">调度器停摆恢复后，对错过时间窗的处理方式</div>
            </div>
            <div>
              <label className="schd-label">并发策略</label>
              <Select
                style={{ width: '100%' }}
                value={form.concurrency_policy}
                onChange={(value) => setForm({ ...form, concurrency_policy: value })}
                options={CONCURRENCY_OPTIONS}
              />
              <div className="schd-hint-inline">上一次执行尚未完成时，是否继续发起本次执行</div>
            </div>
          </div>
          <div className="schd-notice">
            <InfoCircleOutlined />
            <span>
              <b>执行身份：</b>任务以创建者（当前账号 {user?.username}）的设备访问权限执行；权限变更后，下一次执行前会重新校验。
            </span>
          </div>
        </div>
      </Drawer>

      <Drawer
        title={runsDrawerTask ? `执行历史 · ${runsDrawerTask.name}` : '执行历史'}
        width={560}
        open={runsDrawerTask != null}
        onClose={() => setRunsDrawerTask(null)}
      >
        <Table
          rowKey="id"
          size="middle"
          columns={runColumns}
          dataSource={drawerRuns}
          pagination={false}
          locale={{ emptyText: '还没有执行记录' }}
        />
        <div className="schd-audit-section">
          <div className="schd-audit-title">操作审计</div>
          {auditLoading ? (
            <div className="schd-audit-empty">加载中…</div>
          ) : auditEntries.length === 0 ? (
            <div className="schd-audit-empty">暂无操作审计记录</div>
          ) : (
            <ul className="schd-audit-list">
              {auditEntries.map((entry) => (
                <li key={entry.id} className="schd-audit-item">
                  <div className="schd-audit-meta">
                    <span className="schd-audit-action">{auditActionLabel(entry.action)}</span>
                    <span className="schd-audit-actor">{entry.actor_name}</span>
                    <span className="schd-num schd-audit-time">{fmtBj(entry.created_at)}</span>
                  </div>
                  {entry.detail && <div className="schd-audit-detail">{entry.detail}</div>}
                </li>
              ))}
            </ul>
          )}
        </div>
      </Drawer>
    </div>
  )
}

interface ScheduledTaskOverviewStats {
  enabled_count: number
  total_count: number
  today_planned: number
  last7_total: number
  last7_success: number
  last7_failed: number
  success_rate: number | null
}

export { RUN_BADGES, fmtBj, fmtDuration }
