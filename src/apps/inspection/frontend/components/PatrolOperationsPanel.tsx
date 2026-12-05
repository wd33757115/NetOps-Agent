import InspectionDetailPage from '../InspectionDetailPage'
import { inspectionView } from '../inspectionNavigation'
import PatrolTaskInbox from '@netops/components/devices/PatrolTaskInbox'
import { useSearchParams } from 'react-router-dom'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Descriptions, Input, Progress, Select, Space, Switch, Table, Tabs, Tag, Typography, type TableProps } from 'antd'
import { DownloadOutlined, FileExcelOutlined, ReloadOutlined, SearchOutlined, StopOutlined } from '@ant-design/icons'
import { useQuery } from 'react-query'
import { useCanConfigureNetOps } from '@netops/context/AuthContext'
import type { PatrolBatchDeviceItem, PatrolBatchDevicePage, PatrolBatchResultSummary, PatrolBatchSummary } from '@netops/services/api'
import { deviceApi } from '@netops/services/api'
import { openAuthenticatedEventStream } from '@netops/services/authenticatedSse'
import { useIsMobile } from '@netops/hooks/useBreakpoint'
import PatrolBatchPipeline from '@netops/components/devices/PatrolBatchPipeline'
import OfflinePatrolPanel from '@netops/components/devices/PatrolOfflineWorkbench'
import OfflinePatrolResultPanel from '@netops/components/devices/OfflinePatrolResultPanel'
import PatrolReportDialog from '@netops/components/devices/PatrolReportDialog'
import { businessHref } from '@netops/apps/appRoutes'
import { inspectionBatchApi } from '../api'
import { canCancelPatrolBatch } from '@netops/components/devices/patrolBatchLifecycle'

type TableColumns<T> = TableProps<T>['columns']

/** When the batch collected, in the words the offline page uses for its periods. */
const batchCaptureTime = (batch?: PatrolBatchSummary) => {
  const value = batch?.completed_at || batch?.created_at
  return value ? new Date(value).toLocaleString() : '采集时间待确认'
}

interface PatrolBatchCounts {
  total: number
  completed: number
  running: number
  pending: number
  failed: number
  cancelled: number
}

interface PatrolOperationsPanelProps {
  embedded?: boolean
  onNewPatrol?: () => void
  activeBatchResultSummary?: PatrolBatchResultSummary
  activeBatch?: PatrolBatchSummary
  activeBatchDevices?: PatrolBatchDevicePage
  activeBatchDevicesLoading?: boolean
  activeBatchSummary: PatrolBatchCounts
  activePatrolBatchId: string | null
  patrolBatches: PatrolBatchSummary[]
  patrolBatchesLoading?: boolean
  patrolBatchTotal: number
  patrolBatchPage: number
  patrolBatchPageSize: number
  patrolBatchSearch: string
  patrolBatchStatus?: string
  patrolBatchColumns: TableColumns<PatrolBatchSummary>
  showArchivedBatches: boolean
  onClearActiveBatch: () => void
  onCancelBatch: (batchId: string) => void
  onCancelBatchDevice: (batchId: string, deviceId: string, deviceName: string) => void
  onExportBatchReport: (batchId: string) => void
  onExportBatchTechnicalWorkbook: (batchId: string) => void
  onExportBatchRawCli: (batchId: string) => void
  onExportBatchEvents: (batchId: string) => void
  onOpenDeviceEvidence: (
    deviceId?: string | null,
    deviceName?: string | null,
    workflowRunId?: string | null,
    patrolBatchId?: string | null,
  ) => void
  onRefreshActiveBatchRuns: () => void
  onRefreshPatrolBatches: () => void
  onPatrolBatchPageChange: (page: number, pageSize: number) => void
  onPatrolBatchSearch: (value: string) => void
  onPatrolBatchStatusChange: (value?: string) => void
  onRetryRun: (runId: string) => void
  onToggleArchivedBatches: (checked: boolean) => void
  batchDevicePage: number
  batchDeviceSearch: string
  batchDeviceSelectionStatus?: string
  onBatchDevicePageChange: (page: number) => void
  onBatchDeviceSearchChange: (value: string) => void
  onBatchDeviceSelectionStatusChange: (value?: string) => void
  exportBatchReportLoading?: boolean
  exportBatchTechnicalWorkbookLoading?: boolean
  exportBatchRawCliLoading?: boolean
  exportBatchEventsLoading?: boolean
  retryRunLoading?: boolean
  cancelBatchLoading?: boolean
}

