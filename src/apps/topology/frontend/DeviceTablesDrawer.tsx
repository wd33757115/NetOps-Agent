import React, { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Alert, Button, Descriptions, Drawer, Empty, Input, Segmented, Space, Spin, Table, Tabs, Tag } from 'antd'
import { ApiOutlined, EyeOutlined, NodeIndexOutlined, TableOutlined } from '@ant-design/icons'
import { api } from '@netops/config/api'

interface TableResponse {
  table: string
  address: string
  evidence_id: string
  observed_at: string
  platform: {
    profile_id?: string | null
    vendor?: string | null
    model?: string | null
    os_family?: string | null
    software_version?: string | null
  }
  capabilities: Record<string, string>
  counts: Record<string, number>
  total?: number
  rows?: Record<string, unknown>[]
}

interface CollectionTraceTable {
  table: string
  title: string
  domain: string
  domain_label: string
  rfc: string
  paths: string[]
  filter_xml: string
  fields: { standard_field: string; rule: string }[]
  status: 'succeeded' | 'empty' | 'problems' | 'failed' | 'not_collected'
  record_count: number
  problem_count: number
  problems: { table: string; row: number; field: string; problem: string; device_value: string }[]
  error: string | null
  source_definition: string | null
  reply_bytes: number
  raw_xml?: string
  raw_truncated?: boolean
  records?: Record<string, unknown>[]
}

interface CollectionTraceResponse {
  snapshot_id: string
  address: string
  observation_id: string
  observed_at: string
  channel: 'netconf_standard' | 'cli'
  mapping_ref: string | null
  mapping_id: string | null
  platform: {
    profile_id?: string | null
    vendor?: string | null
    model?: string | null
    os_family?: string | null
    software_version?: string | null
  }
  source_attempts: Record<string, { source: string; status: string; module?: string; mapping?: string; reason?: string }[]>
  total_tables: number
  succeeded_tables: number
  empty_tables: number
  problem_tables: number
  failed_tables: number
  tables: CollectionTraceTable[]
  cli_commands: {
    command_id: string
    driver: string
    status: string
    output_complete: boolean
    failure_code?: string | null
    output_bytes: number
  }[]
}

const TABLE_TABS: { key: string; label: string }[] = [
  { key: 'interfaces', label: '接口' },
  { key: 'ip', label: 'IP 地址' },
  { key: 'routes', label: '路由表' },
  { key: 'arp', label: 'ARP' },
  { key: 'mac', label: 'MAC' },
  { key: 'lldp', label: 'LLDP' },
  { key: 'security_policies', label: '安全策略' },
  { key: 'security_zones', label: '安全域' },
  { key: 'nat_rules', label: 'NAT 规则' },
  { key: 'acl_rules', label: 'ACL 规则' },
  { key: 'vlan', label: 'VLAN' },
]

