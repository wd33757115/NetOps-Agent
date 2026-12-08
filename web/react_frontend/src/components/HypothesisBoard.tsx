// SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
// SPDX-License-Identifier: Apache-2.0

import React, { useMemo, useState } from 'react'
import type { Citation } from './EvidenceLinks'
import './HypothesisBoard.css'

export type HypothesisStatus = 'pending' | 'testing' | 'confirmed' | 'likely' | 'eliminated'

export interface DiagnosisHypothesis {
  id: string
  title: string
  status: HypothesisStatus
  target?: string
  reason?: string
  evidence_ids?: string[]
}

export interface HypothesisBoardData {
  strategy?: string
  items: DiagnosisHypothesis[]
}

const STATUS_LABEL: Record<HypothesisStatus, string> = {
  confirmed: '已证实',
  likely: '高概率候选',
  testing: '验证中',
  eliminated: '已排除',
  pending: '待验证',
}

/** 根据终态规范化展示：运行结束后残留的 testing 视觉上转为待验证，避免一直闪烁。 */
export function normalizeHypotheses(
  items: DiagnosisHypothesis[],
  terminalStatus?: string,
): DiagnosisHypothesis[] {
  const ended = !!terminalStatus && !['running', 'cancel_requested'].includes(terminalStatus)
  if (!ended) return items
  return items.map(item =>
    item.status === 'testing' ? { ...item, status: 'pending' } : item,
  )
}

export function summarizeHypotheses(
  items: DiagnosisHypothesis[],
  terminalStatus?: string,
): string {
  const list = normalizeHypotheses(items, terminalStatus)
  const confirmed = list.filter(i => i.status === 'confirmed').length
  const likely = list.filter(i => i.status === 'likely').length
  const eliminated = list.filter(i => i.status === 'eliminated').length
  const testing = list.filter(i => i.status === 'testing').length
  const parts: string[] = []
  if (confirmed) parts.push(`${confirmed} 证实`)
  if (likely) parts.push(`${likely} 候选`)
  if (testing) parts.push(`${testing} 验证中`)
  if (eliminated) parts.push(`${eliminated} 排除`)
  if (!parts.length) return `${list.length} 项`
  return parts.join(' · ')
}

