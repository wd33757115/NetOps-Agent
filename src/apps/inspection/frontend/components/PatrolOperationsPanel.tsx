import InspectionDetailPage from '../InspectionDetailPage'
import { inspectionView } from '../inspectionNavigation'
import PatrolTaskInbox from '@netops/components/devices/PatrolTaskInbox'
import { useSearchParams } from 'react-router-dom'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Descriptions, Dropdown, Pagination, Progress, Space, Spin, Tabs, Tag, Typography, message, type TableProps } from 'antd'
import { CheckOutlined, CopyOutlined, DownloadOutlined, FileExcelOutlined, MoreOutlined, PlayCircleOutlined, ReloadOutlined, SearchOutlined, StopOutlined } from '@ant-design/icons'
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
import {
  compactTaskId,
  copyTextToClipboard,
  diffDays,
  fmtCompactDuration,
  medianNumber,
  shortTaskCode,
  summarizeAnomalies,
  toBjParts,
  todayBjParts,
} from '../editorialUtils'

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
  onLaunchOnline?: () => void
  onOpenBatch?: (batchId: string) => void
  onRetryBatch?: (batchId: string) => void
  onRerunBatch?: (batchId: string) => void
  onArchiveBatch?: (batchId: string) => void
  onRestoreBatch?: (batchId: string) => void
  batchActionLoading?: boolean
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
  onLaunchOnline,
  onOpenBatch,
  onRetryBatch,
  onRerunBatch,
  onArchiveBatch,
  onRestoreBatch,
  batchActionLoading,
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
  const [selectedBatchId, setSelectedBatchId] = useState<string | null>(null)
  const [onlineSearchInput, setOnlineSearchInput] = useState(patrolBatchSearch)
  const [detailDeviceSearchInput, setDetailDeviceSearchInput] = useState(batchDeviceSearch)
  const [dossierTab, setDossierTab] = useState<'overview' | 'devices'>('overview')
  const [deviceMiniFilter, setDeviceMiniFilter] = useState<'all' | 'abnormal' | 'ok'>('all')
  const [copiedId, setCopiedId] = useState<string | null>(null)

  const handleCopyBatchId = async (id: string) => {
    const ok = await copyTextToClipboard(id)
    if (ok) {
      setCopiedId(id)
      message.success('已复制完整任务编号')
      window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1600)
    } else {
      message.error('复制失败，请手动选中复制')
    }
  }

  useEffect(() => {
    setOnlineSearchInput(patrolBatchSearch)
  }, [patrolBatchSearch])

  useEffect(() => {
    setDetailDeviceSearchInput(batchDeviceSearch)
  }, [batchDeviceSearch])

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

  const [patrolParams, setPatrolParams] = useSearchParams()
  const activeViewKey = inspectionView(patrolParams).key
  const isOnlineListVisible = activeViewKey === 'online' && !activePatrolBatchId

  const selectedOnlineBatch = useMemo(
    () => patrolBatches.find((b) => b.patrol_batch_id === selectedBatchId) || patrolBatches[0] || null,
    [patrolBatches, selectedBatchId],
  )

  const selectedBatchDevicesQuery = useQuery(
    ['online-dossier-devices', selectedOnlineBatch?.patrol_batch_id],
    () => inspectionBatchApi.listPatrolBatchDevices(selectedOnlineBatch!.patrol_batch_id, { limit: 20 }),
    {
      enabled: Boolean(isOnlineListVisible && selectedOnlineBatch?.patrol_batch_id),
      staleTime: 15000,
      retry: false,
      refetchOnWindowFocus: false,
    },
  )

  const selectedBatchAnalysisQuery = useQuery(
    ['online-dossier-analysis', selectedOnlineBatch?.patrol_batch_id],
    () => inspectionBatchApi.getPatrolBatchResultSummary(selectedOnlineBatch!.patrol_batch_id),
    {
      enabled: Boolean(
        isOnlineListVisible
        && selectedOnlineBatch?.patrol_batch_id
        && (selectedOnlineBatch.completed_count > 0 || selectedOnlineBatch.failed_count > 0),
      ),
      staleTime: 60000,
      retry: false,
      refetchOnWindowFocus: false,
    },
  )

  const onlineToday = useMemo(() => todayBjParts(), [])

  const onlineKpis = useMemo(() => {
    let activeBatches = 0
    let activeRunningDevices = 0
    let activeTotalDevices = 0
    let coveredDevices = 0
    let skippedDevices = 0
    let failedDevices = 0
    const durations: number[] = []

    for (const b of patrolBatches) {
      const target = Number(b.target_count ?? b.total ?? 0)
      const running = Number(b.running_count || 0) + Number(b.pending_count || 0)
      coveredDevices += target
      skippedDevices += Number(b.skipped_count || 0)
      failedDevices += Number(b.failed_count || 0)
      if (running > 0 || ACTIVE_STATUSES.has(String(b.aggregate_status || '').toLowerCase())) {
        activeBatches += 1
        activeRunningDevices += Number(b.completed_count || 0)
        activeTotalDevices += target
      }
      const s = Date.parse(b.created_at || '')
      const e = Date.parse(b.completed_at || '')
      if (!Number.isNaN(s) && !Number.isNaN(e) && e >= s) {
        durations.push(e - s)
      }
    }
    return {
      activeBatches,
      activeRunningDevices,
      activeTotalDevices,
      coveredDevices,
      skippedDevices,
      failedDevices,
      medianMs: medianNumber(durations),
    }
  }, [patrolBatches])

  const onlineDateGroups = useMemo(() => {
    const map = new Map<string, PatrolBatchSummary[]>()
    for (const b of patrolBatches) {
      const key = toBjParts(b.created_at)?.dateKey || 'unknown'
      const arr = map.get(key)
      if (arr) arr.push(b)
      else map.set(key, [b])
    }
    return Array.from(map.entries()).map(([dateKey, items]) => {
      const parts = toBjParts(items[0]?.created_at)
      const isToday = dateKey === onlineToday.dateKey && dateKey !== 'unknown'
      const isYesterday = dateKey !== 'unknown' && onlineToday.dateKey !== '' && diffDays(dateKey, onlineToday.dateKey) === -1
      return {
        dateKey,
        dayNum: parts ? String(parts.d).padStart(2, '0') : '—',
        dateSub: parts ? `${parts.m}月 · ${parts.weekday}` : '时间未记录',
        isToday,
        isYesterday,
        items,
      }
    })
  }, [patrolBatches, onlineToday.dateKey])

  const openOnlineBatch = (batchId: string) => {
    if (onOpenBatch) {
      onOpenBatch(batchId)
      return
    }
    const next = new URLSearchParams(searchParams)
    next.set('patrol_view', 'online')
    next.set('patrol_batch_id', batchId)
    setSearchParams(next)
  }

  const batchKindAndLabel = (batch: PatrolBatchSummary) => {
    const raw = String(batch.aggregate_status || 'pending').toLowerCase()
    const hasRunning = Number(batch.running_count || 0) + Number(batch.pending_count || 0) > 0
    if (batch.archived) return { kind: 'archived', label: '已归档' }
    if (hasRunning || ACTIVE_STATUSES.has(raw)) return { kind: 'active', label: '采集中' }
    if (raw === 'cancelled') return { kind: 'cancelled', label: '已取消' }
    if (raw === 'failed' || Number(batch.failed_count || 0) > 0) return { kind: 'abnormal', label: '有失败' }
    return { kind: 'completed', label: '已完成' }
  }

  const classifyDeviceItem = (d: PatrolBatchDeviceItem) => {
    const execSt = String(d.execution_status || d.workflow_status || '').toLowerCase()
    const connSt = String(d.connection_status || '').toLowerCase()
    const isSkipped = d.selection_status === 'skipped'
    const isRun = ACTIVE_STATUSES.has(execSt) || execSt === 'collecting'
    const isBad = isSkipped
      || execSt === 'failed'
      || execSt.endsWith('_failed')
      || execSt === 'cancelled'
      || connSt === 'failed'
    const isOk = !isBad && !isRun && (execSt === 'completed' || execSt === 'succeeded' || execSt === 'success' || connSt === 'succeeded')
    return { execSt, connSt, isSkipped, isRun, isBad, isOk }
  }

  const dossierDeviceRows = useMemo(() => {
    const items = selectedBatchDevicesQuery.data?.items || []
    return items.filter((d) => {
      const { isBad, isOk } = classifyDeviceItem(d)
      if (deviceMiniFilter === 'abnormal') return isBad
      if (deviceMiniFilter === 'ok') return isOk
      return true
    })
  }, [selectedBatchDevicesQuery.data, deviceMiniFilter])

  const dossierAnomalySummary = useMemo(
    () => summarizeAnomalies(selectedBatchAnalysisQuery.data?.risks),
    [selectedBatchAnalysisQuery.data],
  )

  const onlineContent = (
    <div className="we-online-wrap">
      {!activePatrolBatchId && (
        <section className="we-workspace" aria-label="在线巡检工作区">
          {/* Masthead */}
          <header className="we-masthead">
            <div className="we-masthead-left">
              <div className="we-kicker">
                <span>ONLINE PATROL</span>
                <i className="we-kicker-dot" />
                <span>{onlineToday.y}年{onlineToday.m}月{onlineToday.d}日 · {onlineToday.weekday}</span>
                <i className="we-kicker-dot" />
                <span>在线设备采集实时同步</span>
              </div>
              <div className="we-title-row">
                <h1>在线巡检</h1>
                {onlineKpis.activeBatches > 0 ? (
                  <span className="we-live-pill">
                    <i className="we-pulse-dot" />
                    <span>
                      {onlineKpis.activeBatches} 个批次采集中 · {onlineKpis.activeRunningDevices}/{onlineKpis.activeTotalDevices} 台
                    </span>
                  </span>
                ) : (
                  <span className="we-subtle-pill">
                    {showArchivedBatches ? '正在查看已归档批次' : '数量按设备统计 · 实时更新'}
                  </span>
                )}
              </div>
            </div>

            <div className="we-masthead-actions">
              <div className="we-search-box">
                <SearchOutlined aria-hidden="true" />
                <input
                  type="search"
                  aria-label="搜索在线巡检批次"
                  placeholder="搜索任务名、批次号或范围…"
                  value={onlineSearchInput}
                  onChange={(e) => {
                    const v = e.target.value
                    setOnlineSearchInput(v)
                    if (!v.trim() && patrolBatchSearch) onPatrolBatchSearch('')
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') onPatrolBatchSearch(onlineSearchInput.trim())
                  }}
                />
              </div>

              <button type="button" className="we-btn we-btn-ghost" onClick={onRefreshPatrolBatches}>
                <ReloadOutlined spin={Boolean(patrolBatchesLoading)} /> 刷新
              </button>

              {(onLaunchOnline || onNewPatrol) && (
                <button type="button" className="we-btn we-btn-primary" onClick={onLaunchOnline || onNewPatrol}>
                  <PlayCircleOutlined aria-hidden="true" /> 发起在线巡检
                </button>
              )}
            </div>
          </header>

          {/* 4-column Editorial Ledger KPI Strip */}
          <div className="we-kpi-ledger">
            <div className="we-kpi-cell">
              <div className="we-kpi-label"><span>批次总数</span><span className="we-kpi-en">BATCHES</span></div>
              <div className="we-kpi-val">
                <span className="we-kpi-num">{patrolBatchTotal}</span>
                <span className="we-kpi-unit">次</span>
              </div>
              <div className="we-kpi-note">
                {onlineKpis.activeBatches > 0 ? `${onlineKpis.activeBatches} 次执行中` : '当前页 ' + patrolBatches.length + ' 条记录'}
              </div>
            </div>
            <div className="we-kpi-cell">
              <div className="we-kpi-label"><span>覆盖设备</span><span className="we-kpi-en">COVERAGE</span></div>
              <div className="we-kpi-val">
                <span className="we-kpi-num">{onlineKpis.coveredDevices}</span>
                <span className="we-kpi-unit">台次</span>
              </div>
              <div className="we-kpi-note">
                {onlineKpis.skippedDevices > 0 ? `当前页含 ${onlineKpis.skippedDevices} 台次跳过` : `当前页 ${patrolBatches.length} 批累计目标设备`}
              </div>
            </div>
            <div className="we-kpi-cell">
              <div className="we-kpi-label"><span>异常与失败</span><span className="we-kpi-en">ATTENTION</span></div>
              <div className="we-kpi-val">
                <span className={`we-kpi-num${onlineKpis.failedDevices > 0 ? ' is-alert' : ''}`}>
                  {onlineKpis.failedDevices}
                </span>
                <span className="we-kpi-unit">台次</span>
              </div>
              <div className="we-kpi-note">当前页采集超时或执行失败设备</div>
            </div>
            <div className="we-kpi-cell">
              <div className="we-kpi-label"><span>中位耗时</span><span className="we-kpi-en">MEDIAN</span></div>
              <div className="we-kpi-val">
                <span className="we-kpi-num">
                  {onlineKpis.medianMs != null ? Math.round(onlineKpis.medianMs / 1000) : '—'}
                </span>
                {onlineKpis.medianMs != null && <span className="we-kpi-unit">秒</span>}
              </div>
              <div className="we-kpi-note">基于当前页已完成批次统计</div>
            </div>
          </div>

          {/* Asymmetric Split: Left Batch Stream + Right Online Dossier */}
          <div className="we-split-grid">
            <section className="we-paper-sheet we-ledger-sheet" aria-busy={patrolBatchesLoading}>
              <div className="we-ledger-toolbar">
                <div className="we-filter-tabs">
                  {(
                    [
                      [undefined, '全部'],
                      ['active', '运行中'],
                      ['failed', '有失败'],
                      ['completed', '已完成'],
                      ['cancelled', '已取消'],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val || 'all'}
                      type="button"
                      className={`we-filter-tab${(patrolBatchStatus || undefined) === val ? ' is-active' : ''}${val === 'failed' && onlineKpis.failedDevices > 0 ? ' has-alert' : ''}`}
                      onClick={() => onPatrolBatchStatusChange(val)}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <div className="we-toolbar-right">
                  <button
                    type="button"
                    className={`we-archive-pill${showArchivedBatches ? ' is-on' : ''}`}
                    onClick={() => onToggleArchivedBatches(!showArchivedBatches)}
                  >
                    {showArchivedBatches ? '已归档' : '查看归档'}
                  </button>
                  <span className="we-toolbar-meta">共 {patrolBatchTotal} 个批次 · 按时间倒序</span>
                </div>
              </div>

              <div className="we-stream">
                {patrolBatchesLoading && !patrolBatches.length ? (
                  <div className="we-empty-state"><Spin /><p>正在加载在线巡检批次…</p></div>
                ) : onlineDateGroups.length === 0 ? (
                  <div className="we-empty-state">
                    <h3>暂无在线巡检批次</h3>
                    <p>{patrolBatchSearch || patrolBatchStatus ? '尝试调整搜索词或切换状态筛选。' : '点击右上角“发起在线巡检”开始采集设备数据。'}</p>
                  </div>
                ) : (
                  onlineDateGroups.map((group) => (
                    <div key={group.dateKey} className={`we-date-group${group.isToday ? ' is-today' : ''}`}>
                      <div className="we-date-gutter">
                        <div className="we-date-gutter-inner">
                          <div className="we-date-day">{group.dayNum}</div>
                          <div className="we-date-sub">{group.dateSub}</div>
                          {group.isToday && <span className="we-date-tag">今日</span>}
                          {group.isYesterday && <span className="we-date-tag is-muted">昨日</span>}
                        </div>
                      </div>

                      <div className="we-batch-rows">
                        {group.items.map((batch) => {
                          const parts = toBjParts(batch.created_at)
                          const isSel = selectedOnlineBatch?.patrol_batch_id === batch.patrol_batch_id
                          const { kind, label } = batchKindAndLabel(batch)
                          const target = Number(batch.target_count ?? batch.total ?? 0)
                          const completed = Number(batch.completed_count || 0)
                          const failed = Number(batch.failed_count || 0)
                          const running = Number(batch.running_count || 0) + Number(batch.pending_count || 0)
                          const skipped = Number(batch.skipped_count || 0)
                          const pct = target > 0 ? Math.min(100, Math.round(((completed + failed) / target) * 100)) : 0
                          const barColor = kind === 'active'
                            ? 'var(--we-accent)'
                            : kind === 'abnormal'
                              ? 'var(--we-bad)'
                              : kind === 'cancelled'
                                ? 'var(--we-warn)'
                                : kind === 'archived'
                                  ? 'var(--we-ink-4)'
                                  : 'var(--we-ok)'
                          const title = batch.ticket_id?.trim() || batch.target_label || '在线巡检任务'
                          const scopeDesc = [
                            batch.source === 'scheduled' ? '定时触发' : '手动发起',
                            batch.target_label && batch.target_label !== title ? batch.target_label : `${target} 台设备`,
                            skipped > 0 ? `跳过 ${skipped} 台` : '',
                          ].filter(Boolean).join(' · ')

                          return (
                            <div
                              key={batch.patrol_batch_id}
                              role="button"
                              tabIndex={0}
                              className={`we-batch-row${isSel ? ' is-selected' : ''}`}
                              onClick={() => {
                                setSelectedBatchId(batch.patrol_batch_id)
                                setDeviceMiniFilter('all')
                              }}
                              onDoubleClick={() => openOnlineBatch(batch.patrol_batch_id)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault()
                                  setSelectedBatchId(batch.patrol_batch_id)
                                }
                              }}
                            >
                              <div className="we-row-time we-mono">
                                {parts ? `${parts.hh}:${parts.mm}` : '—'}
                              </div>

                              <div className="we-row-main">
                                <div className="we-row-title-line">
                                  <span className="we-row-title" title={title}>{title}</span>
                                  <span className="we-row-source we-mono">#{shortTaskCode(batch.patrol_batch_id)}</span>
                                </div>
                                <div className="we-row-scope">{scopeDesc}</div>
                              </div>

                              <div className="we-row-right">
                                <div className={`we-row-status st-${kind}`}>
                                  <i className="we-status-dot" />
                                  <span>{label}</span>
                                </div>
                                <div className="we-progress-text we-mono">
                                  {kind === 'active' ? (
                                    <><span className="acc-num">{completed}/{target}</span> · {running} 采集中</>
                                  ) : failed > 0 ? (
                                    <>{completed}/{target} · <span className="bad-num">{failed} 失败</span></>
                                  ) : (
                                    <span>{completed}/{target} 正常</span>
                                  )}
                                </div>
                                <div className="we-hair-bar">
                                  <div className="we-hair-bar-fill" style={{ width: `${Math.max(kind === 'active' ? 8 : 0, pct)}%`, background: barColor }} />
                                </div>
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  ))
                )}
              </div>

              {patrolBatchTotal > patrolBatchPageSize && (
                <div className="we-pager-bar">
                  <Pagination
                    size="small"
                    current={patrolBatchPage}
                    pageSize={patrolBatchPageSize}
                    total={patrolBatchTotal}
                    showSizeChanger={!isMobile}
                    pageSizeOptions={PATROL_BATCH_PAGE_SIZE_OPTIONS}
                    showTotal={(total, range) => `第 ${range[0]}-${range[1]} 条，共 ${total} 个批次`}
                    onChange={onPatrolBatchPageChange}
                  />
                </div>
              )}
            </section>

            {/* Right: 388px Online Inspection Dossier */}
            <aside className="we-paper-sheet we-dossier" aria-label="在线巡检卷宗">
              {selectedOnlineBatch ? (() => {
                const { kind, label } = batchKindAndLabel(selectedOnlineBatch)
                const title = selectedOnlineBatch.ticket_id?.trim() || selectedOnlineBatch.target_label || '在线巡检任务'
                const target = Number(selectedOnlineBatch.target_count ?? selectedOnlineBatch.total ?? 0)
                const completed = Number(selectedOnlineBatch.completed_count || 0)
                const failed = Number(selectedOnlineBatch.failed_count || 0)
                const running = Number(selectedOnlineBatch.running_count || 0) + Number(selectedOnlineBatch.pending_count || 0)
                const createdTs = Date.parse(selectedOnlineBatch.created_at || '')
                const completedTs = Date.parse(selectedOnlineBatch.completed_at || '')
                const durMs = !Number.isNaN(createdTs) && !Number.isNaN(completedTs) && completedTs >= createdTs
                  ? completedTs - createdTs
                  : null
                const canStop = canCancelPatrolBatch({
                  archived: selectedOnlineBatch.archived,
                  dispatchStatus: selectedOnlineBatch.dispatch_status,
                  runningCount: selectedOnlineBatch.running_count,
                  pendingCount: selectedOnlineBatch.pending_count,
                })
                const devItems = selectedBatchDevicesQuery.data?.items || []
                const badDevCount = devItems.filter((d) => classifyDeviceItem(d).isBad).length
                const okDevCount = devItems.filter((d) => classifyDeviceItem(d).isOk).length
                const skipped = Number(selectedOnlineBatch.skipped_count || 0)
                const abnormalDevices = Math.min(target, Math.max(failed, dossierAnomalySummary.totalDevices))
                const uncoveredDevices = Math.min(Math.max(0, target - abnormalDevices), skipped)
                const normalDevices = Math.max(0, target - abnormalDevices - uncoveredDevices)
                const coveredDevices = Math.max(0, target - failed - uncoveredDevices)
                const coveragePct = target > 0
                  ? (running > 0 ? Math.round((completed / target) * 100) : Math.round((coveredDevices / target) * 100))
                  : null
                const coverageText = running > 0
                  ? `已采集 ${completed} / ${target} 台`
                  : failed > 0
                    ? `${failed} 台采集失败${uncoveredDevices > 0 ? ` · ${uncoveredDevices} 台未覆盖` : ''}`
                    : uncoveredDevices > 0
                      ? `${uncoveredDevices} 台未覆盖`
                      : '覆盖完整'
                const hasRealAnomaly = dossierAnomalySummary.totalItems > 0 || failed > 0
                const selParts = toBjParts(selectedOnlineBatch.created_at)

                const moreMenuItems = [
                  ...(failed > 0 && onRetryBatch && !selectedOnlineBatch.archived ? [{
                    key: 'retry',
                    label: '重试失败设备',
                    disabled: Boolean(batchActionLoading),
                  }] : []),
                  ...(onRerunBatch && !selectedOnlineBatch.archived && running === 0 ? [{
                    key: 'rerun',
                    label: '全量重跑',
                    disabled: Boolean(batchActionLoading),
                  }] : []),
                  ...((selectedOnlineBatch.archived ? onRestoreBatch : onArchiveBatch) && running === 0 ? [{
                    key: selectedOnlineBatch.archived ? 'restore' : 'archive',
                    label: selectedOnlineBatch.archived ? '恢复批次' : '归档批次',
                    danger: !selectedOnlineBatch.archived,
                    disabled: Boolean(batchActionLoading),
                  }] : []),
                ]

                return (
                  <>
                    <div className="we-dossier-head">
                      <div className="we-dossier-top">
                        <span className={`we-dossier-badge badge-${hasRealAnomaly && kind === 'completed' ? 'abnormal' : kind}`}>
                          <i className="we-status-dot" />
                          {hasRealAnomaly && kind === 'completed' ? '存在异常' : label}
                        </span>
                        <span className="we-dossier-id we-mono">
                          在线采集 · #{shortTaskCode(selectedOnlineBatch.patrol_batch_id)}
                        </span>
                      </div>

                      <h2 className="we-dossier-title" title={title}>{title}</h2>
                      <p className="we-dossier-subtitle">
                        {selectedOnlineBatch.target_label && selectedOnlineBatch.target_label !== title
                          ? `${selectedOnlineBatch.target_label} · `
                          : ''}
                        {selParts ? `${selParts.m}月${selParts.d}日 ${selParts.hh}:${selParts.mm}` : '时间未记录'}
                        {durMs != null ? ` · 耗时 ${fmtCompactDuration(durMs)}` : ''}
                        {` · ${target} 台设备`}
                      </p>

                      <div className="we-dossier-facts">
                        <div className="we-fact-item">
                          <span>正常 / 总计</span>
                          <strong className="we-mono">{normalDevices} / {target}</strong>
                        </div>
                        <div className="we-fact-item">
                          <span>异常设备</span>
                          <strong className={`we-mono${abnormalDevices > 0 ? ' is-bad' : ''}`}>
                            {abnormalDevices} 台
                          </strong>
                        </div>
                        <div className="we-fact-item">
                          <span>{running > 0 ? '采集进度' : '规则覆盖'}</span>
                          <strong className="we-mono">
                            {coveragePct != null ? `${coveragePct}%` : '—'}
                          </strong>
                        </div>
                      </div>
                    </div>

                    <div className="we-dossier-tabs">
                      <button
                        type="button"
                        className={`we-d-tab${dossierTab === 'overview' ? ' is-active' : ''}`}
                        onClick={() => setDossierTab('overview')}
                      >
                        巡检概览
                      </button>
                      <button
                        type="button"
                        className={`we-d-tab${dossierTab === 'devices' ? ' is-active' : ''}`}
                        onClick={() => setDossierTab('devices')}
                      >
                        设备明细 ({selectedBatchDevicesQuery.data?.total ?? target})
                      </button>
                    </div>

                    <div className="we-dossier-body">
                      {dossierTab === 'overview' ? (
                        <>
                          {target > 0 && (
                            <div className="we-d-section">
                              <div className="we-d-sec-head">
                                <span>设备结论 · {target} 台</span>
                                <span className="we-mono">
                                  {failed > 0
                                    ? `${failed} 台采集失败`
                                    : uncoveredDevices > 0
                                      ? `${uncoveredDevices} 未覆盖`
                                      : '全部覆盖'}
                                </span>
                              </div>
                              {target <= 24 ? (
                                <div
                                  className="we-dgrid"
                                  style={target <= 6 ? { gridTemplateColumns: `repeat(${target}, minmax(0, 48px))` } : undefined}
                                >
                                  {Array.from({ length: normalDevices }).map((_, i) => (
                                    <span key={`ok-${i}`} className="we-dcell" title="正常" />
                                  ))}
                                  {Array.from({ length: abnormalDevices }).map((_, i) => (
                                    <span key={`bad-${i}`} className="we-dcell is-bad" title="异常" />
                                  ))}
                                  {Array.from({ length: uncoveredDevices }).map((_, i) => (
                                    <span key={`sk-${i}`} className="we-dcell is-skip" title="未覆盖" />
                                  ))}
                                </div>
                              ) : target <= 80 ? (
                                <div className="we-dgrid is-dense">
                                  {Array.from({ length: normalDevices }).map((_, i) => (
                                    <span key={`ok-${i}`} className="we-dcell" title="正常" />
                                  ))}
                                  {Array.from({ length: abnormalDevices }).map((_, i) => (
                                    <span key={`bad-${i}`} className="we-dcell is-bad" title="异常" />
                                  ))}
                                  {Array.from({ length: uncoveredDevices }).map((_, i) => (
                                    <span key={`sk-${i}`} className="we-dcell is-skip" title="未覆盖" />
                                  ))}
                                </div>
                              ) : (
                                <div className="we-prop-wrap">
                                  <div className="we-prop-bar">
                                    {normalDevices > 0 && <i className="is-ok" style={{ flex: normalDevices }} />}
                                    {abnormalDevices > 0 && <i className="is-bad" style={{ flex: abnormalDevices }} />}
                                    {uncoveredDevices > 0 && <i className="is-skip" style={{ flex: uncoveredDevices }} />}
                                  </div>
                                  <div className="we-prop-note we-mono">
                                    <span>{normalDevices} 正常</span>
                                    {abnormalDevices > 0 && <b className="is-bad">{abnormalDevices} 异常</b>}
                                    {uncoveredDevices > 0 && <span>{uncoveredDevices} 未覆盖</span>}
                                  </div>
                                </div>
                              )}
                            </div>
                          )}

                          <div className="we-d-section">
                            <div className="we-kv">
                              <span>数据来源</span><em>{selectedOnlineBatch.source === 'scheduled' ? '在线设备采集（定时触发）' : '在线设备采集'}</em>
                              <span>覆盖说明</span><em>{coverageText}</em>
                              <span>任务编号</span>
                              <em className="we-id-copy-wrap" title={selectedOnlineBatch.patrol_batch_id}>
                                <span className="we-mono">{compactTaskId(selectedOnlineBatch.patrol_batch_id)}</span>
                                <button
                                  type="button"
                                  className={`we-copy-btn${copiedId === selectedOnlineBatch.patrol_batch_id ? ' is-copied' : ''}`}
                                  aria-label="复制完整任务编号"
                                  onClick={() => void handleCopyBatchId(selectedOnlineBatch.patrol_batch_id)}
                                >
                                  {copiedId === selectedOnlineBatch.patrol_batch_id ? <><CheckOutlined /> 已复制</> : <><CopyOutlined /> 复制</>}
                                </button>
                              </em>
                            </div>
                          </div>

                          <div className="we-d-section is-last">
                            <div className="we-d-sec-head">
                              <span>异常项摘要</span>
                              <span className={dossierAnomalySummary.totalItems > 0 || failed > 0 ? 'we-sec-bad' : ''}>
                                {selectedBatchAnalysisQuery.isLoading
                                  ? '读取中…'
                                  : dossierAnomalySummary.totalItems > 0
                                    ? `共 ${dossierAnomalySummary.totalItems} 项异常`
                                    : failed > 0
                                      ? `${failed} 台采集失败`
                                      : '0 项异常'}
                              </span>
                            </div>

                            {selectedBatchAnalysisQuery.isLoading ? (
                              <p className="we-d-note">正在汇总检查项结论…</p>
                            ) : dossierAnomalySummary.totalItems > 0 ? (
                              <div className="we-findings">
                                {dossierAnomalySummary.mode === 'device'
                                  ? dossierAnomalySummary.byDevice.map((g) => (
                                    <div key={g.device} className="we-finding-card">
                                      <div className="we-finding-head">
                                        <span>{g.device}</span>
                                        <span className="we-mono">{g.count} 项异常</span>
                                      </div>
                                      <div className="we-finding-body">{g.descriptions.join('；')}</div>
                                    </div>
                                  ))
                                  : dossierAnomalySummary.byType.map((g) => (
                                    <div key={g.typeLabel} className="we-finding-card">
                                      <div className="we-finding-head">
                                        <span>{g.typeLabel}</span>
                                        <span className="we-mono">{g.deviceCount} 台</span>
                                      </div>
                                      <div className="we-finding-body">
                                        {g.sampleDevices.join('、')}
                                        {g.deviceCount > g.sampleDevices.length ? ` 等 ${g.deviceCount} 台设备` : ''}（共 {g.itemCount} 项）
                                      </div>
                                    </div>
                                  ))}
                                {dossierAnomalySummary.restItems > 0 && (
                                  <button type="button" className="we-text-link" onClick={() => openOnlineBatch(selectedOnlineBatch.patrol_batch_id)}>
                                    其余 {dossierAnomalySummary.restItems} 项异常 → 进入详情查看全部
                                  </button>
                                )}
                              </div>
                            ) : (
                              <p className="we-d-note">
                                {running > 0
                                  ? '批次正在采集中，完成后将生成完整检查项结论与异常汇总。'
                                  : failed > 0
                                    ? `本次有 ${failed} 台设备未能完成采集，尚未产出检查项结论；切换至“设备明细”或进入详情可查看失败原因与原始回包。`
                                    : '已评估检查项未发现异常；执行完成不等于设备健康，请结合覆盖范围与原始证据判断。'}
                              </p>
                            )}
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="we-dev-filter-bar">
                            <div className="we-mini-pills">
                              <button
                                type="button"
                                className={`we-mini-pill${deviceMiniFilter === 'all' ? ' is-active' : ''}`}
                                onClick={() => setDeviceMiniFilter('all')}
                              >
                                全部 ({devItems.length})
                              </button>
                              <button
                                type="button"
                                className={`we-mini-pill${deviceMiniFilter === 'abnormal' ? ' is-active' : ''}`}
                                onClick={() => setDeviceMiniFilter('abnormal')}
                              >
                                异常 ({badDevCount})
                              </button>
                              <button
                                type="button"
                                className={`we-mini-pill${deviceMiniFilter === 'ok' ? ' is-active' : ''}`}
                                onClick={() => setDeviceMiniFilter('ok')}
                              >
                                正常 ({okDevCount})
                              </button>
                            </div>
                            <span className="we-toolbar-meta">
                              {(selectedBatchDevicesQuery.data?.total || 0) > devItems.length ? '前 20 台' : '全部展示'}
                            </span>
                          </div>

                          {selectedBatchDevicesQuery.isLoading ? (
                            <div className="we-d-loading"><Spin size="small" /><span>加载设备明细…</span></div>
                          ) : dossierDeviceRows.length === 0 ? (
                            <p className="we-d-note">当前筛选条件下暂无设备记录。</p>
                          ) : (
                            <div className="we-dev-list">
                              {dossierDeviceRows.map((dev) => {
                                const { execSt, connSt, isSkipped, isRun: isDevRun, isBad: isDevBad, isOk: isDevOk } = classifyDeviceItem(dev)
                                const dotCls = isDevBad ? 'is-bad' : isDevRun ? 'is-accent' : isDevOk ? 'is-ok' : 'is-muted'
                                const dStart = Date.parse(dev.created_at || '')
                                const dEnd = Date.parse(dev.completed_at || '')
                                const dDur = !Number.isNaN(dStart) && !Number.isNaN(dEnd) && dEnd >= dStart ? fmtCompactDuration(dEnd - dStart) : null
                                const connLabel = connSt === 'succeeded'
                                  ? '采集成功'
                                  : connSt === 'failed'
                                    ? '采集失败'
                                    : connSt === 'pending'
                                      ? '采集中'
                                      : connSt === 'not_attempted'
                                        ? '未连接'
                                        : ''
                                const execLabel = execSt ? statusText(execSt) : ''
                                const metaParts = [
                                  isSkipped ? '预检跳过' : connLabel,
                                  execLabel && execLabel !== connLabel && execLabel !== '-' ? execLabel : '',
                                  dDur ? `耗时 ${dDur}` : '',
                                ].filter(Boolean)
                                const errText = dev.error_message
                                  ? (dev.failure_code ? `${dev.failure_code}: ${dev.error_message}` : dev.error_message)
                                  : ''
                                return (
                                  <div key={dev.device_id} className="we-dev-item">
                                    <div className="we-dev-left">
                                      <div className="we-dev-name-row">
                                        <i className={`we-dot-sm ${dotCls}`} />
                                        <span className="we-dev-name">{dev.device_name || dev.device_id}</span>
                                        {dev.management_ip && <span className="we-dev-ip we-mono">{dev.management_ip}</span>}
                                      </div>
                                      <div className="we-dev-meta">
                                        {metaParts.length > 0 ? metaParts.join(' · ') : '已纳入批次'}
                                      </div>
                                      {errText && <div className="we-dev-issue">{errText}</div>}
                                    </div>
                                    <div className="we-dev-actions">
                                      {!isSkipped && (
                                        <button
                                          type="button"
                                          className="we-link-btn"
                                          onClick={() => onOpenDeviceEvidence(
                                            dev.device_id,
                                            dev.device_name,
                                            dev.workflow_run_id,
                                            selectedOnlineBatch.patrol_batch_id,
                                          )}
                                        >
                                          证据
                                        </button>
                                      )}
                                      {isDevRun && (
                                        <button
                                          type="button"
                                          className="we-link-btn is-danger"
                                          onClick={() => onCancelBatchDevice(
                                            selectedOnlineBatch.patrol_batch_id,
                                            dev.device_id,
                                            dev.device_name || dev.device_id,
                                          )}
                                        >
                                          停止
                                        </button>
                                      )}
                                    </div>
                                  </div>
                                )
                              })}
                            </div>
                          )}
                        </>
                      )}
                    </div>

                    <div className="we-dossier-foot">
                      <div className="we-foot-left">
                        <button
                          type="button"
                          className="we-btn we-btn-ghost"
                          disabled={Boolean(exportBatchReportLoading)}
                          onClick={() => onExportBatchReport(selectedOnlineBatch.patrol_batch_id)}
                        >
                          {exportBatchReportLoading ? '导出中…' : '导出报告'}
                        </button>
                        {moreMenuItems.length > 0 && (
                          <Dropdown
                            trigger={['click']}
                            menu={{
                              items: moreMenuItems,
                              onClick: ({ key }) => {
                                const bid = selectedOnlineBatch.patrol_batch_id
                                if (key === 'retry') onRetryBatch?.(bid)
                                if (key === 'rerun') onRerunBatch?.(bid)
                                if (key === 'archive') onArchiveBatch?.(bid)
                                if (key === 'restore') onRestoreBatch?.(bid)
                              },
                            }}
                          >
                            <button type="button" className="we-btn we-btn-ghost we-btn-icon" aria-label="更多批次操作">
                              <MoreOutlined />
                            </button>
                          </Dropdown>
                        )}
                      </div>

                      <div className="we-foot-right">
                        {canStop && (
                          <button
                            type="button"
                            className="we-btn we-btn-danger-ghost"
                            disabled={Boolean(cancelBatchLoading)}
                            onClick={() => onCancelBatch(selectedOnlineBatch.patrol_batch_id)}
                          >
                            停止批次
                          </button>
                        )}
                        <button
                          type="button"
                          className="we-btn we-btn-dossier-primary"
                          onClick={() => openOnlineBatch(selectedOnlineBatch.patrol_batch_id)}
                        >
                          进入详情 →
                        </button>
                      </div>
                    </div>
                  </>
                )
              })() : (
                <div className="we-empty-state" style={{ margin: 'auto' }}>
                  <h3>选择在线巡检批次</h3>
                  <p>点击左侧任意批次，在此查看设备明细、CLI 证据与结论摘要。</p>
                </div>
              )}
            </aside>
          </div>
        </section>
      )}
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
          { key: 'devices', label: `设备 (${activeBatchDevices?.total ?? activeBatch?.target_count ?? activeBatchSummary.total})`, children: (
            <div className="we-detail-dev-wrap">
              <div className="we-detail-dev-toolbar">
                <div className="we-detail-dev-left">
                  <span className="we-detail-dev-heading">设备执行明细</span>
                  <div className="we-source-switch" role="tablist" aria-label="设备选择结果筛选">
                    {(
                      [
                        [undefined, '全部设备'],
                        ['launched', '已发起'],
                        ['skipped', '预检跳过'],
                      ] as const
                    ).map(([val, label]) => (
                      <button
                        key={val || 'all'}
                        type="button"
                        role="tab"
                        aria-selected={(batchDeviceSelectionStatus || undefined) === val}
                        className={(batchDeviceSelectionStatus || undefined) === val ? 'is-on' : ''}
                        onClick={() => onBatchDeviceSelectionStatusChange(val)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="we-search-box">
                  <SearchOutlined aria-hidden="true" />
                  <input
                    type="search"
                    aria-label="搜索批次设备"
                    placeholder="搜索设备名、设备 ID 或管理地址…"
                    value={detailDeviceSearchInput}
                    onChange={(event) => {
                      const val = event.target.value
                      setDetailDeviceSearchInput(val)
                      if (!val.trim() && batchDeviceSearch) onBatchDeviceSearchChange('')
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') onBatchDeviceSearchChange(detailDeviceSearchInput.trim())
                    }}
                  />
                </div>
              </div>

              {activeBatchDevices ? (
                <section className="we-paper-sheet we-detail-dev-sheet" aria-busy={activeBatchDevicesLoading}>
                  <div className="we-detail-dev-head">
                    <span>设备 / 管理地址</span>
                    <span>范围结果</span>
                    <span>登录 / 采集</span>
                    <span>执行状态</span>
                    <span>耗时 / 失败说明</span>
                    <span className="is-right">操作</span>
                  </div>

                  {activeBatchDevicesLoading && !activeBatchDevices.items.length ? (
                    <div className="we-empty-state"><Spin /><p>正在加载设备清单…</p></div>
                  ) : activeBatchDevices.items.length === 0 ? (
                    <div className="we-empty-state">
                      <h3>没有匹配的设备记录</h3>
                      <p>尝试清空搜索关键词或切换范围筛选条件。</p>
                    </div>
                  ) : (
                    <div className="we-detail-dev-list">
                      {activeBatchDevices.items.map((row) => {
                        const executionStatus = row.execution_status || row.workflow_status || ''
                        const { isRun, isBad, isOk } = classifyDeviceItem(row)
                        const dotCls = isBad ? 'is-bad' : isRun ? 'is-accent' : isOk ? 'is-ok' : 'is-muted'
                        const selLabel = row.selection_status === 'launched'
                          ? '已发起'
                          : row.selection_status === 'selected'
                            ? '待分发'
                            : '预检跳过'
                        const selPillCls = row.selection_status === 'launched'
                          ? 'we-pill-ok'
                          : row.selection_status === 'selected'
                            ? 'we-pill-accent'
                            : 'we-pill-warn'
                        const connLabel = row.connection_status === 'succeeded'
                          ? '采集成功'
                          : row.connection_status === 'failed'
                            ? '采集失败'
                            : row.connection_status === 'pending'
                              ? '处理中'
                              : row.connection_status === 'not_attempted'
                                ? '未尝试'
                                : '待确认'
                        const connPillCls = row.connection_status === 'succeeded'
                          ? 'we-pill-ok'
                          : row.connection_status === 'failed'
                            ? 'we-pill-bad'
                            : row.connection_status === 'pending'
                              ? 'we-pill-accent'
                              : 'we-pill-muted'
                        const execCls = isBad ? 'st-abnormal' : isRun ? 'st-active' : isOk ? 'st-completed' : 'st-archived'
                        const startTs = Date.parse(row.created_at || '')
                        const endTs = Date.parse(row.completed_at || '')
                        const durText = !Number.isNaN(startTs) && !Number.isNaN(endTs) && endTs >= startTs
                          ? `耗时 ${fmtCompactDuration(endTs - startTs)}`
                          : ''

                        return (
                          <div key={row.device_id} className="we-detail-dev-row">
                            <div className="we-detail-dev-id">
                              <div className="we-dev-name-row">
                                <i className={`we-dot-sm ${dotCls}`} />
                                <span className="we-detail-dev-name">{row.device_name || row.device_id}</span>
                              </div>
                              <div className="we-detail-dev-ip we-mono">{row.management_ip || row.device_id}</div>
                            </div>

                            <div>
                              <span className={`we-pill ${selPillCls}`}>{selLabel}</span>
                            </div>

                            <div>
                              <span className={`we-pill ${connPillCls}`}>{connLabel}</span>
                            </div>

                            <div>
                              <span className={`we-row-status ${execCls}`}>
                                <i className="we-status-dot" />
                                <span>{executionStatus ? statusText(executionStatus) : '—'}</span>
                              </span>
                            </div>

                            <div className="we-detail-dev-note">
                              {row.error_message ? (
                                <span className="we-dev-issue" style={{ marginTop: 0 }}>
                                  {row.failure_code ? `${row.failure_code}: ` : ''}{row.error_message}
                                </span>
                              ) : (
                                <span className="we-mono we-detail-dev-dur">{durText || '—'}</span>
                              )}
                            </div>

                            <div className="we-detail-dev-ops">
                              <button
                                type="button"
                                className="we-link-btn"
                                onClick={() => onOpenDeviceEvidence(
                                  row.device_id,
                                  row.device_name,
                                  row.workflow_run_id,
                                  activePatrolBatchId,
                                )}
                              >
                                巡检详情
                              </button>
                              {ACTIONABLE_STATUSES.has(executionStatus) && (
                                <button
                                  type="button"
                                  className="we-link-btn"
                                  disabled={Boolean(retryRunLoading)}
                                  onClick={() => onRetryRun(row.device_id)}
                                >
                                  重试
                                </button>
                              )}
                              {activePatrolBatchId && ACTIVE_STATUSES.has(executionStatus) && (
                                <button
                                  type="button"
                                  className="we-link-btn is-danger"
                                  disabled={Boolean(cancelBatchLoading)}
                                  onClick={() => onCancelBatchDevice(
                                    activePatrolBatchId,
                                    row.device_id,
                                    row.device_name || row.device_id,
                                  )}
                                >
                                  停止
                                </button>
                              )}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}

                  <div className="we-pager-bar">
                    <Pagination
                      size="small"
                      current={batchDevicePage}
                      pageSize={activeBatchDevices.limit}
                      total={activeBatchDevices.total}
                      showSizeChanger={false}
                      showTotal={(total) => `共 ${total} 台设备`}
                      onChange={onBatchDevicePageChange}
                    />
                  </div>
                </section>
              ) : (
                <Alert type="info" showIcon message="旧批次没有设备清单"
                  description="仍可查看最终报告；新发起批次会保存完整目标范围并支持服务端分页。" />
              )}
            </div>
          ) },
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
    </div>
  )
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
