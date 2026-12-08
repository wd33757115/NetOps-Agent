// SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
// SPDX-License-Identifier: Apache-2.0

/** 问答执行过程的人话格式化与子代理分组工具。 */

import type { AgentStep } from '../components/TraceProgress'

const PAGING_CMD_RE = /^(screen-length\s+(0\s+temporary|disable)|terminal\s+length\s+0|no\s+page)$/i
const IP_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/

export interface FormattedStepPreview {
  /** 简洁的人类可读摘要（不含原始 JSON 噪音） */
  summary: string
  /** 可选目标设备/IP 徽标 */
  target?: string
}

export function formatCompactDuration(start: string, end: string | undefined, now: number): string {
  const startMs = Date.parse(start)
  const endMs = end ? Date.parse(end) : now
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return ''
  const seconds = Math.max(0, Math.floor((endMs - startMs) / 1000))
  if (seconds < 1) return '<1s'
  if (seconds < 60) return `${seconds}s`
  const mins = Math.floor(seconds / 60)
  const rem = seconds % 60
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`
}

function tryParseOperationArgs(operation?: string): { toolName: string; args: Record<string, unknown> } | null {
  if (!operation) return null
  const trimmed = operation.trim()
  const openIdx = trimmed.indexOf('(')
  if (openIdx <= 0 || !trimmed.endsWith(')')) return null
  const toolName = trimmed.slice(0, openIdx).trim()
  const inner = trimmed.slice(openIdx + 1, -1).trim()
  if (!inner.startsWith('{')) return null
  try {
    const parsed = JSON.parse(inner)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { toolName, args: parsed as Record<string, unknown> }
    }
  } catch {
    // 操作文本可能被后端截断（末尾带 ...），尝试正则提取常见字段
    return { toolName, args: extractPartialFields(inner) }
  }
  return null
}

function extractPartialFields(raw: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const strFields = [
    'name', 'host', 'device', 'ip', 'address', 'table', 'q', 'before_snapshot_id',
    'device_id', 'strategy', 'trigger_command', 'pattern', 'path', 'description', 'query', 'source', 'destination',
  ]
  for (const field of strFields) {
    const m = raw.match(new RegExp(`"${field}"\\s*:\\s*"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)"`))
    if (m?.[1]) out[field] = m[1]
  }
  const cmdsMatch = raw.match(/"commands"\s*:\s*\[([^\]]*)/)
  if (cmdsMatch?.[1]) {
    const cmds = Array.from(cmdsMatch[1].matchAll(/"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)"/g)).map(m => m[1])
    if (cmds.length) out.commands = cmds
  }
  return out
}

function shortPath(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.length <= 2) return path
  return parts.slice(-2).join('/')
}

function extractHostHint(step: AgentStep, args?: Record<string, unknown>): string | undefined {
  const fromArgs = args?.host || args?.device || args?.ip || args?.address
  if (typeof fromArgs === 'string' && fromArgs.trim()) return fromArgs.trim()
  if (step.detail) {
    const ip = step.detail.match(IP_RE)
    if (ip) return ip[0]
  }
  if (step.summary) {
    const ip = step.summary.match(IP_RE)
    if (ip) return ip[0]
  }
  return undefined
}

const TOOL_FRIENDLY_SUMMARY: Record<string, string> = {
  device_access__list_sessions: '查看活跃设备会话',
  device_access__open_session: '建立设备连接',
  device_access__close_session: '关闭设备连接',
  device_access__delta_sample: '时间差分采样',
  topology__list_devices: '读取设备清单',
  topology__device_tables: '查询设备结构化表',
  topology__compare_snapshots: '对比最新两次拓扑快照',
  inspection__list_runs: '查看巡检运行记录',
  inspection__list_events: '查看网络事件记录',
  update_hypotheses: '更新诊断假设树',
  assistant__pcap_summary: '抓包全局体检',
  assistant__pcap_inspect: '抓包帧级钻取',
  assistant__pcap_compare: '双端抓包对齐对比',
}

const TABLE_LABEL: Record<string, string> = {
  summary: '表规模摘要',
  routes: '路由表',
  interfaces: '接口表',
  arp: 'ARP 表',
  mac: 'MAC 表',
  acls: 'ACL 规则',
  nat: 'NAT 规则',
  pbr: '策略路由',
  vpns: 'VPN 实例',
}

/** 将步骤的 detail / operation 提炼为干净的单行人类可读摘要。 */
export function formatStepPreview(step: AgentStep): FormattedStepPreview {
  const parsed = tryParseOperationArgs(step.operation)
  const target = extractHostHint(step, parsed?.args)

  // 后端已经给过清晰中文 detail 时，直接沿用（过滤掉裸 JSON）
  if (step.detail && !step.detail.trim().startsWith('{')) {
    return { summary: step.detail.trim(), target: undefined }
  }

  if (parsed) {
    const { toolName, args } = parsed
    const lowerTool = toolName.toLowerCase()
    const cleanTool = lowerTool.replace(/^mcp__netops__/, '')

    if (Object.keys(args).length === 0) {
      if (step.summary && !step.summary.trim().startsWith('{')) {
        return { summary: step.summary.trim(), target }
      }
      return { summary: TOOL_FRIENDLY_SUMMARY[cleanTool] || cleanTool.replace(/__/g, ' · ') }
    }

    // 1. skill({"name": "network-diagnosis"}) / update_hypotheses
    if (lowerTool === 'skill' && typeof args.name === 'string') {
      return { summary: args.name }
    }
    if (cleanTool === 'update_hypotheses') {
      if (step.summary && !step.summary.trim().startsWith('{')) {
        return { summary: step.summary.trim() }
      }
      if (typeof args.strategy === 'string' && args.strategy.trim()) {
        return { summary: args.strategy.trim() }
      }
      if (typeof args.count === 'number') {
        return { summary: `更新 ${args.count} 项假设` }
      }
      return { summary: '更新诊断假设树' }
    }

    // 2. device_access__run / device_access__delta_sample
    if (Array.isArray(args.commands) && args.commands.length > 0) {
      const allCmds = args.commands.filter((c): c is string => typeof c === 'string' && !!c.trim())
      const meaningful = allCmds.filter(c => !PAGING_CMD_RE.test(c.trim()))
      const list = meaningful.length > 0 ? meaningful : allCmds
      const first = list[0]
      const extra = list.length > 1 ? ` 等 ${list.length} 条命令` : ''
      if (cleanTool === 'device_access__delta_sample') {
        const modeTag = typeof args.trigger_command === 'string' && args.trigger_command.trim()
          ? '触发差分'
          : (typeof args.interval_seconds === 'number' ? `${args.interval_seconds}s 差分` : '时间差分')
        return {
          target,
          summary: `${first}${extra}（${modeTag}）`,
        }
      }
      return {
        target,
        summary: `${first}${extra}`,
      }
    }

    // 3. grep({"pattern": "...", "path": "..."})
    if (lowerTool === 'grep' && typeof args.pattern === 'string') {
      const pat = args.pattern.length > 44 ? `${args.pattern.slice(0, 44)}…` : args.pattern
      const p = typeof args.path === 'string' && args.path ? ` · ${shortPath(args.path)}` : ''
      return { summary: `“${pat}”${p}` }
    }

    // 4. read / glob
    if (typeof args.path === 'string' && args.path) {
      return { summary: shortPath(args.path) }
    }
    if (typeof args.pattern === 'string' && args.pattern) {
      return { summary: args.pattern }
    }

    // 5. subagent / description
    if (typeof args.description === 'string' && args.description) {
      return { summary: args.description }
    }

    // 6. topology structured table / snapshot diff / trace / locate
    if (cleanTool === 'topology__device_tables') {
      const tbl = typeof args.table === 'string' ? (TABLE_LABEL[args.table] || args.table) : '表规模摘要'
      const filterText = typeof args.q === 'string' && args.q.trim() ? ` · 筛选 “${args.q.trim()}”` : ''
      return { target, summary: `${tbl}${filterText}` }
    }
    if (cleanTool === 'topology__compare_snapshots') {
      const snap = typeof args.before_snapshot_id === 'string' && args.before_snapshot_id.trim()
        ? `对比快照 ${args.before_snapshot_id.trim().slice(0, 12)}`
        : '对比最新两次拓扑快照'
      return { summary: snap }
    }
    if (cleanTool === 'inspection__list_events') {
      const dev = typeof args.device_id === 'string' && args.device_id.trim()
        ? `设备 ${args.device_id.trim().slice(0, 12)}`
        : '全网事件'
      return { summary: `查询网络事件 · ${dev}` }
    }
    if (cleanTool === 'assistant__pcap_summary') {
      const parts: string[] = []
      if (typeof args.focus_ip === 'string' && args.focus_ip.trim()) parts.push(args.focus_ip.trim())
      if (typeof args.focus_port === 'number') parts.push(`端口 ${args.focus_port}`)
      return { summary: parts.length ? `抓包全局体检 · ${parts.join(' / ')}` : '抓包全局体检' }
    }
    if (cleanTool === 'assistant__pcap_inspect') {
      const parts: string[] = []
      if (typeof args.stream_id === 'number') parts.push(`流 #${args.stream_id}`)
      if (typeof args.protocol === 'string' && args.protocol.trim()) parts.push(args.protocol.toUpperCase())
      if (typeof args.ip === 'string' && args.ip.trim()) parts.push(args.ip.trim())
      if (typeof args.port === 'number') parts.push(`端口 ${args.port}`)
      if (args.anomaly_only === true) parts.push('仅异常帧')
      if (!parts.length && typeof args.display_filter === 'string' && args.display_filter.trim()) {
        parts.push(args.display_filter.trim())
      }
      return { summary: parts.length ? `帧级钻取 · ${parts.join(' · ')}` : '抓包帧级钻取' }
    }
    if (cleanTool === 'assistant__pcap_compare') {
      const parts: string[] = []
      if (typeof args.ip === 'string' && args.ip.trim()) parts.push(args.ip.trim())
      if (typeof args.port === 'number') parts.push(`端口 ${args.port}`)
      return { summary: parts.length ? `双端抓包对齐 · ${parts.join(' / ')}` : '双端抓包对齐对比' }
    }
    if (typeof args.source === 'string' && typeof args.destination === 'string') {
      return { summary: `${args.source} → ${args.destination}` }
    }
    if (typeof args.query === 'string' && args.query) {
      return { summary: args.query }
    }
    if (target) {
      return { summary: target }
    }
  }

  if (step.summary && !step.summary.trim().startsWith('{')) {
    return { summary: step.summary.trim(), target }
  }

  if (step.operation) {
    return { summary: step.operation, target }
  }
  return { summary: '' }
}