function HypothesisStatusIcon({ status }: { status: HypothesisStatus }) {
  if (status === 'confirmed') {
    return (
      <svg className="hyp-icon is-confirmed" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
        <path d="M3.5 8.5 6.5 11.5 12.5 4.8" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
  if (status === 'likely') {
    return (
      <svg className="hyp-icon is-likely" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
        <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
        <circle cx="8" cy="8" r="1.8" fill="currentColor" />
      </svg>
    )
  }
  if (status === 'testing') {
    return <span className="hyp-dot is-testing" aria-hidden="true" />
  }
  if (status === 'eliminated') {
    return (
      <svg className="hyp-icon is-eliminated" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
        <path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
    )
  }
  return <span className="hyp-dot is-pending" aria-hidden="true" />
}

export default function HypothesisBoard({
  board,
  running = false,
  terminalStatus,
  references,
  onCitationClick,
}: {
  board: HypothesisBoardData
  running?: boolean
  terminalStatus?: string
  references?: Citation[] | null
  onCitationClick?: (citationId: string) => void
}) {
  const [collapsed, setCollapsed] = useState(false)

  const items = useMemo(
    () => normalizeHypotheses(board.items || [], terminalStatus),
    [board.items, terminalStatus],
  )

  const citationIndexById = useMemo(() => {
    const map = new Map<string, { index: number; id: string; title: string }>()
    ;(references || []).forEach((ref, i) => {
      const title = [ref.host, ref.title_path?.at(-1)].filter(Boolean).join(' · ') || ref.id
      map.set(ref.id, { index: i + 1, id: ref.id, title })
      if (ref.citation) {
        const clean = ref.citation.replace(/^\[|\]$/g, '')
        map.set(clean, { index: i + 1, id: ref.id, title })
      }
    })
    return map
  }, [references])

  if (!items.length) return null

  const total = items.length
  const counts = {
    confirmed: items.filter(i => i.status === 'confirmed').length,
    likely: items.filter(i => i.status === 'likely').length,
    testing: items.filter(i => i.status === 'testing').length,
    eliminated: items.filter(i => i.status === 'eliminated').length,
    pending: items.filter(i => i.status === 'pending').length,
  }

  return (
    <div className={`hyp-board${running ? ' is-running' : ''}`} aria-label="诊断假设树">
      <div className="hyp-header">
        <button
          type="button"
          className="hyp-header-toggle"
          aria-expanded={!collapsed}
          onClick={() => !running && setCollapsed(prev => !prev)}
          disabled={running}
        >
          <span className="hyp-title">诊断假设树</span>
          {board.strategy && (
            <span className="hyp-strategy" title={board.strategy}>
              {board.strategy}
            </span>
          )}
          <span className="hyp-stats">
            {counts.confirmed > 0 && <span className="hyp-stat is-confirmed">{counts.confirmed} 已证实</span>}
            {counts.likely > 0 && <span className="hyp-stat is-likely">{counts.likely} 高概率候选</span>}
            {counts.testing > 0 && <span className="hyp-stat is-testing">{counts.testing} 验证中</span>}
            {counts.eliminated > 0 && <span className="hyp-stat is-eliminated">{counts.eliminated} 已排除</span>}
            {counts.pending > 0 && <span className="hyp-stat is-pending">{counts.pending} 待验证</span>}
          </span>
          {!running && (
            <svg
              className={collapsed ? 'hyp-chevron' : 'hyp-chevron is-open'}
              viewBox="0 0 16 16"
              width="12"
              height="12"
              aria-hidden="true"
            >
              <path d="m6 3.5 4.5 4.5L6 12.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          )}
        </button>
      </div>

      {/* 收敛比例条：直观呈现假设剪枝进度 */}
      <div className="hyp-progress-bar" aria-hidden="true">
        {counts.confirmed > 0 && (
          <span className="hyp-bar-seg is-confirmed" style={{ width: `${(counts.confirmed / total) * 100}%` }} />
        )}
        {counts.likely > 0 && (
          <span className="hyp-bar-seg is-likely" style={{ width: `${(counts.likely / total) * 100}%` }} />
        )}
        {counts.testing > 0 && (
          <span className="hyp-bar-seg is-testing" style={{ width: `${(counts.testing / total) * 100}%` }} />
        )}
        {counts.eliminated > 0 && (
          <span className="hyp-bar-seg is-eliminated" style={{ width: `${(counts.eliminated / total) * 100}%` }} />
        )}
      </div>

      {(!collapsed || running) && (
        <ul className="hyp-list">
          {items.map(item => {
            const resolvedEvidences = (item.evidence_ids || [])
              .map(rawId => citationIndexById.get(rawId.replace(/^\[|\]$/g, '')))
              .filter((m): m is { index: number; id: string; title: string } => Boolean(m))
            return (
              <li key={item.id} className={`hyp-item is-${item.status}`}>
                <div className="hyp-item-main">
                  <span className="hyp-item-id">{item.id}</span>
                  <span className={`hyp-status-pill is-${item.status}`}>
                    <HypothesisStatusIcon status={item.status} />
                    {STATUS_LABEL[item.status]}
                  </span>
                  <span className="hyp-item-title">{item.title}</span>
                  {item.target && <code className="hyp-item-target">{item.target}</code>}
                </div>

                {(item.reason || resolvedEvidences.length > 0) && (
                  <div className="hyp-item-detail">
                    {item.reason && <span className="hyp-item-reason">{item.reason}</span>}
                    {resolvedEvidences.length > 0 && (
                      <span className="hyp-item-evidences">
                        {resolvedEvidences.map(matched => {
                          const clickable = !!onCitationClick
                          return (
                            <button
                              key={matched.id}
                              type="button"
                              className={clickable ? 'hyp-ev-pill is-clickable' : 'hyp-ev-pill'}
                              disabled={!clickable}
                              title={`查看来源：${matched.title}`}
                              onClick={() => clickable && onCitationClick?.(matched.id)}
                            >
                              {matched.index}
                            </button>
                          )
                        })}
                      </span>
                    )}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
