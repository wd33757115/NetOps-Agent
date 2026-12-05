import React, { useMemo, useState } from 'react'
import { Alert, Spin, message } from 'antd'
import {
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
  type OfflinePatrolReportRisk,
  type PatrolBatchResultSummary,
  type PatrolBatchSummary,
} from '@netops/services/api'
import { inspectionBatchApi } from '../api'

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
  metaSub: string
  durationMs: number | null
  note: string
  rawOnline?: PatrolBatchSummary
  rawOffline?: OfflinePatrolJob
}

const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
const ACTIVE_STATES = new Set(['active', 'running', 'in_progress', 'collecting', 'dispatching', 'queued', 'pending'])
const ATTENTION_STATES = new Set(['blocked', 'draft', 'uploading', 'ready'])

const BJ_FMT = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

interface BjDateParts {
  y: number
  m: number
  d: number
  hh: string
  mm: string
  dateKey: string
  weekday: string
}

function toBjParts(iso?: string | null): BjDateParts | null {
  if (!iso) return null
  const dt = new Date(iso)
  if (Number.isNaN(dt.getTime())) return null
  const map = Object.fromEntries(BJ_FMT.formatToParts(dt).map((p) => [p.type, p.value]))
  const y = Number(map.year)
  const m = Number(map.month)
  const d = Number(map.day)
  const hh = map.hour === '24' ? '00' : map.hour
  const mm = map.minute
  const weekday = WEEKDAYS[(new Date(y, m - 1, d).getDay() + 6) % 7] || ''
  return { y, m, d, hh, mm, dateKey: `${map.year}-${map.month}-${map.day}`, weekday }
}

function fmtDuration(ms: number | null | undefined): string {
  if (ms == null || ms < 0) return ''
  const totalSec = Math.round(ms / 1000)
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return min > 0 ? `${min} 分 ${String(sec).padStart(2, '0')} 秒` : `${sec} 秒`
}

function fmtCompactDuration(ms: number | null | undefined): string {
  if (ms == null || ms < 0) return ''
  const totalSec = Math.round(ms / 1000)
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return min > 0 ? `${min}m ${String(sec).padStart(2, '0')}s` : `${sec}s`
}

function compactTaskId(id: string): string {
  if (id.length <= 24) return id
  return `${id.slice(0, 14)}…${id.slice(-4)}`
}

function shortTaskCode(id: string): string {
  const clean = id.replace(/^patrol-batch-/, '').replace(/^patrol-current-offline-/, '')
  if (clean.length <= 10) return clean
  return `${clean.slice(0, 4)}…${clean.slice(-4)}`
}

function triggerBlobDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function diffDays(aKey: string, bKey: string): number {
  const [ay, am, ad] = aKey.split('-').map(Number)
  const [by, bm, bd] = bKey.split('-').map(Number)
  return Math.round((new Date(ay, am - 1, ad).getTime() - new Date(by, bm - 1, bd).getTime()) / 86400000)
}

function humanizeEventType(eventType: string): string {
  if (!eventType) return '检查项异常'
  return eventType.replace(/[_.-]+/g, ' ').trim()
}

interface DeviceAnomalyGroup {
  device: string
  count: number
  descriptions: string[]
}

interface TypeAnomalyGroup {
  typeLabel: string
  deviceCount: number
  itemCount: number
  sampleDevices: string[]
}