function renderCell(key: string, value: unknown) {
  if (value === null || value === undefined || value === '') return '-'
  if (typeof value === 'boolean') return value ? '是' : '否'
  if (key === 'services' && Array.isArray(value)) {
    if (!value.length) return 'any'
    return value
      .map(item => {
        if (!item || typeof item !== 'object') return String(item)
        const svc = item as { protocol?: number; dst_ports?: number[]; src_ports?: number[]; icmp?: (number | null)[] }
        const proto = svc.protocol === 6 ? 'TCP' : svc.protocol === 17 ? 'UDP' : svc.protocol === 1 ? 'ICMP' : svc.protocol === 89 ? 'OSPF' : svc.protocol !== undefined ? `proto:${svc.protocol}` : 'any'
        const dport = svc.dst_ports?.length === 2
          ? (svc.dst_ports[0] === svc.dst_ports[1] ? `:${svc.dst_ports[0]}` : `:${svc.dst_ports[0]}-${svc.dst_ports[1]}`)
          : ''
        const icmp = svc.icmp ? `(${svc.icmp[0] ?? '*'}/${svc.icmp[1] ?? '*'})` : ''
        return `${proto}${dport}${icmp}`
      })
      .join('；')
  }
  if ((key === 'source_zones' || key === 'destination_zones' || key === 'sources' || key === 'destinations') && Array.isArray(value)) {
    return value.length ? value.join(', ') : 'any'
  }
  if (key === 'next_hops' && Array.isArray(value)) {
    return value
      .map(item => {
        if (!item || typeof item !== 'object') return String(item)
        const hop = item as { ip?: string | null; ifname?: string | null; vrf?: string | null }
        const base = [hop.ip, hop.ifname ? `(${hop.ifname})` : ''].filter(Boolean).join(' ')
        return hop.vrf && hop.vrf !== 'default' ? `${base} [${hop.vrf}]` : base || '-'
      })
      .join('；')
  }
  if (Array.isArray(value)) {
    return value
      .map(item => (typeof item === 'object' && item ? JSON.stringify(item) : String(item)))
      .join('；')
  }
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function traceStatusTag(status: CollectionTraceTable['status']) {
  if (status === 'succeeded') return <Tag color="green">成功</Tag>
  if (status === 'empty') return <Tag>空表</Tag>
  if (status === 'problems') return <Tag color="orange">有映射告警</Tag>
  if (status === 'failed') return <Tag color="red">RPC 失败</Tag>
  return <Tag color="default">未采到</Tag>
}

export default function DeviceTablesDrawer({
  snapshotId,
  target,
  onClose,
}: {
  snapshotId?: string
  target?: { address: string; name?: string; mode?: 'tables' | 'trace' }
  onClose: () => void
}) {
  const navigate = useNavigate()
  const [drawerMode, setDrawerMode] = useState<'tables' | 'trace'>('tables')
  const [activeTable, setActiveTable] = useState('interfaces')
  const [query, setQuery] = useState('')
  const [data, setData] = useState<TableResponse>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  // Collection & Mapping Provenance state
  const [traceData, setTraceData] = useState<CollectionTraceResponse>()
  const [traceLoading, setTraceLoading] = useState(false)
  const [traceError, setTraceError] = useState('')
  const [selectedTraceTable, setSelectedTraceTable] = useState<string>()
  const [traceDetail, setTraceDetail] = useState<CollectionTraceTable>()
  const [traceDetailLoading, setTraceDetailLoading] = useState(false)

  useEffect(() => {
    if (target) {
      setDrawerMode(target.mode || 'tables')
      setSelectedTraceTable(undefined)
      setTraceDetail(undefined)
    }
  }, [target])

  useEffect(() => {
    if (!snapshotId || !target?.address || drawerMode !== 'tables') {
      return
    }
    let alive = true
    setLoading(true)
    setError('')
    api
      .get<TableResponse>(
        `/apps/topology/snapshots/${snapshotId}/devices/${encodeURIComponent(target.address)}/tables`,
        { params: { table: activeTable, q: query.trim() || undefined, limit: 200 } },
      )
      .then(res => {
        if (alive) setData(res.data)
      })
      .catch(err => {
        if (alive) setError(err instanceof Error ? err.message : '加载设备表失败')
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => { alive = false }
  }, [snapshotId, target?.address, activeTable, query, drawerMode])

  useEffect(() => {
    if (!snapshotId || !target?.address || drawerMode !== 'trace') {
      return
    }
    let alive = true
    setTraceLoading(true)
    setTraceError('')
    api
      .get<CollectionTraceResponse>(
        `/apps/topology/snapshots/${snapshotId}/devices/${encodeURIComponent(target.address)}/collection-trace`,
      )
      .then(res => {
        if (!alive) return
        setTraceData(res.data)
        const first = res.data.tables.find(t => t.status === 'succeeded') || res.data.tables[0]
        if (first) setSelectedTraceTable(prev => prev || first.table)
      })
      .catch(err => {
        if (alive) setTraceError(err instanceof Error ? err.message : '加载采集溯源失败')
      })
      .finally(() => {
        if (alive) setTraceLoading(false)
      })
    return () => { alive = false }
  }, [snapshotId, target?.address, drawerMode])

  useEffect(() => {
    if (!snapshotId || !target?.address || drawerMode !== 'trace' || !selectedTraceTable) {
      return
    }
    let alive = true
    setTraceDetailLoading(true)
    api
      .get<CollectionTraceResponse>(
        `/apps/topology/snapshots/${snapshotId}/devices/${encodeURIComponent(target.address)}/collection-trace`,
        { params: { table: selectedTraceTable } },
      )
      .then(res => {
        if (!alive) return
        const found = res.data.tables.find(t => t.table === selectedTraceTable)
        setTraceDetail(found)
      })
      .catch(() => {
        if (alive) setTraceDetail(undefined)
      })
      .finally(() => {
        if (alive) setTraceDetailLoading(false)
      })
    return () => { alive = false }
  }, [snapshotId, target?.address, drawerMode, selectedTraceTable])

  const columns = useMemo(() => {
    const rows = data?.rows || []
    const keys = Array.from(new Set(rows.flatMap(r => Object.keys(r)))).slice(0, 10)
    return keys.map(key => ({
      title: key,
      dataIndex: key,
      key,
      ellipsis: true,
      render: (value: unknown) => <span className="tp-cell-mono">{renderCell(key, value)}</span>,
    }))
  }, [data?.rows])

  const traceRecordCols = useMemo(() => {
    const rows = traceDetail?.records || []
    const keys = Array.from(new Set(rows.flatMap(r => Object.keys(r)))).slice(0, 10)
    return keys.map(key => ({
      title: key,
      dataIndex: key,
      key,
      ellipsis: true,
      render: (value: unknown) => <span className="tp-cell-mono">{renderCell(key, value)}</span>,
    }))
  }, [traceDetail?.records])

  const openInNetconfApp = (tableName?: string) => {
    if (!traceData?.mapping_id) return
    const params = new URLSearchParams({ step: 'standard', mapping: traceData.mapping_id })
    if (tableName) params.set('table', tableName)
    onClose()
    navigate(`/apps/netconf-api?${params.toString()}`)
  }

  return (
    <Drawer
      title={`设备检视 · ${target?.name || target?.address || ''}`}
      open={!!target}
      onClose={onClose}
      width={980}
      extra={
        <Segmented
          value={drawerMode}
          onChange={v => setDrawerMode(v as 'tables' | 'trace')}
          options={[
            { label: <><TableOutlined /> 转发表数据</>, value: 'tables' },
            { label: <><NodeIndexOutlined /> 采集与映射溯源</>, value: 'trace' },
          ]}
        />
      }
    >
      {drawerMode === 'tables' ? (
        <>
          {error && <Alert type="error" message={error} style={{ marginBottom: 12 }} />}
          {data && (
            <div className="tp-device-banner">
              <Space wrap size={8}>
                <Tag color="blue">{data.address}</Tag>
                {data.platform.vendor && <Tag>{data.platform.vendor}</Tag>}
                {data.platform.model && <Tag>{data.platform.model}</Tag>}
                {data.platform.software_version && <Tag>{data.platform.software_version}</Tag>}
                <span className="tp-muted">观测于 {new Date(data.observed_at).toLocaleString()}</span>
              </Space>
            </div>
          )}

          <div className="tp-device-toolbar">
            <Input.Search
              allowClear
              placeholder="按接口名、网段、IP、协议或规则名过滤..."
              onSearch={value => setQuery(value)}
              onChange={e => { if (!e.target.value) setQuery('') }}
              style={{ maxWidth: 360 }}
            />
            {data?.total !== undefined && <span className="tp-muted">匹配 {data.total} 条（当前最多展示 200 条）</span>}
          </div>

          <Tabs
            activeKey={activeTable}
            onChange={key => setActiveTable(key)}
            items={TABLE_TABS.map(tab => ({
              key: tab.key,
              label: `${tab.label} (${data?.counts?.[tab.key] ?? 0})`,
            }))}
          />

          {loading ? (
            <div className="tp-center-spin"><Spin /></div>
          ) : (
            <Table
              size="small"
              rowKey={(_, idx) => String(idx)}
              dataSource={data?.rows || []}
              columns={columns}
              pagination={{ pageSize: 20, hideOnSinglePage: true }}
              scroll={{ x: 'max-content' }}
              locale={{ emptyText: '当前表无观测记录' }}
            />
          )}
        </>
      ) : (
        <>
          {traceError && <Alert type="error" showIcon message={traceError} style={{ marginBottom: 12 }} />}
          {traceLoading ? (
            <div className="tp-center-spin"><Spin tip="加载采集路径与映射明细..." /></div>
          ) : !traceData ? (
            <Empty description="暂无采集溯源数据" />
          ) : (
            <>
              <div className="tp-device-toolbar" style={{ marginBottom: 14 }}>
                <Space wrap size={6}>
                  <Tag color="blue">{traceData.address}</Tag>
                  <Tag color={traceData.channel === 'netconf_standard' ? 'geekblue' : 'default'}>
                    {traceData.channel === 'netconf_standard' ? 'NETCONF 标准映射' : 'SSH CLI 采集'}
                  </Tag>
                  {traceData.mapping_ref && <Tag color="purple">映射包：{traceData.mapping_ref}</Tag>}
                  <Tag color="green">成功 {traceData.succeeded_tables}</Tag>
                  <Tag>空表 {traceData.empty_tables}</Tag>
                  {traceData.problem_tables > 0 && <Tag color="orange">告警 {traceData.problem_tables}</Tag>}
                  {traceData.failed_tables > 0 && <Tag color="red">失败 {traceData.failed_tables}</Tag>}
                </Space>
                {traceData.mapping_id && (
                  <Button
                    type="primary"
                    size="small"
                    icon={<ApiOutlined />}
                    onClick={() => openInNetconfApp(selectedTraceTable)}
                  >
                    在 NETCONF 接口中查看 / 调试映射
                  </Button>
                )}
              </div>

              {Object.keys(traceData.source_attempts || {}).length > 0 && (
                <Descriptions size="small" column={1} bordered style={{ marginBottom: 14 }}>
                  {Object.entries(traceData.source_attempts).map(([topic, attempts]) => (
                    <Descriptions.Item key={topic} label={`通道协商 (${topic})`}>
                      <Space wrap size={6}>
                        {attempts.map((a, idx) => (
                          <Tag key={idx} color={a.status === 'used' ? 'green' : 'default'}>
                            {a.source}
                            {a.module ? ` (${a.module})` : a.mapping ? ` (${a.mapping})` : ''}：
                            {a.status === 'used' ? '采用' : a.reason || a.status}
                          </Tag>
                        ))}
                      </Space>
                    </Descriptions.Item>
                  ))}
                </Descriptions>
              )}

              {traceData.tables.length > 0 ? (
                <>
                  <Table<CollectionTraceTable>
                    size="small"
                    rowKey="table"
                    dataSource={traceData.tables}
                    pagination={{ pageSize: 8, hideOnSinglePage: true }}
                    rowClassName={row => (row.table === selectedTraceTable ? 'tp-row-active' : '')}
                    onRow={row => ({ onClick: () => setSelectedTraceTable(row.table) })}
                    columns={[
                      {
                        title: '标准表',
                        render: (_, r) => (
                          <div>
                            <strong>{r.title}</strong>
                            <div className="tp-cell-mono tp-muted">{r.table}</div>
                          </div>
                        ),
                      },
                      {
                        title: '领域',
                        dataIndex: 'domain_label',
                        width: 110,
                        render: (v: string) => <Tag>{v}</Tag>,
                      },
                      {
                        title: 'NETCONF 采集路径',
                        dataIndex: 'paths',
                        ellipsis: true,
                        render: (paths: string[]) => (
                          <span className="tp-cell-mono">{paths.join('；') || '—'}</span>
                        ),
                      },
                      {
                        title: '状态',
                        dataIndex: 'status',
                        width: 100,
                        render: (s: CollectionTraceTable['status']) => traceStatusTag(s),
                      },
                      {
                        title: '映射行数',
                        dataIndex: 'record_count',
                        width: 85,
                      },
                      {
                        title: '回包大小',
                        dataIndex: 'reply_bytes',
                        width: 90,
                        render: (b: number) => (b ? (b < 1024 ? `${b} B` : `${(b / 1024).toFixed(1)} KB`) : '—'),
                      },
                      {
                        title: '',
                        width: 80,
                        render: (_, r) => (
                          <Button
                            size="small"
                            type="link"
                            icon={<EyeOutlined />}
                            onClick={e => {
                              e.stopPropagation()
                              setSelectedTraceTable(r.table)
                            }}
                          >
                            对照
                          </Button>
                        ),
                      },
                    ]}
                  />

                  {selectedTraceTable && (
                    <div style={{ marginTop: 16, border: '1px solid #dce3ed', borderRadius: 10, padding: 14, background: '#fbfcfe' }}>
                      <div className="tp-device-toolbar" style={{ marginBottom: 10 }}>
                        <Space>
                          <strong>表级白盒对照：{traceDetail?.title || selectedTraceTable}</strong>
                          <Tag className="tp-cell-mono">{selectedTraceTable}</Tag>
                          {traceDetail?.source_definition && (
                            <span className="tp-muted tp-cell-mono">来源：{traceDetail.source_definition}</span>
                          )}
                        </Space>
                        {traceData.mapping_id && (
                          <Button size="small" onClick={() => openInNetconfApp(selectedTraceTable)}>
                            去 NETCONF 接口编辑此表映射
                          </Button>
                        )}
                      </div>

                      {traceDetailLoading ? (
                        <div className="tp-center-spin"><Spin /></div>
                      ) : !traceDetail ? (
                        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无详情" />
                      ) : (
                        <>
                          {traceDetail.error && (
                            <Alert type="error" showIcon message="设备返回 RPC 错误" description={traceDetail.error} style={{ marginBottom: 10 }} />
                          )}
                          <Tabs
                            size="small"
                            items={[
                              {
                                key: 'rules',
                                label: `采集 Filter 与映射规则 (${traceDetail.fields.length})`,
                                children: (
                                  <>
                                    {traceDetail.filter_xml && (
                                      <>
                                        <div className="tp-muted" style={{ marginBottom: 4 }}>下发给设备的 Subtree Filter XML：</div>
                                        <pre className="topology-raw" style={{ marginBottom: 12, maxHeight: 150, overflow: 'auto' }}>
                                          {traceDetail.filter_xml}
                                        </pre>
                                      </>
                                    )}
                                    <Table
                                      size="small"
                                      rowKey="standard_field"
                                      pagination={false}
                                      dataSource={traceDetail.fields}
                                      locale={{ emptyText: '无结构化规则元数据（如直接读取的标准 OpenConfig/RFC 硬件表）' }}
                                      columns={[
                                        { title: '标准字段', dataIndex: 'standard_field', width: 180, render: (v: string) => <strong className="tp-cell-mono">{v}</strong> },
                                        { title: '设备 XML 叶子与转换规则', dataIndex: 'rule', render: (v: string) => <span className="tp-cell-mono">{v}</span> },
                                      ]}
                                    />
                                  </>
                                ),
                              },
                              {
                                key: 'records',
                                label: `映射后标准记录 (${traceDetail.record_count})`,
                                children: (
                                  <Table
                                    size="small"
                                    rowKey={(_, idx) => String(idx)}
                                    dataSource={traceDetail.records || []}
                                    columns={traceRecordCols}
                                    pagination={{ pageSize: 10, hideOnSinglePage: true }}
                                    scroll={{ x: 'max-content' }}
                                    locale={{ emptyText: '该表本次无映射记录' }}
                                  />
                                ),
                              },
                              {
                                key: 'raw',
                                label: `设备原始 XML (${traceDetail.reply_bytes} B)`,
                                children: (
                                  <pre className="topology-raw" style={{ maxHeight: 340, overflow: 'auto' }}>
                                    {traceDetail.raw_xml || '（本次未采集到此表的原始 XML 回包）'}
                                    {traceDetail.raw_truncated ? '\n\n...（已截断，完整内容请查看原始证据切片）' : ''}
                                  </pre>
                                ),
                              },
                              {
                                key: 'problems',
                                label: `映射告警 (${traceDetail.problem_count})`,
                                children: traceDetail.problems.length ? (
                                  <Table
                                    size="small"
                                    rowKey={(_, idx) => String(idx)}
                                    pagination={false}
                                    dataSource={traceDetail.problems}
                                    columns={[
                                      { title: '行号', dataIndex: 'row', width: 70 },
                                      { title: '字段', dataIndex: 'field', render: (v: string) => <span className="tp-cell-mono">{v}</span> },
                                      { title: '问题', dataIndex: 'problem', render: (v: string) => <Tag color="orange">{v}</Tag> },
                                      { title: '设备原值', dataIndex: 'device_value', render: (v: string) => <span className="tp-cell-mono">{v}</span> },
                                    ]}
                                  />
                                ) : (
                                  <Alert type="success" showIcon message="零映射告警" />
                                ),
                              },
                            ]}
                          />
                        </>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <Table
                  size="small"
                  rowKey="command_id"
                  dataSource={traceData.cli_commands}
                  pagination={false}
                  locale={{ emptyText: '无命令采集记录' }}
                  columns={[
                    { title: '命令 ID', dataIndex: 'command_id', render: (v: string) => <span className="tp-cell-mono">{v}</span> },
                    { title: '通道', dataIndex: 'driver' },
                    { title: '状态', dataIndex: 'status', render: (v: string) => <Tag color={v === 'succeeded' ? 'green' : 'red'}>{v}</Tag> },
                    { title: '输出字节', dataIndex: 'output_bytes' },
                  ]}
                />
              )}
            </>
          )}
        </>
      )}
    </Drawer>
  )
}
