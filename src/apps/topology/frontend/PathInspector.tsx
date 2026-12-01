import React, { useMemo, useState } from 'react'
import { Alert, Button, Segmented, Space, Tag, Tooltip } from 'antd'
import { SwapOutlined, TableOutlined } from '@ant-design/icons'

export interface PathDevice {
  node_id: string
  name: string
  address?: string | null
  collected?: boolean
  vendor?: string | null
  model?: string | null
  software_version?: string | null
  evidence_id?: string
  observed_at?: string
}

export interface PathTranslation {
  nat: 'source' | 'destination' | 'session'
  interface?: string
  rule?: string | { kind?: string; name?: string; acl?: string; pool?: string; [key: string]: unknown }
  kind?: string
  before?: Record<string, unknown>
  after?: Record<string, unknown>
  pool?: [string, string][]
}

export interface PathFilter {
  interface: string
  direction: string
  acl: string
  result: string
  rule?: string | number
  rules?: (string | number)[]
  needs?: string[]
}

export interface PathSecurityPolicy {
  result: 'permit' | 'deny' | 'undetermined' | string
  rule: string
  basis?: string
  source_zone?: string | null
  destination_zone?: string | null
  hit_count?: number
  needs?: string[]
}

export interface PathManualNode {
  node_id: string
  manual_id: string
  name: string
  role: string
  role_label?: string
  access_label?: string
  deploy_mode?: string
  mgmt_url?: string | null
  vips?: { vip: string; port?: number | null; protocol?: string; backends?: string[]; note?: string | null }[]
  notes?: string | null
}

export interface PathGap {
  status: string
  direction?: string
  interface?: string
  reason?: string
  zones?: string[]
  acl?: string
  policy?: string
  rule?: string
  vlan?: number
  port?: string
  peer_port?: string
  tables?: string[]
  needs?: string[]
  next_hop?: string
  source?: string
  pool?: [string, string][]
  manual_node?: PathManualNode
  between?: string[]
  [key: string]: unknown
}

export interface PathHop {
  device: PathDevice
  vrf: string
  in_interface?: string | null
  out_interface?: string | null
  link_id?: string | null
  next_hop?: string | null
  route?: {
    prefix?: string
    protocol?: string
    preference?: number
    metric?: number
    next_hop?: string
    out_interface?: string
  } | null
  interface_states?: Record<string, { interface?: string; oper_status?: string; admin_status?: string; vlan_diag?: string }>
  translations?: PathTranslation[]
  filters?: PathFilter[]
  security_policy?: PathSecurityPolicy
  policy_route?: { interface?: string; policy?: string; node?: string; result?: string; 'next-hop'?: string }
  tunnel?: { kind?: string; endpoint?: string; vni?: number }
  gaps?: PathGap[]
  not_observed?: string[]
}

export interface PathBranch {
  hops: PathHop[]
  end: { status: string; [key: string]: unknown }
}

export interface PathDirection {
  from?: string | null
  to?: string | null
  vrf?: string
  first_hop: string
  status: string
  relation?: string
  note?: string
  truncated: boolean
  translated?: { src?: string | null; dst?: string | null }
  paths: PathBranch[]
  gaps?: PathGap[]
}

export interface TraceResult {
  network_id?: string
  network?: string
  snapshot_id?: string
  src: string
  dst: string
  flow?: { protocol?: number; src_port?: number; dst_port?: number }
  forward: PathDirection
  reverse: PathDirection
  symmetric: boolean | null
  gaps: PathGap[]
  meaning?: string
}

export interface PathOverlay {
  forwardNodes: Set<string>
  reverseNodes: Set<string>
  forwardEdges: Set<string>
  reverseEdges: Set<string>
  blockedNodes: Set<string>
  badges: Map<string, { text: string; tone: 'blue' | 'amber' | 'red' | 'green' | 'purple' }[]>
  pathOrder: Map<string, number>
}

const DIR_STATUS: Record<string, [string, string]> = {
  complete: ['证据齐备（可达）', 'success'],
  blocked: ['被安全策略 / ACL 拒绝', 'error'],
  partial: ['部分推导 / 存在缺口', 'warning'],
  no_gateway: ['未找到第一跳网关', 'default'],
}

