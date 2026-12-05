import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert,
  Badge,
  Button,
  Card,
  Col,
  Drawer,
  Form,
  Input,
  Popconfirm,
  Row,
  Select,
  Space,
  Spin,
  Table,
  Tag,
  Typography,
  message,
} from 'antd'
import {
  DeleteOutlined,
  EditOutlined,
  EyeOutlined,
  FilterOutlined,
  PlusOutlined,
  ReloadOutlined,
} from '@ant-design/icons'
import { useMutation, useQuery } from 'react-query'
import {
  deviceApi,
  type DeviceDynamicGroup,
  type DeviceDynamicGroupOptionItem,
  type DeviceDynamicGroupPreview,
  type ManagedDevice,
} from '@netops/services/api'

interface DynamicGroupFormValues {
  name: string
  description?: string
  status?: string
}

interface DynamicGroupRule {
  id: string
  field: string
  values: string[]
}

interface DynamicGroupDrawerProps {
  open: boolean
  onClose: () => void
  isMobile: boolean
  dynamicGroups: DeviceDynamicGroup[]
  refetchDynamicGroups: () => Promise<unknown>
  currentFilterSelector: Record<string, unknown>
}

const FIELD_DEFINITIONS: Array<{ value: string; label: string; placeholder: string }> = [
  { value: 'vendor', label: '厂商', placeholder: '例如 Huawei、Cisco、H3C' },
  { value: 'platform', label: '平台', placeholder: '例如 vrp、ios、nxos、comware' },
  { value: 'device_type', label: '设备类型', placeholder: '例如 router、switch、firewall' },
  { value: 'model', label: '型号', placeholder: '选择或输入设备型号' },
  { value: 'family', label: '设备族', placeholder: '选择或输入设备族' },
  { value: 'site', label: '站点', placeholder: '选择或输入机房/站点' },
  { value: 'role', label: '角色', placeholder: '例如 core、access、edge' },
  { value: 'groups', label: '静态分组', placeholder: '选择或输入已有静态分组名称' },
  { value: 'last_connection_status', label: '连接状态', placeholder: '选择连接状态' },
  { value: 'device_name', label: '设备名称', placeholder: '选择或输入精确设备名称' },
]

const FIELD_LABEL_MAP: Record<string, string> = {
  ...Object.fromEntries(FIELD_DEFINITIONS.map(item => [item.value, item.label])),
  group: '静态分组',
  status: '设备状态',
}

const CONNECTION_STATUS_LABELS: Record<string, string> = {
  connected: '已连接',
  failed: '连接失败',
  preflight_failed: '预检失败',
  unknown: '未知',
}

const DEVICE_STATUS_LABELS: Record<string, string> = {
  active: '启用',
  disabled: '停用',
}

const extractErrorMessage = (error: any, fallback: string) => {
  const detail = error?.response?.data?.detail
  if (!detail) return error?.message || fallback
  if (typeof detail === 'string') return detail
  if (Array.isArray(detail?.errors) && detail.errors.length) {
    return `${detail.message || fallback}：${detail.errors.join('；')}`
  }
  return detail.message || fallback
}

const createRuleId = () => `${Date.now()}-${Math.random().toString(16).slice(2)}`

const normalizeSelectorField = (field: string) => (field === 'group' ? 'groups' : field)

const selectorToRules = (selector?: Record<string, unknown>): DynamicGroupRule[] => {
  if (!selector) return []
  const merged = new Map<string, string[]>()
  Object.entries(selector).forEach(([rawField, value]) => {
    if (value === undefined || value === null || value === '') return
    const field = normalizeSelectorField(rawField)
    const nextValues = (Array.isArray(value) ? value : [value])
      .map(item => String(item).trim())
      .filter(Boolean)
    if (!nextValues.length) return
    const existing = merged.get(field) || []
    nextValues.forEach(item => {
      if (!existing.includes(item)) existing.push(item)
    })
    merged.set(field, existing)
  })
  return Array.from(merged.entries()).map(([field, values]) => ({
    id: createRuleId(),
    field,
    values,
  }))
}

