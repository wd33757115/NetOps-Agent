import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert,
  Button,
  Collapse,
  Descriptions,
  Empty,
  Input,
  InputNumber,
  Space,
  Spin,
  Table,
  Tabs,
  Tag,
  message,
} from 'antd'
import {
  ApartmentOutlined,
  CheckCircleOutlined,
  EyeOutlined,
  PlusOutlined,
  RadarChartOutlined,
  SearchOutlined,
} from '@ant-design/icons'
import {
  failureText,
  getDefaultLogin,
  listDevices,
  probeAddress,
  readSchemaDirect,
  type DefaultLoginStatus,
  type DefinitionSummary,
  type Device,
  type Module,
  type ProbeResult,
  type Refusal,
  type SchemaExploreResult,
  type YangSuggestedPath,
  type YangTreeNode,
} from './api'
import Browse from './Browse'

export interface DirectTargetInfo {
  address: string
  port: number
  username?: string
  password?: string
}

function YangNodeView({
  node,
  namespace,
  onBrowse,
}: {
  node: YangTreeNode
  namespace: string
  onBrowse: (ns: string, path: string) => void
}) {
  const isLeaf = node.kind === 'leaf' || node.kind === 'leaf-list'
  if (isLeaf) {
    return (
      <div className="nc-xml-leaf">
        <Tag style={{ fontSize: 10 }}>{node.kind}</Tag>
        <span className="nc-mono">{node.name}</span>
        {node.type && <span className="nc-muted"> : {node.type}</span>}
        {!!node.enums?.length && (
          <span className="nc-muted">
            {' '}
            [{node.enums.slice(0, 8).join(' | ')}
            {node.enums.length > 8 ? '…' : ''}]
          </span>
        )}
      </div>
    )
  }
  return (
    <details className="nc-xml-node" open={node.path.split('/').length <= 2}>
      <summary>
        <Tag color={node.kind === 'list' ? 'blue' : 'default'} style={{ fontSize: 10 }}>
          {node.kind}
        </Tag>
        <strong className="nc-mono">{node.name}</strong>
        {!!node.keys?.length && <span className="nc-muted"> key=({node.keys.join(', ')})</span>}
        {(node.kind === 'list' || node.kind === 'container') && namespace && (
          <Button
            size="small"
            type="link"
            onClick={e => {
              e.preventDefault()
              onBrowse(namespace, node.path)
            }}
          >
            读取实时数据
          </Button>
        )}
      </summary>
      {(node.children || []).map((child, idx) => (
        <YangNodeView key={`${child.name}-${idx}`} node={child} namespace={namespace} onBrowse={onBrowse} />
      ))}
    </details>
  )
}

