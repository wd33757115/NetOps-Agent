import React, { useEffect, useState } from 'react'
import { Alert, Button, Drawer, Empty, List, Space, Spin, Tag, message } from 'antd'
import { CopyOutlined } from '@ant-design/icons'
import { api } from '@netops/config/api'

interface EvidenceSection {
  key: string
  name: string
  kind: 'output' | 'meta'
  chars: number
}

interface EvidenceSlice {
  section: string
  total_chars?: number
  truncated?: boolean
  content: unknown
}

export default function EvidenceDrawer({
  observationId,
  onClose,
}: {
  observationId?: string
  onClose: () => void
}) {
  const [sections, setSections] = useState<EvidenceSection[]>([])
  const [activeKey, setActiveKey] = useState<string>()
  const [slice, setSlice] = useState<EvidenceSlice>()
  const [loadingIndex, setLoadingIndex] = useState(false)
  const [loadingSlice, setLoadingSlice] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!observationId) {
      setSections([])
      setActiveKey(undefined)
      setSlice(undefined)
      setError('')
      return
    }
    let alive = true
    setLoadingIndex(true)
    setError('')
    api
      .get<{ mode: string; sections: EvidenceSection[] }>(`/apps/topology/evidence/${observationId}`, {
        params: { section: 'index' },
      })
      .then(({ data }) => {
        if (!alive) return
        const list = data.sections || []
        setSections(list)
        if (list.length > 0) setActiveKey(list[0].key)
      })
      .catch(err => {
        if (alive) setError(err instanceof Error ? err.message : '加载证据索引失败')
      })
      .finally(() => {
        if (alive) setLoadingIndex(false)
      })
    return () => { alive = false }
  }, [observationId])

  useEffect(() => {
    if (!observationId || !activeKey) return
    let alive = true
    setLoadingSlice(true)
    api
      .get<EvidenceSlice>(`/apps/topology/evidence/${observationId}`, {
        params: { section: activeKey, max_chars: 40000 },
      })
      .then(({ data }) => {
        if (alive) setSlice(data)
      })
      .catch(err => {
        if (alive) setError(err instanceof Error ? err.message : '加载证据切片失败')
      })
      .finally(() => {
        if (alive) setLoadingSlice(false)
      })
    return () => { alive = false }
  }, [observationId, activeKey])

  const text = slice
    ? typeof slice.content === 'string'
      ? slice.content
      : JSON.stringify(slice.content, null, 2)
    : ''

  return (
    <Drawer
      title={`原始观测证据${observationId ? ` · ${observationId.slice(0, 10)}` : ''}`}
      open={!!observationId}
      onClose={onClose}
      width={880}
      extra={
        text ? (
          <Button
            size="small"
            icon={<CopyOutlined />}
            onClick={() => {
              void navigator.clipboard?.writeText(text)
              message.success('已复制当前切片内容')
            }}
          >
            复制切片
          </Button>
        ) : null
      }
    >
      {error && <Alert type="error" message={error} style={{ marginBottom: 12 }} />}
      {loadingIndex ? (
        <div className="tp-center-spin"><Spin /></div>
      ) : !sections.length ? (
        <Empty description="暂无可展示的证据切片" />
      ) : (
        <div className="tp-evidence-grid">
          <div className="tp-evidence-list">
            <List
              size="small"
              dataSource={sections}
              renderItem={item => (
                <List.Item
                  className={`tp-evidence-item ${item.key === activeKey ? 'is-active' : ''}`}
                  onClick={() => setActiveKey(item.key)}
                >
                  <div>
                    <div className="tp-evidence-name">{item.name}</div>
                    <Space size={6}>
                      <Tag>{item.kind === 'output' ? '采集回包' : '元数据'}</Tag>
                      <span className="tp-muted">{(item.chars / 1024).toFixed(1)} KB</span>
                    </Space>
                  </div>
                </List.Item>
              )}
            />
          </div>
          <div className="tp-evidence-viewer">
            {slice?.truncated && (
              <Alert
                type="info"
                showIcon
                style={{ marginBottom: 10 }}
                message={`该切片共 ${slice.total_chars?.toLocaleString()} 字符，当前仅渲染前 40,000 字符以防浏览器卡顿`}
              />
            )}
            {loadingSlice ? <div className="tp-center-spin"><Spin /></div> : <pre className="topology-raw">{text}</pre>}
          </div>
        </div>
      )}
    </Drawer>
  )
}
