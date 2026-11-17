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
  message,
} from 'antd'
import type { ColumnsType } from 'antd/es/table'
import type { DevicePatrolPreview, ManagedDevice } from '@netops/services/api'
import {
  CalendarOutlined,
  ClockCircleOutlined,
  DeleteOutlined,
  HistoryOutlined,
  InfoCircleOutlined,
  LeftOutlined,
  PlusOutlined,
  UnorderedListOutlined,
} from '@ant-design/icons'
import { useAuth } from '@netops/context/AuthContext'
import PatrolDeviceSelector from '@netops/components/devices/PatrolDeviceSelector'
import {
  buildCronPreview,
  patrolScopeApi,
  scheduledTaskApi,
  type ScheduledActionInfo,
  type ScheduledTask,
  type ScheduledTaskRun,
  type ScheduledTaskSchedule,
  type ScheduledTaskUpsert,
} from './api'
import './scheduledTask.css'

const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']

const RUN_BADGES: Record<ScheduledTaskRun['status'], { text: string; className: string }> = {
  dispatched: { text: '执行中', className: 'is-running' },
  success: { text: '成功', className: 'is-success' },
  failed: { text: '失败', className: 'is-failed' },
  stopped: { text: '已停止', className: 'is-stopped' },
}

function fmtMoment(value: string | null | undefined, withTime = true): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  const dateText = `${date.getMonth() + 1} 月 ${date.getDate()} 日`
  if (!withTime) return dateText
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${dateText} ${hh}:${mm}`
}

function fmtDuration(ms: number | null | undefined): string {
  if (ms == null || ms < 0) return ''
  const totalSeconds = Math.round(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return minutes > 0 ? `${minutes} 分 ${String(seconds).padStart(2, '0')} 秒` : `${seconds} 秒`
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
  save_baseline: false,
}

export default function ScheduledTaskApp() {
  const { user } = useAuth()
  const [view, setView] = useState<'tasks' | 'runs'>('tasks')
  const [tasks, setTasks] = useState<ScheduledTask[]>([])
  const [stats, setStats] = useState<ScheduledTaskOverviewStats | null>(null)
  const [runs, setRuns] = useState<ScheduledTaskRun[]>([])
  const [loading, setLoading] = useState(false)
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<'all' | 'enabled' | 'paused'>('all')
  const [drawer, setDrawer] = useState<DrawerState>({ open: false, editing: null })
  const [runsDrawerTask, setRunsDrawerTask] = useState<ScheduledTask | null>(null)
  const [drawerRuns, setDrawerRuns] = useState<ScheduledTaskRun[]>([])
  const [actions, setActions] = useState<ScheduledActionInfo[]>([])
  const [devices, setDevices] = useState<ManagedDevice[]>([])
  const [form, setForm] = useState({ ...emptyForm })
  const [actionId, setActionId] = useState('')
  const [saving, setSaving] = useState(false)
  const [preview, setPreview] = useState<DevicePatrolPreview | null>(null)
  const [previewPayload, setPreviewPayload] = useState('')
  const [previewing, setPreviewing] = useState(false)

  const reload = useCallback(async () => {
    setLoading(true)
    try {
      const overview = await scheduledTaskApi.overview()
      setTasks(overview.tasks)
      setStats(overview.stats)
      const myRuns = await scheduledTaskApi.myRuns(50)
      setRuns(myRuns)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void reload() }, [reload])
  useEffect(() => {
    scheduledTaskApi.actions()
      .then((items) => {
        setActions(items)
        setActionId((current) => current || items[0]?.full_id || '')
      })
      .catch(() => setActions([]))
  }, [])
  useEffect(() => {
    if (drawer.open && devices.length === 0) {
      patrolScopeApi.devices().then(setDevices).catch(() => setDevices([]))
    }
  }, [drawer.open, devices.length])

  const openCreate = () => {
    setForm({ ...emptyForm })
    setPreview(null)
    setPreviewPayload('')
    setDrawer({ open: true, editing: null })
  }

  const openEdit = (task: ScheduledTask) => {
    setForm({
      name: task.name,
      description: task.description || '',
      schedule_kind: task.schedule.kind,
      time_of_day: task.schedule.time_of_day,
      weekday: task.schedule.weekday ?? 0,
      month_day: task.schedule.month_day ?? 1,
      cron_expr: task.schedule.cron_expr || '',
      device_ids: Array.isArray(task.params?.device_ids) ? (task.params.device_ids as string[]) : [],
      save_baseline: Boolean(task.params?.save_baseline),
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

  /** 与巡检应用 buildPatrolPayload 同构的发起载荷（原始设计）。 */
  const buildPayload = useCallback(
    () => ({
      device_ids: form.device_ids.length ? form.device_ids : undefined,
      mode: 'production',
      save_baseline: form.save_baseline,
      launch_mode: 'direct',
      workflow_name: 'patrol-change-event',
    }),
    [form.device_ids, form.save_baseline],
  )

  const formError = useMemo(() => {
    if (!actionId) return '请选择任务类型'
    if (!form.name.trim()) return '请填写任务名称'
    if (form.device_ids.length === 0) return '请选择巡检范围'
    if (form.schedule_kind === 'cron' && !form.cron_expr.trim()) return '请填写 cron 表达式'
    return null
  }, [form, actionId])

  const payloadKey = useMemo(() => JSON.stringify(buildPayload()), [buildPayload])

  const runPreview = async () => {
    if (form.device_ids.length === 0) {
      message.warning('请先选择巡检设备')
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
    preview && previewPayload === payloadKey && preview.platform_readiness?.can_launch && preview.ready_count > 0,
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
      }
      if (drawer.editing) {
        await scheduledTaskApi.update(drawer.editing.id, payload)
        message.success('任务已更新')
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
    if (enabled) await scheduledTaskApi.resume(task.id)
    else await scheduledTaskApi.pause(task.id)
    await reload()
  }

  const removeTask = async (task: ScheduledTask) => {
    await scheduledTaskApi.remove(task.id)
    message.success('任务已删除')
    await reload()
  }

  const openRuns = async (task: ScheduledTask) => {
    setRunsDrawerTask(task)
    setDrawerRuns(await scheduledTaskApi.runs(task.id, 50))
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

  const columns: ColumnsType<ScheduledTask> = [
    {
      title: '任务名称',
      width: '28%',
      render: (_, task) => (
        <div>
          <div className="schd-cell-main">{task.name}</div>
          <div className="schd-cell-sub">{task.scope_summary} · 执行人 {task.owner_name}</div>
        </div>
      ),
    },
    { title: '执行频率', width: '13%', render: (_, task) => task.schedule.label },
    {
      title: '下次执行',
      width: '16%',
      render: (_, task) =>
        task.enabled ? (
          <span className="schd-num">{fmtMoment(task.next_fire_at)}</span>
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
            <span className="schd-num">{fmtMoment(run.planned_at)}</span>{' '}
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
                      content: '删除后不再自动执行；日程上的历史执行记录保留。',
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

  const runColumns: ColumnsType<ScheduledTaskRun> = [
    { title: '计划时间', width: '20%', render: (_, run) => <span className="schd-num">{fmtMoment(run.planned_at)}</span> },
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
            <button className={view === 'tasks' ? 'active' : ''} onClick={() => setView('tasks')}>
              <UnorderedListOutlined />
              <div>
                <strong>任务列表</strong>
                <small>{stats ? `${stats.total_count} 个任务 · ${stats.enabled_count} 个启用中` : '加载中…'}</small>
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
                  <div className="schd-eyebrow">SCHEDULED TASKS</div>
                  <h1>定时任务</h1>
                  <p>你的巡检自动化计划 · 仅本人可管理，执行时间线已向全员公开</p>
                </div>
              </div>
              {stats && (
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
                <Input
                  className="schd-search"
                  placeholder="搜索任务名称 / 设备…"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  allowClear
                />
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
          ) : (
            <>
              <div className="schd-heading">
                <div>
                  <div className="schd-eyebrow">EXECUTION HISTORY</div>
                  <h1>执行历史</h1>
                  <p>你的定时任务全部执行投影 · 点击「查看批次报告」跳转巡检批次详情</p>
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
          <PatrolDeviceSelector
            devices={devices}
            selected={form.device_ids}
            onChange={(ids) => { setForm({ ...form, device_ids: ids }); setPreview(null); setPreviewPayload('') }}
          />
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
              description={(preview.errors || []).slice(0, 3).map((item, index) => (
                <div key={index}>{typeof item === 'string' ? item : item.error || item.failure_code || '预检错误'}</div>
              ))}
            />
          )}
          <div className="schd-hint-inline">
            与「网络巡检」发起巡检完全同一条链路（先预检、后发起）；巡检命令沿用当前巡检模板。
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
          <div className="schd-switch-row">
            <Switch checked={form.save_baseline} onChange={(checked) => setForm({ ...form, save_baseline: checked })} />
            <span>巡检结果保存为配置基线</span>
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

export { RUN_BADGES, fmtMoment, fmtDuration }