export type TraceRenderNode =
  | { kind: 'step'; step: AgentStep }
  | {
      kind: 'subagent_group'
      id: string
      delegations: AgentStep[]
      children: AgentStep[]
    }

function isDelegationStep(step: AgentStep): boolean {
  if (step.subagent) return false
  return step.label.includes('委派子代理') || step.label.includes('分叉子代理')
}

/** 将主步骤与紧随其后的并行子代理步骤聚合成树状分组，提升可读性。 */
export function groupTraceSteps(steps: AgentStep[]): TraceRenderNode[] {
  const nodes: TraceRenderNode[] = []
  let i = 0
  while (i < steps.length) {
    const step = steps[i]

    // 收集连续的「委派子代理排查」节点，并吸收紧随其后的 subagent 子调用
    if (isDelegationStep(step)) {
      const delegations: AgentStep[] = []
      while (i < steps.length && isDelegationStep(steps[i])) {
        delegations.push(steps[i])
        i += 1
      }
      const children: AgentStep[] = []
      while (i < steps.length && steps[i].subagent) {
        children.push(steps[i])
        i += 1
      }
      if (children.length > 0) {
        nodes.push({
          kind: 'subagent_group',
          id: `subgrp-${delegations[0].id}`,
          delegations,
          children,
        })
      } else {
        for (const d of delegations) {
          nodes.push({ kind: 'step', step: d })
        }
      }
      continue
    }

    // 若独立出现一批连续的 subagent 步骤，同样收入子代理分组容器
    if (step.subagent) {
      const children: AgentStep[] = []
      while (i < steps.length && steps[i].subagent) {
        children.push(steps[i])
        i += 1
      }
      nodes.push({
        kind: 'subagent_group',
        id: `subgrp-${children[0].id}`,
        delegations: [],
        children,
      })
      continue
    }

    nodes.push({ kind: 'step', step })
    i += 1
  }
  return nodes
}
