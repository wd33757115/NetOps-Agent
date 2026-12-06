import React, { useMemo, useState } from 'react'
import { Alert, Spin, message } from 'antd'
import {
  CheckOutlined,
  CopyOutlined,
  PlusOutlined,
  RadarChartOutlined,
  ReloadOutlined,
  SearchOutlined,
} from '@ant-design/icons'
import { useQuery } from 'react-query'
import { useSearchParams } from 'react-router-dom'
import {
  offlinePatrolApi,
  workflowApi,
  type OfflinePatrolAnalysisSummary,
  type OfflinePatrolJob,
  type PatrolBatchResultSummary,
  type PatrolBatchSummary,
} from '@netops/services/api'
import { inspectionBatchApi } from '../api'
import {
  compactTaskId,
  copyTextToClipboard,
  diffDays,
  fmtCompactDuration,
  fmtDuration,
  shortTaskCode,
  summarizeAnomalies,
  toBjParts,
  todayBjParts,
  triggerBlobDownload,
} from '../editorialUtils'

type TaskSource = 'online' | 'offline'
type StatusTab = 'all' | 'abnormal' | 'active' | 'attention' | 'normal'

interface TaskRow {
  id: string
  key: string
  name: string
  source: TaskSource
  sourceLabel: string
  time: string
  ts: number
  status: string
  statusKind: 'active' | 'abnormal' | 'attention' | 'completed' | 'cancelled'
  statusLabel: string
  deviceCount: number
  fileCount: number
  doneDevices: number
  failedDevices: number
  skippedDevices: number
  scopeText: string
  targetLabel?: string
  metaSub: string
  durationMs: number | null
  note: string
  rawOnline?: PatrolBatchSummary
  rawOffline?: OfflinePatrolJob
}

const ACTIVE_STATES = new Set(['active', 'running', 'in_progress', 'collecting', 'dispatching', 'queued', 'pending'])
const ATTENTION_STATES = new Set(['blocked', 'draft', 'uploading', 'ready'])

