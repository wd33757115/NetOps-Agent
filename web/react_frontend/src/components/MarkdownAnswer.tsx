// SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
// SPDX-License-Identifier: Apache-2.0

import React, { useMemo } from 'react'
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Citation } from './EvidenceLinks'
import './MarkdownAnswer.css'

const CITATION_HREF_PREFIX = '#citation:'

/**
 * 匹配所有合法的系统引用标记：
 * 1) 业务证据：[evidence-xxxx]
 * 2) 现场/附件/文档行号：[live/xxx.txt:L1-L2]、[attachments/xxx.txt:L1]、[<20hex>/line-1.txt:L1-L2]、[<20hex>/pages/x.md:L1-L2]
 * 3) 手册插图：[<20hex>/figures/<64hex>.png]
 */
const CITATION_TOKEN_RE =
  /\[(evidence-[a-zA-Z0-9_-]{6,64}|(?:(?:[a-f0-9]{20}\/line-[1-9][0-9]*|(?:attachments|live)\/[a-f0-9]{12})\.txt|[a-f0-9]{20}\/pages\/[^\s[\]:]+?\.md):L[1-9][0-9]*(?:-L?[1-9][0-9]*)?|[a-f0-9]{20}\/figures\/[0-9a-f]{64}\.(?:png|gif|jpg|bmp))\]/g

const LINE_TOKEN_RE = /^(.+):L([1-9][0-9]*)(?:-L?([1-9][0-9]*))?$/

export interface CitationLookup {
  id: string
  index: number
  title: string
  existsInRefs: boolean
}

/** 归一化行号引用键，使 L62 / L62-62 / L62-L62 指向同一索引。 */
export function normalizeCitationKey(rawToken: string): string {
  const inner = rawToken.startsWith('[') && rawToken.endsWith(']')
    ? rawToken.slice(1, -1)
    : rawToken
  const m = inner.match(LINE_TOKEN_RE)
  if (!m) return inner
  const [, path, start, end] = m
  return `${path}:L${start}-L${end || start}`
}

export function buildCitationLookup(references?: Citation[] | null): {
  byId: Map<string, CitationLookup>
  byKey: Map<string, CitationLookup>
} {
  const byId = new Map<string, CitationLookup>()
  const byKey = new Map<string, CitationLookup>()

  ;(references || []).forEach((ref, i) => {
    const label = [ref.host, ref.title_path?.at(-1)].filter(Boolean).join(' · ') || ref.id
    const entry: CitationLookup = {
      id: ref.id,
      index: i + 1,
      title: label,
      existsInRefs: true,
    }
    byId.set(ref.id, entry)
    byKey.set(ref.id, entry)
    if (ref.citation) {
      byKey.set(normalizeCitationKey(ref.citation), entry)
    }
  })

  return { byId, byKey }
}

/** 仅在非代码块/非行内代码的正文片段中，将各类系统引用标记转换为可点击角标链接。 */
export function formatCitationTokens(
  content: string,
  byId: Map<string, CitationLookup>,
  byKey: Map<string, CitationLookup>,
): string {
  if (!content.includes('[')) return content

  // 按围栏代码块和行内代码切分，避免破坏代码段原文
  const segments = content.split(/(```[\s\S]*?```|`[^`\n]+`)/g)
  let fallbackCounter = byId.size

  return segments
    .map((segment, idx) => {
      if (idx % 2 === 1) return segment
      return segment.replace(CITATION_TOKEN_RE, (_full, inner: string) => {
        const key = normalizeCitationKey(inner)
        let entry = byKey.get(key)
        if (!entry) {
          fallbackCounter += 1
          entry = {
            id: key,
            index: fallbackCounter,
            title: inner,
            existsInRefs: false,
          }
          byKey.set(key, entry)
          byId.set(entry.id, entry)
        }
        return `[${entry.index}](${CITATION_HREF_PREFIX}${encodeURIComponent(entry.id)})`
      })
    })
    .join('')
}

/** Answers are untrusted: no HTML execution or automatic remote image requests. */
export default function MarkdownAnswer({
  content,
  compact = false,
  references,
  onCitationClick,
}: {
  content: string
  compact?: boolean
  references?: Citation[] | null
  onCitationClick?: (citationId: string) => void
}) {
  const { processed, byId } = useMemo(() => {
    const { byId: idMap, byKey } = buildCitationLookup(references)
    return {
      processed: formatCitationTokens(content, idMap, byKey),
      byId: idMap,
    }
  }, [content, references])

  return (
    <div className={compact ? 'markdown-answer is-compact' : 'markdown-answer'}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        urlTransform={url => (/^(https?:\/\/|\/api\/|#)/i.test(url) ? defaultUrlTransform(url) : '')}
        components={{
          img: ({ alt }) => <span>{alt ? `[图片：${alt}]` : '[图片]'}</span>,
          a: ({ href, children }) => {
            if (href && href.startsWith(CITATION_HREF_PREFIX)) {
              const rawId = href.slice(CITATION_HREF_PREFIX.length)
              let citationId = rawId
              try {
                citationId = decodeURIComponent(rawId)
              } catch {
                citationId = rawId
              }
              const meta = byId.get(citationId)
              const clickable = !!onCitationClick && !!meta?.existsInRefs
              return (
                <button
                  type="button"
                  className={clickable ? 'markdown-citation-pill is-clickable' : 'markdown-citation-pill'}
                  title={meta ? `查看来源：${meta.title}` : citationId}
                  disabled={!clickable}
                  onClick={() => clickable && onCitationClick?.(citationId)}
                >
                  {children}
                </button>
              )
            }
            return href ? (
              <a href={href} target="_blank" rel="noopener noreferrer">
                {children}
              </a>
            ) : (
              <span>{children}</span>
            )
          },
          table: ({ children }) => (
            <div className="markdown-answer-table">
              <table>{children}</table>
            </div>
          ),
        }}
      >
        {processed}
      </ReactMarkdown>
    </div>
  )
}
