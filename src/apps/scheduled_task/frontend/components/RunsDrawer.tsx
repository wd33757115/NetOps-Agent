import { Drawer } from 'antd'
import { Link } from 'react-router-dom'
import { fmtBj, type ScheduledTask, type ScheduledTaskRun, type TaskAuditEntry } from '../api'
import { RUN_BADGES, auditActionLabel, fireTime, fmtDuration, formatAuditDetail, runDetailLink } from '../utils'

export interface RunsDrawerProps {
  task: ScheduledTask | null
  runs: ScheduledTaskRun[]
  auditEntries: TaskAuditEntry[]
  auditLoading: boolean
  onClose: () => void
}

export default function RunsDrawer({
  task,
  runs,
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
      styles={{
        header: { background: '#FAF9F5', borderBottom: '1px solid #E5E0D5' },
        body: { background: '#FAF9F5' },
      }}
    >
      {runs.length === 0 ? (
        <div className="schd-audit-empty">还没有执行记录</div>
      ) : (
        <div className="schd-drawer-runs">
          {runs.map((run) => {
            const fire = fireTime(run.planned_at)
            const badge = RUN_BADGES[run.status]
            const detail = runDetailLink(run.action_id, run.origin_ref)
            return (
              <div key={run.id} className="schd-drawer-run-item">
                <div className="schd-drawer-run-top">
                  <span className="schd-mono schd-drawer-run-time">
                    {fire ? `${fire.date} ${fire.time}` : '—'}
                  </span>
                  {run.trigger_type === 'manual' && <span className="schd-run-trigger">手动</span>}
                  <span className={`schd-badge ${badge.className}`}>{badge.text}</span>
                  {run.duration_ms != null && (
                    <span className="schd-mono schd-drawer-run-dur">{fmtDuration(run.duration_ms)}</span>
                  )}
                  {detail && (
                    <Link className="schd-report-link" style={{ marginLeft: 'auto' }} to={detail.to}>
                      {detail.label} →
                    </Link>
                  )}
                </div>
                {run.error && <div className="schd-drawer-run-err">{run.error}</div>}
              </div>
            )
          })}
        </div>
      )}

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
