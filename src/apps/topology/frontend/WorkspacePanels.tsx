import React, { useCallback, useEffect, useState } from 'react'
import { Alert, Button, Empty, Space, Spin, Switch, Table, Tag, message } from 'antd'
import { CheckCircleOutlined, SyncOutlined } from '@ant-design/icons'
import { api } from '@netops/config/api'

interface CollectionIssueRow {
  id: string
  address: string
  device?: string | null
  capability: string
  transport: string
  kind: string
  explanation?: string
  count: number
  first_seen?: string | null
  last_seen?: string | null
  last_run_id?: string
  last_observation_id?: string | null
  cleared_at?: string | null
  detail?: Record<string, unknown>
}

interface VpnServiceResponse {
  l3nm?: { tree?: Record<string, unknown>; gaps?: Record<string, unknown>[]; relations?: Record<string, unknown>[] }
  l2nm?: { tree?: Record<string, unknown>; gaps?: Record<string, unknown>[]; relations?: Record<string, unknown>[] }
}

const CAP_LABELS: Record<string, string> = {
  node: '整节点采集',
  version: '系统版本',
  interfaces: '接口表',
  lldp: 'LLDP 邻居',
  routes: '路由表',
  evpn_mac: 'EVPN MAC',
  arp: 'ARP 表',
  mac: 'MAC 表',
}

export function IssuesPanel({
  networkId,
  onEvidence,
}: {
  networkId?: string
  onEvidence: (observationId?: string) => void
}) {
  const [rows, setRows] = useState<CollectionIssueRow[]>([])
  const [includeCleared, setIncludeCleared] = useState(false)
  const [loading, setLoading] = useState(false)
  const [reconciling, setReconciling] = useState(false)
  const [error, setError] = useState('')

  const load = useCallback(() => {
    if (!networkId) return
    setLoading(true)
    setError('')
    api
      .get<CollectionIssueRow[]>('/apps/topology/issues', {
        params: { network_id: networkId, include_cleared: includeCleared },
      })
      .then(({ data }) => setRows(data))
      .catch(err => setError(err instanceof Error ? err.message : '加载采集缺口失败'))
      .finally(() => setLoading(false))
  }, [networkId, includeCleared])

  useEffect(() => {
    load()
  }, [load])

  const reconcile = async () => {
    if (!networkId) return
    setReconciling(true)
    try {
      const { data } = await api.post<{ cleared: number }>('/apps/topology/issues/reconcile', null, {
        params: { network_id: networkId },
      })
      message.success(
        data.cleared > 0
          ? `已按当前快照自动消除 ${data.cleared} 条历史已恢复缺口`
          : '当前没有可自动消除的历史残留缺口',
      )
      load()
    } catch (err) {
      message.error(err instanceof Error ? err.message : '对账清理失败')
    } finally {
      setReconciling(false)
    }
  }

  const dismiss = async (id: string) => {
    try {
      await api.post(`/apps/topology/issues/${id}/dismiss`)
      message.success('已标记为已处理')
      load()
    } catch (err) {
      message.error(err instanceof Error ? err.message : '操作失败')
    }
  }

  const openCount = rows.filter(r => !r.cleared_at).length

  return (
    <div className="tp-subpanel">
      <div className="tp-section-title">
        <div>
          <h2>采集健康度与缺口追踪</h2>
          <span>记录每次发现任务中 SSH/NETCONF 失败或部分解析的告警；点击“按最新快照对账”可一键清理已恢复的历史残留</span>
        </div>
        <Space wrap>
          <Button
            type="primary"
            size="small"
            icon={<SyncOutlined />}
            loading={reconciling}
            disabled={!networkId}
            onClick={() => void reconcile()}
          >
            按最新快照对账清理
          </Button>
          <span className="tp-muted">显示已消除记录</span>
          <Switch size="small" checked={includeCleared} onChange={setIncludeCleared} />
        </Space>
      </div>

      {openCount > 0 && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message={`当前有 ${openCount} 条待确认采集缺口。若设备已在最新快照中通过 NETCONF 正常采集，点击右上“按最新快照对账清理”即可清除早期调试/CLI 回退遗留记录。`}
        />
      )}

      {error && <Alert type="error" message={error} style={{ marginBottom: 12 }} />}
      <Table<CollectionIssueRow>
        size="middle"
        rowKey="id"
        loading={loading}
        dataSource={rows}
        pagination={{ pageSize: 15, showSizeChanger: true, hideOnSinglePage: true }}
        expandable={{
          expandedRowRender: row => (
            <div className="tp-issue-detail">
              <div><strong>首次出现：</strong>{row.first_seen ? new Date(row.first_seen).toLocaleString() : '-'} &nbsp; <strong>最近出现：</strong>{row.last_seen ? new Date(row.last_seen).toLocaleString() : '-'}</div>
              <pre className="topology-raw" style={{ marginTop: 8 }}>{JSON.stringify(row.detail || {}, null, 2)}</pre>
            </div>
          ),
        }}
        locale={{ emptyText: '当前网络没有待处理的采集缺口，全部能力采集健康' }}
        columns={[
          {
            title: '设备',
            width: 150,
            render: (_, row) => (
              <>
                <strong>{row.device || row.address}</strong>
                {row.device && <div className="tp-muted">{row.address}</div>}
              </>
            ),
          },
          {
            title: '采集项',
            width: 130,
            render: (_, row) => (
              <Space direction="vertical" size={2}>
                <span>{CAP_LABELS[row.capability] || row.capability}</span>
                <Tag color={row.transport === 'netconf' ? 'blue' : 'default'}>{row.transport.toUpperCase()} · {row.kind}</Tag>
              </Space>
            ),
          },
          {
            title: '产生原因说明',
            dataIndex: 'explanation',
            render: (text, row) => <span>{text || row.kind}</span>,
          },
          { title: '累计', dataIndex: 'count', width: 68 },
          {
            title: '状态',
            width: 84,
            render: (_, row) => (row.cleared_at ? <Tag color="success">已消除</Tag> : <Tag color="warning">待确认</Tag>),
          },
          {
            title: '操作',
            width: 155,
            render: (_, row) => (
              <Space size={4}>
                <Button size="small" disabled={!row.last_observation_id} onClick={() => onEvidence(row.last_observation_id || undefined)}>
                  证据
                </Button>
                {!row.cleared_at && (
                  <Button size="small" icon={<CheckCircleOutlined />} onClick={() => void dismiss(row.id)}>
                    忽略
                  </Button>
                )}
              </Space>
            ),
          },
        ]}
      />
    </div>
  )
}

