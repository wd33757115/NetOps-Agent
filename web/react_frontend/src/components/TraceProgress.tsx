import React, { useEffect, useMemo, useState } from 'react'
import { api } from '../config/api'
import {
  formatCompactDuration,
  formatStepPreview,
  groupTraceSteps,
  type TraceRenderNode,
} from '../utils/traceFormat'
import MarkdownAnswer from './MarkdownAnswer'
import HypothesisBoard, { summarizeHypotheses, type HypothesisBoardData } from './HypothesisBoard'
import type { Citation } from './EvidenceLinks'
import './TraceProgress.css'

interface StepOutput { text: string; truncated: boolean }
export interface AgentTodo {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
}
export interface InteractionOption {
  label: string
  description?: string
}
export interface InteractionQuestion {
  id: string
  question: string
  header?: string
  options?: InteractionOption[]
  multi_select?: boolean
}
export interface PendingInteraction {
  id: string
  kind: 'question' | 'approval'
  status: string
  questions?: InteractionQuestion[]
  tool_name?: string
  reason?: string
}
export interface AgentStep {
  id: string
  label: string
  detail?: string
  operation?: string
  summary?: string
  output?: StepOutput
  has_output?: boolean
  subagent?: boolean
  status: string
  started_at: string
  ended_at?: string
}
export interface AgentProgress {
  run_id: string
  status: string
  message: string
  started_at: string
  ended_at?: string
  steps: AgentStep[]
  todos?: AgentTodo[]
  hypotheses?: HypothesisBoardData
  pending_interaction?: PendingInteraction
}
export const isRunning = (progress?: AgentProgress | null) =>
  !!progress && ['running', 'cancel_requested'].includes(progress.status)
export const pendingProgress = (): AgentProgress => ({
  run_id: '',
  status: 'running',
  message: '正在分析问题',
  started_at: new Date().toISOString(),
  steps: [],
})

interface CommandOutput {
  command: string
  output?: string
  reason?: string
  failure_code?: string
  status?: string
  output_truncated?: boolean
  output_complete?: boolean
}

