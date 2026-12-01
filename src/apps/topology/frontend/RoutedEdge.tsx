import React from 'react'
import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  getSmoothStepPath,
  getStraightPath,
  type EdgeProps,
} from '@xyflow/react'
import { buildRoundedOrthogonalPath } from './elkLayout'
import type { Point } from './layout'

export interface RoutedEdgeData extends Record<string, unknown> {
  routePoints?: Point[]
  labelPos?: Point
  fallbackMode?: 'smoothstep' | 'bezier' | 'straight'
  isDragged?: boolean
  labelText?: string
  labelColor?: string
  labelWeight?: number
  labelBorder?: string
}

export const RoutedEdge = React.memo(function RoutedEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  style,
  markerEnd,
  markerStart,
  data,
}: EdgeProps) {
  const edgeData = (data || {}) as RoutedEdgeData
  const useElkRoute = Boolean(
    !edgeData.isDragged && edgeData.routePoints && edgeData.routePoints.length >= 2,
  )

  let edgePath = ''
  let labelX = (sourceX + targetX) / 2
  let labelY = (sourceY + targetY) / 2

  let isHorizontal = Math.abs(targetX - sourceX) > Math.abs(targetY - sourceY) * 1.4
  if (useElkRoute && edgeData.routePoints) {
    edgePath = buildRoundedOrthogonalPath(edgeData.routePoints, 9)
    if (edgeData.labelPos) {
      labelX = edgeData.labelPos.x
      labelY = edgeData.labelPos.y
    }
    const pts = edgeData.routePoints
    if (pts.length >= 2) {
      let bestLen = -1
      for (let i = 0; i < pts.length - 1; i++) {
        const dx = Math.abs(pts[i + 1].x - pts[i].x)
        const dy = Math.abs(pts[i + 1].y - pts[i].y)
        const len = Math.hypot(dx, dy)
        if (len > bestLen) {
          bestLen = len
          isHorizontal = dx > dy * 1.4
        }
      }
    }
  } else if (edgeData.fallbackMode === 'straight') {
    ;[edgePath, labelX, labelY] = getStraightPath({ sourceX, sourceY, targetX, targetY })
  } else if (edgeData.fallbackMode === 'bezier') {
    ;[edgePath, labelX, labelY] = getBezierPath({
      sourceX,
      sourceY,
      sourcePosition,
      targetX,
      targetY,
      targetPosition,
    })
  } else {
    ;[edgePath, labelX, labelY] = getSmoothStepPath({
      sourceX,
      sourceY,
      sourcePosition,
      targetX,
      targetY,
      targetPosition,
      borderRadius: 8,
    })
  }

  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        style={style}
        markerEnd={markerEnd}
        markerStart={markerStart}
      />
      {edgeData.labelText && (
        <EdgeLabelRenderer>
          <div
            className="nodrag nopan"
            title={edgeData.labelText}
            style={{
              position: 'absolute',
              transform: `translate(-50%, ${isHorizontal ? 'calc(-100% - 8px)' : '-50%'}) translate(${labelX}px, ${labelY}px)`,
              pointerEvents: 'none',
              zIndex: 25,
              fontSize: 11,
              fontWeight: edgeData.labelWeight ?? 500,
              color: edgeData.labelColor ?? '#435568',
              background: 'rgba(255, 255, 255, 0.96)',
              border: `1px solid ${edgeData.labelBorder ?? '#e2e8f0'}`,
              borderRadius: 4,
              padding: '2px 7px',
              maxWidth: 186,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              boxShadow: '0 1px 3px rgba(15, 23, 42, 0.06)',
            }}
          >
            {edgeData.labelText}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  )
})
