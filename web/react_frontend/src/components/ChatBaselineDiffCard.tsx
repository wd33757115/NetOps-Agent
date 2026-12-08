// SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
// SPDX-License-Identifier: Apache-2.0

import React, { useEffect, useMemo, useState } from 'react'
import {
  CheckCircleOutlined,
  CodeOutlined,
  DiffOutlined,
  DownOutlined,
  ExclamationCircleOutlined,
  MessageOutlined,
  RightOutlined,
} from '@ant-design/icons'
import { api } from '../config/api'
import type { Citation } from './EvidenceLinks'
import './ChatBaselineDiffCard.css'

interface TableDeltaGroup {
  count?: number
  examples?: unknown[]
}

interface BaselineTableDiff {
  summary?: string
  name?: string
  added?: TableDeltaGroup
  removed?: TableDeltaGroup
  changed?: TableDeltaGroup
  examples_cut?: boolean
}

interface BaselineCommandRow {
  command: string
  status: 'changed' | 'unchanged' | 'unavailable' | string
  added?: number
  removed?: number
  changed?: number
  diff?: string[]
  diff_truncated?: boolean
  tables?: BaselineTableDiff[]
  quality_gaps?: string[]
  note?: string
  baseline?: {
    snapshot_id?: string
    observed_at?: string
  }
}

interface BaselineDeviceItem {
  host: string
  login?: string
  observed_at?: string
  failure_code?: string
  quality_gaps?: string[]
  commands: BaselineCommandRow[]
}

interface BaselinePayload {
  observed_at?: string
  summary?: string[]
  devices: BaselineDeviceItem[]
}

interface LoadedBaseline {
  ref: Citation
  citation?: Citation
  payload?: BaselinePayload
  status: 'loading' | 'ready' | 'forbidden' | 'error'
}

export function parseBaselineEvidence(excerpt: string): BaselinePayload | null {
  if (!excerpt || !excerpt.trim().startsWith('{')) return null
  try {
    const parsed = JSON.parse(excerpt)
    const root = parsed?.data ?? parsed
    if (!root || typeof root !== 'object' || !Array.isArray(root.devices)) return null
    return {
      observed_at: typeof root.observed_at === 'string' ? root.observed_at : undefined,
      summary: Array.isArray(root.summary) ? root.summary.filter((s: unknown) => typeof s === 'string') : undefined,
      devices: root.devices.filter((d: unknown): d is BaselineDeviceItem =>
        Boolean(d && typeof d === 'object' && typeof (d as BaselineDeviceItem).host === 'string' && Array.isArray((d as BaselineDeviceItem).commands)),
      ),
    }
  } catch {
    return null
  }
}

function CommandDiffRow({
  host,
  row,
  onFollowUp,
}: {
  host: string
  row: BaselineCommandRow
  onFollowUp?: (prompt: string) => void
}) {
  const [expanded, setExpanded] = useState(row.status === 'changed')
  const isLargeSkipped = (row.quality_gaps || []).includes('large_table_not_read_live')
  const hasDiff = Array.isArray(row.diff) && row.diff.length > 0
  const hasTables = Array.isArray(row.tables) && row.tables.length > 0
  const canExpand = hasDiff || hasTables || Boolean(row.note)

  return (
    <div className={`bdc-cmd-row is-${row.status}`}>
      <div className="bdc-cmd-head">
        <button
          type="button"
          className="bdc-cmd-toggle"
          disabled={!canExpand}
          onClick={() => canExpand && setExpanded(prev => !prev)}
        >
          <span className="bdc-cmd-caret" aria-hidden="true">
            {canExpand ? (expanded ? <DownOutlined /> : <RightOutlined />) : null}
          </span>
          <code className="bdc-cmd-name">{row.command}</code>
        </button>
        <div className="bdc-cmd-badges">
          {row.status === 'changed' && (
            <>
              {typeof row.added === 'number' && row.added > 0 && (
                <span className="bdc-delta is-add">+{row.added}</span>
              )}
              {typeof row.removed === 'number' && row.removed > 0 && (
                <span className="bdc-delta is-del">-{row.removed}</span>
              )}
              {typeof row.changed === 'number' && row.changed > 0 && (
                <span className="bdc-delta is-mod">~{row.changed}</span>
              )}
            </>
          )}
          {isLargeSkipped && <span className="bdc-tag is-neutral">大表按需查</span>}
          {row.status === 'unavailable' && !isLargeSkipped && (
            <span className="bdc-tag is-warn">未能对比</span>
          )}
          {onFollowUp && (row.status === 'changed' || isLargeSkipped) && (
            <button
              type="button"
              className="bdc-drill-btn"
              onClick={() =>
                onFollowUp(
                  isLargeSkipped
                    ? `请针对 ${host} 的大表「${row.command}」按关键前缀或接口做定点对比核查。`
                    : `请深挖 ${host} 上「${row.command}」相对巡检基线的差异，确认这些变更的影响与根因。`,
                )
              }
            >
              <MessageOutlined /> {isLargeSkipped ? '按需查此表' : '深挖变更'}
            </button>
          )}
        </div>
      </div>

      {expanded && canExpand && (
        <div className="bdc-cmd-body">
          {row.note && <p className="bdc-cmd-note">{row.note}</p>}
          {hasTables && (
            <div className="bdc-table-summaries">
              {row.tables!.map((tbl, i) => (
                <div key={`${tbl.name || 'tbl'}-${i}`} className="bdc-table-item">
                  {tbl.summary || [
                    tbl.added?.count ? `新增 ${tbl.added.count}` : '',
                    tbl.removed?.count ? `消失 ${tbl.removed.count}` : '',
                    tbl.changed?.count ? `变更 ${tbl.changed.count}` : '',
                  ].filter(Boolean).join(' · ')}
                </div>
              ))}
            </div>
          )}
          {hasDiff && (
            <pre className="bdc-diff-pre">
              {row.diff!.map((line, i) => {
                const cls = line.startsWith('+')
                  ? 'is-add'
                  : line.startsWith('-')
                    ? 'is-del'
                    : 'is-ctx'
                return (
                  <div key={i} className={`bdc-diff-line ${cls}`}>
                    {line}
                  </div>
                )
              })}
              {row.diff_truncated && (
                <div className="bdc-diff-trunc">… 差异较长已截断，可点击「深挖变更」按关键词定位明细</div>
              )}
            </pre>
          )}
        </div>
      )}
    </div>
  )
}

