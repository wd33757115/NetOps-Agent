import { InspectionPageHost } from './InspectionDetailPage'
import React, { useEffect, useRef } from 'react'
import { ArrowLeftOutlined, ArrowRightOutlined, CloudServerOutlined, FileTextOutlined, InboxOutlined, PlusOutlined, RadarChartOutlined } from '@ant-design/icons'
import { Link, useSearchParams } from 'react-router-dom'
import { useQuery } from 'react-query'
import { appRoutes, workbenchEnabled } from '@netops/apps/appRoutes'
import { offlinePatrolApi, workflowApi } from '@netops/services/api'
import { inspectionView, inspectionViews } from './inspectionNavigation'
import './InspectionWorkspace.css'

const icons = [InboxOutlined, CloudServerOutlined, FileTextOutlined]

export default function InspectionLayout({ children, onNewPatrol }: {
  children: React.ReactNode
  onNewPatrol: () => void
}) {
  const [params, setParams] = useSearchParams()
  const view = inspectionView(params)
  const mainRef = useRef<HTMLElement>(null)

  // 共享 patrol-inbox 查询缓存，零额外请求即可在侧栏展示最近任务数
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
  const onlineCount = onlineCountQuery.data?.items?.length ?? null
  const offlineCount = offlineCountQuery.data?.items?.length ?? null
  const totalCount = onlineCount != null && offlineCount != null ? onlineCount + offlineCount : null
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

  const isTasksView = view.key === 'tasks'

  return (
    <div className="inspection-app">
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

      <div className="inspection-window">
        <aside className="inspection-sidebar">
          <div className="inspection-brand">
            <span aria-hidden="true"><RadarChartOutlined /></span>
            <div>
              <strong>网络巡检</strong>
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
                    setParams(next)
                  }}
                >
                  <Icon aria-hidden="true" />
                  <span>{item.label}</span>
                  {count != null && <em className="inspection-nav-cnt ins-num">{count}</em>}
                </button>
              )
            })}
          </nav>
        </aside>

        <main className={`inspection-main${isTasksView ? ' is-tasks' : ''}`} ref={mainRef}>
          <InspectionPageHost view={view.key}>
            {!isTasksView && (
              <header className="inspection-heading">
                <div>
                  <h1>{view.title}</h1>
                  <p>{view.description}</p>
                </div>
                <button type="button" className="ins-pri-btn" onClick={onNewPatrol}>
                  <PlusOutlined aria-hidden="true" /> 新建巡检
                </button>
              </header>
            )}
            <div className={`inspection-body${isTasksView ? ' is-tasks' : ''}`}>{children}</div>
          </InspectionPageHost>
        </main>
      </div>
    </div>
  )
}
