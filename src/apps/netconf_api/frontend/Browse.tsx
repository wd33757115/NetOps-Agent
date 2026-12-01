import React, { useEffect, useMemo, useState } from 'react'
import { Alert, Button, Input, Segmented, Select, Statistic, Tag, message } from 'antd'
import { CopyOutlined, EyeOutlined } from '@ant-design/icons'
import {
  browseDirect,
  failureText,
  readDefinition,
  type BrowseResult,
  type DefinitionSummary,
  type Refusal,
} from './api'

const SHOWN_CHILDREN = 200

function XmlNode({ node, path, onPath }: { node: Element; path: string[]; onPath: (path: string[]) => void }) {
  const here = [...path, node.localName]
  const children = Array.from(node.children)
  if (!children.length) {
    return (
      <div className="nc-xml-leaf">
        <span className="nc-mono">{node.localName}</span> ={' '}
        <span className="nc-mono nc-xml-value">{node.textContent}</span>
      </div>
    )
  }
  return (
    <details className="nc-xml-node" open={path.length < 3}>
      <summary>
        <span className="nc-mono">{node.localName}</span>
        <span className="nc-muted"> {children.length} 项</span>
        <Button
          size="small"
          type="link"
          onClick={event => {
            event.preventDefault()
            onPath(here)
          }}
        >
          设为路径并下钻
        </Button>
        <Button
          size="small"
          type="link"
          onClick={event => {
            event.preventDefault()
            const joined = here.join('/')
            void navigator.clipboard?.writeText(joined)
            message.success(`已复制路径：${joined}`)
          }}
        >
          复制路径
        </Button>
      </summary>
      {children.slice(0, SHOWN_CHILDREN).map((child, index) => (
        <XmlNode key={index} node={child} path={here} onPath={onPath} />
      ))}
      {children.length > SHOWN_CHILDREN && (
        <div className="nc-muted">还有 {children.length - SHOWN_CHILDREN} 项未展开，见原文</div>
      )}
    </details>
  )
}

export interface BrowseTarget {
  deviceId?: string
  address?: string
  port?: number
  username?: string
  password?: string
}

