import React, { useMemo, useState } from 'react'
import {
  Alert,
  Button,
  Collapse,
  DatePicker,
  Drawer,
  Empty,
  Input,
  Select,
  Space,
  Spin,
  Table,
  Tabs,
  Tag,
  Tooltip,
  message,
} from 'antd'
import {
  CopyOutlined,
  DownloadOutlined,
  EyeOutlined,
  ReloadOutlined,
  UndoOutlined,
} from '@ant-design/icons'
import dayjs, { type Dayjs } from 'dayjs'
import { useQuery } from 'react-query'
import SystemLayout from '../components/system/SystemLayout'
import {
  systemApi,
  systemError,
  type AiLogDetailResponse,
  type AiLogItem,
  type AiLogQueryParams,
} from '../components/system/api'
import './SystemAiLogsPage.css'

const { RangePicker } = DatePicker

const STATUS_META: Record<string, { label: string; tone: string }> = {
  completed: { label: '已完成', tone: 'ailog-pill-ok' },
  failed: { label: '失败', tone: 'ailog-pill-bad' },
  interrupted: { label: '已中断', tone: 'ailog-pill-bad' },
  cancelled: { label: '已取消', tone: 'ailog-pill-warn' },
  running: { label: '运行中', tone: 'ailog-pill-running' },
  cancel_requested: { label: '停止中', tone: 'ailog-pill-warn' },
}

const EFFORT_LABEL: Record<string, string> = {
  off: '思考关',
  low: '低思考',
  high: '高思考',
  max: '最高思考',
}

const TIMING_SERIES: Array<{ key: string; label: string; color: string }> = [
  { key: 'setup', label: '会话准备', color: '#8ea4bf' },
  { key: 'authorization', label: '权限核验', color: '#6b91c9' },
  { key: 'model', label: '模型推理', color: '#1667cb' },
  { key: 'tools', label: '工具执行', color: '#4e8a63' },
  { key: 'citation_validation', label: '引用校验', color: '#c48332' },
]

function formatTime(iso?: string | null): string {
  if (!iso) return '-'
  const d = dayjs(iso)
  return d.isValid() ? d.format('YYYY-MM-DD HH:mm:ss') : iso
}

