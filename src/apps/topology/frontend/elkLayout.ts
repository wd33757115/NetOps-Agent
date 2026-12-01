// Lazy-loaded ELK layout engine:
// - 'layered-down': Sugiyama hierarchical layout + orthogonal obstacle-avoiding edge routing (top -> bottom)
// - 'layered-right': Horizontal pipeline layout + orthogonal routing (left -> right, ideal for path traces)
// - 'stress': Stress-majorization mesh/force layout (ideal for rings, full-mesh WANs, multi-site fabrics)
// Automatically falls back to fast O(N+E) layout when visible nodes exceed 220.

import { NODE_HEIGHT, nodeWidth, type LayoutLink, type LayoutNode, type Point } from './layout'

export type LayoutAlgorithm = 'layered-down' | 'layered-right' | 'stress'

export interface ElkEdgeRoute {
  points: Point[]
  labelPos?: Point
}

export interface ElkLayoutResult {
  algorithm: LayoutAlgorithm
  positions: Map<string, Point>
  edgeRoutes: Map<string, ElkEdgeRoute>
}

interface ElkInstance {
  layout: (graph: Record<string, unknown>) => Promise<{
    children?: Array<{ id: string; x?: number; y?: number }>
    edges?: Array<{
      id: string
      sections?: Array<{
        startPoint: { x: number; y: number }
        endPoint: { x: number; y: number }
        bendPoints?: Array<{ x: number; y: number }>
      }>
    }>
  }>
}

import elkWorkerUrl from 'elkjs/lib/elk-worker.min.js?url'

let elkPromise: Promise<ElkInstance> | null = null

async function getElk(): Promise<ElkInstance> {
  if (!elkPromise) {
    elkPromise = import('elkjs/lib/elk-api.js').then(mod => {
      const Ctor = (mod.default || mod) as unknown as new (opts?: { workerUrl?: string }) => ElkInstance
      return new Ctor({ workerUrl: elkWorkerUrl })
    })
  }
  return elkPromise
}

export const ELK_MAX_NODES = 220
export const ELK_MAX_LINKS = 450

function simplifyPoints(pts: Point[]): Point[] {
  if (pts.length <= 2) return pts
  const out: Point[] = [pts[0]]
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = out[out.length - 1]
    const curr = pts[i]
    const next = pts[i + 1]
    const sameX = Math.abs(prev.x - curr.x) < 0.5 && Math.abs(curr.x - next.x) < 0.5
    const sameY = Math.abs(prev.y - curr.y) < 0.5 && Math.abs(curr.y - next.y) < 0.5
    if (!sameX && !sameY) out.push(curr)
  }
  out.push(pts[pts.length - 1])
  return out
}

function longestSegmentMidpoint(pts: Point[]): Point | undefined {
  if (pts.length < 2) return undefined
  let bestLen = -1
  let bestMid: Point = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 }
  for (let i = 0; i < pts.length - 1; i++) {
    const dx = pts[i + 1].x - pts[i].x
    const dy = pts[i + 1].y - pts[i].y
    const len = Math.hypot(dx, dy)
    if (len > bestLen) {
      bestLen = len
      bestMid = { x: pts[i].x + dx / 2, y: pts[i].y + dy / 2 }
    }
  }
  return bestMid
}

/**
 * Convert ELK orthogonal polyline points into a crisp rounded-corner SVG path.
 */
export function buildRoundedOrthogonalPath(rawPoints: Point[], cornerRadius = 8): string {
  const pts = simplifyPoints(rawPoints)
  if (pts.length < 2) return ''
  if (pts.length === 2) {
    return `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)} L ${pts[1].x.toFixed(1)} ${pts[1].y.toFixed(1)}`
  }
  const cmds: string[] = [`M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`]
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1]
    const curr = pts[i]
    const next = pts[i + 1]
    const v1x = curr.x - prev.x
    const v1y = curr.y - prev.y
    const v2x = next.x - curr.x
    const v2y = next.y - curr.y
    const len1 = Math.hypot(v1x, v1y)
    const len2 = Math.hypot(v2x, v2y)
    if (len1 < 1 || len2 < 1) {
      cmds.push(`L ${curr.x.toFixed(1)} ${curr.y.toFixed(1)}`)
      continue
    }
    const r = Math.min(cornerRadius, len1 / 2, len2 / 2)
    const p1x = curr.x - (v1x / len1) * r
    const p1y = curr.y - (v1y / len1) * r
    const p2x = curr.x + (v2x / len2) * r
    const p2y = curr.y + (v2y / len2) * r
    cmds.push(`L ${p1x.toFixed(1)} ${p1y.toFixed(1)}`)
    cmds.push(`Q ${curr.x.toFixed(1)} ${curr.y.toFixed(1)} ${p2x.toFixed(1)} ${p2y.toFixed(1)}`)
  }
  const last = pts[pts.length - 1]
  cmds.push(`L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`)
  return cmds.join(' ')
}

