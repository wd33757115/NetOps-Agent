// Deterministic O(N + E) hybrid topological layout & dual/multi-homed clustering engine
// engineered for 3-device labs up to 1,000+ device enterprise/DC networks.
import { inferDeviceRole, ROLE_META, type DeviceRole } from './DeviceIcons'

export interface LayoutNode {
  id: string
  name?: string
  address?: string
  model_family?: string
  manual_role?: string
  identity_status: string
  freshness?: string
  cluster_count?: number
  cluster_members?: string[]
  cluster_parent?: string
  cluster_parents?: string[]
}

export interface LayoutLink {
  id: string
  source: string
  target: string
  label?: string
  state?: string
  available?: boolean | null
  freshness?: string
  direction?: string
  link_type?: string
  aggregated_count?: number
}

export interface Point { x: number; y: number }
export type Side = 'top' | 'bottom' | 'left' | 'right'

export const NODE_WIDTH = 220
export const NODE_HEIGHT = 76
export const CLUSTER_WIDTH = 236
export const CLUSTER_HEIGHT = 76
export const SEGMENT_WIDTH = 176
export const nodeWidth = (node: LayoutNode) =>
  node.identity_status === 'cluster'
    ? CLUSTER_WIDTH
    : node.identity_status === 'segment'
      ? SEGMENT_WIDTH
      : NODE_WIDTH

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export type GraphViewMode = 'auto' | 'tiered' | 'clustered' | 'ego' | 'path'

export interface ProjectedGraph<N extends LayoutNode, L extends LayoutLink> {
  nodes: N[]
  links: L[]
  positions: Map<string, Point>
  tiers: Map<string, number>
  roles: Map<string, DeviceRole>
  effectiveMode: 'tiered' | 'clustered' | 'ego' | 'path'
  totalNodes: number
  hiddenByCluster: number
}

function buildAdjacency(nodes: LayoutNode[], links: LayoutLink[]) {
  const byId = new Map(nodes.map(n => [n.id, n]))
  const adj = new Map<string, Set<string>>(nodes.map(n => [n.id, new Set()]))
  for (const link of links) {
    if (link.source === link.target || !byId.has(link.source) || !byId.has(link.target)) continue
    adj.get(link.source)!.add(link.target)
    adj.get(link.target)!.add(link.source)
  }
  return { byId, adj }
}

const isSpineName = (name?: string) => /(?:^|[\s._-])SPINE\d*(?=$|[\s._-])/i.test(name || '')
const isCoreRouterName = (name?: string) => /(?:^|[\s._-])(P\d*|CR\d*|RR\d*)(?=$|[\s._-])/i.test(name || '')
const isPeRouterName = (name?: string) => /(?:^|[\s._-])PE\d*(?=$|[\s._-])/i.test(name || '')

/**
 * Hybrid role-anchored + topological BFS tier assignment:
 * - Builds infrastructure-only adjacency (excluding endpoints/segments/clusters) so
 *   attached host count never inflates a leaf switch's core centrality.
 * - Border/Core routers (P, BR, WAN, AR) and DC Spines anchor Tier 0; PE routers sit
 *   below P routers when both exist; switches inherit shortest hop depth from anchors.
 * - Endpoints/segments/clusters ALWAYS occupy dedicated bottom tiers below all devices.
 */
