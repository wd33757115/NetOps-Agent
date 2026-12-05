# 网络巡检

可用平台工具（均受 `inspection` 应用授权与离线作业归属隔离约束）：
- 只读诊断证据：`inspection__search_devices`、`inspection__list_runs`、`inspection__list_events`、`inspection__list_snapshots`、`inspection__read_snapshot`（脱敏后分页）、`inspection__read_baseline`、`inspection__read_batch`
- 发起在线巡检：`inspection__launch`

执行前确认用户给出的设备范围与巡检目的；工具会验证 App 使用权限、设备预检、已发布检查项和冻结计划。
`launch` 返回批次 ID；记录并使用相同 request_id 重试网络请求，不要重复发起巡检。
生产执行是固定的采集、归一化、变化检测、事件与检查项结论、报告流程，不启动 Workflow。
失败或取消后应检查已有证据，并从原批次明确重试；重试新建批次，保留历史事实。
规则缺口通过规则治理 App 补齐，不在巡检中生成或发布规则。
