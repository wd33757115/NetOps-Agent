import React, { useEffect, useMemo, useState } from 'react'
import {
  Alert,
  AutoComplete,
  Button,
  Input,
  Modal,
  Popconfirm,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd'
import {
  DeleteOutlined,
  PlusOutlined,
  RadarChartOutlined,
  SaveOutlined,
  SettingOutlined,
} from '@ant-design/icons'
import {
  failureText,
  fetchSampleLeaves,
  type CatalogField,
  type Refusal,
  type SampleLeaf,
} from './api'

interface FieldRuleObj {
  leaf?: string | string[]
  convert?: string
  codes?: Record<string, unknown>
  lookup?: { table: string; match: string; take: string }
  when?: { leaf: string; in: string[] }
  none?: string[]
  default?: unknown
  format?: string
  exists?: unknown
  list?: boolean
}

function parseRule(raw: unknown): { simple: boolean; obj: FieldRuleObj; rawList?: unknown[] } {
  if (raw === undefined || raw === null) return { simple: true, obj: {} }
  if (typeof raw === 'string') return { simple: true, obj: { leaf: raw } }
  if (Array.isArray(raw)) return { simple: false, obj: {}, rawList: raw }
  if (typeof raw === 'object') return { simple: true, obj: { ...(raw as FieldRuleObj) } }
  return { simple: true, obj: { leaf: String(raw) } }
}

function serializeRule(obj: FieldRuleObj): unknown {
  const clean: Record<string, unknown> = {}
  const leafStr = Array.isArray(obj.leaf) ? obj.leaf.filter(Boolean) : (obj.leaf || '').trim()
  if (Array.isArray(leafStr) ? leafStr.length : leafStr) clean.leaf = leafStr
  if (obj.format?.trim()) clean.format = obj.format.trim()
  if (obj.convert) clean.convert = obj.convert
  if (obj.codes && Object.keys(obj.codes).length) clean.codes = obj.codes
  if (obj.lookup?.table && obj.lookup.match && obj.lookup.take) clean.lookup = obj.lookup
  if (obj.when?.leaf && obj.when.in?.length) clean.when = obj.when
  if (obj.none?.length) clean.none = obj.none
  if (obj.default !== undefined && obj.default !== '') clean.default = obj.default
  if (obj.exists !== undefined && obj.exists !== '') clean.exists = obj.exists
  if (obj.list === true) clean.list = true
  // Compact shorthand when only a single leaf string is specified
  const keys = Object.keys(clean)
  if (keys.length === 1 && keys[0] === 'leaf' && typeof clean.leaf === 'string') {
    return clean.leaf
  }
  return keys.length ? clean : undefined
}

function parseScalar(val: string): unknown {
  const t = val.trim()
  if (t === 'true') return true
  if (t === 'false') return false
  if (/^-?\d+$/.test(t)) return Number(t)
  return val
}

function ruleBadges(raw: unknown): React.ReactNode {
  if (raw === undefined || raw === null) return <span className="nc-muted">—</span>
  if (Array.isArray(raw)) return <Tag color="purple">多备选 ({raw.length})</Tag>
  if (typeof raw !== 'object') return <span className="nc-muted">—</span>
  const obj = raw as FieldRuleObj
  const tags: React.ReactNode[] = []
  if (obj.codes && Object.keys(obj.codes).length) {
    tags.push(<Tag key="c" color="cyan">枚举 {Object.keys(obj.codes).length}</Tag>)
  }
  if (obj.lookup?.table) {
    tags.push(<Tag key="l" color="purple">关联 {obj.lookup.table}</Tag>)
  }
  if (obj.when?.leaf) {
    tags.push(<Tag key="w" color="gold">条件</Tag>)
  }
  if (obj.format) {
    tags.push(<Tag key="f" color="geekblue">模板</Tag>)
  }
  if (obj.default !== undefined) {
    tags.push(<Tag key="d">默认 {String(obj.default)}</Tag>)
  }
  if (obj.list) {
    tags.push(<Tag key="m" color="blue">多值</Tag>)
  }
  if (obj.exists !== undefined) {
    tags.push(<Tag key="e" color="green">存在→{String(obj.exists)}</Tag>)
  }
  return tags.length ? <Space wrap size={4}>{tags}</Space> : <span className="nc-muted">—</span>
}

export default function VisualTableEditor({
  tableName,
  tableTitle,
  namespace,
  namespaces,
  earlierTables,
  catalogFields,
  converters,
  paths,
  fields,
  filterXml,
  trialTarget,
  saving,
  onSaveTable,
  onDeleteTable,
}: {
  tableName: string
  tableTitle: string
  namespace: string
  namespaces: Record<string, string>
  earlierTables: string[]
  catalogFields: CatalogField[]
  converters: string[]
  paths: string[]
  fields: Record<string, unknown>
  filterXml: string
  trialTarget: { address: string; port: number; username?: string; password?: string }
  saving: boolean
  onSaveTable: (nextPaths: string[], nextFields: Record<string, unknown>) => Promise<void>
  onDeleteTable: () => Promise<void>
}) {
  const [editPaths, setEditPaths] = useState<string>(paths.join('\n'))
  const [editFields, setEditFields] = useState<Record<string, unknown>>({ ...fields })
  const [dirty, setDirty] = useState(false)

  // Live sampled leaves from device
  const [sampling, setSampling] = useState(false)
  const [sampleLeaves, setSampleLeaves] = useState<SampleLeaf[]>([])
  const [sampleRowCount, setSampleRowCount] = useState<number | null>(null)
  const [sampleError, setSampleError] = useState('')

  // Add custom standard field
  const [addingField, setAddingField] = useState(false)
  const [customFieldName, setCustomFieldName] = useState('')

  // Rule detail modal for one field
  const [ruleModalField, setRuleModalField] = useState<string | null>(null)
  const [ruleDraft, setRuleDraft] = useState<FieldRuleObj>({})
  const [codesRows, setCodesRows] = useState<{ k: string; v: string }[]>([])
  const [rawJsonMode, setRawJsonMode] = useState(false)
  const [rawJsonText, setRawJsonText] = useState('')

  useEffect(() => {
    setEditPaths(paths.join('\n'))
    setEditFields({ ...fields })
    setDirty(false)
    setSampleLeaves([])
    setSampleRowCount(null)
    setSampleError('')
  }, [tableName, paths, fields])

  const leafOptions = useMemo(
    () =>
      sampleLeaves.map(item => ({
        value: item.leaf,
        label: (
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
            <span className="nc-mono">{item.leaf}</span>
            <span className="nc-muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 200 }}>
              {item.samples.slice(0, 2).join(', ')}
            </span>
          </div>
        ),
      })),
    [sampleLeaves],
  )

  const sampleByLeaf = useMemo(
    () => Object.fromEntries(sampleLeaves.map(s => [s.leaf, s])),
    [sampleLeaves],
  )

  // Merge catalog fields + any extra fields already mapped in this table
  const displayRows = useMemo(() => {
    const knownNames = new Set(catalogFields.map(f => f.name))
    const rows: { name: string; label: string; required: boolean; example: string; extra?: boolean }[] =
      catalogFields.map(f => ({ ...f }))
    for (const fname of Object.keys(editFields)) {
      if (!knownNames.has(fname)) {
        rows.push({ name: fname, label: '扩展字段', required: false, example: '', extra: true })
      }
    }
    return rows
  }, [catalogFields, editFields])

  const updateFieldLeaf = (fieldName: string, leafValue: string) => {
    setEditFields(prev => {
      const next = { ...prev }
      const parsed = parseRule(prev[fieldName])
      if (!leafValue.trim() && parsed.simple) {
        const rest = { ...parsed.obj, leaf: '' }
        const serialized = serializeRule(rest)
        if (serialized === undefined) delete next[fieldName]
        else next[fieldName] = serialized
      } else if (parsed.simple) {
        const serialized = serializeRule({ ...parsed.obj, leaf: leafValue.trim() })
        if (serialized !== undefined) next[fieldName] = serialized
      }
      return next
    })
    setDirty(true)
  }

  const updateFieldConverter = (fieldName: string, convert?: string) => {
    setEditFields(prev => {
      const next = { ...prev }
      const parsed = parseRule(prev[fieldName])
      if (!parsed.simple) return prev
      const serialized = serializeRule({ ...parsed.obj, convert: convert || undefined })
      if (serialized === undefined) delete next[fieldName]
      else next[fieldName] = serialized
      return next
    })
    setDirty(true)
  }

  const clearField = (fieldName: string) => {
    setEditFields(prev => {
      const next = { ...prev }
      delete next[fieldName]
      return next
    })
    setDirty(true)
  }

  const openRuleModal = (fieldName: string) => {
    const raw = editFields[fieldName]
    const parsed = parseRule(raw)
    setRuleModalField(fieldName)
    if (!parsed.simple) {
      setRawJsonMode(true)
      setRawJsonText(JSON.stringify(raw, null, 2))
      setRuleDraft({})
      setCodesRows([])
    } else {
      setRawJsonMode(false)
      setRuleDraft(parsed.obj)
      setCodesRows(
        Object.entries(parsed.obj.codes || {}).map(([k, v]) => ({ k, v: String(v) })),
      )
      setRawJsonText(JSON.stringify(raw ?? {}, null, 2))
    }
  }

  const applyRuleModal = () => {
    if (!ruleModalField) return
    if (rawJsonMode) {
      try {
        const parsed = JSON.parse(rawJsonText)
        setEditFields(prev => ({ ...prev, [ruleModalField]: parsed }))
        setDirty(true)
        setRuleModalField(null)
      } catch (err) {
        message.error(`JSON 格式错误：${err instanceof Error ? err.message : String(err)}`)
      }
      return
    }
    const codes: Record<string, unknown> = {}
    for (const row of codesRows) {
      if (row.k.trim()) codes[row.k.trim()] = parseScalar(row.v)
    }
    const serialized = serializeRule({
      ...ruleDraft,
      codes: Object.keys(codes).length ? codes : undefined,
    })
    setEditFields(prev => {
      const next = { ...prev }
      if (serialized === undefined) delete next[ruleModalField]
      else next[ruleModalField] = serialized
      return next
    })
    setDirty(true)
    setRuleModalField(null)
  }

  const handleFetchSamples = async () => {
    const firstPath = editPaths
      .split('\n')
      .map(s => s.trim())
      .filter(Boolean)[0]
    if (!firstPath) {
      message.warning('请先填写采集路径')
      return
    }
    if (!trialTarget.address?.trim()) {
      message.warning('请先在下方试运行区填入设备管理 IP')
      return
    }
    setSampling(true)
    setSampleError('')
    try {
      const res = await fetchSampleLeaves({
        address: trialTarget.address.trim(),
        port: trialTarget.port || 830,
        username: trialTarget.username || undefined,
        password: trialTarget.password || undefined,
        namespace,
        namespaces,
        path: firstPath,
      })
      if (res.status === 'failed') {
        setSampleError(res.message || failureText(res.failure_code || null))
      } else {
        setSampleLeaves(res.leaves || [])
        setSampleRowCount(res.row_count)
        message.success(`读取到 ${res.row_count} 行数据，提取出 ${res.leaves.length} 个可选设备叶子`)
      }
    } catch (err) {
      setSampleError((err as Refusal).message)
    } finally {
      setSampling(false)
    }
  }

  const handleSave = async () => {
    const parsedPaths = editPaths
      .split('\n')
      .map(s => s.trim())
      .filter(Boolean)
    if (!parsedPaths.length) {
      message.warning('采集路径不能为空')
      return
    }
    const cleanedFields: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(editFields)) {
      if (v !== undefined && v !== null && v !== '') cleanedFields[k] = v
    }
    if (!Object.keys(cleanedFields).length) {
      message.warning('至少映射一个标准字段')
      return
    }
    await onSaveTable(parsedPaths, cleanedFields)
    setDirty(false)
  }

  const handleAddCustomField = () => {
    const name = customFieldName.trim().toLowerCase()
    if (!/^[a-z][a-z0-9-]*$/.test(name)) {
      message.warning('标准字段名仅支持小写字母、数字和连字符')
      return
    }
    if (!(name in editFields)) {
      setEditFields(prev => ({ ...prev, [name]: '' }))
    }
    setCustomFieldName('')
    setAddingField(false)
  }

  const currentModalLeaf = typeof ruleDraft.leaf === 'string' ? ruleDraft.leaf : ''
  const currentLeafSamples = currentModalLeaf ? sampleByLeaf[currentModalLeaf]?.samples || [] : []

  return (
    <div className="nc-std-card">
      <div className="nc-std-card-head">
        <div>
          <h3>
            {tableTitle} <span className="nc-mono nc-muted">({tableName})</span>
          </h3>
        </div>
        <Space wrap size={8}>
          <Button
            size="small"
            icon={<RadarChartOutlined />}
            loading={sampling}
            onClick={() => void handleFetchSamples()}
          >
            拉取设备样例叶子
          </Button>
          <Button
            size="small"
            type={dirty ? 'primary' : 'default'}
            icon={<SaveOutlined />}
            loading={saving}
            disabled={!dirty}
            onClick={() => void handleSave()}
          >
            保存表映射到草稿
          </Button>
          <Popconfirm
            title={`删除表「${tableName}」？`}
            onConfirm={() => void onDeleteTable()}
            okText="删除"
            cancelText="取消"
            okButtonProps={{ danger: true, type: 'primary' }}
          >
            <Button size="small" danger icon={<DeleteOutlined />}>
              删除此表
            </Button>
          </Popconfirm>
        </Space>
      </div>

      {/* Collection Path */}
      <div style={{ marginTop: 12, display: 'grid', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Typography.Text strong style={{ fontSize: 12 }}>
            采集 XML 路径（每行一条）
          </Typography.Text>
          {sampleRowCount !== null && (
            <Tag color="green">
              样例命中 {sampleRowCount} 行 · {sampleLeaves.length} 个可选设备叶子
            </Tag>
          )}
        </div>
        <Input.TextArea
          rows={Math.min(3, Math.max(1, editPaths.split('\n').length))}
          value={editPaths}
          onChange={e => {
            setEditPaths(e.target.value)
            setDirty(true)
          }}
          className="nc-mono"
          placeholder="例如 routing:routing/routing-instances/routing-instance/ribs/rib/routes/route"
        />
        {sampleError && <Alert type="error" showIcon message={sampleError} />}
        {filterXml && (
          <details>
            <summary className="nc-muted" style={{ cursor: 'pointer', fontSize: 12 }}>
              查看生成的 Filter XML
            </summary>
            <pre className="nc-source nc-source-sm" style={{ marginTop: 6 }}>
              {filterXml}
            </pre>
          </details>
        )}
      </div>

      {/* Visual Standard Leaf <-> Device Leaf Table */}
      <div style={{ marginTop: 14, marginBottom: 8, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <Typography.Text strong style={{ fontSize: 13 }}>
          标准叶子 ↔ 设备叶子映射
        </Typography.Text>
        <Button size="small" icon={<PlusOutlined />} onClick={() => setAddingField(true)}>
          添加扩展字段
        </Button>
      </div>

      <Table
        size="small"
        rowKey="name"
        pagination={false}
        dataSource={displayRows}
        columns={[
          {
            title: '标准树叶子',
            dataIndex: 'name',
            width: 185,
            render: (name: string, row) => {
              const mapped = editFields[name] !== undefined && editFields[name] !== ''
              return (
                <div>
                  <Space size={4}>
                    <span
                      style={{
                        display: 'inline-block',
                        width: 7,
                        height: 7,
                        borderRadius: '50%',
                        background: mapped ? '#16a34a' : row.required ? '#f59e0b' : '#cbd5e1',
                      }}
                    />
                    <strong className="nc-mono">{name}</strong>
                    {row.required && <span style={{ color: '#cf343d' }}>*</span>}
                  </Space>
                  <div className="nc-muted" style={{ fontSize: 11 }}>
                    {row.label}
                    {row.example ? ` · ${row.example}` : ''}
                  </div>
                </div>
              )
            },
          },
          {
            title: '设备 XML 叶子',
            width: 240,
            render: (_, row) => {
              const parsed = parseRule(editFields[row.name])
              if (!parsed.simple) {
                return (
                  <Button size="small" onClick={() => openRuleModal(row.name)}>
                    多备选规则（点击编辑）
                  </Button>
                )
              }
              const leafStr = Array.isArray(parsed.obj.leaf)
                ? parsed.obj.leaf.join(', ')
                : parsed.obj.leaf || ''
              const sample = leafStr ? sampleByLeaf[leafStr] : undefined
              return (
                <div>
                  <AutoComplete
                    size="small"
                    style={{ width: '100%' }}
                    value={leafStr}
                    options={leafOptions}
                    filterOption={(input, option) =>
                      String(option?.value || '')
                        .toLowerCase()
                        .includes(input.toLowerCase())
                    }
                    placeholder={sampleLeaves.length ? '选择或输入设备叶子' : '输入设备 XML 叶子名'}
                    onChange={val => updateFieldLeaf(row.name, val)}
                  />
                  {sample && (
                    <div className="nc-muted" style={{ fontSize: 11, marginTop: 2 }}>
                      样例：{sample.samples.slice(0, 2).join(', ')}
                    </div>
                  )}
                </div>
              )
            },
          },
          {
            title: '转换器',
            width: 120,
            render: (_, row) => {
              const parsed = parseRule(editFields[row.name])
              if (!parsed.simple) return <span className="nc-muted">—</span>
              return (
                <Select
                  size="small"
                  allowClear
                  placeholder="无"
                  style={{ width: '100%' }}
                  value={parsed.obj.convert}
                  onChange={val => updateFieldConverter(row.name, val)}
                  options={converters.map(c => ({ value: c, label: c }))}
                />
              )
            },
          },
          {
            title: '枚举 / 高级规则',
            render: (_, row) => ruleBadges(editFields[row.name]),
          },
          {
            title: '操作',
            width: 105,
            render: (_, row) => (
              <Space size={4}>
                <Tooltip title="配置枚举对照 / 跨表关联 / 条件 / 默认值">
                  <Button size="small" icon={<SettingOutlined />} onClick={() => openRuleModal(row.name)}>
                    规则
                  </Button>
                </Tooltip>
                {editFields[row.name] !== undefined && (
                  <Button
                    size="small"
                    type="text"
                    danger
                    icon={<DeleteOutlined />}
                    onClick={() => clearField(row.name)}
                  />
                )}
              </Space>
            ),
          },
        ]}
      />

      {/* Add Custom Field Modal */}
      <Modal
        title="添加扩展标准字段"
        open={addingField}
        onCancel={() => setAddingField(false)}
        onOk={handleAddCustomField}
        okText="添加"
        okButtonProps={{ type: 'primary' }}
      >
        <Input
          placeholder="小写字母、数字和连字符，例如 outer-vlan-id"
          value={customFieldName}
          onChange={e => setCustomFieldName(e.target.value)}
          onPressEnter={handleAddCustomField}
        />
      </Modal>

      {/* Field Rule Detail Modal (codes / lookup / when / default / format) */}
      <Modal
        title={`字段映射规则 · ${ruleModalField || ''}`}
        open={!!ruleModalField}
        onCancel={() => setRuleModalField(null)}
        onOk={applyRuleModal}
        okText="应用到表"
        okButtonProps={{ type: 'primary' }}
        width={640}
      >
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 10 }}>
          <Space size={8}>
            <span className="nc-muted">高级 JSON 编辑</span>
            <Switch
              size="small"
              checked={rawJsonMode}
              onChange={checked => {
                if (checked) {
                  const codes: Record<string, unknown> = {}
                  for (const r of codesRows) {
                    if (r.k.trim()) codes[r.k.trim()] = parseScalar(r.v)
                  }
                  const ser = serializeRule({
                    ...ruleDraft,
                    codes: Object.keys(codes).length ? codes : undefined,
                  })
                  setRawJsonText(JSON.stringify(ser ?? {}, null, 2))
                }
                setRawJsonMode(checked)
              }}
            />
          </Space>
        </div>

        {rawJsonMode ? (
          <Input.TextArea
            rows={12}
            className="nc-mono"
            value={rawJsonText}
            onChange={e => setRawJsonText(e.target.value)}
          />
        ) : (
          <div style={{ display: 'grid', gap: 12 }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 160px', gap: 10 }}>
              <div>
                <div className="nc-muted" style={{ marginBottom: 4 }}>设备 XML 叶子</div>
                <AutoComplete
                  style={{ width: '100%' }}
                  value={Array.isArray(ruleDraft.leaf) ? ruleDraft.leaf.join(',') : ruleDraft.leaf || ''}
                  options={leafOptions}
                  onChange={val => setRuleDraft(prev => ({ ...prev, leaf: val }))}
                  placeholder="如 oper-status 或 ../name"
                />
              </div>
              <div>
                <div className="nc-muted" style={{ marginBottom: 4 }}>类型转换器</div>
                <Select
                  allowClear
                  style={{ width: '100%' }}
                  value={ruleDraft.convert}
                  onChange={val => setRuleDraft(prev => ({ ...prev, convert: val }))}
                  options={converters.map(c => ({ value: c, label: c }))}
                />
              </div>
            </div>

            {/* Codes enumeration table */}
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                <Typography.Text strong style={{ fontSize: 12 }}>
                  枚举值对照 (codes)
                </Typography.Text>
                <Space size={6}>
                  {currentLeafSamples.length > 0 && (
                    <Button
                      size="small"
                      onClick={() => {
                        const existing = new Set(codesRows.map(r => r.k))
                        const added = currentLeafSamples
                          .filter(s => !existing.has(s))
                          .map(s => ({ k: s, v: s }))
                        setCodesRows(prev => [...prev, ...added])
                      }}
                    >
                      填入设备样例值 ({currentLeafSamples.length})
                    </Button>
                  )}
                  <Button
                    size="small"
                    icon={<PlusOutlined />}
                    onClick={() => setCodesRows(prev => [...prev, { k: '', v: '' }])}
                  >
                    添加枚举
                  </Button>
                </Space>
              </div>
              {codesRows.map((row, idx) => (
                <div key={idx} style={{ display: 'grid', gridTemplateColumns: '1fr 24px 1fr 32px', gap: 6, marginBottom: 6, alignItems: 'center' }}>
                  <Input
                    size="small"
                    placeholder="设备原值（如 1 / up）"
                    value={row.k}
                    onChange={e =>
                      setCodesRows(prev => prev.map((r, i) => (i === idx ? { ...r, k: e.target.value } : r)))
                    }
                  />
                  <span style={{ textAlign: 'center' }}>→</span>
                  <Input
                    size="small"
                    placeholder="标准值（如 true / up）"
                    value={row.v}
                    onChange={e =>
                      setCodesRows(prev => prev.map((r, i) => (i === idx ? { ...r, v: e.target.value } : r)))
                    }
                  />
                  <Button
                    size="small"
                    type="text"
                    danger
                    icon={<DeleteOutlined />}
                    onClick={() => setCodesRows(prev => prev.filter((_, i) => i !== idx))}
                  />
                </div>
              ))}
            </div>

            {/* Lookup */}
            <div>
              <Typography.Text strong style={{ fontSize: 12 }}>
                跨表关联 (lookup，可选)
              </Typography.Text>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8, marginTop: 6 }}>
                <Select
                  size="small"
                  allowClear
                  placeholder="前置表"
                  value={ruleDraft.lookup?.table}
                  onChange={val =>
                    setRuleDraft(prev => ({
                      ...prev,
                      lookup: val
                        ? { table: val, match: prev.lookup?.match || '', take: prev.lookup?.take || '' }
                        : undefined,
                    }))
                  }
                  options={earlierTables.map(t => ({ value: t, label: t }))}
                />
                <Input
                  size="small"
                  placeholder="匹配字段（如 if-index）"
                  value={ruleDraft.lookup?.match || ''}
                  onChange={e =>
                    setRuleDraft(prev => ({
                      ...prev,
                      lookup: { table: prev.lookup?.table || '', match: e.target.value, take: prev.lookup?.take || '' },
                    }))
                  }
                />
                <Input
                  size="small"
                  placeholder="取值字段（如 name）"
                  value={ruleDraft.lookup?.take || ''}
                  onChange={e =>
                    setRuleDraft(prev => ({
                      ...prev,
                      lookup: { table: prev.lookup?.table || '', match: prev.lookup?.match || '', take: e.target.value },
                    }))
                  }
                />
              </div>
            </div>

            {/* Default / Format / Exists / List */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
              <div>
                <div className="nc-muted" style={{ marginBottom: 4 }}>默认值 (default)</div>
                <Input
                  size="small"
                  placeholder="如 default"
                  value={ruleDraft.default !== undefined ? String(ruleDraft.default) : ''}
                  onChange={e =>
                    setRuleDraft(prev => ({
                      ...prev,
                      default: e.target.value === '' ? undefined : parseScalar(e.target.value),
                    }))
                  }
                />
              </div>
              <div>
                <div className="nc-muted" style={{ marginBottom: 4 }}>拼装模板 (format)</div>
                <Input
                  size="small"
                  placeholder="如 {ip}/{mask}"
                  value={ruleDraft.format || ''}
                  onChange={e => setRuleDraft(prev => ({ ...prev, format: e.target.value || undefined }))}
                />
              </div>
              <div>
                <div className="nc-muted" style={{ marginBottom: 4 }}>多值列表 (leaf-list)</div>
                <Switch
                  size="small"
                  checked={Boolean(ruleDraft.list)}
                  onChange={checked => setRuleDraft(prev => ({ ...prev, list: checked || undefined }))}
                />
              </div>
            </div>
          </div>
        )}
      </Modal>
    </div>
  )
}