export function VpnServicesPanel({ snapshotId }: { snapshotId?: string }) {
  const [data, setData] = useState<VpnServiceResponse>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!snapshotId) return
    let alive = true
    setLoading(true)
    setError('')
    api
      .get<VpnServiceResponse>(`/apps/topology/snapshots/${snapshotId}/services`)
      .then(res => {
        if (alive) setData(res.data)
      })
      .catch(err => {
        if (alive) setError(err instanceof Error ? err.message : '加载 VPN 服务视图失败')
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => { alive = false }
  }, [snapshotId])

  if (!snapshotId) return <Empty description="请先完成一次网络发现以生成快照" />
  if (loading) return <div className="tp-center-spin"><Spin /></div>
  if (error) return <Alert type="error" message={error} />

  const l3Services = ((data?.l3nm?.tree as { 'ietf-l3vpn-ntw:l3vpn-ntw'?: { 'vpn-services'?: { 'vpn-service'?: Record<string, unknown>[] } } } | undefined)?.['ietf-l3vpn-ntw:l3vpn-ntw']?.['vpn-services']?.['vpn-service']) || []
  const l2Services = ((data?.l2nm?.tree as { 'ietf-l2vpn-ntw:l2vpn-ntw'?: { 'vpn-services'?: { 'vpn-service'?: Record<string, unknown>[] } } } | undefined)?.['ietf-l2vpn-ntw:l2vpn-ntw']?.['vpn-services']?.['vpn-service']) || []

  if (!l3Services.length && !l2Services.length) {
    return (
      <div className="tp-subpanel">
        <Empty description="当前快照未发现跨设备导出 Route Target 的 L3VPN (RFC 9182) 或 EVPN (RFC 9291) 服务" />
      </div>
    )
  }

  return (
    <div className="tp-subpanel">
      {l3Services.length > 0 && (
        <>
          <div className="tp-section-title"><h2>三层 VPN 服务（RFC 9182 L3NM）</h2><span>{l3Services.length} 个服务</span></div>
          <Table
            size="small"
            rowKey={row => String(row['vpn-id'])}
            dataSource={l3Services}
            pagination={false}
            columns={[
              { title: '服务 ID', dataIndex: 'vpn-id', render: v => <code>{String(v)}</code> },
              { title: '名称', dataIndex: 'vpn-name', render: v => String(v || '-') },
              { title: '拓扑形态', dataIndex: 'vpn-service-topology', render: v => <Tag>{String(v || '-').split(':').pop()}</Tag> },
              {
                title: '成员节点',
                render: (_, row) => {
                  const nodes = ((row['vpn-nodes'] as { 'vpn-node'?: Record<string, unknown>[] } | undefined)?.['vpn-node']) || []
                  return nodes.map(n => String(n['vpn-node-id'] || n['ne-id'])).join('、') || '-'
                },
              },
            ]}
          />
        </>
      )}
      {l2Services.length > 0 && (
        <>
          <div className="tp-section-title" style={{ marginTop: 20 }}><h2>二层 EVPN 服务（RFC 9291 L2NM）</h2><span>{l2Services.length} 个服务</span></div>
          <Table
            size="small"
            rowKey={row => String(row['vpn-id'])}
            dataSource={l2Services}
            pagination={false}
            columns={[
              { title: '服务 ID', dataIndex: 'vpn-id', render: v => <code>{String(v)}</code> },
              { title: '名称', dataIndex: 'vpn-name', render: v => String(v || '-') },
              { title: '拓扑形态', dataIndex: 'vpn-service-topology', render: v => <Tag>{String(v || '-').split(':').pop()}</Tag> },
            ]}
          />
        </>
      )}
    </div>
  )
}
