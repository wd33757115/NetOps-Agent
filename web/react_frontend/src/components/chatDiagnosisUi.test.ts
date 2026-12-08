import { describe, expect, it } from 'vitest'
import { buildCitationLookup, formatCitationTokens, normalizeCitationKey } from './MarkdownAnswer'
import { extractNextSteps } from './ChatNextSteps'
import { parseBaselineEvidence } from './ChatBaselineDiffCard'
import { parseDeltaSampleEvidence } from './ChatDeltaSampleCard'
import { parsePcapEvidence } from './ChatPcapCard'
import { normalizeHypotheses, summarizeHypotheses, type DiagnosisHypothesis } from './HypothesisBoard'
import type { Citation } from './EvidenceLinks'

describe('MarkdownAnswer citation formatting', () => {
  it('converts business, live_output, attachment and docset citations while preserving code blocks', () => {
    const refs: Citation[] = [
      {
        id: 'evidence-111111111111111111111111',
        kind: 'business',
        title_path: ['业务证据', '执行设备诊断命令'],
        revision: 'r1',
        excerpt: '',
        citation: '[evidence-111111111111111111111111]',
      },
      {
        id: 'live-222222222222222222222222',
        kind: 'live_output',
        host: '192.168.79.12',
        title_path: ['设备现场输出', '192.168.79.12 · display logbuffer'],
        revision: 'r2',
        excerpt: '',
        lines: [62, 63],
        citation: '[live/2f16f9af3469.txt:L62-L63]',
      },
      {
        id: 'live-333333333333333333333333',
        kind: 'live_output',
        host: '192.168.79.12',
        title_path: ['设备现场输出', '192.168.79.12 · display interface brief'],
        revision: 'r3',
        excerpt: '',
        lines: [10, 10],
        citation: '[live/2f16f9af3469.txt:L10-L10]',
      },
    ]

    expect(normalizeCitationKey('[live/2f16f9af3469.txt:L62-63]')).toBe('live/2f16f9af3469.txt:L62-L63')
    expect(normalizeCitationKey('[live/2f16f9af3469.txt:L10]')).toBe('live/2f16f9af3469.txt:L10-L10')

    const { byId, byKey } = buildCitationLookup(refs)
    const md = [
      '接口出现翻动 [evidence-111111111111111111111111]，日志见 [live/2f16f9af3469.txt:L62-63] 与 [live/2f16f9af3469.txt:L10]。',
      '保留行内代码 `[live/2f16f9af3469.txt:L62-L63]` 不变。',
    ].join('\n')

    const out = formatCitationTokens(md, byId, byKey)
    expect(out).toContain('[1](#citation:evidence-111111111111111111111111)')
    expect(out).toContain('[2](#citation:live-222222222222222222222222)')
    expect(out).toContain('[3](#citation:live-333333333333333333333333)')
    expect(out).toContain('`[live/2f16f9af3469.txt:L62-L63]`')
  })
})

describe('ChatNextSteps extraction', () => {
  it('extracts numbered/bulleted items from 待验证 section and ignores 无', () => {
    const md = `
## 一、结论
OSPF 邻居正常。

## 四、待验证
1. 登录 USG-1 核查 **GE1/0/1** 的光模块功率与错包计数 [evidence-1234567890abcdef]
2. 检查 \`display security-policy rule all\` 放行规则

## 五、参考
无
`
    expect(extractNextSteps(md)).toEqual([
      '登录 USG-1 核查 GE1/0/1 的光模块功率与错包计数',
      '检查 display security-policy rule all 放行规则',
    ])

    expect(extractNextSteps('## 四、待验证\n无。')).toEqual([])
  })

  it('extracts inline semicolon-separated items from bold 待验证 line', () => {
    const md = '4. **待验证**：核查 CE-1 上行聚合口状态；核对 USG-1 NAT 策略命中计数。'
    expect(extractNextSteps(md)).toEqual([
      '核查 CE-1 上行聚合口状态',
      '核对 USG-1 NAT 策略命中计数',
    ])
  })
})

