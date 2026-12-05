import React from 'react'
import { Button, Space } from 'antd'
import {
  AppstoreOutlined,
  UploadOutlined,
} from '@ant-design/icons'

import CheckItemCatalogWorkspace from './CheckItemCatalogWorkspace'
import RuleAssetSourceJobsWorkspace from './RuleAssetSourceJobsWorkspace'
import RuleAuthoringStudio from '../../studio/RuleAuthoringStudio'
import RuleProductionTasks from './RuleProductionTasks'

export type RuleAssetWorkbenchView = 'tasks' | 'commands' | 'sources' | 'catalog' | 'policies'

interface RuleAssetProductionWorkbenchProps {
  view: RuleAssetWorkbenchView
  onViewChange: (view: RuleAssetWorkbenchView) => void
  showNavigation?: boolean
  embedded?: boolean
  initialSearch?: string
  focusAction?: string
  focusOfflineJobId?: string
  focusUnitId?: string
  focusRuleSeedJobId?: string
  focusCheckItemVersionId?: string
  focusChangeId?: string
  datasetIds?: string[]
}

const RuleAssetProductionWorkbench: React.FC<RuleAssetProductionWorkbenchProps> = ({
  view,
  showNavigation = true,
  onViewChange,
  focusAction,
  focusOfflineJobId,
  focusUnitId,
  focusChangeId,
  initialSearch,
}) => {
  const currentView = view === 'policies' || view === 'commands' ? 'catalog' : view
  const catalogSourceScope = focusAction === 'classify_check_items'
    || focusAction === 'open_check_item_catalog'
  const showAuthoringStudio = (focusAction === 'parser' || focusAction === 'studio')
    && Boolean(focusOfflineJobId)

  return (
    <Space className="parser-production-workspace" direction="vertical" size={16} style={{ width: '100%' }}>
      {showNavigation && <nav className="rule-asset-view-switch" aria-label="巡检规则资产">
        <Button type="text" className={currentView === 'tasks' ? 'is-active' : ''} onClick={() => onViewChange('tasks')}>制作任务</Button>
        <Button
          type="text"
          className={currentView === 'catalog' ? 'is-active' : ''}
          icon={<AppstoreOutlined />}
          onClick={() => onViewChange('catalog')}
        >
          检查项目录
        </Button>
        <Button
          type="text"
          className={currentView === 'sources' ? 'is-active' : ''}
          icon={<UploadOutlined />}
          onClick={() => onViewChange('sources')}
        >
          样本导入
        </Button>
      </nav>}

      {currentView === 'sources' ? (
        <RuleAssetSourceJobsWorkspace />
      ) : showAuthoringStudio && focusOfflineJobId ? (
        <RuleAuthoringStudio
          jobId={focusOfflineJobId}
          unitId={focusUnitId}
          initialCommand={initialSearch}
        />
      ) : currentView === 'tasks' ? <RuleProductionTasks /> : (
        <CheckItemCatalogWorkspace
          focusChangeId={focusChangeId}
          initialOfflineJobId={catalogSourceScope ? focusOfflineJobId : undefined}
        />
      )}
    </Space>
  )
}

export default RuleAssetProductionWorkbench
