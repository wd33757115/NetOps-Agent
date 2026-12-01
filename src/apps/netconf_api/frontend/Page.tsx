import React, { useCallback, useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Alert, Button, ConfigProvider, Empty, Result, Spin } from 'antd'
import {
  ApiOutlined,
  ArrowLeftOutlined,
  ClusterOutlined,
  DatabaseOutlined,
  EditOutlined,
  ExperimentOutlined,
  FileTextOutlined,
} from '@ant-design/icons'
import { useAuth } from '@netops/context/AuthContext'
import {
  FORBIDDEN,
  listDefinitions,
  readDefinition,
  saveDraft,
  type DefinitionDetail,
  type DefinitionSummary,
  type Refusal,
} from './api'
import Definitions, { SKELETON } from './Definitions'
import Editor from './Editor'
import Devices from './Devices'
import Trials from './Trials'
import StandardMappings from './StandardMappings'
import './Page.css'

type Step = 'standard' | 'devices' | 'definitions' | 'editor' | 'trials'

const STEPS: { key: Step; title: string; icon: React.ReactNode }[] = [
  { key: 'standard', title: '标准映射', icon: <ClusterOutlined aria-hidden="true" /> },
  { key: 'devices', title: '设备探测与浏览', icon: <DatabaseOutlined aria-hidden="true" /> },
  { key: 'definitions', title: '检查项定义', icon: <FileTextOutlined aria-hidden="true" /> },
  { key: 'editor', title: '检查项编辑', icon: <EditOutlined aria-hidden="true" /> },
  { key: 'trials', title: '检查项试运行', icon: <ExperimentOutlined aria-hidden="true" /> },
]

