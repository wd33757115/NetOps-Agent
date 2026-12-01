import React, { useState } from 'react'
import { Collapse, Drawer, Empty, Segmented, Space, Tag } from 'antd'

interface FieldChange {
  field: string
  before: unknown
  after: unknown
}

export interface SnapshotDiffData {
  before_snapshot_id?: string
  after_snapshot_id?: string
  before_created_at?: string
  after_created_at?: string
  summary?: {
    nodes_added: number
    nodes_removed: number
    nodes_changed: number
    links_added: number
    links_removed: number
    links_changed: number
  }
  node_details?: {
    added: { id: string; name?: string; address?: string; identity_status?: string }[]
    removed: { id: string; name?: string; address?: string; identity_status?: string }[]
    changed: { id: string; name?: string; address?: string; changes: FieldChange[] }[]
  }
  link_details?: {
    added: { id: string; source: string; target: string; label?: string; state?: string }[]
    removed: { id: string; source: string; target: string; label?: string; state?: string }[]
    changed: { id: string; source: string; target: string; label?: string; changes: FieldChange[] }[]
  }
  device_changes?: {
    address: string
    name: string
    presence: 'added' | 'removed' | 'both'
    before_observed_at?: string | null
    after_observed_at?: string | null
    interfaces: { interface: string; change: string; before?: Record<string, unknown>; after?: Record<string, unknown> }[]
    interfaces_total_changes: number
    routes: {
      added: { vrf: string; prefix: string }[]
      removed: { vrf: string; prefix: string }[]
      changed: { vrf: string; prefix: string }[]
      added_count: number
      removed_count: number
      changed_count: number
    }
    counts: Record<string, { before: number; after: number }>
  }[]
}

const FIELD_NAMES: Record<string, string> = {
  name: '名称',
  address: '管理地址',
  identity_status: '身份状态',
  freshness: '新鲜度',
  members: '端口数',
  subnets: '网段',
  label: '端口标签',
  state: '链路状态',
  available: '可用性',
  direction: '方向',
  link_type: '链路类型',
  ends: '两端端口',
}

const COUNT_NAMES: Record<string, string> = {
  arp: 'ARP 表',
  mac: 'MAC 表',
  acl_rules: 'ACL 规则',
  nat_rules: 'NAT 规则',
  security_zones: '安全域绑定',
}

const fmt = (value: unknown) => (value === undefined || value === null ? '无' : typeof value === 'object' ? JSON.stringify(value) : String(value))