function StatusGlyph({ status }: { status: string }) {
  if (status === 'completed') {
    return (
      <svg className="agent-step-icon is-completed" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <path d="M3.5 8.5 6.5 11.5 12.5 4.8" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
  if (status === 'running') {
    return <span className="agent-step-spinner" aria-hidden="true" />
  }
  return (
    <svg className="agent-step-icon is-failed" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M8 5v3.5M8 11h.01" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

function ChevronGlyph({ open }: { open: boolean }) {
  return (
    <svg
      className={open ? 'agent-chevron is-open' : 'agent-chevron'}
      viewBox="0 0 16 16"
      width="13"
      height="13"
      aria-hidden="true"
    >
      <path d="m6 3.5 4.5 4.5L6 12.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function ExecutionOutput({ output }: { output: StepOutput }) {
  let result
  try {
    const parsed = JSON.parse(output.text)
    result = parsed?.data ?? parsed
  } catch { /* Native tools may return plain text. */ }
  const commands: CommandOutput[] | undefined =
    result &&
    typeof result.host === 'string' &&
    Array.isArray(result.commands) &&
    result.commands.every((item: CommandOutput) => item && typeof item.command === 'string')
      ? result.commands
      : undefined
  const commandLabels: Record<string, string> = { succeeded: '成功', failed: '失败', not_executed: '未执行' }

  return (
    <div className="agent-step-result">
      <div className="agent-result-heading">
        <span>执行输出</span>
        {commands && <code>{result.host}</code>}
      </div>
      {commands?.length ? (
        <div className="agent-command-results">
          {commands.map((command, index) => (
            <div className="agent-command-result" key={index}>
              <div className="agent-command-heading">
                <code>{command.command}</code>
                <span className={`agent-cmd-status is-${command.status || 'default'}`}>
                  {commandLabels[command.status || ''] || command.status}
                </span>
              </div>
              <pre><code>{command.output || command.reason || command.failure_code || '（无输出）'}</code></pre>
              {command.output_truncated && <small>输出较长，仅展示已保存片段。</small>}
              {command.output_complete === false && <small>本次未取得完整输出。</small>}
            </div>
          ))}
        </div>
      ) : (
        <pre><code>{output.text || '（无输出）'}</code></pre>
      )}
      {output.truncated && <small>结果较长，仅展示已保存片段。</small>}
    </div>
  )
}

function ExecutionStep({
  step,
  runId,
  now,
  nested = false,
}: {
  step: AgentStep
  runId: string
  now: number
  nested?: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const [remoteOutput, setRemoteOutput] = useState<StepOutput>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const output = step.output || remoteOutput
  const contentId = React.useId()

  useEffect(() => {
    if (!expanded || output || !step.has_output || !runId) return
    let disposed = false
    setLoading(true)
    setError('')
    void api
      .get<StepOutput>(`/apps/assistant/turns/${encodeURIComponent(runId)}/steps/${encodeURIComponent(step.id)}/output`)
      .then(({ data }) => { if (!disposed) setRemoteOutput(data) })
      .catch((err: { response?: { status?: number } }) => {
        if (disposed) return
        const status = err.response?.status
        setError(
          status === 403
            ? '当前无权查看此执行结果。'
            : status === 404
              ? '此记录未保存可展示的执行结果。'
              : '执行结果读取失败，请重试。'
        )
      })
      .finally(() => { if (!disposed) setLoading(false) })
    return () => { disposed = true }
  }, [expanded, output, step.has_output, runId, step.id, attempt])

  const preview = useMemo(() => formatStepPreview(step), [step])
  const dur = formatCompactDuration(step.started_at, step.ended_at, now)
  const isFailed = step.status === 'failed' || step.status === 'interrupted'

  return (
    <li className={nested ? 'agent-step is-nested' : 'agent-step'}>
      <button
        type="button"
        className="agent-step-toggle"
        aria-expanded={expanded}
        aria-controls={contentId}
        aria-label={`${expanded ? '收起' : '展开'}${step.label}${preview.summary ? `：${preview.summary}` : ''}`}
        onClick={() => setExpanded(!expanded)}
      >
        <span className="agent-step-marker">
          <StatusGlyph status={step.status} />
        </span>
        <span className="agent-step-label">{step.label}</span>
        {preview.target && <span className="agent-step-target">{preview.target}</span>}
        {preview.summary && (
          <span className="agent-step-preview" title={step.operation || preview.summary}>
            {preview.summary}
          </span>
        )}
        <span className="agent-step-meta">
          {isFailed && <span className="agent-step-fail-pill">{step.status === 'failed' ? '失败' : '已中断'}</span>}
          {dur && <span className="agent-step-duration">{dur}</span>}
          <ChevronGlyph open={expanded} />
        </span>
      </button>

      {expanded && (
        <div id={contentId} className="agent-step-content">
          {step.detail && <div className="agent-step-detail-line">{step.detail}</div>}
          {step.operation && (
            <pre className="agent-step-operation"><code>{step.operation}</code></pre>
          )}
          {step.summary && <div className="agent-step-summary-line">{step.summary}</div>}
          {output ? (
            <ExecutionOutput output={output} />
          ) : loading ? (
            <p className="agent-result-loading" role="status">正在读取执行结果…</p>
          ) : error ? (
            <div className="agent-result-error" role="alert">
              {error}
              {error.includes('重试') && (
                <button type="button" onClick={() => setAttempt(v => v + 1)}>重试</button>
              )}
            </div>
          ) : (
            !step.summary && (
              <p className="agent-result-empty">
                {step.status === 'running' ? '执行中，结果返回后会显示在这里。' : '此记录未保存可展示的执行结果。'}
              </p>
            )
          )}
        </div>
      )}
    </li>
  )
}

function SubagentGroup({
  node,
  runId,
  now,
  running,
  thoughts,
}: {
  node: Extract<TraceRenderNode, { kind: 'subagent_group' }>
  runId: string
  now: number
  running: boolean
  thoughts: Record<string, Thought>
}) {
  const hasRunningChild = node.children.some(c => c.status === 'running')
  const [open, setOpen] = useState(running || hasRunningChild)

  useEffect(() => {
    if (hasRunningChild) setOpen(true)
  }, [hasRunningChild])

  const failedCount = node.children.filter(c => c.status === 'failed').length

  return (
    <li className="agent-subagent-cluster">
      {node.delegations.length > 0 && (
        <ol className="agent-subagent-delegations">
          {node.delegations.map(step => (
            <React.Fragment key={`${runId}:${step.id}`}>
              {thoughts[step.id] && <ThoughtNote thought={thoughts[step.id]} />}
              <ExecutionStep step={step} runId={runId} now={now} />
            </React.Fragment>
          ))}
        </ol>
      )}
      <div className="agent-subagent-branch">
        <button
          type="button"
          className="agent-subagent-branch-toggle"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <span className="agent-subagent-pill">子代理</span>
          <span className="agent-subagent-branch-label">
            {hasRunningChild ? '并行排查中' : '执行明细'} · {node.children.length} 步
            {failedCount > 0 ? `（${failedCount} 步异常）` : ''}
          </span>
          <ChevronGlyph open={open} />
        </button>
        {open && (
          <ol className="agent-subagent-children">
            {node.children.map(child => (
              <React.Fragment key={`${runId}:${child.id}`}>
                {thoughts[child.id] && <ThoughtNote thought={thoughts[child.id]} />}
                <ExecutionStep step={child} runId={runId} now={now} nested />
              </React.Fragment>
            ))}
          </ol>
        )}
      </div>
    </li>
  )
}

/** What the model said, and reasoned in thinking mode, before one round of calls. */
interface Thought { call_ids: string[]; said: string; reasoning: string }

function normalizeThoughtMarkdown(text: string): string {
  // 兼容偶发的两段文本无换行拼接（如 "...。# 标题"），补足换行使其正常按标题渲染
  return text.replace(/([。！？.!?])\s*(#{1,4}\s+)/g, '$1\n\n$2')
}

function ThoughtNote({ thought }: { thought: Thought }) {
  return (
    <li className="agent-thought">
      {thought.said && (
        <div className="agent-thought-body">
          <MarkdownAnswer content={normalizeThoughtMarkdown(thought.said)} compact />
        </div>
      )}
      {thought.reasoning && (
        <details className="agent-thought-reasoning">
          <summary>深度推理（{thought.reasoning.length} 字）</summary>
          <pre>{thought.reasoning}</pre>
        </details>
      )}
    </li>
  )
}

function normalizeTodos(todos: AgentTodo[], terminalStatus: string): AgentTodo[] {
  // 当整轮回答已成功完成，但模型未在最后一步补发 todo_write 时，优雅收口残留的进行中/收尾态，避免视觉自相矛盾
  if (terminalStatus !== 'completed') return todos
  return todos.map(item =>
    item.status === 'in_progress' || item.status === 'pending'
      ? { ...item, status: 'completed' }
      : item
  )
}

function TodoChecklist({ todos, terminalStatus }: { todos: AgentTodo[]; terminalStatus: string }) {
  const normalized = useMemo(() => normalizeTodos(todos, terminalStatus), [todos, terminalStatus])
  const completed = normalized.filter(item => item.status === 'completed').length
  const percent = normalized.length > 0 ? Math.round((completed / normalized.length) * 100) : 0

  return (
    <div className="agent-todo-block" aria-label="排查任务清单">
      <div className="agent-todo-header">
        <span className="agent-todo-title">排查清单</span>
        <span className="agent-todo-count">{completed}/{normalized.length}</span>
      </div>
      <div className="agent-todo-bar" aria-hidden="true">
        <div className="agent-todo-bar-fill" style={{ width: `${percent}%` }} />
      </div>
      <ul className="agent-todo-list">
        {normalized.map((item, idx) => (
          <li key={idx} className={`agent-todo-item is-${item.status}`}>
            <span className="agent-todo-icon" aria-hidden="true">
              {item.status === 'completed' ? (
                <svg viewBox="0 0 16 16" width="12" height="12">
                  <path d="M3.5 8.5 6.5 11.5 12.5 4.8" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              ) : item.status === 'in_progress' ? (
                <span className="agent-todo-pulse" />
              ) : (
                <span className="agent-todo-hollow" />
              )}
            </span>
            <span className="agent-todo-text">{item.content}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function InteractionCard({ runId, interaction }: { runId: string; interaction: PendingInteraction }) {
  const [selectedById, setSelectedById] = useState<Record<string, string[]>>({})
  const [customById, setCustomById] = useState<Record<string, string>>({})
  const [submitting, setSubmitting] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    setSelectedById({})
    setCustomById({})
    setSubmitting(false)
    setSubmitted(false)
    setError('')
  }, [interaction.id])

  const submitPayload = async (body: Record<string, unknown>) => {
    setSubmitting(true)
    setError('')
    try {
      await api.post(
        `/apps/assistant/turns/${encodeURIComponent(runId)}/interactions/${encodeURIComponent(interaction.id)}`,
        body
      )
      setSubmitted(true)
    } catch {
      setError('提交失败，请重试（或该请求已超时）。')
    } finally {
      setSubmitting(false)
    }
  }

  if (submitted) {
    return <div className="agent-interaction-card is-submitted" role="status">已收到你的确认，正在继续执行…</div>
  }

  if (interaction.kind === 'approval') {
    const shortTool = (interaction.tool_name || '').replace(/^mcp__netops__/, '')
    return (
      <div className="agent-interaction-card is-approval" role="region" aria-label="操作审批确认">
        <div className="agent-interaction-header">
          <span className="agent-interaction-pill is-approval">需要你一次性批准</span>
          {shortTool && <code className="agent-interaction-tool">{shortTool}</code>}
        </div>
        <p className="agent-interaction-reason">{interaction.reason || '该操作需要你批准后才能继续执行。'}</p>
        {error && <div className="agent-interaction-error" role="alert">{error}</div>}
        <div className="agent-interaction-actions">
          <button
            type="button"
            className="agent-interaction-btn is-primary"
            disabled={submitting}
            onClick={() => void submitPayload({ kind: 'approval', outcome: 'allowed-once' })}
          >
            {submitting ? '提交中…' : '批准本次执行'}
          </button>
          <button
            type="button"
            className="agent-interaction-btn"
            disabled={submitting}
            onClick={() => void submitPayload({ kind: 'approval', outcome: 'rejected' })}
          >
            拒绝
          </button>
        </div>
      </div>
    )
  }

  const questions = interaction.questions || []
  const toggleOption = (q: InteractionQuestion, label: string) => {
    setSelectedById(prev => {
      const current = prev[q.id] || []
      if (q.multi_select) {
        return { ...prev, [q.id]: current.includes(label) ? current.filter(x => x !== label) : [...current, label] }
      }
      return { ...prev, [q.id]: current.includes(label) ? [] : [label] }
    })
  }
  const canSubmit =
    questions.length > 0 &&
    questions.every(q => (selectedById[q.id]?.length || 0) > 0 || (customById[q.id] || '').trim().length > 0)

  return (
    <div className="agent-interaction-card is-question" role="region" aria-label="补充确认问题">
      <div className="agent-interaction-header">
        <span className="agent-interaction-pill is-question">需要你补充确认</span>
      </div>
      <div className="agent-interaction-questions">
        {questions.map(q => {
          const picked = selectedById[q.id] || []
          return (
            <div key={q.id} className="agent-interaction-q">
              <div className="agent-interaction-q-title">
                {q.header && <span className="agent-interaction-q-header">{q.header}</span>}
                <span>{q.question}</span>
              </div>
              {q.options && q.options.length > 0 && (
                <div className="agent-interaction-options">
                  {q.options.map(opt => {
                    const active = picked.includes(opt.label)
                    return (
                      <button
                        key={opt.label}
                        type="button"
                        disabled={submitting}
                        className={active ? 'agent-interaction-opt is-selected' : 'agent-interaction-opt'}
                        onClick={() => toggleOption(q, opt.label)}
                      >
                        <span className="agent-interaction-opt-label">{opt.label}</span>
                        {opt.description && <span className="agent-interaction-opt-desc">{opt.description}</span>}
                      </button>
                    )
                  })}
                </div>
              )}
              <input
                type="text"
                className="agent-interaction-input"
                disabled={submitting}
                placeholder={q.options?.length ? '补充说明或输入其他值（可选）' : '请输入你的回答'}
                value={customById[q.id] || ''}
                onChange={e => setCustomById(prev => ({ ...prev, [q.id]: e.target.value }))}
              />
            </div>
          )
        })}
      </div>
      {error && <div className="agent-interaction-error" role="alert">{error}</div>}
      <div className="agent-interaction-actions">
        <button
          type="button"
          className="agent-interaction-btn is-primary"
          disabled={submitting || !canSubmit}
          onClick={() =>
            void submitPayload({
              kind: 'question',
              answers: questions.map(q => ({
                id: q.id,
                selected: selectedById[q.id] || [],
                ...((customById[q.id] || '').trim() ? { custom: (customById[q.id] || '').trim() } : {}),
              })),
            })
          }
        >
          {submitting ? '提交中…' : '提交并继续'}
        </button>
        <button
          type="button"
          className="agent-interaction-btn"
          disabled={submitting}
          onClick={() => void submitPayload({ kind: 'question', cancelled: true })}
        >
          跳过
        </button>
      </div>
    </div>
  )
}

export default function TraceProgress({
  progress,
  onCancel,
  references,
  onCitationClick,
}: {
  progress: AgentProgress
  onCancel?: () => void
  references?: Citation[] | null
  onCitationClick?: (citationId: string) => void
}) {
  const running = isRunning(progress)
  const [expanded, setExpanded] = useState(running)
  const [now, setNow] = useState(Date.now())
  const [thoughts, setThoughts] = useState<Record<string, Thought>>({})

  useEffect(() => {
    setExpanded(running)
  }, [progress.run_id, running])

  useEffect(() => {
    if (!expanded || !progress.run_id) return
    let disposed = false
    void api
      .get<{ steps: Thought[] }>(`/apps/assistant/turns/${encodeURIComponent(progress.run_id)}/thinking`)
      .then(({ data }) => {
        if (!disposed) {
          setThoughts(
            Object.fromEntries(data.steps.filter(step => step.call_ids.length).map(step => [step.call_ids[0], step]))
          )
        }
      })
      .catch(() => undefined)
    return () => { disposed = true }
  }, [expanded, progress.run_id, progress.steps.length, progress.status])

  useEffect(() => {
    if (!running) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [running])

  const groupedNodes = useMemo(() => groupTraceSteps(progress.steps), [progress.steps])
  const hasTodos = !!(progress.todos && progress.todos.length > 0)
  const hasHypotheses = !!(progress.hypotheses?.items && progress.hypotheses.items.length > 0)
  const todoSummary = useMemo(() => {
    if (!progress.todos?.length) return null
    const normalized = normalizeTodos(progress.todos, progress.status)
    const done = normalized.filter(t => t.status === 'completed').length
    return `${done}/${normalized.length}`
  }, [progress.todos, progress.status])
  const hypothesisSummary = useMemo(() => {
    if (!progress.hypotheses?.items?.length) return null
    return summarizeHypotheses(progress.hypotheses.items, progress.status)
  }, [progress.hypotheses, progress.status])

  const totalDur = formatCompactDuration(progress.started_at, progress.ended_at, now)
  const isCompleted = progress.status === 'completed'
  const isFailed = progress.status === 'failed' || progress.status === 'interrupted'

  return (
    <section
      className={`agent-progress${expanded ? ' is-expanded' : ''}${running ? ' is-running' : ''}`}
      aria-label="执行过程"
    >
      <div className="agent-progress-heading">
        <button
          type="button"
          className="agent-progress-toggle"
          aria-label={`${expanded ? '收起' : '展开'}执行过程：${progress.message}`}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <span className="agent-progress-status-icon" aria-hidden="true">
            {running ? (
              <span className="agent-progress-dot is-running" />
            ) : isCompleted ? (
              <svg className="agent-progress-check" viewBox="0 0 16 16" width="14" height="14">
                <path d="M3.5 8.5 6.5 11.5 12.5 4.8" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            ) : isFailed ? (
              <span className="agent-progress-dot is-failed" />
            ) : (
              <span className="agent-progress-dot" />
            )}
          </span>
          <span className="agent-progress-msg" role="status">{progress.message}</span>
          <span className="agent-progress-meta-group">
            {progress.steps.length > 0 && <span>{progress.steps.length} 次调用</span>}
            {totalDur && <span>{totalDur}</span>}
            {hypothesisSummary && <span className="agent-progress-todo-chip">假设 {hypothesisSummary}</span>}
            {todoSummary && <span className="agent-progress-todo-chip">清单 {todoSummary}</span>}
          </span>
          <ChevronGlyph open={expanded} />
        </button>
        {running && onCancel && (
          <button
            className="agent-progress-stop"
            type="button"
            disabled={progress.status === 'cancel_requested'}
            onClick={onCancel}
          >
            停止
          </button>
        )}
      </div>

      {/* 动态诊断假设树：运行中实时展示收敛过程，完成后保持紧凑可折叠看板 */}
      {hasHypotheses && (
        <HypothesisBoard
          board={progress.hypotheses!}
          running={running}
          terminalStatus={progress.status}
          references={references}
          onCitationClick={onCitationClick}
        />
      )}

      {/* 运行中时排查清单外置可见；完成后自动收纳进可展开面板，不再霸占回答顶部 */}
      {running && hasTodos && (
        <div className="agent-progress-live-todo">
          <TodoChecklist todos={progress.todos!} terminalStatus={progress.status} />
        </div>
      )}

      {running && progress.run_id && progress.pending_interaction && (
        <InteractionCard runId={progress.run_id} interaction={progress.pending_interaction} />
      )}

      {expanded && (
        <div className="agent-progress-body">
          {!running && hasTodos && (
            <TodoChecklist todos={progress.todos!} terminalStatus={progress.status} />
          )}
          {groupedNodes.length > 0 ? (
            <ol className="agent-step-list">
              {groupedNodes.map(node =>
                node.kind === 'step' ? (
                  <React.Fragment key={`${progress.run_id}:${node.step.id}`}>
                    {thoughts[node.step.id] && <ThoughtNote thought={thoughts[node.step.id]} />}
                    <ExecutionStep step={node.step} runId={progress.run_id} now={now} />
                  </React.Fragment>
                ) : (
                  <SubagentGroup
                    key={`${progress.run_id}:${node.id}`}
                    node={node}
                    runId={progress.run_id}
                    now={now}
                    running={running}
                    thoughts={thoughts}
                  />
                )
              )}
            </ol>
          ) : (
            <p className="agent-progress-empty">
              {running ? '准备就绪后会显示搜索、阅读与设备诊断记录。' : '本轮没有工具调用记录。'}
            </p>
          )}
        </div>
      )}
    </section>
  )
}
