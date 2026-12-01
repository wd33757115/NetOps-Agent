/**
 * Parser & status dictionary for `topology__trace_path` assistant evidence snapshots.
 *
 * The assistant receives `_path_view(...)` (a list of per-network trace objects where
 * each hop's `device` is serialized as `"Name (IP)"` and device metadata lives in
 * `devices[]`). This module normalizes both `_path_view` and raw topology API shapes
 * into one clean structure for `ChatPathGraph`.
 */

export type Tone = 'ok' | 'blocked' | 'warn' | 'info' | 'manual' | 'neutral'
export type DeviceRole = 'firewall' | 'router' | 'switch' | 'generic'

export interface NormalizedDevice {
  name: string
  address: string | null
  vendor: string | null
  model: string | null
  softwareVersion: string | null
  platform: string | null
  collected: boolean
  role: DeviceRole
}

export interface HopBadge {
  text: string
  tone: Tone
  title?: string
}

export interface NormalizedTranslation {
  nat: string
  interface?: string
  ruleName?: string
  before?: Record<string, unknown>
  after?: Record<string, unknown>
  pool?: [string, string][]
}

export interface NormalizedGap {
  status: string
  label: string
  detail?: string
  vlan?: number
  port?: string
  peerPort?: string
  tables?: string[]
  needs?: string[]
  manualNode?: {
    name: string
    roleLabel?: string
    mgmtUrl?: string | null
    notes?: string | null
  }
}

export interface NormalizedHop {
  index: number
  device: NormalizedDevice
  vrf: string
  inInterface: string | null
  outInterface: string | null
  nextHop: string | null
  route: {
    prefix?: string
    protocol?: string
    preference?: number
    metric?: number
    nextHop?: string
    outInterface?: string
  } | null
  interfaceAlerts: string[]
  translations: NormalizedTranslation[]
  filters: {
    interface: string
    direction: string
    acl: string
    result: string
    rule?: string | number
    needs?: string[]
  }[]
  securityPolicy: {
    result: string
    rule: string
    basis?: string
    sourceZone?: string | null
    destinationZone?: string | null
    hitCount?: number
    needs?: string[]
  } | null
  policyRoute: {
    interface?: string
    policy?: string
    node?: string
    result?: string
    nextHop?: string
  } | null
  tunnel: { kind?: string; endpoint?: string; vni?: number } | null
  notObserved: string[]
  gaps: NormalizedGap[]
  inlineManuals: { name: string; roleLabel: string; mgmtUrl?: string | null; notes?: string | null }[]
  l2VlanDrop: { vlan?: number; port?: string; peerPort?: string } | null
  badges: HopBadge[]
  tone: Tone
}

export interface NormalizedBranch {
  hops: NormalizedHop[]
  endStatus: string
  endLabel: string
  endTone: Tone
  endDetail: string
  endRaw: Record<string, unknown>
}

export interface NormalizedDirection {
  key: 'forward' | 'reverse'
  from: string
  to: string
  status: string
  statusLabel: string
  statusTone: Tone
  note?: string
  translated?: { src?: string | null; dst?: string | null }
  paths: NormalizedBranch[]
  gaps: NormalizedGap[]
}

export interface NormalizedTrace {
  networkName: string | null
  src: string
  dst: string
  flowLabel: string | null
  symmetric: boolean | null
  forward: NormalizedDirection
  reverse: NormalizedDirection
}

export const DIR_STATUS: Record<string, [string, Tone]> = {
  complete: ['证据齐备（可达）', 'ok'],
  blocked: ['被策略 / ACL 拒绝', 'blocked'],
  partial: ['部分推导 / 存在缺口', 'warn'],
  no_gateway: ['未找到第一跳网关', 'blocked'],
}

