// SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
// SPDX-License-Identifier: Apache-2.0

import React, { useEffect, useMemo, useState } from 'react'
import {
  CheckCircleOutlined,
  ClockCircleOutlined,
  CodeOutlined,
  ThunderboltOutlined,
  WarningOutlined,
} from '@ant-design/icons'
import { api } from '../config/api'
import type { Citation } from './EvidenceLinks'
import './ChatDeltaSampleCard.css'

export interface NumericDeltaRow {
  scope?: string
  metric: string
  before: number
  after: number
  delta: number
  rate_per_sec?: number
  category?: 'fault_counter' | 'traffic_counter' | string
}

export interface StableCounterRow {
  scope?: string
  metric: string
  value: number
  delta: number
}

export interface DeltaCommandItem {
  command: string
  status: string
  summary?: string
  elapsed_seconds?: number
  numeric_deltas?: NumericDeltaRow[]
  numeric_deltas_total?: number
  stable_nonzero_counters?: StableCounterRow[]
  structural_changes?: string[]
  diff?: string[]
  reason?: string
}

export interface DeltaSamplePayload {
  host: string
  platform?: string
  mode?: 'passive' | 'triggered' | string
  actual_interval_seconds?: number
  requested_interval_seconds?: number
  observed_at?: string
  trigger?: {
    command: string
    status?: string
    output?: string
  }
  commands: DeltaCommandItem[]
}

interface LoadedDelta {
  ref: Citation
  citation?: Citation
  payload?: DeltaSamplePayload
  status: 'loading' | 'ready' | 'forbidden' | 'error'
}

export function parseDeltaSampleEvidence(excerpt: string): DeltaSamplePayload | null {
  if (!excerpt || !excerpt.trim().startsWith('{')) return null
  try {
    const parsed = JSON.parse(excerpt)
    const root = parsed?.data ?? parsed
    if (!root || typeof root !== 'object' || typeof root.host !== 'string' || !Array.isArray(root.commands)) {
      return null
    }
    return root as DeltaSamplePayload
  } catch {
    return null
  }
}

function formatSigned(val: number): string {
  return val > 0 ? `+${val}` : String(val)
}