const END_STATUS: Record<string, [string, string]> = {
  delivered: ['到达终点', 'success'],
  endpoint_unresolved: ['终点 ARP/MAC 未观测', 'warning'],
  denied_in: ['入方向 ACL 拒绝', 'error'],
  denied_out: ['出方向 ACL 拒绝', 'error'],
  denied_by_security_policy: ['防火墙安全策略拒绝', 'error'],
  no_route: ['无匹配路由', 'error'],
  blackhole: ['黑洞路由丢弃', 'error'],
  loop: ['检测到转发环路', 'error'],
  interface_unavailable: ['接口不可用', 'error'],
  unmanaged_next_hop: ['下一跳在未采集范围外', 'warning'],
  unresolved_next_hop: ['下一跳无法递归解析', 'error'],
  routes_missing: ['未采集路由表', 'warning'],
  tunnel_down: ['隧道状态 Down', 'error'],
  other_instance: ['到达了其他 VRF 实例', 'warning'],
}

const GAP_LABELS: Record<string, string> = {
  manual_inline_device: '经过透明串接的人工登记设备（无采集能力）',
  manual_endpoint_uncollected: '命中人工登记的非采集设备（仅 Web）',
  security_policy_not_evaluated: '经过防火墙安全域（该设备未采集安全策略表）',
  security_policy_undetermined: '防火墙安全策略缺少流量字段或存在未支持条件，无法唯一判定',
  l2_vlan_not_forwarded: '二层配置交叉核对告警：该链路未放行对应 VLAN',
  policy_not_computed: '部分策略表未采集，该跳策略未计算',
  nat_address_unknown: '源 NAT 使用地址池，具体转换 IP 未知',
  nat_undetermined: 'NAT 规则无法唯一判定',
  filter_undetermined: 'ACL 规则缺少流量字段或无法判定',
  reverse_not_derived: '去程转换后地址未知，回程无法自动推导',
  source_attachment_unproven: '源主机接入未观测（ARP/MAC 缺失）',
  external_entry_assumed: '外部源地址，按出口反推入接口',
  policy_may_redirect: '入接口绑定策略路由，可能改变转发方向',
  nat_may_translate: '接口绑定 NAT，规则未完整采集',
  same_subnet_unproven: '同网段直连关系，二层可达未单独证明',
  interface_state_unknown: '接口运行状态未知',
}

function addBadge(
  map: Map<string, { text: string; tone: 'blue' | 'amber' | 'red' | 'green' | 'purple' }[]>,
  nodeId: string,
  text: string,
  tone: 'blue' | 'amber' | 'red' | 'green' | 'purple',
) {
  const list = map.get(nodeId) || []
  // Keep node badges compact & single-row: fold reverse-direction counterparts into their primary badge.
  if (text === 'NAT还原' && list.some(item => item.text === 'NAT')) return
  if (text === '会话放行' && list.some(item => item.text === '策略放行')) return
  if (!list.some(item => item.text === text)) list.push({ text, tone })
  map.set(nodeId, list)
}