export const END_STATUS: Record<string, [string, Tone]> = {
  delivered: ['到达终点', 'ok'],
  endpoint_unresolved: ['终点 ARP/MAC 未观测', 'warn'],
  denied_in: ['入方向 ACL 拒绝', 'blocked'],
  denied_out: ['出方向 ACL 拒绝', 'blocked'],
  denied_by_security_policy: ['防火墙安全策略拒绝', 'blocked'],
  no_route: ['无匹配路由', 'blocked'],
  blackhole: ['黑洞路由丢弃', 'blocked'],
  loop: ['检测到转发环路', 'blocked'],
  interface_unavailable: ['接口不可用', 'blocked'],
  unmanaged_next_hop: ['下一跳在未采集范围外', 'warn'],
  unresolved_next_hop: ['下一跳无法递归解析', 'blocked'],
  routes_missing: ['未采集路由表', 'warn'],
  tunnel_down: ['隧道状态 Down', 'blocked'],
  tunnel_egress_unresolved: ['隧道对端接收实例未证实', 'warn'],
  tunnel_egress_ambiguous: ['隧道对端存在多个候选实例', 'warn'],
  other_instance: ['到达了其他 VRF 实例', 'warn'],
  no_gateway: ['未找到第一跳网关', 'blocked'],
}

export const GAP_LABELS: Record<string, string> = {
  manual_inline_device: '经过透明串接人工设备（无采集能力）',
  manual_endpoint_uncollected: '命中人工登记的非采集设备（仅 Web）',
  security_policy_not_evaluated: '经过防火墙安全域（未采集安全策略表）',
  security_policy_undetermined: '防火墙安全策略缺字段或含未读条件',
  l2_vlan_not_forwarded: '二层 Trunk/VLAN 未放行该 VLAN',
  policy_not_computed: '部分策略表未采集，该跳策略未计算',
  nat_address_unknown: '源 NAT 使用地址池，转换后具体 IP 未知',
  nat_undetermined: 'NAT 规则无法唯一判定',
  filter_undetermined: 'ACL 规则缺少流量字段或无法判定',
  reverse_not_derived: '去程转换后地址未知，回程无法自动推导',
  source_attachment_unproven: '源主机接入未观测（ARP/MAC 缺失）',
  external_entry_assumed: '外部源地址，按出口反推入接口',
  policy_may_redirect: '入接口绑定策略路由，可能改变转发路径',
  nat_may_translate: '接口绑定 NAT，规则未完整采集',
  same_subnet_unproven: '同网段直连关系，二层可达未单独证明',
  interface_state_unknown: '接口运行状态未知',
  down_connected_interface: '直连三层接口处于 Down 状态',
}

const PROTO_NAMES: Record<number, string> = { 1: 'ICMP', 6: 'TCP', 17: 'UDP', 47: 'GRE', 50: 'ESP', 89: 'OSPF' }

function inferRole(name: string, model: string | null, hasSecPolicy: boolean): DeviceRole {
  if (hasSecPolicy) return 'firewall'
  const text = `${name} ${model || ''}`.toLowerCase()
  if (/(usg|fw|firewall|asa|forti|palo|secpath|hillstone|ngfw)/i.test(text)) return 'firewall'
  if (/(^ar[-_\d]|router|ne\d|isr|asr|csr|mx\d|cr\d)/i.test(text)) return 'router'
  if (/(^ce[-_\d]|^s\d|switch|sw|nexus|n9k|c9\d|leaf|spine|tor|agg|acc)/i.test(text)) return 'switch'
  return 'generic'
}

function parseDevice(
  raw: unknown,
  byAddr: Map<string, Record<string, unknown>>,
  byName: Map<string, Record<string, unknown>>,
  hasSecPolicy: boolean,
): NormalizedDevice {
  let name = '未知设备'
  let address: string | null = null
  let meta: Record<string, unknown> | undefined
  if (typeof raw === 'string') {
    const match = raw.match(/^(.*?)\s*\(([^)]+)\)\s*$/)
    if (match) {
      name = match[1].trim() || match[2].trim()
      address = match[2].trim()
    } else {
      name = raw.trim() || '未知设备'
    }
    meta = (address ? byAddr.get(address) : undefined) || byName.get(name)
  } else if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>
    name = String(obj.name || obj.address || '未知设备')
    address = obj.address ? String(obj.address) : null
    meta = obj
  }
  const vendor = meta?.vendor ? String(meta.vendor) : null
  const model = meta?.model ? String(meta.model) : null
  const softwareVersion = meta?.software_version ? String(meta.software_version) : null
  const platform = meta?.platform ? String(meta.platform) : null
  const collected = meta?.collected !== false
  return {
    name,
    address,
    vendor,
    model,
    softwareVersion,
    platform,
    collected,
    role: inferRole(name, model, hasSecPolicy),
  }
}

