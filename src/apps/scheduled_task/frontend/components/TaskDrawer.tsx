import { useCallback, useEffect, useMemo, useState } from 'react'
import { Alert, Button, Drawer, Input, InputNumber, Select, Switch, message } from 'antd'
import { InfoCircleOutlined } from '@ant-design/icons'
import type { DeviceDynamicGroup, DevicePatrolPreview, ManagedDevice } from '@netops/services/api'
import PatrolDeviceSelector from '@netops/components/devices/PatrolDeviceSelector'
import { inspectionDeviceApi } from '../../../inspection/frontend/api'
import {
  buildCronPreview,
  patrolScopeApi,
  scheduledTaskApi,
  type ConcurrencyPolicy,
  type MisfirePolicy,
  type ScheduleKind,
  type ScheduledActionInfo,
  type ScheduledTask,
  type ScheduledTaskUpsert,
  type TaskDefinition,
  type TaskDefinitionSchemaProperty,
} from '../api'
import { CONCURRENCY_OPTIONS, MISFIRE_OPTIONS, WEEKDAYS } from '../utils'

const PATROL_ACTION_ID = 'inspection.launch_production'

const emptyForm = {
  name: '',
  description: '',
  schedule_kind: 'daily' as ScheduleKind,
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

export interface TaskDrawerProps {
  open: boolean
  editing: ScheduledTask | null
  initialActionId: string
  actions: ScheduledActionInfo[]
  definitions: TaskDefinition[]
  username?: string
  onClose: () => void
  onSaved: () => Promise<void>
}

function initialGenericParams(
  definition: TaskDefinition | undefined,
  existing?: Record<string, unknown> | null,
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  const props = definition?.input_schema?.properties ?? {}
  for (const [key, prop] of Object.entries(props)) {
    if (existing && key in existing) result[key] = existing[key]
    else if (prop.default !== undefined) result[key] = prop.default
  }
  return existing ? { ...existing, ...result } : result
}

export default function TaskDrawer({
  open,
  editing,
  initialActionId,
  actions,
  definitions,
  username,
  onClose,
  onSaved,
}: TaskDrawerProps) {
  const [form, setForm] = useState({ ...emptyForm })
  const [actionId, setActionId] = useState('')
  const [genericParams, setGenericParams] = useState<Record<string, unknown>>({})
  const [genericJsonDrafts, setGenericJsonDrafts] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [devices, setDevices] = useState<ManagedDevice[]>([])
  const [deviceGroups, setDeviceGroups] = useState<string[]>([])
  const [dynamicGroups, setDynamicGroups] = useState<DeviceDynamicGroup[]>([])
  const [preview, setPreview] = useState<DevicePatrolPreview | null>(null)
  const [previewPayload, setPreviewPayload] = useState('')
  const [previewing, setPreviewing] = useState(false)

  const currentDefinition = useMemo(
    () => definitions.find((item) => item.full_id === actionId),
    [definitions, actionId],
  )
  const isPatrolAction = actionId === PATROL_ACTION_ID

  // 每次打开抽屉时按 editing / initialActionId 重置表单
  useEffect(() => {
    if (!open) return
    if (editing) {
      const main = editing.schedules?.[0]
      const paramsFilters = (editing.params?.filters ?? null) as { group?: string } | null
      setForm({
        name: editing.name,
        description: editing.description || '',
        schedule_kind: main?.schedule_kind ?? 'daily',
        time_of_day: main?.time_of_day ?? '02:00',
        weekday: main?.weekday ?? 0,
        month_day: main?.month_day ?? 1,
        cron_expr: main?.cron_expr || '',
        device_ids: Array.isArray(editing.params?.device_ids) ? (editing.params.device_ids as string[]) : [],
        group: paramsFilters?.group || '',
        dynamic_group_id:
          typeof editing.params?.dynamic_group_id === 'string' ? (editing.params.dynamic_group_id as string) : '',
        ticket_id: typeof editing.params?.ticket_id === 'string' ? (editing.params.ticket_id as string) : '',
        save_baseline: Boolean(editing.params?.save_baseline),
        misfire_policy: main?.misfire_policy ?? 'fire_once',
        concurrency_policy: editing.concurrency_policy ?? 'forbid',
      })
      setActionId(editing.action_id)
      const def = definitions.find((item) => item.full_id === editing.action_id)
      setGenericParams(initialGenericParams(def, editing.params))
      setGenericJsonDrafts({})
    } else {
      const nextAction = initialActionId || actions[0]?.full_id || ''
      setForm({ ...emptyForm })
      setActionId(nextAction)
      const def = definitions.find((item) => item.full_id === nextAction)
      setGenericParams(initialGenericParams(def))
      setGenericJsonDrafts({})
    }
    setPreview(null)
    setPreviewPayload('')
  }, [open, editing, initialActionId, actions, definitions])

  // 巡检动作按需拉取设备与分组清单
  useEffect(() => {
    if (!open || !isPatrolAction) return
    if (devices.length === 0) patrolScopeApi.devices().then(setDevices).catch(() => setDevices([]))
    if (deviceGroups.length === 0) {
      inspectionDeviceApi.groups().then(setDeviceGroups).catch(() => setDeviceGroups([]))
    }
    if (dynamicGroups.length === 0) {
      inspectionDeviceApi
        .dynamicGroups({ status: 'active' })
        .then(setDynamicGroups)
        .catch(() => setDynamicGroups([]))
    }
  }, [open, isPatrolAction, devices.length, deviceGroups.length, dynamicGroups.length])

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

  /** 与巡检应用 buildPatrolPayload 同构的发起载荷：设备 / 动态分组 / 设备分组三种范围互斥。 */
  const buildPatrolPayload = useCallback(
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

  const schemaProperties = useMemo(
    () => Object.entries(currentDefinition?.input_schema?.properties ?? {}),
    [currentDefinition],
  )
  const requiredFields = useMemo(
    () => new Set(currentDefinition?.input_schema?.required ?? []),
    [currentDefinition],
  )

  const formError = useMemo(() => {
    if (!actionId) return '请选择任务类型'
    if (!form.name.trim()) return '请填写任务名称'
    if (isPatrolAction && !scopeReady) return '请选择巡检范围：指定设备或按分组发起'
    if (!isPatrolAction) {
      for (const field of requiredFields) {
        const value = genericParams[field]
        if (value === undefined || value === null || value === '') {
          const title = currentDefinition?.input_schema?.properties?.[field]?.title || field
          return `请填写必填参数「${title}」`
        }
      }
    }
    if (form.schedule_kind === 'cron' && !form.cron_expr.trim()) return '请填写 cron 表达式'
    return null
  }, [form, actionId, isPatrolAction, scopeReady, requiredFields, genericParams, currentDefinition])

  const payloadKey = useMemo(() => JSON.stringify(buildPatrolPayload()), [buildPatrolPayload])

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
      const result = await patrolScopeApi.preview(buildPatrolPayload())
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
      && preview.ready_count > 0,
  )

  const buildGenericPayload = (): Record<string, unknown> | null => {
    const out: Record<string, unknown> = { ...genericParams }
    for (const [key, raw] of Object.entries(genericJsonDrafts)) {
      if (!raw.trim()) {
        delete out[key]
        continue
      }
      try {
        out[key] = JSON.parse(raw)
      } catch {
        message.warning(`参数「${key}」不是合法的 JSON 格式`)
        return null
      }
    }
    return out
  }

  const submit = async () => {
    if (formError) {
      message.warning(formError)
      return
    }
    if (isPatrolAction && !previewReady) {
      message.warning('请先完成巡检预检，预检通过后才能保存任务')
      return
    }
    const params = isPatrolAction ? buildPatrolPayload() : buildGenericPayload()
    if (!params) return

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
        params,
        misfire_policy: form.misfire_policy,
        concurrency_policy: form.concurrency_policy,
      }
      if (editing) {
        await scheduledTaskApi.update(editing.id, payload)
        message.success('任务已更新，自动暂停状态将随保存清除')
      } else {
        await scheduledTaskApi.create(payload)
        message.success('任务已创建并启用')
      }
      onClose()
      await onSaved()
    } finally {
      setSaving(false)
    }
  }

  const renderSchemaField = (key: string, prop: TaskDefinitionSchemaProperty) => {
    const isRequired = requiredFields.has(key)
    const label = prop.title || key
    const value = genericParams[key]

    if (Array.isArray(prop.enum) && prop.enum.length > 0) {
      return (
        <div key={key} className="schd-field">
          <label className="schd-label">
            {isRequired && <i className="schd-req">*</i>}
            {label}
          </label>
          <Select
            style={{ width: '100%' }}
            allowClear={!isRequired}
            value={value as string | number | undefined}
            onChange={(val) => setGenericParams((prev) => ({ ...prev, [key]: val }))}
            options={prop.enum.map((opt) => ({ value: opt as string | number, label: String(opt) }))}
          />
          {prop.description && <div className="schd-hint-inline">{prop.description}</div>}
        </div>
      )
    }

    if (prop.type === 'boolean') {
      return (
        <div key={key} className="schd-field">
          <label className="schd-label">{label}</label>
          <div className="schd-switch-row">
            <Switch
              checked={Boolean(value)}
              onChange={(checked) => setGenericParams((prev) => ({ ...prev, [key]: checked }))}
            />
            {prop.description && <span>{prop.description}</span>}
          </div>
        </div>
      )
    }

    if (prop.type === 'number' || prop.type === 'integer') {
      return (
        <div key={key} className="schd-field">
          <label className="schd-label">
            {isRequired && <i className="schd-req">*</i>}
            {label}
          </label>
          <InputNumber
            style={{ width: '100%' }}
            precision={prop.type === 'integer' ? 0 : undefined}
            value={typeof value === 'number' ? value : undefined}
            onChange={(val) => setGenericParams((prev) => ({ ...prev, [key]: val ?? undefined }))}
          />
          {prop.description && <div className="schd-hint-inline">{prop.description}</div>}
        </div>
      )
    }

    if (prop.type === 'object' || prop.type === 'array') {
      const draft =
        key in genericJsonDrafts
          ? genericJsonDrafts[key]
          : value !== undefined
            ? JSON.stringify(value, null, 2)
            : ''
      return (
        <div key={key} className="schd-field">
          <label className="schd-label">
            {isRequired && <i className="schd-req">*</i>}
            {label}
          </label>
          <Input.TextArea
            rows={3}
            className="schd-mono"
            placeholder={prop.type === 'array' ? 'JSON 数组，例如 ["item-1"]' : 'JSON 对象，例如 {}'}
            value={draft}
            onChange={(event) =>
              setGenericJsonDrafts((prev) => ({ ...prev, [key]: event.target.value }))
            }
          />
          {prop.description && <div className="schd-hint-inline">{prop.description}</div>}
        </div>
      )
    }

    return (
      <div key={key} className="schd-field">
        <label className="schd-label">
          {isRequired && <i className="schd-req">*</i>}
          {label}
        </label>
        <Input
          value={typeof value === 'string' ? value : value == null ? '' : String(value)}
          onChange={(event) => setGenericParams((prev) => ({ ...prev, [key]: event.target.value }))}
          placeholder={prop.description || `请输入 ${label}`}
        />
        {prop.description && <div className="schd-hint-inline">{prop.description}</div>}
      </div>
    )
  }

  return (
    <Drawer
      title={editing ? '编辑定时任务' : '新建定时任务'}
      width={540}
      open={open}
      onClose={onClose}
      styles={{
        header: { background: '#FAF9F5', borderBottom: '1px solid #E5E0D5' },
        body: { background: '#FAF9F5' },
        footer: { background: '#F4F2EC', borderTop: '1px solid #E5E0D5' },
      }}
      footer={
        <div className="schd-drawer-footer">
          <Button onClick={onClose}>取消</Button>
          <Button type="primary" loading={saving} onClick={() => void submit()}>
            {editing ? '保存修改' : '保存并启用'}
          </Button>
        </div>
      }
    >
      {editing?.paused_reason && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 18 }}
          message="该任务已被系统自动暂停"
          description={`${editing.paused_reason}${
            editing.paused_reason.includes('版本')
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
          onChange={(value) => {
            setActionId(value)
            const def = definitions.find((item) => item.full_id === value)
            setGenericParams(initialGenericParams(def))
            setGenericJsonDrafts({})
            setPreview(null)
            setPreviewPayload('')
          }}
          options={actions.map((action) => ({ value: action.full_id, label: action.name }))}
          disabled={actions.length <= 1}
        />
        {actions.find((action) => action.full_id === actionId)?.description && (
          <div className="schd-hint-inline">
            {actions.find((action) => action.full_id === actionId)?.description}
          </div>
        )}
      </div>

      <div className="schd-field">
        <label className="schd-label"><i className="schd-req">*</i>任务名称</label>
        <Input
          value={form.name}
          onChange={(event) => setForm({ ...form, name: event.target.value })}
          placeholder="名称将展示在「日程」时间轴上，建议包含执行对象与用途"
        />
      </div>

      {isPatrolAction ? (
        <>
          <div className="schd-field">
            <label className="schd-label"><i className="schd-req">*</i>巡检范围</label>
            <div className="schd-scope-help">
              指定设备，或使用分组发起；三者互斥，与「网络巡检」发起巡检同一条链路。
            </div>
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
                  onChange={(value) =>
                    updateScope({ group: value || '', dynamic_group_id: value ? '' : form.dynamic_group_id })
                  }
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
                  onChange={(value) =>
                    updateScope({ dynamic_group_id: value || '', group: value ? '' : form.group })
                  }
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
              <Alert
                type="success"
                showIcon
                style={{ marginTop: 10 }}
                message="预检通过，保存后将按此范围定时发起巡检"
              />
            )}
            {preview && !previewReady && (
              <Alert
                type="warning"
                showIcon
                style={{ marginTop: 10 }}
                message="预检未通过"
                description={
                  <>
                    {!preview.platform_readiness?.can_launch && (
                      <div>巡检运行环境未通过准入检查，请检查平台服务状态。</div>
                    )}
                    {preview.platform_readiness?.can_launch && preview.ready_count === 0 && !(preview.errors || []).length && (
                      <div>当前范围内没有可巡检的设备，请核对目标分组、命令模板或连接配置。</div>
                    )}
                    {(preview.errors || []).slice(0, 3).map((item, index) => (
                      <div key={index}>
                        {typeof item === 'string' ? item : item.error || item.failure_code || '预检错误'}
                      </div>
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
                  <Switch
                    checked={form.save_baseline}
                    onChange={(checked) => updateScope({ save_baseline: checked })}
                  />
                  <span>本次结果存为后续对比基线</span>
                </div>
              </div>
            </div>
            <div className="schd-hint-inline">
              巡检命令沿用当前巡检模板；结果报告可在执行历史中按批次打开。
            </div>
          </div>
        </>
      ) : (
        <div className="schd-field">
          <label className="schd-label">动作参数</label>
          {schemaProperties.length === 0 ? (
            <div className="schd-hint-inline">该动作无需额外参数。</div>
          ) : (
            schemaProperties.map(([key, prop]) => renderSchemaField(key, prop))
          )}
        </div>
      )}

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
            <span className="schd-dim" style={{ marginLeft: 8 }}>（北京时间）</span>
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
            <b>执行身份：</b>任务以创建者（当前账号 {username}）的设备访问权限执行；权限变更后，下一次执行前会重新校验。
          </span>
        </div>
      </div>
    </Drawer>
  )
}
