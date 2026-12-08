import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Alert,
  Button,
  Checkbox,
  Empty,
  Input,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Spin,
  Switch,
  Table,
  Tabs,
  Tag,
  Typography,
  message,
} from 'antd'
import {
  CheckCircleOutlined,
  CloudUploadOutlined,
  CodeOutlined,
  DeleteOutlined,
  DownloadOutlined,
  EditOutlined,
  ExperimentOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  SaveOutlined,
  TableOutlined,
  UploadOutlined,
} from '@ant-design/icons'
import {
  deleteStandardMapping,
  discardStandardDraft,
  exportStandardMapping,
  failureText,
  getStandardCatalog,
  importStandardMapping,
  listDevices,
  listStandardMappings,
  publishStandardMapping,
  readStandardMapping,
  runStandardTrial,
  saveStandardDraft,
  type Body,
  type Device,
  type Refusal,
  type StandardCatalog,
  type StandardMappingDetail,
  type StandardMappingSummary,
  type StandardTablePreview,
  type StandardTrialResult,
  type StandardTrialTableResult,
} from './api'
import VisualTableEditor from './VisualTableEditor'

const { TextArea } = Input

const NEW_MAPPING_YAML = `vendor: CustomVendor
platforms:
  - custom_os
match:
  module_pattern: ''
namespace: urn:example:params:xml:ns:yang:interfaces
namespaces: {}
tables:
  interface:
    path: interfaces/interface
    fields:
      name: name
      oper-status:
        leaf: oper-status
        codes:
          up: up
          down: down
`

function statusTag(status: StandardTrialTableResult['status']) {
  if (status === 'succeeded') return <Tag color="green">成功</Tag>
  if (status === 'empty') return <Tag>空表</Tag>
  if (status === 'problems') return <Tag color="orange">有告警</Tag>
  return <Tag color="red">RPC 失败</Tag>
}