export function assignTiers(nodes: LayoutNode[], links: LayoutLink[]) {
  const tiers = new Map<string, number>()
  const roles = new Map<string, DeviceRole>()
  if (!nodes.length) return { tiers, roles }

  const { byId, adj } = buildAdjacency(nodes, links)
  for (const node of nodes) {
    roles.set(node.id, inferDeviceRole(node))
  }

  const isInfra = (id: string) => {
    const r = roles.get(id)
    return r !== undefined && r !== 'endpoint' && r !== 'segment' && r !== 'cluster'
  }
  const infraNodes = nodes.filter(n => isInfra(n.id))

  // Infrastructure-only adjacency so host links never skew core/spine selection
  const infraAdj = new Map<string, Set<string>>(infraNodes.map(n => [n.id, new Set()]))
  for (const link of links) {
    if (link.source !== link.target && infraAdj.has(link.source) && infraAdj.has(link.target)) {
      infraAdj.get(link.source)!.add(link.target)
      infraAdj.get(link.target)!.add(link.source)
    }
  }

  // Step 1: pick multi-source BFS seeds from true backbone anchors
  const queue: [string, number][] = []
  const routers = infraNodes.filter(n => roles.get(n.id) === 'router')
  const firewalls = infraNodes.filter(n => roles.get(n.id) === 'firewall')
  const spines = infraNodes.filter(n => isSpineName(n.name))

  const seed = (id: string, depth: number) => {
    if (depth < (tiers.get(id) ?? Infinity)) {
      tiers.set(id, depth)
      queue.push([id, depth])
    }
  }

  if (routers.length > 0) {
    // When explicit MPLS Core P routers exist alongside PE routers, anchor P at Tier 0
    // so PEs naturally fall to Tier 1 below P instead of flattening onto Tier 0.
    const coreRouters = routers.filter(r => isCoreRouterName(r.name))
    const hasExplicitPAndPe = coreRouters.length > 0 && routers.some(r => isPeRouterName(r.name))
    const topRouters = hasExplicitPAndPe
      ? routers.filter(r => !isPeRouterName(r.name))
      : routers
    for (const r of topRouters) seed(r.id, 0)
    // Fabric Spines not directly wired to Tier-0 routers act as parallel Tier-0 fabric backbones
    // (e.g. MPLS P + EVPN SPINE1/2 side-by-side above PE/LEAF).
    const topRouterIds = new Set(topRouters.map(r => r.id))
    for (const sp of spines) {
      const touchesTopRouter = [...(infraAdj.get(sp.id) || [])].some(nb => topRouterIds.has(nb))
      if (!touchesTopRouter) seed(sp.id, 0)
    }
    for (const fw of firewalls) {
      const touchesRouter = [...(infraAdj.get(fw.id) || [])].some(nb => roles.get(nb) === 'router')
      if (!touchesRouter) seed(fw.id, 1)
    }
  } else if (firewalls.length > 0) {
    for (const fw of firewalls) seed(fw.id, 0)
    for (const sp of spines) {
      const touchesFw = [...(infraAdj.get(sp.id) || [])].some(nb => roles.get(nb) === 'firewall')
      if (!touchesFw) seed(sp.id, 0)
    }
  } else if (spines.length > 0) {
    for (const sp of spines) seed(sp.id, 0)
  } else if (infraNodes.length > 0) {
    // Pure unnamed switch fabric: promote ONLY the top high-degree hub(s) (never > 25% of devices)
    let maxDeg = 0
    for (const n of infraNodes) {
      const deg = infraAdj.get(n.id)?.size || 0
      if (deg > maxDeg) maxDeg = deg
    }
    const maxSeeds = Math.max(1, Math.min(4, Math.floor(infraNodes.length * 0.25)))
    const sorted = [...infraNodes].sort(
      (a, b) => (infraAdj.get(b.id)?.size || 0) - (infraAdj.get(a.id)?.size || 0) || compare(a.id, b.id),
    )
    const hubSeeds =
      maxDeg >= 2
        ? sorted.filter(n => (infraAdj.get(n.id)?.size || 0) === maxDeg).slice(0, maxSeeds)
        : [sorted[0]]
    for (const s of hubSeeds.length ? hubSeeds : [sorted[0]]) seed(s.id, 0)
  }

  // Step 2: shortest-hop BFS over infrastructure links only (O(N + E))
  const runBfs = (initial: [string, number][]) => {
    let head = 0
    while (head < initial.length) {
      const [curr, depth] = initial[head++]
      if ((tiers.get(curr) ?? Infinity) < depth) continue
      const neighbors = [...(infraAdj.get(curr) || [])].sort(compare)
      for (const nb of neighbors) {
        if (!byId.has(nb)) continue
        const nextDepth = Math.min(depth + 1, 8)
        if (nextDepth < (tiers.get(nb) ?? Infinity)) {
          tiers.set(nb, nextDepth)
          initial.push([nb, nextDepth])
        }
      }
    }
  }

  runBfs(queue)

  // Step 3: disconnected infrastructure components
  const unvisited = infraNodes
    .filter(n => !tiers.has(n.id))
    .sort((a, b) => (infraAdj.get(b.id)?.size || 0) - (infraAdj.get(a.id)?.size || 0) || compare(a.id, b.id))
  for (const root of unvisited) {
    if (tiers.has(root.id)) continue
    const baseTier = Math.min(ROLE_META[roles.get(root.id)!].tier, 2)
    tiers.set(root.id, baseTier)
    runBfs([[root.id, baseTier]])
  }

  // Step 4: clusters sit below their parent(s); endpoints & shared segments ALWAYS sit in a
  // dedicated bottom tier so host cards never mix into a device row.
  let maxInfraTier = 0
  for (const n of infraNodes) {
    const t = tiers.get(n.id) ?? 0
    if (t > maxInfraTier) maxInfraTier = t
  }
  for (const node of nodes) {
    if (tiers.has(node.id)) continue
    const role = roles.get(node.id)
    if (role === 'cluster') {
      const parentTiers = [...(adj.get(node.id) || [])]
        .map(nb => tiers.get(nb))
        .filter((t): t is number => t !== undefined)
      tiers.set(node.id, parentTiers.length ? Math.max(...parentTiers) + 1 : maxInfraTier + 1)
    } else {
      tiers.set(node.id, maxInfraTier + 1)
    }
  }

  return { tiers, roles }
}