function collectDirectionOverlay(
  direction: PathDirection,
  nodes: Set<string>,
  edges: Set<string>,
  blockedNodes: Set<string>,
  badges: Map<string, { text: string; tone: 'blue' | 'amber' | 'red' | 'green' | 'purple' }[]>,
  graphLinks: { id: string; source: string; target: string }[],
) {
  for (const branch of direction.paths || []) {
    for (let i = 0; i < branch.hops.length; i++) {
      const hop = branch.hops[i]
      const nodeId = hop.device?.node_id
      if (!nodeId) continue
      nodes.add(nodeId)
      const inlineManualIds = (hop.gaps || [])
        .filter(g => g.status === 'manual_inline_device' && g.manual_node?.node_id)
        .map(g => g.manual_node!.node_id)
      const nextId = i + 1 < branch.hops.length ? branch.hops[i + 1].device?.node_id : undefined
      if (inlineManualIds.length && nextId) {
        // Highlight inline manual middlebox(es) and the split manual links between nodeId and nextId.
        for (const mId of inlineManualIds) {
          nodes.add(mId)
          addBadge(badges, mId, '串接·仅Web', 'purple')
          for (const link of graphLinks) {
            if (
              (link.source === nodeId && link.target === mId) ||
              (link.source === mId && link.target === nodeId) ||
              (link.source === mId && link.target === nextId) ||
              (link.source === nextId && link.target === mId)
            ) {
              edges.add(link.id)
            }
          }
        }
      } else if (hop.link_id && graphLinks.some(l => l.id === hop.link_id)) {
        edges.add(hop.link_id)
      } else if (nextId) {
        for (const link of graphLinks) {
          if (
            (link.source === nodeId && link.target === nextId) ||
            (link.source === nextId && link.target === nodeId)
          ) {
            edges.add(link.id)
          }
        }
      }
      if (hop.translations?.length) {
        const hasSession = hop.translations.every(t => t.nat === 'session')
        addBadge(badges, nodeId, hasSession ? 'NAT还原' : 'NAT', 'blue')
      }
      if (hop.security_policy) {
        if (hop.security_policy.result === 'permit') {
          addBadge(badges, nodeId, hop.security_policy.basis === 'stateful_session' ? '会话放行' : '策略放行', 'green')
        } else if (hop.security_policy.result === 'undetermined') {
          addBadge(badges, nodeId, '策略待判', 'amber')
        }
      }
      if (hop.gaps?.some(g => g.status === 'security_policy_not_evaluated')) {
        addBadge(badges, nodeId, '安全域', 'amber')
      }
      if (hop.gaps?.some(g => g.status === 'l2_vlan_not_forwarded')) {
        addBadge(badges, nodeId, 'VLAN未放行', 'red')
      }
      if (hop.gaps?.some(g => g.status === 'policy_not_computed' || g.status === 'filter_undetermined')) {
        addBadge(badges, nodeId, '缺口', 'amber')
      }
    }
    const lastNode = branch.hops[branch.hops.length - 1]?.device?.node_id
    if (lastNode) {
      if (['denied_in', 'denied_out', 'denied_by_security_policy', 'no_route', 'blackhole', 'loop', 'interface_unavailable'].includes(branch.end.status)) {
        blockedNodes.add(lastNode)
        const label =
          branch.end.status === 'denied_by_security_policy'
            ? '策略拒绝'
            : branch.end.status.startsWith('denied')
              ? 'ACL拒绝'
              : '中断'
        addBadge(badges, lastNode, label, 'red')
      }
    }
  }
}

export function buildPathOverlay(
  trace: TraceResult | undefined,
  graphLinks: { id: string; source: string; target: string }[],
): PathOverlay | undefined {
  if (!trace) return undefined
  const forwardNodes = new Set<string>()
  const reverseNodes = new Set<string>()
  const forwardEdges = new Set<string>()
  const reverseEdges = new Set<string>()
  const blockedNodes = new Set<string>()
  const badges = new Map<string, { text: string; tone: 'blue' | 'amber' | 'red' | 'green' | 'purple' }[]>()
  const pathOrder = new Map<string, number>()
  collectDirectionOverlay(trace.forward, forwardNodes, forwardEdges, blockedNodes, badges, graphLinks)
  collectDirectionOverlay(trace.reverse, reverseNodes, reverseEdges, blockedNodes, badges, graphLinks)
  // Record left-to-right hop order along forward branches (and reverse-only branches in reverse order)
  for (const branch of trace.forward?.paths || []) {
    for (let i = 0; i < branch.hops.length; i++) {
      const hop = branch.hops[i]
      const nodeId = hop.device?.node_id
      if (nodeId && !pathOrder.has(nodeId)) pathOrder.set(nodeId, i * 2)
      for (const g of hop.gaps || []) {
        if (g.status === 'manual_inline_device' && g.manual_node?.node_id && !pathOrder.has(g.manual_node.node_id)) {
          pathOrder.set(g.manual_node.node_id, i * 2 + 1)
        }
      }
    }
  }
  for (const branch of trace.reverse?.paths || []) {
    const total = branch.hops.length
    for (let i = 0; i < total; i++) {
      const nodeId = branch.hops[i].device?.node_id
      if (nodeId && !pathOrder.has(nodeId)) pathOrder.set(nodeId, Math.max(0, total - 1 - i) * 2)
    }
  }
  return { forwardNodes, reverseNodes, forwardEdges, reverseEdges, blockedNodes, badges, pathOrder }
}

