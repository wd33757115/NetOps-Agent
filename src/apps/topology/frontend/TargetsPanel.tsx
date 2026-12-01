import React, { useCallback, useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Button, Input, Popconfirm, Space, Table, Tag, message } from 'antd'
import { api } from '@netops/config/api'

export interface TargetItem {
  id: string
  address: string
  depth: number
  status: string
  reason?: string | null
  version: number
  evidence_id?: string | null
  platform?: {
    profile_id?: string
    source?: string
    identity?: { vendor?: string; model?: string; os_family?: string }
  } | null
}

export interface TargetSummary {
  total: number
  succeeded: number
  waiting_for_input: number
  running: number
  queued: number
  skipped: number
  cancelled?: number
  failed?: number
}

interface TargetsPageResponse {
  run_id: string
  total: number
  offset: number
  limit: number
  summary: TargetSummary
  items: TargetItem[]
}

const STATUS_LABELS: Record<string, [string, string]> = {
  succeeded: ['采集成功', 'success'],
  waiting_for_input: ['等待人工处理', 'warning'],
  running: ['发现中', 'processing'],
  queued: ['排队中', 'default'],
  skipped: ['人工跳过', 'default'],
  cancelled: ['已取消', 'default'],
  failed: ['采集失败', 'error'],
}