export default function ChatDeltaSampleCard({
  conversationId,
  references,
  onOpenRaw,
}: {
  conversationId: string
  references: Citation[]
  onOpenRaw: (citation: Citation) => void
}) {
  const deltaRefs = useMemo(
    () => references.filter(ref => ref.kind === 'business' && ref.tool === 'device_access__delta_sample'),
    [references],
  )
  const [items, setItems] = useState<LoadedDelta[]>([])

  useEffect(() => {
    if (!conversationId || !deltaRefs.length) {
      setItems([])
      return
    }
    let disposed = false
    setItems(deltaRefs.map(ref => ({ ref, status: 'loading' })))

    void Promise.all(
      deltaRefs.map(async ref => {
        try {
          const { data } = await api.get<Citation>(
            `/apps/assistant/conversations/${encodeURIComponent(conversationId)}/citations/${encodeURIComponent(ref.id)}`,
          )
          const payload = parseDeltaSampleEvidence(data.excerpt || '')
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
  }, [conversationId, deltaRefs])

  if (!deltaRefs.length) return null

  return (
    <div className="dsc-stack" aria-label="时间差分取证卡片">
      {items.map(item => {
        if (item.status === 'loading') {
          return (
            <div key={item.ref.id} className="dsc-placeholder">
              正在加载时间差分取证结果…
            </div>
          )
        }
        if (item.status === 'forbidden') {
          return (
            <div key={item.ref.id} className="dsc-placeholder">
              当前账号暂无设备诊断查看权限，无法展开差分卡片。
            </div>
          )
        }
        if (item.status !== 'ready' || !item.citation || !item.payload) return null

        const { payload, citation } = item
        const interval = payload.actual_interval_seconds ?? payload.requested_interval_seconds
        const isTriggered = payload.mode === 'triggered' || Boolean(payload.trigger?.command)

        return (
          <section key={item.ref.id} className="dsc-card">
            <header className="dsc-header">
              <div className="dsc-title-group">
                {isTriggered ? (
                  <ThunderboltOutlined className="dsc-icon" aria-hidden="true" />
                ) : (
                  <ClockCircleOutlined className="dsc-icon" aria-hidden="true" />
                )}
                <span className="dsc-title">时间差分取证</span>
                <code className="dsc-host">{payload.host}</code>
                <span className="dsc-pill">
                  {isTriggered ? '触发因果采样' : '被动差分采样'}
                  {interval ? ` · ${interval}s` : ''}
                </span>
              </div>
              <button
                type="button"
                className="dsc-raw-btn"
                onClick={() => onOpenRaw(citation)}
                title="查看原始时间差分证据"
              >
                <CodeOutlined /> 原始证据
              </button>
            </header>

            {payload.trigger?.command && (
              <div className="dsc-trigger-bar">
                <span className="dsc-trigger-label">触发探测</span>
                <code>{payload.trigger.command}</code>
                {payload.trigger.status && (
                  <span className={`dsc-status-tag is-${payload.trigger.status}`}>
                    {payload.trigger.status === 'succeeded'
                      ? '已执行'
                      : payload.trigger.status === 'failed'
                        ? '执行失败'
                        : payload.trigger.status === 'skipped' || payload.trigger.status === 'not_executed'
                          ? '未执行'
                          : payload.trigger.status}
                  </span>
                )}
              </div>
            )}

            <div className="dsc-cmd-list">
              {payload.commands.map((cmd, idx) => {
                const deltas = cmd.numeric_deltas || []
                const stable = cmd.stable_nonzero_counters || []
                const hasFaultDelta = deltas.some(d => d.category === 'fault_counter' && d.delta > 0)

                return (
                  <div key={`${cmd.command}-${idx}`} className="dsc-cmd-block">
                    <div className="dsc-cmd-head">
                      <code className="dsc-cmd-name">{cmd.command}</code>
                      {cmd.status === 'changed' ? (
                        <span className={`dsc-status-pill ${hasFaultDelta ? 'is-fault' : 'is-changed'}`}>
                          {hasFaultDelta && <WarningOutlined />}
                          {hasFaultDelta ? '检测到异常计数增长' : `${deltas.length || 1} 项动态变化`}
                        </span>
                      ) : cmd.status === 'unchanged' ? (
                        <span className="dsc-status-pill is-stable">
                          <CheckCircleOutlined /> 窗口内无增长
                        </span>
                      ) : cmd.status === 'failed' ? (
                        <span className="dsc-status-pill is-fault">
                          <WarningOutlined /> 采样失败
                        </span>
                      ) : (
                        <span className="dsc-status-pill is-muted">
                          {cmd.status === 'unavailable' ? '不可比对' : cmd.status}
                        </span>
                      )}
                    </div>

                    {cmd.summary && <p className="dsc-cmd-summary">{cmd.summary}</p>}
                    {cmd.reason && <p className="dsc-cmd-summary">{cmd.reason}</p>}

                    {deltas.length > 0 && (
                      <div className="dsc-table-wrap">
                        <table className="dsc-table">
                          <thead>
                            <tr>
                              <th>指标 / 条目</th>
                              <th className="is-num">T1</th>
                              <th className="is-num">T2</th>
                              <th className="is-num">差值 Δ</th>
                              <th className="is-num">速率</th>
                            </tr>
                          </thead>
                          <tbody>
                            {deltas.slice(0, 12).map((row, rIdx) => {
                              const isFault = row.category === 'fault_counter' && row.delta > 0
                              const metricName =
                                row.scope && row.scope !== 'line'
                                  ? `${row.scope} · ${row.metric}`
                                  : row.metric
                              return (
                                <tr key={`${metricName}-${rIdx}`} className={isFault ? 'is-fault-row' : ''}>
                                  <td className="dsc-metric-cell">{metricName}</td>
                                  <td className="is-num">{row.before}</td>
                                  <td className="is-num">{row.after}</td>
                                  <td className="is-num">
                                    <span className={`dsc-delta-badge ${isFault ? 'is-fault' : row.delta > 0 ? 'is-up' : 'is-down'}`}>
                                      {formatSigned(row.delta)}
                                    </span>
                                  </td>
                                  <td className="is-num dsc-rate-cell">
                                    {typeof row.rate_per_sec === 'number' ? `${formatSigned(row.rate_per_sec)}/s` : '—'}
                                  </td>
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}

                    {stable.length > 0 && (
                      <div className="dsc-stable-strip">
                        <span className="dsc-stable-label">历史累计（窗口内 Δ=0）：</span>
                        {stable.map((s, sIdx) => (
                          <span key={`${s.metric}-${sIdx}`} className="dsc-stable-chip">
                            {s.scope ? `${s.scope}·` : ''}{s.metric}={s.value} (Δ=0)
                          </span>
                        ))}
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