function formatFlow(flow: unknown): string | null {
  if (!flow || typeof flow !== 'object') return null
  const f = flow as Record<string, unknown>
  const protoNum = typeof f.protocol === 'number' ? f.protocol : Number(f.protocol)
  const proto = Number.isFinite(protoNum) && f.protocol !== undefined
    ? PROTO_NAMES[protoNum] || `IP/${protoNum}`
    : typeof f.protocol === 'string' && f.protocol
      ? f.protocol.toUpperCase()
      : ''
  const sport = f.src_port != null ? String(f.src_port) : ''
  const dport = f.dst_port != null ? String(f.dst_port) : ''
  if (!proto && !dport && !sport) return null
  if (sport && dport) return `${proto} ${sport}→${dport}`.trim()
  if (dport) return `${proto} :${dport}`.trim()
  if (sport) return `${proto} 源:${sport}`.trim()
  return proto
}

function formatAddrPort(side?: Record<string, unknown>): string {
  if (!side) return ''
  const ip = side.src || side.dst || side.ip || side.address
  const port = side.src_port ?? side.dst_port ?? side.port
  if (!ip) return ''
  return port != null ? `${ip}:${port}` : String(ip)
}

function normalizeGap(raw: Record<string, unknown>): NormalizedGap {
  const status = String(raw.status || 'unknown')
  const label = GAP_LABELS[status] || status
  const parts: string[] = []
  if (raw.vlan != null) parts.push(`VLAN ${raw.vlan}`)
  if (raw.port) parts.push(`端口 ${raw.port}`)
  if (raw.peer_port) parts.push(`对端 ${raw.peer_port}`)
  if (Array.isArray(raw.tables) && raw.tables.length) parts.push(`未采表：${raw.tables.join('、')}`)
  if (Array.isArray(raw.needs) && raw.needs.length) parts.push(`缺字段：${raw.needs.join('、')}`)
  if (raw.policy) parts.push(`策略 ${raw.policy}`)
  if (raw.acl) parts.push(`ACL ${raw.acl}`)
  if (raw.reason) parts.push(String(raw.reason))
  const mn = raw.manual_node && typeof raw.manual_node === 'object' ? (raw.manual_node as Record<string, unknown>) : null
  return {
    status,
    label,
    detail: parts.length ? parts.join(' · ') : undefined,
    vlan: typeof raw.vlan === 'number' ? raw.vlan : undefined,
    port: raw.port ? String(raw.port) : undefined,
    peerPort: raw.peer_port ? String(raw.peer_port) : undefined,
    tables: Array.isArray(raw.tables) ? raw.tables.map(String) : undefined,
    needs: Array.isArray(raw.needs) ? raw.needs.map(String) : undefined,
    manualNode: mn
      ? {
          name: String(mn.name || '人工设备'),
          roleLabel: mn.role_label ? String(mn.role_label) : mn.role ? String(mn.role) : undefined,
          mgmtUrl: mn.mgmt_url ? String(mn.mgmt_url) : null,
          notes: mn.notes ? String(mn.notes) : null,
        }
      : undefined,
  }
}