export default function NetconfApiPage() {
  const { user } = useAuth()
  const [searchParams] = useSearchParams()
  const initialStep = (searchParams.get('step') as Step | null) || 'standard'
  const initialMapping = searchParams.get('mapping') || undefined
  const initialTable = searchParams.get('table') || undefined
  const initialAddress = searchParams.get('address') || undefined

  const [step, setStep] = useState<Step>(
    STEPS.some(s => s.key === initialStep) ? initialStep : 'standard',
  )
  const [activeMapping, setActiveMapping] = useState<string | undefined>(initialMapping)
  const [activeTable, setActiveTable] = useState<string | undefined>(initialTable)
  const [directTarget, setDirectTarget] = useState<
    { address: string; port: number; username?: string; password?: string } | undefined
  >(initialAddress ? { address: initialAddress, port: 830 } : undefined)
  const [draftSeed, setDraftSeed] = useState<{ id: string; yaml: string } | undefined>()
  const [jumpBrowse, setJumpBrowse] = useState<{ namespace: string; path: string }>()

  const [rows, setRows] = useState<DefinitionSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [forbidden, setForbidden] = useState(false)
  const [selected, setSelected] = useState<string>()
  const [detail, setDetail] = useState<DefinitionDetail>()
  const [detailError, setDetailError] = useState('')

  const loadList = useCallback(async () => {
    try {
      setRows(await listDefinitions())
      setError('')
    } catch (err) {
      const refusal = err as Refusal
      if (refusal.status === 403) setForbidden(true)
      setError(refusal.message)
    } finally {
      setLoading(false)
    }
  }, [])

  const loadDetail = useCallback(async (id: string) => {
    try {
      setDetail(await readDefinition(id))
      setDetailError('')
    } catch (err) {
      setDetail(undefined)
      setDetailError((err as Refusal).message)
    }
  }, [])

  useEffect(() => {
    void loadList()
  }, [loadList])

  async function open(id: string) {
    setSelected(id)
    setDetail(undefined)
    setStep('editor')
    await loadDetail(id)
  }

  async function create(id: string, from?: string) {
    let body: Record<string, unknown> = SKELETON(id)
    if (from) {
      const source = await readDefinition(from)
      body = { ...(source.draft || source.published?.body || {}), id }
    }
    await saveDraft(id, body, 0)
    await loadList()
    await open(id)
  }

  async function changed() {
    if (selected) await loadDetail(selected)
    await loadList()
  }

  const current = STEPS.find(item => item.key === step)!
  return (
    <ConfigProvider
      theme={{
        token: {
          colorPrimary: '#1671e8',
          borderRadius: 9,
          colorText: '#242b38',
          colorBorder: '#dce1e9',
          fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
          controlHeight: 38,
        },
      }}
    >
      <div className="nc-app">
        <header className="nc-toolbar">
          <div className="nc-breadcrumb">
            <Link className="nc-back" to="/workbench">
              <ArrowLeftOutlined aria-hidden="true" /> 工作台
            </Link>
            <span className="nc-breadcrumb-divider">/</span>
            <span className="nc-toolbar-title">NETCONF 接口</span>
          </div>
          <span
            className="nc-account"
            title={user?.username}
            aria-label={`当前用户 ${user?.username || ''}`}
          >
            {user?.username?.slice(0, 1).toUpperCase() || 'N'}
          </span>
        </header>
        <div className="nc-window">
          <aside className="nc-sidebar">
            <div className="nc-product">
              <span className="nc-product-icon">
                <ApiOutlined aria-hidden="true" />
              </span>
              <div>
                <strong>NETCONF 接口</strong>
              </div>
            </div>
            <nav className="nc-workflow" aria-label="NETCONF 接口">
              {STEPS.map(item => (
                <button
                  key={item.key}
                  type="button"
                  className={item.key === step ? 'active' : undefined}
                  aria-current={item.key === step ? 'page' : undefined}
                  disabled={forbidden}
                  onClick={() => setStep(item.key)}
                >
                  {item.icon}
                  <span>
                    <strong>{item.title}</strong>
                  </span>
                </button>
              ))}
            </nav>
          </aside>
          <main className="nc-main">
            <div className="nc-heading" style={{ marginBottom: 20 }}>
              <h1>{current.title}</h1>
            </div>
            {forbidden ? (
              <Result status="403" title="无权限" subTitle={FORBIDDEN} />
            ) : (
              <>
                {step === 'standard' && (
                  <StandardMappings
                    initialMappingId={activeMapping}
                    initialTable={activeTable}
                    initialTarget={directTarget}
                    draftSeed={draftSeed}
                    onClearDraftSeed={() => setDraftSeed(undefined)}
                    onJumpBrowse={preset => {
                      setJumpBrowse(preset)
                      setStep('devices')
                    }}
                  />
                )}
                {step === 'devices' && (
                  <Devices
                    definitions={rows}
                    initialAddress={directTarget?.address}
                    initialBrowse={jumpBrowse}
                    onTargetChange={setDirectTarget}
                    onOpenStandardMapping={id => {
                      setActiveMapping(id)
                      setActiveTable(undefined)
                      setStep('standard')
                    }}
                    onCreateMappingFromProbe={({ id, yaml, target }) => {
                      setDirectTarget(target)
                      setDraftSeed({ id, yaml })
                      setStep('standard')
                    }}
                  />
                )}
                {step === 'definitions' && (
                  <Definitions
                    rows={rows}
                    loading={loading}
                    error={error}
                    onOpen={id => void open(id)}
                    onCreate={create}
                  />
                )}
                {step === 'editor' &&
                  (!selected ? (
                    <Empty
                      description={
                        <>
                          请先选择一条检查项定义{' '}
                          <Button type="link" onClick={() => setStep('definitions')}>
                            去选择
                          </Button>
                        </>
                      }
                    />
                  ) : detailError ? (
                    <Alert type="error" showIcon message={detailError} />
                  ) : !detail ? (
                    <div className="nc-loading">
                      <Spin tip="加载中" />
                    </div>
                  ) : (
                    <Editor key={`${detail.id}`} detail={detail} onChanged={changed} />
                  ))}
                {step === 'trials' && <Trials definitions={rows} initial={selected} />}
              </>
            )}
          </main>
        </div>
      </div>
    </ConfigProvider>
  )
}
