import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert,
  Badge,
  Button,
  Empty,
  Input,
  Modal,
  Select,
  Space,
  Spin,
  Table,
  Tabs,
  Tag,
  Typography,
  message,
} from 'antd'
import {
  ArrowLeftOutlined,
  CheckCircleOutlined,
  CodeOutlined,
  ExclamationCircleOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  RobotOutlined,
  SendOutlined,
  StopOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons'
import { useMutation, useQuery, useQueryClient } from 'react-query'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { ruleAssetSourceApi, type OfflineCommandAssetUnit } from '@netops/services/api'
import {
  ruleStudioApi,
  type StudioMessage,
  type StudioSimulation,
  type StudioState,
  type StudioToolEvent,
} from '../../services/ruleStudio'
import './RuleAuthoringStudio.css'

const QUICK_PROMPTS = [
  '请分析全部脱敏样本，生成标准字段直出的 TextFSM 模板并完成第四代模拟巡检验证',
  '过滤掉表头、分隔线和 Total 汇总行，只提取业务实体记录并重新验证',
  '帮我检查未匹配的非空行，确认有没有漏提取的设备状态信息',
]

interface RuleAuthoringStudioProps {
  jobId: string
  unitId?: string
  initialCommand?: string
}

export const RuleAuthoringStudio: React.FC<RuleAuthoringStudioProps> = ({
  jobId,
  unitId: initialUnitId,
  initialCommand,
}) => {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const queryClient = useQueryClient()

  // Load sibling command units in this source job so users can jump between commands effortlessly
  const unitsQuery = useQuery(
    ['studio-job-units', jobId],
    () => ruleAssetSourceApi.commandAssetUnits(jobId, { page: 1, page_size: 500 }),
    { staleTime: 15000 },
  )
  const units = useMemo(() => unitsQuery.data?.items || [], [unitsQuery.data])
  const [selectedUnitId, setSelectedUnitId] = useState<string | undefined>(initialUnitId)

  const unitModelKey = (u: Pick<OfflineCommandAssetUnit, 'vendor' | 'model' | 'family'>) =>
    `${u.vendor || '未知厂商'} / ${u.model || u.family || '通用'}`

  const unitsByModel = useMemo(() => {
    const map = new Map<string, OfflineCommandAssetUnit[]>()
    for (const u of units) {
      const key = unitModelKey(u)
      const list = map.get(key) || []
      list.push(u)
      map.set(key, list)
    }
    return map
  }, [units])

  const modelKeys = useMemo(() => Array.from(unitsByModel.keys()), [unitsByModel])

  const selectedUnit = useMemo(
    () => units.find((u) => u.id === selectedUnitId),
    [units, selectedUnitId],
  )
  const activeModelKey = selectedUnit ? unitModelKey(selectedUnit) : modelKeys[0]
  const visibleModelUnits = useMemo(
    () => (activeModelKey ? unitsByModel.get(activeModelKey) || [] : units),
    [activeModelKey, unitsByModel, units],
  )

  useEffect(() => {
    if (initialUnitId) {
      setSelectedUnitId(initialUnitId)
    }
  }, [initialUnitId])

  useEffect(() => {
    if (selectedUnitId || units.length === 0) return
    const matched = initialCommand
      ? units.find((u) => u.canonical_command.toLowerCase() === initialCommand.toLowerCase())
      : undefined
    setSelectedUnitId((matched || units[0]).id)
  }, [initialCommand, units, selectedUnitId])

  const handleSelectUnit = (unit: OfflineCommandAssetUnit) => {
    if (unit.id === selectedUnitId) return
    stopStreamRef.current?.()
    setStreaming(false)
    setStreamStatus('')
    setLiveTools([])
    setDraftDirty(false)
    setSelectedUnitId(unit.id)
    const nextParams = new URLSearchParams(searchParams)
    nextParams.set('unit_id', unit.id)
    nextParams.set('command', unit.canonical_command)
    setSearchParams(nextParams, { replace: true })
  }

  const handleSelectModel = (nextModelKey: string) => {
    const targetList = unitsByModel.get(nextModelKey) || []
    if (targetList.length === 0) return
    const currentCmd = selectedUnit?.canonical_command.toLowerCase()
    const sameCmd = currentCmd
      ? targetList.find((u) => u.canonical_command.toLowerCase() === currentCmd)
      : undefined
    handleSelectUnit(sameCmd || targetList[0])
  }

  const studioQuery = useQuery<StudioState>(
    ['rule-studio-state', jobId, selectedUnitId],
    () => ruleStudioApi.get(jobId, selectedUnitId!),
    {
      enabled: Boolean(jobId && selectedUnitId),
      refetchOnWindowFocus: false,
      retry: false,
    },
  )

  const [templateText, setTemplateText] = useState('')
  const [adapterJson, setAdapterJson] = useState('')
  const [draftDirty, setDraftDirty] = useState(false)
  const [simulation, setSimulation] = useState<StudioSimulation | null>(null)
  const [messages, setMessages] = useState<StudioMessage[]>([])
  const [activeCheckItemId, setActiveCheckItemId] = useState<string | undefined>()
  const [sampleIndex, setSampleIndex] = useState(0)
  const [previewTab, setPreviewTab] = useState('patrol')

  // Live streaming state
  const [chatInput, setChatInput] = useState('')
  const [streaming, setStreaming] = useState(false)
  const [streamStatus, setStreamStatus] = useState('')
  const [liveTools, setLiveTools] = useState<StudioToolEvent[]>([])
  const stopStreamRef = useRef<(() => void) | null>(null)
  const chatEndRef = useRef<HTMLDivElement>(null)

  // Publish modal state
  const [publishOpen, setPublishOpen] = useState(false)
  const [publishReason, setPublishReason] = useState('')

  useEffect(() => {
    const data = studioQuery.data
    if (!data) return
    setTemplateText(data.draft.template_text || '')
    setAdapterJson(data.draft.adapter_spec ? JSON.stringify(data.draft.adapter_spec, null, 2) : '')
    setDraftDirty(false)
    setSimulation(data.simulation || null)
    setMessages(data.messages || [])
    setActiveCheckItemId(data.check_item?.id)
    setSampleIndex(0)
  }, [studioQuery.data])

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages, liveTools, streamStatus])

  useEffect(() => () => stopStreamRef.current?.(), [])

  const parseAdapterDraft = (): Record<string, unknown> | null => {
    if (!adapterJson.trim()) return null
    try {
      const parsed = JSON.parse(adapterJson)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('根结构必须是 JSON 对象')
      }
      return parsed as Record<string, unknown>
    } catch (err) {
      throw new Error(`V2 命令适配器 JSON 格式有误，请检查括号与逗号：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const bindMutation = useMutation(
    (checkItemId: string) => ruleStudioApi.bindCheckItem(jobId, selectedUnitId!, checkItemId),
    {
      onSuccess: (next) => {
        setActiveCheckItemId(next.check_item?.id)
        setSimulation(next.simulation || null)
        setAdapterJson(next.draft.adapter_spec ? JSON.stringify(next.draft.adapter_spec, null, 2) : '')
        setDraftDirty(false)
        queryClient.setQueryData(['rule-studio-state', jobId, selectedUnitId], next)
        message.success(`已关联检查项：${next.check_item?.name || ''}`)
      },
      onError: (err: any) => message.error(err?.response?.data?.detail || err?.message || '关联失败'),
    },
  )

  const simulateMutation = useMutation(
    async () => {
      const parsedAdapter = parseAdapterDraft()
      return ruleStudioApi.simulate(jobId, selectedUnitId!, {
        template_text: templateText,
        adapter_spec: parsedAdapter,
        check_item_id: activeCheckItemId || null,
      })
    },
    {
      onSuccess: (res) => {
        setSimulation(res.simulation)
        setDraftDirty(false)
        if (res.draft.adapter_spec) {
          setAdapterJson(JSON.stringify(res.draft.adapter_spec, null, 2))
        }
        queryClient.setQueryData<StudioState | undefined>(
          ['rule-studio-state', jobId, selectedUnitId],
          (prev) => (prev ? { ...prev, draft: res.draft, simulation: res.simulation } : prev),
        )
        if (res.simulation.ready_to_publish) {
          message.success('确定性沙盒验证全绿，可批准发布')
        } else {
          message.warning('沙盒验证完成，存在待处理项')
        }
      },
      onError: (err: any) => message.error(err?.response?.data?.detail || err?.message || '模拟验证失败'),
    },
  )

  const publishMutation = useMutation(
    async () => {
      if (!activeCheckItemId) throw new Error('请先选择关联的检查项')
      const parsedAdapter = parseAdapterDraft()
      return ruleStudioApi.publish(jobId, selectedUnitId!, {
        check_item_id: activeCheckItemId,
        template_text: templateText,
        adapter_spec: parsedAdapter,
        reason: publishReason.trim(),
      })
    },
    {
      onSuccess: (res) => {
        setPublishOpen(false)
        setPublishReason('')
        message.success(`已发布生效：${res.check_item_name}（在线与离线巡检立即可用）`)
        void queryClient.invalidateQueries(['rule-studio-state', jobId, selectedUnitId])
        void queryClient.invalidateQueries(['studio-job-units', jobId])
        void queryClient.invalidateQueries('rule-production-tasks')
      },
      onError: (err: any) => message.error(err?.response?.data?.detail || err?.message || '发布失败'),
    },
  )

  const resetMutation = useMutation(
    () => ruleStudioApi.reset(jobId, selectedUnitId!),
    {
      onSuccess: (next) => {
        queryClient.setQueryData(['rule-studio-state', jobId, selectedUnitId], next)
        setMessages([])
        setLiveTools([])
        message.success('已重置本命令制作会话')
      },
    },
  )

  const sendPrompt = (text: string) => {
    const trimmed = text.trim()
    if (!trimmed || !selectedUnitId || streaming) return
    setChatInput('')
    setStreaming(true)
    setStreamStatus('正在连接 AI 规则工程师...')
    setLiveTools([])
    setMessages((prev) => [
      ...prev,
      { id: `u-${Date.now()}`, role: 'user', content: trimmed },
    ])

    stopStreamRef.current = ruleStudioApi.streamChat(jobId, selectedUnitId, trimmed, {
      onStatus: (status) => setStreamStatus(status),
      onToolCall: (ev) => {
        setStreamStatus(ev.summary)
        setLiveTools((prev) => [
          ...prev,
          { id: ev.id, name: ev.name, call_summary: ev.summary },
        ])
      },
      onToolResult: (ev) => {
        setLiveTools((prev) =>
          prev.map((item) =>
            item.id === ev.id
              ? { ...item, ok: ev.ok, result_summary: ev.summary }
              : item,
          ),
        )
      },
      onDraft: (payload) => {
        setTemplateText(payload.template_text || '')
        setAdapterJson(payload.adapter_spec ? JSON.stringify(payload.adapter_spec, null, 2) : '')
        setDraftDirty(false)
        if (payload.check_item?.id) setActiveCheckItemId(payload.check_item.id)
        if (payload.simulation) setSimulation(payload.simulation)
      },
      onMessage: (payload) => {
        setMessages((prev) => [
          ...prev,
          {
            id: `a-${Date.now()}`,
            role: 'assistant',
            content: payload.content,
            tool_events: payload.tool_events,
          },
        ])
        setLiveTools([])
      },
      onDone: () => {
        setStreaming(false)
        setStreamStatus('')
        void queryClient.invalidateQueries(['rule-studio-state', jobId, selectedUnitId])
      },
      onError: (err) => {
        setStreaming(false)
        setStreamStatus('')
        setLiveTools([])
        setMessages((prev) => [
          ...prev,
          {
            id: `e-${Date.now()}`,
            role: 'assistant',
            content: `⚠️ ${err}`,
          },
        ])
        message.error(err)
      },
    })
  }

  const state = studioQuery.data
  const samples = state?.samples || []
  const currentSample = samples[sampleIndex] || samples[0]
  const currentTextfsmSample = simulation?.textfsm?.samples?.[sampleIndex]
  const unmatchedLineSet = useMemo(
    () => new Set((currentTextfsmSample?.unmatched_lines || []).map((u) => u.line_no)),
    [currentTextfsmSample],
  )

  const parsedColumns = useMemo(() => {
    const fields = simulation?.textfsm?.fields || []
    return fields.map((field) => ({
      title: field,
      dataIndex: field,
      key: field,
      ellipsis: true,
      render: (val: unknown) => (Array.isArray(val) ? val.join(', ') : String(val ?? '-')),
    }))
  }, [simulation])

  if (!selectedUnitId && unitsQuery.isLoading) {
    return <Spin tip="正在加载命令制作单元..." />
  }

  if (!selectedUnitId) {
    return (
      <Empty description="当前样本任务还没有可制作的命令单元">
        <Button onClick={() => navigate('/apps/rule-governance?workspace=production&subtab=asset-production-units')}>
          返回制作任务
        </Button>
      </Empty>
    )
  }

  const readyToPublish = Boolean(simulation?.ready_to_publish && activeCheckItemId && !draftDirty)

  return (
    <div className="rule-studio">
      <div className="rule-studio__topbar">
        <div className="rule-studio__identity">
          <Button
            icon={<ArrowLeftOutlined />}
            onClick={() => navigate('/apps/rule-governance?workspace=production&subtab=asset-production-units')}
          >
            制作任务
          </Button>
          {state?.unit && (
            <>
              <Tag color="blue">{state.unit.vendor} / {state.unit.model || state.unit.family || '通用'}</Tag>
              <span className="rule-studio__command">{state.unit.canonical_command}</span>
              <Typography.Text type="secondary">
                {samples.length} 份脱敏样本
              </Typography.Text>
            </>
          )}
        </div>

        <div className="rule-studio__actions">
          <Select
            showSearch
            optionFilterProp="label"
            style={{ width: 240 }}
            placeholder="关联目标检查项"
            value={activeCheckItemId}
            loading={bindMutation.isLoading}
            onChange={(val) => bindMutation.mutate(val)}
            options={(state?.available_check_items || []).map((item) => ({
              value: item.id,
              label: `${item.name} (${item.category})`,
            }))}
          />
          {draftDirty ? (
            <Badge status="warning" text="已修改 · 待验证" />
          ) : readyToPublish ? (
            <Badge status="success" text="验证全绿" />
          ) : (
            <Badge status="processing" text="待验证" />
          )}
          <Button
            type="primary"
            icon={<CheckCircleOutlined />}
            disabled={!readyToPublish || streaming}
            loading={publishMutation.isLoading}
            onClick={() => setPublishOpen(true)}
          >
            批准并发布生效
          </Button>
        </div>
      </div>

      {(visibleModelUnits.length > 1 || modelKeys.length > 1) && (
        <div className="rule-studio__unit-strip">
          {modelKeys.length > 1 && (
            <Select
              size="small"
              value={activeModelKey}
              style={{ minWidth: 210 }}
              onChange={handleSelectModel}
              options={modelKeys.map((key) => ({
                value: key,
                label: `${key} (${(unitsByModel.get(key) || []).length} 条命令)`,
              }))}
            />
          )}
          {visibleModelUnits.map((u: OfflineCommandAssetUnit) => (
            <Button
              key={u.id}
              size="small"
              type={u.id === selectedUnitId ? 'primary' : 'default'}
              onClick={() => handleSelectUnit(u)}
            >
              {u.canonical_command}
            </Button>
          ))}
        </div>
      )}

      {studioQuery.isLoading ? (
        <Spin tip="正在加载规则制作工坊..." />
      ) : studioQuery.isError ? (
        <Alert
          type="error"
          showIcon
          message="工坊加载失败"
          action={<Button size="small" onClick={() => studioQuery.refetch()}>重试</Button>}
        />
      ) : (
        <div className="rule-studio__grid">
          <section className="rule-studio__preview-pane" aria-label="三栏实时预览">
            <div className="rule-studio__metrics">
              <div className="rule-studio__metric">
                <span>脱敏样本</span>
                <strong>{simulation?.summary.sample_count ?? samples.length}</strong>
              </div>
              <div className="rule-studio__metric">
                <span>解析记录行</span>
                <strong>{simulation?.summary.parsed_row_count ?? 0}</strong>
              </div>
              <div className="rule-studio__metric">
                <span>标准观测值</span>
                <strong>{simulation?.summary.observation_count ?? 0}</strong>
              </div>
              <div className="rule-studio__metric">
                <span>模拟异常</span>
                <strong className={(simulation?.summary.abnormal_count || 0) > 0 ? 'is-abnormal' : 'is-ok'}>
                  {simulation?.summary.abnormal_count ?? 0}
                </strong>
              </div>
              <div className="rule-studio__metric">
                <span>未匹配非空行</span>
                <strong>{simulation?.summary.unmatched_line_count ?? 0}</strong>
              </div>
            </div>

            <div className="rule-studio__preview-body">
              {simulation?.errors && simulation.errors.length > 0 && (
                <Alert
                  type="error"
                  showIcon
                  message="确定性验证门禁尚未通过"
                  description={simulation.errors.join('；')}
                />
              )}
              {simulation?.warnings && simulation.warnings.length > 0 && (
                <Alert
                  type="warning"
                  showIcon
                  message={simulation.warnings.join('；')}
                />
              )}

              {samples.length > 1 && (
                <Space wrap size={6}>
                  <Typography.Text type="secondary">查看样本（共 {samples.length} 份）：</Typography.Text>
                  {samples.length > 5 ? (
                    <Select
                      size="small"
                      showSearch
                      optionFilterProp="label"
                      style={{ minWidth: 260 }}
                      value={sampleIndex}
                      onChange={(idx) => setSampleIndex(idx)}
                      options={samples.map((s, idx) => ({
                        value: idx,
                        label: `#${idx + 1} ${s.device_name} (${s.sample_role === 'negative' ? '负样本' : `${s.line_count} 行`})`,
                      }))}
                    />
                  ) : (
                    samples.map((s, idx) => (
                      <Button
                        key={s.id}
                        size="small"
                        type={idx === sampleIndex ? 'primary' : 'default'}
                        onClick={() => setSampleIndex(idx)}
                      >
                        {s.device_name} ({s.sample_role === 'negative' ? '负样本' : `${s.line_count} 行`})
                      </Button>
                    ))
                  )}
                </Space>
              )}

              <Tabs
                activeKey={previewTab}
                onChange={setPreviewTab}
                items={[
                  {
                    key: 'patrol',
                    label: `模拟巡检结论 (${simulation?.summary.abnormal_count ?? 0} 异常)`,
                    children: !simulation ? (
                      <Empty
                        description="尚未运行模拟巡检。请在右侧点击「一键让 AI 自动制作并验证」，或在高级页签手写 TextFSM。"
                      />
                    ) : (
                      <Space direction="vertical" size={12} style={{ width: '100%' }}>
                        {simulation.findings.length > 0 ? (
                          <Table
                            size="small"
                            rowKey={(_, i) => String(i)}
                            pagination={{ pageSize: 10, hideOnSinglePage: true }}
                            dataSource={simulation.findings}
                            columns={[
                              { title: '结论', dataIndex: 'status', width: 80, render: (v) => <Tag color="red">{v || '异常'}</Tag> },
                              { title: '实体', dataIndex: 'entity_key', width: 180 },
                              { title: '指标字段', dataIndex: 'field', width: 160 },
                              { title: '观测值', dataIndex: 'value', width: 120, render: (v) => String(v ?? '-') },
                              { title: '说明', dataIndex: 'message' },
                            ]}
                          />
                        ) : (
                          <Alert
                            type={simulation.ready_to_publish ? 'success' : 'info'}
                            showIcon
                            message={
                              simulation.ready_to_publish
                                ? `全部 ${simulation.summary.observation_count} 条标准观测均评估正常，无异常触发`
                                : '暂无可评估的巡检结论'
                            }
                          />
                        )}
                        {simulation.observations.length > 0 && (
                          <div>
                            <Typography.Text strong style={{ display: 'block', marginBottom: 6 }}>
                              标准观测明细（巡检报告与 Excel 明细直接读取以下数据）
                            </Typography.Text>
                            <Table
                              size="small"
                              rowKey={(_, i) => String(i)}
                              pagination={{ pageSize: 10, showSizeChanger: false }}
                              dataSource={simulation.observations}
                              scroll={{ x: 640 }}
                              columns={[
                                { title: '设备', dataIndex: 'device_name', width: 130 },
                                { title: '实体', dataIndex: 'entity_key', width: 160 },
                                { title: '标准字段', dataIndex: 'field', width: 150 },
                                {
                                  title: '值',
                                  width: 120,
                                  render: (_, row) => `${String(row.value ?? '-')}${row.unit ? ` ${row.unit}` : ''}`,
                                },
                                { title: '观测类型', dataIndex: 'observation_type', ellipsis: true },
                              ]}
                            />
                          </div>
                        )}
                      </Space>
                    ),
                  },
                  {
                    key: 'parsed',
                    label: `结构化解析表 (${currentTextfsmSample?.row_count ?? 0} 行)`,
                    children: currentTextfsmSample?.rows?.length ? (
                      <Table
                        size="small"
                        rowKey={(_, i) => String(i)}
                        pagination={{ pageSize: 15, showSizeChanger: false }}
                        dataSource={currentTextfsmSample.rows}
                        columns={parsedColumns}
                        scroll={{ x: 'max-content' }}
                      />
                    ) : (
                      <Empty description={simulation?.textfsm?.error || '暂无解析记录'} />
                    ),
                  },
                  {
                    key: 'raw',
                    label: `脱敏 CLI 原文 (${currentSample?.line_count ?? 0} 行)`,
                    children: currentSample ? (
                      <div className="rule-studio__cli-viewer">
                        {currentSample.sanitized_text.split('\n').map((line, i) => {
                          const lineNo = i + 1
                          const unmatched = unmatchedLineSet.has(lineNo)
                          return (
                            <div
                              key={lineNo}
                              className={`rule-studio__cli-line${unmatched ? ' is-unmatched' : ''}`}
                              title={unmatched ? '该行未进入解析记录' : undefined}
                            >
                              <span className="rule-studio__cli-lineno">{lineNo}</span>
                              <span className="rule-studio__cli-text">{line || ' '}</span>
                            </div>
                          )
                        })}
                      </div>
                    ) : (
                      <Empty description="暂无脱敏样本" />
                    ),
                  },
                  {
                    key: 'code',
                    label: (
                      <span>
                        <CodeOutlined /> 高级：TextFSM 与 V2 适配
                      </span>
                    ),
                    children: (
                      <Space direction="vertical" size={12} style={{ width: '100%' }}>
                        <div>
                          <Space style={{ width: '100%', justifyContent: 'space-between', marginBottom: 6 }}>
                            <Typography.Text strong>TextFSM 模板</Typography.Text>
                            <Button
                              size="small"
                              type="primary"
                              icon={<PlayCircleOutlined />}
                              loading={simulateMutation.isLoading}
                              onClick={() => simulateMutation.mutate()}
                            >
                              立即沙盒验证
                            </Button>
                          </Space>
                          <Input.TextArea
                            value={templateText}
                            onChange={(e) => {
                              setTemplateText(e.target.value)
                              setDraftDirty(true)
                            }}
                            rows={12}
                            style={{ fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 12.5 }}
                            placeholder="Value interface (\S+)&#10;..."
                          />
                        </div>
                        <div>
                          <Typography.Text strong style={{ display: 'block', marginBottom: 6 }}>
                            V2 命令适配器（留空则按标准字段名自动生成）
                          </Typography.Text>
                          <Input.TextArea
                            value={adapterJson}
                            onChange={(e) => {
                              setAdapterJson(e.target.value)
                              setDraftDirty(true)
                            }}
                            rows={8}
                            style={{ fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 12 }}
                            placeholder="留空自动生成 command-adapter/v2"
                          />
                        </div>
                      </Space>
                    ),
                  },
                ]}
              />
            </div>
          </section>

          <aside className="rule-studio__chat-pane" aria-label="AI 规则工程师对话">
            <div className="rule-studio__chat-header">
              <Space size={6}>
                <RobotOutlined style={{ color: '#1667cb' }} />
                <Typography.Text strong>AI 规则工程师</Typography.Text>
              </Space>
              <Button
                size="small"
                type="text"
                icon={<ReloadOutlined />}
                disabled={streaming}
                loading={resetMutation.isLoading}
                onClick={() => resetMutation.mutate()}
              >
                重置
              </Button>
            </div>

            <div className="rule-studio__chat-messages">
              {messages.length === 0 && !streaming ? (
                <div className="rule-studio__chat-empty">
                  <RobotOutlined style={{ fontSize: 28, color: '#1667cb' }} />
                  <Typography.Text strong>用自然语言协作制作规则</Typography.Text>
                  <Typography.Text type="secondary" style={{ fontSize: 12.5 }}>
                    AI 会直接读取脱敏样本、编写 TextFSM、在真实巡检沙盒里自测迭代，直到确定性验证全绿后交由你核对发布。
                  </Typography.Text>
                  <Button
                    type="primary"
                    icon={<ThunderboltOutlined />}
                    onClick={() => sendPrompt(QUICK_PROMPTS[0])}
                  >
                    一键让 AI 自动制作并验证
                  </Button>
                </div>
              ) : (
                messages.map((msg) => (
                  <div key={msg.id} className={`rule-studio__msg is-${msg.role}`}>
                    {msg.tool_events && msg.tool_events.length > 0 && (
                      <div className="rule-studio__tools">
                        {msg.tool_events.map((ev) => (
                          <div key={ev.id} className="rule-studio__tool-row">
                            {ev.ok === false ? (
                              <ExclamationCircleOutlined style={{ color: '#d46b08', marginTop: 2 }} />
                            ) : (
                              <CheckCircleOutlined style={{ color: '#389e0d', marginTop: 2 }} />
                            )}
                            <div>
                              <div><strong>{ev.call_summary}</strong></div>
                              {ev.result_summary && <div>{ev.result_summary}</div>}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="rule-studio__msg-bubble">{msg.content}</div>
                  </div>
                ))
              )}

              {streaming && (
                <div className="rule-studio__msg is-assistant">
                  {liveTools.length > 0 && (
                    <div className="rule-studio__tools">
                      {liveTools.map((ev) => (
                        <div key={ev.id} className="rule-studio__tool-row">
                          {ev.result_summary === undefined ? (
                            <Spin size="small" />
                          ) : ev.ok === false ? (
                            <ExclamationCircleOutlined style={{ color: '#d46b08', marginTop: 2 }} />
                          ) : (
                            <CheckCircleOutlined style={{ color: '#389e0d', marginTop: 2 }} />
                          )}
                          <div>
                            <div><strong>{ev.call_summary}</strong></div>
                            {ev.result_summary && <div>{ev.result_summary}</div>}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="rule-studio__msg-bubble">
                    <Spin size="small" style={{ marginRight: 8 }} />
                    {streamStatus || '正在思考...'}
                  </div>
                </div>
              )}
              <div ref={chatEndRef} />
            </div>

            <div className="rule-studio__chat-composer">
              <div className="rule-studio__quick-chips">
                {QUICK_PROMPTS.slice(1).map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    className="rule-studio__chip"
                    disabled={streaming}
                    onClick={() => sendPrompt(prompt)}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
              <div className="rule-studio__composer-row">
                <Input.TextArea
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  autoSize={{ minRows: 2, maxRows: 4 }}
                  placeholder="直接说人话提要求，如：忽略 Mgmt 口、Total 行不提取、CPU 超 80% 报异常..."
                  disabled={streaming}
                  onPressEnter={(e) => {
                    if (!e.shiftKey) {
                      e.preventDefault()
                      sendPrompt(chatInput)
                    }
                  }}
                />
                {streaming ? (
                  <Button
                    danger
                    icon={<StopOutlined />}
                    onClick={() => {
                      stopStreamRef.current?.()
                      setStreaming(false)
                      setStreamStatus('')
                    }}
                  >
                    停止
                  </Button>
                ) : (
                  <Button
                    type="primary"
                    icon={<SendOutlined />}
                    disabled={!chatInput.trim()}
                    onClick={() => sendPrompt(chatInput)}
                  >
                    发送
                  </Button>
                )}
              </div>
            </div>
          </aside>
        </div>
      )}

      <Modal
        open={publishOpen}
        title="批准并发布生效"
        okText="确认发布"
        cancelText="取消"
        confirmLoading={publishMutation.isLoading}
        onCancel={() => setPublishOpen(false)}
        onOk={() => publishMutation.mutate()}
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Alert
            type="success"
            showIcon
            message="确定性沙盒验证已全部通过"
            description={`发布后将原子激活 TextFSM 解析模板、V2 命令适配器与检查项规则，在线与离线巡检立即可生效。`}
          />
          <Input.TextArea
            rows={3}
            value={publishReason}
            onChange={(e) => setPublishReason(e.target.value)}
            placeholder="发布说明（可选，记入审计记录）"
          />
        </Space>
      </Modal>
    </div>
  )
}

export default RuleAuthoringStudio