function normalizeHop(
  raw: Record<string, unknown>,
  index: number,
  isLast: boolean,
  endStatus: string,
  byAddr: Map<string, Record<string, unknown>>,
  byName: Map<string, Record<string, unknown>>,
): NormalizedHop {
  const spRaw = raw.security_policy && typeof raw.security_policy === 'object'
    ? (raw.security_policy as Record<string, unknown>)
    : null
  const securityPolicy = spRaw
    ? {
        result: String(spRaw.result || ''),
        rule: String(spRaw.rule || ''),
        basis: spRaw.basis ? String(spRaw.basis) : undefined,
        sourceZone: spRaw.source_zone ? String(spRaw.source_zone) : null,
        destinationZone: spRaw.destination_zone ? String(spRaw.destination_zone) : null,
        hitCount: typeof spRaw.hit_count === 'number' ? spRaw.hit_count : undefined,
        needs: Array.isArray(spRaw.needs) ? spRaw.needs.map(String) : undefined,
      }
    : null

  const rawGaps = Array.isArray(raw.gaps)
    ? raw.gaps.filter((g): g is Record<string, unknown> => !!g && typeof g === 'object').map(normalizeGap)
    : []
  const seenGap = new Set<string>()
  const gaps = rawGaps.filter(g => {
    const k = `${g.status}|${g.label}|${g.detail || ''}|${g.manualNode?.name || ''}`
    if (seenGap.has(k)) return false
    seenGap.add(k)
    return true
  })
  const hasSecZone = Boolean(securityPolicy) || gaps.some(g => g.status.startsWith('security_policy'))
  const device = parseDevice(raw.device, byAddr, byName, hasSecZone)

  const translations: NormalizedTranslation[] = Array.isArray(raw.translations)
    ? raw.translations
        .filter((t): t is Record<string, unknown> => !!t && typeof t === 'object')
        .map(t => {
          const ruleObj = t.rule && typeof t.rule === 'object' ? (t.rule as Record<string, unknown>) : null
          const ruleName = typeof t.rule === 'string'
            ? t.rule
            : ruleObj
              ? String(ruleObj.name || ruleObj.pool || ruleObj.acl || '')
              : undefined
          return {
            nat: String(t.nat || ''),
            interface: t.interface ? String(t.interface) : undefined,
            ruleName: ruleName || undefined,
            before: t.before && typeof t.before === 'object' ? (t.before as Record<string, unknown>) : undefined,
            after: t.after && typeof t.after === 'object' ? (t.after as Record<string, unknown>) : undefined,
            pool: Array.isArray(t.pool) ? (t.pool as [string, string][]) : undefined,
          }
        })
    : []

  const filters = Array.isArray(raw.filters)
    ? raw.filters
        .filter((f): f is Record<string, unknown> => !!f && typeof f === 'object')
        .map(f => ({
          interface: String(f.interface || ''),
          direction: String(f.direction || ''),
          acl: String(f.acl || ''),
          result: String(f.result || ''),
          rule: typeof f.rule === 'string' || typeof f.rule === 'number' ? f.rule : undefined,
          needs: Array.isArray(f.needs) ? f.needs.map(String) : undefined,
        }))
    : []

  const interfaceAlerts: string[] = []
  if (raw.interface_states && typeof raw.interface_states === 'object') {
    for (const [role, st] of Object.entries(raw.interface_states as Record<string, Record<string, unknown>>)) {
      if (!st || typeof st !== 'object') continue
      const iface = String(st.interface || role)
      const status = st.oper_status ? String(st.oper_status) : ''
      const diag = st.vlan_diag === 'no_active_vlan_members' ? '（无活跃 VLAN 成员口）' : ''
      if (status && status !== 'up') {
        interfaceAlerts.push(`${iface} ${status}${diag}`)
      } else if (st.admin_status && st.admin_status !== 'up') {
        interfaceAlerts.push(`${iface} admin-${st.admin_status}${diag}`)
      }
    }
  }

  const routeRaw = raw.route && typeof raw.route === 'object' ? (raw.route as Record<string, unknown>) : null
  const route = routeRaw
    ? {
        prefix: routeRaw.prefix ? String(routeRaw.prefix) : undefined,
        protocol: routeRaw.protocol ? String(routeRaw.protocol) : undefined,
        preference: typeof routeRaw.preference === 'number' ? routeRaw.preference : undefined,
        metric: typeof routeRaw.metric === 'number' ? routeRaw.metric : undefined,
        nextHop: routeRaw.next_hop ? String(routeRaw.next_hop) : undefined,
        outInterface: routeRaw.out_interface ? String(routeRaw.out_interface) : undefined,
      }
    : null

  const pbrRaw = raw.policy_route && typeof raw.policy_route === 'object' ? (raw.policy_route as Record<string, unknown>) : null
  const policyRoute = pbrRaw
    ? {
        interface: pbrRaw.interface ? String(pbrRaw.interface) : undefined,
        policy: pbrRaw.policy ? String(pbrRaw.policy) : undefined,
        node: pbrRaw.node ? String(pbrRaw.node) : undefined,
        result: pbrRaw.result ? String(pbrRaw.result) : undefined,
        nextHop: pbrRaw['next-hop'] ? String(pbrRaw['next-hop']) : undefined,
      }
    : null

  const tunnelRaw = raw.tunnel && typeof raw.tunnel === 'object' ? (raw.tunnel as Record<string, unknown>) : null
  const tunnel = tunnelRaw
    ? {
        kind: tunnelRaw.kind ? String(tunnelRaw.kind) : undefined,
        endpoint: tunnelRaw.endpoint ? String(tunnelRaw.endpoint) : undefined,
        vni: typeof tunnelRaw.vni === 'number' ? tunnelRaw.vni : undefined,
      }
    : null

  const notObserved = Array.isArray(raw.not_observed) ? raw.not_observed.map(String) : []
  const inlineManuals = gaps
    .filter(g => g.status === 'manual_inline_device' && g.manualNode)
    .map(g => ({
      name: g.manualNode!.name,
      roleLabel: g.manualNode!.roleLabel || '串接设备',
      mgmtUrl: g.manualNode!.mgmtUrl,
      notes: g.manualNode!.notes,
    }))
  const l2Gap = gaps.find(g => g.status === 'l2_vlan_not_forwarded')
  const l2VlanDrop = l2Gap ? { vlan: l2Gap.vlan, port: l2Gap.port, peerPort: l2Gap.peerPort } : null

  // Build concise inline badges for the hop card.
  const badges: HopBadge[] = []
  const vrf = String(raw.vrf || 'default')
  if (vrf && vrf !== 'default') badges.push({ text: `VRF ${vrf}`, tone: 'neutral' })
  if (tunnel?.kind) badges.push({ text: tunnel.vni ? `${tunnel.kind.toUpperCase()} VNI ${tunnel.vni}` : tunnel.kind.toUpperCase(), tone: 'info' })

  for (const tr of translations) {
    if (tr.nat === 'session') {
      badges.push({ text: 'NAT 会话还原', tone: 'info', title: tr.ruleName })
    } else {
      const before = formatAddrPort(tr.before)
      const after = formatAddrPort(tr.after)
      const tag = tr.nat === 'source' ? 'SNAT' : tr.nat === 'destination' ? 'DNAT' : 'NAT'
      const label = before && after ? `${tag} ${before}→${after}` : tr.pool?.length ? `${tag} 地址池` : tag
      badges.push({ text: label, tone: tr.pool?.length && !after ? 'warn' : 'info', title: tr.ruleName })
    }
  }

  if (securityPolicy) {
    if (securityPolicy.result === 'deny') {
      badges.push({ text: `策略拒绝 · ${securityPolicy.rule || '默认'}`, tone: 'blocked' })
    } else if (securityPolicy.result === 'permit') {
      const prefix = securityPolicy.basis === 'stateful_session' ? '会话放行' : '策略放行'
      badges.push({ text: securityPolicy.rule ? `${prefix} · ${securityPolicy.rule}` : prefix, tone: 'ok' })
    } else {
      badges.push({ text: '策略待定', tone: 'warn', title: securityPolicy.needs?.join('、') })
    }
  }

  for (const flt of filters) {
    if (flt.result === 'deny') {
      badges.push({ text: `ACL拒绝 · ${flt.acl}`, tone: 'blocked' })
    } else if (flt.result === 'undetermined') {
      badges.push({ text: `ACL待定 · ${flt.acl}`, tone: 'warn' })
    }
  }

  if (interfaceAlerts.length) {
    badges.push({ text: interfaceAlerts[0], tone: 'blocked' })
  }

  const warnGapCount = gaps.filter(g => g.status !== 'manual_inline_device' && g.status !== 'l2_vlan_not_forwarded').length
  if (warnGapCount > 0 && !badges.some(b => b.tone === 'warn' || b.tone === 'blocked')) {
    badges.push({ text: `${warnGapCount} 项缺口`, tone: 'warn' })
  }

  // Overall hop tone.
  const endTone = END_STATUS[endStatus]?.[1] || 'warn'
  const isBlockedHere =
    (isLast && endTone === 'blocked') ||
    securityPolicy?.result === 'deny' ||
    filters.some(f => f.result === 'deny') ||
    interfaceAlerts.length > 0 ||
    Boolean(l2VlanDrop)
  const isWarnHere =
    (isLast && endTone === 'warn') ||
    gaps.length > 0 ||
    notObserved.length > 0 ||
    securityPolicy?.result === 'undetermined' ||
    filters.some(f => f.result === 'undetermined')
  const tone: Tone = isBlockedHere ? 'blocked' : isWarnHere ? 'warn' : 'ok'

  return {
    index,
    device,
    vrf,
    inInterface: raw.in_interface ? String(raw.in_interface) : null,
    outInterface: raw.out_interface ? String(raw.out_interface) : null,
    nextHop: raw.next_hop ? String(raw.next_hop) : null,
    route,
    interfaceAlerts,
    translations,
    filters,
    securityPolicy,
    policyRoute,
    tunnel,
    notObserved,
    gaps,
    inlineManuals,
    l2VlanDrop,
    badges,
    tone,
  }
}

