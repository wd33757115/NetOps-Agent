// SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
// SPDX-License-Identifier: Apache-2.0

import React, { useMemo } from 'react'
import { ArrowRightOutlined } from '@ant-design/icons'
import './ChatNextSteps.css'

const MAX_ITEMS = 4
const SKIP_EMPTY_RE = /^(无|暂无|无需|无需进一步|无需继续|没有|none|n\/a)[。！!.\s]*$/i
const SECTION_HEAD_RE = /^(?:#{1,4}\s*)?(?:(?:[一二三四五六七八九十]+[、.]|\d+[.)、])\s*)?(?:\*\*)?待验证(?:\*\*)?\s*[：:]?\s*(.*)$/
const NEXT_SECTION_RE = /^(?:#{1,4}\s+|(?:[一二三四五六七八九十]+[、.])\s*\S|\*\*(?:结论|已确认事实|已排除|未证实|影响范围|建议措施)\*\*)/
const BULLET_RE = /^(?:[-*•+]|\d+[.)、]|[（(]\d+[)）])\s+(.+)$/

function cleanText(raw: string): string {
  return raw
    .replace(/\[[^\]]{6,120}\]/g, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[；;。]+$/, '')
}

/** 从回答的「待验证」小节提取可执行的一键跟进项。 */
export function extractNextSteps(markdown: string): string[] {
  if (!markdown || !markdown.includes('待验证')) return []

  const lines = markdown.split(/\r?\n/)
  let inSection = false
  let inFence = false
  const items: string[] = []

  const pushItem = (candidate: string) => {
    const cleaned = cleanText(candidate)
    if (!cleaned || cleaned.length < 4 || SKIP_EMPTY_RE.test(cleaned)) return
    if (items.includes(cleaned)) return
    items.push(cleaned)
  }

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue

    if (!inSection) {
      const m = line.match(SECTION_HEAD_RE)
      if (m) {
        inSection = true
        const inlineRest = (m[1] || '').trim()
        if (inlineRest && !SKIP_EMPTY_RE.test(cleanText(inlineRest))) {
          // 若同一行以分号隔开多个短项，拆分成独立按钮
          const parts = inlineRest.split(/[；;]+/).map(s => s.trim()).filter(Boolean)
          if (parts.length > 1 && parts.length <= MAX_ITEMS) {
            parts.forEach(pushItem)
          } else {
            pushItem(inlineRest)
          }
        }
      }
      continue
    }

    if (!line) continue
    if (NEXT_SECTION_RE.test(line)) break

    const bullet = line.match(BULLET_RE)
    if (bullet?.[1]) {
      pushItem(bullet[1])
    } else if (items.length === 0) {
      pushItem(line)
    }

    if (items.length >= MAX_ITEMS) break
  }

  return items.slice(0, MAX_ITEMS)
}

export default function ChatNextSteps({
  content,
  onSelect,
}: {
  content: string
  onSelect?: (prompt: string) => void
}) {
  const steps = useMemo(() => extractNextSteps(content), [content])
  if (!steps.length || !onSelect) return null

  return (
    <div className="chat-next-steps" aria-label="建议继续验证项">
      <span className="chat-next-steps-label">继续验证</span>
      <div className="chat-next-steps-list">
        {steps.map(item => {
          const shortLabel = item.length > 52 ? `${item.slice(0, 52)}…` : item
          return (
            <button
              key={item}
              type="button"
              className="chat-next-step-chip"
              title={`点击填入输入框：${item}`}
              onClick={() => onSelect(`请针对上一轮「待验证」项做定点核查：${item}`)}
            >
              <span className="chat-next-step-text">{shortLabel}</span>
              <ArrowRightOutlined className="chat-next-step-arrow" aria-hidden="true" />
            </button>
          )
        })}
      </div>
    </div>
  )
}
