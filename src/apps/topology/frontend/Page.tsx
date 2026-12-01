import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link as RouterLink, useNavigate } from 'react-router-dom'
import { Alert, Button, Checkbox, ConfigProvider, Drawer, Dropdown, Empty, Form, Input, InputNumber, Modal, Segmented, Select, Space, Tag, Typography, message } from 'antd'
import { AimOutlined, ApartmentOutlined, ArrowLeftOutlined, ClusterOutlined, DeleteOutlined, DownloadOutlined, EditOutlined, LinkOutlined, NodeIndexOutlined, PlusOutlined, SafetyCertificateOutlined, TableOutlined } from '@ant-design/icons'
import { Background, Controls, Handle, MarkerType, MiniMap, Position, ReactFlow, ReactFlowProvider, useReactFlow, type NodeChange } from '@xyflow/react'
import { edgeHandles, NODE_HEIGHT, nodeWidth, projectGraph, type GraphViewMode, type Point } from './layout'
import { runElkLayout, type ElkLayoutResult, type LayoutAlgorithm } from './elkLayout'
import { RoutedEdge } from './RoutedEdge'
import { DeviceIcon, ROLE_META, type DeviceRole } from './DeviceIcons'
import '@xyflow/react/dist/style.css'
import { api } from '@netops/config/api'
import { useAuth } from '@netops/context/AuthContext'
import DeviceTerminal, { acceptHostKey, readHostKey, type HostKey } from '@netops/platform/terminal/DeviceTerminal'
import Located, { highlightIds, type LocateResult } from './Located'
import PathInspector, { buildPathOverlay, type PathOverlay, type TraceResult } from './PathInspector'
import SnapshotDiffDrawer, { type SnapshotDiffData } from './SnapshotDiffDrawer'
import EvidenceDrawer from './EvidenceDrawer'
import DeviceTablesDrawer from './DeviceTablesDrawer'
import ManualNodeDrawer, { type ManualConnectionItem, type ManualNodeRecord, type ManualVipItem, type PeerDeviceOption } from './ManualNodeDrawer'
import TargetsPanel, { type TargetItem, type TargetSummary } from './TargetsPanel'
import { IssuesPanel, VpnServicesPanel } from './WorkspacePanels'
import './topology.css'

interface Network { id: string; name: string; active_run?: string; current_snapshot?: string; active?: boolean }
interface TopologyNode {
  id: string
  name: string
  address?: string
  addresses?: string[]
  vendor?: string | null
  model_family?: string
  identity_status: string
  freshness: string
  observed_at?: string
  evidence_id?: string
  members?: number
  subnets?: string[]
  tps: { id: string; name: string }[]
  cluster_count?: number
  cluster_members?: string[]
  cluster_parent?: string
  manual_id?: string
  manual_role?: string
  deploy_mode?: 'attached' | 'inline'
  access_mode?: 'web_only' | 'no_collection' | 'opaque'
  mgmt_url?: string | null
  vips?: ManualVipItem[]
  connections?: ManualConnectionItem[]
  notes?: string | null
}
interface Link {
  id: string
  source: string
  target: string
  source_tp: string
  target_tp: string
  freshness: string
  observed_at?: string
  evidence_id?: string
  link_type?: string
  direction?: string
  label?: string
  ends?: string[]
  subnets?: string[]
  evidence?: string[]
  state?: string
  available?: boolean | null
  aggregated_count?: number
}
interface Graph {
  nodes: TopologyNode[]
  links: Link[]
  model_profile: string
  endpoints_omitted?: number
  in_progress?: boolean
}
const NEW_NETWORK = '__new__'
interface Run {
  id: string
  network_id: string
  status: string
  port?: number
  snapshot_id?: string
  graph: Graph
  targets: TargetItem[]
  targets_total?: number
  targets_truncated?: boolean
  target_summary?: TargetSummary
  created_at: string
}
interface History { id: string; status: string; created_at: string; snapshot_id?: string }

const labels: Record<string, string> = { queued: '排队中', running: '发现中', waiting_for_input: '等待人工处理', completed: '已完成', partial: '部分完成', cancelled: '已取消', succeeded: '采集成功', skipped: '人工跳过', observed: '本次观测', advertised: '邻居通告', not_observed: '本次未观测', absent_in_observation: '本次邻接表中未出现', candidate: '候选身份', address_scoped: '地址范围内身份', collected: '已采集', manual: '人工登记', manual_inline: '透明串接（人工）', manual_attached: '旁挂接入（人工）', web_only: '仅 Web 管理', no_collection: '无采集接口', opaque: '第三方/黑盒托管', inline: '透明串接', attached: '旁挂 / 路由接入', host: '未识别端点', endpoint: '未识别端点', segment: '共享网段', p2p: '点到点', mp2mp: '多点共享', bi: '双向', uni: '单向', cluster: '设备聚合簇' }
const failures: Record<string, string> = { platform_unrecognized: '平台未识别，请确认此节点平台或补充适配', platform_ambiguous: '平台识别证据冲突，请人工确认', platform_unsupported: '此平台尚无已验证适配', authentication_failed: '用户名或密码不正确，请输入新的用户名密码', connection_failed: '无法连接设备，可重试或跳过', timeout: '连接或命令超时，可重试或跳过', credential_expired: '本次用户名密码已失效，请重新输入', credentials_required: '请输入用户名和密码', host_key_changed: '设备主机密钥已变化，请核对新指纹', host_key_rejected: '主机密钥未通过校验', parse_failed: '无法识别设备输出，请检查适配与证据', output_incomplete: '设备输出未完整返回', worker_interrupted: '执行中断，请人工确认后重试' }
const loginReasons = ['authentication_failed', 'credential_expired', 'credentials_required']
const profiles = [{ value: 'auto', label: '自动识别（无需预先知道型号）' }, { value: 'comware-lldp-v1', label: 'Comware · LLDP v1' }, { value: 'nxos-lldp-v1', label: 'NX-OS · LLDP v1' }]
const errorMessage = (error: unknown) => {
  const err = error as { response?: { data?: { detail?: unknown } }; message?: string }
  const detail = err?.response?.data?.detail
  if (typeof detail === 'string' && detail) return detail
  if (detail && typeof detail === 'object' && 'message' in detail) return String((detail as { message: unknown }).message)
  return error instanceof Error ? error.message : '操作未完成，请重试'
}
Object.assign(labels, { known: '已知设备', historical: '历史观测', up: '运行中', down: '已断开', unavailable: '不可用', unknown: '状态未知', complete: '采集完成', failed: '采集失败' })
const detailLabels: Record<string, string> = { state: '运行状态', available: '是否可用', collection_status: '采集状态', historical: '历史关系', current_lldp_proven: '本次邻接已确认', state_sources: '端口状态依据', prior_snapshot_id: '原观测快照', prior_evidence: '原观测依据', last_seen: '最后确认时间', last_seen_source: '时间来源', network_id: '网络编号', scope: '关系范围', model_family: '设备型号' }
function detailValue(key: string, value: unknown) {
  if (key === 'available') return value === true ? '可用' : value === false ? '不可用' : '待确认'
  if (typeof value === 'boolean') return value ? '是' : '否'
  if (key === 'state_sources' && Array.isArray(value)) return value.map(s => `${s.address || s.node_id} ${s.interface_name || '端口未知'}：${labels[s.oper_status] || s.oper_status}（${s.observed_at || '无采样时间'}，证据 ${s.evidence_id || '缺失'}）`).join('；')
  return labels[String(value)] || (typeof value === 'object' ? JSON.stringify(value) : String(value))
}

interface NodeViewData {
  name: string
  subtitle: string
  meta: string
  model?: string
  role: DeviceRole
  badges?: { text: string; tone: string }[]
  isCluster?: boolean
  clusterCount?: number
}