function summarizeEndDetail(end: Record<string, unknown>): string {
  const parts: string[] = []
  if (end.acl) parts.push(`ACL ${end.acl}${end.rule != null ? ` 规则 ${end.rule}` : ''}`)
  if (end.rule && !end.acl) parts.push(`规则 ${end.rule}`)
  if (end.interface) parts.push(`接口 ${end.interface}`)
  if (end.next_hop) parts.push(`下一跳 ${end.next_hop}`)
  if (end.vlan_diag === 'no_active_vlan_members') parts.push('无活跃 VLAN 成员口')
  if (end.reason) parts.push(String(end.reason))
  return parts.join(' · ')
}

function normalizeDirection(
  key: 'forward' | 'reverse',
  raw: Record<string, unknown> | undefined,
  fallbackFrom: string,
  fallbackTo: string,
  byAddr: Map<string, Record<string, unknown>>,
  byName: Map<string, Record<string, unknown>>,
): NormalizedDirection {
  const part = raw || {}
  const status = String(part.status || 'partial')
  const [statusLabel, statusTone] = DIR_STATUS[status] || [status, 'warn']
  const rawPaths = Array.isArray(part.paths) ? part.paths : []
  const paths: NormalizedBranch[] = rawPaths
    .filter((p): p is Record<string, unknown> => !!p && typeof p === 'object')
    .map(branch => {
      const endRaw = branch.end && typeof branch.end === 'object' ? (branch.end as Record<string, unknown>) : {}
      const endStatus = String(endRaw.status || status)
      const [endLabel, endTone] = END_STATUS[endStatus] || [endStatus, 'warn']
      const rawHops = Array.isArray(branch.hops) ? branch.hops : []
      const hops = rawHops
        .filter((h): h is Record<string, unknown> => !!h && typeof h === 'object')
        .map((h, idx) => normalizeHop(h, idx, idx === rawHops.length - 1, endStatus, byAddr, byName))
      return {
        hops,
        endStatus,
        endLabel,
        endTone,
        endDetail: summarizeEndDetail(endRaw),
        endRaw,
      }
    })
  const gaps = Array.isArray(part.gaps)
    ? part.gaps.filter((g): g is Record<string, unknown> => !!g && typeof g === 'object').map(normalizeGap)
    : []
  const translated = part.translated && typeof part.translated === 'object'
    ? (part.translated as { src?: string | null; dst?: string | null })
    : undefined
  return {
    key,
    from: String(part.from || fallbackFrom),
    to: String(part.to || fallbackTo),
    status,
    statusLabel,
    statusTone,
    note: part.note ? String(part.note) : undefined,
    translated,
    paths,
    gaps,
  }
}