const rulesToSelector = (rules: DynamicGroupRule[]): Record<string, unknown> => {
  const selector: Record<string, unknown> = {}
  rules.forEach(rule => {
    const field = rule.field.trim()
    const values = Array.from(new Set((rule.values || []).map(item => item.trim()).filter(Boolean)))
    if (!field || values.length === 0) return
    selector[field] = values.length === 1 ? values[0] : values
  })
  return selector
}

const formatValueLabel = (field: string, value: string) => {
  if (field === 'last_connection_status' && CONNECTION_STATUS_LABELS[value]) {
    return `${CONNECTION_STATUS_LABELS[value]} (${value})`
  }
  if (field === 'status' && DEVICE_STATUS_LABELS[value]) {
    return `${DEVICE_STATUS_LABELS[value]} (${value})`
  }
  return value
}

const renderSelectorSummary = (selector?: Record<string, unknown>) => {
  const rules = selectorToRules(selector)
  if (!rules.length) {
    return <Typography.Text type="secondary">未配置条件</Typography.Text>
  }
  return (
    <Space wrap size={[6, 6]}>
      {rules.map((rule, index) => (
        <React.Fragment key={`${rule.field}-${index}`}>
          {index > 0 && <Typography.Text type="secondary">且</Typography.Text>}
          <Tag color="blue" style={{ marginInlineEnd: 0 }}>
            <strong>{FIELD_LABEL_MAP[rule.field] || rule.field}</strong>
            {' = '}
            {rule.values.map(val => formatValueLabel(rule.field, val)).join(' 或 ')}
          </Tag>
        </React.Fragment>
      ))}
    </Space>
  )
}

const previewDeviceColumns = [
  { title: '设备名称', dataIndex: 'device_name', width: 180 },
  { title: '管理 IP', dataIndex: 'ip', width: 130 },
  { title: '厂商', dataIndex: 'vendor', width: 100, render: (v: string) => v || '-' },
  { title: '型号', dataIndex: 'model', width: 150, render: (v: string) => v || '-' },
  { title: '平台', dataIndex: 'platform', width: 100, render: (v: string) => v || '-' },
  { title: '站点', dataIndex: 'site', width: 110, render: (v: string) => v || '-' },
  { title: '角色', dataIndex: 'role', width: 100, render: (v: string) => v || '-' },
  {
    title: '静态分组',
    dataIndex: 'groups',
    render: (value: string[]) =>
      value?.length ? <Space wrap size={[4, 4]}>{value.map(item => <Tag key={item}>{item}</Tag>)}</Space> : '-',
  },
]