function formatDuration(ms?: number | null): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '-'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const sec = ms / 1000
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`
  const min = Math.floor(sec / 60)
  const rem = Math.round(sec % 60)
  return `${min}m ${rem}s`
}

function formatTokens(n?: number | null): string {
  if (!n) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 10_000) return `${(n / 1000).toFixed(1)}k`
  return n.toLocaleString()
}

function StatusPill({ status }: { status: string }) {
  const meta = STATUS_META[status] || { label: status, tone: 'ailog-pill-muted' }
  return <span className={`ailog-pill ${meta.tone}`}>{meta.label}</span>
}

function TimingBreakdown({ timings }: { timings?: Record<string, number> }) {
  if (!timings) return null
  const entries = TIMING_SERIES
    .map(item => ({ ...item, ms: Math.max(0, Number(timings[item.key] || 0)) }))
    .filter(item => item.ms > 0)
  const total = entries.reduce((sum, item) => sum + item.ms, 0)
  if (!entries.length || total <= 0) return null

  return (
    <div className="ailog-timing-box">
      <div className="ailog-timing-head">
        <span>阶段耗时拆解</span>
        <span className="ailog-mono">累计采样 {formatDuration(total)}</span>
      </div>
      <div className="ailog-timing-bar" aria-label="阶段耗时占比条">
        {entries.map(item => (
          <Tooltip key={item.key} title={`${item.label}：${formatDuration(item.ms)} (${((item.ms / total) * 100).toFixed(1)}%)`}>
            <div style={{ width: `${Math.max(1.5, (item.ms / total) * 100)}%`, background: item.color }} />
          </Tooltip>
        ))}
      </div>
      <div className="ailog-timing-legend">
        {entries.map(item => (
          <span key={item.key}>
            <span className="ailog-timing-dot" style={{ background: item.color }} />
            {item.label} <strong className="ailog-mono">{formatDuration(item.ms)}</strong>
          </span>
        ))}
      </div>
    </div>
  )
}

function LogDetailBody({ detail }: { detail: AiLogDetailResponse }) {
  const s = detail.summary
  const steps = detail.timeline?.steps || []
  const requests = detail.requests || []
  const progSteps = detail.progress?.steps || []
  const todos = detail.progress?.todos || []

  return (
    <>
      <div className="ailog-fact-grid">
        <div className="ailog-fact-card">
          <div className="ailog-fact-label">发起用户与时间</div>
          <div className="ailog-fact-value">{s.username}</div>
          <div className="ailog-fact-sub ailog-mono">{formatTime(s.created_at)}</div>
        </div>
        <div className="ailog-fact-card">
          <div className="ailog-fact-label">模型与思考</div>
          <div className="ailog-fact-value ailog-mono">{s.model || '-'}</div>
          <div className="ailog-fact-sub">
            {s.reasoning_effort ? (EFFORT_LABEL[s.reasoning_effort] || s.reasoning_effort) : '默认'}
            {s.model_finish_reason ? ` · finish: ${s.model_finish_reason}` : ''}
          </div>
        </div>
        <div className="ailog-fact-card">
          <div className="ailog-fact-label">执行规模</div>
          <div className="ailog-fact-value ailog-mono">
            {formatDuration(s.elapsed_ms)} · {s.model_rounds} 轮
          </div>
          <div className="ailog-fact-sub ailog-mono">
            工具 {s.tool_calls} 次 · 鉴权 {s.authorization_checks} 次
          </div>
        </div>
        <div className="ailog-fact-card">
          <div className="ailog-fact-label">Token 消耗</div>
          <div className="ailog-fact-value ailog-mono">{formatTokens(s.total_tokens)}</div>
          <div className="ailog-fact-sub ailog-mono">
            入 {formatTokens(s.prompt_tokens)} / 出 {formatTokens(s.completion_tokens)}
          </div>
        </div>
      </div>

      {s.error_code && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          message={`异常结束（${s.error_code}）`}
          description={s.status_message || '运行未正常完成，请结合下方轨迹与模型请求定位根因。'}
        />
      )}

      <TimingBreakdown timings={s.timings_ms} />

      <Tabs
        defaultActiveKey="timeline"
        items={[
          {
            key: 'timeline',
            label: `执行轨迹 (${steps.length} 步)`,
            children: (
              <div>
                {detail.question && (
                  <div className="ailog-qa-box">
                    <div className="ailog-qa-label">用户提问</div>
                    <p className="ailog-qa-text">{detail.question}</p>
                  </div>
                )}

                {steps.length === 0 ? (
                  <Empty
                    description={
                      s.has_trace
                        ? '本次运行未产生工具调用或中间步骤'
                        : '本次运行无磁盘轨迹文件（可能已清理或为早期记录，可在「运行进度」查看摘要）'
                    }
                  />
                ) : (
                  <div className="ailog-step-list">
                    {steps.map((step, idx) => (
                      <div className="ailog-step-card" key={`${step.step ?? idx}-${idx}`}>
                        <div className="ailog-step-head">
                          <span>
                            <strong>第 {step.step ?? idx + 1} 步</strong>
                            {step.calls.length > 0 && ` · ${step.calls.length} 次工具调用`}
                          </span>
                          <span className="ailog-mono">+{step.at.toFixed(1)}s</span>
                        </div>
                        <div className="ailog-step-body">
                          {step.reasoning && (
                            <details className="ailog-reasoning-details">
                              <summary>思考推理（{step.reasoning.length} 字，点击展开）</summary>
                              <pre className="ailog-reasoning-pre">{step.reasoning}</pre>
                            </details>
                          )}
                          {step.said && <div className="ailog-said">{step.said}</div>}
                          {step.calls.map((call, cIdx) => {
                            const isSubmit = call.tool === 'submit_answer'
                            const isErr = call.ok === false
                            return (
                              <div
                                key={call.id || `${idx}-${cIdx}`}
                                className={`ailog-call-item${isErr ? ' is-error' : ''}`}
                              >
                                <div className="ailog-call-head">
                                  <span className="ailog-call-name ailog-mono">
                                    {isSubmit ? 'submit_answer（答案引用校验）' : call.tool}
                                  </span>
                                  <span
                                    className={`ailog-pill ${
                                      call.ok === true
                                        ? 'ailog-pill-ok'
                                        : isErr
                                          ? 'ailog-pill-bad'
                                          : 'ailog-pill-muted'
                                    }`}
                                  >
                                    {call.ok === true ? '成功' : isErr ? '失败' : '无结果'}
                                  </span>
                                </div>
                                {call.arguments !== null && call.arguments !== undefined && (
                                  <details className="ailog-reasoning-details">
                                    <summary>调用入参</summary>
                                    <pre className="ailog-code-block ailog-mono">
                                      {typeof call.arguments === 'string'
                                        ? call.arguments
                                        : JSON.stringify(call.arguments, null, 2)}
                                    </pre>
                                  </details>
                                )}
                                {call.result && (
                                  <pre className="ailog-code-block">{call.result}</pre>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {detail.answer && (
                  <div className="ailog-qa-box is-answer">
                    <div className="ailog-qa-label">最终发布答案</div>
                    <p className="ailog-qa-text">{detail.answer}</p>
                  </div>
                )}
              </div>
            ),
          },
          {
            key: 'requests',
            label: `模型请求 (${requests.length} 轮)`,
            children:
              requests.length === 0 ? (
                <Empty description="本次运行无落盘的模型原始请求日志" />
              ) : (
                <Collapse
                  accordion={false}
                  defaultActiveKey={[String(requests[0]?.round ?? 0)]}
                  items={requests.map((req, rIdx) => {
                    const key = String(req.round ?? rIdx)
                    const pTok = req.usage?.prompt_tokens ?? 0
                    const cTok = req.usage?.completion_tokens ?? 0
                    return {
                      key,
                      label: (
                        <Space wrap size={10}>
                          <strong className="ailog-mono">第 {req.round ?? rIdx + 1} 轮</strong>
                          <span className="ailog-mono" style={{ color: '#5e6e83', fontSize: 12 }}>
                            {formatTime(req.at)}
                          </span>
                          {req.seconds !== null && (
                            <Tag className="ailog-mono">{req.seconds}s</Tag>
                          )}
                          <Tag className="ailog-mono">
                            入 {formatTokens(pTok)} / 出 {formatTokens(cTok)}
                          </Tag>
                          {req.finish_reason && <Tag>{req.finish_reason}</Tag>}
                          {req.error && <Tag color="red">{req.error}</Tag>}
                        </Space>
                      ),
                      children: (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                          <div>
                            <div className="ailog-qa-label">请求参数与工具集</div>
                            <pre className="ailog-code-block ailog-mono">
                              {JSON.stringify(req.settings, null, 2)}
                            </pre>
                            <div style={{ marginTop: 6, fontSize: 12, color: '#5e6e83' }}>
                              本轮开放工具：<strong>{req.tool_count}</strong> 个
                              {req.tools_changed ? (
                                <details className="ailog-reasoning-details" style={{ marginTop: 4 }}>
                                  <summary>查看工具清单</summary>
                                  <pre className="ailog-code-block ailog-mono">
                                    {req.tool_names.join('\n')}
                                  </pre>
                                </details>
                              ) : (
                                '（同上一轮）'
                              )}
                            </div>
                          </div>

                          <div>
                            <div className="ailog-qa-label">
                              System Prompt（{req.system_chars} 字）
                            </div>
                            {req.system_prompt !== null ? (
                              <details className="ailog-reasoning-details">
                                <summary>展开首轮完整 System Prompt</summary>
                                <pre className="ailog-code-block">{req.system_prompt}</pre>
                              </details>
                            ) : req.system_diff && req.system_diff.length > 0 ? (
                              <div className="ailog-diff-box ailog-mono">
                                {req.system_diff.map((line, dIdx) => (
                                  <div
                                    key={dIdx}
                                    className={line.startsWith('+') ? 'ailog-diff-add' : 'ailog-diff-del'}
                                  >
                                    {line}
                                  </div>
                                ))}
                              </div>
                            ) : (
                              <span style={{ fontSize: 12, color: '#6b7c93' }}>与上一轮完全一致</span>
                            )}
                          </div>

                          <div>
                            <div className="ailog-qa-label">
                              消息增量（共 {req.total_messages} 条 · 本轮
                              {req.history_rewritten ? '历史被压缩/重写，全量展示' : `新增 ${req.new_messages.length} 条`}）
                            </div>
                            <div className="ailog-msg-list">
                              {req.new_messages.map((msg, mIdx) => (
                                <div className="ailog-msg-card" key={mIdx}>
                                  <div className="ailog-msg-head">
                                    <Tag>{msg.role}</Tag>
                                    <span className="ailog-mono" style={{ color: '#6b7c93' }}>
                                      {msg.total_chars} 字{msg.truncated ? '（已截断前 4000 字）' : ''}
                                    </span>
                                  </div>
                                  {msg.reasoning && (
                                    <details className="ailog-reasoning-details" style={{ marginBottom: 6 }}>
                                      <summary>reasoning_content（{msg.reasoning_chars} 字）</summary>
                                      <pre className="ailog-code-block">{msg.reasoning}</pre>
                                    </details>
                                  )}
                                  {msg.content && (
                                    <pre className="ailog-code-block">{msg.content}</pre>
                                  )}
                                  {msg.tool_calls && msg.tool_calls.length > 0 && (
                                    <pre className="ailog-code-block ailog-mono">
                                      {msg.tool_calls
                                        .map(tc => `→ ${tc.name}(${tc.arguments})`)
                                        .join('\n')}
                                    </pre>
                                  )}
                                </div>
                              ))}
                            </div>
                          </div>
                        </div>
                      ),
                    }
                  })}
                />
              ),
          },
          {
            key: 'progress',
            label: `进度与诊断 (${progSteps.length})`,
            children: (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                {todos.length > 0 && (
                  <div>
                    <div className="ailog-qa-label">排查清单（Todo）</div>
                    <ul style={{ margin: 0, paddingLeft: 18 }}>
                      {todos.map((item, idx) => (
                        <li key={idx} style={{ marginBottom: 4 }}>
                          <Tag>{item.status}</Tag> {item.content}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {progSteps.length > 0 && (
                  <Table
                    rowKey="id"
                    size="small"
                    pagination={false}
                    dataSource={progSteps}
                    columns={[
                      {
                        title: '步骤',
                        dataIndex: 'label',
                        render: (val, row) => (
                          <span>
                            <strong>{val}</strong>
                            {row.subagent && <Tag style={{ marginLeft: 6 }}>子代理</Tag>}
                            {row.detail && (
                              <div style={{ fontSize: 12, color: '#6b7c93' }}>{row.detail}</div>
                            )}
                          </span>
                        ),
                      },
                      {
                        title: '状态',
                        dataIndex: 'status',
                        width: 90,
                        render: (st: string) => <StatusPill status={st} />,
                      },
                      {
                        title: '结果摘要',
                        dataIndex: 'summary',
                        render: (val?: string) => val || '-',
                      },
                    ]}
                  />
                )}
                <details className="ailog-reasoning-details">
                  <summary>查看完整原始诊断 JSON</summary>
                  <pre className="ailog-code-block ailog-mono">
                    {JSON.stringify(detail.progress, null, 2)}
                  </pre>
                </details>
              </div>
            ),
          },
        ]}
      />
    </>
  )
}

export default function SystemAiLogsPage() {
  const [userId, setUserId] = useState<string | undefined>(undefined)
  const [dateRange, setDateRange] = useState<[Dayjs, Dayjs] | null>(() => [
    dayjs().subtract(6, 'day'),
    dayjs(),
  ])
  const [status, setStatus] = useState<string | undefined>(undefined)
  const [model, setModel] = useState<string | undefined>(undefined)
  const [searchInput, setSearchInput] = useState('')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)

  const queryParams = useMemo<AiLogQueryParams>(() => ({
    user_id: userId,
    date_from: dateRange?.[0]?.format('YYYY-MM-DD'),
    date_to: dateRange?.[1]?.format('YYYY-MM-DD'),
    status,
    model,
    search: search || undefined,
    page,
    page_size: pageSize,
  }), [userId, dateRange, status, model, search, page, pageSize])

  const usersDirectory = useQuery(
    ['system-ai-logs-users'],
    () => systemApi.directory({ kind: 'user', page: 1, page_size: 100 }),
    { refetchOnWindowFocus: false },
  )

  const logsQuery = useQuery(
    ['system-ai-logs', queryParams],
    () => systemApi.aiLogs(queryParams),
    { refetchOnWindowFocus: false, keepPreviousData: true },
  )

  const detailQuery = useQuery(
    ['system-ai-log-detail', selectedRunId],
    () => systemApi.aiLogDetail(selectedRunId!),
    { enabled: !!selectedRunId, refetchOnWindowFocus: false },
  )

  const userOptions = useMemo(() => {
    const map = new Map<string, string>()
    for (const u of usersDirectory.data?.items || []) {
      map.set(String(u.id), u.name)
    }
    for (const u of logsQuery.data?.summary.users || []) {
      if (!map.has(u.id)) map.set(u.id, u.username)
    }
    return Array.from(map.entries())
      .map(([id, name]) => ({ value: id, label: `${name} (#${id})` }))
      .sort((a, b) => a.label.localeCompare(b.label))
  }, [usersDirectory.data, logsQuery.data])

  const modelOptions = useMemo(() => {
    const set = new Set<string>(logsQuery.data?.summary.models || [])
    if (model) set.add(model)
    return Array.from(set).sort().map(m => ({ value: m, label: m }))
  }, [logsQuery.data, model])

  const summary = logsQuery.data?.summary

  const resetFilters = () => {
    setUserId(undefined)
    setDateRange([dayjs().subtract(6, 'day'), dayjs()])
    setStatus(undefined)
    setModel(undefined)
    setSearchInput('')
    setSearch('')
    setPage(1)
  }

  const handleExport = async (runId: string) => {
    setExporting(true)
    try {
      const blob = await systemApi.exportAiLog(runId)
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `ai-log-${runId}.json`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
      message.success('已导出脱敏排障日志')
    } catch (e) {
      message.error(systemError(e))
    } finally {
      setExporting(false)
    }
  }

  const copyRunId = (runId: string) => {
    navigator.clipboard?.writeText(runId).then(
      () => message.success('已复制运行编号'),
      () => message.info(runId),
    )
  }

  const rangePresets: Array<{ label: string; value: [Dayjs, Dayjs] }> = [
    { label: '今日', value: [dayjs(), dayjs()] },
    { label: '近 7 天', value: [dayjs().subtract(6, 'day'), dayjs()] },
    { label: '近 30 天', value: [dayjs().subtract(29, 'day'), dayjs()] },
    { label: '本月', value: [dayjs().startOf('month'), dayjs()] },
  ]

  return (
    <SystemLayout
      title="AI 会话日志"
      subtitle="按用户、日期与模型检索 AI 助手每轮执行轨迹、工具调用、逐轮模型请求及 Token 消耗（敏感凭据已自动脱敏）。"
      toolbar={
        <div className="ailog-filters-wrap">
          <Select
            aria-label="按用户筛选"
            placeholder="全部用户"
            allowClear
            showSearch
            optionFilterProp="label"
            style={{ width: 170 }}
            value={userId}
            options={userOptions}
            onChange={val => { setUserId(val); setPage(1) }}
          />
          <RangePicker
            aria-label="按日期筛选"
            allowClear
            presets={rangePresets}
            value={dateRange}
            onChange={val => {
              setDateRange(val && val[0] && val[1] ? [val[0], val[1]] : null)
              setPage(1)
            }}
          />
          <Select
            aria-label="按状态筛选"
            placeholder="全部状态"
            allowClear
            style={{ width: 120 }}
            value={status}
            onChange={val => { setStatus(val); setPage(1) }}
            options={[
              { value: 'completed', label: '已完成' },
              { value: 'failed', label: '失败' },
              { value: 'running', label: '运行中' },
              { value: 'cancelled', label: '已取消' },
              { value: 'interrupted', label: '已中断' },
            ]}
          />
          <Select
            aria-label="按模型筛选"
            placeholder="全部模型"
            allowClear
            style={{ width: 180 }}
            value={model}
            options={modelOptions}
            onChange={val => { setModel(val); setPage(1) }}
          />
          <Input.Search
            className="ailog-search"
            aria-label="搜索会话或运行编号"
            placeholder="搜会话标题 / Run ID / 错误码"
            allowClear
            value={searchInput}
            onChange={e => {
              setSearchInput(e.target.value)
              if (!e.target.value) { setSearch(''); setPage(1) }
            }}
            onSearch={val => { setSearch(val.trim()); setPage(1) }}
          />
          <Button icon={<UndoOutlined />} onClick={resetFilters}>重置</Button>
          <Button icon={<ReloadOutlined />} loading={logsQuery.isFetching} onClick={() => logsQuery.refetch()}>
            刷新
          </Button>
        </div>
      }
    >
      <div className="ailog-kpi-strip" aria-label="AI 会话运行统计">
        <div className="ailog-kpi-cell">
          <div className="ailog-kpi-label">筛选命中运行</div>
          <div className="ailog-kpi-value ailog-mono">{summary?.total_runs ?? 0}</div>
          <div className="ailog-kpi-sub">
            已完成 {summary?.completed_runs ?? 0} · 运行中 {summary?.active_runs ?? 0}
          </div>
        </div>
        <div className="ailog-kpi-cell">
          <div className="ailog-kpi-label">完成率</div>
          <div className="ailog-kpi-value ailog-mono">
            {summary ? `${summary.success_rate.toFixed(1)}%` : '0.0%'}
          </div>
          <div className="ailog-kpi-sub">
            失败/中断 {summary?.failed_runs ?? 0} · 取消 {summary?.cancelled_runs ?? 0}
          </div>
        </div>
        <div className="ailog-kpi-cell">
          <div className="ailog-kpi-label">累计 Token</div>
          <div className="ailog-kpi-value ailog-mono">{formatTokens(summary?.total_tokens)}</div>
          <div className="ailog-kpi-sub ailog-mono">
            输入 {formatTokens(summary?.prompt_tokens)} · 输出 {formatTokens(summary?.completion_tokens)}
          </div>
        </div>
        <div className="ailog-kpi-cell">
          <div className="ailog-kpi-label">平均耗时</div>
          <div className="ailog-kpi-value ailog-mono">{formatDuration(summary?.avg_elapsed_ms)}</div>
          <div className="ailog-kpi-sub ailog-mono">
            平均工具调用 {summary?.avg_tool_calls ?? 0} 次/轮
          </div>
        </div>
      </div>

      {logsQuery.isError ? (
        <Alert
          type="error"
          showIcon
          message="AI 会话日志加载失败"
          description={systemError(logsQuery.error)}
          action={<Button onClick={() => logsQuery.refetch()}>重试</Button>}
        />
      ) : (
        <Table<AiLogItem>
          rowKey="run_id"
          loading={logsQuery.isLoading}
          dataSource={logsQuery.data?.items || []}
          scroll={{ x: 980 }}
          rowClassName={() => 'ailog-row-clickable'}
          onRow={record => ({ onClick: () => setSelectedRunId(record.run_id) })}
          locale={{ emptyText: <Empty description="当前筛选条件下暂无 AI 会话日志" /> }}
          pagination={{
            current: page,
            pageSize,
            total: logsQuery.data?.total || 0,
            showSizeChanger: true,
            pageSizeOptions: ['20', '50', '100'],
            showTotal: total => `共 ${total} 条运行记录`,
            onChange: (nextPage, nextSize) => {
              setPage(nextPage)
              setPageSize(nextSize)
            },
          }}
          columns={[
            {
              title: '发起时间',
              dataIndex: 'created_at',
              width: 170,
              render: (val: string | null) => (
                <span className="ailog-mono" style={{ fontSize: 12 }}>
                  {formatTime(val)}
                </span>
              ),
            },
            {
              title: '用户',
              dataIndex: 'username',
              width: 130,
              render: (name: string, row) => (
                <div className="ailog-user-cell">
                  <span className="ailog-user-name">{name}</span>
                  <span className="ailog-user-id ailog-mono">#{row.owner_id}</span>
                </div>
              ),
            },
            {
              title: '会话与运行编号',
              dataIndex: 'conversation_title',
              render: (title: string, row) => (
                <div className="ailog-title-cell">
                  <Tooltip title={title}>
                    <span className="ailog-title-main">{title}</span>
                  </Tooltip>
                  <div className="ailog-title-meta ailog-mono">
                    <span>run:{row.run_id.slice(0, 12)}</span>
                    {row.has_trace && <span>· 轨迹</span>}
                    {row.has_requests && <span>· 报文</span>}
                  </div>
                </div>
              ),
            },
            {
              title: '模型',
              dataIndex: 'model',
              width: 185,
              render: (m: string | null, row) => (
                <div className="ailog-metrics-cell">
                  <span className="ailog-mono">{m || '-'}</span>
                  {row.reasoning_effort && (
                    <span className="ailog-metrics-sub">
                      {EFFORT_LABEL[row.reasoning_effort] || row.reasoning_effort}
                    </span>
                  )}
                </div>
              ),
            },
            {
              title: '状态',
              dataIndex: 'status',
              width: 130,
              render: (st: string, row) => (
                <div>
                  <StatusPill status={st} />
                  {row.error_code && (
                    <Tooltip title={row.error_code}>
                      <div className="ailog-error-hint ailog-mono">{row.error_code}</div>
                    </Tooltip>
                  )}
                </div>
              ),
            },
            {
              title: '耗时 / Token',
              width: 155,
              render: (_, row) => (
                <div className="ailog-metrics-cell ailog-mono">
                  <span>{formatDuration(row.elapsed_ms)} · {formatTokens(row.total_tokens)}</span>
                  <span className="ailog-metrics-sub">
                    {row.model_rounds} 轮 · {row.tool_calls} 次工具
                  </span>
                </div>
              ),
            },
            {
              title: '操作',
              width: 110,
              fixed: 'right',
              render: (_, row) => (
                <Button
                  type="link"
                  icon={<EyeOutlined />}
                  onClick={e => {
                    e.stopPropagation()
                    setSelectedRunId(row.run_id)
                  }}
                >
                  详情
                </Button>
              ),
            },
          ]}
        />
      )}

      <Drawer
        open={!!selectedRunId}
        width={1060}
        onClose={() => setSelectedRunId(null)}
        title={
          <div className="ailog-drawer-header-row">
            <div className="ailog-drawer-title-group">
              <span className="ailog-drawer-title-text">
                {detailQuery.data?.summary.conversation_title || 'AI 会话运行详情'}
              </span>
              {detailQuery.data?.summary.status && (
                <StatusPill status={detailQuery.data.summary.status} />
              )}
              {selectedRunId && (
                <Tag className="ailog-mono">{selectedRunId}</Tag>
              )}
            </div>
            {selectedRunId && (
              <Space>
                <Button
                  size="small"
                  icon={<CopyOutlined />}
                  onClick={() => copyRunId(selectedRunId)}
                >
                  复制编号
                </Button>
                <Button
                  size="small"
                  type="primary"
                  icon={<DownloadOutlined />}
                  loading={exporting}
                  onClick={() => handleExport(selectedRunId)}
                >
                  导出排障 JSON
                </Button>
              </Space>
            )}
          </div>
        }
      >
        {detailQuery.isLoading ? (
          <div style={{ padding: 64, textAlign: 'center' }}>
            <Spin tip="加载会话运行轨迹..." />
          </div>
        ) : detailQuery.isError ? (
          <Alert
            type="error"
            showIcon
            message="运行详情加载失败"
            description={systemError(detailQuery.error)}
            action={<Button onClick={() => detailQuery.refetch()}>重试</Button>}
          />
        ) : detailQuery.data ? (
          <LogDetailBody detail={detailQuery.data} />
        ) : null}
      </Drawer>
    </SystemLayout>
  )
}