/** Direct-IP NETCONF Probing + RFC 8348 / OpenConfig Identity + YANG Schema & Path Explorer. */
export default function Devices({
  definitions = [],
  initialAddress,
  initialBrowse,
  onTargetChange,
  onOpenStandardMapping,
  onCreateMappingFromProbe,
}: {
  definitions?: DefinitionSummary[]
  initialAddress?: string
  initialBrowse?: { namespace: string; path: string }
  onTargetChange?: (target: DirectTargetInfo) => void
  onOpenStandardMapping?: (mappingId: string) => void
  onCreateMappingFromProbe?: (seed: { id: string; yaml: string; target: DirectTargetInfo }) => void
}) {
  const [address, setAddress] = useState(initialAddress || '')
  const [port, setPort] = useState<number>(830)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [defaultLogin, setDefaultLogin] = useState<DefaultLoginStatus>()

  const [probing, setProbing] = useState(false)
  const [probeError, setProbeError] = useState('')
  const [probeResult, setProbeResult] = useState<ProbeResult>()

  // Optional inventory shortcut (secondary, never required)
  const [inventoryDevices, setInventoryDevices] = useState<Device[]>([])

  // Module filtering & YANG schema explorer
  const [search, setSearch] = useState('')
  const [categoryFilter, setCategoryFilter] = useState<string>('twin')
  const [schemaLoading, setSchemaLoading] = useState<string>()
  const [schemaResult, setSchemaResult] = useState<SchemaExploreResult>()
  const [browsePreset, setBrowsePreset] = useState<{ namespace: string; path: string; seq: number }>()
  const browseRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    void getDefaultLogin().then(setDefaultLogin).catch(() => undefined)
    void listDevices().then(setInventoryDevices).catch(() => undefined)
  }, [])

  useEffect(() => {
    if (initialAddress && initialAddress !== address) {
      setAddress(initialAddress)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialAddress])

  useEffect(() => {
    if (initialBrowse?.namespace && initialBrowse?.path) {
      setBrowsePreset({ namespace: initialBrowse.namespace, path: initialBrowse.path, seq: Date.now() })
    }
  }, [initialBrowse?.namespace, initialBrowse?.path])

  async function runProbe(targetIp = address) {
    const ip = targetIp.trim()
    if (!ip) {
      message.warning('请输入目标设备管理 IP')
      return
    }
    setProbing(true)
    setProbeError('')
    setSchemaResult(undefined)
    try {
      const res = await probeAddress({
        address: ip,
        port: port || 830,
        username: username.trim() || undefined,
        password: password || undefined,
      })
      setProbeResult(res)
      onTargetChange?.({
        address: ip,
        port: port || 830,
        username: username.trim() || undefined,
        password: password || undefined,
      })
      if (res.status === 'failed') {
        setProbeError(res.message || failureText(res.failure_code || null))
      } else {
        message.success(
          `探测完成：识别到 ${res.module_count || 0} 个 YANG 模块` +
            (res.identity?.vendor ? `（${res.identity.vendor} ${res.identity.model || ''}）` : ''),
        )
      }
    } catch (err) {
      setProbeError((err as Refusal).message)
    } finally {
      setProbing(false)
    }
  }

  async function exploreSchema(mod: Module) {
    const ip = (probeResult?.address || address).trim()
    if (!ip) return
    setSchemaLoading(mod.name)
    try {
      const res = await readSchemaDirect({
        address: ip,
        port: port || 830,
        username: username.trim() || undefined,
        password: password || undefined,
        module: mod.name,
        revision: mod.revision,
      })
      setSchemaResult(res)
      if (res.status === 'failed') {
        message.error(`拉取 YANG 结构失败：${res.message || failureText(res.failure_code || null)}`)
      } else {
        message.success(`已解析 ${mod.name}，发现 ${res.suggested_paths?.length || 0} 条候选采集路径`)
      }
    } catch (err) {
      message.error((err as Refusal).message)
    } finally {
      setSchemaLoading(undefined)
    }
  }

  function jumpToBrowse(ns: string, path: string) {
    setBrowsePreset({ namespace: ns, path, seq: Date.now() })
    setTimeout(() => browseRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80)
  }

  const allModules = probeResult?.modules || []
  const categoryCounts = useMemo(() => {
    const counts: Record<string, { label: string; count: number }> = {}
    for (const m of allModules) {
      const key = m.category || 'other'
      const label = m.category_label || '其他模块'
      counts[key] = { label, count: (counts[key]?.count || 0) + 1 }
    }
    return counts
  }, [allModules])

  const modules = useMemo(() => {
    return allModules.filter(mod => {
      if (categoryFilter === 'twin' && !mod.twin_relevant) return false
      if (categoryFilter !== 'all' && categoryFilter !== 'twin' && (mod.category || 'other') !== categoryFilter) {
        return false
      }
      if (search.trim()) {
        const q = search.trim().toLowerCase()
        return (
          mod.name.toLowerCase().includes(q) ||
          mod.namespace.toLowerCase().includes(q) ||
          (mod.category_label || '').toLowerCase().includes(q)
        )
      }
      return true
    })
  }, [allModules, categoryFilter, search])

  const activeTarget: DirectTargetInfo = {
    address: (probeResult?.address || address).trim(),
    port: port || 830,
    username: username.trim() || undefined,
    password: password || undefined,
  }

  return (
    <>
      {/* Direct-IP Probe */}
      <div className="nc-std-card">
        <div className="nc-std-card-head" style={{ marginBottom: 10 }}>
          <h3>直连设备探测</h3>
          {defaultLogin?.configured && (
            <Tag color="green">默认登录：{defaultLogin.username}</Tag>
          )}
        </div>

        <div className="nc-filters" style={{ marginBottom: 8 }}>
          <Input
            placeholder="设备管理 IP，如 192.168.79.12"
            value={address}
            onChange={e => setAddress(e.target.value)}
            onPressEnter={() => void runProbe()}
            style={{ width: 220 }}
            aria-label="目标设备 IP"
          />
          <InputNumber
            min={1}
            max={65535}
            value={port}
            onChange={v => setPort(v || 830)}
            addonBefore="端口"
            style={{ width: 130 }}
          />
          <Input
            placeholder={defaultLogin?.configured ? `用户名（留空用 ${defaultLogin.username}）` : '用户名（本次有效）'}
            value={username}
            onChange={e => setUsername(e.target.value)}
            autoComplete="off"
            style={{ width: 190 }}
          />
          <Input.Password
            placeholder="密码（仅内存使用不落盘）"
            value={password}
            onChange={e => setPassword(e.target.value)}
            onPressEnter={() => void runProbe()}
            autoComplete="new-password"
            style={{ width: 200 }}
          />
          <Button
            type="primary"
            icon={<RadarChartOutlined />}
            loading={probing}
            disabled={!address.trim()}
            onClick={() => void runProbe()}
          >
            探测设备身份与模块
          </Button>
        </div>

        {inventoryDevices.length > 0 && (
          <Collapse
            ghost
            size="small"
            items={[
              {
                key: 'quick',
                label: <span className="nc-muted">或从已有设备清单快速填入 IP（可选，共 {inventoryDevices.length} 台）</span>,
                children: (
                  <Space wrap size={6}>
                    {inventoryDevices
                      .filter(d => d.ip)
                      .map(d => (
                        <Button
                          key={d.device_id}
                          size="small"
                          onClick={() => {
                            setAddress(d.ip || '')
                            void runProbe(d.ip || '')
                          }}
                        >
                          {d.device_name || d.ip} ({d.ip})
                        </Button>
                      ))}
                  </Space>
                ),
              },
            ]}
          />
        )}

        {probeError && (
          <Alert type="error" showIcon message="探测失败" description={probeError} style={{ marginTop: 12 }} />
        )}
      </div>

      {/* Probe Result: Standard Identity + Matched Mapping + Modules + YANG Explorer */}
      {probeResult && probeResult.status === 'succeeded' && (
        <section className="nc-panel" aria-label="探测结果">
          <div className="nc-std-card-head" style={{ marginBottom: 14 }}>
            <div>
              <h2 style={{ margin: 0 }}>
                {probeResult.address}:{probeResult.port}
                <Tag color="green" style={{ marginLeft: 10 }}>
                  NETCONF 可达 · {probeResult.elapsed_ms} ms
                </Tag>
                {probeResult.supports_get_schema && (
                  <Tag color="blue">支持 RFC 6022 get-schema</Tag>
                )}
              </h2>
            </div>
            <Space>
              {probeResult.matched_mapping ? (
                <Button
                  type="primary"
                  icon={<CheckCircleOutlined />}
                  onClick={() => onOpenStandardMapping?.(probeResult.matched_mapping!.id)}
                >
                  已自动匹配：{probeResult.matched_mapping.ref}（查看映射）
                </Button>
              ) : (
                onCreateMappingFromProbe && (
                  <Button
                    type="primary"
                    icon={<PlusOutlined />}
                    onClick={() =>
                      onCreateMappingFromProbe({
                        id: probeResult.suggested_mapping_id || 'custom_netconf',
                        yaml: probeResult.suggested_yaml || '',
                        target: activeTarget,
                      })
                    }
                  >
                    未命中映射包 · 基于此设备一键创建映射草稿
                  </Button>
                )
              )}
            </Space>
          </div>

          <Descriptions size="small" bordered column={3} style={{ marginBottom: 18 }}>
            <Descriptions.Item label="设备自报厂商">
              <strong>{probeResult.identity?.vendor || '未通告（将按 YANG 模块特征识别）'}</strong>
            </Descriptions.Item>
            <Descriptions.Item label="设备型号">
              <strong>{probeResult.identity?.model || '—'}</strong>
            </Descriptions.Item>
            <Descriptions.Item label="软件版本">
              <span className="nc-mono">{probeResult.identity?.software || '—'}</span>
            </Descriptions.Item>
            <Descriptions.Item label="身份采集依据">
              <Space wrap size={4}>
                <Tag color="geekblue">{probeResult.identity?.source || 'hello_only'}</Tag>
                {(probeResult.identity?.attempts || []).map((a, i) => (
                  <Tag key={i} color={a.status === 'used' ? 'green' : 'default'}>
                    {a.source}: {a.status}
                  </Tag>
                ))}
              </Space>
            </Descriptions.Item>
            <Descriptions.Item label="标准映射匹配状态" span={2}>
              {probeResult.matched_mapping ? (
                <Space>
                  <Tag color="green">自动命中</Tag>
                  <strong className="nc-mono">{probeResult.matched_mapping.ref}</strong>
                  <span className="nc-muted">
                    （{probeResult.matched_mapping.vendor} · {probeResult.matched_mapping.table_count} 张标准表）
                  </span>
                </Space>
              ) : (
                <span className="nc-muted">
                  当前已发布的标准映射包尚未覆盖此设备；可在下方探索 YANG 路径后，点击右上角一键创建映射草稿并试运行发布。
                </span>
              )}
            </Descriptions.Item>
          </Descriptions>

          <div className="nc-filters" style={{ marginBottom: 10 }}>
            <h3 style={{ margin: 0 }}>通告的 YANG 模块（{probeResult.module_count} 个）</h3>
            <Input
              allowClear
              prefix={<SearchOutlined aria-hidden="true" />}
              placeholder="搜索模块名或命名空间..."
              aria-label="搜索模块"
              value={search}
              onChange={event => setSearch(event.target.value)}
              style={{ width: 260, marginLeft: 'auto' }}
            />
          </div>

          <div className="nc-domain-pills" style={{ marginBottom: 12 }}>
            <button
              type="button"
              className={categoryFilter === 'twin' ? 'is-active' : ''}
              onClick={() => setCategoryFilter('twin')}
            >
              数字孪生核心 ({allModules.filter(m => m.twin_relevant).length})
            </button>
            <button
              type="button"
              className={categoryFilter === 'all' ? 'is-active' : ''}
              onClick={() => setCategoryFilter('all')}
            >
              全部模块 ({allModules.length})
            </button>
            {Object.entries(categoryCounts).map(([key, info]) => (
              <button
                key={key}
                type="button"
                className={categoryFilter === key ? 'is-active' : ''}
                onClick={() => setCategoryFilter(key)}
              >
                {info.label} ({info.count})
              </button>
            ))}
          </div>

          <Table
            size="small"
            rowKey="name"
            dataSource={modules}
            pagination={{ pageSize: 12, hideOnSinglePage: true }}
            columns={[
              {
                title: '模块名',
                dataIndex: 'name',
                render: (name: string, row: Module) => (
                  <Space size={6}>
                    <span className="nc-mono">{name}</span>
                    {row.is_standard && <Tag color="geekblue">标准</Tag>}
                  </Space>
                ),
              },
              {
                title: '自动归类',
                dataIndex: 'category_label',
                width: 145,
                render: (label: string, row: Module) => (
                  <Tag color={row.twin_relevant ? 'blue' : 'default'}>{label || '其他'}</Tag>
                ),
              },
              {
                title: '版本',
                dataIndex: 'revision',
                width: 110,
                render: (revision: string | null) => revision || <span className="nc-muted">—</span>,
              },
              {
                title: '命名空间',
                dataIndex: 'namespace',
                ellipsis: true,
                render: (ns: string) => <span className="nc-mono nc-muted">{ns}</span>,
              },
              {
                title: '路径探索',
                width: 170,
                render: (_, mod: Module) => (
                  <Button
                    size="small"
                    type="primary"
                    ghost
                    icon={<ApartmentOutlined />}
                    loading={schemaLoading === mod.name}
                    onClick={() => void exploreSchema(mod)}
                  >
                    探索 YANG 路径
                  </Button>
                ),
              },
            ]}
          />

          {schemaLoading && (
            <div className="nc-yang-box" style={{ textAlign: 'center', padding: 28 }}>
              <Spin tip={`正在通过 <get-schema> 拉取并解析 ${schemaLoading} ...`} />
            </div>
          )}

          {!schemaLoading && schemaResult && (
            <div className="nc-yang-box">
              <div className="nc-std-card-head" style={{ marginBottom: 10 }}>
                <div>
                  <h3 style={{ margin: 0 }}>
                    <ApartmentOutlined /> YANG 路径探索结果：
                    <span className="nc-mono">{schemaResult.module}</span>
                  </h3>
                  {schemaResult.status === 'succeeded' && (
                    <div className="nc-muted" style={{ marginTop: 4 }}>
                      命名空间：<span className="nc-mono">{schemaResult.namespace}</span> · 前缀{' '}
                      <span className="nc-mono">{schemaResult.prefix || '—'}</span> · 耗时{' '}
                      {schemaResult.elapsed_ms} ms
                    </div>
                  )}
                </div>
                <Button size="small" onClick={() => setSchemaResult(undefined)}>
                  关闭
                </Button>
              </div>

              {schemaResult.status === 'failed' ? (
                <Alert
                  type="error"
                  showIcon
                  message={`无法读取 ${schemaResult.module} 的 YANG 定义`}
                  description={schemaResult.message || failureText(schemaResult.failure_code || null)}
                />
              ) : (
                <Tabs
                  size="small"
                  items={[
                    {
                      key: 'paths',
                      label: `候选采集路径 (${schemaResult.suggested_paths?.length || 0})`,
                      children: (
                        <Table<YangSuggestedPath>
                          size="small"
                          rowKey="path"
                          dataSource={schemaResult.suggested_paths || []}
                          pagination={{ pageSize: 10, hideOnSinglePage: true }}
                          columns={[
                            {
                              title: '类型',
                              dataIndex: 'kind',
                              width: 90,
                              render: (k: string) => <Tag color={k === 'list' ? 'blue' : 'default'}>{k}</Tag>,
                            },
                            {
                              title: 'NETCONF 路径',
                              dataIndex: 'path',
                              render: (p: string, row) => (
                                <div>
                                  <strong className="nc-mono">{p}</strong>
                                  {!!row.keys?.length && (
                                    <span className="nc-muted"> key=({row.keys.join(', ')})</span>
                                  )}
                                </div>
                              ),
                            },
                            {
                              title: '可用叶子字段',
                              dataIndex: 'leaves',
                              render: (leaves: YangSuggestedPath['leaves']) =>
                                leaves.length ? (
                                  <div className="nc-tags" style={{ marginTop: 0 }}>
                                    {leaves.slice(0, 10).map(l => (
                                      <Tag key={l.name} className="nc-mono">
                                        {l.name}
                                      </Tag>
                                    ))}
                                    {leaves.length > 10 && <span className="nc-muted">+{leaves.length - 10}</span>}
                                  </div>
                                ) : (
                                  <span className="nc-muted">容器节点</span>
                                ),
                            },
                            {
                              title: '操作',
                              width: 130,
                              render: (_, row) => (
                                <Button
                                  size="small"
                                  type="primary"
                                  icon={<EyeOutlined />}
                                  onClick={() => jumpToBrowse(row.namespace || schemaResult.namespace || '', row.path)}
                                >
                                  读取实时数据
                                </Button>
                              ),
                            },
                          ]}
                        />
                      ),
                    },
                    {
                      key: 'tree',
                      label: 'YANG 结构树',
                      children: (
                        <div className="nc-xml" style={{ maxHeight: 420 }}>
                          {(schemaResult.tree || []).length ? (
                            (schemaResult.tree || []).map((n, idx) => (
                              <YangNodeView
                                key={`${n.name}-${idx}`}
                                node={n}
                                namespace={schemaResult.namespace || ''}
                                onBrowse={jumpToBrowse}
                              />
                            ))
                          ) : (
                            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该模块仅包含类型定义" />
                          )}
                        </div>
                      ),
                    },
                    {
                      key: 'raw',
                      label: `YANG 原文 (${schemaResult.raw_length || 0} B)`,
                      children: (
                        <pre className="nc-source" style={{ maxHeight: 420 }}>
                          {schemaResult.raw_yang || '（空）'}
                        </pre>
                      ),
                    },
                  ]}
                />
              )}
            </div>
          )}

          <div ref={browseRef}>
            <Browse
              key={activeTarget.address}
              target={activeTarget}
              definitions={definitions}
              preset={browsePreset}
            />
          </div>
        </section>
      )}
    </>
  )
}
