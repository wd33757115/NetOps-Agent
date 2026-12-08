import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Alert, Button, Drawer, Typography } from 'antd'
import { api } from '../config/api'
import ChatPathGraph from './ChatPathGraph'
import ChatBaselineDiffCard from './ChatBaselineDiffCard'
import ChatDeltaSampleCard from './ChatDeltaSampleCard'
import ChatPcapCard from './ChatPcapCard'
import './EvidenceLinks.css'

export interface Citation {
  id: string; title_path: string[]; revision: string; excerpt: string
  citation?: string
  kind?: string; app_id?: string; tool?: string; retrieved_at?: string; observed_at?: string
  host?: string; command?: string
  start_line?: number; end_line?: number
  /** An attachment or live-output citation: the cited line range. */
  lines?: [number, number]
  document_id?: string
  /** A doc-set page citation: the page's path in its doc set (materials App). */
  path?: string
  /** A doc-set figure citation: the figure on that page and a vision model's reading of it. */
  figure?: string; reading?: string; model?: string
  source?: {
    filename: string; warnings?: string[]; locations?: { kind: string; paragraph?: number; table?: number; row?: number }[]; locations_truncated?: boolean
    docset?: string; page?: string
  }
}

interface ParsedCommandEntry {
  command: string
  output?: string
  reason?: string
  failure_code?: string
  status?: string
  output_truncated?: boolean
  output_complete?: boolean
  evidence_ref?: string
}

interface ParsedCommandSnapshot {
  host?: string
  platform?: string
  observed_at?: string
  commands: ParsedCommandEntry[]
}

const LABEL: Record<string, string> = {
  business: '业务证据',
  live_output: '现场输出',
  attachment: '附件',
  docset_page: '手册',
  docset_figure: '插图',
}
const TITLE: Record<string, string> = {
  business: '已读取的业务证据',
  live_output: '设备现场命令输出',
  attachment: '附件引用',
  docset_page: '产品文档引用',
  docset_figure: '手册插图识读',
}
const CMD_STATUS_LABEL: Record<string, string> = {
  succeeded: '成功',
  failed: '失败',
  not_executed: '未执行',
}
const COLLAPSE_THRESHOLD = 6

/** 解析业务证据里的设备命令 JSON 快照，渲染为按命令分块的清爽终端视图。 */
function parseCommandSnapshot(excerpt: string): ParsedCommandSnapshot | null {
  if (!excerpt || !excerpt.trim().startsWith('{')) return null
  try {
    const parsed = JSON.parse(excerpt)
    const root = parsed?.data ?? parsed
    if (
      root &&
      typeof root === 'object' &&
      Array.isArray(root.commands) &&
      root.commands.length > 0 &&
      root.commands.every((item: ParsedCommandEntry) => item && typeof item.command === 'string')
    ) {
      return {
        host: typeof root.host === 'string' ? root.host : undefined,
        platform: typeof root.platform === 'string' ? root.platform : undefined,
        observed_at: typeof root.observed_at === 'string' ? root.observed_at : undefined,
        commands: root.commands as ParsedCommandEntry[],
      }
    }
  } catch {
    return null
  }
  return null
}

function formatLineRange(ref: Citation): string {
  if (ref.lines && ref.lines.length === 2) {
    return ref.lines[0] === ref.lines[1] ? `L${ref.lines[0]}` : `L${ref.lines[0]}–${ref.lines[1]}`
  }
  if (typeof ref.start_line === 'number' && typeof ref.end_line === 'number') {
    return ref.start_line === ref.end_line ? `L${ref.start_line}` : `L${ref.start_line}–${ref.end_line}`
  }
  return ''
}

function compactRefTitle(ref: Citation): string {
  const raw = ref.title_path?.at(-1) || ref.host || '查看来源'
  // 简化过长的 "192.168.79.12 · display logbuffer" 保留辨识度
  return raw.replace(/\s*·\s*display\s+/i, ' · ')
}