const ACTIVE_STATUSES = new Set(['pending', 'queued', 'running', 'in_progress', 'collecting', 'dispatching'])
const ACTIONABLE_STATUSES = new Set(['failed', 'cancelled'])
const PATROL_BATCH_PAGE_SIZE_OPTIONS = ['25', '50', '100']

const statusColor = (status: string) => {
  if (status === 'completed') return 'green'
  if (status === 'failed' || status.endsWith('_failed')) return 'red'
  if (status === 'cancelled') return 'orange'
  if (status === 'blocked_asset_missing' || status === 'unsupported') return 'orange'
  if (ACTIVE_STATUSES.has(status) || status === 'collecting' || status === 'processing' || status === 'planned') return 'blue'
  return 'default'
}

const statusText = (status: string) => {
  const text: Record<string, string> = {
    completed: '完成',
    failed: '失败',
    cancelled: '已取消',
    running: '运行中',
    pending: '等待中',
    queued: '排队中',
    in_progress: '处理中',
    planned: '已计划',
    collecting: '采集中',
    processing: '分析中',
    not_applicable: '不适用',
    unsupported: '不支持',
    blocked_asset_missing: '缺少运行资产',
    collection_failed: '采集失败',
    parse_failed: '解析失败',
    normalization_failed: '标准化失败',
    comparison_failed: '比较失败',
    assessment_failed: '评估失败',
  }
  return text[status] || status || '-'
}

const renderCounterTags = (items?: Record<string, number>, label: (key: string) => string = (key) => key) => {
  const entries = Object.entries(items || {}).filter(([, value]) => Number(value) > 0)
  if (!entries.length) return <Typography.Text type="secondary">暂无</Typography.Text>
  return (
    <Space wrap size={[4, 4]}>
      {entries.map(([key, value]) => <Tag key={key}>{label(key)} {value}</Tag>)}
    </Space>
  )
}

const SELECTOR_FILTER_LABELS: Record<string, string> = {
  keyword: '关键字', vendor: '厂商', model: '型号', family: '系列', platform: '平台',
  group: '设备分组', site: '站点', role: '角色', status: '状态', tag: '标签',
}

/** What a filter-based scope selected, in words. A device list or group is already named by the label. */
const describeSelector = (selector?: Record<string, unknown> | null) => {
  if (!selector || selector.device_ids || selector.dynamic_group_id) return ''
  return Object.entries(selector)
    .filter(([key, value]) => key in SELECTOR_FILTER_LABELS && value !== null && value !== undefined && value !== '')
    .map(([key, value]) => `${SELECTOR_FILTER_LABELS[key]}：${Array.isArray(value) ? value.join('、') : String(value)}`)
    .join('；')
}

const noEventReasonLabel = (reason: string) => {
  const labels: Record<string, string> = {
    no_active_event_rules: '缺少启用中的事件规则',
    evaluated_no_match: '规则已评估但条件未命中',
    policy_ignored: '变化策略已忽略',
    no_event_rule_match: '没有匹配的事件规则',
    event_suppressed: '事件被抑制或去重',
  }
  return labels[reason] || reason
}