export default function ChatBaselineDiffCard({
  conversationId,
  references,
  onOpenRaw,
  onFollowUp,
}: {
  conversationId: string
  references: Citation[]
  onOpenRaw: (citation: Citation) => void
  onFollowUp?: (prompt: string) => void
}) {
  const diffRefs = useMemo(
    () => references.filter(ref => ref.kind === 'business' && ref.tool === 'device_access__compare_baseline'),
    [references],
  )
  const [items, setItems] = useState<LoadedBaseline[]>([])

  useEffect(() => {
    if (!conversationId || !diffRefs.length) {
      setItems([])
      return
    }
    let disposed = false
    setItems(diffRefs.map(ref => ({ ref, status: 'loading' })))

    void Promise.all(
      diffRefs.map(async ref => {
        try {
          const { data } = await api.get<Citation>(
            `/apps/assistant/conversations/${encodeURIComponent(conversationId)}/citations/${encodeURIComponent(ref.id)}`,
          )
          const payload = parseBaselineEvidence(data.excerpt || '')
          return { ref, citation: data, payload: payload || undefined, status: 'ready' as const }
        } catch (err: unknown) {
          const code = (err as { response?: { status?: number } })?.response?.status
          return {
            ref,
            status: code === 403 ? ('forbidden' as const) : ('error' as const),
          }
        }
      }),
    ).then(loaded => {
      if (!disposed) setItems(loaded)
    })

    return () => {
      disposed = true
    }
  }, [conversationId, diffRefs])

  if (!diffRefs.length) return null

  return (
    <div className="bdc-stack" aria-label="巡检基线差异卡片">
      {items.map(item => {
        if (item.status === 'loading') {
          return (
            <div key={item.ref.id} className="bdc-placeholder">
              正在加载巡检基线对比详情…
            </div>
          )
        }
        if (item.status === 'forbidden') {
          return (
            <div key={item.ref.id} className="bdc-placeholder">
              当前账号暂无设备或巡检基线查看权限，无法展开差异卡片。
            </div>
          )
        }
        if (item.status !== 'ready' || !item.citation || !item.payload || !item.payload.devices.length) {
          return null
        }

        const { payload, citation } = item
        return (
          <section key={item.ref.id} className="bdc-card">
            <header className="bdc-header">
              <div className="bdc-title-group">
                <DiffOutlined className="bdc-icon" aria-hidden="true" />
                <span className="bdc-title">巡检基线差异对比</span>
                {payload.observed_at && (
                  <span className="bdc-time">采集于 {payload.observed_at}</span>
                )}
              </div>
              <button
                type="button"
                className="bdc-raw-btn"
                onClick={() => onOpenRaw(citation)}
                title="打开原始基线对比证据"
              >
                <CodeOutlined /> 原始证据
              </button>
            </header>

            <div className="bdc-devices">
              {payload.devices.map(device => {
                const changed = device.commands.filter(c => c.status === 'changed')
                const unchanged = device.commands.filter(c => c.status === 'unchanged')
                const other = device.commands.filter(c => c.status !== 'changed' && c.status !== 'unchanged')
                const noBaseline = (device.quality_gaps || []).includes('no_retained_baseline')
                const loginFailed = device.login === 'failed'

                return (
                  <div key={device.host} className="bdc-device">
                    <div className="bdc-device-head">
                      <code className="bdc-host">{device.host}</code>
                      {loginFailed ? (
                        <span className="bdc-status is-err">
                          <ExclamationCircleOutlined /> 登录失败{device.failure_code ? ` (${device.failure_code})` : ''}
                        </span>
                      ) : noBaseline ? (
                        <span className="bdc-status is-muted">无历史巡检基线</span>
                      ) : changed.length > 0 ? (
                        <span className="bdc-status is-warn">
                          {changed.length} 项有变更 · {unchanged.length} 项无变化
                        </span>
                      ) : (
                        <span className="bdc-status is-ok">
                          <CheckCircleOutlined /> {unchanged.length} 项均与基线一致
                        </span>
                      )}
                    </div>

                    {(changed.length > 0 || other.length > 0) && (
                      <div className="bdc-cmd-list">
                        {changed.map((row, idx) => (
                          <CommandDiffRow key={`c-${row.command}-${idx}`} host={device.host} row={row} onFollowUp={onFollowUp} />
                        ))}
                        {other.map((row, idx) => (
                          <CommandDiffRow key={`o-${row.command}-${idx}`} host={device.host} row={row} onFollowUp={onFollowUp} />
                        ))}
                      </div>
                    )}

                    {unchanged.length > 0 && (
                      <div className="bdc-unchanged-strip">
                        无变化：{unchanged.map(c => c.command).join('、')}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </section>
        )
      })}
    </div>
  )
}