describe('ChatBaselineDiffCard parser', () => {
  it('parses structured baseline diff payload', () => {
    const raw = JSON.stringify({
      observed_at: '2026-12-06 17:00:00+08:00',
      devices: [
        {
          host: '192.168.79.11',
          login: 'succeeded',
          commands: [
            {
              command: 'display ospf peer brief',
              status: 'changed',
              added: 1,
              removed: 0,
              diff: ['+ 10.0.12.2 Full'],
            },
          ],
        },
      ],
    })
    const parsed = parseBaselineEvidence(raw)
    expect(parsed?.devices).toHaveLength(1)
    expect(parsed?.devices[0].commands[0].added).toBe(1)
  })
})

describe('HypothesisBoard helpers', () => {
  it('normalizes leftover testing items on completion and summarizes counts', () => {
    const items: DiagnosisHypothesis[] = [
      { id: 'H1', title: '二层 VLAN 阻断', status: 'eliminated' },
      { id: 'H2', title: 'USG-1 防火墙策略拦截', status: 'confirmed' },
      { id: 'H3', title: '主机侧防火墙丢包', status: 'likely' },
      { id: 'H4', title: '链路错包', status: 'testing' },
    ]
    expect(summarizeHypotheses(items, 'running')).toBe('1 证实 · 1 候选 · 1 验证中 · 1 排除')
    expect(summarizeHypotheses(items, 'completed')).toBe('1 证实 · 1 候选 · 1 排除')
    expect(normalizeHypotheses(items, 'completed')[3].status).toBe('pending')
  })
})

describe('ChatDeltaSampleCard parser', () => {
  it('parses delta sample evidence cleanly', () => {
    const raw = JSON.stringify({
      host: '192.168.79.12',
      mode: 'triggered',
      actual_interval_seconds: 5.2,
      commands: [
        {
          command: 'display security-policy rule all',
          status: 'changed',
          numeric_deltas: [{ scope: 'temp-deny-ext', metric: 'HITS', before: 0, after: 4, delta: 4, rate_per_sec: 0.77, category: 'fault_counter' }],
        },
      ],
    })
    const parsed = parseDeltaSampleEvidence(raw)
    expect(parsed?.host).toBe('192.168.79.12')
    expect(parsed?.commands[0].numeric_deltas?.[0].delta).toBe(4)
  })
})

describe('ChatPcapCard parser', () => {
  it('parses pcap summary and dual-capture compare payloads', () => {
    const sumRaw = JSON.stringify({
      file: { file_id: 'f1', name: 'slow_app.pcap', analyzed_packets: 120, duration_seconds: 4.5 },
      latency_profile: {
        tcp_handshake_rtt_ms: { samples: 2, min: 2, p50: 3, p95: 4, max: 4 },
        app_response_ms: { samples: 2, min: 2800, p50: 2800, p95: 2900, max: 2900 },
      },
      anomalies: [{ kind: 'tcp_zero_window', severity: 'warning', title: 'TCP 零窗口', count: 2, detail: 'server zero win' }],
    })
    const sum = parsePcapEvidence(sumRaw, 'assistant__pcap_summary')
    expect(sum?.kind).toBe('summary')
    if (sum?.kind === 'summary') {
      expect(sum.file.name).toBe('slow_app.pcap')
      expect(sum.anomalies).toHaveLength(1)
    }

    const cmpRaw = JSON.stringify({
      source: { file_id: 'f1', name: 'client.pcap', packets: 10 },
      target: { file_id: 'f2', name: 'server.pcap', packets: 6 },
      matched_count: 6,
      only_in_source_count: 4,
      only_in_target_count: 0,
      loss_rate_pct: 40,
      ttl_delta: -2,
    })
    const cmp = parsePcapEvidence(cmpRaw, 'assistant__pcap_compare')
    expect(cmp?.kind).toBe('compare')
    if (cmp?.kind === 'compare') {
      expect(cmp.only_in_source_count).toBe(4)
      expect(cmp.ttl_delta).toBe(-2)
    }
  })
})