export default function PatrolTaskInbox({
  onNewPatrol,
  embedded = false,
}: {
  onNewPatrol?: () => void
  embedded?: boolean
}) {
  const [params, setParams] = useSearchParams()
  const [search, setSearch] = useState('')
  const [searchInput, setSearchInput] = useState('')
  const [sourceFilter, setSourceFilter] = useState<'all' | TaskSource>('all')
  const [statusTab, setStatusTab] = useState<StatusTab>('all')
  const [selectedKey, setSelectedKey] = useState<string>()
  const [exportingId, setExportingId] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)

  const handleCopyTaskId = async (id: string) => {
    const ok = await copyTextToClipboard(id)
    if (ok) {
      setCopiedId(id)
      message.success('已复制完整任务编号')
      window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1600)
    } else {
      message.error('复制失败，请手动选中复制')
    }
  }

  const online = useQuery(
    ['patrol-inbox-online', search],
    () => workflowApi.listPatrolBatches({ limit: 20, search }),
    {
      staleTime: 10000,
      keepPreviousData: true,
      refetchOnWindowFocus: false,
      refetchInterval: (page) => (
        page?.items.some((row) => ACTIVE_STATES.has(row.aggregate_status || 'pending')) ? 10000 : 60000
      ),
    },
  )

  const offline = useQuery(
    ['patrol-inbox-offline', search],
    () => offlinePatrolApi.list({ page_size: 20, search }),
    {
      staleTime: 10000,
      keepPreviousData: true,
      refetchOnWindowFocus: false,
      refetchInterval: (page) => (
        page?.items.some((row) => ACTIVE_STATES.has(row.status)) ? 10000 : 60000
      ),
    },
  )

  const allRows = useMemo<TaskRow[]>(() => {
    const onlineRows: TaskRow[] = (online.data?.items || []).map((row) => {
      const rawStatus = String(row.aggregate_status || 'pending').toLowerCase()
      const total = Number(row.target_count ?? row.total ?? 0)
      const completed = Number(row.completed_count || 0)
      const failed = Number(row.failed_count || 0)
      const skipped = Number(row.skipped_count || 0)
      const isActive = ACTIVE_STATES.has(rawStatus)
      const isCancelled = rawStatus === 'cancelled'
      const hasFail = rawStatus === 'failed' || failed > 0
      const statusKind: TaskRow['statusKind'] = isActive
        ? 'active'
        : isCancelled
          ? 'cancelled'
          : hasFail
            ? 'abnormal'
            : 'completed'
      const statusLabel = isActive
        ? '采集中'
        : isCancelled
          ? '已取消'
          : hasFail
            ? '存在异常'
            : '已完成'
      const createdTs = Date.parse(row.created_at || '') || 0
      const finishedTs = Date.parse(row.completed_at || '') || 0
      const durationMs = createdTs > 0 && finishedTs >= createdTs ? finishedTs - createdTs : null
      const taskName = row.ticket_id?.trim() || row.target_label || '在线巡检任务'
      const metaParts = [
        row.target_label && row.target_label !== taskName ? row.target_label : '',
        row.source === 'scheduled' ? '定时触发' : '手动发起',
        `${total} 台设备`,
      ].filter(Boolean)
      if (skipped > 0) metaParts.push(`跳过 ${skipped} 台`)
      if (durationMs != null && !isActive) metaParts.push(`耗时 ${fmtDuration(durationMs)}`)

      return {
        id: row.patrol_batch_id,
        key: `online:${row.patrol_batch_id}`,
        name: taskName,
        source: 'online',
        sourceLabel: '在线采集',
        time: row.created_at || '',
        ts: createdTs,
        status: rawStatus,
        statusKind,
        statusLabel,
        deviceCount: total,
        fileCount: 0,
        doneDevices: completed,
        failedDevices: failed,
        skippedDevices: skipped,
        scopeText: `${total} 台设备`,
        targetLabel: row.target_label || '',
        metaSub: metaParts.join(' · '),
        durationMs,
        note: failed > 0 || skipped > 0
          ? `${failed} 台异常 · ${skipped} 台未覆盖`
          : '核对检查项结论与覆盖范围',
        rawOnline: row,
      }
    })

    const offlineRows: TaskRow[] = (offline.data?.items || []).map((row) => {
      const rawStatus = String(row.status || 'draft').toLowerCase()
      const devices = Number(row.preview_totals?.device_count || 0)
      const files = Number(row.preview_totals?.file_count || 0)
      const blockers = Number(row.blocker_count || 0)
      const warnings = Number(row.warning_count || 0)
      const isActive = ACTIVE_STATES.has(rawStatus)
      const isCancelled = rawStatus === 'cancelled'
      const isFailed = rawStatus === 'failed'
      const isAttention = ATTENTION_STATES.has(rawStatus) || blockers > 0
      const statusKind: TaskRow['statusKind'] = isActive
        ? 'active'
        : isCancelled
          ? 'cancelled'
          : isFailed
            ? 'abnormal'
            : isAttention
              ? 'attention'
              : 'completed'
      const statusLabel = isActive
        ? '分析中'
        : isCancelled
          ? '已取消'
          : isFailed
            ? '存在异常'
            : isAttention
              ? '待处理'
              : '已完成'
      const isDouble = row.job_type === 'history_compare'
      const scopeParts = [`${devices} 台设备`]
      if (files > 0) scopeParts.push(`${files} 份文件`)
      const metaParts = [isDouble ? '双周期对比' : '单周期离线', ...scopeParts]
      if (warnings > 0 && !blockers) metaParts.push(`${warnings} 项覆盖提醒`)

      return {
        id: row.id,
        key: `offline:${row.id}`,
        name: row.display_name || row.name || '离线巡检任务',
        source: 'offline',
        sourceLabel: isDouble ? '离线 · 双周期' : '离线文件',
        time: row.created_at || '',
        ts: Date.parse(row.created_at || '') || 0,
        status: rawStatus,
        statusKind,
        statusLabel,
        deviceCount: devices,
        fileCount: files,
        doneDevices: rawStatus === 'completed' ? devices : 0,
        failedDevices: isFailed ? Math.max(1, blockers) : 0,
        skippedDevices: 0,
        scopeText: scopeParts.join(' · '),
        metaSub: metaParts.join(' · '),
        durationMs: null,
        note: blockers > 0
          ? `${blockers} 项待处理`
          : warnings > 0
            ? `${warnings} 项覆盖提醒`
            : '查看采集周期与检查结论',
        rawOffline: row,
      }
    })

    return [...onlineRows, ...offlineRows].sort((a, b) => b.ts - a.ts)
  }, [online.data, offline.data])

  const sourceScopedRows = useMemo(
    () => (sourceFilter === 'all' ? allRows : allRows.filter((r) => r.source === sourceFilter)),
    [allRows, sourceFilter],
  )

  const counts = useMemo(() => {
    let active = 0
    let abnormal = 0
    let attention = 0
    let normal = 0
    let onlineCnt = 0
    let offlineCnt = 0
    for (const r of sourceScopedRows) {
      if (r.source === 'online') onlineCnt += 1
      else offlineCnt += 1
      if (r.statusKind === 'active') active += 1
      else if (r.statusKind === 'abnormal') abnormal += 1
      else if (r.statusKind === 'attention') attention += 1
      else if (r.statusKind === 'completed') normal += 1
    }
    return { total: sourceScopedRows.length, active, abnormal, attention, normal, onlineCnt, offlineCnt }
  }, [sourceScopedRows])

  const activeBannerTask = useMemo(
    () => sourceScopedRows.find((r) => r.statusKind === 'active') || null,
    [sourceScopedRows],
  )

  const filteredRows = useMemo(() => {
    return sourceScopedRows.filter((r) => {
      if (statusTab === 'abnormal') return r.statusKind === 'abnormal'
      if (statusTab === 'active') return r.statusKind === 'active'
      if (statusTab === 'attention') return r.statusKind === 'attention'
      if (statusTab === 'normal') return r.statusKind === 'completed'
      return true
    })
  }, [sourceScopedRows, statusTab])

  const selected = useMemo(
    () => filteredRows.find((r) => r.key === selectedKey) || filteredRows[0] || null,
    [filteredRows, selectedKey],
  )

  const selectedCompletedOnline = selected?.source === 'online'
    && (selected.statusKind === 'completed' || selected.statusKind === 'abnormal')
  const selectedCompletedOffline = selected?.source === 'offline'
    && (selected.statusKind === 'completed' || selected.statusKind === 'abnormal')

  const onlineSummaryQuery = useQuery<PatrolBatchResultSummary>(
    ['patrol-inbox-online-summary', selected?.id],
    () => inspectionBatchApi.getPatrolBatchSummary(selected!.id),
    { enabled: Boolean(selectedCompletedOnline && selected?.id), staleTime: 60000, retry: false, refetchOnWindowFocus: false },
  )

  const onlineAnalysisQuery = useQuery<OfflinePatrolAnalysisSummary>(
    ['patrol-inbox-online-analysis', selected?.id],
    () => inspectionBatchApi.getPatrolBatchResultSummary(selected!.id),
    { enabled: Boolean(selectedCompletedOnline && selected?.id), staleTime: 60000, retry: false, refetchOnWindowFocus: false },
  )

  const offlineAnalysisQuery = useQuery<OfflinePatrolAnalysisSummary>(
    ['patrol-inbox-offline-analysis', selected?.id],
    () => offlinePatrolApi.replay(selected!.id),
    { enabled: Boolean(selectedCompletedOffline && selected?.id), staleTime: 60000, retry: false, refetchOnWindowFocus: false },
  )

  const dossier = useMemo(() => {
    if (!selected) return null
    const analysis = selected.source === 'online' ? onlineAnalysisQuery.data : offlineAnalysisQuery.data
    const batchSummary = selected.source === 'online' ? onlineSummaryQuery.data : undefined
    const anomalySummary = summarizeAnomalies(analysis?.risks)

    const totalDevices = batchSummary?.device_count || selected.deviceCount || 0
    const failedOrAnomDevices = Math.min(
      totalDevices,
      Math.max(selected.failedDevices, anomalySummary.totalDevices),
    )
    const uncoveredDevices = Math.min(Math.max(0, totalDevices - failedOrAnomDevices), selected.skippedDevices)
    const normalDevices = Math.max(0, totalDevices - failedOrAnomDevices - uncoveredDevices)

    let coveragePct: number | null = null
    let coverageDetailText = ''
    const cov = batchSummary?.check_item_summary?.coverage
    if (cov && cov.expected_check_count > 0) {
      coveragePct = Math.round((cov.assessed_check_count / cov.expected_check_count) * 100)
      coverageDetailText = `${cov.expected_check_count} 项检查项 · ${cov.insufficient_check_count || 0} 项未覆盖`
    } else if (selected.statusKind === 'cancelled') {
      coveragePct = totalDevices > 0 ? Math.round((selected.doneDevices / totalDevices) * 100) : null
      coverageDetailText = '任务已取消'
    } else if (totalDevices > 0 && (selected.statusKind === 'completed' || selected.statusKind === 'abnormal')) {
      const coveredDevices = Math.max(0, totalDevices - selected.failedDevices - uncoveredDevices)
      coveragePct = Math.round((coveredDevices / totalDevices) * 100)
      if (selected.failedDevices > 0) {
        coverageDetailText = uncoveredDevices > 0
          ? `${selected.failedDevices} 台采集失败 · ${uncoveredDevices} 台未覆盖`
          : `${selected.failedDevices} 台采集失败`
      } else {
        coverageDetailText = uncoveredDevices > 0 ? `${uncoveredDevices} 台未覆盖` : '覆盖完整'
      }
    } else if (totalDevices > 0 && selected.statusKind === 'active') {
      coveragePct = Math.round((selected.doneDevices / totalDevices) * 100)
      coverageDetailText = `已采集 ${selected.doneDevices} / ${totalDevices} 台`
    }

    const hasRealAnomaly = anomalySummary.totalItems > 0 || selected.failedDevices > 0
    const isDetailLoading = (selectedCompletedOnline && (onlineSummaryQuery.isLoading || onlineAnalysisQuery.isLoading))
      || (selectedCompletedOffline && offlineAnalysisQuery.isLoading)

    return {
      totalDevices,
      normalDevices,
      abnormalDevices: failedOrAnomDevices,
      uncoveredDevices,
      coveragePct,
      coverageDetailText,
      anomalySummary,
      hasRealAnomaly,
      isDetailLoading,
      canExportReport: selected.statusKind === 'completed' || selected.statusKind === 'abnormal',
    }
  }, [
    selected,
    onlineSummaryQuery.data,
    onlineSummaryQuery.isLoading,
    onlineAnalysisQuery.data,
    onlineAnalysisQuery.isLoading,
    offlineAnalysisQuery.data,
    offlineAnalysisQuery.isLoading,
    selectedCompletedOnline,
    selectedCompletedOffline,
  ])

  const today = useMemo(() => todayBjParts(), [])

  const dayGroups = useMemo(() => {
    const map = new Map<string, TaskRow[]>()
    for (const row of filteredRows) {
      const key = toBjParts(row.time)?.dateKey || 'unknown'
      const arr = map.get(key)
      if (arr) arr.push(row)
      else map.set(key, [row])
    }
    return Array.from(map.entries()).map(([dateKey, items]) => {
      const sampleParts = toBjParts(items[0]?.time)
      const isToday = dateKey === today.dateKey && dateKey !== 'unknown'
      const isYesterday = dateKey !== 'unknown' && today.dateKey !== '' && diffDays(dateKey, today.dateKey) === -1
      return {
        dateKey,
        dayNum: sampleParts ? String(sampleParts.d).padStart(2, '0') : '—',
        dateSub: sampleParts ? `${sampleParts.m}月 · ${sampleParts.weekday}` : '时间未记录',
        isToday,
        isYesterday,
        items,
      }
    })
  }, [filteredRows, today.dateKey])

  const loading = online.isLoading || offline.isLoading
  const fetching = online.isFetching || offline.isFetching
  const hasError = online.isError || offline.isError

  const refresh = () => {
    void online.refetch()
    void offline.refetch()
  }

  const openTask = (task: TaskRow) => {
    const next = new URLSearchParams(params)
    next.delete('offline_job_id')
    next.delete('offline_job_tab')
    next.delete('patrol_batch_id')
    next.set('patrol_view', task.source)
    if (task.source === 'offline') {
      next.set('offline_job_id', task.id)
      next.set('offline_job_tab', task.status === 'completed' ? 'result' : 'overview')
    } else {
      next.set('patrol_batch_id', task.id)
    }
    setParams(next)
  }

  const exportWordReport = async (task: TaskRow) => {
    if (exportingId) return
    setExportingId(task.id)
    try {
      if (task.source === 'online') {
        const res = await inspectionBatchApi.exportPatrolBatchReport(task.id)
        triggerBlobDownload(res.blob, res.filename || `${task.name}-巡检报告.docx`)
      } else {
        const blob = await offlinePatrolApi.artifact(task.id, 'report')
        triggerBlobDownload(blob, `${task.name}-巡检报告.docx`)
      }
      message.success('Word 报告已开始下载')
    } catch {
      message.error('报告导出失败，请进入巡检结果页重试')
    } finally {
      setExportingId(null)
    }
  }

  const selectedParts = selected ? toBjParts(selected.time) : null

  return (
    <section className="we-workspace" aria-label="巡检任务中心">
      {/* Masthead */}
      <header className="we-masthead">
        <div className="we-masthead-left">
          <div className="we-kicker">
            <span>INSPECTION OVERVIEW</span>
            <i className="we-kicker-dot" />
            <span>{today.y}年{today.m}月{today.d}日 · {today.weekday}</span>
            <i className="we-kicker-dot" />
            <span>在线与离线统一档案</span>
          </div>
          <div className="we-title-row">
            <h1>巡检任务</h1>
            {activeBannerTask ? (
              <button
                type="button"
                className="we-live-pill"
                onClick={() => openTask(activeBannerTask)}
              >
                <i className="we-pulse-dot" />
                <span>
                  {counts.active} 个任务执行中 · {activeBannerTask.doneDevices}/{activeBannerTask.deviceCount || '—'} 台
                </span>
              </button>
            ) : (
              <span className="we-subtle-pill">在线、离线各取最近 20 项</span>
            )}
          </div>
        </div>

        <div className="we-masthead-actions">
          <div className="we-search-box">
            <SearchOutlined aria-hidden="true" />
            <input
              type="search"
              aria-label="搜索巡检任务"
              placeholder="搜索任务名、范围或编号…"
              value={searchInput}
              onChange={(e) => {
                const v = e.target.value
                setSearchInput(v)
                if (!v.trim()) setSearch('')
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') setSearch(searchInput.trim())
              }}
            />
          </div>

          <button type="button" className="we-btn we-btn-ghost" onClick={refresh}>
            <ReloadOutlined spin={fetching} /> 刷新
          </button>

          {onNewPatrol && (
            <button type="button" className="we-btn we-btn-primary" onClick={onNewPatrol}>
              <PlusOutlined aria-hidden="true" /> 新建巡检
            </button>
          )}
        </div>
      </header>

      {/* Editorial Ledger KPI Strip */}
      <div className="we-kpi-ledger" aria-label="当前列表统计">
        <div className="we-kpi-cell">
          <div className="we-kpi-label"><span>最近任务</span><span className="we-kpi-en">RECENT</span></div>
          <div className="we-kpi-val">
            <span className="we-kpi-num">{loading ? '—' : counts.total}</span>
            <span className="we-kpi-unit">项</span>
          </div>
          <div className="we-kpi-note">在线 {counts.onlineCnt} 项 · 离线 {counts.offlineCnt} 项</div>
        </div>
        <div className="we-kpi-cell">
          <div className="we-kpi-label"><span>执行中</span><span className="we-kpi-en">ACTIVE</span></div>
          <div className="we-kpi-val">
            <span className={`we-kpi-num${counts.active > 0 ? ' is-accent' : ''}`}>{loading ? '—' : counts.active}</span>
            <span className="we-kpi-unit">项</span>
          </div>
          <div className="we-kpi-note">{activeBannerTask ? `当前：${activeBannerTask.name}` : '当前无在跑任务'}</div>
        </div>
        <div className="we-kpi-cell">
          <div className="we-kpi-label"><span>存在异常</span><span className="we-kpi-en">ATTENTION</span></div>
          <div className="we-kpi-val">
            <span className={`we-kpi-num${counts.abnormal > 0 ? ' is-alert' : ''}`}>{loading ? '—' : counts.abnormal}</span>
            <span className="we-kpi-unit">项</span>
          </div>
          <div className="we-kpi-note">需核对检查项结论与原始回包</div>
        </div>
        <div className="we-kpi-cell">
          <div className="we-kpi-label"><span>待处理</span><span className="we-kpi-en">PENDING</span></div>
          <div className="we-kpi-val">
            <span className="we-kpi-num">{loading ? '—' : counts.attention}</span>
            <span className="we-kpi-unit">项</span>
          </div>
          <div className="we-kpi-note">待上传文件、预检或确认映射</div>
        </div>
      </div>

      {hasError && (
        <Alert
          className="we-alert"
          showIcon
          type="warning"
          message="部分巡检任务加载失败，已加载任务仍可正常查看。"
          action={<button type="button" className="we-btn we-btn-ghost we-btn-xs" onClick={refresh}>重试</button>}
        />
      )}

      {/* Asymmetric Split: Left Ledger + Right Dossier */}
      <div className="we-split-grid">
        <section className="we-paper-sheet we-ledger-sheet" aria-busy={loading}>
          <div className="we-ledger-toolbar">
            <div className="we-filter-tabs">
              {(
                [
                  ['all', '全部', counts.total],
                  ['abnormal', '存在异常', counts.abnormal],
                  ['active', '进行中', counts.active],
                  ['attention', '待处理', counts.attention],
                  ['normal', '已完成', counts.normal],
                ] as const
              ).map(([tabKey, label, cnt]) => (
                <button
                  key={tabKey}
                  type="button"
                  className={`we-filter-tab${statusTab === tabKey ? ' is-active' : ''}${tabKey === 'abnormal' && cnt > 0 ? ' has-alert' : ''}`}
                  onClick={() => setStatusTab(tabKey)}
                >
                  {label}
                  <span className="we-cnt we-mono">{cnt}</span>
                </button>
              ))}
            </div>

            <div className="we-toolbar-right">
              <div className="we-source-switch" role="tablist" aria-label="来源筛选">
                {(
                  [
                    ['all', '全部'],
                    ['online', '在线'],
                    ['offline', '离线'],
                  ] as const
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    role="tab"
                    aria-selected={sourceFilter === val}
                    className={sourceFilter === val ? 'is-on' : ''}
                    onClick={() => setSourceFilter(val)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <span className="we-toolbar-meta">共 {filteredRows.length} 条</span>
            </div>
          </div>

          <div className="we-stream">
            {loading && !allRows.length ? (
              <div className="we-empty-state">
                <Spin />
                <p role="status">正在加载巡检任务…</p>
              </div>
            ) : dayGroups.length === 0 ? (
              <div className="we-empty-state">
                <RadarChartOutlined className="we-empty-ic" />
                <h3>{search || sourceFilter !== 'all' || statusTab !== 'all' ? '没有匹配的巡检任务' : '从一次巡检开始'}</h3>
                <p>
                  {search || sourceFilter !== 'all' || statusTab !== 'all'
                    ? '调整筛选条件或清空搜索关键词后重试。'
                    : '连接设备发起在线采集，或导入离线采集文件进行分析。'}
                </p>
                {search || sourceFilter !== 'all' || statusTab !== 'all' ? (
                  <button
                    type="button"
                    className="we-btn we-btn-ghost"
                    onClick={() => {
                      setSearch('')
                      setSearchInput('')
                      setSourceFilter('all')
                      setStatusTab('all')
                    }}
                  >
                    清除筛选
                  </button>
                ) : onNewPatrol ? (
                  <button type="button" className="we-btn we-btn-primary" onClick={onNewPatrol}>
                    <PlusOutlined /> 创建首次巡检
                  </button>
                ) : null}
              </div>
            ) : (
              dayGroups.map((group) => (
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
                    {group.items.map((row) => {
                      const parts = toBjParts(row.time)
                      const isSel = selected?.key === row.key
                      const total = Math.max(1, row.deviceCount)
                      const normalEst = Math.max(0, row.deviceCount - row.failedDevices - row.skippedDevices)
                      const fillPct = row.statusKind === 'active'
                        ? Math.max(8, Math.round((row.doneDevices / total) * 100))
                        : row.statusKind === 'cancelled'
                          ? (row.deviceCount > 0 ? Math.round((row.doneDevices / total) * 100) : 0)
                          : row.deviceCount > 0
                            ? Math.round(((row.deviceCount - row.skippedDevices) / total) * 100)
                            : 100
                      const barColor = row.statusKind === 'active'
                        ? 'var(--we-accent)'
                        : row.statusKind === 'abnormal'
                          ? 'var(--we-bad)'
                          : row.statusKind === 'attention'
                            ? 'var(--we-warn)'
                            : row.statusKind === 'cancelled'
                              ? 'var(--we-ink-4)'
                              : 'var(--we-ok)'

                      return (
                        <div
                          key={row.key}
                          role="button"
                          tabIndex={0}
                          className={`we-batch-row${isSel ? ' is-selected' : ''}`}
                          onClick={() => setSelectedKey(row.key)}
                          onDoubleClick={() => openTask(row)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              setSelectedKey(row.key)
                            }
                          }}
                        >
                          <div className="we-row-time we-mono">
                            {parts ? `${parts.hh}:${parts.mm}` : '—'}
                          </div>

                          <div className="we-row-main">
                            <div className="we-row-title-line">
                              <span className="we-row-title" title={row.name}>{row.name}</span>
                              <span className="we-row-source">{row.sourceLabel}</span>
                            </div>
                            <div className="we-row-scope">{row.metaSub}</div>
                          </div>

                          <div className="we-row-right">
                            <div className={`we-row-status st-${row.statusKind}`}>
                              <i className="we-status-dot" />
                              <span>{row.statusLabel}</span>
                            </div>
                            <div className="we-progress-text we-mono">
                              {row.statusKind === 'active' ? (
                                <><span className="acc-num">{row.doneDevices}/{row.deviceCount || '—'}</span> · 采集中</>
                              ) : row.statusKind === 'cancelled' ? (
                                <span>{row.doneDevices > 0 ? `${row.doneDevices}/${row.deviceCount} 已采集` : `已取消 · ${row.deviceCount} 台`}</span>
                              ) : row.statusKind === 'abnormal' ? (
                                <>{normalEst}/{row.deviceCount} · <span className="bad-num">{row.failedDevices || 1} 异常</span></>
                              ) : row.statusKind === 'attention' ? (
                                <span>{row.note}</span>
                              ) : row.source === 'offline' ? (
                                <span>{row.fileCount > 0 ? `${row.deviceCount} 台 · ${row.fileCount} 份文件` : '已完成'}</span>
                              ) : (
                                <span>{row.deviceCount > 0 ? `${normalEst}/${row.deviceCount} 已采集` : '已完成'}</span>
                              )}
                            </div>
                            <div className="we-hair-bar">
                              <div className="we-hair-bar-fill" style={{ width: `${fillPct}%`, background: barColor }} />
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
        </section>

        {/* Right: 388px Inspection Dossier */}
        <aside className="we-paper-sheet we-dossier" aria-label={selected ? '巡检卷宗' : '巡检指引'}>
          {selected && dossier ? (
            <>
              <div className="we-dossier-head">
                <div className="we-dossier-top">
                  <span className={`we-dossier-badge badge-${dossier.hasRealAnomaly ? 'abnormal' : selected.statusKind}`}>
                    <i className="we-status-dot" />
                    {dossier.hasRealAnomaly ? '存在异常' : selected.statusLabel}
                  </span>
                  <span className="we-dossier-id we-mono">
                    {selected.sourceLabel} · #{shortTaskCode(selected.id)}
                  </span>
                </div>

                <h2 className="we-dossier-title" title={selected.name}>{selected.name}</h2>
                <p className="we-dossier-subtitle">
                  {selected.targetLabel && selected.targetLabel !== selected.name ? `${selected.targetLabel} · ` : ''}
                  {selectedParts ? `${selectedParts.m}月${selectedParts.d}日 ${selectedParts.hh}:${selectedParts.mm}` : '时间未记录'}
                  {selected.durationMs != null ? ` · 耗时 ${fmtCompactDuration(selected.durationMs)}` : ''}
                  {` · ${selected.scopeText}`}
                </p>

                <div className="we-dossier-facts">
                  <div className="we-fact-item">
                    <span>正常 / 总计</span>
                    <strong className="we-mono">{dossier.normalDevices} / {dossier.totalDevices}</strong>
                  </div>
                  <div className="we-fact-item">
                    <span>异常设备</span>
                    <strong className={`we-mono${dossier.abnormalDevices > 0 ? ' is-bad' : ''}`}>
                      {dossier.abnormalDevices} 台
                    </strong>
                  </div>
                  <div className="we-fact-item">
                    <span>{selected.statusKind === 'active' ? '采集进度' : '规则覆盖'}</span>
                    <strong className="we-mono">
                      {dossier.coveragePct != null ? `${dossier.coveragePct}%` : '—'}
                    </strong>
                  </div>
                </div>
              </div>

              <div className="we-dossier-body">
                {/* 三档自适应设备结论 */}
                {dossier.totalDevices > 0 && (
                  <div className="we-d-section">
                    <div className="we-d-sec-head">
                      <span>设备结论 · {dossier.totalDevices} 台</span>
                      <span className="we-mono">
                        {selected.failedDevices > 0
                          ? `${selected.failedDevices} 台采集失败`
                          : dossier.uncoveredDevices > 0
                            ? `${dossier.uncoveredDevices} 未覆盖`
                            : '全部覆盖'}
                      </span>
                    </div>
                    {dossier.totalDevices <= 24 ? (
                      <div
                        className="we-dgrid"
                        style={dossier.totalDevices <= 6 ? { gridTemplateColumns: `repeat(${dossier.totalDevices}, minmax(0, 48px))` } : undefined}
                      >
                        {Array.from({ length: dossier.normalDevices }).map((_, i) => (
                          <span key={`ok-${i}`} className="we-dcell" title="正常" />
                        ))}
                        {Array.from({ length: dossier.abnormalDevices }).map((_, i) => (
                          <span key={`bad-${i}`} className="we-dcell is-bad" title="异常" />
                        ))}
                        {Array.from({ length: dossier.uncoveredDevices }).map((_, i) => (
                          <span key={`sk-${i}`} className="we-dcell is-skip" title="未覆盖" />
                        ))}
                      </div>
                    ) : dossier.totalDevices <= 80 ? (
                      <div className="we-dgrid is-dense">
                        {Array.from({ length: dossier.normalDevices }).map((_, i) => (
                          <span key={`ok-${i}`} className="we-dcell" title="正常" />
                        ))}
                        {Array.from({ length: dossier.abnormalDevices }).map((_, i) => (
                          <span key={`bad-${i}`} className="we-dcell is-bad" title="异常" />
                        ))}
                        {Array.from({ length: dossier.uncoveredDevices }).map((_, i) => (
                          <span key={`sk-${i}`} className="we-dcell is-skip" title="未覆盖" />
                        ))}
                      </div>
                    ) : (
                      <div className="we-prop-wrap">
                        <div className="we-prop-bar">
                          {dossier.normalDevices > 0 && <i className="is-ok" style={{ flex: dossier.normalDevices }} />}
                          {dossier.abnormalDevices > 0 && <i className="is-bad" style={{ flex: dossier.abnormalDevices }} />}
                          {dossier.uncoveredDevices > 0 && <i className="is-skip" style={{ flex: dossier.uncoveredDevices }} />}
                        </div>
                        <div className="we-prop-note we-mono">
                          <span>{dossier.normalDevices} 正常</span>
                          {dossier.abnormalDevices > 0 && <b className="is-bad">{dossier.abnormalDevices} 异常</b>}
                          {dossier.uncoveredDevices > 0 && <span>{dossier.uncoveredDevices} 未覆盖</span>}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* 基础档案字段 */}
                <div className="we-d-section">
                  <div className="we-kv">
                    <span>数据来源</span><em>{selected.source === 'online' ? '在线设备采集' : '离线采集文件'}</em>
                    {dossier.coverageDetailText && <><span>覆盖说明</span><em>{dossier.coverageDetailText}</em></>}
                    <span>任务编号</span>
                    <em className="we-id-copy-wrap" title={selected.id}>
                      <span className="we-mono">{compactTaskId(selected.id)}</span>
                      <button
                        type="button"
                        className={`we-copy-btn${copiedId === selected.id ? ' is-copied' : ''}`}
                        aria-label="复制完整任务编号"
                        onClick={() => void handleCopyTaskId(selected.id)}
                      >
                        {copiedId === selected.id ? <><CheckOutlined /> 已复制</> : <><CopyOutlined /> 复制</>}
                      </button>
                    </em>
                  </div>
                </div>

                {/* 两档自适应异常项摘要 */}
                <div className="we-d-section is-last">
                  <div className="we-d-sec-head">
                    <span>异常项摘要</span>
                    <span className={dossier.anomalySummary.totalItems > 0 || selected.failedDevices > 0 ? 'we-sec-bad' : ''}>
                      {dossier.isDetailLoading
                        ? '读取中…'
                        : dossier.anomalySummary.totalItems > 0
                          ? `共 ${dossier.anomalySummary.totalItems} 项异常`
                          : selected.failedDevices > 0
                            ? `${selected.failedDevices} 台采集失败`
                            : '0 项异常'}
                    </span>
                  </div>

                  {dossier.isDetailLoading ? (
                    <p className="we-d-note">正在汇总检查项结论…</p>
                  ) : dossier.anomalySummary.totalItems > 0 ? (
                    <div className="we-findings">
                      {dossier.anomalySummary.mode === 'device'
                        ? dossier.anomalySummary.byDevice.map((g) => (
                          <div key={g.device} className="we-finding-card">
                            <div className="we-finding-head">
                              <span>{g.device}</span>
                              <span className="we-mono">{g.count} 项异常</span>
                            </div>
                            <div className="we-finding-body">{g.descriptions.join('；')}</div>
                          </div>
                        ))
                        : dossier.anomalySummary.byType.map((g) => (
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
                      {dossier.anomalySummary.restItems > 0 && (
                        <button type="button" className="we-text-link" onClick={() => openTask(selected)}>
                          其余 {dossier.anomalySummary.restItems} 项异常 → 进入结果页查看全部
                        </button>
                      )}
                    </div>
                  ) : (
                    <p className="we-d-note">
                      {selected.failedDevices > 0
                        ? `本次有 ${selected.failedDevices} 台设备未能完成采集，尚未产出检查项结论；打开巡检结果可查看失败原因与原始回包。`
                        : selected.statusKind === 'completed'
                          ? '已评估检查项未发现异常；执行完成不等于设备健康，请结合覆盖范围与原始证据判断。'
                          : selected.note}
                    </p>
                  )}
                </div>
              </div>

              <div className="we-dossier-foot">
                {dossier.canExportReport ? (
                  <button
                    type="button"
                    className="we-btn we-btn-ghost"
                    disabled={exportingId === selected.id}
                    onClick={() => void exportWordReport(selected)}
                  >
                    {exportingId === selected.id ? '导出中…' : '导出报告'}
                  </button>
                ) : <span />}
                <button
                  type="button"
                  className="we-btn we-btn-dossier-primary"
                  onClick={() => openTask(selected)}
                >
                  {selected.statusKind === 'completed' || selected.statusKind === 'abnormal'
                    ? '进入详情 →'
                    : selected.statusKind === 'active'
                      ? '追踪采集进度 →'
                      : '继续处理 →'}
                </button>
              </div>
            </>
          ) : (
            <div className="we-empty-state" style={{ margin: 'auto' }}>
              <h3>{embedded ? '暂无选中任务' : '选择一条巡检任务'}</h3>
              <p>点击左侧任意任务，在此查看覆盖范围、设备结论与异常摘要。</p>
            </div>
          )}
        </aside>
      </div>
    </section>
  )
}