export default function TargetsPanel({
  runId,
  runActive,
  snapshotId,
  refreshToken,
  failures,
  profiles,
  onOpenTarget,
  onInspectDevice,
  onEvidence,
  onTerminal,
  onBatchUpdated,
}: {
  runId?: string
  runActive?: boolean
  snapshotId?: string
  refreshToken: string
  failures: Record<string, string>
  profiles: { value: string; label: string }[]
  onOpenTarget: (row: TargetItem) => void
  onInspectDevice: (address: string) => void
  onEvidence: (id?: string) => void
  onTerminal: (address: string) => void
  onBatchUpdated: () => void
}) {
  const navigate = useNavigate()
  const [status, setStatus] = useState<string>('all')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [loading, setLoading] = useState(false)
  const [data, setData] = useState<TargetsPageResponse>()
  const [selectedIds, setSelectedIds] = useState<React.Key[]>([])
  const [batchBusy, setBatchBusy] = useState(false)

  const load = useCallback(async () => {
    if (!runId) {
      setData(undefined)
      return
    }
    setLoading(true)
    try {
      const { data: res } = await api.get<TargetsPageResponse>(`/apps/topology/runs/${runId}/targets`, {
        params: {
          status: status === 'all' ? undefined : status,
          q: query.trim() || undefined,
          offset: (page - 1) * pageSize,
          limit: pageSize,
        },
      })
      setData(res)
    } catch {
      /* keep prior table */
    } finally {
      setLoading(false)
    }
  }, [runId, status, query, page, pageSize])

  useEffect(() => {
    setPage(1)
    setSelectedIds([])
  }, [runId, status, query])

  useEffect(() => {
    void load()
  }, [load, refreshToken])

  const runBatch = async (action: 'skip' | 'retry', useAllWaiting = false) => {
    if (!runId) return
    setBatchBusy(true)
    try {
      const payload = useAllWaiting
        ? { request_id: crypto.randomUUID(), action }
        : { request_id: crypto.randomUUID(), action, target_ids: selectedIds.map(String) }
      const { data: res } = await api.post<{ resolved: number }>(
        `/apps/topology/runs/${runId}/targets/batch-resolve`,
        payload,
      )
      message.success(`已批量${action === 'skip' ? '跳过' : '重试'} ${res.resolved} 台设备`)
      setSelectedIds([])
      onBatchUpdated()
      await load()
    } catch (err) {
      message.error(err instanceof Error ? err.message : '批量操作失败')
    } finally {
      setBatchBusy(false)
    }
  }

  const summary = data?.summary
  const pills: { key: string; label: string; count: number; tone?: string }[] = [
    { key: 'all', label: '全部', count: summary?.total ?? 0 },
    { key: 'succeeded', label: '采集成功', count: summary?.succeeded ?? 0, tone: 'success' },
    { key: 'waiting_for_input', label: '待人工处理', count: summary?.waiting_for_input ?? 0, tone: 'warning' },
    { key: 'running', label: '发现中', count: (summary?.running ?? 0) + (summary?.queued ?? 0), tone: 'processing' },
    { key: 'skipped', label: '已跳过', count: summary?.skipped ?? 0 },
  ]

  return (
    <section className="tp-targets">
      <div className="tp-section-title">
        <div>
          <h2>发现节点</h2>
          <span>共 {summary?.total ?? 0} 个目标 · 支持服务端分页、状态筛选与批量处理（适配 1,000+ 规模）</span>
        </div>
        <Space wrap size={8}>
          <Input.Search
            allowClear
            placeholder="按管理 IP / 原因搜索..."
            style={{ width: 220 }}
            onSearch={value => setQuery(value)}
            onChange={e => { if (!e.target.value) setQuery('') }}
          />
          {runActive && (summary?.waiting_for_input ?? 0) > 0 && (
            <>
              {selectedIds.length > 0 && (
                <>
                  <Button size="small" loading={batchBusy} onClick={() => void runBatch('retry')}>
                    批量重试选中（{selectedIds.length}）
                  </Button>
                  <Button size="small" loading={batchBusy} onClick={() => void runBatch('skip')}>
                    批量跳过选中（{selectedIds.length}）
                  </Button>
                </>
              )}
              <Popconfirm
                title={`确认跳过全部 ${summary?.waiting_for_input} 台等待人工处理的设备？`}
                onConfirm={() => void runBatch('skip', true)}
                okText="全部跳过"
                cancelText="取消"
              >
                <Button size="small" loading={batchBusy}>一键跳过全部待处理</Button>
              </Popconfirm>
            </>
          )}
        </Space>
      </div>

      <div className="tp-status-pills">
        {pills.map(p => (
          <button
            key={p.key}
            type="button"
            className={`tp-status-pill ${status === p.key ? 'is-active' : ''} ${p.tone ? `is-${p.tone}` : ''}`}
            onClick={() => setStatus(p.key)}
          >
            <span>{p.label}</span>
            <strong>{p.count}</strong>
          </button>
        ))}
      </div>

      <Table<TargetItem>
        size="middle"
        rowKey="id"
        loading={loading}
        dataSource={data?.items || []}
        rowSelection={
          runActive
            ? {
                selectedRowKeys: selectedIds,
                onChange: setSelectedIds,
                getCheckboxProps: row => ({ disabled: row.status !== 'waiting_for_input' }),
              }
            : undefined
        }
        pagination={{
          current: page,
          pageSize,
          total: data?.total ?? 0,
          showSizeChanger: true,
          pageSizeOptions: ['20', '50', '100', '200'],
          showTotal: total => `共 ${total} 台设备`,
          onChange: (nextPage, nextSize) => {
            setPage(nextPage)
            setPageSize(nextSize)
          },
        }}
        scroll={{ x: 760 }}
        locale={{ emptyText: '还没有发现节点' }}
        columns={[
          { title: '管理地址', dataIndex: 'address', width: 150, render: v => <span className="tp-cell-mono">{v}</span> },
          { title: '发现深度', dataIndex: 'depth', width: 90 },
          {
            title: '设备平台 / 型号',
            render: (_, row) => {
              const id = row.platform?.identity
              const profile = row.platform?.profile_id
              if (!profile && !id?.model) return <span className="tp-muted">待识别</span>
              const label = profiles.find(p => p.value === profile)?.label || profile || ''
              return (
                <Space size={6} wrap>
                  {id?.model && <Tag color="blue">{id.model}</Tag>}
                  <span>{label}</span>
                  {row.platform?.source && (
                    <span className="tp-muted">· {row.platform.source === 'manual' ? '人工指定' : '自动识别'}</span>
                  )}
                </Space>
              )
            },
          },
          {
            title: '状态',
            render: (_, row) => {
              const [label, color] = STATUS_LABELS[row.status] || [row.status, 'default']
              return (
                <>
                  <Tag color={color}>{label}</Tag>
                  {row.reason && <span className="tp-reason">{failures[row.reason] || row.reason}</span>}
                </>
              )
            },
          },
          {
            title: '操作',
            width: 310,
            render: (_, row) => (
              <Space size={6} wrap>
                {row.status === 'waiting_for_input' && (
                  <Button size="small" type="primary" onClick={() => onOpenTarget(row)}>人工处理</Button>
                )}
                {row.status === 'succeeded' && snapshotId && (
                  <Button size="small" onClick={() => onInspectDevice(row.address)}>转发表</Button>
                )}
                <Button
                  size="small"
                  onClick={() => navigate(`/apps/netconf-api?step=devices&address=${encodeURIComponent(row.address)}`)}
                >
                  NETCONF 探索
                </Button>
                <Button size="small" disabled={!row.evidence_id} onClick={() => onEvidence(row.evidence_id || undefined)}>
                  证据
                </Button>
                <Button size="small" onClick={() => onTerminal(row.address)}>SSH</Button>
              </Space>
            ),
          },
        ]}
      />
    </section>
  )
}