const TopologyNodeView = React.memo(function TopologyNodeView({ data }: { data: NodeViewData }) {
  const roleMeta = ROLE_META[data.role]
  return (
    <div className="tp-node-inner">
      <Handle type="target" position={Position.Top} id="top" isConnectable={false} />
      <Handle type="source" position={Position.Top} id="top" isConnectable={false} />
      <Handle type="target" position={Position.Bottom} id="bottom" isConnectable={false} />
      <Handle type="source" position={Position.Bottom} id="bottom" isConnectable={false} />
      <Handle type="target" position={Position.Left} id="left" isConnectable={false} />
      <Handle type="source" position={Position.Left} id="left" isConnectable={false} />
      <Handle type="target" position={Position.Right} id="right" isConnectable={false} />
      <Handle type="source" position={Position.Right} id="right" isConnectable={false} />
      {!!data.badges?.length && (
        <div className="tp-node-badges">
          {data.badges.map(badge => <span key={badge.text} className={`tp-node-badge is-${badge.tone}`}>{badge.text}</span>)}
        </div>
      )}
      <div className="tp-node-icon" style={{ background: roleMeta.bg, borderColor: roleMeta.border }}>
        <DeviceIcon role={data.role} size={20} />
      </div>
      <div className="tp-node-copy">
        <div className="tp-node-title-row">
          <strong title={data.name}>{data.name}</strong>
          {data.model && <em className="tp-node-model">{data.model}</em>}
          {data.isCluster && data.clusterCount && <em className="tp-node-count">+{data.clusterCount}</em>}
        </div>
        <span className="tp-node-addr" title={data.subtitle}>{data.subtitle}</span>
        <small className="tp-node-meta">{data.meta}</small>
      </div>
    </div>
  )
})
const nodeTypes = { topology: TopologyNodeView }
const edgeTypes = { routed: RoutedEdge }

function AdjacentLinks({ node, graph, onLink }: { node: TopologyNode; graph: Graph; onLink: (link: Link) => void }) {
  return <><h3>相邻链路</h3><ul className="tp-adjacencies">{graph.links.filter(link => link.source === node.id || link.target === node.id).map(link => {
    const source = link.source === node.id
    const localPort = node.tps.find(tp => tp.id === (source ? link.source_tp : link.target_tp))?.name || '端口未知'
    const peer = graph.nodes.find(item => item.id === (source ? link.target : link.source))
    const remotePort = peer?.tps.find(tp => tp.id === (source ? link.target_tp : link.source_tp))?.name || '端口未知'
    return <li key={link.id}><button type="button" onClick={() => onLink(link)} aria-label={`${localPort} → ${peer?.name || '未知节点'} ${remotePort}`}><strong>{localPort} → {peer?.name || '未知节点'}</strong><span>{remotePort}{link.state ? ` · ${labels[link.state] || link.state}` : ''}</span></button></li>
  })}</ul></>
}

function loadSavedPositions(storageKey?: string): Record<string, Point> {
  if (!storageKey) return {}
  try {
    const raw = window.localStorage.getItem(storageKey)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') return parsed as Record<string, Point>
  } catch {
    // ignore storage errors
  }
  return {}
}