function formatTranslation(item: PathTranslation) {
  const beforeSrc = item.before?.src ? `${item.before.src}${item.before.src_port ? `:${item.before.src_port}` : ''}` : ''
  const afterSrc = item.after?.src === null ? '地址池未知' : item.after?.src ? `${item.after.src}${item.after.src_port ? `:${item.after.src_port}` : ''}` : ''
  const beforeDst = item.before?.dst ? `${item.before.dst}${item.before.dst_port ? `:${item.before.dst_port}` : ''}` : ''
  const afterDst = item.after?.dst ? `${item.after.dst}${item.after.dst_port ? `:${item.after.dst_port}` : ''}` : ''
  const parts: string[] = []
  if (beforeSrc || afterSrc) parts.push(`源 ${beforeSrc || '原值'} → ${afterSrc || '原值'}`)
  if (beforeDst || afterDst) parts.push(`目的 ${beforeDst || '原值'} → ${afterDst || '原值'}`)
  const poolText = item.pool?.length ? `（池区间 ${item.pool.map(([a, b]) => `${a}-${b}`).join(', ')}）` : ''
  const label = item.nat === 'source' ? '源 NAT' : item.nat === 'destination' ? '目的 NAT' : '会话还原'
  const ruleText = typeof item.rule === 'string'
    ? item.rule
    : item.rule && typeof item.rule === 'object'
      ? [item.rule.name, item.rule.pool ? `地址池 ${item.rule.pool}` : '', item.rule.acl ? `ACL ${item.rule.acl}` : '']
          .filter(Boolean)
          .join(' · ') || item.rule.kind || ''
      : ''
  return `${label}${ruleText ? ` [${ruleText}]` : ''}：${parts.join('，')}${poolText}`
}