/** Read one subtree of a device as it is (read only: filtered get or get-config). */
export default function Browse({
  target,
  definitions,
  preset,
}: {
  target: BrowseTarget
  definitions: DefinitionSummary[]
  preset?: { namespace: string; path: string; seq: number }
}) {
  const [namespace, setNamespace] = useState(preset?.namespace || '')
  const [path, setPath] = useState(preset?.path || '')
  const [datastore, setDatastore] = useState<'state' | 'running'>('state')
  const [running, setRunning] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<BrowseResult>()
  const [raw, setRaw] = useState(false)

  const hasTarget = Boolean(target.address?.trim() || target.deviceId)

  async function run(ns = namespace, rawPath = path) {
    const names = rawPath
      .split('/')
      .map(name => name.trim())
      .filter(Boolean)
    if (!hasTarget || !ns.trim() || !names.length) return
    setRunning(true)
    setError('')
    try {
      setResult(
        await browseDirect({
          device_id: target.address?.trim() ? undefined : target.deviceId,
          address: target.address?.trim() || undefined,
          port: target.port || 830,
          username: target.username || undefined,
          password: target.password || undefined,
          namespace: ns.trim(),
          path: names,
          datastore,
        }),
      )
    } catch (err) {
      setError((err as Refusal).message)
    } finally {
      setRunning(false)
    }
  }

  useEffect(() => {
    if (!preset) return
    setNamespace(preset.namespace)
    setPath(preset.path)
    if (preset.namespace && preset.path && hasTarget) {
      void run(preset.namespace, preset.path)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preset?.seq])

  async function fromDefinition(id: string) {
    try {
      const found = await readDefinition(id)
      const body = (found.draft || found.published?.body || {}) as Record<string, unknown>
      const parts = Array.isArray(body.parts) ? (body.parts as { path?: unknown }[]) : [body as { path?: unknown }]
      const first = parts[0]?.path
      setNamespace(String(body.namespace || ''))
      setPath(Array.isArray(first) ? first.join('/') : String(first || ''))
      if (body.datastore === 'running') setDatastore('running')
    } catch (err) {
      setError((err as Refusal).message)
    }
  }

  const root = useMemo(() => {
    if (!result?.data) return null
    const doc = new DOMParser().parseFromString(result.data, 'application/xml')
    return doc.querySelector('parsererror') ? null : doc.documentElement
  }, [result])
  const tops = root ? Array.from(root.children) : []

  return (
    <section className="nc-browse" aria-label="数据浏览">
      <h3>
        实时数据浏览
        {target.address && (
          <Tag color="blue" style={{ marginLeft: 8 }}>
            {target.address}:{target.port || 830}
          </Tag>
        )}
      </h3>
      <div className="nc-filters" style={{ marginTop: 10 }}>
        <Select
          showSearch
          allowClear
          aria-label="从定义带入"
          placeholder="从已有检查项定义带入路径..."
          style={{ width: 280 }}
          options={definitions.map(row => ({ value: row.id, label: row.id }))}
          onChange={id => id && void fromDefinition(id)}
        />
        <Segmented
          value={datastore}
          onChange={value => setDatastore(value as 'state' | 'running')}
          options={[
            { value: 'state', label: '运行状态（get）' },
            { value: 'running', label: 'running 配置（get-config）' },
          ]}
        />
      </div>
      <div className="nc-filters">
        <Input
          aria-label="命名空间"
          placeholder="命名空间，例如 urn:huawei:yang:huawei-ifm"
          value={namespace}
          onChange={event => setNamespace(event.target.value)}
          style={{ width: 380 }}
        />
        <Input
          aria-label="路径"
          placeholder="从顶层元素起，用 / 分隔，例如 ifm/interfaces/interface"
          value={path}
          onChange={event => setPath(event.target.value)}
          style={{ width: 320 }}
          onPressEnter={() => void run()}
        />
        <Button
          type="primary"
          icon={<EyeOutlined aria-hidden="true" />}
          loading={running}
          disabled={!hasTarget || !namespace.trim() || !path.trim()}
          onClick={() => void run()}
        >
          读取实时数据
        </Button>
        {path.trim() && (
          <Button
            icon={<CopyOutlined />}
            onClick={() => {
              void navigator.clipboard?.writeText(path.trim())
              message.success('已复制路径')
            }}
          >
            复制路径
          </Button>
        )}
      </div>
      {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} />}
      {result?.status === 'failed' && (
        <Alert
          type="error"
          showIcon
          message={`读取失败：${failureText(result.failure_code || null)}`}
          description={result.message || undefined}
          style={{ marginBottom: 12 }}
        />
      )}
      {result?.status === 'succeeded' && (
        <div aria-label="浏览结果">
          <div className="nc-stats">
            <Statistic
              title="回包大小"
              value={
                result.reply_bytes < 1024
                  ? `${result.reply_bytes} B`
                  : `${(result.reply_bytes / 1024).toFixed(1)} KB`
              }
            />
            <Statistic title="耗时" value={`${result.elapsed_ms} ms`} />
            <Statistic
              title="数据源"
              value={result.datastore === 'running' ? 'running 配置' : '运行状态'}
            />
          </div>
          <p className="nc-muted">
            过滤条件 <span className="nc-mono">{result.filter}</span>
          </p>
          <div className="nc-filters">
            <Segmented
              value={raw ? '原文' : '树'}
              onChange={value => setRaw(value === '原文')}
              options={['树', '原文']}
            />
          </div>
          {raw || !root ? (
            <pre className="nc-source" aria-label="回包原文">
              {result.data || '（空）'}
            </pre>
          ) : tops.length ? (
            <div className="nc-xml">
              {tops.map((node, index) => (
                <XmlNode
                  key={index}
                  node={node}
                  path={[]}
                  onPath={names => {
                    const next = names.join('/')
                    setPath(next)
                    void run(namespace, next)
                  }}
                />
              ))}
            </div>
          ) : (
            <Tag>设备没有返回这条路径下的数据</Tag>
          )}
        </div>
      )}
    </section>
  )
}