export function Canvas({
  networkId,
  graph,
  highlight,
  pathOverlay,
  selectedId,
  onNode,
  onLink,
  onClear,
}: {
  networkId?: string
  graph: Graph
  highlight: Set<string>
  pathOverlay?: PathOverlay
  selectedId?: string
  onNode: (node: TopologyNode) => void
  onLink: (link: Link) => void
  onClear?: () => void
}) {
  const { fitView, setCenter } = useReactFlow()
  const [graphMode, setGraphMode] = useState<GraphViewMode>('auto')
  const [layoutAlgo, setLayoutAlgo] = useState<LayoutAlgorithm>('layered-down')
  const [roleFilter, setRoleFilter] = useState<DeviceRole | 'all'>('all')
  const [expandedClusters, setExpandedClusters] = useState<Set<string>>(() => new Set())
  const [egoCenter, setEgoCenter] = useState<string>()
  const [egoHops, setEgoHops] = useState<number>(2)

  const pathNodeIds = useMemo(() => {
    if (!pathOverlay) return undefined
    const set = new Set<string>([...pathOverlay.forwardNodes, ...pathOverlay.reverseNodes])
    return set.size ? set : undefined
  }, [pathOverlay])

  const pinnedIds = useMemo(() => {
    const set = new Set<string>(highlight)
    if (selectedId) set.add(selectedId)
    if (egoCenter) set.add(egoCenter)
    if (pathNodeIds) pathNodeIds.forEach(id => set.add(id))
    return set
  }, [highlight, selectedId, egoCenter, pathNodeIds])

  const projected = useMemo(
    () =>
      projectGraph(graph.nodes, graph.links, {
        mode: graphMode,
        expandedClusters,
        pinnedIds,
        pathNodeIds,
        egoCenterId: egoCenter || selectedId,
        egoHops,
        roleFilter,
      }),
    [graph.nodes, graph.links, graphMode, expandedClusters, pinnedIds, pathNodeIds, egoCenter, selectedId, egoHops, roleFilter],
  )

  // Path-only view automatically flows left -> right as a troubleshooting pipeline.
  const effectiveAlgorithm: LayoutAlgorithm =
    projected.effectiveMode === 'path' ? 'layered-right' : layoutAlgo

  const posStorageKey = networkId
    ? `netops:topology:pos:${networkId}:${projected.effectiveMode === 'path' ? 'path' : effectiveAlgorithm}`
    : undefined
  const [draggedPositions, setDraggedPositions] = useState<Record<string, Point>>(() =>
    loadSavedPositions(posStorageKey),
  )
  const draggedRef = useRef<Record<string, Point>>(draggedPositions)
  draggedRef.current = draggedPositions

  useEffect(() => {
    const loaded = loadSavedPositions(posStorageKey)
    draggedRef.current = loaded
    setDraggedPositions(loaded)
  }, [posStorageKey])

  const [elkState, setElkState] = useState<{ key: string; result: ElkLayoutResult } | null>(null)
  const elkGraphKey = useMemo(() => {
    const nodeSig = projected.nodes.map(n => n.id).join(',')
    const linkSig = projected.links.map(l => l.id).join(',')
    const pathSig =
      projected.effectiveMode === 'path' && pathOverlay?.pathOrder
        ? [...pathOverlay.pathOrder.entries()].map(([k, v]) => `${k}:${v}`).join(',')
        : ''
    return `${effectiveAlgorithm}|${projected.effectiveMode}|${nodeSig}|${linkSig}|${pathSig}`
  }, [effectiveAlgorithm, projected.effectiveMode, projected.nodes, projected.links, pathOverlay?.pathOrder])

  useEffect(() => {
    let cancelled = false
    void runElkLayout(projected.nodes, projected.links, {
      algorithm: effectiveAlgorithm,
      tiers: projected.tiers,
      pathOrder: projected.effectiveMode === 'path' ? pathOverlay?.pathOrder : undefined,
    })
      .then(result => {
        if (!cancelled) setElkState(result ? { key: elkGraphKey, result } : null)
      })
      .catch(() => {
        if (!cancelled) setElkState(null)
      })
    return () => {
      cancelled = true
    }
  }, [elkGraphKey, effectiveAlgorithm, projected.nodes, projected.links, projected.tiers, projected.effectiveMode, pathOverlay?.pathOrder])

  const handleNodesChange = useCallback((changes: NodeChange[]) => {
    let next: Record<string, Point> | null = null
    for (const change of changes) {
      if (change.type === 'position' && change.position) {
        if (!next) next = { ...draggedRef.current }
        next[change.id] = {
          x: Math.round(change.position.x),
          y: Math.round(change.position.y),
        }
      }
    }
    if (next) {
      draggedRef.current = next
      setDraggedPositions(next)
    }
  }, [])

  const persistDraggedPositions = useCallback(() => {
    if (!posStorageKey) return
    try {
      window.localStorage.setItem(posStorageKey, JSON.stringify(draggedRef.current))
    } catch {
      // ignore storage quota errors
    }
  }, [posStorageKey])

  const resetLayout = useCallback(() => {
    draggedRef.current = {}
    setDraggedPositions({})
    if (posStorageKey) {
      try {
        window.localStorage.removeItem(posStorageKey)
      } catch {
        // ignore storage errors
      }
    }
    setTimeout(() => void fitView({ padding: 0.22, maxZoom: 1.05, duration: 240 }), 40)
  }, [fitView, posStorageKey])

  const focus = useMemo(
    () =>
      selectedId
        ? {
            kind: (projected.nodes.some(n => n.id === selectedId) ? 'node' : 'edge') as 'node' | 'edge',
            id: selectedId,
          }
        : undefined,
    [selectedId, projected.nodes],
  )
  const focusedEdges = useMemo(
    () =>
      new Set(
        focus
          ? projected.links
              .filter(link => (focus.kind === 'edge' ? link.id === focus.id : link.source === focus.id || link.target === focus.id))
              .map(link => link.id)
          : [],
      ),
    [focus, projected.links],
  )
  const focusedNodes = useMemo(() => {
    const set = new Set(
      projected.links.filter(link => focusedEdges.has(link.id)).flatMap(link => [link.source, link.target]),
    )
    if (focus?.kind === 'node') set.add(focus.id)
    return set
  }, [focus, focusedEdges, projected.links])

  const hasPath = Boolean(pathOverlay && (pathOverlay.forwardNodes.size > 0 || pathOverlay.reverseNodes.size > 0))
  const largeGraph = projected.nodes.length > 150

  const activeElk = elkState?.key === elkGraphKey ? elkState.result : null
  const basePositions = activeElk?.positions ?? projected.positions

  const effectivePositions = useMemo(() => {
    const merged = new Map<string, Point>(basePositions)
    for (const [id, pt] of Object.entries(draggedPositions)) {
      if (merged.has(id)) merged.set(id, pt)
    }
    return merged
  }, [basePositions, draggedPositions])

  const hasCustomLayout = useMemo(
    () => projected.nodes.some(n => Boolean(draggedPositions[n.id])),
    [projected.nodes, draggedPositions],
  )

  const nodes = useMemo(
    () =>
      projected.nodes.map(node => {
        const role = projected.roles.get(node.id) || 'switch'
        const inFwd = pathOverlay?.forwardNodes.has(node.id)
        const inRev = pathOverlay?.reverseNodes.has(node.id)
        const isBlocked = pathOverlay?.blockedNodes.has(node.id)
        const onPath = Boolean(inFwd || inRev)
        const isSelected = focus?.kind === 'node' && focus.id === node.id
        const isRelated = Boolean(focus && !isSelected && focusedNodes.has(node.id))
        const dimmed = (focus && !focusedNodes.has(node.id) && !onPath) || (hasPath && !onPath && !focus)
        const classes = [
          'topology-node',
          `role-${role}`,
          node.identity_status === 'manual' ? 'manual' : '',
          ['candidate', 'advertised'].includes(node.identity_status) ? 'candidate' : '',
          node.identity_status === 'segment' ? 'segment' : '',
          node.identity_status === 'cluster' ? 'cluster' : '',
          isSelected ? 'is-selected' : '',
          isRelated ? 'is-related' : '',
          highlight.has(node.id) ? 'located' : '',
          isBlocked ? 'path-blocked' : inFwd && inRev ? 'path-both' : inFwd ? 'path-forward' : inRev ? 'path-reverse' : '',
        ]
          .filter(Boolean)
          .join(' ')
        const pos = effectivePositions.get(node.id) ?? { x: 0, y: 0 }
        const w = nodeWidth(node)
        const subtitle =
          node.identity_status === 'cluster'
            ? node.address || `共 ${node.cluster_count || 0} 台设备`
            : node.identity_status === 'manual'
              ? node.address || '仅 Web / 未填 IP'
              : node.address || node.addresses?.[0] || '管理地址待确认'
        const meta =
          node.identity_status === 'cluster'
            ? '点击展开该设备簇'
            : node.identity_status === 'manual'
              ? `${ROLE_META[role].label} · ${node.deploy_mode === 'inline' ? '透明串接' : '人工登记'}`
              : `${ROLE_META[role].label} · ${labels[node.freshness] || node.freshness}`
        return {
          id: node.id,
          type: 'topology',
          position: pos,
          draggable: true,
          style: { width: w, height: NODE_HEIGHT, opacity: dimmed ? 0.28 : 1 },
          data: {
            name: node.name,
            subtitle,
            meta,
            model: node.model_family,
            role,
            badges: pathOverlay?.badges.get(node.id),
            isCluster: node.identity_status === 'cluster',
            clusterCount: node.cluster_count,
          },
          className: classes,
        }
      }),
    [projected, effectivePositions, pathOverlay, focus, focusedNodes, hasPath, highlight],
  )

  const edges = useMemo(() => {
    const posMap = effectivePositions
    const showDefaultLabels = projected.links.length <= 6 || projected.effectiveMode === 'path'
    const fallbackMode = largeGraph
      ? 'straight'
      : effectiveAlgorithm === 'stress'
        ? 'bezier'
        : 'smoothstep'
    return projected.links.map(link => {
      const sp = posMap.get(link.source) ?? { x: 0, y: 0 }
      const tp = posMap.get(link.target) ?? { x: 0, y: 0 }
      const { sourceHandle, targetHandle } = edgeHandles(sp, tp)
      const inFwd = pathOverlay?.forwardEdges.has(link.id)
      const inRev = pathOverlay?.reverseEdges.has(link.id)
      const onPath = Boolean(inFwd || inRev)
      const isSelectedEdge = focus?.kind === 'edge' && focus.id === link.id
      const isAdjacentEdge = focus?.kind === 'node' && focusedEdges.has(link.id)
      const activeEdge = onPath || isSelectedEdge || isAdjacentEdge || (highlight.has(link.source) && highlight.has(link.target))
      const stroke =
        inFwd && inRev ? '#2b4acb'
          : inFwd ? '#1671e8'
            : inRev ? '#0f9d76'
              : link.available === false ? '#cf343d'
                : isSelectedEdge ? '#1671e8'
                  : isAdjacentEdge ? '#4a83d6'
                    : activeEdge ? '#1671e8'
                      : link.state === 'unknown' || link.freshness !== 'observed' ? '#94a3b8'
                        : '#648396'
      const dimmed = (focus && !focusedEdges.has(link.id) && !onPath) || (hasPath && !onPath && !focus)
      const title = [link.label, link.subnets?.[0]].filter(Boolean).join(' · ')
      const showLabel = Boolean(title && (activeEdge || (showDefaultLabels && !largeGraph)))
      const elkRoute = activeElk?.edgeRoutes.get(link.id)
      const isDragged = Boolean(draggedPositions[link.source] || draggedPositions[link.target])
      return {
        id: link.id,
        type: 'routed',
        source: link.source,
        target: link.target,
        sourceHandle,
        targetHandle,
        animated: onPath,
        zIndex: onPath ? 20 : isSelectedEdge ? 15 : activeEdge ? 10 : 0,
        data: {
          routePoints: elkRoute?.points,
          labelPos: elkRoute?.labelPos,
          fallbackMode,
          isDragged,
          labelText: showLabel ? title : undefined,
          labelColor: onPath || isSelectedEdge ? '#12468f' : '#435568',
          labelWeight: onPath || isSelectedEdge ? 600 : 500,
          labelBorder: isSelectedEdge ? '#93c5fd' : '#e2e8f0',
        },
        markerEnd:
          onPath || link.direction === 'bi' || link.direction === 'uni'
            ? { type: MarkerType.ArrowClosed, width: 16, height: 16, color: stroke }
            : undefined,
        markerStart:
          link.direction === 'bi' && !onPath
            ? { type: MarkerType.ArrowClosed, width: 15, height: 15, color: stroke }
            : undefined,
        style: {
          stroke,
          strokeWidth: onPath ? 3 : isSelectedEdge ? 2.8 : isAdjacentEdge ? 2.1 : activeEdge ? 2.4 : 1.7,
          opacity: dimmed ? 0.14 : 1,
          strokeDasharray: onPath ? undefined : link.freshness === 'observed' ? undefined : '5 5',
        },
      }
    })
  }, [projected, effectivePositions, activeElk, draggedPositions, effectiveAlgorithm, pathOverlay, focusedEdges, focus, hasPath, highlight, largeGraph])

  const layoutKey = `${projected.effectiveMode}:${effectiveAlgorithm}:${projected.nodes.length}:${projected.links.length}:${roleFilter}:${activeElk ? elkGraphKey : 'fallback'}`
  useEffect(() => {
    const timer = setTimeout(() => void fitView({ padding: 0.22, maxZoom: 1.05 }), 60)
    return () => clearTimeout(timer)
  }, [fitView, layoutKey])

  const searchOptions = useMemo(
    () =>
      graph.nodes
        .filter(n => n.identity_status !== 'segment')
        .slice(0, 2000)
        .map(n => ({
          value: n.id,
          label: `${n.name}${n.model_family ? ` (${n.model_family})` : ''}${n.address ? ` · ${n.address}` : ''}`,
        })),
    [graph.nodes],
  )

  const jumpToNode = (id: string) => {
    const target = graph.nodes.find(n => n.id === id)
    if (!target) return
    onNode(target)
    const pos = effectivePositions.get(id)
    if (pos) {
      void setCenter(pos.x + nodeWidth(target) / 2, pos.y + NODE_HEIGHT / 2, { zoom: 1.0, duration: 320 })
    } else {
      // Node is folded inside a cluster: switch to 2-hop ego view around it immediately!
      setEgoCenter(id)
      setGraphMode('ego')
    }
  }

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      nodesDraggable
      nodesConnectable={false}
      onNodesChange={handleNodesChange}
      onNodeDragStop={persistDraggedPositions}
      onlyRenderVisibleElements={largeGraph}
      minZoom={0.08}
      maxZoom={2.2}
      onPaneClick={() => onClear?.()}
      onNodeClick={(_, node) => {
        const found = projected.nodes.find(n => n.id === node.id)
        if (!found) return
        if (found.identity_status === 'cluster') {
          setExpandedClusters(prev => new Set([...prev, found.id]))
          return
        }
        setEgoCenter(found.id)
        onNode(found)
      }}
      onEdgeClick={(_, edge) => {
        const found = projected.links.find(l => l.id === edge.id)
        if (found) onLink(found)
      }}
      fitView
      fitViewOptions={{ padding: 0.22, maxZoom: 1.05 }}
    >
      <Background gap={24} color="#dce3e9" />
      <Controls showInteractive={false} />
      {projected.nodes.length >= 24 && (
        <MiniMap
          pannable
          zoomable
          nodeStrokeWidth={2}
          nodeColor={node => {
            const role = (node.data as NodeViewData | undefined)?.role
            return role ? ROLE_META[role].accent : '#64748b'
          }}
          style={{ height: 110, width: 164, border: '1px solid #dce3ed', borderRadius: 8 }}
        />
      )}

      <div className="tp-canvas-hud">
        <div className="tp-canvas-caption">
          <strong>{projected.totalNodes}</strong> 个节点 · <strong>{graph.links.length}</strong> 条链路
          {projected.hiddenByCluster > 0 && (
            <span className="tp-cluster-pill">已聚合 {projected.hiddenByCluster} 台 · 渲染 {projected.nodes.length}</span>
          )}
          {!!graph.endpoints_omitted && (
            <span className="tp-cluster-pill">已省略 {graph.endpoints_omitted} 终端 · 可用端点定位查询</span>
          )}
        </div>
        <div className="tp-canvas-controls">
          <Select
            showSearch
            allowClear
            size="small"
            placeholder="定位画布设备..."
            optionFilterProp="label"
            style={{ width: 185 }}
            options={searchOptions}
            onSelect={value => jumpToNode(String(value))}
          />
          <Select
            size="small"
            value={roleFilter}
            onChange={v => setRoleFilter(v)}
            style={{ width: 108 }}
            options={[
              { value: 'all', label: '全部角色' },
              { value: 'router', label: '路由器' },
              { value: 'firewall', label: '防火墙' },
              { value: 'waf', label: 'WAF' },
              { value: 'lb', label: '负载均衡' },
              { value: 'ips', label: 'IPS / 安全' },
              { value: 'appliance', label: '专用设备' },
              { value: 'switch', label: '交换机' },
              { value: 'endpoint', label: '终端' },
            ]}
          />
          {projected.effectiveMode !== 'path' && (
            <Select
              size="small"
              value={layoutAlgo}
              onChange={v => setLayoutAlgo(v as LayoutAlgorithm)}
              style={{ width: 102 }}
              options={[
                { value: 'layered-down', label: '竖向分层' },
                { value: 'layered-right', label: '横向分层' },
                { value: 'stress', label: '网状力导向' },
              ]}
            />
          )}
          <Segmented
            size="small"
            value={graphMode}
            onChange={v => setGraphMode(v as GraphViewMode)}
            options={[
              { label: '智能', value: 'auto' },
              { label: '分层', value: 'tiered' },
              { label: <><ClusterOutlined /> 聚合</>, value: 'clustered' },
              { label: '邻域', value: 'ego', disabled: !egoCenter && !selectedId },
              ...(pathNodeIds ? [{ label: '仅路径', value: 'path' }] : []),
            ]}
          />
          {graphMode === 'ego' && (
            <Select
              size="small"
              value={egoHops}
              onChange={setEgoHops}
              style={{ width: 78 }}
              options={[
                { value: 1, label: '1 跳' },
                { value: 2, label: '2 跳' },
                { value: 3, label: '3 跳' },
              ]}
            />
          )}
          {expandedClusters.size > 0 && (
            <Button size="small" onClick={() => setExpandedClusters(new Set())}>收起簇</Button>
          )}
          {hasCustomLayout && (
            <Button size="small" onClick={resetLayout}>重置布局</Button>
          )}
        </div>
      </div>

      {hasPath && (
        <div className="tp-path-legend">
          <span><i className="is-fwd" />去程</span>
          <span><i className="is-rev" />回程</span>
          <span><i className="is-both" />双向重合</span>
          <span><i className="is-blk" />拒绝/中断</span>
        </div>
      )}
    </ReactFlow>
  )
}

