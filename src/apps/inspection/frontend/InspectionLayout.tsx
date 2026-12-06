import { InspectionPageHost } from './InspectionDetailPage'
import React, { useEffect, useRef } from 'react'
import { ArrowLeftOutlined, ArrowRightOutlined, CloudServerOutlined, FileTextOutlined, InboxOutlined } from '@ant-design/icons'
import { Link, useSearchParams } from 'react-router-dom'
import { useQuery } from 'react-query'
import { appRoutes, workbenchEnabled } from '@netops/apps/appRoutes'
import { offlinePatrolApi, workflowApi } from '@netops/services/api'
import { inspectionView, inspectionViews } from './inspectionNavigation'
import './InspectionWorkspace.css'

const icons = [InboxOutlined, CloudServerOutlined, FileTextOutlined]

export default function InspectionLayout({ children }: {
  children: React.ReactNode
  onNewPatrol?: () => void
}) {
  const [params, setParams] = useSearchParams()
  const view = inspectionView(params)
  const mainRef = useRef<HTMLElement>(null)

  const onlineCountQuery = useQuery(
    ['patrol-inbox-online', ''],
    () => workflowApi.listPatrolBatches({ limit: 20, search: '' }),
    { staleTime: 10000, keepPreviousData: true, refetchOnWindowFocus: false },
  )
  const offlineCountQuery = useQuery(
    ['patrol-inbox-offline', ''],
    () => offlinePatrolApi.list({ page_size: 20, search: '' }),
    { staleTime: 10000, keepPreviousData: true, refetchOnWindowFocus: false },
  )
  const onlineCount = onlineCountQuery.data?.total ?? onlineCountQuery.data?.items?.length ?? null
  const offlineCount = offlineCountQuery.data?.total ?? offlineCountQuery.data?.items?.length ?? null
  const recentTotal = (onlineCountQuery.data?.items?.length ?? 0) + (offlineCountQuery.data?.items?.length ?? 0)
  const totalCount = onlineCountQuery.data && offlineCountQuery.data ? recentTotal : null
  const navCounts: Record<string, number | null> = {
    tasks: totalCount,
    online: onlineCount,
    offline: offlineCount,
  }

  useEffect(() => {
    const root = mainRef.current
    if (!root) return
    const labelTables = () => root.querySelectorAll<HTMLElement>('.ant-table-content, .ant-table-body').forEach((table) => {
      table.tabIndex = 0
      table.setAttribute('aria-label', '巡检表格，可横向滚动查看完整内容')
    })
    labelTables()
    const observer = new MutationObserver(labelTables)
    observer.observe(root, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [])

  return (
    <div className="inspection-app">
      <div className="inspection-window">
        <aside className="inspection-sidebar">
          <div className="inspection-brand">
            <span className="inspection-brand-mark" aria-hidden="true">N</span>
            <div>
              <strong>NetOps</strong>
              <small>INSPECTION</small>
            </div>
          </div>

          <div className="inspection-nav-label">巡检工作区</div>
          <nav aria-label="巡检导航">
            {inspectionViews.map((item, index) => {
              const Icon = icons[index] || InboxOutlined
              const count = navCounts[item.key]
              return (
                <button
                  type="button"
                  key={item.key}
                  aria-current={view.key === item.key ? 'page' : undefined}
                  onClick={() => {
                    const next = new URLSearchParams(params)
                    next.set('patrol_view', item.key)
                    next.delete('patrol_batch_id')
                    next.delete('offline_job_id')
                    setParams(next)
                  }}
                >
                  <Icon aria-hidden="true" />
                  <span>{item.label}</span>
                  {count != null && <em className="inspection-nav-cnt we-mono">{count}</em>}
                </button>
              )
            })}
          </nav>
        </aside>

        <div className="inspection-right-pane">
          <div className="inspection-toolbar">
            <Link to={workbenchEnabled ? appRoutes.workbench : '/'}>
              <ArrowLeftOutlined aria-hidden="true" /> {workbenchEnabled ? '工作台' : '首页'}
            </Link>
            <span className="inspection-crumb-sep" aria-hidden="true">/</span>
            <strong className="inspection-crumb-cur">网络巡检</strong>
            <Link className="inspection-assistant-link" to="/">
              知识问答 <ArrowRightOutlined aria-hidden="true" />
            </Link>
          </div>

          <main className="inspection-main is-editorial" ref={mainRef}>
            <InspectionPageHost view={view.key}>
              <div className="inspection-body is-editorial">{children}</div>
            </InspectionPageHost>
          </main>
        </div>
      </div>
    </div>
  )
}