export async function runElkLayout(
  nodes: LayoutNode[],
  links: LayoutLink[],
  options: {
    algorithm: LayoutAlgorithm
    tiers: Map<string, number>
    pathOrder?: Map<string, number>
  },
): Promise<ElkLayoutResult | null> {
  if (!nodes.length || nodes.length > ELK_MAX_NODES || links.length > ELK_MAX_LINKS) {
    return null
  }

  const elk = await getElk()
  const { algorithm, tiers, pathOrder } = options
  const nodeIds = new Set(nodes.map(n => n.id))
  const degree = new Map<string, number>()
  for (const l of links) {
    if (nodeIds.has(l.source) && nodeIds.has(l.target) && l.source !== l.target) {
      degree.set(l.source, (degree.get(l.source) || 0) + 1)
      degree.set(l.target, (degree.get(l.target) || 0) + 1)
    }
  }

  // Orient edges cleanly for layered algorithms so backbone sits at top/left and paths flow left -> right.
  const elkEdges: Array<{ id: string; sources: string[]; targets: string[]; _flipped?: boolean }> = []
  const flippedIds = new Set<string>()
  for (const link of links) {
    if (link.source === link.target || !nodeIds.has(link.source) || !nodeIds.has(link.target)) continue
    let src = link.source
    let tgt = link.target
    if (algorithm !== 'stress') {
      const pSrc = pathOrder?.get(src)
      const pTgt = pathOrder?.get(tgt)
      if (pSrc !== undefined && pTgt !== undefined && pSrc !== pTgt) {
        if (pSrc > pTgt) {
          ;[src, tgt] = [tgt, src]
          flippedIds.add(link.id)
        }
      } else {
        const tSrc = tiers.get(src) ?? 0
        const tTgt = tiers.get(tgt) ?? 0
        if (tSrc > tTgt) {
          ;[src, tgt] = [tgt, src]
          flippedIds.add(link.id)
        } else if (tSrc === tTgt && (degree.get(src) || 0) < (degree.get(tgt) || 0)) {
          ;[src, tgt] = [tgt, src]
          flippedIds.add(link.id)
        }
      }
    }
    elkEdges.push({ id: link.id, sources: [src], targets: [tgt] })
  }

  const layoutOptions: Record<string, string> =
    algorithm === 'stress'
      ? {
          'elk.algorithm': 'stress',
          'org.eclipse.elk.stress.desiredEdgeLength': nodes.length > 40 ? '260' : '240',
          'org.eclipse.elk.spacing.nodeNode': '72',
          'org.eclipse.elk.padding': '[top=48,left=48,bottom=48,right=48]',
        }
      : {
          'elk.algorithm': 'layered',
          'elk.direction': algorithm === 'layered-right' ? 'RIGHT' : 'DOWN',
          'elk.edgeRouting': 'ORTHOGONAL',
          'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
          'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
          'elk.layered.nodePlacement.bk.fixedAlignment': 'BALANCED',
          'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
          'elk.spacing.nodeNode': algorithm === 'layered-right' ? '64' : '52',
          'elk.layered.spacing.nodeNodeBetweenLayers': algorithm === 'layered-right' ? '196' : '96',
          'elk.layered.spacing.edgeNodeBetweenLayers': '28',
          'elk.layered.spacing.edgeEdgeBetweenLayers': '18',
          'elk.spacing.edgeNode': '26',
          'elk.spacing.edgeEdge': '16',
          'elk.layered.mergeEdges': 'false',
          'elk.padding': '[top=48,left=48,bottom=48,right=48]',
        }

  const graph = {
    id: 'root',
    layoutOptions,
    children: nodes.map(n => ({
      id: n.id,
      width: nodeWidth(n),
      height: NODE_HEIGHT,
    })),
    edges: elkEdges,
  }

  const laidOut = await elk.layout(graph)
  const positions = new Map<string, Point>()
  for (const child of laidOut.children || []) {
    positions.set(child.id, {
      x: Math.round(child.x ?? 0),
      y: Math.round(child.y ?? 0),
    })
  }

  const edgeRoutes = new Map<string, ElkEdgeRoute>()
  if (algorithm !== 'stress') {
    for (const edge of laidOut.edges || []) {
      const section = edge.sections?.[0]
      if (!section) continue
      let pts: Point[] = [
        section.startPoint,
        ...(section.bendPoints || []),
        section.endPoint,
      ]
      if (flippedIds.has(edge.id)) {
        pts = [...pts].reverse()
      }
      const clean = simplifyPoints(pts)
      edgeRoutes.set(edge.id, {
        points: clean,
        labelPos: longestSegmentMidpoint(clean),
      })
    }
  }

  return { algorithm, positions, edgeRoutes }
}