function summarizeAnomalies(risks: OfflinePatrolReportRisk[] | undefined): {
  totalItems: number
  totalDevices: number
  mode: 'device' | 'type'
  byDevice: DeviceAnomalyGroup[]
  byType: TypeAnomalyGroup[]
  restItems: number
} {
  const list = Array.isArray(risks) ? risks : []
  if (list.length === 0) {
    return { totalItems: 0, totalDevices: 0, mode: 'device', byDevice: [], byType: [], restItems: 0 }
  }

  const deviceMap = new Map<string, { count: number; descriptions: Set<string> }>()
  const typeMap = new Map<string, { itemCount: number; devices: Set<string> }>()

  for (const item of list) {
    const devName = item.device_name || item.device_id || '未命名设备'
    const label = humanizeEventType(item.event_type)
    const detail = item.entity_key ? `${label}（${item.entity_key}）` : label

    const devEntry = deviceMap.get(devName) || { count: 0, descriptions: new Set<string>() }
    devEntry.count += 1
    devEntry.descriptions.add(detail)
    deviceMap.set(devName, devEntry)

    const typeEntry = typeMap.get(label) || { itemCount: 0, devices: new Set<string>() }
    typeEntry.itemCount += 1
    typeEntry.devices.add(devName)
    typeMap.set(label, typeEntry)
  }

  const byDevice: DeviceAnomalyGroup[] = Array.from(deviceMap.entries())
    .map(([device, val]) => ({
      device,
      count: val.count,
      descriptions: Array.from(val.descriptions).slice(0, 2),
    }))
    .sort((a, b) => b.count - a.count)

  const byType: TypeAnomalyGroup[] = Array.from(typeMap.entries())
    .map(([typeLabel, val]) => ({
      typeLabel,
      deviceCount: val.devices.size,
      itemCount: val.itemCount,
      sampleDevices: Array.from(val.devices).slice(0, 2),
    }))
    .sort((a, b) => b.deviceCount - a.deviceCount || b.itemCount - a.itemCount)

  const mode = byDevice.length <= 3 ? 'device' : 'type'
  const shownItems = mode === 'device'
    ? byDevice.slice(0, 3).reduce((acc, g) => acc + g.count, 0)
    : byType.slice(0, 3).reduce((acc, g) => acc + g.itemCount, 0)

  return {
    totalItems: list.length,
    totalDevices: byDevice.length,
    mode,
    byDevice: byDevice.slice(0, 3),
    byType: byType.slice(0, 3),
    restItems: Math.max(0, list.length - shownItems),
  }
}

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
        ? '进行中'
        : isCancelled
          ? '已取消'
          : hasFail
            ? '存在异常'
            : '执行完成'
      const createdTs = Date.parse(row.created_at || '') || 0
      const finishedTs = Date.parse(row.completed_at || '') || 0
      const durationMs = createdTs > 0 && finishedTs >= createdTs ? finishedTs - createdTs : null
      const metaParts = [`${total} 台设备`]
      if (row.source === 'scheduled') metaParts.push('定时触发')
      if (durationMs != null && !isActive) metaParts.push(`耗时 ${fmtDuration(durationMs)}`)

      return {
        id: row.patrol_batch_id,
        key: `online:${row.patrol_batch_id}`,
        name: row.target_label || row.ticket_id || '在线巡检任务',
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
        metaSub: metaParts.join(' · '),
        durationMs,
        note: failed > 0 || skipped > 0
          ? `${failed} 台失败 · ${skipped} 台未覆盖`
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
              : '执行完成'
      const isDouble = row.job_type === 'double_period'
      const scopeParts = [`${devices} 台设备`]
      if (files > 0) scopeParts.push(`${files} 份文件`)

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
        metaSub: scopeParts.join(' · '),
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
    for (const r of sourceScopedRows) {
      if (r.statusKind === 'active') active += 1
      else if (r.statusKind === 'abnormal') abnormal += 1
      else if (r.statusKind === 'attention') attention += 1
      else if (r.statusKind === 'completed') normal += 1
    }
    return { total: sourceScopedRows.length, active, abnormal, attention, normal }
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

  // 按需懒加载选中已完成任务的详细摘要（带缓存，零拖慢首屏）
  const selectedCompletedOnline = selected?.source === 'online' && (selected.statusKind === 'completed' || selected.statusKind === 'abnormal')
  const selectedCompletedOffline = selected?.source === 'offline' && (selected.statusKind === 'completed' || selected.statusKind === 'abnormal')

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

  // 右侧凭单派生指标（在线 / 离线共用结果模型）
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

    // 覆盖率：优先取 check_item_summary.coverage，否则取设备执行覆盖比例
    let coveragePct: number | null = null
    let coverageDetailText = ''
    const cov = batchSummary?.check_item_summary?.coverage
    if (cov && cov.expected_check_count > 0) {
      coveragePct = Math.round((cov.assessed_check_count / cov.expected_check_count) * 100)
      coverageDetailText = `${cov.expected_check_count} 项检查项 · ${cov.insufficient_check_count || 0} 项未覆盖`
    } else if (totalDevices > 0 && (selected.statusKind === 'completed' || selected.statusKind === 'abnormal')) {
      coveragePct = Math.round(((totalDevices - uncoveredDevices) / totalDevices) * 100)
      coverageDetailText = uncoveredDevices > 0 ? `${uncoveredDevices} 台未覆盖` : '覆盖完整'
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

  const todayKey = useMemo(() => toBjParts(new Date().toISOString())?.dateKey || '', [])

  // 按北京时间日期分组（左日右表编年锚点）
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
      const isToday = dateKey === todayKey && dateKey !== 'unknown'
      const isYesterday = dateKey !== 'unknown' && todayKey !== '' && diffDays(dateKey, todayKey) === -1
      const anomCount = items.filter((r) => r.statusKind === 'abnormal').length
      return {
        dateKey,
        dayNum: sampleParts ? String(sampleParts.d).padStart(2, '0') : '—',
        monthLabel: sampleParts ? `${sampleParts.m} 月` : '',
        weekday: sampleParts?.weekday || '',
        isToday,
        isYesterday,
        anomCount,
        items,
      }
    })
  }, [filteredRows, todayKey])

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
    <section className="ins-inbox" aria-label="巡检任务中心">
      {/* 页头：76px 轻字重 DIN 大数字锚点 + 统一工具栏 */}
      <header className="ins-head">
        <div className="ins-hero-num ins-num">{loading ? '—' : counts.total}</div>
        <div className="ins-hero-meta">
          <h1>
            巡检任务
            {!loading && <span className="ins-num">最近 {counts.total} 项</span>}
          </h1>
          <p>汇总在线设备采集与离线文件分析，核对检查项结论、覆盖范围与原始证据 · 北京时间 UTC+8</p>
        </div>

        <div className="ins-tools">
          <div className="ins-search">
            <SearchOutlined aria-hidden="true" />
            <input
              type="search"
              aria-label="搜索巡检任务"
              placeholder="搜索范围、任务或工单…"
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

          <div className="ins-seg" role="tablist" aria-label="来源筛选">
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

          <button
            type="button"
            className="ins-ic-btn"
            aria-label="刷新列表"
            title="刷新"
            onClick={refresh}
          >
            <ReloadOutlined spin={fetching} />
          </button>

          {onNewPatrol && (
            <button type="button" className="ins-pri-btn" onClick={onNewPatrol}>
              <PlusOutlined aria-hidden="true" /> 新建巡检
            </button>
          )}
        </div>
      </header>

      {/* 顶部细线读数条（与日程页 1:1 同款） */}
      <div className="ins-stats" aria-label="当前列表统计">
        <div className="ins-stat">
          <span className="k">最近任务</span>
          <b className="ins-num">{loading ? '—' : counts.total}<small> 项</small></b>
        </div>
        <div className="ins-stat">
          <span className="k">进行中</span>
          <b className="ins-num">{loading ? '—' : counts.active}</b>
        </div>
        <div className={`ins-stat${counts.abnormal > 0 ? ' is-bad' : ''}`}>
          <span className="k">存在异常</span>
          <b className="ins-num">{loading ? '—' : counts.abnormal}</b>
        </div>
        <div className="ins-stat">
          <span className="k">待处理</span>
          <b className="ins-num">{loading ? '—' : counts.attention}</b>
        </div>

        <div className="ins-live-bar">
          {activeBannerTask ? (
            <>
              <i className="ins-pulse" />
              <span>正在执行</span>
              <strong>{activeBannerTask.name}</strong>
              {activeBannerTask.deviceCount > 0 && (
                <b className="ins-num">
                  {activeBannerTask.doneDevices} / {activeBannerTask.deviceCount} 台
                </b>
              )}
              <button
                type="button"
                className="ins-live-go"
                onClick={() => openTask(activeBannerTask)}
              >
                追踪 →
              </button>
            </>
          ) : (
            <span className="ins-live-idle">
              {hasError ? '部分数据加载失败' : '在线、离线各取最近 20 项'}
            </span>
          )}
        </div>
      </div>

      {hasError && (
        <Alert
          className="ins-alert"
          showIcon
          type="warning"
          message="部分巡检任务加载失败，已加载任务仍可正常查看。"
          action={<button type="button" className="ins-alert-btn" onClick={refresh}>重试</button>}
        />
      )}

      {/* 双栏主体：左纯白编年清单 + 右 356px 巡检凭单 */}
      <div className="ins-body">
        <section className="ins-panel ins-list-card" aria-busy={loading}>
          <div className="ins-lbar">
            {(
              [
                ['all', '全部', counts.total],
                ['abnormal', '存在异常', counts.abnormal],
                ['active', '进行中', counts.active],
                ['attention', '待处理', counts.attention],
                ['normal', '执行完成', counts.normal],
              ] as const
            ).map(([tabKey, label, cnt]) => (
              <button
                key={tabKey}
                type="button"
                className={`ins-tab${statusTab === tabKey ? ' is-on' : ''}${tabKey === 'abnormal' && cnt > 0 ? ' is-bad' : ''}`}
                onClick={() => setStatusTab(tabKey)}
              >
                {label}
                <span className="cnt ins-num">{cnt}</span>
              </button>
            ))}
            <span className="ins-lbar-note">按发起时间倒序</span>
          </div>

          <div className="ins-stream">
            {loading && !allRows.length ? (
              <div className="ins-empty-box">
                <Spin />
                <p role="status">正在加载巡检任务…</p>
              </div>
            ) : dayGroups.length === 0 ? (
              <div className="ins-empty-box">
                <span className="ins-empty-ic"><RadarChartOutlined /></span>
                <h3>{search || sourceFilter !== 'all' || statusTab !== 'all' ? '没有匹配的巡检任务' : '从一次巡检开始'}</h3>
                <p>
                  {search || sourceFilter !== 'all' || statusTab !== 'all'
                    ? '调整筛选条件或清空搜索关键词后重试。'
                    : '连接设备发起在线采集，或导入离线采集文件进行分析。'}
                </p>
                {search || sourceFilter !== 'all' || statusTab !== 'all' ? (
                  <button
                    type="button"
                    className="ins-btn"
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
                  <button type="button" className="ins-pri-btn" onClick={onNewPatrol}>
                    <PlusOutlined /> 创建首次巡检
                  </button>
                ) : null}
              </div>
            ) : (
              dayGroups.map((group) => (
                <div
                  key={group.dateKey}
                  className={`ins-day-grp${group.isToday ? ' is-today' : ''}`}
                >
                  <div className="ins-da">
                    <b className="ins-num">{group.dayNum}</b>
                    <span className="wd">
                      {group.weekday || '未记录'}
                      {group.isToday && <em>今天</em>}
                      {group.isYesterday && <span className="yest">· 昨天</span>}
                      {!group.isToday && !group.isYesterday && group.monthLabel && (
                        <span className="yest">· {group.monthLabel}</span>
                      )}
                    </span>
                    <span className="sub ins-num">
                      {group.items.length} 项
                      {group.anomCount > 0 ? <> · <i>{group.anomCount} 异常</i></> : null}
                    </span>
                  </div>

                  <div className="ins-drows">
                    {group.items.map((row) => {
                      const parts = toBjParts(row.time)
                      const isSel = selected?.key === row.key
                      const pct = row.deviceCount > 0
                        ? Math.round((row.doneDevices / row.deviceCount) * 100)
                        : 0
                      const normalEst = Math.max(0, row.deviceCount - row.failedDevices - row.skippedDevices)
                      const covPct = row.deviceCount > 0
                        ? Math.round(((row.deviceCount - row.skippedDevices) / row.deviceCount) * 100)
                        : null

                      return (
                        <button
                          key={row.key}
                          type="button"
                          className={`ins-row${isSel ? ' is-sel' : ''}`}
                          aria-pressed={isSel}
                          onClick={() => setSelectedKey(row.key)}
                          onDoubleClick={() => openTask(row)}
                        >
                          <span className="tm ins-num">
                            {parts ? `${parts.hh}:${parts.mm}` : '—'}
                          </span>

                          <span className="rid">
                            <span className="top">
                              <b title={row.name}>{row.name}</b>
                              <span className="src">{row.sourceLabel}</span>
                            </span>
                            <span className="sub">{row.metaSub}</span>
                          </span>

                          <span className="res">
                            {row.statusKind === 'active' ? (
                              <>
                                <span className="res-top">
                                  <span className="eacc ins-num">
                                    {row.deviceCount > 0 ? `${row.doneDevices} / ${row.deviceCount}` : '执行中'}
                                  </span>
                                  <span>{row.deviceCount > 0 ? '台已采集' : '正在处理'}</span>
                                </span>
                                <span className="ins-pbar">
                                  <i style={{ width: `${Math.max(8, pct)}%` }} />
                                </span>
                              </>
                            ) : row.statusKind === 'abnormal' ? (
                              <>
                                <span className="res-top">
                                  <span className="ebad">
                                    {row.failedDevices > 0 ? `${row.failedDevices} 台异常` : '存在异常'}
                                  </span>
                                  {normalEst > 0 && <span>· {normalEst} 正常</span>}
                                </span>
                                <span className="res-sub ins-num">
                                  {covPct != null ? `覆盖 ${covPct}%` : row.note}
                                  {row.skippedDevices > 0 ? ` · ${row.skippedDevices} 未覆盖` : ''}
                                </span>
                              </>
                            ) : row.statusKind === 'attention' ? (
                              <>
                                <span className="res-top"><span>{row.note}</span></span>
                                <span className="res-sub">等待确认后执行</span>
                              </>
                            ) : (
                              <>
                                <span className="res-top">
                                  <b className="ins-num">
                                    {row.deviceCount > 0 ? `${normalEst} / ${row.deviceCount}` : '已完成'}
                                  </b>
                                  {row.deviceCount > 0 && <span>设备已采集</span>}
                                </span>
                                <span className="res-sub ins-num">
                                  {covPct != null ? `覆盖 ${covPct}%` : row.note}
                                  {row.skippedDevices > 0 ? ` · ${row.skippedDevices} 未覆盖` : ''}
                                </span>
                              </>
                            )}
                          </span>

                          <span className={`ins-st is-${row.statusKind}`}>
                            <i className={`ins-dt is-${row.statusKind}`} />
                            {row.statusLabel}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                </div>
              ))
            )}
          </div>

          <div className="ins-lfoot">
            <span>共 {filteredRows.length} 项任务 · 双击行可直接打开结果</span>
            <span>执行完成不等于设备健康，请结合覆盖范围与异常证据判断</span>
          </div>
        </section>

        {/* 右侧：356px 纯白通透「巡检凭单」 */}
        <aside className="ins-panel ins-dossier" aria-label={selected ? '巡检凭单' : '巡检指引'}>
          {selected && dossier ? (
            <>
              <div className="ins-dh">
                <div className="ins-dh-top">
                  <span className={`ins-dh-st is-${dossier.hasRealAnomaly ? 'abnormal' : selected.statusKind}`}>
                    <i className={`ins-dt is-${dossier.hasRealAnomaly ? 'abnormal' : selected.statusKind}`} />
                    {dossier.hasRealAnomaly ? '存在异常' : selected.statusLabel}
                  </span>
                  <span className="ins-dh-id ins-num">
                    {selected.sourceLabel} · #{shortTaskCode(selected.id)}
                  </span>
                </div>
                <h2 title={selected.name}>{selected.name}</h2>
                <div className="ins-dh-main">
                  <span className="ins-dh-tm ins-num">
                    {selectedParts ? `${selectedParts.hh}:${selectedParts.mm}` : '—'}
                  </span>
                  <div className="ins-dh-sub">
                    <strong>
                      {selectedParts?.dateKey === todayKey
                        ? '今天'
                        : selectedParts
                          ? `${selectedParts.m} 月 ${selectedParts.d} 日`
                          : '时间未记录'}
                    </strong>
                    <span>
                      {selectedParts ? `${selectedParts.m} 月 ${selectedParts.d} 日 · ${selectedParts.weekday}` : ''}
                      {selected.durationMs != null ? ` · ${fmtCompactDuration(selected.durationMs)}` : ''}
                    </span>
                  </div>
                  <div className="ins-ring" title={dossier.coveragePct != null ? `覆盖 ${dossier.coveragePct}%` : '暂无覆盖数据'}>
                    <svg width="54" height="54" viewBox="0 0 54 54">
                      <circle cx="27" cy="27" r="23" fill="none" stroke="var(--ins-hair)" strokeWidth="2.8" />
                      {dossier.coveragePct != null && (
                        <circle
                          cx="27"
                          cy="27"
                          r="23"
                          fill="none"
                          stroke="var(--ins-ink)"
                          strokeWidth="2.8"
                          strokeLinecap="round"
                          strokeDasharray={`${(2 * Math.PI * 23 * dossier.coveragePct) / 100} ${2 * Math.PI * 23}`}
                        />
                      )}
                    </svg>
                    <div>
                      <b className="ins-num">{dossier.coveragePct != null ? `${dossier.coveragePct}%` : '—'}</b>
                      <small>{selected.statusKind === 'active' ? '进度' : '覆盖'}</small>
                    </div>
                  </div>
                </div>
              </div>

              {/* 三格轻字重读数 */}
              <div className="ins-k3">
                <div><b className="ins-num">{dossier.normalDevices}</b><span>正常设备</span></div>
                <div className={dossier.abnormalDevices > 0 ? 'is-bad' : ''}>
                  <b className="ins-num">{dossier.abnormalDevices}</b><span>异常设备</span>
                </div>
                <div><b className="ins-num">{dossier.totalDevices}</b><span>巡检范围</span></div>
              </div>

              {/* 中间可滚动明细区 */}
              <div className="ins-dbody">
                {/* 设备结论区：三档自适应（<=24 8列矩阵 / 25-80 16列微点阵 / >80 三段比例条） */}
                {dossier.totalDevices > 0 && (
                  <div className="ins-blk">
                    <div className="ins-sec">
                      <span>设备结论 · <b className="ins-num">{dossier.totalDevices}</b> 台</span>
                      <span className="ins-num">
                        {dossier.uncoveredDevices > 0 ? `${dossier.uncoveredDevices} 未覆盖` : '全部覆盖'}
                      </span>
                    </div>

                    {dossier.totalDevices <= 24 ? (
                      <div className="ins-dgrid">
                        {Array.from({ length: dossier.normalDevices }).map((_, i) => (
                          <span key={`ok-${i}`} className="ins-dcell" title="正常" />
                        ))}
                        {Array.from({ length: dossier.abnormalDevices }).map((_, i) => (
                          <span key={`bad-${i}`} className="ins-dcell is-bad" title="异常" />
                        ))}
                        {Array.from({ length: dossier.uncoveredDevices }).map((_, i) => (
                          <span key={`sk-${i}`} className="ins-dcell is-skip" title="未覆盖" />
                        ))}
                      </div>
                    ) : dossier.totalDevices <= 80 ? (
                      <div className="ins-dgrid is-dense">
                        {Array.from({ length: dossier.normalDevices }).map((_, i) => (
                          <span key={`ok-${i}`} className="ins-dcell" title="正常" />
                        ))}
                        {Array.from({ length: dossier.abnormalDevices }).map((_, i) => (
                          <span key={`bad-${i}`} className="ins-dcell is-bad" title="异常" />
                        ))}
                        {Array.from({ length: dossier.uncoveredDevices }).map((_, i) => (
                          <span key={`sk-${i}`} className="ins-dcell is-skip" title="未覆盖" />
                        ))}
                      </div>
                    ) : (
                      <div className="ins-prop-wrap">
                        <div className="ins-prop-bar">
                          {dossier.normalDevices > 0 && (
                            <i className="is-ok" style={{ flex: dossier.normalDevices }} />
                          )}
                          {dossier.abnormalDevices > 0 && (
                            <i className="is-bad" style={{ flex: dossier.abnormalDevices }} />
                          )}
                          {dossier.uncoveredDevices > 0 && (
                            <i className="is-skip" style={{ flex: dossier.uncoveredDevices }} />
                          )}
                        </div>
                        <div className="ins-prop-note ins-num">
                          <span>{dossier.normalDevices} 正常</span>
                          {dossier.abnormalDevices > 0 && <b className="is-bad">{dossier.abnormalDevices} 异常</b>}
                          {dossier.uncoveredDevices > 0 && <span>{dossier.uncoveredDevices} 未覆盖</span>}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* 元数据 kv */}
                <div className="ins-blk">
                  <div className="ins-kv">
                    <span>数据来源</span>
                    <em>{selected.source === 'online' ? '在线设备采集' : '离线采集文件'}</em>
                    <span>巡检范围</span>
                    <em>{selected.scopeText}</em>
                    {dossier.coverageDetailText && (
                      <>
                        <span>覆盖情况</span>
                        <em>{dossier.coverageDetailText}</em>
                      </>
                    )}
                    <span>任务编号</span>
                    <em className="ins-num ins-muted-id" title={selected.id}>{compactTaskId(selected.id)}</em>
                  </div>
                </div>

                {/* 异常项摘要区（<=3 台按设备 / >3 台按问题聚合 TOP 3） */}
                <div className="ins-blk is-last">
                  <div className="ins-sec">
                    <span>异常项摘要</span>
                    {dossier.isDetailLoading ? (
                      <span className="ins-sec-muted">读取中…</span>
                    ) : dossier.anomalySummary.totalItems > 0 ? (
                      <span className="ins-sec-bad">共 {dossier.anomalySummary.totalItems} 项异常</span>
                    ) : (
                      <span className="ins-sec-muted">
                        {selected.statusKind === 'active'
                          ? '执行中'
                          : selected.statusKind === 'attention'
                            ? '待处理'
                            : '0 项异常'}
                      </span>
                    )}
                  </div>

                  {dossier.isDetailLoading ? (
                    <div className="ins-anom-empty">正在汇总检查项结论…</div>
                  ) : dossier.anomalySummary.totalItems > 0 ? (
                    <div className="ins-anoms">
                      {dossier.anomalySummary.mode === 'device'
                        ? dossier.anomalySummary.byDevice.map((g) => (
                          <div key={g.device} className="ins-anom">
                            <div className="ah">
                              <b>{g.device}</b>
                              <code className="ins-num">{g.count} 项异常</code>
                            </div>
                            <p>{g.descriptions.join('；')}</p>
                          </div>
                        ))
                        : dossier.anomalySummary.byType.map((g) => (
                          <div key={g.typeLabel} className="ins-anom">
                            <div className="ah">
                              <b>{g.typeLabel}</b>
                              <code className="ins-num">{g.deviceCount} 台</code>
                            </div>
                            <p>
                              {g.sampleDevices.join('、')}
                              {g.deviceCount > g.sampleDevices.length ? ` 等 ${g.deviceCount} 台设备` : ''}
                              （共 {g.itemCount} 项）
                            </p>
                          </div>
                        ))}
                      {dossier.anomalySummary.restItems > 0 && (
                        <button
                          type="button"
                          className="ins-anom-more"
                          onClick={() => openTask(selected)}
                        >
                          其余 {dossier.anomalySummary.restItems} 项异常 → 在巡检结果中查看全部
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="ins-anom-empty">
                      {selected.statusKind === 'completed'
                        ? '已评估检查项未发现异常；请结合覆盖范围与原始证据复核。'
                        : selected.note}
                    </div>
                  )}
                </div>
              </div>

              {/* 固定吸底操作区 */}
              <div className="ins-dft">
                <div className="ins-acts">
                  {dossier.canExportReport && (
                    <button
                      type="button"
                      className="ins-btn"
                      disabled={exportingId === selected.id}
                      onClick={() => void exportWordReport(selected)}
                    >
                      {exportingId === selected.id ? '导出中…' : '导出 Word 报告'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="ins-btn is-pri"
                    onClick={() => openTask(selected)}
                  >
                    {selected.statusKind === 'completed' || selected.statusKind === 'abnormal'
                      ? '打开巡检结果 →'
                      : selected.statusKind === 'active'
                        ? '查看执行进度 →'
                        : '继续处理 →'}
                  </button>
                </div>
                {dossier.canExportReport && (
                  <button
                    type="button"
                    className="ins-ft-link"
                    onClick={() => openTask(selected)}
                  >
                    核对原始回包与覆盖证据 →
                  </button>
                )}
              </div>
            </>
          ) : (
            <div className="ins-empty-box" style={{ margin: 'auto' }}>
              <h3>{embedded ? '暂无选中的任务' : '选择一条巡检任务'}</h3>
              <p>点击左侧任意任务查看覆盖范围、设备结论与异常摘要。</p>
            </div>
          )}
        </aside>
      </div>
    </section>
  )
}