function normalizeOne(raw: Record<string, unknown>): NormalizedTrace | null {
  if (!raw.src || !raw.dst || (!raw.forward && !raw.reverse)) return null
  const byAddr = new Map<string, Record<string, unknown>>()
  const byName = new Map<string, Record<string, unknown>>()
  if (Array.isArray(raw.devices)) {
    for (const dev of raw.devices) {
      if (!dev || typeof dev !== 'object') continue
      const obj = dev as Record<string, unknown>
      if (obj.address) byAddr.set(String(obj.address), obj)
      if (obj.name) byName.set(String(obj.name), obj)
    }
  }
  const src = String(raw.src)
  const dst = String(raw.dst)
  const forward = normalizeDirection(
    'forward',
    raw.forward as Record<string, unknown> | undefined,
    src,
    dst,
    byAddr,
    byName,
  )
  const reverse = normalizeDirection(
    'reverse',
    raw.reverse as Record<string, unknown> | undefined,
    dst,
    src,
    byAddr,
    byName,
  )
  return {
    networkName: raw.network ? String(raw.network) : null,
    src,
    dst,
    flowLabel: formatFlow(raw.flow),
    symmetric: typeof raw.symmetric === 'boolean' ? raw.symmetric : null,
    forward,
    reverse,
  }
}