export default function StandardMappings({
  initialMappingId,
  initialTable,
  initialTarget,
  draftSeed,
  onClearDraftSeed,
  onJumpBrowse,
}: {
  initialMappingId?: string
  initialTable?: string
  initialTarget?: { address: string; port: number; username?: string; password?: string }
  draftSeed?: { id: string; yaml: string }
  onClearDraftSeed?: () => void
  onJumpBrowse?: (preset: { namespace: string; path: string }) => void
}) {
  const [summaries, setSummaries] = useState<StandardMappingSummary[]>([])
  const [catalog, setCatalog] = useState<StandardCatalog>()
  const [devices, setDevices] = useState<Device[]>([])
  const [loadingList, setLoadingList] = useState(true)
  const [error, setError] = useState('')

  const [selectedId, setSelectedId] = useState<string | undefined>(initialMappingId)
  const [detail, setDetail] = useState<StandardMappingDetail>()
  const [loadingDetail, setLoadingDetail] = useState(false)

  const [subTab, setSubTab] = useState<'tables' | 'yaml' | 'catalog'>('tables')
  const [domainFilter, setDomainFilter] = useState<string>('all')
  const [tableSearch, setTableSearch] = useState('')
  const [selectedTable, setSelectedTable] = useState<string | undefined>(initialTable)

  // YAML Editor state
  const [yamlText, setYamlText] = useState('')
  const [yamlDirty, setYamlDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [publishOpen, setPublishOpen] = useState(false)
  const [publishNote, setPublishNote] = useState('')

  // Create / Clone Modal
  const [createOpen, setCreateOpen] = useState(false)
  const [newId, setNewId] = useState('')
  const [cloneFrom, setCloneFrom] = useState<string | undefined>()
  const [seedYaml, setSeedYaml] = useState<string | undefined>()
  const [creating, setCreating] = useState(false)

  // Import Modal
  const [importOpen, setImportOpen] = useState(false)
  const [importId, setImportId] = useState('')
  const [importYaml, setImportYaml] = useState('')
  const [importOverwrite, setImportOverwrite] = useState(false)
  const [importPublish, setImportPublish] = useState(false)
  const [importing, setImporting] = useState(false)

  // Edit Pack Metadata Modal
  const [metaOpen, setMetaOpen] = useState(false)
  const [metaVendor, setMetaVendor] = useState('')
  const [metaPlatforms, setMetaPlatforms] = useState('')
  const [metaNamespace, setMetaNamespace] = useState('')
  const [metaVendorPat, setMetaVendorPat] = useState('')
  const [metaModelPat, setMetaModelPat] = useState('')
  const [metaSoftwarePat, setMetaSoftwarePat] = useState('')
  const [metaModulePat, setMetaModulePat] = useState('')
  const [metaNsRows, setMetaNsRows] = useState<{ prefix: string; uri: string }[]>([])

  // Add Standard Table Modal
  const [addTableOpen, setAddTableOpen] = useState(false)
  const [addTableName, setAddTableName] = useState<string>()
  const [addTablePath, setAddTablePath] = useState('')

  // Live Trial state (Direct IP first)
  const [trialAddress, setTrialAddress] = useState(initialTarget?.address || '')
  const [trialPort, setTrialPort] = useState<number>(initialTarget?.port || 830)
  const [trialUsername, setTrialUsername] = useState(initialTarget?.username || '')
  const [trialPassword, setTrialPassword] = useState(initialTarget?.password || '')
  const [trialUseDraft, setTrialUseDraft] = useState(false)
  const [trialRunning, setTrialRunning] = useState(false)
  const [trialResult, setTrialResult] = useState<StandardTrialResult>()
  const [trialViewTable, setTrialViewTable] = useState<string>()

  useEffect(() => {
    if (initialTarget?.address) {
      setTrialAddress(initialTarget.address)
      setTrialPort(initialTarget.port || 830)
      if (initialTarget.username) setTrialUsername(initialTarget.username)
      if (initialTarget.password) setTrialPassword(initialTarget.password)
    }
  }, [initialTarget?.address, initialTarget?.port, initialTarget?.username, initialTarget?.password])

  useEffect(() => {
    if (draftSeed) {
      setNewId(draftSeed.id)
      setSeedYaml(draftSeed.yaml)
      setCloneFrom(undefined)
      setCreateOpen(true)
      onClearDraftSeed?.()
    }
  }, [draftSeed, onClearDraftSeed])

  const loadBase = useCallback(async () => {
    setLoadingList(true)
    try {
      const [list, cat, devs] = await Promise.all([
        listStandardMappings(),
        getStandardCatalog(),
        listDevices().catch(() => [] as Device[]),
      ])
      setSummaries(list)
      setCatalog(cat)
      setDevices(devs)
      setError('')
      setSelectedId(prev => {
        if (prev && list.some(item => item.id === prev)) return prev
        if (initialMappingId && list.some(item => item.id === initialMappingId)) return initialMappingId
        return list[0]?.id
      })
    } catch (err) {
      setError((err as Refusal).message)
    } finally {
      setLoadingList(false)
    }
  }, [initialMappingId])

  useEffect(() => {
    void loadBase()
  }, [loadBase])

  const loadDetail = useCallback(async (id: string) => {
    setLoadingDetail(true)
    try {
      const d = await readStandardMapping(id)
      setDetail(d)
      setYamlText(d.draft_yaml || d.published?.yaml || '')
      setYamlDirty(false)
      setTrialUseDraft(d.has_draft)
      setSelectedTable(prev =>
        prev && d.table_previews.some(t => t.table === prev) ? prev : d.table_previews[0]?.table,
      )
      setError('')
    } catch (err) {
      setError((err as Refusal).message)
    } finally {
      setLoadingDetail(false)
    }
  }, [])

  useEffect(() => {
    if (selectedId) {
      setTrialResult(undefined)
      void loadDetail(selectedId)
    } else {
      setDetail(undefined)
    }
  }, [selectedId, loadDetail])

  useEffect(() => {
    if (!detail || !devices.length || trialAddress.trim()) return
    const match = devices.find(
      d =>
        d.ip &&
        (d.vendor || '').toLowerCase() === detail.vendor.toLowerCase() &&
        detail.platforms.includes(d.platform || ''),
    )
    if (match?.ip) setTrialAddress(match.ip)
  }, [detail, devices, trialAddress])

  const activeBody: Body | undefined = useMemo(
    () => detail?.draft || detail?.published?.body || undefined,
    [detail],
  )

  const filteredTables = useMemo(() => {
    const all = detail?.table_previews || []
    return all.filter(item => {
      if (domainFilter !== 'all' && item.domain !== domainFilter) return false
      if (tableSearch.trim()) {
        const q = tableSearch.trim().toLowerCase()
        return (
          item.table.toLowerCase().includes(q) ||
          item.title.toLowerCase().includes(q) ||
          item.paths.some(p => p.toLowerCase().includes(q))
        )
      }
      return true
    })
  }, [detail?.table_previews, domainFilter, tableSearch])

  const activeTable: StandardTablePreview | undefined = useMemo(
    () => (detail?.table_previews || []).find(t => t.table === selectedTable) || filteredTables[0],
    [detail?.table_previews, selectedTable, filteredTables],
  )

  const catalogByTable = useMemo(
    () => Object.fromEntries((catalog?.tables || []).map(t => [t.table, t])),
    [catalog?.tables],
  )

  const saveBodyDraft = async (nextBody: Body, successMsg = '已保存到草稿') => {
    if (!detail) return
    setSaving(true)
    try {
      await saveStandardDraft(detail.id, { body: nextBody, revision: detail.revision })
      message.success(successMsg)
      await Promise.all([loadDetail(detail.id), loadBase()])
    } catch (err) {
      message.error((err as Refusal).message)
    } finally {
      setSaving(false)
    }
  }

  const handleSaveYamlDraft = async () => {
    if (!detail) return
    setSaving(true)
    try {
      await saveStandardDraft(detail.id, { yaml_text: yamlText, revision: detail.revision })
      message.success('草稿已保存')
      await Promise.all([loadDetail(detail.id), loadBase()])
    } catch (err) {
      message.error((err as Refusal).message)
    } finally {
      setSaving(false)
    }
  }

  const handleDiscardDraft = async () => {
    if (!detail) return
    try {
      await discardStandardDraft(detail.id, detail.revision)
      message.success('已放弃草稿')
      await Promise.all([loadDetail(detail.id), loadBase()])
    } catch (err) {
      message.error((err as Refusal).message)
    }
  }

  const handlePublish = async () => {
    if (!detail) return
    setSaving(true)
    try {
      const res = await publishStandardMapping(detail.id, detail.revision, publishNote)
      setPublishOpen(false)
      setPublishNote('')
      message.success(`已发布 ${detail.id} v${res.version}`)
      await Promise.all([loadDetail(detail.id), loadBase()])
    } catch (err) {
      message.error((err as Refusal).message)
    } finally {
      setSaving(false)
    }
  }

  const handleDeletePack = async () => {
    if (!detail) return
    try {
      await deleteStandardMapping(detail.id)
      message.success(`已删除映射包 ${detail.id}`)
      setSelectedId(undefined)
      setDetail(undefined)
      await loadBase()
    } catch (err) {
      message.error((err as Refusal).message)
    }
  }

  const handleExportPack = async () => {
    if (!detail) return
    try {
      const res = await exportStandardMapping(detail.id, detail.has_draft)
      const blob = new Blob([res.yaml_text], { type: 'text/yaml;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = res.filename
      a.click()
      URL.revokeObjectURL(url)
      message.success(`已导出 ${res.filename}`)
    } catch (err) {
      message.error((err as Refusal).message)
    }
  }

  const handleImportPack = async () => {
    const id = importId.trim().toLowerCase()
    if (!id || !importYaml.trim()) {
      message.warning('请填写映射包标识并提供 YAML 内容')
      return
    }
    setImporting(true)
    try {
      const res = await importStandardMapping({
        id,
        yaml_text: importYaml,
        overwrite: importOverwrite,
        publish: importPublish,
      })
      setImportOpen(false)
      setImportId('')
      setImportYaml('')
      setImportOverwrite(false)
      setImportPublish(false)
      await loadBase()
      setSelectedId(res.id)
      message.success(`已导入 ${res.id}（${res.table_count} 张表）`)
    } catch (err) {
      message.error((err as Refusal).message)
    } finally {
      setImporting(false)
    }
  }

  const openMetaModal = () => {
    if (!activeBody) return
    setMetaVendor(String(activeBody.vendor || ''))
    setMetaPlatforms(
      Array.isArray(activeBody.platforms) ? (activeBody.platforms as string[]).join(', ') : '',
    )
    setMetaNamespace(String(activeBody.namespace || ''))
    const match = (activeBody.match || {}) as Record<string, string>
    setMetaVendorPat(match.vendor_pattern || '')
    setMetaModelPat(match.model_pattern || '')
    setMetaSoftwarePat(match.software_pattern || '')
    setMetaModulePat(match.module_pattern || '')
    const nsObj = (activeBody.namespaces || {}) as Record<string, string>
    setMetaNsRows(Object.entries(nsObj).map(([prefix, uri]) => ({ prefix, uri })))
    setMetaOpen(true)
  }

  const handleSaveMeta = async () => {
    if (!activeBody) return
    const nextBody: Record<string, unknown> = { ...activeBody }
    nextBody.vendor = metaVendor.trim()
    nextBody.platforms = metaPlatforms
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
    nextBody.namespace = metaNamespace.trim()
    const nsMap: Record<string, string> = {}
    for (const row of metaNsRows) {
      if (row.prefix.trim() && row.uri.trim()) nsMap[row.prefix.trim()] = row.uri.trim()
    }
    nextBody.namespaces = nsMap
    const match: Record<string, string> = {}
    if (metaVendorPat.trim()) match.vendor_pattern = metaVendorPat.trim()
    if (metaModelPat.trim()) match.model_pattern = metaModelPat.trim()
    if (metaSoftwarePat.trim()) match.software_pattern = metaSoftwarePat.trim()
    if (metaModulePat.trim()) match.module_pattern = metaModulePat.trim()
    if (Object.keys(match).length) nextBody.match = match
    else delete nextBody.match
    await saveBodyDraft(nextBody, '映射包属性已保存到草稿')
    setMetaOpen(false)
  }

  const handleAddTable = async () => {
    if (!activeBody || !addTableName || !addTablePath.trim()) {
      message.warning('请选择标准表并填写采集路径')
      return
    }
    const tables = { ...((activeBody.tables || {}) as Record<string, unknown>) }
    if (tables[addTableName]) {
      message.warning(`表 ${addTableName} 已存在`)
      return
    }
    const cat = catalogByTable[addTableName]
    const firstReq = cat?.fields.find(f => f.required)?.name || cat?.fields[0]?.name || 'name'
    tables[addTableName] = {
      path: addTablePath.trim(),
      fields: { [firstReq]: firstReq },
    }
    await saveBodyDraft({ ...activeBody, tables }, `已添加表 ${addTableName}`)
    setSelectedTable(addTableName)
    setAddTableOpen(false)
    setAddTableName(undefined)
    setAddTablePath('')
  }

  const handleSaveVisualTable = async (nextPaths: string[], nextFields: Record<string, unknown>) => {
    if (!activeBody || !activeTable) return
    const tables = { ...((activeBody.tables || {}) as Record<string, Record<string, unknown>>) }
    const existing = { ...(tables[activeTable.table] || {}) }
    existing.path = nextPaths.length === 1 ? nextPaths[0] : nextPaths
    existing.fields = nextFields
    tables[activeTable.table] = existing
    await saveBodyDraft({ ...activeBody, tables }, `表 ${activeTable.table} 已保存到草稿`)
  }

  const handleDeleteVisualTable = async () => {
    if (!activeBody || !activeTable) return
    const tables = { ...((activeBody.tables || {}) as Record<string, unknown>) }
    delete tables[activeTable.table]
    if (!Object.keys(tables).length) {
      message.warning('映射包至少保留一张表')
      return
    }
    await saveBodyDraft({ ...activeBody, tables }, `已删除表 ${activeTable.table}`)
    setSelectedTable(undefined)
  }

  const handleCreate = async () => {
    const id = newId.trim().toLowerCase()
    if (!id) {
      message.warning('请输入映射包标识')
      return
    }
    setCreating(true)
    try {
      let bodyText = seedYaml || NEW_MAPPING_YAML
      if (cloneFrom) {
        const src = await readStandardMapping(cloneFrom)
        bodyText = src.draft_yaml || src.published?.yaml || NEW_MAPPING_YAML
      }
      await saveStandardDraft(id, { yaml_text: bodyText, revision: 0 })
      setCreateOpen(false)
      setNewId('')
      setCloneFrom(undefined)
      setSeedYaml(undefined)
      await loadBase()
      setSelectedId(id)
      setSubTab('tables')
      message.success(`已创建草稿 ${id}`)
    } catch (err) {
      message.error((err as Refusal).message)
    } finally {
      setCreating(false)
    }
  }

  const runLiveTrial = async (tables?: string[]) => {
    const ip = trialAddress.trim()
    if (!detail || !ip) {
      message.warning('请输入目标设备管理 IP')
      return
    }
    setTrialRunning(true)
    try {
      const res = await runStandardTrial(detail.id, {
        address: ip,
        port: trialPort || 830,
        username: trialUsername.trim() || undefined,
        password: trialPassword || undefined,
        tables,
        draft: trialUseDraft && detail.has_draft,
      })
      setTrialResult(res)
      setTrialViewTable(tables?.[0] || res.tables[0]?.table)
      if (res.status === 'failed') {
        message.error(res.message || failureText(res.failure_code || null))
      } else {
        message.success(
          `产出 ${res.total_records} 条记录 · 告警 ${res.total_problems} 条 · ${res.elapsed_ms} ms`,
        )
      }
    } catch (err) {
      message.error((err as Refusal).message)
    } finally {
      setTrialRunning(false)
    }
  }

  const activeTrialTable = useMemo(() => {
    if (!trialResult?.tables?.length) return undefined
    return (
      trialResult.tables.find(t => t.table === trialViewTable) ||
      trialResult.tables.find(t => t.table === activeTable?.table) ||
      trialResult.tables[0]
    )
  }, [trialResult, trialViewTable, activeTable?.table])

  const trialRecordColumns = useMemo(() => {
    const rows = activeTrialTable?.records || []
    const keys = Array.from(new Set(rows.flatMap(r => Object.keys(r)))).slice(0, 12)
    return keys.map(key => ({
      title: key,
      dataIndex: key,
      key,
      ellipsis: true,
      render: (v: unknown) => (
        <span className="nc-mono">
          {v === null || v === undefined ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v)}
        </span>
      ),
    }))
  }, [activeTrialTable?.records])

  const earlierTables = useMemo(() => {
    if (!detail || !activeTable) return []
    const idx = detail.table_previews.findIndex(t => t.table === activeTable.table)
    return idx > 0 ? detail.table_previews.slice(0, idx).map(t => t.table) : []
  }, [detail, activeTable])

  const unmappedCatalogTables = useMemo(() => {
    const mapped = new Set((detail?.table_previews || []).map(t => t.table))
    return (catalog?.tables || []).filter(t => !mapped.has(t.table))
  }, [catalog?.tables, detail?.table_previews])

  return (
    <div className="nc-std-root">
      {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 14 }} />}

      {/* Mapping Pack Cards + Create / Import */}
      <div className="nc-std-packs">
        {loadingList ? (
          <Spin />
        ) : (
          summaries.map(item => (
            <button
              key={item.id}
              type="button"
              className={`nc-std-pack ${item.id === selectedId ? 'is-active' : ''}`}
              onClick={() => setSelectedId(item.id)}
            >
              <div className="nc-std-pack-head">
                <strong className="nc-mono">{item.id}</strong>
                {item.published_version ? (
                  <Tag color="blue">v{item.published_version}</Tag>
                ) : (
                  <Tag color="gold">草稿</Tag>
                )}
                {item.has_draft && item.published_version && <Tag color="orange">待发布</Tag>}
              </div>
              <div className="nc-std-pack-meta">
                <span>
                  {item.vendor || '通用'} · {item.platforms.join(', ') || '全部'}
                </span>
                <strong>{item.table_count} 表</strong>
              </div>
            </button>
          ))
        )}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <Button icon={<PlusOutlined />} onClick={() => setCreateOpen(true)}>
            新建 / 克隆
          </Button>
          <Button icon={<UploadOutlined />} onClick={() => setImportOpen(true)}>
            导入 YAML
          </Button>
        </div>
      </div>

      {/* Selected Pack Workbench */}
      {loadingDetail ? (
        <div className="nc-loading">
          <Spin />
        </div>
      ) : !detail ? (
        <Empty description="请选择或新建映射包" />
      ) : (
        <>
          <div className="nc-detail-head" style={{ marginTop: 18, marginBottom: 14 }}>
            <div>
              <div className="nc-detail-id">
                <span className="nc-mono">{detail.id}</span>
                <Space size={6} style={{ marginLeft: 10 }}>
                  <Tag color="geekblue">{detail.vendor || '通用'}</Tag>
                  {detail.platforms.map(p => (
                    <Tag key={p}>{p}</Tag>
                  ))}
                  {detail.published_version && (
                    <Tag color="green" icon={<CheckCircleOutlined />}>
                      v{detail.published_version}
                    </Tag>
                  )}
                  {detail.has_draft && <Tag color="orange">草稿待发布</Tag>}
                </Space>
              </div>
              <div className="nc-muted nc-mono" style={{ marginTop: 4 }}>
                {detail.namespace}
              </div>
            </div>
            <Space wrap size={8}>
              <Button size="small" icon={<EditOutlined />} onClick={openMetaModal}>
                编辑属性
              </Button>
              <Button size="small" icon={<DownloadOutlined />} onClick={() => void handleExportPack()}>
                导出 YAML
              </Button>
              {detail.has_draft && detail.published_version && (
                <Button size="small" onClick={() => void handleDiscardDraft()}>
                  放弃草稿
                </Button>
              )}
              {detail.has_draft && (
                <Button
                  size="small"
                  type="primary"
                  icon={<CloudUploadOutlined />}
                  onClick={() => setPublishOpen(true)}
                >
                  发布上线
                </Button>
              )}
              <Popconfirm
                title={`确定永久删除映射包「${detail.id}」及其历史版本？`}
                onConfirm={() => void handleDeletePack()}
                okText="确认删除"
                cancelText="取消"
                okButtonProps={{ danger: true, type: 'primary' }}
              >
                <Button size="small" danger icon={<DeleteOutlined />}>
                  删除
                </Button>
              </Popconfirm>
              <Segmented
                size="small"
                value={subTab}
                onChange={v => setSubTab(v as 'tables' | 'yaml' | 'catalog')}
                options={[
                  { label: <><TableOutlined /> 可视化映射</>, value: 'tables' },
                  { label: <><CodeOutlined /> YAML</>, value: 'yaml' },
                  { label: '标准表目录', value: 'catalog' },
                ]}
              />
            </Space>
          </div>

          {subTab === 'tables' && (
            <div className="nc-std-grid">
              {/* Left Table List */}
              <div className="nc-std-table-list">
                <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                  <Input.Search
                    allowClear
                    size="small"
                    placeholder="搜索表..."
                    value={tableSearch}
                    onChange={e => setTableSearch(e.target.value)}
                  />
                  <Button
                    size="small"
                    type="primary"
                    icon={<PlusOutlined />}
                    onClick={() => setAddTableOpen(true)}
                  >
                    加表
                  </Button>
                </div>
                <div className="nc-domain-pills">
                  <button
                    type="button"
                    className={domainFilter === 'all' ? 'is-active' : ''}
                    onClick={() => setDomainFilter('all')}
                  >
                    全部 ({detail.table_previews.length})
                  </button>
                  {(catalog?.domains || []).map(dom => {
                    const count = detail.table_previews.filter(t => t.domain === dom.key).length
                    if (!count) return null
                    return (
                      <button
                        key={dom.key}
                        type="button"
                        className={domainFilter === dom.key ? 'is-active' : ''}
                        onClick={() => setDomainFilter(dom.key)}
                      >
                        {dom.label} ({count})
                      </button>
                    )
                  })}
                </div>
                <div className="nc-std-items">
                  {filteredTables.map(item => (
                    <button
                      key={item.table}
                      type="button"
                      className={`nc-std-item ${activeTable?.table === item.table ? 'is-active' : ''}`}
                      onClick={() => {
                        setSelectedTable(item.table)
                        setTrialViewTable(item.table)
                      }}
                    >
                      <div className="nc-std-item-top">
                        <strong>{item.title}</strong>
                        <Tag>{item.field_count}</Tag>
                      </div>
                      <div className="nc-mono nc-muted">{item.table}</div>
                      <div className="nc-std-item-path nc-mono">{item.paths[0]}</div>
                    </button>
                  ))}
                  {!filteredTables.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="无匹配表" />}
                </div>
              </div>

              {/* Right Visual Editor + Live Trial */}
              <div className="nc-std-detail">
                {activeTable ? (
                  <>
                    <VisualTableEditor
                      tableName={activeTable.table}
                      tableTitle={activeTable.title}
                      namespace={detail.namespace}
                      namespaces={((activeBody?.namespaces || {}) as Record<string, string>)}
                      earlierTables={earlierTables}
                      catalogFields={catalogByTable[activeTable.table]?.fields || []}
                      converters={catalog?.converters || []}
                      paths={activeTable.paths}
                      fields={activeTable.fields}
                      filterXml={activeTable.filter_xml}
                      trialTarget={{
                        address: trialAddress,
                        port: trialPort,
                        username: trialUsername,
                        password: trialPassword,
                      }}
                      saving={saving}
                      onSaveTable={handleSaveVisualTable}
                      onDeleteTable={handleDeleteVisualTable}
                    />

                    {/* Live Trial Panel */}
                    <div className="nc-std-card" style={{ marginTop: 14 }}>
                      <div className="nc-std-card-head">
                        <h3>
                          <ExperimentOutlined /> 实机试运行
                        </h3>
                        {onJumpBrowse && (
                          <Button
                            size="small"
                            onClick={() => {
                              const first = activeTable.paths[0] || ''
                              const firstStep = first.split('/')[0] || ''
                              const prefix = firstStep.includes(':') ? firstStep.split(':')[0] : ''
                              const nsMap = ((activeBody?.namespaces || {}) as Record<string, string>)
                              const ns = (prefix && nsMap[prefix]) || detail.namespace
                              const cleanPath = first
                                .split('/')
                                .map(s => (s.includes(':') ? s.split(':')[1] : s))
                                .join('/')
                              onJumpBrowse({ namespace: ns, path: cleanPath })
                            }}
                          >
                            在数据浏览中打开
                          </Button>
                        )}
                      </div>
                      <div className="nc-filters" style={{ marginTop: 10, marginBottom: 10 }}>
                        <Input
                          placeholder="目标 IP"
                          value={trialAddress}
                          onChange={e => setTrialAddress(e.target.value)}
                          style={{ width: 170 }}
                        />
                        <Input
                          placeholder="用户名（留空用默认）"
                          value={trialUsername}
                          onChange={e => setTrialUsername(e.target.value)}
                          autoComplete="off"
                          style={{ width: 155 }}
                        />
                        <Input.Password
                          placeholder="密码（可选）"
                          value={trialPassword}
                          onChange={e => setTrialPassword(e.target.value)}
                          autoComplete="new-password"
                          style={{ width: 145 }}
                        />
                        {devices.length > 0 && (
                          <Select
                            allowClear
                            placeholder="快捷填 IP"
                            style={{ width: 140 }}
                            value={undefined}
                            onChange={ip => ip && setTrialAddress(String(ip))}
                            options={devices
                              .filter(d => d.ip)
                              .map(d => ({
                                value: d.ip!,
                                label: `${d.device_name || d.ip} (${d.ip})`,
                              }))}
                          />
                        )}
                        {detail.has_draft && (
                          <span className="nc-inline">
                            <Switch size="small" checked={trialUseDraft} onChange={setTrialUseDraft} />
                            草稿
                          </span>
                        )}
                        <Button
                          type="primary"
                          icon={<PlayCircleOutlined />}
                          loading={trialRunning}
                          disabled={!trialAddress.trim()}
                          onClick={() => void runLiveTrial([activeTable.table])}
                        >
                          试运行此表
                        </Button>
                        <Button
                          icon={<ExperimentOutlined />}
                          loading={trialRunning}
                          disabled={!trialAddress.trim()}
                          onClick={() => void runLiveTrial(undefined)}
                        >
                          整包试运行
                        </Button>
                      </div>

                      {trialResult && trialResult.status === 'failed' && (
                        <Alert
                          type="error"
                          showIcon
                          message={failureText(trialResult.failure_code || null)}
                          description={trialResult.message}
                        />
                      )}

                      {trialResult && trialResult.status === 'succeeded' && (
                        <div className="nc-trial-box">
                          <div className="nc-filters" style={{ marginBottom: 10 }}>
                            <Tag color="blue">{trialResult.device_ip}</Tag>
                            <Tag color="green">记录 {trialResult.total_records}</Tag>
                            <Tag color={trialResult.total_problems ? 'orange' : 'default'}>
                              告警 {trialResult.total_problems}
                            </Tag>
                            {!!trialResult.failed_count && (
                              <Tag color="red">RPC 失败 {trialResult.failed_count}</Tag>
                            )}
                            <span className="nc-muted">{trialResult.elapsed_ms} ms</span>
                          </div>

                          {trialResult.tables.length > 1 && (
                            <div className="nc-domain-pills" style={{ marginBottom: 10 }}>
                              {trialResult.tables.map(t => (
                                <button
                                  key={t.table}
                                  type="button"
                                  className={activeTrialTable?.table === t.table ? 'is-active' : ''}
                                  onClick={() => setTrialViewTable(t.table)}
                                >
                                  {t.table} ({t.record_count})
                                  {t.problem_count > 0 ? ` ⚠${t.problem_count}` : ''}
                                </button>
                              ))}
                            </div>
                          )}

                          {activeTrialTable && (
                            <>
                              <Space wrap style={{ marginBottom: 8 }}>
                                {statusTag(activeTrialTable.status)}
                                <strong className="nc-mono">{activeTrialTable.table}</strong>
                                <span className="nc-muted">
                                  {activeTrialTable.record_count} 条 ·{' '}
                                  {activeTrialTable.reply_bytes < 1024
                                    ? `${activeTrialTable.reply_bytes} B`
                                    : `${(activeTrialTable.reply_bytes / 1024).toFixed(1)} KB`}{' '}
                                  · {activeTrialTable.elapsed_ms} ms
                                </span>
                                {!activeTrialTable.requested && <Tag color="purple">依赖表</Tag>}
                              </Space>
                              {activeTrialTable.error && (
                                <Alert
                                  type="error"
                                  showIcon
                                  message={activeTrialTable.error}
                                  style={{ marginBottom: 8 }}
                                />
                              )}
                              <Tabs
                                size="small"
                                items={[
                                  {
                                    key: 'records',
                                    label: `标准记录 (${activeTrialTable.record_count})`,
                                    children: (
                                      <Table
                                        size="small"
                                        rowKey={(_, idx) => String(idx)}
                                        dataSource={activeTrialTable.records}
                                        columns={trialRecordColumns}
                                        pagination={{ pageSize: 10, hideOnSinglePage: true }}
                                        scroll={{ x: 'max-content' }}
                                        locale={{ emptyText: '无数据行' }}
                                      />
                                    ),
                                  },
                                  {
                                    key: 'xml',
                                    label: `原始 XML (${activeTrialTable.reply_bytes} B)`,
                                    children: (
                                      <pre className="nc-source" style={{ maxHeight: 340 }}>
                                        {activeTrialTable.reply_xml || '（空）'}
                                      </pre>
                                    ),
                                  },
                                  {
                                    key: 'problems',
                                    label: `告警 (${activeTrialTable.problem_count})`,
                                    children: activeTrialTable.problems.length ? (
                                      <Table
                                        size="small"
                                        rowKey={(_, idx) => String(idx)}
                                        pagination={false}
                                        dataSource={activeTrialTable.problems}
                                        columns={[
                                          { title: '行', dataIndex: 'row', width: 60 },
                                          { title: '字段', dataIndex: 'field', render: (v: string) => <span className="nc-mono">{v}</span> },
                                          { title: '问题', dataIndex: 'problem', render: (v: string) => <Tag color="orange">{v}</Tag> },
                                          { title: '设备原值', dataIndex: 'device_value', render: (v: string) => <span className="nc-mono">{v}</span> },
                                        ]}
                                      />
                                    ) : (
                                      <Tag color="green">0 告警</Tag>
                                    ),
                                  },
                                ]}
                              />
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  </>
                ) : (
                  <Empty description="请选择或添加一张标准表" />
                )}
              </div>
            </div>
          )}

          {subTab === 'yaml' && (
            <div className="nc-std-card">
              <div className="nc-filters" style={{ justifyContent: 'flex-end' }}>
                <Button
                  icon={<SaveOutlined />}
                  type={yamlDirty ? 'primary' : 'default'}
                  loading={saving}
                  onClick={() => void handleSaveYamlDraft()}
                >
                  保存草稿
                </Button>
              </div>
              <TextArea
                value={yamlText}
                onChange={e => {
                  setYamlText(e.target.value)
                  setYamlDirty(true)
                }}
                rows={26}
                className="nc-mono"
                spellCheck={false}
                style={{ fontSize: 12, lineHeight: 1.55 }}
              />
              {detail.versions.length > 0 && (
                <div style={{ marginTop: 18 }}>
                  <h4>历史版本</h4>
                  <Table
                    size="small"
                    rowKey="version"
                    pagination={false}
                    dataSource={detail.versions}
                    columns={[
                      { title: '版本', dataIndex: 'version', width: 70, render: (v: number) => `v${v}` },
                      { title: '表数', dataIndex: 'table_count', width: 70 },
                      { title: '发布人', dataIndex: 'published_by', width: 120 },
                      {
                        title: '发布时间',
                        dataIndex: 'published_at',
                        width: 180,
                        render: (v: string | null) => (v ? new Date(v).toLocaleString('zh-CN') : '—'),
                      },
                      { title: '说明', dataIndex: 'note' },
                      {
                        title: '摘要',
                        dataIndex: 'sha256',
                        render: (v: string) => <span className="nc-mono nc-muted">{v.slice(0, 12)}</span>,
                      },
                    ]}
                  />
                </div>
              )}
            </div>
          )}

          {subTab === 'catalog' && catalog && (
            <div className="nc-std-card">
              <Table
                size="small"
                rowKey="table"
                pagination={false}
                dataSource={catalog.tables}
                columns={[
                  {
                    title: '标准表',
                    dataIndex: 'table',
                    width: 190,
                    render: (t: string, row) => (
                      <div>
                        <strong className="nc-mono">{t}</strong>
                        <div>
                          {row.required && <Tag color="red">核心</Tag>}
                          {detail.table_previews.some(p => p.table === t) ? (
                            <Tag color="green">已映射</Tag>
                          ) : (
                            <Tag>未映射</Tag>
                          )}
                        </div>
                      </div>
                    ),
                  },
                  {
                    title: '名称 / 标准',
                    dataIndex: 'title',
                    width: 170,
                    render: (v: string, r) => (
                      <>
                        <strong>{v}</strong>
                        <div className="nc-muted">{r.rfc}</div>
                      </>
                    ),
                  },
                  {
                    title: '标准叶子（* 必填）',
                    dataIndex: 'fields',
                    render: (fields: StandardCatalog['tables'][number]['fields']) => (
                      <div className="nc-tags" style={{ marginTop: 0 }}>
                        {fields.map(f => (
                          <Tag key={f.name} color={f.required ? 'blue' : 'default'}>
                            <span className="nc-mono">
                              {f.name}
                              {f.required ? '*' : ''}
                            </span>{' '}
                            {f.label}
                          </Tag>
                        ))}
                      </div>
                    ),
                  },
                ]}
              />
            </div>
          )}
        </>
      )}

      {/* Create / Clone Modal */}
      <Modal
        title="新建 / 克隆映射包"
        open={createOpen}
        onCancel={() => setCreateOpen(false)}
        onOk={() => void handleCreate()}
        okText="创建"
        okButtonProps={{ type: 'primary', loading: creating }}
      >
        <div className="nc-field">
          <Typography.Text strong>映射包标识</Typography.Text>
          <Input
            placeholder="例如 huawei_yunshan、h3c_comware7"
            value={newId}
            onChange={e => setNewId(e.target.value)}
          />
        </div>
        <div className="nc-field">
          <Typography.Text strong>克隆来源（可选）</Typography.Text>
          <Select
            allowClear
            placeholder="留空则从空白模板创建"
            value={cloneFrom}
            onChange={setCloneFrom}
            options={summaries.map(s => ({
              value: s.id,
              label: `${s.id} (${s.vendor} · ${s.table_count} 表)`,
            }))}
          />
        </div>
      </Modal>

      {/* Import YAML Modal */}
      <Modal
        title="导入映射包 (YAML)"
        open={importOpen}
        onCancel={() => setImportOpen(false)}
        onOk={() => void handleImportPack()}
        okText="校验并导入"
        okButtonProps={{ type: 'primary', loading: importing }}
        width={640}
      >
        <div className="nc-field">
          <Typography.Text strong>映射包标识</Typography.Text>
          <Input
            placeholder="小写字母、数字、下划线，例如 juniper_junos"
            value={importId}
            onChange={e => setImportId(e.target.value)}
          />
        </div>
        <div className="nc-field">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <Typography.Text strong>YAML 内容</Typography.Text>
            <label style={{ cursor: 'pointer', color: '#1671e8', fontSize: 12 }}>
              选择本地 .yaml 文件
              <input
                type="file"
                accept=".yaml,.yml,.json,.txt"
                style={{ display: 'none' }}
                onChange={e => {
                  const file = e.target.files?.[0]
                  if (!file) return
                  if (!importId.trim()) {
                    setImportId(file.name.replace(/(-v\d+|-draft)?\.(ya?ml|json)$/i, '').toLowerCase())
                  }
                  void file.text().then(text => setImportYaml(text))
                }}
              />
            </label>
          </div>
          <TextArea
            rows={12}
            className="nc-mono"
            placeholder="粘贴 YAML 内容或点击右上角选择本地文件..."
            value={importYaml}
            onChange={e => setImportYaml(e.target.value)}
          />
        </div>
        <Space size={16}>
          <Checkbox checked={importOverwrite} onChange={e => setImportOverwrite(e.target.checked)}>
            若标识已存在则覆盖草稿
          </Checkbox>
          <Checkbox checked={importPublish} onChange={e => setImportPublish(e.target.checked)}>
            导入后直接发布上线
          </Checkbox>
        </Space>
      </Modal>

      {/* Edit Pack Metadata Modal */}
      <Modal
        title={`编辑映射包属性 · ${detail?.id || ''}`}
        open={metaOpen}
        onCancel={() => setMetaOpen(false)}
        onOk={() => void handleSaveMeta()}
        okText="保存到草稿"
        okButtonProps={{ type: 'primary', loading: saving }}
        width={660}
      >
        <div style={{ display: 'grid', gap: 12 }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div>
              <div className="nc-muted" style={{ marginBottom: 4 }}>厂商 (vendor)</div>
              <Input value={metaVendor} onChange={e => setMetaVendor(e.target.value)} />
            </div>
            <div>
              <div className="nc-muted" style={{ marginBottom: 4 }}>平台标识（逗号分隔）</div>
              <Input value={metaPlatforms} onChange={e => setMetaPlatforms(e.target.value)} placeholder="如 vrp" />
            </div>
          </div>
          <div>
            <div className="nc-muted" style={{ marginBottom: 4 }}>默认命名空间 (namespace)</div>
            <Input className="nc-mono" value={metaNamespace} onChange={e => setMetaNamespace(e.target.value)} />
          </div>
          <div>
            <Typography.Text strong style={{ fontSize: 12 }}>自动匹配规则 (match，正则可选)</Typography.Text>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 6 }}>
              <Input size="small" addonBefore="vendor" value={metaVendorPat} onChange={e => setMetaVendorPat(e.target.value)} placeholder="如 ^huawei" />
              <Input size="small" addonBefore="module" value={metaModulePat} onChange={e => setMetaModulePat(e.target.value)} placeholder="如 ^huawei-(?:ifm|routing)$" />
              <Input size="small" addonBefore="model" value={metaModelPat} onChange={e => setMetaModelPat(e.target.value)} placeholder="可选型号正则" />
              <Input size="small" addonBefore="software" value={metaSoftwarePat} onChange={e => setMetaSoftwarePat(e.target.value)} placeholder="可选版本正则" />
            </div>
          </div>
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <Typography.Text strong style={{ fontSize: 12 }}>扩展命名空间前缀 (namespaces)</Typography.Text>
              <Button
                size="small"
                icon={<PlusOutlined />}
                onClick={() => setMetaNsRows(prev => [...prev, { prefix: '', uri: '' }])}
              >
                添加前缀
              </Button>
            </div>
            <div style={{ maxHeight: 200, overflow: 'auto', display: 'grid', gap: 6 }}>
              {metaNsRows.map((row, idx) => (
                <div key={idx} style={{ display: 'grid', gridTemplateColumns: '120px 1fr 32px', gap: 6 }}>
                  <Input
                    size="small"
                    className="nc-mono"
                    placeholder="前缀"
                    value={row.prefix}
                    onChange={e =>
                      setMetaNsRows(prev => prev.map((r, i) => (i === idx ? { ...r, prefix: e.target.value } : r)))
                    }
                  />
                  <Input
                    size="small"
                    className="nc-mono"
                    placeholder="命名空间 URI"
                    value={row.uri}
                    onChange={e =>
                      setMetaNsRows(prev => prev.map((r, i) => (i === idx ? { ...r, uri: e.target.value } : r)))
                    }
                  />
                  <Button
                    size="small"
                    type="text"
                    danger
                    icon={<DeleteOutlined />}
                    onClick={() => setMetaNsRows(prev => prev.filter((_, i) => i !== idx))}
                  />
                </div>
              ))}
            </div>
          </div>
        </div>
      </Modal>

      {/* Add Standard Table Modal */}
      <Modal
        title="添加标准表"
        open={addTableOpen}
        onCancel={() => setAddTableOpen(false)}
        onOk={() => void handleAddTable()}
        okText="添加"
        okButtonProps={{ type: 'primary', loading: saving }}
      >
        <div className="nc-field">
          <Typography.Text strong>选择标准表</Typography.Text>
          <Select
            showSearch
            optionFilterProp="label"
            placeholder="从标准表目录中选择..."
            value={addTableName}
            onChange={setAddTableName}
            options={unmappedCatalogTables.map(t => ({
              value: t.table,
              label: `${t.title} (${t.table})`,
            }))}
          />
        </div>
        <div className="nc-field">
          <Typography.Text strong>设备采集 XML 路径</Typography.Text>
          <Input
            className="nc-mono"
            placeholder="如 routing:routing/ribs/rib/routes/route"
            value={addTablePath}
            onChange={e => setAddTablePath(e.target.value)}
          />
        </div>
      </Modal>

      {/* Publish Modal */}
      <Modal
        title={`发布 ${detail?.id || ''}`}
        open={publishOpen}
        onCancel={() => setPublishOpen(false)}
        onOk={() => void handlePublish()}
        okText="发布"
        okButtonProps={{ type: 'primary', loading: saving }}
      >
        <Input
          placeholder="变更说明（可选）"
          value={publishNote}
          onChange={e => setPublishNote(e.target.value)}
          onPressEnter={() => void handlePublish()}
        />
      </Modal>
    </div>
  )
}
