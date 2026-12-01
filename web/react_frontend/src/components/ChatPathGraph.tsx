import React, { useEffect, useMemo, useState } from 'react'
import { Button, Segmented, Tooltip } from 'antd'
import {
  ArrowRightOutlined,
  CheckCircleFilled,
  CloseCircleFilled,
  CodeOutlined,
  ExclamationCircleFilled,
  LinkOutlined,
  MessageOutlined,
  SwapOutlined,
  WarningFilled,
} from '@ant-design/icons'
import { api } from '../config/api'
import {
  buildFollowUpPrompt,
  formatTranslation,
  parseTraceEvidence,
  type DeviceRole,
  type NormalizedBranch,
  type NormalizedDirection,
  type NormalizedHop,
  type NormalizedTrace,
  type Tone,
} from '../utils/parseTraceEvidence'
import type { Citation } from './EvidenceLinks'
import './ChatPathGraph.css'

interface ChatPathGraphProps {
  conversationId: string
  references: Citation[]
  onOpenRaw: (citation: Citation) => void
  onFollowUp?: (prompt: string) => void
}

interface LoadedItem {
  ref: Citation
  citation?: Citation
  traces: NormalizedTrace[]
  status: 'loading' | 'ready' | 'forbidden' | 'error'
}

function DeviceGlyph({ role }: { role: DeviceRole }) {
  if (role === 'firewall') {
    return (
      <svg className="cpg-glyph" viewBox="0 0 24 24" aria-hidden="true">
        <rect x="3" y="4" width="18" height="16" rx="3" fill="none" stroke="currentColor" strokeWidth="1.7" />
        <path d="M3 9.5h18M3 14.5h18M9 4v5.5M15 9.5v5M10 14.5V20" stroke="currentColor" strokeWidth="1.5" />
      </svg>
    )
  }
  if (role === 'router') {
    return (
      <svg className="cpg-glyph" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" strokeWidth="1.7" />
        <path d="M7.5 12h9M12 7.5v9M14.5 9.5 16.5 12l-2 2.5M9.5 9.5 7.5 12l2 2.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
  if (role === 'switch') {
    return (
      <svg className="cpg-glyph" viewBox="0 0 24 24" aria-hidden="true">
        <rect x="3" y="6" width="18" height="12" rx="2.5" fill="none" stroke="currentColor" strokeWidth="1.7" />
        <path d="M7 10h10M14.5 7.8 17 10l-2.5 2.2M17 14H7M9.5 11.8 7 14l2.5 2.2" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
  return (
    <svg className="cpg-glyph" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="4" y="5" width="16" height="14" rx="3" fill="none" stroke="currentColor" strokeWidth="1.7" />
      <circle cx="9" cy="12" r="1.4" fill="currentColor" />
      <circle cx="15" cy="12" r="1.4" fill="currentColor" />
    </svg>
  )
}

function StatusGlyph({ tone }: { tone: Tone }) {
  if (tone === 'ok') return <CheckCircleFilled className="cpg-status-icon is-ok" />
  if (tone === 'blocked') return <CloseCircleFilled className="cpg-status-icon is-blocked" />
  if (tone === 'warn') return <ExclamationCircleFilled className="cpg-status-icon is-warn" />
  return <WarningFilled className="cpg-status-icon is-neutral" />
}

function TraceCard({
  trace,
  citation,
  onOpenRaw,
  onFollowUp,
}: {
  trace: NormalizedTrace
  citation: Citation
  onOpenRaw: (c: Citation) => void
  onFollowUp?: (prompt: string) => void
}) {
  const defaultDir: 'forward' | 'reverse' =
    trace.forward.status === 'complete' && trace.reverse.status !== 'complete' ? 'reverse' : 'forward'
  const [dirKey, setDirKey] = useState<'forward' | 'reverse'>(defaultDir)
  const [branchIndex, setBranchIndex] = useState(0)
  const [selectedHop, setSelectedHop] = useState<number | null>(null)

  const direction: NormalizedDirection = dirKey === 'forward' ? trace.forward : trace.reverse
  const safeBranchIndex = Math.min(branchIndex, Math.max(direction.paths.length - 1, 0))
  const branch: NormalizedBranch | undefined = direction.paths[safeBranchIndex]
  const activeHop: NormalizedHop | undefined =
    selectedHop != null && branch ? branch.hops[selectedHop] : undefined

  const switchDir = (next: 'forward' | 'reverse') => {
    setDirKey(next)
    setBranchIndex(0)
    setSelectedHop(null)
  }

  return (
    <section className="cpg-card" aria-label={`路径图 ${trace.src} 到 ${trace.dst}`}>
      <header className="cpg-header">
        <div className="cpg-flow-meta">
          <span className="cpg-endpoints">
            <code>{trace.src}</code>
            <ArrowRightOutlined className="cpg-arrow-inline" />
            <code>{trace.dst}</code>
          </span>
          {trace.flowLabel && <span className="cpg-pill is-info">{trace.flowLabel}</span>}
          {trace.symmetric === true && <span className="cpg-pill is-neutral">双向对称</span>}
          {trace.symmetric === false && (
            <span className="cpg-pill is-warn">
              <SwapOutlined /> 非对称路径
            </span>
          )}
          {trace.networkName && <span className="cpg-network">{trace.networkName}</span>}
        </div>
        <div className="cpg-actions">
          <button
            type="button"
            className="cpg-raw-btn"
            onClick={() => onOpenRaw(citation)}
            title="打开原始路径证据 JSON"
          >
            <CodeOutlined /> 原始 JSON
          </button>
        </div>
      </header>

      <div className="cpg-toolbar">
        <Segmented
          size="small"
          value={dirKey}
          onChange={v => switchDir(v as 'forward' | 'reverse')}
          options={[
            {
              value: 'forward',
              label: (
                <span className="cpg-dir-opt">
                  <span className={`cpg-dot is-${trace.forward.statusTone}`} />
                  正向 · {trace.forward.statusLabel}
                </span>
              ),
            },
            {
              value: 'reverse',
              label: (
                <span className="cpg-dir-opt">
                  <span className={`cpg-dot is-${trace.reverse.statusTone}`} />
                  反向 · {trace.reverse.statusLabel}
                </span>
              ),
            },
          ]}
        />
        {direction.paths.length > 1 && (
          <div className="cpg-branches" role="tablist" aria-label="等价路径分支">
            {direction.paths.map((p, idx) => (
              <button
                key={idx}
                type="button"
                role="tab"
                aria-selected={safeBranchIndex === idx}
                className={`cpg-branch-btn${safeBranchIndex === idx ? ' is-active' : ''}`}
                onClick={() => {
                  setBranchIndex(idx)
                  setSelectedHop(null)
                }}
              >
                <span className={`cpg-dot is-${p.endTone}`} />
                路径 {idx + 1}
              </button>
            ))}
          </div>
        )}
      </div>

      {direction.translated && (direction.translated.src || direction.translated.dst) && (
        <div className="cpg-subnote">
          回程按正向 NAT 会话推导：
          <code>{direction.translated.src || direction.from}</code> →{' '}
          <code>{direction.translated.dst || direction.to}</code>
        </div>
      )}

      <div className="cpg-track-wrap">
        <div className="cpg-track" role="list" aria-label="路径跳点">
          {/* Source endpoint */}
          <div className="cpg-endpoint-node" role="listitem">
            <span className="cpg-endpoint-tag">{dirKey === 'forward' ? '源端' : '回程源'}</span>
            <code className="cpg-endpoint-ip">{direction.from}</code>
          </div>

          {branch && branch.hops.length > 0 ? (
            <>
              {branch.hops.map((hop, idx) => {
                const selected = selectedHop === idx
                const prevHop = idx > 0 ? branch.hops[idx - 1] : null
                const edgeRoute =
                  idx > 0 && prevHop?.route?.prefix
                    ? prevHop.route.prefix
                    : idx === 0 && hop.inInterface
                      ? hop.inInterface
                      : ''
                const edgeProto =
                  idx > 0 && prevHop?.route?.protocol
                    ? prevHop.route.protocol.replace(/^ietf-[^:]+:/, '')
                    : ''

                return (
                  <React.Fragment key={`${dirKey}-${safeBranchIndex}-${idx}`}>
                    {/* Connector before this hop */}
                    <div className="cpg-edge" aria-hidden="true">
                      {prevHop?.l2VlanDrop && (
                        <Tooltip
                          title={`二层未放行 VLAN ${prevHop.l2VlanDrop.vlan ?? ''}${prevHop.l2VlanDrop.port ? `（${prevHop.l2VlanDrop.port}）` : ''}`}
                        >
                          <span className="cpg-edge-alert is-blocked">
                            VLAN {prevHop.l2VlanDrop.vlan ?? '?'} 未放行
                          </span>
                        </Tooltip>
                      )}
                      {prevHop?.inlineManuals.map((m, mIdx) => (
                        <span key={mIdx} className="cpg-manual-inline">
                          <span className="cpg-manual-badge">{m.roleLabel}</span>
                          <strong>{m.name}</strong>
                          {m.mgmtUrl && (
                            <a href={m.mgmtUrl} target="_blank" rel="noopener noreferrer" title="打开 Web 管理">
                              <LinkOutlined />
                            </a>
                          )}
                        </span>
                      ))}
                      {edgeRoute && <code className="cpg-edge-if" title={edgeRoute}>{edgeRoute}</code>}
                      <div className={`cpg-edge-line${prevHop?.l2VlanDrop ? ' is-broken' : ''}`}>
                        <span className="cpg-edge-arrow" />
                      </div>
                      {edgeProto && <span className="cpg-edge-route">{edgeProto}</span>}
                    </div>

                    {/* Hop card */}
                    <button
                      type="button"
                      role="listitem"
                      aria-expanded={selected}
                      className={`cpg-hop is-${hop.tone}${selected ? ' is-selected' : ''}`}
                      onClick={() => setSelectedHop(selected ? null : idx)}
                    >
                      <div className="cpg-hop-head">
                        <span className={`cpg-hop-icon is-${hop.tone}`}>
                          <DeviceGlyph role={hop.device.role} />
                        </span>
                        <div className="cpg-hop-id">
                          <span className="cpg-hop-name" title={hop.device.name}>
                            {hop.device.name}
                          </span>
                          {hop.device.address && <code className="cpg-hop-ip">{hop.device.address}</code>}
                        </div>
                        <span className="cpg-hop-seq">#{idx + 1}</span>
                      </div>

                      {(hop.inInterface || hop.outInterface) && (
                        <div className="cpg-hop-ifs">
                          <code>{hop.inInterface || '本机'}</code>
                          <span>→</span>
                          <code>{hop.outInterface || '—'}</code>
                        </div>
                      )}

                      {hop.badges.length > 0 && (
                        <div className="cpg-hop-badges">
                          {hop.badges.slice(0, 3).map((b, bIdx) => (
                            <span key={bIdx} className={`cpg-pill is-${b.tone}`} title={b.title || b.text}>
                              {b.text}
                            </span>
                          ))}
                          {hop.badges.length > 3 && (
                            <span className="cpg-pill is-neutral">+{hop.badges.length - 3}</span>
                          )}
                        </div>
                      )}
                    </button>
                  </React.Fragment>
                )
              })}

              {/* Final edge into outcome node */}
              <div className="cpg-edge" aria-hidden="true">
                {branch.hops[branch.hops.length - 1]?.l2VlanDrop && (
                  <span className="cpg-edge-alert is-blocked">
                    VLAN {branch.hops[branch.hops.length - 1].l2VlanDrop!.vlan ?? '?'} 未放行
                  </span>
                )}
                {branch.hops[branch.hops.length - 1]?.outInterface && (
                  <code className="cpg-edge-if">{branch.hops[branch.hops.length - 1].outInterface}</code>
                )}
                <div className={`cpg-edge-line${branch.endTone === 'blocked' ? ' is-broken' : ''}`}>
                  <span className="cpg-edge-arrow" />
                </div>
              </div>

              <div className={`cpg-outcome is-${branch.endTone}`} role="listitem">
                <div className="cpg-outcome-title">
                  <StatusGlyph tone={branch.endTone} />
                  <span>{branch.endLabel}</span>
                </div>
                <code className="cpg-endpoint-ip">{direction.to}</code>
                {branch.endDetail && <span className="cpg-outcome-detail">{branch.endDetail}</span>}
              </div>
            </>
          ) : (
            <>
              <div className="cpg-edge" aria-hidden="true">
                <div className="cpg-edge-line is-broken">
                  <span className="cpg-edge-arrow" />
                </div>
              </div>
              <div className={`cpg-outcome is-${direction.statusTone}`} role="listitem">
                <div className="cpg-outcome-title">
                  <StatusGlyph tone={direction.statusTone} />
                  <span>{direction.statusLabel}</span>
                </div>
                <code className="cpg-endpoint-ip">{direction.to}</code>
                {direction.note && <span className="cpg-outcome-detail">{direction.note}</span>}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Direction-level gaps if any */}
      {direction.gaps.length > 0 && (
        <div className="cpg-dir-gaps">
          {direction.gaps.map((g, i) => (
            <span key={i} className="cpg-gap-chip">
              {g.label}
              {g.detail ? `：${g.detail}` : ''}
            </span>
          ))}
        </div>
      )}

      {/* Selected hop detail drawer */}
      {activeHop && (
        <div className="cpg-detail" role="region" aria-label={`${activeHop.device.name} 跳点详情`}>
          <div className="cpg-detail-head">
            <div>
              <strong>
                跳 #{activeHop.index + 1} · {activeHop.device.name}
              </strong>
              {activeHop.device.address && <code className="cpg-detail-ip">{activeHop.device.address}</code>}
              {(activeHop.device.vendor || activeHop.device.model) && (
                <span className="cpg-detail-model">
                  {[activeHop.device.vendor, activeHop.device.model, activeHop.device.softwareVersion]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              )}
            </div>
            <div className="cpg-detail-actions">
              {onFollowUp && (
                <Button
                  size="small"
                  type="primary"
                  icon={<MessageOutlined />}
                  onClick={() => onFollowUp(buildFollowUpPrompt(trace, direction, activeHop))}
                >
                  追问这台设备
                </Button>
              )}
              <Button size="small" onClick={() => setSelectedHop(null)}>
                收起
              </Button>
            </div>
          </div>

          <dl className="cpg-detail-grid">
            <div>
              <dt>入 / 出接口</dt>
              <dd>
                <code>{activeHop.inInterface || '本机起源'}</code> →{' '}
                <code>{activeHop.outInterface || '本机终结 / 无'}</code>
                {activeHop.vrf !== 'default' && <span className="cpg-muted">（VRF: {activeHop.vrf}）</span>}
              </dd>
            </div>
            {activeHop.route && (
              <div>
                <dt>命中路由</dt>
                <dd>
                  <code>{activeHop.route.prefix || '—'}</code>
                  {activeHop.route.protocol && (
                    <span className="cpg-muted"> · {activeHop.route.protocol.replace(/^ietf-[^:]+:/, '')}</span>
                  )}
                  {activeHop.nextHop && (
                    <>
                      {' '}
                      下一跳 <code>{activeHop.nextHop}</code>
                    </>
                  )}
                </dd>
              </div>
            )}
            {activeHop.securityPolicy && (
              <div>
                <dt>防火墙安全策略</dt>
                <dd>
                  <span
                    className={`cpg-pill is-${activeHop.securityPolicy.result === 'deny' ? 'blocked' : activeHop.securityPolicy.result === 'permit' ? 'ok' : 'warn'}`}
                  >
                    {activeHop.securityPolicy.result}
                  </span>{' '}
                  规则 <code>{activeHop.securityPolicy.rule || 'default'}</code>
                  {(activeHop.securityPolicy.sourceZone || activeHop.securityPolicy.destinationZone) && (
                    <span className="cpg-muted">
                      {' '}
                      （{activeHop.securityPolicy.sourceZone || '?'} → {activeHop.securityPolicy.destinationZone || '?'}）
                    </span>
                  )}
                  {activeHop.securityPolicy.basis === 'stateful_session' && (
                    <span className="cpg-muted"> · 状态会话放行</span>
                  )}
                </dd>
              </div>
            )}
            {activeHop.translations.length > 0 && (
              <div>
                <dt>NAT 转换</dt>
                <dd>
                  {activeHop.translations.map((tr, i) => (
                    <div key={i}>{formatTranslation(tr)}</div>
                  ))}
                </dd>
              </div>
            )}
            {activeHop.filters.length > 0 && (
              <div>
                <dt>接口 ACL</dt>
                <dd>
                  {activeHop.filters.map((f, i) => (
                    <div key={i}>
                      <code>{f.interface}</code> ({f.direction}) · ACL <code>{f.acl}</code> →{' '}
                      <strong>{f.result}</strong>
                      {f.rule != null ? ` (rule ${f.rule})` : ''}
                    </div>
                  ))}
                </dd>
              </div>
            )}
            {activeHop.interfaceAlerts.length > 0 && (
              <div>
                <dt>接口状态异常</dt>
                <dd className="cpg-text-blocked">{activeHop.interfaceAlerts.join('；')}</dd>
              </div>
            )}
            {activeHop.gaps.length > 0 && (
              <div className="is-wide">
                <dt>缺口与提示</dt>
                <dd>
                  <ul className="cpg-gap-list">
                    {activeHop.gaps.map((g, i) => (
                      <li key={i}>
                        {g.label}
                        {g.detail ? `（${g.detail}）` : ''}
                        {g.manualNode?.mgmtUrl && (
                          <>
                            {' '}
                            <a href={g.manualNode.mgmtUrl} target="_blank" rel="noopener noreferrer">
                              打开 Web 管理
                            </a>
                          </>
                        )}
                      </li>
                    ))}
                  </ul>
                </dd>
              </div>
            )}
            {activeHop.notObserved.length > 0 && (
              <div className="is-wide">
                <dt>未采集表项</dt>
                <dd className="cpg-muted">
                  {activeHop.notObserved.join('、')}（未采集不等于未配置，可点击「追问这台设备」登录核实）
                </dd>
              </div>
            )}
          </dl>
        </div>
      )}
    </section>
  )
}

export default function ChatPathGraph({
  conversationId,
  references,
  onOpenRaw,
  onFollowUp,
}: ChatPathGraphProps) {
  const traceRefs = useMemo(
    () => references.filter(ref => ref.kind === 'business' && ref.tool === 'topology__trace_path'),
    [references],
  )
  const [items, setItems] = useState<LoadedItem[]>([])

  useEffect(() => {
    if (!conversationId || !traceRefs.length) {
      setItems([])
      return
    }
    let disposed = false
    setItems(traceRefs.map(ref => ({ ref, traces: [], status: 'loading' })))

    void Promise.all(
      traceRefs.map(async ref => {
        try {
          const { data } = await api.get<Citation>(
            `/apps/assistant/conversations/${encodeURIComponent(conversationId)}/citations/${encodeURIComponent(ref.id)}`,
          )
          const traces = parseTraceEvidence(data.excerpt || '')
          return { ref, citation: data, traces, status: 'ready' as const }
        } catch (err: unknown) {
          const code = (err as { response?: { status?: number } })?.response?.status
          return {
            ref,
            traces: [],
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
  }, [conversationId, traceRefs])

  if (!traceRefs.length) return null

  return (
    <div className="cpg-stack" aria-label="计算路径可视化">
      {items.map(item => {
        if (item.status === 'loading') {
          return (
            <div key={item.ref.id} className="cpg-placeholder">
              正在加载路径图…
            </div>
          )
        }
        if (item.status === 'forbidden') {
          return (
            <div key={item.ref.id} className="cpg-placeholder is-muted">
              当前账号暂无拓扑查看权限，无法展开路径图。
            </div>
          )
        }
        if (item.status === 'error' || !item.citation || !item.traces.length) {
          return null
        }
        return item.traces.map((trace, idx) => (
          <TraceCard
            key={`${item.ref.id}-${idx}`}
            trace={trace}
            citation={item.citation!}
            onOpenRaw={onOpenRaw}
            onFollowUp={onFollowUp}
          />
        ))
      })}
    </div>
  )
}
