import { useMemo } from 'react'
import { Tag } from 'antd'
import type { TaskDefinition } from '../api'

/** 任务定义行展开详情：参数说明优先，开发者契约信息（队列与 input_schema）默认折叠。 */
export default function DefinitionDetail({ definition }: { definition: TaskDefinition }) {
  const properties = useMemo(
    () => Object.entries(definition.input_schema?.properties ?? {}),
    [definition],
  )
  return (
    <div className="schd-def-detail">
      <div className="schd-def-block">
        <div className="schd-def-block-title">可配置参数</div>
        {properties.length === 0 ? (
          <div className="schd-def-empty">该动作无输入参数</div>
        ) : (
          <ul className="schd-def-params">
            {properties.map(([key, prop]) => (
              <li key={key} className="schd-def-param">
                <div className="schd-def-param-head">
                  <code>{key}</code>
                  {prop.title && <span className="schd-def-param-name">{prop.title}</span>}
                  {prop['x-widget'] && <Tag className="schd-widget-tag">{prop['x-widget']}</Tag>}
                </div>
                {prop.description && <div className="schd-def-param-desc">{prop.description}</div>}
              </li>
            ))}
          </ul>
        )}
      </div>
      <details className="schd-def-advanced">
        <summary>高级契约信息（调度入口、队列与 input_schema）</summary>
        <div className="schd-def-meta">
          <span>调度入口</span>
          <code>{definition.task}</code>
          <span>队列</span>
          <code>{definition.queue}</code>
        </div>
        <pre className="schd-json">{JSON.stringify(definition.input_schema ?? {}, null, 2)}</pre>
      </details>
    </div>
  )
}