/** Parse the JSON string stored in a `topology__trace_path` business citation excerpt. */
export function parseTraceEvidence(excerpt: string): NormalizedTrace[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(excerpt)
  } catch {
    return []
  }
  const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : []
  const result: NormalizedTrace[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const trace = normalizeOne(item as Record<string, unknown>)
    if (trace) result.push(trace)
  }
  return result
}

/** Format one NAT translation into concise engineer-readable text instead of raw JSON. */
export function formatTranslation(tr: NormalizedTranslation): string {
  const kindLabel =
    tr.nat === 'source'
      ? '源 NAT'
      : tr.nat === 'destination'
        ? '目的 NAT'
        : tr.nat === 'session'
          ? '会话还原'
          : tr.nat
  const rule = tr.ruleName ? `（${tr.ruleName}）` : ''
  const before = formatAddrPort(tr.before)
  const after = formatAddrPort(tr.after)
  const poolText = tr.pool?.length ? `地址池 ${tr.pool.map(r => r.join('–')).join(', ')}` : ''
  if (before && after) return `${kindLabel}${rule}：${before} → ${after}`
  if (before && poolText) return `${kindLabel}${rule}：${before} → ${poolText}（具体 IP 未知）`
  if (poolText) return `${kindLabel}${rule}：${poolText}`
  return `${kindLabel}${rule}`
}

/** Build a targeted follow-up question for the chat input when the user clicks "追问这台设备". */
export function buildFollowUpPrompt(
  trace: NormalizedTrace,
  direction: NormalizedDirection,
  hop: NormalizedHop,
): string {
  const target = hop.device.address ? `${hop.device.name}（${hop.device.address}）` : hop.device.name
  const flow = `${direction.from} → ${direction.to}${trace.flowLabel ? `（${trace.flowLabel}）` : ''}`
  if (hop.l2VlanDrop) {
    const vlan = hop.l2VlanDrop.vlan != null ? `VLAN ${hop.l2VlanDrop.vlan}` : '对应 VLAN'
    const port = hop.l2VlanDrop.port ? `${hop.l2VlanDrop.port} 的` : ''
    return `请登录 ${target}核查 ${port}${vlan} 放行配置、接口状态和最近日志，确认 ${flow} 是否在此中断。`
  }
  if (hop.securityPolicy?.result === 'deny' || hop.gaps.some(g => g.status.startsWith('security_policy'))) {
    return `请登录 ${target}核查 ${flow} 的安全策略命中情况、当前防火墙会话表和最近日志。`
  }
  if (hop.notObserved.length) {
    return `请登录 ${target}补查未采集的表项（${hop.notObserved.join('、')}），确认对 ${flow} 的实际过滤或转发影响。`
  }
  if (hop.interfaceAlerts.length) {
    return `请登录 ${target}核查异常接口（${hop.interfaceAlerts.join('、')}）的物理/协议状态、成员口及最近日志。`
  }
  if (hop.translations.length) {
    return `请登录 ${target}核查 ${flow} 的 NAT 策略、地址池及当前活跃会话转换情况。`
  }
  return `请登录 ${target}进一步核查 ${flow} 的实时路由表、接口状态及最近设备日志。`
}