/**
 * Progressive clustering & subgraph projection for 1,000+ device topologies:
 * - 'path': show only nodes/links on the active traced path
 * - 'ego': show k-hop neighborhood around a selected/searched center device
 * - 'clustered' (or 'auto' when nodes > 60):
 *     1) Runs topological tier assignment FIRST so Core -> Dist -> Access depth is known.
 *     2) Folds BOTH single-homed AND dual/multi-homed (2..4 uplinks) leaf/access devices
 *        that share the exact same uplink parent set and have no downstream children!
 *     3) Groups isolated nodes by /24 management prefix.
 *     4) Collapses parallel inter-device links when the graph is large.
 */
export function projectGraph<N extends LayoutNode, L extends LayoutLink>(
  rawNodes: N[],
  rawLinks: L[],
  options: {
    mode: GraphViewMode
    expandedClusters: Set<string>
    pinnedIds: Set<string>
    pathNodeIds?: Set<string>
    egoCenterId?: string
    egoHops?: number
    roleFilter?: DeviceRole | 'all'
  },
): ProjectedGraph<N, L> {
  const totalNodes = rawNodes.length
  const effectiveMode: 'tiered' | 'clustered' | 'ego' | 'path' =
    options.mode === 'path' && options.pathNodeIds?.size
      ? 'path'
      : options.mode === 'ego' && options.egoCenterId
        ? 'ego'
        : options.mode === 'clustered' || (options.mode === 'auto' && totalNodes > 60)
          ? 'clustered'
          : 'tiered'

  let workingNodes = rawNodes
  let workingLinks = rawLinks

  if (options.roleFilter && options.roleFilter !== 'all') {
    const allowed = new Set(
      rawNodes
        .filter(n => inferDeviceRole(n) === options.roleFilter || options.pinnedIds.has(n.id))
        .map(n => n.id),
    )
    workingNodes = rawNodes.filter(n => allowed.has(n.id))
    workingLinks = rawLinks.filter(l => allowed.has(l.source) && allowed.has(l.target))
  }

  if (effectiveMode === 'path' && options.pathNodeIds?.size) {
    const keep = new Set(options.pathNodeIds)
    workingNodes = workingNodes.filter(n => keep.has(n.id))
    workingLinks = workingLinks.filter(l => keep.has(l.source) && keep.has(l.target))
  } else if (effectiveMode === 'ego' && options.egoCenterId) {
    const { adj } = buildAdjacency(workingNodes, workingLinks)
    const maxHops = options.egoHops ?? 2
    const keep = new Set<string>()
    const queue: [string, number][] = [[options.egoCenterId, 0]]
    let head = 0
    while (head < queue.length) {
      const [curr, d] = queue[head++]
      if (keep.has(curr)) continue
      keep.add(curr)
      if (d < maxHops) {
        for (const next of adj.get(curr) || []) {
          if (!keep.has(next)) queue.push([next, d + 1])
        }
      }
    }
    workingNodes = workingNodes.filter(n => keep.has(n.id))
    workingLinks = workingLinks.filter(l => keep.has(l.source) && keep.has(l.target))
  }

  let hiddenByCluster = 0

  if (effectiveMode === 'clustered' && workingNodes.length > 36) {
    const { byId, adj } = buildAdjacency(workingNodes, workingLinks)
    const { tiers: baseTiers, roles: baseRoles } = assignTiers(workingNodes, workingLinks)
    const folded = new Set<string>()
    const clusterNodes: N[] = []
    const clusterLinks: L[] = []
    const groupsByUplinkKey = new Map<string, { parents: string[]; members: N[] }>()
    const isolated: N[] = []

    for (const node of workingNodes) {
      if (options.pinnedIds.has(node.id) || node.identity_status === 'manual') continue
      const role = baseRoles.get(node.id)
      // Never fold top-tier routers/firewalls into leaf clusters
      if (role === 'router' || role === 'firewall') continue
      const neighbors = [...(adj.get(node.id) || [])].sort(compare)
      if (neighbors.length === 0) {
        isolated.push(node)
        continue
      }
      const myTier = baseTiers.get(node.id) ?? 0
      if (neighbors.length === 1) {
        // Single-homed leaf
        const parentId = neighbors[0]
        const key = parentId
        const entry = groupsByUplinkKey.get(key) || { parents: [parentId], members: [] }
        entry.members.push(node)
        groupsByUplinkKey.set(key, entry)
      } else if (neighbors.length <= 4) {
        // Dual-homed / multi-homed edge switch (e.g., dual-homed to a Distribution pair or
        // 4-way Leaf-Spine): every neighbor must be in a strictly higher tier (no downstream children).
        const allHigherTier = neighbors.every(nb => (baseTiers.get(nb) ?? myTier) < myTier)
        if (allHigherTier) {
          const key = neighbors.join('|')
          const entry = groupsByUplinkKey.get(key) || { parents: neighbors, members: [] }
          entry.members.push(node)
          groupsByUplinkKey.set(key, entry)
        }
      }
    }

    for (const [uplinkKey, group] of groupsByUplinkKey.entries()) {
      if (group.members.length < 3) continue
      const clusterId = `cluster:uplink:${uplinkKey}`
      if (options.expandedClusters.has(clusterId)) continue
      const members = group.members.map(n => n.id)
      members.forEach(id => folded.add(id))
      hiddenByCluster += members.length

      const parentNames = group.parents.map(pid => byId.get(pid)?.name || '节点')
      const title =
        parentNames.length === 1
          ? `${parentNames[0]} 下联设备组`
          : parentNames.length === 2
            ? `${parentNames[0]} / ${parentNames[1]} 双上联组`
            : `${parentNames[0]} 等 ${parentNames.length} 上联组`

      clusterNodes.push({
        id: clusterId,
        name: title,
        address: `共 ${members.length} 台 · 点击展开`,
        identity_status: 'cluster',
        freshness: 'observed',
        cluster_count: members.length,
        cluster_members: members,
        cluster_parent: group.parents[0],
        cluster_parents: group.parents,
        tps: [],
      } as unknown as N)

      for (const pid of group.parents) {
        clusterLinks.push({
          id: `cluster-link:${pid}:${uplinkKey}`,
          source: pid,
          target: clusterId,
          source_tp: '',
          target_tp: '',
          freshness: 'observed',
          link_type: 'p2p',
          direction: 'bi',
          label: `${members.length} 条链路`,
          state: 'up',
          available: true,
          aggregated_count: members.length,
        } as unknown as L)
      }
    }

    // Group large sets of isolated nodes by /24 management prefix so 1,000 isolated nodes stay clean.
    if (isolated.length > 12) {
      const buckets = new Map<string, N[]>()
      for (const node of isolated) {
        const prefix = node.address && node.address.includes('.')
          ? node.address.split('.').slice(0, 3).join('.') + '.0/24'
          : '未分组网段'
        const list = buckets.get(prefix) || []
        list.push(node)
        buckets.set(prefix, list)
      }
      for (const [subnet, members] of buckets.entries()) {
        if (members.length < 3) continue
        const clusterId = `cluster:subnet:${subnet}`
        if (options.expandedClusters.has(clusterId)) continue
        members.forEach(n => folded.add(n.id))
        hiddenByCluster += members.length
        clusterNodes.push({
          id: clusterId,
          name: `网段簇 ${subnet}`,
          address: `共 ${members.length} 台 · 点击展开`,
          identity_status: 'cluster',
          freshness: 'observed',
          cluster_count: members.length,
          cluster_members: members.map(n => n.id),
          tps: [],
        } as unknown as N)
      }
    }

    workingNodes = [...workingNodes.filter(n => !folded.has(n.id)), ...clusterNodes]
    const visibleIds = new Set(workingNodes.map(n => n.id))
    workingLinks = [
      ...workingLinks.filter(l => visibleIds.has(l.source) && visibleIds.has(l.target)),
      ...clusterLinks,
    ]
  }

  // Collapse parallel links between the exact same node pair when the graph is large.
  if (workingLinks.length > 120) {
    const merged = new Map<string, L>()
    for (const link of workingLinks) {
      const key = link.source < link.target ? `${link.source}|${link.target}` : `${link.target}|${link.source}`
      const existing = merged.get(key)
      if (!existing) {
        merged.set(key, { ...link, aggregated_count: link.aggregated_count || 1 })
      } else {
        const count = (existing.aggregated_count || 1) + (link.aggregated_count || 1)
        existing.aggregated_count = count
        existing.label = `${count} 条并行链路`
        if (link.available === false) existing.available = false
      }
    }
    workingLinks = [...merged.values()]
  }

  const { positions, tiers, roles } = tieredLayout(workingNodes, workingLinks)
  return {
    nodes: workingNodes,
    links: workingLinks,
    positions,
    tiers,
    roles,
    effectiveMode,
    totalNodes,
    hiddenByCluster,
  }
}

