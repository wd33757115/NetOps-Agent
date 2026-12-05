import React, { useEffect, useMemo, useState } from 'react'
import { Input, Select, Space, Table, Tag, Typography } from 'antd'
import type { DevicePatrolPreviewRow } from '@netops/services/api'

type PreviewStatusFilter = 'all' | 'ready' | 'gap' | 'blocked'

const PAGE_SIZE_OPTIONS = ['10', '20', '50', '100']

export default function PatrolPlanPreview({ rows }: { rows: DevicePatrolPreviewRow[] }) {
  const [keyword, setKeyword] = useState('')
  const [statusFilter, setStatusFilter] = useState<PreviewStatusFilter>('all')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(10)

  const filteredRows = useMemo(() => {
    const q = keyword.trim().toLowerCase()
    return rows.filter((row) => {
      if (statusFilter === 'blocked' && !(row.connection_issues?.length)) return false
      if (statusFilter === 'gap' && !(row.coverage_violations?.length)) return false
      if (statusFilter === 'ready' && (row.connection_issues?.length || row.coverage_violations?.length)) return false
      if (!q) return true
      const haystack = [
        row.device_name,
        row.device_id,
        row.ip,
        row.plan?.profile_name,
        ...(row.commands || []),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      return haystack.includes(q)
    })
  }, [rows, keyword, statusFilter])

  useEffect(() => {
    setPage(1)
  }, [rows, keyword, statusFilter])

  return (
    <section aria-label="巡检设备与执行命令">
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          marginBottom: 8,
        }}
      >
        <div>
          <Typography.Title level={5} style={{ marginBottom: 2 }}>
            巡检设备与执行命令
          </Typography.Title>
          <Typography.Text type="secondary">
            以下命令来自本次预检计划，按所列顺序采集。修改设备或分组后需重新预览。
          </Typography.Text>
        </div>
        <Space wrap size={8}>
          <Input.Search
            allowClear
            size="small"
            placeholder="搜索设备名、IP、命令集或命令"
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            onSearch={(value) => setKeyword(value)}
            style={{ width: 240 }}
          />
          <Select<PreviewStatusFilter>
            size="small"
            value={statusFilter}
            onChange={setStatusFilter}
            style={{ width: 132 }}
            options={[
              { value: 'all', label: '全部预检状态' },
              { value: 'ready', label: '仅看就绪' },
              { value: 'gap', label: '有解析缺口' },
              { value: 'blocked', label: '连接阻断' },
            ]}
          />
          <Typography.Text type="secondary">
            显示 {filteredRows.length} / 共 {rows.length} 台
          </Typography.Text>
        </Space>
      </div>
      <Table<DevicePatrolPreviewRow>
        rowKey="device_id"
        size="small"
        dataSource={filteredRows}
        pagination={{
          current: page,
          pageSize,
          total: filteredRows.length,
          showSizeChanger: true,
          showQuickJumper: true,
          hideOnSinglePage: false,
          pageSizeOptions: PAGE_SIZE_OPTIONS,
          showTotal: (total, range) =>
            total ? `第 ${range[0]}-${range[1]} 条，共 ${total} 台设备` : '共 0 台设备',
          onChange: (nextPage, nextSize) => {
            setPage(nextSize === pageSize ? nextPage : 1)
            setPageSize(nextSize)
          },
        }}
        scroll={{ x: 850 }}
        columns={[
          {
            title: '选中设备',
            width: 200,
            render: (_, row) => (
              <Space direction="vertical" size={2}>
                <Typography.Text strong>{row.device_name || row.device_id}</Typography.Text>
                <Typography.Text type="secondary">{row.ip || '未设置管理地址'}</Typography.Text>
              </Space>
            ),
          },
          {
            title: '命令集 / 分析方式',
            width: 220,
            render: (_, row) => (
              <Space direction="vertical" size={4}>
                <Typography.Text>{row.plan.profile_name || '设备有效采集方案'}</Typography.Text>
                <Typography.Text type="secondary">
                  {row.plan.check_item_ids?.length
                    ? `${row.command_count} 条命令 · ${row.plan.check_item_ids.length} 个检查项`
                    : `${row.command_count} 条命令 · 按命令集采集`}
                </Typography.Text>
                {!!row.plan.check_item_ids?.length && (
                  <details>
                    <summary>查看检查项</summary>
                    {row.plan.check_item_ids.map((id) => (
                      <div key={id}>{id}</div>
                    ))}
                  </details>
                )}
              </Space>
            ),
          },
          {
            title: '即将执行的命令',
            width: 320,
            render: (_, row) =>
              row.commands?.length ? (
                <pre
                  aria-label={`${row.device_name || row.device_id} 的执行命令`}
                  style={{
                    margin: 0,
                    padding: 12,
                    background: '#f5f7fa',
                    borderRadius: 6,
                    maxHeight: 220,
                    overflow: 'auto',
                    whiteSpace: 'pre-wrap',
                    overflowWrap: 'anywhere',
                  }}
                >
                  {row.commands.map((command, index) => `${index + 1}. ${command}`).join('\n')}
                </pre>
              ) : (
                <Typography.Text type="warning">没有可执行命令</Typography.Text>
              ),
          },
          {
            title: '预检状态',
            width: 120,
            render: (_, row) => (
              <Space wrap size={4}>
                <Tag color={row.connection_issues?.length ? 'red' : 'green'}>
                  {row.connection_issues?.length ? '连接阻断' : '就绪'}
                </Tag>
                {!!row.coverage_violations?.length && (
                  <Tag color="orange">解析缺口 {row.coverage_violations.length}</Tag>
                )}
                {row.runtime_asset_health?.status === 'degraded' && (
                  <Tag color="orange">规则资产降级</Tag>
                )}
              </Space>
            ),
          },
        ]}
      />
    </section>
  )
}
