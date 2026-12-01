import { Drawer, Table } from 'antd'
import type { ColumnsType } from 'antd/es/table'
import { fmtBj, type ScheduledTask, type ScheduledTaskRun, type TaskAuditEntry } from '../api'
import { auditActionLabel, formatAuditDetail } from '../utils'

export interface RunsDrawerProps {
  task: ScheduledTask | null
  runs: ScheduledTaskRun[]
  runColumns: ColumnsType<ScheduledTaskRun>
  auditEntries: TaskAuditEntry[]
  auditLoading: boolean
  onClose: () => void
}

export default function RunsDrawer({
  task,
  runs,
  runColumns,
  auditEntries,
  auditLoading,
  onClose,
}: RunsDrawerProps) {
  return (
    <Drawer
      title={task ? `执行历史 · ${task.name}` : '执行历史'}
      width={560}
      open={task != null}
      onClose={onClose}
    >
      <Table
        rowKey="id"
        size="middle"
        columns={runColumns}
        dataSource={runs}
        pagination={false}
        locale={{ emptyText: '还没有执行记录' }}
      />
      <div className="schd-audit-section">
        <div className="schd-audit-title">操作审计</div>
        {auditLoading ? (
          <div className="schd-audit-empty">加载中…</div>
        ) : auditEntries.length === 0 ? (
          <div className="schd-audit-empty">暂无操作审计记录</div>
        ) : (
          <ul className="schd-audit-list">
            {auditEntries.map((entry) => {
              const detailText = formatAuditDetail(entry.detail)
              return (
                <li key={entry.id} className="schd-audit-item">
                  <div className="schd-audit-meta">
                    <span className="schd-audit-action">{auditActionLabel(entry.action)}</span>
                    <span className="schd-audit-actor">{entry.actor_name}</span>
                    <span className="schd-num schd-audit-time">{fmtBj(entry.created_at)}</span>
                  </div>
                  {detailText && <div className="schd-audit-detail">{detailText}</div>}
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </Drawer>
  )
}