/**
 * Deterministic O(N + E) network-architecture tiered layout:
 * - Assigns true Core -> Distribution -> Access tiers via hybrid role-anchored BFS.
 * - Runs bidirectional barycenter sweeps (downward + upward) to minimize edge crossings.
 * - Uses spacious row spacing & adaptive row width so edges stay readable even on wide tiers.
 */
export function tieredLayout(nodes: LayoutNode[], links: LayoutLink[]) {
  const positions = new Map<string, Point>()
  if (!nodes.length) return { positions, tiers: new Map<string, number>(), roles: new Map<string, DeviceRole>() }

  const { adj } = buildAdjacency(nodes, links)
  const { tiers, roles } = assignTiers(nodes, links)

  // Group into ordered tiers
  const tierMap = new Map<number, LayoutNode[]>()
  for (const node of nodes) {
    const t = tiers.get(node.id) ?? 2
    const list = tierMap.get(t) || []
    list.push(node)
    tierMap.set(t, list)
  }
  const orderedTiers = [...tierMap.keys()].sort((a, b) => a - b)

  // Initial X index order + 2 bidirectional barycenter sweeps (down + up) in O(N + E)
  const orderIndex = new Map<string, number>()
  for (const t of orderedTiers) {
    const list = tierMap.get(t)!
    list.sort((a, b) => (adj.get(b.id)?.size || 0) - (adj.get(a.id)?.size || 0) || compare(a.id, b.id))
    list.forEach((n, idx) => orderIndex.set(n.id, idx))
  }

  const sweepTier = (tierNum: number, direction: 'down' | 'up') => {
    const list = tierMap.get(tierNum)!
    const bary = new Map<string, number>()
    for (const n of list) {
      const allNeighbors = [...(adj.get(n.id) || [])]
      const refNeighbors = allNeighbors.filter(nb =>
        direction === 'down'
          ? (tiers.get(nb) ?? 0) < tierNum
          : (tiers.get(nb) ?? 0) > tierNum,
      )
      const sameTierNeighbors = allNeighbors.filter(nb => (tiers.get(nb) ?? 0) === tierNum)
      let score = orderIndex.get(n.id) ?? 0
      if (refNeighbors.length) {
        score = refNeighbors.reduce((s, nb) => s + (orderIndex.get(nb) ?? 0), 0) / refNeighbors.length
        // Gentle same-tier pull so horizontally linked border nodes (e.g. PE2 <-> LEAF3)
        // naturally gravitate adjacent to each other without breaking parent alignment.
        if (sameTierNeighbors.length) {
          const peerAvg =
            sameTierNeighbors.reduce((s, nb) => s + (orderIndex.get(nb) ?? 0), 0) /
            sameTierNeighbors.length
          score = score * 0.8 + peerAvg * 0.2
        }
      } else if (sameTierNeighbors.length) {
        score =
          sameTierNeighbors.reduce((s, nb) => s + (orderIndex.get(nb) ?? 0), 0) /
          sameTierNeighbors.length
      }
      bary.set(n.id, score)
    }
    list.sort((a, b) => (bary.get(a.id)! - bary.get(b.id)!) || compare(a.id, b.id))
    list.forEach((n, idx) => orderIndex.set(n.id, idx))
  }

  for (let pass = 0; pass < 2; pass++) {
    for (let i = 1; i < orderedTiers.length; i++) sweepTier(orderedTiers[i], 'down')
    for (let i = orderedTiers.length - 2; i >= 0; i--) sweepTier(orderedTiers[i], 'up')
  }

  // Adaptive row width & generous vertical clearance so links stay clean and readable
  const maxPerRow = nodes.length > 160 ? 16 : nodes.length > 48 ? 12 : 8
  const gapX = 56
  const gapY = 112
  const subRowGapY = 58

  const rowWidths: number[] = []
  const tierRows = orderedTiers.map(t => {
    const list = tierMap.get(t)!
    const rows: LayoutNode[][] = []
    for (let i = 0; i < list.length; i += maxPerRow) {
      const chunk = list.slice(i, i + maxPerRow)
      rows.push(chunk)
      const w = chunk.reduce((sum, n) => sum + nodeWidth(n), 0) + Math.max(0, chunk.length - 1) * gapX
      rowWidths.push(w)
    }
    return rows
  })
  const canvasCenterX = Math.max(640, Math.max(0, ...rowWidths) / 2)

  let cursorY = 48
  for (const rows of tierRows) {
    rows.forEach((row, rIdx) => {
      const rowW = row.reduce((sum, n) => sum + nodeWidth(n), 0) + Math.max(0, row.length - 1) * gapX
      let x = canvasCenterX - rowW / 2
      for (const node of row) {
        positions.set(node.id, { x: Math.round(x), y: Math.round(cursorY) })
        x += nodeWidth(node) + gapX
      }
      cursorY += NODE_HEIGHT + (rIdx < rows.length - 1 ? subRowGapY : gapY)
    })
  }

  return { positions, tiers, roles }
}

export function edgeHandles(
  sourcePos: Point,
  targetPos: Point,
): { sourceHandle: Side; targetHandle: Side } {
  const dx = targetPos.x - sourcePos.x
  const dy = targetPos.y - sourcePos.y
  if (Math.abs(dy) >= Math.abs(dx) * 0.55) {
    return dy >= 0
      ? { sourceHandle: 'bottom', targetHandle: 'top' }
      : { sourceHandle: 'top', targetHandle: 'bottom' }
  }
  return dx >= 0
    ? { sourceHandle: 'right', targetHandle: 'left' }
    : { sourceHandle: 'left', targetHandle: 'right' }
}