export default function SnapshotDiffDrawer({
  diff,
  onClose,
}: {
  diff?: SnapshotDiffData
  onClose: () => void
}) {
  const [mode, setMode] = useState<'readable' | 'raw'>('readable')
  const summary = diff?.summary
  const devices = diff?.device_changes || []
  const hasAny = Boolean(
    summary &&
      (summary.nodes_added + summary.nodes_removed + summary.nodes_changed + summary.links_added + summary.links_removed + summary.links_changed > 0 ||
        devices.length > 0),
  )

  return (
    <Drawer
      title="快照差异对比"
      open={!!diff}
      onClose={onClose}
      width={720}
      extra={
        <Segmented
          size="small"
          value={mode}
          onChange={v => setMode(v as 'readable' | 'raw')}
          options={[
            { label: '可读视图', value: 'readable' },
            { label: '原始 JSON', value: 'raw' },
          ]}
        />
      }
    >
      {!diff ? null : mode === 'raw' ? (
        <pre className="topology-raw">{JSON.stringify(diff, null, 2)}</pre>
      ) : (
        <div className="tp-diff-body">
          {(diff.before_created_at || diff.after_created_at) && (
            <p className="tp-diff-window">
              基线：{diff.before_created_at ? new Date(diff.before_created_at).toLocaleString() : '-'} → 当前：
              {diff.after_created_at ? new Date(diff.after_created_at).toLocaleString() : '-'}
              （未观测不等于已删除）
            </p>
          )}

          {summary && (
            <div className="tp-diff-metrics">
              <div className="tp-diff-metric"><span>节点新增</span><strong className="is-add">+{summary.nodes_added}</strong></div>
              <div className="tp-diff-metric"><span>节点减少</span><strong className="is-del">-{summary.nodes_removed}</strong></div>
              <div className="tp-diff-metric"><span>节点变化</span><strong className="is-mod">{summary.nodes_changed}</strong></div>
              <div className="tp-diff-metric"><span>链路新增</span><strong className="is-add">+{summary.links_added}</strong></div>
              <div className="tp-diff-metric"><span>链路减少</span><strong className="is-del">-{summary.links_removed}</strong></div>
              <div className="tp-diff-metric"><span>链路变化</span><strong className="is-mod">{summary.links_changed}</strong></div>
            </div>
          )}

          {!hasAny && <Empty description="两份快照的拓扑节点、链路与核心转发表均无差异" />}

          {diff.node_details && (diff.node_details.added.length + diff.node_details.removed.length + diff.node_details.changed.length > 0) && (
            <section className="tp-diff-section">
              <h3>拓扑节点变化</h3>
              {diff.node_details.added.map(n => (
                <div key={`na-${n.id}`} className="tp-diff-row"><Tag color="success">新增</Tag><strong>{n.name || n.id}</strong><span>{n.address || ''}</span></div>
              ))}
              {diff.node_details.removed.map(n => (
                <div key={`nr-${n.id}`} className="tp-diff-row"><Tag color="error">消失</Tag><strong>{n.name || n.id}</strong><span>{n.address || ''}</span></div>
              ))}
              {diff.node_details.changed.map(n => (
                <div key={`nc-${n.id}`} className="tp-diff-row">
                  <Tag color="processing">变化</Tag>
                  <div>
                    <strong>{n.name || n.id}</strong> {n.address && <span className="tp-muted">{n.address}</span>}
                    <div className="tp-diff-sub">
                      {n.changes.map(c => `${FIELD_NAMES[c.field] || c.field}: ${fmt(c.before)} → ${fmt(c.after)}`).join('；') || '内部属性更新'}
                    </div>
                  </div>
                </div>
              ))}
            </section>
          )}

          {diff.link_details && (diff.link_details.added.length + diff.link_details.removed.length + diff.link_details.changed.length > 0) && (
            <section className="tp-diff-section">
              <h3>链路关系变化</h3>
              {diff.link_details.added.map(l => (
                <div key={`la-${l.id}`} className="tp-diff-row"><Tag color="success">新增</Tag><strong>{l.source} ↔ {l.target}</strong><span>{l.label || ''}</span></div>
              ))}
              {diff.link_details.removed.map(l => (
                <div key={`lr-${l.id}`} className="tp-diff-row"><Tag color="error">消失</Tag><strong>{l.source} ↔ {l.target}</strong><span>{l.label || ''}</span></div>
              ))}
              {diff.link_details.changed.map(l => (
                <div key={`lc-${l.id}`} className="tp-diff-row">
                  <Tag color="processing">变化</Tag>
                  <div>
                    <strong>{l.source} ↔ {l.target}</strong> {l.label && <span className="tp-muted">{l.label}</span>}
                    <div className="tp-diff-sub">
                      {l.changes.map(c => `${FIELD_NAMES[c.field] || c.field}: ${fmt(c.before)} → ${fmt(c.after)}`).join('；') || '链路属性更新'}
                    </div>
                  </div>
                </div>
              ))}
            </section>
          )}

          {devices.length > 0 && (
            <section className="tp-diff-section">
              <h3>设备转发与接口状态变化（{devices.length} 台）</h3>
              <Collapse
                size="small"
                defaultActiveKey={devices.slice(0, 3).map(d => d.address)}
                items={devices.map(dev => ({
                  key: dev.address,
                  label: (
                    <Space size={8} wrap>
                      <strong>{dev.name}</strong>
                      <span className="tp-muted">{dev.address}</span>
                      {dev.interfaces_total_changes > 0 && <Tag color="orange">接口 {dev.interfaces_total_changes}</Tag>}
                      {dev.routes.added_count > 0 && <Tag color="green">路由 +{dev.routes.added_count}</Tag>}
                      {dev.routes.removed_count > 0 && <Tag color="red">路由 -{dev.routes.removed_count}</Tag>}
                      {dev.routes.changed_count > 0 && <Tag color="blue">路由变更 {dev.routes.changed_count}</Tag>}
                    </Space>
                  ),
                  children: (
                    <div className="tp-diff-device">
                      {dev.interfaces.length > 0 && (
                        <div>
                          <h4>接口状态</h4>
                          {dev.interfaces.map(item => (
                            <div key={item.interface} className="tp-diff-sub">
                              <code>{item.interface}</code>：
                              {item.change === 'added'
                                ? `新增（${fmt(item.after?.oper_status)}）`
                                : item.change === 'removed'
                                  ? `消失（原 ${fmt(item.before?.oper_status)}）`
                                  : `运行 ${fmt(item.before?.oper_status)} → ${fmt(item.after?.oper_status)}，管理 ${fmt(item.before?.admin_status)} → ${fmt(item.after?.admin_status)}`}
                            </div>
                          ))}
                        </div>
                      )}
                      {(dev.routes.added.length > 0 || dev.routes.removed.length > 0 || dev.routes.changed.length > 0) && (
                        <div>
                          <h4>路由前缀变化</h4>
                          {dev.routes.added.map(r => <div key={`ra-${r.vrf}-${r.prefix}`} className="tp-diff-sub"><Tag color="success">+</Tag><code>{r.prefix}</code>{r.vrf !== 'default' ? ` (${r.vrf})` : ''}</div>)}
                          {dev.routes.removed.map(r => <div key={`rr-${r.vrf}-${r.prefix}`} className="tp-diff-sub"><Tag color="error">-</Tag><code>{r.prefix}</code>{r.vrf !== 'default' ? ` (${r.vrf})` : ''}</div>)}
                          {dev.routes.changed.map(r => <div key={`rc-${r.vrf}-${r.prefix}`} className="tp-diff-sub"><Tag color="processing">~</Tag><code>{r.prefix}</code>{r.vrf !== 'default' ? ` (${r.vrf})` : ''}（下一跳或开销变化）</div>)}
                        </div>
                      )}
                      {Object.keys(dev.counts).length > 0 && (
                        <div>
                          <h4>表项规模变化</h4>
                          <Space wrap>
                            {Object.entries(dev.counts).map(([k, v]) => (
                              <Tag key={k}>{COUNT_NAMES[k] || k}：{v.before} → {v.after}</Tag>
                            ))}
                          </Space>
                        </div>
                      )}
                    </div>
                  ),
                }))}
              />
            </section>
          )}
        </div>
      )}
    </Drawer>
  )
}