const DynamicGroupDrawer: React.FC<DynamicGroupDrawerProps> = ({
  open,
  onClose,
  isMobile,
  dynamicGroups,
  refetchDynamicGroups,
  currentFilterSelector,
}) => {
  const [form] = Form.useForm<DynamicGroupFormValues>()
  const [editingGroup, setEditingGroup] = useState<DeviceDynamicGroup | null>(null)
  const [rules, setRules] = useState<DynamicGroupRule[]>([])
  const [selectorJson, setSelectorJson] = useState('{}')
  const [jsonError, setJsonError] = useState<string | null>(null)
  const [livePreview, setLivePreview] = useState<DeviceDynamicGroupPreview | null>(null)
  const [livePreviewLoading, setLivePreviewLoading] = useState(false)
  const [livePreviewError, setLivePreviewError] = useState<string | null>(null)
  const [savedGroupPreview, setSavedGroupPreview] = useState<DeviceDynamicGroupPreview | null>(null)
  const autoFieldAppliedRef = useRef(false)
  const previewSeqRef = useRef(0)

  const {
    data: fieldOptionsData,
    isLoading: optionsLoading,
    refetch: refetchOptions,
  } = useQuery(['device-dynamic-group-options'], () => deviceApi.dynamicGroupOptions(), {
    enabled: open,
    refetchOnWindowFocus: false,
  })

  const fieldOptionsMap = useMemo(() => fieldOptionsData?.fields || {}, [fieldOptionsData])
  const activeDeviceCount = fieldOptionsData?.active_device_count ?? 0

  const defaultField = useMemo(() => {
    for (const def of FIELD_DEFINITIONS) {
      if ((fieldOptionsMap[def.value] || []).length > 0) {
        return def.value
      }
    }
    return 'vendor'
  }, [fieldOptionsMap])

  const normalizedFilterSelector = useMemo(() => {
    const next: Record<string, unknown> = {}
    Object.entries(currentFilterSelector || {}).forEach(([key, value]) => {
      if (key === 'status') return
      if (value === undefined || value === null || value === '') return
      next[normalizeSelectorField(key)] = value
    })
    return next
  }, [currentFilterSelector])

  const filterRuleCount = useMemo(
    () => Object.keys(normalizedFilterSelector).length,
    [normalizedFilterSelector],
  )

  const activeSelector = useMemo(() => rulesToSelector(rules), [rules])
  const activeSelectorKey = useMemo(() => JSON.stringify(activeSelector), [activeSelector])

  const syncRules = (nextRules: DynamicGroupRule[]) => {
    setRules(nextRules)
    setSelectorJson(JSON.stringify(rulesToSelector(nextRules), null, 2))
    setJsonError(null)
  }

  const resetToCreate = (useCurrentFilters = false) => {
    setEditingGroup(null)
    setSavedGroupPreview(null)
    setJsonError(null)
    const seedSelector = useCurrentFilters ? normalizedFilterSelector : {}
    const seedRules = selectorToRules(seedSelector)
    const initialRules =
      seedRules.length > 0
        ? seedRules
        : [{ id: createRuleId(), field: defaultField, values: [] }]
    autoFieldAppliedRef.current = seedRules.length > 0
    syncRules(initialRules)
    form.setFieldsValue({
      name: '',
      description: '',
      status: 'active',
    })
  }

  useEffect(() => {
    if (!open) return
    resetToCreate(filterRuleCount > 0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  useEffect(() => {
    if (!open || editingGroup || autoFieldAppliedRef.current || !fieldOptionsData) return
    if (rules.length === 1 && rules[0].values.length === 0 && rules[0].field !== defaultField) {
      autoFieldAppliedRef.current = true
      syncRules([{ ...rules[0], field: defaultField }])
    } else {
      autoFieldAppliedRef.current = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editingGroup, fieldOptionsData, defaultField])

  useEffect(() => {
    if (!open) return
    const parsedSelector = JSON.parse(activeSelectorKey) as Record<string, unknown>
    if (Object.keys(parsedSelector).length === 0) {
      previewSeqRef.current += 1
      setLivePreview(null)
      setLivePreviewLoading(false)
      setLivePreviewError(null)
      return
    }
    const seq = ++previewSeqRef.current
    setLivePreviewLoading(true)
    setLivePreviewError(null)
    const timer = window.setTimeout(async () => {
      try {
        const result = await deviceApi.previewDynamicGroupSelector(parsedSelector, 100)
        if (seq !== previewSeqRef.current) return
        setLivePreview(result)
      } catch (error: any) {
        if (seq !== previewSeqRef.current) return
        setLivePreview(null)
        setLivePreviewError(extractErrorMessage(error, '实时预览失败'))
      } finally {
        if (seq === previewSeqRef.current) {
          setLivePreviewLoading(false)
        }
      }
    }, 250)
    return () => window.clearTimeout(timer)
  }, [open, activeSelectorKey])

  const saveDynamicGroup = useMutation(
    async (values: DynamicGroupFormValues) => {
      if (jsonError) {
        throw new Error(jsonError)
      }
      if (Object.keys(activeSelector).length === 0) {
        throw new Error('请至少添加一条包含有效值的匹配条件')
      }
      return deviceApi.saveDynamicGroup(
        {
          name: values.name.trim(),
          description: values.description?.trim() || undefined,
          selector: activeSelector,
          status: values.status || 'active',
        },
        editingGroup?.id,
      )
    },
    {
      onSuccess: async result => {
        const wasEditing = Boolean(editingGroup)
        message.success(wasEditing ? `动态分组「${result.group.name}」已更新` : `动态分组「${result.group.name}」已创建`)
        await Promise.all([refetchDynamicGroups(), refetchOptions()])
        resetToCreate(false)
      },
      onError: (error: any) => message.error(extractErrorMessage(error, '保存动态分组失败')),
    },
  )

  const deleteDynamicGroup = useMutation((groupId: string) => deviceApi.deleteDynamicGroup(groupId), {
    onSuccess: async result => {
      message.success(`已删除动态分组「${result.group?.name || ''}」`)
      if (editingGroup?.id === result.group?.id) {
        resetToCreate(false)
      }
      if (savedGroupPreview?.group?.id === result.group?.id) {
        setSavedGroupPreview(null)
      }
      await refetchDynamicGroups()
    },
    onError: (error: any) => message.error(extractErrorMessage(error, '删除动态分组失败')),
  })

  const setDynamicGroupStatus = useMutation(
    ({ groupId, status }: { groupId: string; status: string }) =>
      deviceApi.setDynamicGroupStatus(groupId, status),
    {
      onSuccess: async result => {
        message.success(
          `动态分组「${result.group?.name || ''}」已${result.group?.status === 'active' ? '启用' : '停用'}`,
        )
        await refetchDynamicGroups()
        if (savedGroupPreview?.group?.id === result.group?.id) {
          previewSavedGroup.mutate(result.group.id)
        }
      },
      onError: (error: any) => message.error(extractErrorMessage(error, '更新动态分组状态失败')),
    },
  )

  const previewSavedGroup = useMutation(
    (groupId: string) => deviceApi.previewDynamicGroup(groupId, { limit: 100 }),
    {
      onSuccess: setSavedGroupPreview,
      onError: (error: any) => message.error(extractErrorMessage(error, '查看分组设备失败')),
    },
  )

  const startEditGroup = (group: DeviceDynamicGroup) => {
    setEditingGroup(group)
    setSavedGroupPreview(null)
    autoFieldAppliedRef.current = true
    const parsedRules = selectorToRules(group.selector || {})
    syncRules(parsedRules.length ? parsedRules : [{ id: createRuleId(), field: defaultField, values: [] }])
    form.setFieldsValue({
      name: group.name,
      description: group.description || '',
      status: group.status || 'active',
    })
  }

  const usedFields = useMemo(() => new Set(rules.map(rule => rule.field)), [rules])

  const nextAvailableField = useMemo(() => {
    const withValues = FIELD_DEFINITIONS.find(
      def => !usedFields.has(def.value) && (fieldOptionsMap[def.value] || []).length > 0,
    )
    if (withValues) return withValues.value
    const fallback = FIELD_DEFINITIONS.find(def => !usedFields.has(def.value))
    return fallback?.value || null
  }, [usedFields, fieldOptionsMap])

  const addRule = () => {
    if (!nextAvailableField) {
      message.info('已添加全部可用属性条件')
      return
    }
    autoFieldAppliedRef.current = true
    syncRules([...rules, { id: createRuleId(), field: nextAvailableField, values: [] }])
  }

  const updateRule = (id: string, patch: Partial<DynamicGroupRule>) => {
    autoFieldAppliedRef.current = true
    syncRules(
      rules.map(rule => {
        if (rule.id !== id) return rule
        if (patch.field && patch.field !== rule.field) {
          return { ...rule, field: patch.field, values: [] }
        }
        return { ...rule, ...patch }
      }),
    )
  }

  const removeRule = (id: string) => {
    autoFieldAppliedRef.current = true
    const remaining = rules.filter(rule => rule.id !== id)
    syncRules(remaining.length ? remaining : [{ id: createRuleId(), field: defaultField, values: [] }])
  }

  const applyCurrentFilters = () => {
    const filterRules = selectorToRules(normalizedFilterSelector)
    if (!filterRules.length) {
      message.info('当前设备列表未设置可用于动态分组的筛选条件')
      return
    }
    autoFieldAppliedRef.current = true
    syncRules(filterRules)
    message.success(`已带入当前列表的 ${filterRules.length} 条筛选条件`)
  }

  const applySelectorJson = (raw: string) => {
    const text = raw.trim()
    if (!text) {
      setJsonError('选择器 JSON 不能为空')
      return
    }
    try {
      const parsed = JSON.parse(text)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setJsonError('选择器 JSON 必须是一个对象，例如 {"vendor": "Huawei"}')
        return
      }
      const parsedRules = selectorToRules(parsed as Record<string, unknown>)
      setJsonError(null)
      setRules(parsedRules.length ? parsedRules : [{ id: createRuleId(), field: defaultField, values: [] }])
    } catch {
      setJsonError('JSON 格式有误，请检查引号、逗号和大括号')
    }
  }

  const getValueOptionsForField = (field: string): Array<{ value: string; label: string }> => {
    const fromInventory: DeviceDynamicGroupOptionItem[] = fieldOptionsMap[field] || []
    if (field === 'last_connection_status') {
      const counts = new Map(fromInventory.map(item => [item.value, item.count]))
      const orderedKeys = Array.from(
        new Set([...Object.keys(CONNECTION_STATUS_LABELS), ...fromInventory.map(item => item.value)]),
      )
      return orderedKeys.map(val => {
        const count = counts.get(val) || 0
        const base = formatValueLabel(field, val)
        return {
          value: val,
          label: count > 0 ? `${base} · ${count} 台` : base,
        }
      })
    }
    return fromInventory.map(item => ({
      value: item.value,
      label: `${item.value}（${item.count} 台）`,
    }))
  }

  const getFieldSelectOptions = (currentField: string) => {
    const base = FIELD_DEFINITIONS.map(def => {
      const count = (fieldOptionsMap[def.value] || []).length
      const inUseElsewhere = usedFields.has(def.value) && def.value !== currentField
      const suffix = inUseElsewhere
        ? '（已添加）'
        : count > 0
          ? `（${count} 个可选值）`
          : def.value === 'last_connection_status'
            ? ''
            : '（暂无已填值）'
      return {
        value: def.value,
        label: `${def.label}${suffix}`,
        disabled: inUseElsewhere,
      }
    })
    if (currentField && !FIELD_DEFINITIONS.some(def => def.value === currentField)) {
      base.push({
        value: currentField,
        label: `${FIELD_LABEL_MAP[currentField] || currentField}（历史字段）`,
        disabled: false,
      })
    }
    return base
  }

  const dynamicGroupColumns = [
    {
      title: '分组名称',
      dataIndex: 'name',
      width: 190,
      render: (value: string, row: DeviceDynamicGroup) => (
        <Space direction="vertical" size={2}>
          <Typography.Text strong>{value}</Typography.Text>
          {row.description && (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {row.description}
            </Typography.Text>
          )}
        </Space>
      ),
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 90,
      render: (value: string) => (
        <Tag color={value === 'active' ? 'green' : 'default'}>{value === 'active' ? '启用' : '停用'}</Tag>
      ),
    },
    {
      title: '匹配条件',
      dataIndex: 'selector',
      render: (value: Record<string, unknown>) => renderSelectorSummary(value),
    },
    {
      title: '匹配设备',
      dataIndex: 'matched_count',
      width: 120,
      render: (value: number | undefined, row: DeviceDynamicGroup) => {
        const count = typeof value === 'number' ? value : 0
        return (
          <Button
            type="link"
            size="small"
            style={{ padding: 0 }}
            onClick={() => previewSavedGroup.mutate(row.id)}
          >
            {row.status === 'active' ? `${count} 台` : `启用后 ${count} 台`}
          </Button>
        )
      },
    },
    {
      title: '操作',
      width: 240,
      render: (_: unknown, row: DeviceDynamicGroup) => (
        <Space size={4} wrap>
          <Button size="small" icon={<EditOutlined />} onClick={() => startEditGroup(row)}>
            编辑
          </Button>
          <Button
            size="small"
            icon={<EyeOutlined />}
            loading={previewSavedGroup.isLoading && savedGroupPreview?.group?.id === row.id}
            onClick={() => previewSavedGroup.mutate(row.id)}
          >
            设备
          </Button>
          <Button
            size="small"
            onClick={() =>
              setDynamicGroupStatus.mutate({
                groupId: row.id,
                status: row.status === 'active' ? 'disabled' : 'active',
              })
            }
          >
            {row.status === 'active' ? '停用' : '启用'}
          </Button>
          <Popconfirm
            title={`确认删除动态分组「${row.name}」？`}
            description="删除分组不会删除设备资产本身。"
            okText="删除"
            cancelText="取消"
            okButtonProps={{ danger: true }}
            onConfirm={() => deleteDynamicGroup.mutate(row.id)}
          >
            <Button size="small" danger icon={<DeleteOutlined />} title="删除动态分组" />
          </Popconfirm>
        </Space>
      ),
    },
  ]

  const hasValidSelector = Object.keys(activeSelector).length > 0

  return (
    <Drawer
      title="动态设备分组"
      open={open}
      onClose={onClose}
      width={isMobile ? '100vw' : 1120}
      destroyOnClose
    >
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        <Alert
          type="info"
          showIcon
          message="按设备属性自动归集「启用」状态的设备（无需手动逐台勾选，新入库设备符合条件会自动纳入）"
          description="第 1 步：给分组起个名字 → 第 2 步：选择属性并点选已有值（不同条件之间为「且」，同一条件选多个值为「或」）→ 第 3 步：核对实时命中的设备列表后点击创建。"
        />

        <Card
          size="small"
          title={
            <Space>
              <span>{editingGroup ? '编辑动态分组' : '新建动态分组'}</span>
              {editingGroup && <Tag color="blue">{editingGroup.name}</Tag>}
            </Space>
          }
          extra={
            <Space wrap>
              {filterRuleCount > 0 && (
                <Button size="small" icon={<FilterOutlined />} onClick={applyCurrentFilters}>
                  带入当前列表筛选（{filterRuleCount}）
                </Button>
              )}
              <Button
                size="small"
                icon={<ReloadOutlined />}
                loading={optionsLoading}
                onClick={() => refetchOptions()}
              >
                刷新可选属性
              </Button>
              {editingGroup && (
                <Button size="small" onClick={() => resetToCreate(false)}>
                  取消编辑
                </Button>
              )}
            </Space>
          }
        >
          <Form<DynamicGroupFormValues>
            form={form}
            layout="vertical"
            requiredMark={false}
            onFinish={values => saveDynamicGroup.mutate(values)}
            onKeyDown={event => {
              if (event.key === 'Enter' && (event.target as HTMLElement)?.tagName !== 'TEXTAREA') {
                event.preventDefault()
              }
            }}
          >
            <Row gutter={12}>
              <Col xs={24} md={8}>
                <Form.Item
                  name="name"
                  label="分组名称"
                  rules={[
                    { required: true, whitespace: true, message: '请输入分组名称' },
                  ]}
                >
                  <Input placeholder="例如：华为全量设备、西安机房核心交换机" />
                </Form.Item>
              </Col>
              <Col xs={24} md={10}>
                <Form.Item name="description" label="用途说明（选填）">
                  <Input placeholder="例如：用于日常自动化巡检或批量配置命令集" />
                </Form.Item>
              </Col>
              <Col xs={24} md={6}>
                <Form.Item name="status" label="分组状态" initialValue="active">
                  <Select
                    options={[
                      { value: 'active', label: '启用（可被巡检/批量操作引用）' },
                      { value: 'disabled', label: '停用（暂不生效）' },
                    ]}
                  />
                </Form.Item>
              </Col>
            </Row>

            <Space direction="vertical" size={10} style={{ width: '100%', marginBottom: 16 }}>
              <Space
                align="center"
                style={{ justifyContent: 'space-between', width: '100%' }}
              >
                <Space size={8}>
                  <Typography.Text strong>匹配条件</Typography.Text>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    当前资产池共有 {activeDeviceCount} 台启用设备
                  </Typography.Text>
                </Space>
                <Button
                  size="small"
                  icon={<PlusOutlined />}
                  disabled={!nextAvailableField}
                  onClick={addRule}
                >
                  添加条件（且）
                </Button>
              </Space>

              {rules.map((rule, index) => {
                const valueOptions = getValueOptionsForField(rule.field)
                const fieldMeta = FIELD_DEFINITIONS.find(item => item.value === rule.field)
                const noExistingValues =
                  rule.field !== 'last_connection_status' && valueOptions.length === 0
                return (
                  <Row key={rule.id} gutter={8} align="middle">
                    <Col flex="44px">
                      <Tag
                        color={index === 0 ? 'geekblue' : 'default'}
                        style={{ width: '100%', textAlign: 'center', marginInlineEnd: 0 }}
                      >
                        {index === 0 ? '当' : '且'}
                      </Tag>
                    </Col>
                    <Col xs={24} md={7}>
                      <Select
                        aria-label="匹配属性"
                        value={rule.field}
                        options={getFieldSelectOptions(rule.field)}
                        style={{ width: '100%' }}
                        showSearch
                        optionFilterProp="label"
                        onChange={field => updateRule(rule.id, { field })}
                      />
                    </Col>
                    <Col flex="44px" style={{ textAlign: 'center' }}>
                      <Typography.Text type="secondary">属于</Typography.Text>
                    </Col>
                    <Col flex="1">
                      <Select
                        aria-label="匹配值"
                        mode="tags"
                        allowClear
                        value={rule.values}
                        options={valueOptions}
                        optionFilterProp="label"
                        tokenSeparators={[',', '，']}
                        placeholder={
                          noExistingValues
                            ? `当前启用设备暂未维护「${fieldMeta?.label || rule.field}」，可直接输入后回车或换选有值的属性`
                            : `点选已有值（可多选，满足任一即命中）或输入后回车`
                        }
                        notFoundContent={
                          noExistingValues
                            ? `当前启用设备暂未填写「${fieldMeta?.label || rule.field}」，可直接输入值并按回车`
                            : '未找到匹配值，可直接输入后按回车添加'
                        }
                        style={{ width: '100%' }}
                        onChange={values => updateRule(rule.id, { values })}
                      />
                    </Col>
                    <Col flex="36px">
                      <Button
                        danger
                        icon={<DeleteOutlined />}
                        onClick={() => removeRule(rule.id)}
                        title={rules.length === 1 ? '清空此条件' : '删除条件'}
                      />
                    </Col>
                  </Row>
                )
              })}

              <div
                style={{
                  background: '#f7f9fc',
                  border: '1px solid #e4eaf2',
                  borderRadius: 8,
                  padding: 12,
                }}
              >
                <Space direction="vertical" size={10} style={{ width: '100%' }}>
                  <Space
                    align="center"
                    wrap
                    style={{ justifyContent: 'space-between', width: '100%' }}
                  >
                    <Space wrap>
                      <Badge
                        status={
                          !hasValidSelector
                            ? 'default'
                            : livePreviewLoading
                              ? 'processing'
                              : (livePreview?.total || 0) > 0
                                ? 'success'
                                : 'warning'
                        }
                      />
                      <Typography.Text strong>实时命中预览</Typography.Text>
                      {!hasValidSelector && (
                        <Typography.Text type="secondary">
                          选择属性并填入至少一个值后自动预览命中的启用设备
                        </Typography.Text>
                      )}
                      {hasValidSelector && livePreviewLoading && <Spin size="small" />}
                      {hasValidSelector && !livePreviewLoading && livePreview && (
                        <Tag color={livePreview.total > 0 ? 'green' : 'orange'}>
                          命中 {livePreview.total} / {activeDeviceCount} 台启用设备
                        </Tag>
                      )}
                    </Space>
                    {hasValidSelector && renderSelectorSummary(activeSelector)}
                  </Space>

                  {livePreviewError && (
                    <Alert type="error" showIcon message={livePreviewError} />
                  )}

                  {hasValidSelector && !livePreviewLoading && livePreview && livePreview.total === 0 && (
                    <Alert
                      type="warning"
                      showIcon
                      message={`当前条件暂未命中任何启用设备（资产池共 ${activeDeviceCount} 台启用设备）`}
                      description="请检查条件是否过严，或选择带有「可选值」提示的设备属性；若用于未来新入库设备，也可以直接保存。"
                    />
                  )}

                  {hasValidSelector && livePreview && livePreview.items.length > 0 && (
                    <Table<ManagedDevice>
                      rowKey="device_id"
                      size="small"
                      pagination={{ pageSize: 5, hideOnSinglePage: true }}
                      dataSource={livePreview.items}
                      columns={previewDeviceColumns}
                      scroll={{ x: 860 }}
                    />
                  )}
                </Space>
              </div>

              <details>
                <summary style={{ cursor: 'pointer', color: '#5e6e83', fontSize: 13 }}>
                  高级：查看或直接编辑选择器 JSON
                </summary>
                <Space direction="vertical" size={8} style={{ width: '100%', marginTop: 8 }}>
                  <Input.TextArea
                    rows={4}
                    value={selectorJson}
                    style={{ fontFamily: 'Consolas, Monaco, monospace' }}
                    onChange={event => {
                      setSelectorJson(event.target.value)
                      setJsonError(null)
                    }}
                    onBlur={event => applySelectorJson(event.target.value)}
                  />
                  {jsonError && <Typography.Text type="danger">{jsonError}</Typography.Text>}
                </Space>
              </details>
            </Space>

            <Space wrap>
              <Button
                type="primary"
                loading={saveDynamicGroup.isLoading}
                onClick={() => form.submit()}
              >
                {editingGroup ? '保存修改' : '创建动态分组'}
              </Button>
              <Button onClick={() => resetToCreate(false)}>
                {editingGroup ? '取消编辑' : '清空条件'}
              </Button>
            </Space>
          </Form>
        </Card>

        <Space direction="vertical" size={8} style={{ width: '100%' }}>
          <Space align="center" style={{ justifyContent: 'space-between', width: '100%' }}>
            <Typography.Text strong>已有动态分组（{dynamicGroups.length}）</Typography.Text>
          </Space>
          <Table<DeviceDynamicGroup>
            rowKey="id"
            size="small"
            pagination={{ pageSize: 8, hideOnSinglePage: true }}
            dataSource={dynamicGroups}
            columns={dynamicGroupColumns}
            locale={{ emptyText: '暂无动态分组，请在上方配置条件后创建' }}
            scroll={{ x: 860 }}
          />
        </Space>

        {savedGroupPreview && savedGroupPreview.group && (
          <Card
            size="small"
            title={
              <Space wrap>
                <span>分组设备明细：{savedGroupPreview.group.name}</span>
                {savedGroupPreview.group_disabled ? (
                  <Tag color="default">
                    已停用（启用后预计匹配 {savedGroupPreview.potential_total ?? 0} 台）
                  </Tag>
                ) : (
                  <Tag color="green">当前匹配 {savedGroupPreview.total} 台启用设备</Tag>
                )}
              </Space>
            }
            extra={
              <Button size="small" type="text" onClick={() => setSavedGroupPreview(null)}>
                收起
              </Button>
            }
          >
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              {savedGroupPreview.group_disabled && (
                <Alert
                  type="warning"
                  showIcon
                  message="该动态分组当前为「停用」状态，巡检和批量操作不会对其生效；下方仅展示启用后预计命中的设备。"
                />
              )}
              <Table<ManagedDevice>
                rowKey="device_id"
                size="small"
                pagination={{ pageSize: 8, hideOnSinglePage: true }}
                dataSource={savedGroupPreview.items}
                columns={previewDeviceColumns}
                locale={{ emptyText: '当前没有匹配到的启用设备' }}
                scroll={{ x: 860 }}
              />
            </Space>
          </Card>
        )}
      </Space>
    </Drawer>
  )
}

export default DynamicGroupDrawer