const PatrolOperationsPanel: React.FC<PatrolOperationsPanelProps> = ({
  embedded = false,
  onNewPatrol,
  activeBatchResultSummary,
  activeBatch,
  activeBatchDevices,
  activeBatchDevicesLoading,
  activeBatchSummary,
  activePatrolBatchId,
  patrolBatches,
  patrolBatchesLoading,
  patrolBatchTotal,
  patrolBatchPage,
  patrolBatchPageSize,
  patrolBatchSearch,
  patrolBatchStatus,
  patrolBatchColumns,
  showArchivedBatches,
  onClearActiveBatch,
  onCancelBatch,
  onCancelBatchDevice,
  onExportBatchReport,
  onExportBatchTechnicalWorkbook,
  onExportBatchRawCli,
  onExportBatchEvents,
  onOpenDeviceEvidence,
  onRefreshActiveBatchRuns,
  onRefreshPatrolBatches,
  onPatrolBatchPageChange,
  onPatrolBatchSearch,
  onPatrolBatchStatusChange,
  onRetryRun,
  onToggleArchivedBatches,
  batchDevicePage,
  batchDeviceSearch,
  batchDeviceSelectionStatus,
  onBatchDevicePageChange,
  onBatchDeviceSearchChange,
  onBatchDeviceSelectionStatusChange,
  exportBatchReportLoading,
  exportBatchTechnicalWorkbookLoading,
  exportBatchRawCliLoading,
  exportBatchEventsLoading,
  retryRunLoading,
  cancelBatchLoading,
}) => {
  const isMobile = useIsMobile()
  const [liveEvents, setLiveEvents] = useState<Array<Record<string, unknown>>>([])
  const [liveStreamUnavailable, setLiveStreamUnavailable] = useState(false)

  // The online page reads the same result model, opens the same report dialog and keeps its tab in the URL, as the offline page does.
  const [reportBatchId, setReportBatchId] = useState<string>()
  const [searchParams, setSearchParams] = useSearchParams()
  const batchTab = searchParams.get('patrol_batch_tab') || 'overview'
  const changeBatchTab = (value: string) => {
    const next = new URLSearchParams(searchParams)
    if (value === 'overview') next.delete('patrol_batch_tab')
    else next.set('patrol_batch_tab', value)
    setSearchParams(next)
  }
  const batchResultQuery = useQuery(
    ['patrol-batch-result-summary', activePatrolBatchId, activeBatchSummary.completed, activeBatchSummary.running],
    () => inspectionBatchApi.getPatrolBatchResultSummary(activePatrolBatchId!),
    { enabled: Boolean(activePatrolBatchId) && batchTab === 'result', refetchOnWindowFocus: false, retry: false },
  )
  const batchState = activeBatchSummary.running || activeBatchSummary.pending
    ? { color: 'processing', label: '运行中' }
    : activeBatch?.dispatch_status === 'cancelled'
      ? { color: 'default', label: '已取消' }
      : activeBatchSummary.failed
        ? { color: 'warning', label: '部分完成' }
        : { color: 'success', label: '已完成' }

  const canManageRules = useCanConfigureNetOps()
  const refreshActiveBatchRef = useRef(onRefreshActiveBatchRuns)
  refreshActiveBatchRef.current = onRefreshActiveBatchRuns
  const batchIsActive = Boolean(
    activeBatchSummary.running || activeBatchSummary.pending,
  )

  useEffect(() => {
    if (!activePatrolBatchId || !batchIsActive) {
      setLiveEvents([])
      setLiveStreamUnavailable(false)
      return undefined
    }
    const url = deviceApi.getPatrolBatchLiveEventsUrl(activePatrolBatchId)
    return openAuthenticatedEventStream(url, {
      onOpen: () => setLiveStreamUnavailable(false),
      onEvent: (event) => {
        try {
          const payload = JSON.parse(event.data) as Record<string, unknown>
          const eventType = String(payload.type || '')
          // 忽略 SSE 建连握手与周期心跳，只把真正的失败推送展示在告警框中
          if (!eventType || eventType === 'subscribed' || eventType === 'heartbeat') {
            return
          }
          if (
            eventType === 'dispatch_failed'
            || eventType === 'device_patrol_failed'
            || eventType.endsWith('_failed')
          ) {
            setLiveEvents((prev) => [payload, ...prev].slice(0, 20))
            refreshActiveBatchRef.current()
          } else if (eventType === 'batch_cancelled' || eventType === 'batch_device_cancelled') {
            refreshActiveBatchRef.current()
          }
        } catch {
          /* ignore malformed SSE */
        }
      },
      onError: () => setLiveStreamUnavailable(true),
    })
  }, [activePatrolBatchId, batchIsActive])

  const noEventTop3 = useMemo(() => {
    const byReason = activeBatchResultSummary?.no_event_summary?.by_reason || {}
    return Object.entries(byReason)
      .sort((left, right) => Number(right[1]) - Number(left[1]))
      .slice(0, 3)
  }, [activeBatchResultSummary])

  const onlineContent = (
  <Space direction="vertical" size={8} style={{ width: '100%' }}>
    <Space direction="vertical" size={8} style={{ width: '100%' }}>
      <div className="patrol-history__header">
        <Space direction="vertical" size={0}>
          <Typography.Text strong>巡检批次历史</Typography.Text>
          <Typography.Text type="secondary">
            数量均按设备统计；运行期间实时更新，结束后作为批次记录保留。
          </Typography.Text>
        </Space>
        <div className="patrol-history__filters">
          <Input.Search
            key={patrolBatchSearch}
            size="small"
            allowClear
            defaultValue={patrolBatchSearch}
            placeholder="任务名称、批次号、范围或设备"
            className="patrol-history__search"
            onSearch={onPatrolBatchSearch}
          />
          <Select
            size="small"
            allowClear
            placeholder="执行状态"
            value={patrolBatchStatus}
            style={{ width: 112 }}
            options={[
              { label: '运行中', value: 'active' },
              { label: '已完成', value: 'completed' },
              { label: '失败', value: 'failed' },
              { label: '已取消', value: 'cancelled' },
            ]}
            onChange={onPatrolBatchStatusChange}
          />
          <Switch
            aria-label="显示归档批次"
            size="small"
            checked={showArchivedBatches}
            onChange={onToggleArchivedBatches}
            checkedChildren="归档"
            unCheckedChildren="当前"
          />
          <Button size="small" onClick={onRefreshPatrolBatches}>刷新批次</Button>
        </div>
      </div>
      <Table<PatrolBatchSummary>
        className="patrol-history-table"
        rowKey="patrol_batch_id"
        size="small"
        loading={patrolBatchesLoading}
        pagination={{
          current: patrolBatchPage,
          pageSize: patrolBatchPageSize,
          total: patrolBatchTotal,
          showSizeChanger: !isMobile,
          showQuickJumper: !isMobile,
          showLessItems: isMobile,
          pageSizeOptions: PATROL_BATCH_PAGE_SIZE_OPTIONS,
          showTotal: (total, range) => `第 ${range[0]}-${range[1]} 条，共 ${total} 个批次`,
          onChange: onPatrolBatchPageChange,
        }}
        dataSource={patrolBatches}
        columns={patrolBatchColumns}
        scroll={{ x: 1300 }}
      />
    </Space>
    {activePatrolBatchId && (
      <InspectionDetailPage open title={activeBatch?.ticket_id?.trim() || activeBatch?.target_label || '在线巡检任务'}
        subtitle={activePatrolBatchId} backLabel="返回在线任务" onClose={onClearActiveBatch}
        extra={<Space>
            {canCancelPatrolBatch({
              archived: activeBatch?.archived,
              dispatchStatus: activeBatch?.dispatch_status,
              runningCount: activeBatchSummary.running,
              pendingCount: activeBatchSummary.pending,
            }) && (
              <Button
                size="small"
                danger
                icon={<StopOutlined />}
                loading={cancelBatchLoading}
                onClick={() => onCancelBatch(activePatrolBatchId)}
              >
                取消运行
              </Button>
            )}
            <Button size="small" onClick={onRefreshActiveBatchRuns}>刷新</Button>

        </Space>}>
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <section className="patrol-task-context" aria-label="巡检范围">
          <Space wrap>
            <Tag color={batchState.color}>{batchState.label}</Tag>
            <Tag>在线采集 · 当前巡检</Tag>
            {activeBatch?.archived && <Tag color="warning">已归档</Tag>}
            <Typography.Text type="secondary">采集：{batchCaptureTime(activeBatch)}</Typography.Text>
          </Space>
          <Typography.Paragraph type="secondary">结论仅适用于上述采集时间和已覆盖范围。</Typography.Paragraph>
        </section>
        <Tabs activeKey={batchTab} onChange={changeBatchTab} items={[
          { key: 'overview', label: '任务信息', children: <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Descriptions
              size="small"
              bordered
              column={isMobile ? 1 : 2}
              labelStyle={isMobile ? { minWidth: 88, width: 88 } : undefined}
            >
              <Descriptions.Item label="任务名称" span={2}>
                <Typography.Text strong>{activeBatch?.ticket_id?.trim() || activeBatch?.target_label || '在线巡检任务'}</Typography.Text>
              </Descriptions.Item>
              <Descriptions.Item label="巡检范围" span={2}>
                <Space direction="vertical" size={2}>
                  <Typography.Text strong>{activeBatch?.target_label || activeBatchDevices?.target_label || '旧批次未保存范围快照'}</Typography.Text>
                  {describeSelector(activeBatch?.selector || activeBatchDevices?.selector) && (
                    <Typography.Text type="secondary">
                      {describeSelector(activeBatch?.selector || activeBatchDevices?.selector)}
                    </Typography.Text>
                  )}
                </Space>
              </Descriptions.Item>
              <Descriptions.Item label="设备范围">
                目标 {activeBatch?.target_count ?? activeBatchDevices?.target_count ?? activeBatchSummary.total} · 发起 {activeBatch?.launched_count ?? activeBatchDevices?.launched_count ?? activeBatchSummary.total} · 跳过 {activeBatch?.skipped_count ?? activeBatchDevices?.skipped_count ?? 0}
              </Descriptions.Item>
              <Descriptions.Item label="执行结果">
                完成 {activeBatchSummary.completed} · 运行 {activeBatchSummary.running} · 等待 {activeBatchSummary.pending} · 失败 {activeBatchSummary.failed} · 取消 {activeBatchSummary.cancelled}
              </Descriptions.Item>
              {activeBatch?.dispatch_status === 'cancelled' && activeBatch.dispatch_error && (
                <Descriptions.Item label="取消记录" span={2}>
                  <Typography.Text type="secondary">{activeBatch.dispatch_error}</Typography.Text>
                </Descriptions.Item>
              )}
              {activeBatchResultSummary && (
                <>
                  <Descriptions.Item label="变化 / 事件">
                    {activeBatchResultSummary.change_count} / {activeBatchResultSummary.event_count}
                  </Descriptions.Item>
                  <Descriptions.Item label="当前异常 / 规则评估">
                    {activeBatchResultSummary.current_finding_count || 0} / {activeBatchResultSummary.current_state_rule_coverage?.evaluated_observation_count || 0}
                  </Descriptions.Item>
                  <Descriptions.Item label="事件类型">
                    {renderCounterTags(activeBatchResultSummary.event_types)}
                  </Descriptions.Item>
                </>
              )}
            </Descriptions>
            <Progress
              percent={(activeBatch?.target_count || activeBatchSummary.total)
                ? Math.round(((activeBatchSummary.completed + activeBatchSummary.failed + activeBatchSummary.cancelled + (activeBatch?.skipped_count || 0))
                  / (activeBatch?.target_count || activeBatchSummary.total)) * 100)
                : 0}
              status={activeBatchSummary.failed || activeBatch?.skipped_count ? 'exception'
                : activeBatchSummary.running || activeBatchSummary.pending ? 'active' : 'success'}
            />

            {liveStreamUnavailable && (
              <Alert
                type="warning"
                showIcon
                message="实时事件流暂不可用"
                description="页面仍按固定间隔刷新批次状态；任务执行不受影响，错误信息可能延迟数秒显示。"
              />
            )}

            {liveEvents.length > 0 && (
              <Alert
                type="error"
                showIcon
                message="实时失败推送"
                description={(
                  <Space direction="vertical" size={2}>
                    {liveEvents.slice(0, 5).map((event, index) => (
                      <Typography.Text key={`${String(event.type)}-${index}`} type="danger">
                        {String(event.type || 'event')}
                        {event.device_id ? ` · ${String(event.device_id)}` : ''}
                        {event.failure_code ? ` · ${String(event.failure_code)}` : ''}
                        {event.error ? ` · ${String(event.error)}` : ''}
                      </Typography.Text>
                    ))}
                  </Space>
                )}
              />
            )}

            {(activeBatchSummary.failed > 0 || activeBatchSummary.cancelled > 0 || (activeBatch?.skipped_count || 0) > 0) && (
              <Alert type="warning" showIcon
                message={`有 ${activeBatchSummary.failed + activeBatchSummary.cancelled + (activeBatch?.skipped_count || 0)} 台设备需要处理`}
                description="预检跳过（含 Parser 覆盖策略 skip/block）、登录/采集失败和取消设备均保留在设备清单中，可按状态筛选后查看证据或重试。" />
            )}

          </Space> },
          { key: 'devices', label: `设备 (${activeBatchDevices?.total ?? activeBatch?.target_count ?? activeBatchSummary.total})`, children: <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              <Space wrap>
                <Typography.Text strong>设备执行明细</Typography.Text>
                <Input.Search key={`${activePatrolBatchId}-${batchDeviceSearch}`} allowClear
                  defaultValue={batchDeviceSearch}
                  placeholder="搜索设备名、设备 ID 或管理地址" style={{ width: 320 }}
                  onSearch={onBatchDeviceSearchChange}
                  onChange={(event) => !event.target.value && onBatchDeviceSearchChange('')} />
                <Select allowClear aria-label="设备选择结果" placeholder="全部设备" style={{ width: 160 }}
                  value={batchDeviceSelectionStatus}
                  onChange={onBatchDeviceSelectionStatusChange}
                  options={[
                    { value: 'launched', label: '已发起' },
                    { value: 'skipped', label: '预检跳过' },
                  ]} />
              </Space>
              {activeBatchDevices ? (
                <Table<PatrolBatchDeviceItem>
                  rowKey="device_id"
                  size="small"
                  loading={activeBatchDevicesLoading}
                  dataSource={activeBatchDevices.items}
                  pagination={{
                    current: batchDevicePage,
                    pageSize: activeBatchDevices.limit,
                    total: activeBatchDevices.total,
                    showSizeChanger: false,
                    showTotal: (total) => `共 ${total} 台设备`,
                    onChange: onBatchDevicePageChange,
                  }}
                  columns={[
                    { title: '设备', width: 260, render: (_, row) => (
                      <Space direction="vertical" size={0}>
                        <Typography.Text strong>{row.device_name || row.device_id}</Typography.Text>
                        <Typography.Text type="secondary">{row.management_ip || row.device_id}</Typography.Text>
                      </Space>
                    ) },
                    { title: '范围结果', dataIndex: 'selection_status', width: 120,
                      render: (value) => (
                        <Tag color={value === 'launched' ? 'green' : value === 'selected' ? 'blue' : 'orange'}>
                          {value === 'launched' ? '已发起' : value === 'selected' ? '待分发' : '预检跳过'}
                        </Tag>
                      ) },
                    { title: '登录 / 采集', dataIndex: 'connection_status', width: 130,
                      render: (value) => <Tag color={value === 'succeeded' ? 'green' : value === 'failed' ? 'red' : value === 'pending' ? 'blue' : 'default'}>{value === 'succeeded' ? '成功' : value === 'failed' ? '失败' : value === 'pending' ? '处理中' : value === 'not_attempted' ? '未尝试' : '待确认'}</Tag> },
                    { title: '执行状态', dataIndex: 'workflow_status', width: 120,
                      render: (value, row) => {
                        const executionStatus = row.execution_status || value
                        return executionStatus ? <Tag color={statusColor(executionStatus)}>{statusText(executionStatus)}</Tag> : '-'
                      } },
                    { title: '失败原因', width: 320, render: (_, row) => row.error_message
                      ? <Typography.Text type="danger">{row.failure_code ? `${row.failure_code}: ` : ''}{row.error_message}</Typography.Text>
                      : <Typography.Text type="secondary">-</Typography.Text> },
                    { title: '操作', width: 230, fixed: 'right', render: (_, row) => {
                      const executionStatus = row.execution_status || row.workflow_status || ''
                      return (
                      <Space>
                        <Button size="small" icon={<SearchOutlined />}
                          onClick={() => onOpenDeviceEvidence(
                            row.device_id,
                            row.device_name,
                            row.workflow_run_id,
                            activePatrolBatchId,
                          )}>巡检详情</Button>
                        {ACTIONABLE_STATUSES.has(executionStatus) && (
                          <Button size="small" icon={<ReloadOutlined />} loading={retryRunLoading}
                            onClick={() => onRetryRun(row.device_id)}>重试</Button>
                        )}
                        {activePatrolBatchId && ACTIVE_STATUSES.has(executionStatus) && (
                          <Button size="small" danger icon={<StopOutlined />} loading={cancelBatchLoading}
                            onClick={() => onCancelBatchDevice(
                              activePatrolBatchId,
                              row.device_id,
                              row.device_name || row.device_id,
                            )}>停止</Button>
                        )}
                      </Space>
                      )
                    } },
                  ]}
                  scroll={{ x: 1200 }}
                />
              ) : (
                <Alert type="info" showIcon message="旧批次没有设备清单"
                  description="仍可查看最终报告；新发起批次会保存完整目标范围并支持服务端分页。" />
              )}
            </Space>
          </Space> },
          { key: 'flow', label: '巡检执行流程', children: <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <PatrolBatchPipeline
              batch={activeBatch}
              counts={activeBatchSummary}
              summary={activeBatchResultSummary}
            />

            {activeBatchResultSummary?.quality && (
              <Alert
                type={activeBatchResultSummary.quality.status === 'ready'
                  ? 'success'
                  : activeBatchResultSummary.quality.status === 'not_started'
                    ? 'info'
                    : 'warning'}
                showIcon
                message={`巡检质量：${activeBatchResultSummary.quality.status === 'ready'
                  ? '就绪'
                  : activeBatchResultSummary.quality.status === 'not_started'
                    ? '未开始 / 暂无质量数据'
                    : '降级'}`}
                description={
                  `命令 ${activeBatchResultSummary.quality.execution_success_count || 0}/${activeBatchResultSummary.quality.command_count || 0} 执行成功，`
                  + `解析 ${activeBatchResultSummary.quality.parser_ready_count || 0}/${activeBatchResultSummary.quality.parser_eligible_count || 0} 项就绪，`
                  + `形成 ${activeBatchResultSummary.quality.observation_count || 0} 条结构化结果`
                }
              />
            )}

            {(activeBatchResultSummary?.no_event_summary?.total || 0) > 0 && (
              <Alert
                type="warning"
                showIcon
                message={`${activeBatchResultSummary!.no_event_summary!.total} 条变化未生成事件`}
                description={(
                  <Space direction="vertical" size={4}>
                    <Space wrap size={[4, 4]}>
                      {noEventTop3.map(([reason, count]) => (
                        <Tag color="warning" key={reason}>{noEventReasonLabel(reason)}：{count}</Tag>
                      ))}
                    </Space>
                    <Typography.Link href="/apps/rule-governance?workspace=production">
                      前往规则治理制作规则
                    </Typography.Link>
                  </Space>
                )}
              />
            )}

          </Space> },
          { key: 'result', label: '巡检结果', children: (
            <OfflinePatrolResultPanel
              jobId={activePatrolBatchId || undefined}
              collectionMode="online"
              canManageRules={canManageRules}
              purpose="offline_patrol"
              report={batchResultQuery.data}
              loading={batchResultQuery.isLoading}
              error={batchResultQuery.error}
              isMobile={isMobile}
              workbookDownloading={exportBatchTechnicalWorkbookLoading}
              onRetry={() => batchResultQuery.refetch()}
              onDownloadReport={() => setReportBatchId(activePatrolBatchId)}
              onDownloadWorkbook={() => onExportBatchTechnicalWorkbook(activePatrolBatchId)}
              onLoadComparisonEvidence={(changeId) => inspectionBatchApi.getPatrolBatchComparisonEvidence(activePatrolBatchId, changeId)}
              onOpenRuleAssets={() => { window.location.href = businessHref('/skills/parser?workspace=production') }}
            />
          ) },
          { key: 'trace', label: '技术追溯', children: <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              <Typography.Text strong>批次交付物</Typography.Text>
              <Space wrap>
                <Button icon={<DownloadOutlined />}
                  loading={exportBatchRawCliLoading}
                  onClick={() => onExportBatchRawCli(activePatrolBatchId)}>
                  原始输出
                </Button>
                <Button icon={<DownloadOutlined />} loading={exportBatchEventsLoading}
                  onClick={() => onExportBatchEvents(activePatrolBatchId)}>
                  事件数据
                </Button>
                <Button icon={<DownloadOutlined />} loading={exportBatchReportLoading}
                  onClick={() => onExportBatchReport(activePatrolBatchId)}>
                  巡检报告
                </Button>
                <Button icon={<FileExcelOutlined />}
                  loading={exportBatchTechnicalWorkbookLoading}
                  onClick={() => onExportBatchTechnicalWorkbook(activePatrolBatchId)}>
                  巡检明细 Excel
                </Button>
              </Space>
              <Typography.Text type="secondary">
                原始输出按设备保留采集器生成的 .txt，并附完整设备清单和登录失败清单；
                事件数据为 CSV；巡检报告为适合汇报与归档的 Word；巡检明细 Excel 按检查项分 Sheet，
                未关联检查项的命令单独成 Sheet。
              </Typography.Text>
            </Space>

          </Space> },
        ]} />
      </Space>
      {reportBatchId && <PatrolReportDialog key={reportBatchId} jobId={reportBatchId} onClose={() => setReportBatchId(undefined)} />}
      </InspectionDetailPage>
    )}
  </Space>
  )
  const [patrolParams, setPatrolParams] = useSearchParams()
  return (
    <Tabs
      destroyInactiveTabPane
      activeKey={inspectionView(patrolParams).key}
      renderTabBar={embedded ? () => <></> : undefined}
      onChange={(value) => {
        const next = new URLSearchParams(patrolParams)
        next.set('patrol_view', value)
        setPatrolParams(next)
      }}
      items={[
        { key: 'tasks', label: '全部任务', children: <PatrolTaskInbox onNewPatrol={onNewPatrol} embedded={embedded} /> },
        { key: 'online', label: '在线巡检', children: onlineContent },
        { key: 'offline', label: '离线巡检', children: <OfflinePatrolPanel /> },
      ]}
    />
  )
}

export default PatrolOperationsPanel