function BusinessEvidenceBody({ citation }: { citation: Citation }) {
  const snapshot = useMemo(() => parseCommandSnapshot(citation.excerpt), [citation.excerpt])

  if (!snapshot) {
    return <pre className="evidence-drawer-pre">{citation.excerpt}</pre>
  }

  return (
    <div className="evidence-cmd-view">
      {(snapshot.host || snapshot.platform || snapshot.observed_at) && (
        <div className="evidence-cmd-meta-bar">
          {snapshot.host && <span className="evidence-cmd-chip">{snapshot.host}</span>}
          {snapshot.platform && <span className="evidence-cmd-chip">{snapshot.platform}</span>}
          {snapshot.observed_at && <span className="evidence-cmd-time">采集于 {snapshot.observed_at}</span>}
          <span className="evidence-cmd-count">共 {snapshot.commands.length} 条命令</span>
        </div>
      )}

      <div className="evidence-cmd-list">
        {snapshot.commands.map((item, idx) => (
          <section key={`${item.command}-${idx}`} className="evidence-cmd-card">
            <header className="evidence-cmd-card-head">
              <code className="evidence-cmd-command">{item.command}</code>
              <span className={`evidence-cmd-status is-${item.status || 'default'}`}>
                {CMD_STATUS_LABEL[item.status || ''] || item.status || '已返回'}
              </span>
            </header>
            <pre className="evidence-cmd-output">
              <code>{item.output || item.reason || item.failure_code || '（无输出）'}</code>
            </pre>
            {(item.output_truncated || item.output_complete === false) && (
              <div className="evidence-cmd-foot">
                {item.output_truncated && <span>输出较长，仅展示已保存片段。</span>}
                {item.output_complete === false && <span>本次未取得完整输出。</span>}
              </div>
            )}
          </section>
        ))}
      </div>

      <details className="evidence-raw-json">
        <summary>查看原始 JSON 快照</summary>
        <pre className="evidence-drawer-pre">{citation.excerpt}</pre>
      </details>
    </div>
  )
}

/** The cited figure itself, fetched with the user's session so it can sit beside the reading. */
function CitedFigure({ conversationId, citationId }: { conversationId: string; citationId: string }) {
  const [url, setUrl] = useState('')
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let current = ''
    api.get<Blob>(`/apps/assistant/conversations/${conversationId}/citations/${citationId}/figure`, { responseType: 'blob' })
      .then(response => { current = URL.createObjectURL(response.data); setUrl(current) })
      .catch(() => setFailed(true))
    return () => { if (current) URL.revokeObjectURL(current) }
  }, [conversationId, citationId])
  if (failed) return <Alert type="warning" message="插图暂时无法显示，可在资料库打开原页面查看。" />
  return url ? <img src={url} alt="引用的插图" style={{ maxWidth: '100%', border: '1px solid #e2e8f0', borderRadius: 6 }} /> : null
}

