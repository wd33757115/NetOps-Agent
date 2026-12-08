// SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
// SPDX-License-Identifier: Apache-2.0

import React, { useEffect, useMemo, useState } from 'react'
import {
  CheckCircleOutlined,
  CodeOutlined,
  DeploymentUnitOutlined,
  SwapOutlined,
  WarningOutlined,
} from '@ant-design/icons'
import { api } from '../config/api'
import type { Citation } from './EvidenceLinks'
import './ChatPcapCard.css'

export interface PcapLatencyStats {
  samples: number
  min: number
  p50: number
  p95: number
  max: number
}

export interface PcapAnomalyItem {
  kind: string
  severity: 'critical' | 'warning' | 'info' | string
  title: string
  count: number
  affected_streams?: number[]
  sample_frames?: number[]
  detail: string
}

export interface PcapFlowItem {
  stream_id: number
  proto: string
  client: string
  server: string
  packets: number
  bytes: number
  state?: string
  retrans?: number
  rst_by?: string
  zero_win_by?: string[]
  handshake_rtt_ms?: number
  app_latency_ms?: number
  first_frame?: number
  last_frame?: number
}

export interface PcapSummaryPayload {
  kind: 'summary'
  file: {
    file_id: string
    name: string
    size_bytes?: number
    analyzed_packets: number
    truncated?: boolean
    duration_seconds?: number
    focus_filter?: string | null
  }
  protocols?: Array<{ protocol: string; packets: number; bytes: number; pct: number }>
  latency_profile?: {
    tcp_handshake_rtt_ms?: PcapLatencyStats | null
    app_response_ms?: PcapLatencyStats | null
    dns_rtt_ms?: PcapLatencyStats | null
  }
  anomalies?: PcapAnomalyItem[]
  top_flows?: PcapFlowItem[]
  verdict_facts?: string[]
}

export interface PcapComparePayload {
  kind: 'compare'
  source: { file_id: string; name: string; packets: number }
  target: { file_id: string; name: string; packets: number }
  matched_count: number
  only_in_source_count: number
  only_in_target_count: number
  loss_rate_pct: number
  ttl_delta?: number | null
  nat_detected?: boolean
  nat_translations?: string[]
  size_profile?: {
    matched_avg_len?: number | null
    matched_max_len?: number | null
    dropped_avg_len?: number | null
    dropped_max_len?: number | null
    large_packet_drop_suspected?: boolean
  }
  sample_dropped_frames?: Array<{ frame: number; proto: string; len: number; flags?: string | null }>
  verdict_facts?: string[]
}

export type PcapPayload = PcapSummaryPayload | PcapComparePayload

interface LoadedPcap {
  ref: Citation
  citation?: Citation
  payload?: PcapPayload
  status: 'loading' | 'ready' | 'forbidden' | 'error'
}

const FLOW_STATE_LABEL: Record<string, { text: string; tone: string }> = {
  syn_no_response: { text: 'SYN无应答', tone: 'is-fault' },
  reset_by_server: { text: '服务端RST', tone: 'is-fault' },
  reset_by_client: { text: '客户端RST', tone: 'is-warn' },
  reset: { text: 'RST重置', tone: 'is-warn' },
  established: { text: '已建立', tone: 'is-ok' },
  closed: { text: '已关闭', tone: 'is-muted' },
  midstream: { text: '中途捕获', tone: 'is-muted' },
}

export function parsePcapEvidence(excerpt: string, tool?: string): PcapPayload | null {
  if (!excerpt || !excerpt.trim().startsWith('{')) return null
  try {
    const parsed = JSON.parse(excerpt)
    const root = parsed?.data ?? parsed
    if (!root || typeof root !== 'object') return null
    if (
      (tool === 'assistant__pcap_compare' || (root.source && root.target && typeof root.matched_count === 'number')) &&
      root.source?.name &&
      root.target?.name
    ) {
      return { kind: 'compare', ...(root as Omit<PcapComparePayload, 'kind'>) }
    }
    if (root.file && typeof root.file.name === 'string' && typeof root.file.analyzed_packets === 'number') {
      return { kind: 'summary', ...(root as Omit<PcapSummaryPayload, 'kind'>) }
    }
    return null
  } catch {
    return null
  }
}

function formatMs(val?: number | null): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—'
  return val >= 1000 ? `${(val / 1000).toFixed(2)}s` : `${val}ms`
}

