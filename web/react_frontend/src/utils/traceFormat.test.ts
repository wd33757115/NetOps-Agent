import { describe, expect, it } from 'vitest'
import { formatCompactDuration, formatStepPreview, groupTraceSteps } from './traceFormat'
import type { AgentStep } from '../components/TraceProgress'

function makeStep(patch: Partial<AgentStep>): AgentStep {
  return {
    id: 's1',
    label: '执行设备诊断命令',
    status: 'completed',
    started_at: '2026-12-06T08:00:00Z',
    ended_at: '2026-12-06T08:00:06Z',
    ...patch,
  }
}

describe('traceFormat', () => {
  it('formats durations compactly', () => {
    expect(formatCompactDuration('2026-12-06T08:00:00Z', '2026-12-06T08:00:00.200Z', 0)).toBe('<1s')
    expect(formatCompactDuration('2026-12-06T08:00:00Z', '2026-12-06T08:00:06Z', 0)).toBe('6s')
    expect(formatCompactDuration('2026-12-06T08:00:00Z', '2026-12-06T08:01:23Z', 0)).toBe('1m 23s')
  })

  it('humanizes skill, device_access__run and grep operations', () => {
    expect(
      formatStepPreview(makeStep({ label: '加载技能说明', operation: 'skill({"name": "network-diagnosis"})' }))
    ).toEqual({ summary: 'network-diagnosis' })

    expect(
      formatStepPreview(makeStep({ label: '查询业务数据', operation: 'device_access__list_sessions({})' }))
    ).toEqual({ summary: '查看活跃设备会话' })

    expect(
      formatStepPreview(
        makeStep({
          label: '更新排查任务清单',
          operation: 'todo_write({"todos": [...truncated])',
          summary: '清单：1 进行中 · 1 已完成 · 4 待处理',
        })
      )
    ).toEqual({ summary: '清单：1 进行中 · 1 已完成 · 4 待处理' })

    const runPreview = formatStepPreview(
      makeStep({
        operation:
          'device_access__run({"host": "192.168.79.11", "commands": ["screen-length 0 temporary", "display ospf peer", "display ip routing-table"]})',
      })
    )
    expect(runPreview).toEqual({
      target: '192.168.79.11',
      summary: 'display ospf peer 等 2 条命令',
    })

    const grepPreview = formatStepPreview(
      makeStep({
        label: '搜索资料内容',
        operation: 'grep({"pattern": "Mismatch|Configuration errors", "path": "/tmp/live/ar1.txt"})',
      })
    )
    expect(grepPreview.summary).toContain('Mismatch|Configuration errors')
    expect(grepPreview.summary).toContain('live/ar1.txt')

    expect(
      formatStepPreview(
        makeStep({
          label: '查询设备结构化表',
          operation: 'topology__device_tables({"address": "192.168.79.11", "table": "routes", "q": "10.1.20."})',
        })
      )
    ).toEqual({
      target: '192.168.79.11',
      summary: '路由表 · 筛选 “10.1.20.”',
    })

    expect(
      formatStepPreview(
        makeStep({
          label: '对比拓扑快照变更',
          operation: 'topology__compare_snapshots({})',
        })
      )
    ).toEqual({
      summary: '对比最新两次拓扑快照',
    })

    expect(
      formatStepPreview(
        makeStep({
          label: '抓包帧级钻取',
          operation: 'assistant__pcap_inspect({"file_id": "f1", "stream_id": 2, "anomaly_only": true})',
        })
      )
    ).toEqual({
      summary: '帧级钻取 · 流 #2 · 仅异常帧',
    })
  })

  it('groups parallel subagent delegations with following subagent steps', () => {
    const steps: AgentStep[] = [
      makeStep({ id: 'd1', label: '委派子代理排查', detail: '核查 AR-1 OSPF 邻居' }),
      makeStep({ id: 'd2', label: '委派子代理排查', detail: '核查 USG-1 接口状态' }),
      makeStep({ id: 'c1', label: '执行设备诊断命令', subagent: true }),
      makeStep({ id: 'c2', label: '阅读原文', subagent: true }),
      makeStep({ id: 'm1', label: '阅读原文', detail: '汇总核对' }),
    ]
    const grouped = groupTraceSteps(steps)
    expect(grouped).toHaveLength(2)
    expect(grouped[0].kind).toBe('subagent_group')
    if (grouped[0].kind === 'subagent_group') {
      expect(grouped[0].delegations).toHaveLength(2)
      expect(grouped[0].children).toHaveLength(2)
    }
    expect(grouped[1].kind).toBe('step')
  })
})