export default function EvidenceLinks({
  conversationId,
  references = [],
  onFollowUp,
  openRequest,
}: {
  conversationId: string
  references?: Citation[] | null
  onFollowUp?: (prompt: string) => void
  /** 来自正文内联角标的打开请求 */
  openRequest?: { citationId: string; seq: number } | null
}) {
  const [citation, setCitation] = useState<Citation | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState('')
  const [showAllRefs, setShowAllRefs] = useState(false)

  const openCitationById = useCallback(async (citationId: string) => {
    setError('')
    setLoading(citationId)
    try {
      const result = await api.get<Citation>(`/apps/assistant/conversations/${conversationId}/citations/${citationId}`)
      setCitation(result.data)
    } catch {
      setError('无法打开证据，请检查应用权限或刷新重试。')
    } finally {
      setLoading('')
    }
  }, [conversationId])

  useEffect(() => {
    if (openRequest?.citationId) {
      void openCitationById(openRequest.citationId)
    }
  }, [openRequest, openCitationById])

  // 当引用超过 6 条时，默认优先展示业务证据 + 去重后的首条同类来源，其余可一键展开
  const { visibleRefs, hiddenCount } = useMemo(() => {
    const list = (references || []).map((ref, idx) => ({ ref, index: idx + 1 }))
    if (showAllRefs || list.length <= COLLAPSE_THRESHOLD) {
      return { visibleRefs: list, hiddenCount: 0 }
    }
    const picked: { ref: Citation; index: number }[] = []
    const seenGroups = new Set<string>()
    for (const item of list) {
      const groupKey = `${item.ref.kind || ''}:${item.ref.title_path?.join('/') || item.ref.id}`
      if (item.ref.kind === 'business' || !seenGroups.has(groupKey)) {
        seenGroups.add(groupKey)
        picked.push(item)
      }
    }
    if (picked.length > COLLAPSE_THRESHOLD) {
      return {
        visibleRefs: picked.slice(0, COLLAPSE_THRESHOLD),
        hiddenCount: list.length - COLLAPSE_THRESHOLD,
      }
    }
    return {
      visibleRefs: picked,
      hiddenCount: list.length - picked.length,
    }
  }, [references, showAllRefs])

  if (!references?.length) return null

  return (
    <div className="evidence-links-block">
      <ChatPathGraph
        conversationId={conversationId}
        references={references}
        onOpenRaw={item => setCitation(item)}
        onFollowUp={onFollowUp}
      />
      <ChatBaselineDiffCard
        conversationId={conversationId}
        references={references}
        onOpenRaw={item => setCitation(item)}
        onFollowUp={onFollowUp}
      />
      <ChatDeltaSampleCard
        conversationId={conversationId}
        references={references}
        onOpenRaw={item => setCitation(item)}
      />
      <ChatPcapCard
        conversationId={conversationId}
        references={references}
        onOpenRaw={item => setCitation(item)}
      />
      <div className="evidence-links-row" aria-label="引用来源">
        {visibleRefs.map(({ ref, index }) => {
          const shortTitle = compactRefTitle(ref)
          const lineRange = formatLineRange(ref)
          const kindLabel = LABEL[ref.kind || ''] || '来源'
          const isLoading = loading === ref.id
          return (
            <button
              type="button"
              key={ref.id}
              className={isLoading ? 'evidence-link-chip is-loading' : 'evidence-link-chip'}
              disabled={isLoading}
              title={`${kindLabel} · ${ref.title_path?.join(' / ') || shortTitle}${lineRange ? ` (${lineRange})` : ''}`}
              onClick={() => void openCitationById(ref.id)}
            >
              <span className="evidence-link-index">{index}</span>
              <span className="evidence-link-kind">{kindLabel}</span>
              <span className="evidence-link-title">{shortTitle}</span>
              {lineRange && <span className="evidence-link-lines">{lineRange}</span>}
            </button>
          )
        })}
        {hiddenCount > 0 && (
          <button
            type="button"
            className="evidence-link-more"
            onClick={() => setShowAllRefs(true)}
          >
            展开其余 {hiddenCount} 条引用
          </button>
        )}
        {showAllRefs && references.length > COLLAPSE_THRESHOLD && (
          <button
            type="button"
            className="evidence-link-more"
            onClick={() => setShowAllRefs(false)}
          >
            收起引用
          </button>
        )}
      </div>
      {error && <Alert type="error" message={error} style={{ marginTop: 8 }} />}
      <Drawer
        title={TITLE[citation?.kind || ''] || '原文引用'}
        width="min(680px, 100vw)"
        open={!!citation}
        onClose={() => setCitation(null)}
      >
        {citation && (
          <>
            <Typography.Paragraph className="evidence-drawer-path">
              {citation.title_path.join(' / ')}
            </Typography.Paragraph>
            <Typography.Paragraph type="secondary" className="evidence-drawer-desc">
              {citation.kind === 'business'
                ? `读取于 ${citation.retrieved_at}；此处保存当次采集快照，不代表实时状态。`
                : citation.kind === 'live_output'
                  ? `设备 ${citation.host || ''} · 第 ${citation.lines?.[0]}–${citation.lines?.[1]} 行，采集于 ${citation.observed_at || citation.retrieved_at || ''}；此处保存当次脱敏片段。`
                  : citation.kind === 'attachment'
                    ? `第 ${citation.lines?.[0]}–${citation.lines?.[1]} 行，回答时读取的内容；文件在网盘“问答附件”中`
                    : citation.kind === 'docset_page'
                      ? `${citation.source?.docset || '产品文档集'}，第 ${citation.start_line}–${citation.end_line} 行，回答时依据的修订 ${citation.revision.slice(0, 8)}`
                      : citation.kind === 'docset_figure'
                        ? `${citation.source?.docset || '产品文档集'}，页面里的插图；下面的文字是视觉模型 ${citation.model || ''} 的识读，不是手册原文，请对照原图核对`
                        : `原修订 ${citation.revision.slice(0, 12)} · 行 ${citation.start_line}–${citation.end_line}`}
            </Typography.Paragraph>
            {citation.kind === 'docset_figure' && (
              <CitedFigure conversationId={conversationId} citationId={citation.id} />
            )}
            {citation.kind === 'docset_figure' ? (
              <Typography.Paragraph style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', marginTop: 12 }}>
                {(citation.reading || '').replace(/\*\*/g, '')}
              </Typography.Paragraph>
            ) : citation.kind === 'business' ? (
              <BusinessEvidenceBody citation={citation} />
            ) : (
              <pre className="evidence-drawer-pre">{citation.excerpt}</pre>
            )}
            {(citation.kind === 'docset_page' || citation.kind === 'docset_figure') &&
              citation.document_id &&
              citation.path && (
                <>
                  {citation.source?.page && (
                    <Typography.Paragraph type="secondary">原页面：{citation.source.page}</Typography.Paragraph>
                  )}
                  <Button
                    href={`/apps/materials/docsets/${citation.document_id}?path=${encodeURIComponent(citation.path)}&revision=${citation.revision}`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    在资料库中打开原页面
                  </Button>
                  <Typography.Paragraph type="secondary" style={{ marginTop: 8 }}>
                    打开原页面需要资料管理的使用权限；图片和完整上下文在那里查看。
                  </Typography.Paragraph>
                </>
              )}
            {citation.source && citation.kind !== 'docset_page' && citation.kind !== 'docset_figure' && (
              <>
                <Typography.Paragraph>原文件：{citation.source.filename}</Typography.Paragraph>
                <Typography.Paragraph type="secondary">
                  {(citation.source.locations || [])
                    .map(location =>
                      location.kind === 'table_row'
                        ? `表 ${location.table} 第 ${location.row} 行`
                        : `段落 ${location.paragraph}`
                    )
                    .join('、')}
                  {citation.source.locations_truncated ? '（位置列表已截断）' : ''}
                </Typography.Paragraph>
                <Alert
                  type="warning"
                  message="提取说明"
                  description={
                    <ul>
                      {(citation.source.warnings || []).map(w => (
                        <li key={w}>{w}</li>
                      ))}
                    </ul>
                  }
                />
                {citation.document_id && (
                  <Button
                    style={{ marginTop: 12 }}
                    onClick={async () => {
                      try {
                        const response = await api.get<Blob>(
                          `/apps/assistant/documents/${citation.document_id}/revisions/${citation.revision}/source`,
                          { responseType: 'blob' }
                        )
                        const url = URL.createObjectURL(response.data)
                        const link = document.createElement('a')
                        link.href = url
                        link.download = citation.source!.filename
                        link.click()
                        window.setTimeout(() => URL.revokeObjectURL(url), 1000)
                      } catch {
                        setError('原文件下载失败，请检查权限或文件状态。')
                      }
                    }}
                  >
                    下载完整 Word 原文件核对
                  </Button>
                )}
              </>
            )}
          </>
        )}
      </Drawer>
    </div>
  )
}