export default function Page() {
  const { user } = useAuth()
  const navigate = useNavigate()
  const [networks, setNetworks] = useState<Network[]>([])
  const [networkId, setNetworkId] = useState<string>()
  const [history, setHistory] = useState<History[]>([])
  const [runId, setRunId] = useState<string>()
  const [run, setRun] = useState<Run>()
  const [viewMode, setViewMode] = useState<'canvas' | 'services' | 'issues'>('canvas')
  const [analysisMode, setAnalysisMode] = useState<'trace' | 'locate'>('trace')
  const [create, setCreate] = useState(false)
  const [offline, setOffline] = useState(false)
  const [defaultLogin, setDefaultLogin] = useState<{ username: string | null; configured: boolean }>()
  const [editDefault, setEditDefault] = useState(false)
  const [hostKey, setHostKey] = useState<HostKey>()
  const [importText, setImportText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<TopologyNode | Link>()
  const [evidenceId, setEvidenceId] = useState<string>()
  const [inspectDevice, setInspectDevice] = useState<{ address: string; name?: string; mode?: 'tables' | 'trace' }>()
  const [target, setTarget] = useState<TargetItem>()
  const [replaceCredentials, setReplaceCredentials] = useState(true)
  const [retryProfile, setRetryProfile] = useState('auto')
  const [terminal, setTerminal] = useState<string>()
  const [changes, setChanges] = useState<SnapshotDiffData>()
  const [located, setLocated] = useState<LocateResult>()
  const [locating, setLocating] = useState(false)
  const [traceSrc, setTraceSrc] = useState('')
  const [traceDst, setTraceDst] = useState('')
  const [traceProtocol, setTraceProtocol] = useState<string>()
  const [traceDstPort, setTraceDstPort] = useState<number | null>(null)
  const [traceResult, setTraceResult] = useState<TraceResult>()
  const [tracing, setTracing] = useState(false)
  const [targetsRefreshTick, setTargetsRefreshTick] = useState(0)
  const [manualDrawerOpen, setManualDrawerOpen] = useState(false)
  const [editingManual, setEditingManual] = useState<ManualNodeRecord | null>(null)
  const [manualPreset, setManualPreset] = useState<Partial<ManualNodeRecord> | null>(null)

  const peerDevices = useMemo<PeerDeviceOption[]>(() => {
    const list: PeerDeviceOption[] = []
    for (const n of run?.graph.nodes || []) {
      if (n.identity_status === 'collected' && n.address) {
        list.push({
          address: n.address,
          name: n.name,
          ports: (n.tps || []).map(tp => tp.name).filter(Boolean),
        })
      }
    }
    return list
  }, [run?.graph.nodes])

  const reloadCurrentRunAndTrace = useCallback(async () => {
    if (runId) {
      try {
        const { data } = await api.get<Run>(`/apps/topology/runs/${runId}`, { params: { view: 'canvas' } })
        setRun(data)
        setSelected(undefined)
      } catch (err) {
        setError(errorMessage(err))
      }
    }
    if (run?.snapshot_id && traceResult && traceSrc.trim() && traceDst.trim()) {
      try {
        const { data } = await api.get<TraceResult>(`/apps/topology/snapshots/${run.snapshot_id}/path`, {
          params: {
            src: traceSrc.trim(),
            dst: traceDst.trim(),
            protocol: traceProtocol || undefined,
            dst_port: traceDstPort || undefined,
          },
        })
        setTraceResult(data)
      } catch {
        // Ignore silent re-trace error; user can re-trigger manually.
      }
    }
  }, [runId, run?.snapshot_id, traceResult, traceSrc, traceDst, traceProtocol, traceDstPort])

  const openEditManual = async (manualId: string) => {
    if (!networkId) return
    try {
      const { data } = await api.get<ManualNodeRecord[]>(`/apps/topology/networks/${networkId}/manual-nodes`)
      const found = data.find(item => item.id === manualId)
      if (!found) {
        message.error('未找到对应的人工节点')
        return
      }
      setManualPreset(null)
      setEditingManual(found)
      setManualDrawerOpen(true)
    } catch (err) {
      message.error(errorMessage(err))
    }
  }

  const confirmDeleteManual = (node: TopologyNode) => {
    if (!networkId || !node.manual_id) return
    Modal.confirm({
      title: `删除人工节点「${node.name}」？`,
      content: '删除后该设备将从当前拓扑画布和路径提示中移除，但不会影响已采集的设备快照。',
      okText: '确认删除',
      cancelText: '取消',
      okButtonProps: { danger: true, type: 'primary' },
      onOk: async () => {
        try {
          await api.delete(`/apps/topology/networks/${networkId}/manual-nodes/${node.manual_id}`)
          message.success(`已删除人工节点「${node.name}」`)
          await reloadCurrentRunAndTrace()
        } catch (err) {
          message.error(errorMessage(err))
        }
      },
    })
  }

  const openInlineOnLink = (link: Link) => {
    if (!run) return
    const srcNode = run.graph.nodes.find(n => n.id === link.source)
    const dstNode = run.graph.nodes.find(n => n.id === link.target)
    if (!srcNode?.address || !dstNode?.address) return
    const srcPort = srcNode.tps.find(tp => tp.id === link.source_tp)?.name || ''
    const dstPort = dstNode.tps.find(tp => tp.id === link.target_tp)?.name || ''
    setEditingManual(null)
    setManualPreset({
      role: 'waf',
      deploy_mode: 'inline',
      access_mode: 'web_only',
      connections: [
        { local_port: 'eth0', peer_address: srcNode.address, peer_port: srcPort || null },
        { local_port: 'eth1', peer_address: dstNode.address, peer_port: dstPort || null },
      ],
    })
    setManualDrawerOpen(true)
  }

  const highlight = useMemo(() => highlightIds(located), [located])
  const pathOverlay = useMemo(
    () => buildPathOverlay(traceResult, run?.graph.links || []),
    [traceResult, run?.graph.links],
  )

  const locate = async (query: string) => {
    if (!run?.snapshot_id || !query.trim()) return
    setLocating(true)
    try {
      const { data } = await api.get<LocateResult>(`/apps/topology/snapshots/${run.snapshot_id}/locate`, { params: { q: query.trim() } })
      setLocated(data)
      setTraceResult(undefined)
      setSelected(undefined)
    } catch (err) {
      message.error(errorMessage(err))
    } finally {
      setLocating(false)
    }
  }

  const runTrace = async () => {
    if (!run?.snapshot_id) return
    if (!traceSrc.trim() || !traceDst.trim()) {
      message.warning('请输入源 IP 和目的 IP')
      return
    }
    setTracing(true)
    try {
      const { data } = await api.get<TraceResult>(`/apps/topology/snapshots/${run.snapshot_id}/path`, {
        params: {
          src: traceSrc.trim(),
          dst: traceDst.trim(),
          protocol: traceProtocol || undefined,
          dst_port: traceDstPort || undefined,
        },
      })
      setTraceResult(data)
      setLocated(undefined)
      setSelected(undefined)
      setViewMode('canvas')
    } catch (err) {
      message.error(errorMessage(err))
    } finally {
      setTracing(false)
    }
  }

  const [form] = Form.useForm()
  const chosenNetwork = Form.useWatch('network_id', form)
  const applyNetwork = (id?: string) => {
    const chosen = networks.find(n => n.id === id)
    form.setFieldsValue(chosen ? { network_id: chosen.id, name: chosen.name } : { network_id: NEW_NETWORK, name: '网络拓扑' })
  }
  const [retryForm] = Form.useForm()
  const [defaultForm] = Form.useForm()
  const refreshDefault = () => api.get<{ username: string | null; configured: boolean }>('/apps/topology/default-login').then(({ data }) => setDefaultLogin(data))
  const viewed = networks.find(n => n.id === networkId)
  const activate = async (network: Network) => {
    try {
      const { data } = await api.post<Network[]>(`/apps/topology/networks/${network.id}/activate`)
      setNetworks(data); message.success(`已将“${network.name}”设为活跃拓扑，AI 诊断将查询此网络`)
    } catch (err) { message.error(errorMessage(err)) }
  }
  const refreshNetworks = () => api.get<Network[]>('/apps/topology/networks').then(({ data }) => { setNetworks(data); setNetworkId(current => current || data.find(n => n.active)?.id || data[0]?.id) })
  useEffect(() => { void refreshNetworks().catch(err => setError(errorMessage(err))); void refreshDefault().catch(() => undefined) }, [])
  useEffect(() => {
    setRun(undefined); setSelected(undefined); setRunId(undefined); setLocated(undefined); setTraceResult(undefined)
    if (!networkId) return
    let alive = true
    void api.get<History[]>(`/apps/topology/networks/${networkId}/runs`).then(({ data }) => { if (alive) { setHistory(data); setRunId(data[0]?.id) } }).catch(err => setError(errorMessage(err)))
    return () => { alive = false }
  }, [networkId])
  useEffect(() => {
    if (!runId) return
    let alive = true
    let timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      try {
        const { data } = await api.get<Run>(`/apps/topology/runs/${runId}`, { params: { view: 'canvas' } })
        if (alive) {
          setRun(data); setError('')
          setTargetsRefreshTick(v => v + 1)
          setHistory(items => items.map(item => item.id === data.id ? { ...item, status: data.status } : item))
          if (['queued', 'running', 'waiting_for_input'].includes(data.status)) {
            const delay = (data.targets_total || data.targets.length) > 50 ? 5000 : 3000
            timer = setTimeout(refresh, delay)
          }
          else void api.get<History[]>(`/apps/topology/networks/${data.network_id}/runs`).then(({ data }) => { if (alive) setHistory(data) })
        }
      } catch (err) { if (alive) setError(errorMessage(err)) }
    }
    void refresh()
    return () => { alive = false; clearTimeout(timer) }
  }, [runId])

  const active = Boolean(run && ['queued', 'running', 'waiting_for_input'].includes(run.status))
  const waitingCount = run?.target_summary?.waiting_for_input ?? (run?.targets.filter(t => t.status === 'waiting_for_input').length || 0)
  const waiting = useMemo(() => run?.targets.filter(t => t.status === 'waiting_for_input') || [], [run])

  const accept = async (value: Run) => {
    await refreshNetworks(); setNetworkId(value.network_id)
    const { data } = await api.get<History[]>(`/apps/topology/networks/${value.network_id}/runs`)
    setHistory(data); setRunId(value.id); setRun(value)
  }
  const openTarget = useCallback((row: TargetItem) => {
    setTarget(row); setRetryProfile(row.platform?.source === 'manual' ? row.platform.profile_id || 'auto' : 'auto')
    setReplaceCredentials(loginReasons.includes(row.reason || '')); retryForm.resetFields(); setHostKey(undefined)
    if (row.reason === 'host_key_changed') void readHostKey(row.address, run?.port || 22).then(setHostKey).catch(err => message.error(errorMessage(err)))
  }, [retryForm, run?.port])

  // Auto-prompt only when waiting count is small (<= 3); larger batches use the table's batch actions.
  const prompted = useRef(new Set<string>())
  useEffect(() => {
    if (target || waitingCount > 3) return
    const next = waiting.find(row => !prompted.current.has(`${row.id}:${row.version}`))
    if (next) { prompted.current.add(`${next.id}:${next.version}`); openTarget(next) }
  }, [waiting, waitingCount, target, openTarget])

  const resolve = async (action: 'retry' | 'skip') => {
    if (!target || !run) return
    setBusy(true)
    try {
      const credentials = action === 'retry' && replaceCredentials ? await retryForm.validateFields() : undefined
      if (action === 'retry' && hostKey) await acceptHostKey(hostKey)
      const { data } = await api.post<Run>(`/apps/topology/runs/${run.id}/targets/${target.id}/resolve`, { request_id: crypto.randomUUID(), version: target.version, action, credentials, profile_id: action === 'retry' ? retryProfile : undefined })
      setRun(data); setTarget(undefined); setHostKey(undefined); retryForm.resetFields(); setTargetsRefreshTick(v => v + 1)
    } catch (err) { message.error(errorMessage(err)) }
    finally { retryForm.setFieldValue('password', ''); setBusy(false) }
  }
  const pickRun = (id: string) => { setSelected(undefined); setLocated(undefined); setTraceResult(undefined); setRunId(id) }
  const exportSnapshot = (id: string, devices = false) => void api.get(`/apps/topology/snapshots/${id}/${devices ? 'state' : 'rfc8345'}`).then(({ data }) => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })); const a = document.createElement('a'); a.href = url; a.download = `${devices ? 'device-models' : 'topology'}-${id}.json`; a.click(); URL.revokeObjectURL(url)
  }).catch(err => message.error(errorMessage(err)))

  const openInDraw = () => {
    if (!networkId) return
    const params = new URLSearchParams({ network_id: networkId })
    if (pathOverlay) {
      const ids = Array.from(new Set([...pathOverlay.forwardNodes, ...pathOverlay.reverseNodes, ...pathOverlay.forwardEdges, ...pathOverlay.reverseEdges]))
      if (ids.length) params.set('highlight', ids.join(','))
    }
    navigate(`/apps/topology-draw?${params.toString()}`)
  }

  return <ConfigProvider theme={{ token: { colorPrimary: '#1671e8', borderRadius: 9, colorText: '#242b38', colorBorder: '#dce1e9', fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif', controlHeight: 36 } }}>
  <div className="tp-app">
    <header className="tp-toolbar">
      <div className="tp-breadcrumb"><RouterLink className="tp-back" to="/workbench"><ArrowLeftOutlined aria-hidden="true" /> 工作台</RouterLink><span className="tp-breadcrumb-divider">/</span><span className="tp-toolbar-title">网络拓扑 · 数字孪生</span></div>
      <span className="tp-account" title={user?.username} aria-label={`当前用户 ${user?.username || ''}`}>{user?.username?.slice(0, 1).toUpperCase() || 'N'}</span>
    </header>
    <main className="tp-window">
      <div className="tp-heading">
        <div><h1>网络拓扑</h1><p>基于真实观测构建可验证的网络数字孪生：分层拓扑、路径仿真、端点定位、状态检视与快照对比。</p></div>
        <div className="tp-heading-actions">
          <Button onClick={() => { defaultForm.resetFields(); setEditDefault(true) }}>默认登录{defaultLogin?.configured ? ` · ${defaultLogin.username}` : ''}</Button>
          <Button
            icon={<SafetyCertificateOutlined aria-hidden="true" />}
            disabled={!networkId}
            onClick={() => { setEditingManual(null); setManualPreset(null); setManualDrawerOpen(true) }}
          >
            人工添加节点
          </Button>
          <Button onClick={() => setOffline(true)}>导入离线观测</Button>
          <Button type="primary" icon={<PlusOutlined aria-hidden="true" />} onClick={() => { form.resetFields(); applyNetwork(networkId); setCreate(true) }}>新建发现任务</Button>
        </div>
      </div>
      {error && <Alert className="tp-alert" type="error" message={error} action={<Button size="small" onClick={() => { setError(''); void refreshNetworks().catch(err => setError(errorMessage(err))) }}>刷新</Button>} />}

      <div className="tp-tools">
        <Select aria-label="网络" placeholder="选择网络" value={networkId} onChange={setNetworkId} options={networks.map(n => ({ value: n.id, label: n.active ? `${n.name}（活跃）` : n.name }))} style={{ minWidth: 190 }} />
        {viewed && (viewed.active
          ? <Tag color="blue" title="AI 诊断只查询活跃拓扑的当前快照">活跃拓扑 · AI 查询此网络</Tag>
          : <Button title="AI 诊断只查询活跃拓扑；同一时间只有一个" onClick={() => void activate(viewed)}>设为活跃拓扑</Button>)}
        <Select aria-label="观测任务" placeholder="观测任务" value={runId} onChange={pickRun} options={history.map(h => ({ value: h.id, label: `${new Date(h.created_at).toLocaleString()} · ${labels[h.status] || h.status}` }))} style={{ minWidth: 250 }} />
        {run && <Tag color={active ? 'processing' : run.status === 'completed' ? 'success' : 'default'}>{labels[run.status]}</Tag>}
        <div className="tp-tools-spacer" />
        <Segmented
          value={viewMode}
          onChange={v => setViewMode(v as 'canvas' | 'services' | 'issues')}
          options={[
            { label: '拓扑与仿真', value: 'canvas' },
            { label: 'VPN 服务', value: 'services' },
            { label: '采集缺口', value: 'issues' },
          ]}
        />
        {run?.snapshot_id && (
          <Button icon={<ApartmentOutlined />} onClick={openInDraw} title="在拓扑绘图应用中编辑此网络并高亮当前路径">
            汇报绘图
          </Button>
        )}
        {run?.snapshot_id && (
          <Dropdown
            menu={{
              items: [
                { key: 'rfc8345', label: '导出 RFC 8345 + SIMAP', icon: <DownloadOutlined />, onClick: () => exportSnapshot(run.snapshot_id!) },
                { key: 'state', label: '导出设备标准模型', icon: <DownloadOutlined />, onClick: () => exportSnapshot(run.snapshot_id!, true) },
              ],
            }}
          >
            <Button icon={<DownloadOutlined />}>导出</Button>
          </Dropdown>
        )}
        {active && <Button danger onClick={() => void api.post(`/apps/topology/runs/${run!.id}/cancel`).then(({ data }) => setRun(data)).catch(err => message.error(errorMessage(err)))}>停止任务</Button>}
      </div>

      {viewMode === 'canvas' && (
        <div className="tp-analysis-bar">
          <Segmented
            size="small"
            value={analysisMode}
            onChange={v => setAnalysisMode(v as 'trace' | 'locate')}
            options={[
              { label: <><NodeIndexOutlined /> 路径仿真</>, value: 'trace' },
              { label: <><AimOutlined /> 端点定位</>, value: 'locate' },
            ]}
          />
          {analysisMode === 'trace' ? (
            <div className="tp-trace-inputs">
              <Input
                placeholder="源 IP（如 10.1.10.10）"
                value={traceSrc}
                onChange={e => setTraceSrc(e.target.value)}
                onPressEnter={() => void runTrace()}
                disabled={!run?.snapshot_id}
                style={{ width: 175 }}
              />
              <span className="tp-trace-arrow">→</span>
              <Input
                placeholder="目的 IP（如 203.0.113.1）"
                value={traceDst}
                onChange={e => setTraceDst(e.target.value)}
                onPressEnter={() => void runTrace()}
                disabled={!run?.snapshot_id}
                style={{ width: 185 }}
              />
              <Select
                allowClear
                placeholder="协议（可选）"
                value={traceProtocol}
                onChange={v => { setTraceProtocol(v); if (v === 'icmp' || !v) setTraceDstPort(null) }}
                disabled={!run?.snapshot_id}
                style={{ width: 136 }}
                options={[
                  { value: 'icmp', label: 'ICMP' },
                  { value: 'tcp', label: 'TCP' },
                  { value: 'udp', label: 'UDP' },
                ]}
              />
              <InputNumber
                placeholder="目的端口"
                min={1}
                max={65535}
                value={traceDstPort}
                onChange={setTraceDstPort}
                disabled={!run?.snapshot_id || !traceProtocol || traceProtocol === 'icmp'}
                style={{ width: 105 }}
              />
              <Button type="primary" loading={tracing} disabled={!run?.snapshot_id} onClick={() => void runTrace()}>
                推导路径
              </Button>
              {traceResult && <Button onClick={() => setTraceResult(undefined)}>清除路径</Button>}
            </div>
          ) : (
            <Input.Search
              className="tp-locate"
              aria-label="定位 IP 或 MAC"
              placeholder={run?.snapshot_id ? '输入终端 IP 或 MAC 地址' : '任务完成后可定位'}
              enterButton="定位"
              loading={locating}
              disabled={!run?.snapshot_id}
              onSearch={value => void locate(value)}
              allowClear
            />
          )}
        </div>
      )}

      {waitingCount > 0 && <Alert className="tp-alert" type="warning" showIcon message={`${waitingCount} 个节点等待人工处理；成功节点的观测已保留，可在下方发现节点表按状态筛选或批量处理`} />}

      {viewMode === 'services' ? (
        <VpnServicesPanel snapshotId={run?.snapshot_id} />
      ) : viewMode === 'issues' ? (
        <IssuesPanel networkId={networkId} onEvidence={id => setEvidenceId(id)} />
      ) : (
        <div className="tp-stage">
          <section className="tp-canvas" aria-label="网络拓扑画布">
            {run?.graph.nodes.length ? (
              <ReactFlowProvider>
                <Canvas
                  networkId={networkId}
                  graph={run.graph}
                  highlight={highlight}
                  pathOverlay={pathOverlay}
                  selectedId={selected?.id}
                  onClear={() => setSelected(undefined)}
                  onNode={node => { setLocated(undefined); setSelected(node) }}
                  onLink={link => { setLocated(undefined); setSelected(link) }}
                />
              </ReactFlowProvider>
            ) : (
              <div className="tp-empty">
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={run ? '尚无成功的拓扑观测，请查看下方节点状态' : '从一个管理地址开始发现，或导入已有 LLDP 输出'} />
                <p>每条链路都保留来源与观测时间。未确认的邻居以候选身份展示。</p>
              </div>
            )}
          </section>
          <aside className="tp-inspector">
            <h2>{selected ? '观测详情' : traceResult ? '路径仿真结论' : located ? '定位结果' : '阅读这张拓扑'}</h2>
            {selected ? (
              <>
                {traceResult && <Button size="small" type="link" style={{ paddingLeft: 0, marginTop: 6 }} onClick={() => setSelected(undefined)}>← 返回路径仿真结论</Button>}
                {'identity_status' in selected && selected.identity_status === 'manual' ? (
                  <>
                    <Space wrap style={{ marginTop: 10 }}>
                      <Tag color="purple">人工登记 · 非采集设备</Tag>
                      <Tag>{labels[selected.deploy_mode || 'attached'] || selected.deploy_mode}</Tag>
                      <Tag>{labels[selected.access_mode || 'web_only'] || selected.access_mode}</Tag>
                    </Space>
                    {run && <AdjacentLinks node={selected} graph={run.graph} onLink={setSelected} />}
                    <dl>
                      <dt>设备名称</dt><dd><strong>{selected.name}</strong></dd>
                      {(selected.vendor || selected.model_family) && (
                        <><dt>厂商 / 型号</dt><dd>{[selected.vendor, selected.model_family !== selected.vendor ? selected.model_family : ''].filter(Boolean).join(' · ')}</dd></>
                      )}
                      {selected.address && <><dt>管理 / 业务 IP</dt><dd><code>{selected.address}</code></dd></>}
                      {!!selected.addresses?.length && <><dt>全部登记地址</dt><dd>{selected.addresses.join(', ')}</dd></>}
                      {selected.mgmt_url && (
                        <>
                          <dt>Web 管理控制台</dt>
                          <dd>
                            <a href={selected.mgmt_url} target="_blank" rel="noreferrer">
                              <LinkOutlined /> {selected.mgmt_url}
                            </a>
                          </dd>
                        </>
                      )}
                      {!!selected.vips?.length && (
                        <>
                          <dt>虚拟服务 / VIP 映射</dt>
                          <dd>
                            {selected.vips.map((v, i) => (
                              <div key={i} style={{ marginBottom: 4 }}>
                                <code>{v.vip}{v.port ? `:${v.port}` : ''}</code> ({String(v.protocol || 'tcp').toUpperCase()})
                                {v.backends?.length ? ` → ${v.backends.join(', ')}` : ''}
                                {v.note ? ` · ${v.note}` : ''}
                              </div>
                            ))}
                          </dd>
                        </>
                      )}
                      {selected.notes && <><dt>运维备注</dt><dd>{selected.notes}</dd></>}
                      {selected.observed_at && <><dt>更新时间</dt><dd>{new Date(selected.observed_at).toLocaleString()}</dd></>}
                    </dl>
                    <Space direction="vertical" style={{ marginTop: 16, width: '100%' }}>
                      {selected.mgmt_url && (
                        <Button type="primary" block icon={<LinkOutlined />} href={selected.mgmt_url} target="_blank" rel="noreferrer">
                          打开 Web 管理界面
                        </Button>
                      )}
                      <Button block icon={<EditOutlined />} onClick={() => selected.manual_id && void openEditManual(selected.manual_id)}>
                        编辑人工节点
                      </Button>
                      <Button block danger icon={<DeleteOutlined />} onClick={() => confirmDeleteManual(selected)}>
                        删除人工节点
                      </Button>
                    </Space>
                  </>
                ) : (
                  <>
                    {'tps' in selected && run && <AdjacentLinks node={selected} graph={run.graph} onLink={setSelected} />}
                    <dl>
                      {Object.entries(selected).filter(([key]) => !['tps', 'id', 'source_tp', 'target_tp', 'source', 'target', 'cluster_members', 'cluster_parent', 'cluster_count', 'manual_id', 'manual_role', 'vips', 'connections'].includes(key)).map(([key, value]) => (
                        <React.Fragment key={key}>
                          <dt>{({ name: '名称', address: '管理地址', addresses: '通告地址', identity_status: '身份状态', freshness: '新鲜度', observed_at: '观测时间', evidence_id: '证据编号', members: '端口数', subnets: '三层网段', link_type: '链路类型', evidence: '依据', direction: '方向', ends: '两端端口', label: '端口', ...detailLabels } as Record<string, string>)[key] || key}</dt>
                          <dd>{detailValue(key, value)}</dd>
                        </React.Fragment>
                      ))}
                    </dl>
                    {'tps' in selected && <><h3>终结点 / 端口</h3>{selected.tps.map(tp => <div key={tp.id}>{tp.name}</div>)}</>}
                    <Space direction="vertical" style={{ marginTop: 16, width: '100%' }}>
                      {'address' in selected && selected.address && run?.snapshot_id && (
                        <>
                          <Button type="primary" block icon={<TableOutlined />} onClick={() => setInspectDevice({ address: selected.address!, name: selected.name, mode: 'tables' })}>
                            查看接口 / 路由 / 策略表
                          </Button>
                          <Button block icon={<NodeIndexOutlined />} onClick={() => setInspectDevice({ address: selected.address!, name: selected.name, mode: 'trace' })}>
                            查看采集路径与映射溯源
                          </Button>
                        </>
                      )}
                      {'source' in selected && selected.freshness !== 'manual' && run && (
                        <Button block icon={<SafetyCertificateOutlined />} onClick={() => openInlineOnLink(selected)}>
                          在此链路串接人工设备（如 WAF）
                        </Button>
                      )}
                      <Button block disabled={!selected.evidence_id} onClick={() => setEvidenceId(selected.evidence_id)}>查看原始证据切片</Button>
                      {'address' in selected && selected.address && <Button block onClick={() => setTerminal(selected.address)}>打开 SSH 终端</Button>}
                    </Space>
                  </>
                )}
              </>
            ) : traceResult ? (
              <PathInspector
                trace={traceResult}
                onSelectNode={nodeId => {
                  const found = run?.graph.nodes.find(n => n.id === nodeId)
                  if (found) setSelected(found)
                }}
                onInspectDevice={(address, name) => setInspectDevice({ address, name })}
                onEvidence={id => setEvidenceId(id)}
                onClear={() => setTraceResult(undefined)}
              />
            ) : located ? (
              <Located result={located} onEvidence={id => setEvidenceId(id)} onClear={() => setLocated(undefined)} />
            ) : (
              <>
                <p>画布按网络架构自动分层（路由器 → 防火墙 → 交换机 → 终端）；超过 80 台设备自动启用骨干聚合与视口裁剪，支持千级规模快速定位与邻域聚焦。</p>
                <p>上方输入源、目的 IP 即可高亮去程与回程候选路径，并逐跳核验路由、ACL、NAT 与缺口。</p>
                <p>点击任意节点可打开设备结构化转发表（接口、路由、ARP、MAC、ACL、NAT）与原始观测证据切片。</p>
              </>
            )}
            {run?.snapshot_id && (
              <>
                <h3>快照差异比较</h3>
                <Select
                  aria-label="比较基线"
                  placeholder="选择较早快照进行结构化对比"
                  style={{ width: '100%' }}
                  options={history.filter(h => h.snapshot_id && h.id !== run.id).map(h => ({ value: h.snapshot_id!, label: new Date(h.created_at).toLocaleString() }))}
                  onChange={before => void api.get<SnapshotDiffData>(`/apps/topology/snapshots/${run.snapshot_id}/diff/${before}`).then(({ data }) => setChanges(data)).catch(err => message.error(errorMessage(err)))}
                />
              </>
            )}
          </aside>
        </div>
      )}

      <TargetsPanel
        runId={run?.id}
        runActive={active}
        snapshotId={run?.snapshot_id}
        refreshToken={`${run?.id || ''}:${run?.status || ''}:${targetsRefreshTick}`}
        failures={failures}
        profiles={profiles}
        onOpenTarget={openTarget}
        onInspectDevice={address => setInspectDevice({ address })}
        onEvidence={id => setEvidenceId(id)}
        onTerminal={address => setTerminal(address)}
        onBatchUpdated={() => {
          if (runId) {
            void api.get<Run>(`/apps/topology/runs/${runId}`, { params: { view: 'canvas' } }).then(({ data }) => setRun(data)).catch(() => undefined)
          }
        }}
      />
    </main>

    <Drawer title="新建拓扑发现" open={create} onClose={() => { form.resetFields(); setCreate(false) }} destroyOnClose width={520}>
      <Form form={form} layout="vertical" initialValues={{ name: '网络拓扑', port: 22, profile_id: 'auto', max_depth: 6, max_targets: 1000 }} onFinish={async values => {
        const { username, password, network_id, ...rest } = values
        if (!!username !== !!password) { message.error('本次用户名和密码需要同时填写，或都留空使用默认'); return }
        if (!username && !defaultLogin?.configured) { message.error('请填写本次用户名和密码，或先设置默认登录'); return }
        setBusy(true)
        try { const { data } = await api.post<Run>('/apps/topology/runs', { ...rest, ...(network_id && network_id !== NEW_NETWORK ? { network_id } : {}), ...(username ? { credentials: { username, password } } : {}), request_id: crypto.randomUUID(), seeds: values.seeds.split(/[\s,]+/).filter(Boolean), allowed_cidrs: values.allowed_cidrs.split(/[\s,]+/).filter(Boolean) }); await accept(data); setCreate(false); form.resetFields() }
        catch (err) { message.error(errorMessage(err)) }
        finally { form.setFieldValue('password', ''); setBusy(false) }
      }}>
        <Form.Item name="network_id" label="网络范围" extra="选择已有网络会在该网络下重新发现；选择“创建新网络”会新建一个网络"><Select onChange={value => applyNetwork(value)} options={[{ value: NEW_NETWORK, label: '＋ 创建新网络' }, ...networks.map(n => ({ value: n.id, label: n.name }))]} /></Form.Item>
        <Form.Item name="name" label="网络名称" rules={[{ required: true }]}><Input disabled={!!chosenNetwork && chosenNetwork !== NEW_NETWORK} /></Form.Item>
        <Form.Item name="seeds" label="种子设备地址" rules={[{ required: true }]} extra="支持批量粘贴多台 IP，以空格、逗号或换行分隔（最多 2,000 台）"><Input.TextArea rows={3} placeholder="10.10.1.1" /></Form.Item>
        <Form.Item name="allowed_cidrs" label="本任务允许的管理网段" rules={[{ required: true }]} extra="只发现此网段内的邻居"><Input placeholder="10.10.1.0/24" /></Form.Item>
        <Form.Item name="profile_id" label="种子设备平台（可选）" extra="默认自动识别。手工选择只适用于种子；每个新邻居都独立识别，不继承种子平台。"><Select options={profiles} /></Form.Item>
        <Space><Form.Item name="port" label="SSH 端口"><InputNumber min={1} max={65535} /></Form.Item><Form.Item name="max_depth" label="最大深度"><InputNumber min={0} max={16} /></Form.Item><Form.Item name="max_targets" label="目标上限"><InputNumber min={1} max={5000} /></Form.Item></Space>
        <Form.Item name="username" label="本次用户名（可选）"><Input autoComplete="off" placeholder={defaultLogin?.configured ? `留空使用默认 ${defaultLogin.username}` : '尚未设置默认登录'} /></Form.Item><Form.Item name="password" label="本次密码（可选）"><Input.Password autoComplete="new-password" /></Form.Item>
        <p>本次用户名密码只用于这次任务、不保存；本次所有节点（包括新发现的邻居）都使用同一组。某个节点登录失败时，可在节点列表按原因筛选并批量处理。</p><Button type="primary" htmlType="submit" loading={busy}>开始发现</Button>
      </Form>
    </Drawer>
    <Modal open={!!target} title={`处理节点 · ${target?.address || ''}`} onCancel={() => { retryForm.resetFields(); setTarget(undefined) }} footer={<Space><Button onClick={() => void resolve('skip')} disabled={busy}>跳过此节点</Button><Button type="primary" loading={busy} onClick={() => void resolve('retry')}>确认并重试一次</Button></Space>} destroyOnClose>
      <Alert type="warning" message={failures[target?.reason || ''] || target?.reason} style={{ marginBottom: 16 }} /><div style={{ marginBottom: 16 }}><Typography.Text>仅此节点的平台</Typography.Text><Select aria-label="仅此节点的平台" value={retryProfile} onChange={setRetryProfile} options={profiles} style={{ width: '100%', marginTop: 8 }} /><p>无法识别或尚未支持的设备可保留候选节点并跳过；此选择不会传给邻居。</p></div>{hostKey && <Alert type="error" showIcon message="主机密钥已变化" description={<>已保存：<code>{hostKey.fingerprint}</code><br />设备当前：<code>{hostKey.observed_fingerprint}</code><br />核对无误后点“确认并重试一次”，将替换为新密钥。</>} style={{ marginBottom: 16 }} />}<Checkbox checked={replaceCredentials} onChange={event => setReplaceCredentials(event.target.checked)}>为此节点输入新的用户名和密码</Checkbox>
      {replaceCredentials && <Form form={retryForm} layout="vertical" style={{ marginTop: 16 }}><Form.Item name="username" label="用户名" rules={[{ required: true }]}><Input autoComplete="off" /></Form.Item><Form.Item name="password" label="密码" rules={[{ required: true }]}><Input.Password autoComplete="new-password" /></Form.Item></Form>}
    </Modal>
    <Modal open={editDefault} title="默认登录" okText="保存" cancelText="取消" confirmLoading={busy} onCancel={() => { defaultForm.resetFields(); setEditDefault(false) }} destroyOnClose
      onOk={() => void defaultForm.validateFields().then(async values => {
        setBusy(true)
        try { await api.put('/apps/topology/default-login', values); await refreshDefault(); setEditDefault(false) }
        catch (err) { message.error(errorMessage(err)) }
        finally { defaultForm.resetFields(); setBusy(false) }
      }).catch(() => undefined)}>
      <p>新建发现任务时不填写本次用户名密码，就使用这一组。密码加密保存，不会显示。{defaultLogin?.configured && `当前：${defaultLogin.username}`}</p>
      <Form form={defaultForm} layout="vertical" preserve={false}><Form.Item name="username" label="用户名" rules={[{ required: true }]}><Input autoComplete="off" /></Form.Item><Form.Item name="password" label="密码" rules={[{ required: true }]}><Input.Password autoComplete="new-password" /></Form.Item></Form>
    </Modal>
    <Drawer title="导入离线 LLDP 观测" open={offline} onClose={() => setOffline(false)} width={660}><p>JSON 包含 profile_id 和 captures。每项需提供 address、含时区的 observed_at、outputs.neighbors 与 complete。离线数据不会触发设备登录。</p><Input.TextArea aria-label="离线观测 JSON" rows={18} value={importText} onChange={event => setImportText(event.target.value)} placeholder={'{"profile_id":"comware-lldp-v1","captures":[{"address":"10.10.1.1","observed_at":"2026-09-28T08:00:00+08:00","outputs":{"neighbors":"完整 LLDP 命令输出"},"complete":true}]}'} /><Button type="primary" style={{ marginTop: 16 }} loading={busy} onClick={async () => { setBusy(true); try { const { data } = await api.post('/apps/topology/imports', { ...JSON.parse(importText), request_id: crypto.randomUUID() }); await accept(data); setOffline(false); setImportText('') } catch (err) { message.error(errorMessage(err)) } finally { setBusy(false) } }}>校验并导入</Button></Drawer>
    <EvidenceDrawer observationId={evidenceId} onClose={() => setEvidenceId(undefined)} />
    <SnapshotDiffDrawer diff={changes} onClose={() => setChanges(undefined)} />
    <DeviceTablesDrawer snapshotId={run?.snapshot_id} target={inspectDevice} onClose={() => setInspectDevice(undefined)} />
    <ManualNodeDrawer
      open={manualDrawerOpen}
      networkId={networkId}
      editing={editingManual}
      preset={manualPreset}
      peerDevices={peerDevices}
      onClose={() => { setManualDrawerOpen(false); setEditingManual(null); setManualPreset(null) }}
      onSaved={() => void reloadCurrentRunAndTrace()}
    />
    <DeviceTerminal open={!!terminal} onClose={() => setTerminal(undefined)} address={terminal} />
  </div>
  </ConfigProvider>
}