export default function ChatPcapCard({
  conversationId,
  references,
  onOpenRaw,
}: {
  conversationId: string
  references: Citation[]
  onOpenRaw: (citation: Citation) => void
}) {
  const pcapRefs = useMemo(
    () =>
      references.filter(
        ref =>
          ref.kind === 'business' &&
          (ref.tool === 'assistant__pcap_summary' || ref.tool === 'assistant__pcap_compare'),
      ),
    [references],
  )
  const [items, setItems] = useState<LoadedPcap[]>([])

  useEffect(() => {
    if (!conversationId || !pcapRefs.length) {
      setItems([])
      return
    }
    let disposed = false
    setItems(pcapRefs.map(ref => ({ ref, status: 'loading' })))

    void Promise.all(
      pcapRefs.map(async ref => {
        try {
          const { data } = await api.get<Citation>(
            `/apps/assistant/conversations/${encodeURIComponent(conversationId)}/citations/${encodeURIComponent(ref.id)}`,
          )
          const payload = parsePcapEvidence(data.excerpt || '', ref.tool)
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
  }, [conversationId, pcapRefs])

  if (!pcapRefs.length) return null

  return (
    <div className="pcp-stack" aria-label="离线抓包分析卡片">
      {items.map(item => {
        if (item.status === 'loading') {
          return (
            <div key={item.ref.id} className="pcp-placeholder">
              正在加载抓包分析结果…
            </div>
          )
        }
        if (item.status === 'forbidden') {
          return (
            <div key={item.ref.id} className="pcp-placeholder">
              当前账号暂无查看该抓包证据的权限。
            </div>
          )
        }
        if (item.status !== 'ready' || !item.citation || !item.payload) return null

        const { payload, citation } = item

        if (payload.kind === 'compare') {
          const hasLoss = payload.only_in_source_count > 0 || payload.only_in_target_count > 0
          return (
            <section key={item.ref.id} className="pcp-card">
              <header className="pcp-header">
                <div className="pcp-title-group">
                  <SwapOutlined className="pcp-icon" aria-hidden="true" />
                  <span className="pcp-title">双端抓包对齐</span>
                  <code className="pcp-file-tag">{payload.source.name}</code>
                  <span className="pcp-arrow">⇄</span>
                  <code className="pcp-file-tag">{payload.target.name}</code>
                  {payload.nat_detected && <span className="pcp-pill is-warn">NAT 穿透对齐</span>}
                </div>
                <button
                  type="button"
                  className="pcp-raw-btn"
                  onClick={() => onOpenRaw(citation)}
                  title="查看原始抓包对比证据"
                >
                  <CodeOutlined /> 原始证据
                </button>
              </header>

              <div className="pcp-body">
                <div className="pcp-metric-grid">
                  <div className="pcp-metric-box">
                    <span className="pcp-metric-label">双端匹配</span>
                    <strong className="pcp-metric-val">{payload.matched_count}</strong>
                  </div>
                  <div className={`pcp-metric-box ${payload.only_in_source_count > 0 ? 'is-fault' : ''}`}>
                    <span className="pcp-metric-label">正向中途丢失</span>
                    <strong className="pcp-metric-val">
                      {payload.only_in_source_count}
                      <span className="pcp-metric-sub"> ({payload.loss_rate_pct}%)</span>
                    </strong>
                  </div>
                  <div className={`pcp-metric-box ${payload.only_in_target_count > 0 ? 'is-warn' : ''}`}>
                    <span className="pcp-metric-label">仅对端出现</span>
                    <strong className="pcp-metric-val">{payload.only_in_target_count}</strong>
                  </div>
                  <div className="pcp-metric-box">
                    <span className="pcp-metric-label">TTL 跳数差</span>
                    <strong className="pcp-metric-val">
                      {typeof payload.ttl_delta === 'number'
                        ? payload.ttl_delta < 0
                          ? `${payload.ttl_delta} (${Math.abs(payload.ttl_delta)}跳)`
                          : String(payload.ttl_delta)
                        : '—'}
                    </strong>
                  </div>
                </div>

                {payload.size_profile?.large_packet_drop_suspected && (
                  <div className="pcp-alert-strip is-fault">
                    <WarningOutlined />
                    <span>
                      丢失包集中于大包（平均 {payload.size_profile.dropped_avg_len} B / 最大 {payload.size_profile.dropped_max_len} B），
                      而通过包最大仅 {payload.size_profile.matched_max_len} B，高度疑似路径 MTU 黑洞。
                    </span>
                  </div>
                )}

                {payload.verdict_facts && payload.verdict_facts.length > 0 && (
                  <ul className="pcp-facts">
                    {payload.verdict_facts.map((fact, idx) => (
                      <li key={idx}>{fact}</li>
                    ))}
                  </ul>
                )}

                {hasLoss && payload.sample_dropped_frames && payload.sample_dropped_frames.length > 0 && (
                  <div className="pcp-frames-strip">
                    <span className="pcp-strip-label">正向丢失样本帧：</span>
                    {payload.sample_dropped_frames.slice(0, 8).map(f => (
                      <span key={f.frame} className="pcp-frame-chip">
                        #{f.frame} · {f.len}B{f.flags ? ` · ${f.flags}` : ''}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </section>
          )
        }

        // Summary view
        const anomalies = payload.anomalies || []
        const flows = payload.top_flows || []
        const hs = payload.latency_profile?.tcp_handshake_rtt_ms
        const app = payload.latency_profile?.app_response_ms
        const dns = payload.latency_profile?.dns_rtt_ms
        const hasLatency = Boolean(hs || app || dns)

        return (
          <section key={item.ref.id} className="pcp-card">
            <header className="pcp-header">
              <div className="pcp-title-group">
                <DeploymentUnitOutlined className="pcp-icon" aria-hidden="true" />
                <span className="pcp-title">抓包分析</span>
                <code className="pcp-file-tag">{payload.file.name}</code>
                <span className="pcp-pill">
                  {payload.file.analyzed_packets} 包
                  {typeof payload.file.duration_seconds === 'number' ? ` · ${payload.file.duration_seconds}s` : ''}
                  {payload.file.truncated ? '（已截断）' : ''}
                </span>
              </div>
              <button
                type="button"
                className="pcp-raw-btn"
                onClick={() => onOpenRaw(citation)}
                title="查看原始抓包分析证据"
              >
                <CodeOutlined /> 原始证据
              </button>
            </header>

            <div className="pcp-body">
              {hasLatency && (
                <div className="pcp-latency-bar">
                  {hs && (
                    <div className="pcp-latency-item">
                      <span className="pcp-latency-label">网络握手 RTT</span>
                      <span className="pcp-latency-val">
                        中位 {formatMs(hs.p50)} / 峰值 {formatMs(hs.max)}
                      </span>
                    </div>
                  )}
                  {app && (
                    <div className={`pcp-latency-item ${app.max >= 500 ? 'is-warn' : ''}`}>
                      <span className="pcp-latency-label">应用响应耗时</span>
                      <span className="pcp-latency-val">
                        中位 {formatMs(app.p50)} / 峰值 {formatMs(app.max)}
                      </span>
                    </div>
                  )}
                  {dns && (
                    <div className="pcp-latency-item">
                      <span className="pcp-latency-label">DNS 耗时</span>
                      <span className="pcp-latency-val">中位 {formatMs(dns.p50)}</span>
                    </div>
                  )}
                </div>
              )}

              {anomalies.length === 0 ? (
                <div className="pcp-ok-strip">
                  <CheckCircleOutlined /> 未检出 TCP 建连黑洞、RST、重传、零窗口、PMTU 或 TLS/DNS 异常
                </div>
              ) : (
                <div className="pcp-anomaly-list">
                  {anomalies.slice(0, 6).map((a, idx) => {
                    const isCrit = a.severity === 'critical'
                    return (
                      <div key={`${a.kind}-${idx}`} className={`pcp-anomaly-row ${isCrit ? 'is-fault' : 'is-warn'}`}>
                        <div className="pcp-anomaly-head">
                          <span className="pcp-anomaly-title">
                            <WarningOutlined /> {a.title}
                          </span>
                          <span className={`pcp-count-pill ${isCrit ? 'is-fault' : 'is-warn'}`}>×{a.count}</span>
                        </div>
                        <p className="pcp-anomaly-detail">{a.detail}</p>
                        {a.sample_frames && a.sample_frames.length > 0 && (
                          <div className="pcp-frames-strip">
                            <span className="pcp-strip-label">样本帧：</span>
                            {a.sample_frames.slice(0, 6).map(f => (
                              <span key={f} className="pcp-frame-chip">#{f}</span>
                            ))}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}

              {flows.length > 0 && (
                <div className="pcp-table-wrap">
                  <table className="pcp-table">
                    <thead>
                      <tr>
                        <th>流 #</th>
                        <th>会话（客户端 → 服务端）</th>
                        <th>状态</th>
                        <th className="is-num">包数</th>
                        <th className="is-num">重传</th>
                        <th className="is-num">握手 RTT</th>
                        <th className="is-num">应用耗时</th>
                      </tr>
                    </thead>
                    <tbody>
                      {flows.slice(0, 6).map(flow => {
                        const st = flow.state ? FLOW_STATE_LABEL[flow.state] : undefined
                        return (
                          <tr key={`${flow.proto}-${flow.stream_id}`}>
                            <td className="is-mono">#{flow.stream_id}</td>
                            <td className="pcp-flow-ep">
                              <code>{flow.client}</code>
                              <span className="pcp-arrow">→</span>
                              <code>{flow.server}</code>
                            </td>
                            <td>
                              {st ? (
                                <span className={`pcp-state-tag ${st.tone}`}>{st.text}</span>
                              ) : (
                                <span className="pcp-state-tag is-muted">{flow.proto}</span>
                              )}
                            </td>
                            <td className="is-num">{flow.packets}</td>
                            <td className="is-num">{flow.retrans ?? 0}</td>
                            <td className="is-num">{formatMs(flow.handshake_rtt_ms)}</td>
                            <td className="is-num">{formatMs(flow.app_latency_ms)}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>
        )
      })}
    </div>
  )
}