export default function PathInspector({
  trace,
  onSelectNode,
  onInspectDevice,
  onEvidence,
  onClear,
}: {
  trace: TraceResult
  onSelectNode: (nodeId: string) => void
  onInspectDevice: (address: string, name?: string) => void
  onEvidence: (observationId?: string) => void
  onClear: () => void
}) {
  const [dir, setDir] = useState<'forward' | 'reverse'>('forward')
  const [branchIndex, setBranchIndex] = useState(0)
  const active = dir === 'forward' ? trace.forward : trace.reverse
  const branches = active.paths || []
  const currentBranch = branches[branchIndex] || branches[0]

  const [fwdLabel, fwdColor] = DIR_STATUS[trace.forward.status] || [trace.forward.status, 'default']
  const [revLabel, revColor] = DIR_STATUS[trace.reverse.status] || [trace.reverse.status, 'default']

  const summaryMeta = useMemo(() => {
    const items: string[] = []
    if (trace.flow?.protocol !== undefined) {
      const proto = trace.flow.protocol === 6 ? 'TCP' : trace.flow.protocol === 17 ? 'UDP' : trace.flow.protocol === 1 ? 'ICMP' : `协议 ${trace.flow.protocol}`
      items.push(proto)
    }
    if (trace.flow?.src_port) items.push(`源端口 ${trace.flow.src_port}`)
    if (trace.flow?.dst_port) items.push(`目的端口 ${trace.flow.dst_port}`)
    return items.join(' · ')
  }, [trace.flow])

  return (
    <div className="tp-path-panel">
      <div className="tp-path-head">
        <div>
          <div className="tp-path-endpoints">
            <strong>{trace.src}</strong>
            <SwapOutlined />
            <strong>{trace.dst}</strong>
          </div>
          {summaryMeta && <div className="tp-path-flow-meta">{summaryMeta}</div>}
        </div>
        <Button size="small" type="link" onClick={onClear}>清除</Button>
      </div>

      <div className="tp-path-summary-tags">
        <Tag color={fwdColor}>去程：{fwdLabel}</Tag>
        <Tag color={revColor}>回程：{revLabel}</Tag>
        {trace.symmetric === true && <Tag color="geekblue">路径对称</Tag>}
        {trace.symmetric === false && <Tag color="volcano">非对称路径</Tag>}
      </div>

      <Segmented
        block
        size="small"
        value={dir}
        onChange={value => { setDir(value as 'forward' | 'reverse'); setBranchIndex(0) }}
        options={[
          { label: `去程（${trace.forward.paths.length} 条）`, value: 'forward' },
          { label: `回程（${trace.reverse.paths.length} 条）`, value: 'reverse' },
        ]}
        style={{ marginBottom: 12 }}
      />

      {active.translated && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 10 }}
          message={`回程按去程 NAT 会话逆推：${active.translated.src || '未知'} → ${active.translated.dst || '未知'}`}
        />
      )}
      {active.note && <p className="tp-path-note">{active.note}</p>}

      {branches.length > 1 && (
        <div className="tp-branch-bar">
          {branches.map((branch, idx) => {
            const [endLabel] = END_STATUS[branch.end.status] || [branch.end.status]
            return (
              <Button
                key={idx}
                size="small"
                type={idx === branchIndex ? 'primary' : 'default'}
                onClick={() => setBranchIndex(idx)}
              >
                分支 {idx + 1} · {endLabel}
              </Button>
            )
          })}
        </div>
      )}

      {!currentBranch ? (
        <Alert
          type="warning"
          showIcon
          message={active.relation === 'same_subnet' ? '源与目的位于同一网关网段' : (DIR_STATUS[active.status]?.[0] || active.status)}
          description={active.gaps?.map(g => GAP_LABELS[g.status] || g.status).join('；') || '当前快照未推导出候选转发跳。'}
        />
      ) : (
        <div className="tp-hop-list">
          {currentBranch.hops.map((hop, idx) => {
            const dev = hop.device
            const hasAlert = Boolean(
              hop.gaps?.length ||
              hop.filters?.some(f => f.result === 'deny') ||
              hop.security_policy?.result === 'deny',
            )
            return (
              <div key={`${dev.node_id}-${idx}`} className={`tp-hop-card ${hasAlert ? 'has-gap' : ''}`}>
                <div className="tp-hop-title">
                  <button type="button" className="tp-hop-device-btn" onClick={() => onSelectNode(dev.node_id)}>
                    <span className="tp-hop-index">{idx + 1}</span>
                    <strong>{dev.name}</strong>
                    {dev.address && <span className="tp-hop-addr">{dev.address}</span>}
                  </button>
                  <Space size={4}>
                    {dev.address && (
                      <Tooltip title="查看该设备接口/路由/ARP/策略表">
                        <Button
                          size="small"
                          type="text"
                          icon={<TableOutlined />}
                          onClick={() => onInspectDevice(dev.address!, dev.name)}
                        />
                      </Tooltip>
                    )}
                    {dev.evidence_id && (
                      <Button size="small" type="link" onClick={() => onEvidence(dev.evidence_id)}>证据</Button>
                    )}
                  </Space>
                </div>

                <div className="tp-hop-meta">
                  <span>入：{hop.in_interface || '本机始发'}</span>
                  <span>出：{hop.out_interface || '终点/中止'}</span>
                  {hop.vrf && hop.vrf !== 'default' && <Tag color="purple">VRF {hop.vrf}</Tag>}
                </div>

                {hop.route && (
                  <div className="tp-hop-row">
                    <span className="tp-hop-k">命中路由</span>
                    <code>
                      {hop.route.prefix}
                      {hop.route.protocol ? ` (${hop.route.protocol})` : ''}
                      {hop.next_hop ? ` → ${hop.next_hop}` : ''}
                    </code>
                  </div>
                )}

                {hop.policy_route && (
                  <div className="tp-hop-row">
                    <span className="tp-hop-k">策略路由</span>
                    <span>{hop.policy_route.policy} / {hop.policy_route.node} → {hop.policy_route['next-hop'] || hop.policy_route.result}</span>
                  </div>
                )}

                {hop.security_policy && (
                  <div
                    className={`tp-hop-pill ${
                      hop.security_policy.result === 'deny'
                        ? 'is-deny'
                        : hop.security_policy.result === 'permit'
                          ? 'is-permit'
                          : 'is-gap'
                    }`}
                  >
                    安全策略
                    {(hop.security_policy.source_zone || hop.security_policy.destination_zone)
                      ? `（${hop.security_policy.source_zone || '未知'} → ${hop.security_policy.destination_zone || '未知'}）`
                      : ''}
                    ：
                    <strong>
                      {hop.security_policy.result === 'deny'
                        ? '拒绝'
                        : hop.security_policy.result === 'permit'
                          ? (hop.security_policy.basis === 'stateful_session' ? '状态会话放行' : '放行')
                          : '待判定'}
                    </strong>
                    {hop.security_policy.rule ? ` · 规则 ${hop.security_policy.rule}` : ''}
                    {hop.security_policy.hit_count !== undefined ? `（命中 ${hop.security_policy.hit_count}）` : ''}
                    {hop.security_policy.needs?.length ? `（缺 ${hop.security_policy.needs.join(', ')}）` : ''}
                  </div>
                )}

                {hop.translations?.map((t, tIdx) => (
                  <div key={tIdx} className="tp-hop-pill is-nat">{formatTranslation(t)}</div>
                ))}

                {hop.filters?.map((f, fIdx) => (
                  <div key={fIdx} className={`tp-hop-pill ${f.result === 'deny' ? 'is-deny' : f.result === 'permit' ? 'is-permit' : 'is-gap'}`}>
                    ACL {f.acl}（{f.direction === 'in' ? '入' : '出'} · {f.interface}）：
                    <strong>{f.result === 'deny' ? '拒绝' : f.result === 'permit' ? '放行' : '待判定'}</strong>
                    {f.rule !== undefined ? ` · 规则 ${f.rule}` : ''}
                    {f.needs?.length ? `（缺 ${f.needs.join(', ')}）` : ''}
                  </div>
                ))}

                {hop.gaps?.map((gap, gIdx) => (
                  <div
                    key={gIdx}
                    className={`tp-hop-pill ${
                      gap.status === 'l2_vlan_not_forwarded'
                        ? 'is-deny'
                        : gap.status === 'manual_inline_device' || gap.status === 'manual_endpoint_uncollected'
                          ? 'is-manual'
                          : 'is-gap'
                    }`}
                  >
                    {gap.manual_node ? (
                      <>
                        <strong>{gap.manual_node.name}</strong>
                        （{gap.manual_node.role_label || gap.manual_node.role} · {gap.manual_node.access_label || '人工登记'}）：
                        {gap.status === 'manual_inline_device' ? '透明串接于此跳链路，内部策略未采集' : '命中人工登记非采集设备'}
                        {gap.manual_node.mgmt_url && (
                          <> · <a href={gap.manual_node.mgmt_url} target="_blank" rel="noreferrer">打开 Web 控制台</a></>
                        )}
                        {gap.manual_node.notes && <div style={{ marginTop: 2, opacity: 0.9 }}>备注：{gap.manual_node.notes}</div>}
                      </>
                    ) : (
                      <>
                        {GAP_LABELS[gap.status] || gap.status}
                        {gap.vlan !== undefined ? `（VLAN ${gap.vlan}${gap.port ? ` · 端口 ${gap.port}` : ''}${gap.reason ? ` · ${gap.reason}` : ''}）` : ''}
                        {gap.rule && gap.status === 'security_policy_undetermined' ? `（规则 ${gap.rule}${gap.needs?.length ? ` · 缺 ${gap.needs.join(', ')}` : ''}）` : ''}
                        {gap.zones?.length ? `（域：${gap.zones.join(', ')}）` : ''}
                        {gap.tables?.length ? `（未采：${gap.tables.join(', ')}）` : ''}
                      </>
                    )}
                  </div>
                ))}
              </div>
            )
          })}

          <div className="tp-hop-end">
            <span>终点结论：</span>
            <Tag color={END_STATUS[currentBranch.end.status]?.[1] || 'default'}>
              {END_STATUS[currentBranch.end.status]?.[0] || currentBranch.end.status}
            </Tag>
            {typeof currentBranch.end.interface === 'string' && <code>{currentBranch.end.interface}</code>}
            {currentBranch.end.vlan_diag === 'no_active_vlan_members' && (
              <Tag color="volcano">SVI 无活跃成员口</Tag>
            )}
            {typeof currentBranch.end.down_connected_interface === 'object' && currentBranch.end.down_connected_interface !== null && (
              <Tag color="volcano">
                本机直连口 {String((currentBranch.end.down_connected_interface as Record<string, unknown>).interface || '')} 为 Down
                {(currentBranch.end.down_connected_interface as Record<string, unknown>).vlan_diag === 'no_active_vlan_members'
                  ? '（VLAN 无活跃成员口，直连路由已撤销）'
                  : '（直连路由已撤销）'}
              </Tag>
            )}
            {typeof currentBranch.end.acl === 'string' && (
              <span>ACL {currentBranch.end.acl} 规则 {String(currentBranch.end.rule ?? 'default')}</span>
            )}
            {currentBranch.end.status === 'denied_by_security_policy' && typeof currentBranch.end.rule === 'string' && (
              <span>规则 {currentBranch.end.rule}</span>
            )}
            {typeof currentBranch.end.manual_node === 'object' && currentBranch.end.manual_node !== null && (
              <Tag color="purple">
                人工节点：{String((currentBranch.end.manual_node as PathManualNode).name)}
                {(currentBranch.end.manual_node as PathManualNode).mgmt_url ? (
                  <> · <a href={(currentBranch.end.manual_node as PathManualNode).mgmt_url!} target="_blank" rel="noreferrer">Web 控制台</a></>
                ) : null}
              </Tag>
            )}
          </div>
        </div>
      )}

      {trace.meaning && <p className="tp-path-footnote">{trace.meaning}</p>}
    </div>
  )
}
