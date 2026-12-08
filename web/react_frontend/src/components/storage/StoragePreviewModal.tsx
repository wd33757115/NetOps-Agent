// SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
// SPDX-License-Identifier: Apache-2.0

import React, { useEffect, useRef, useState } from 'react'
import { Button, Modal, Spin, message } from 'antd'
import { storageApi, type StorageFile } from '../../services/api'
import { getPreviewKind, type StoragePreviewKind } from '../../utils/storageFileIcons'
import { formatStorageSize } from '../../utils/storageTree'

const MAX_INLINE_PREVIEW_BYTES = 30 * 1024 * 1024 // 超过 30MB 提示直连下载，避免浏览器内存暴涨
const MAX_TEXT_PREVIEW_CHARS = 200_000

interface StoragePreviewModalProps {
  file: StorageFile | null
  open: boolean
  onClose: () => void
  onDownload: (file: StorageFile) => void
  onOpenLocal: (file: StorageFile) => void
}

const StoragePreviewModal: React.FC<StoragePreviewModalProps> = ({
  file,
  open,
  onClose,
  onDownload,
  onOpenLocal,
}) => {
  const [loading, setLoading] = useState(false)
  const [previewKind, setPreviewKind] = useState<StoragePreviewKind>(null)
  const [previewUrl, setPreviewUrl] = useState('')
  const [previewText, setPreviewText] = useState<string | null>(null)
  const [tooLarge, setTooLarge] = useState(false)
  const [truncated, setTruncated] = useState(false)
  const objectUrlRef = useRef<string>('')

  const revokeCurrentUrl = () => {
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current)
      objectUrlRef.current = ''
    }
  }

  useEffect(() => {
    if (!open || !file) {
      revokeCurrentUrl()
      setPreviewUrl('')
      setPreviewText(null)
      setPreviewKind(null)
      setTooLarge(false)
      setTruncated(false)
      setLoading(false)
      return
    }

    const kind = getPreviewKind(file.name, file.content_type)
    setPreviewKind(kind)
    setPreviewUrl('')
    setPreviewText(null)
    setTruncated(false)

    if (!kind) {
      setTooLarge(false)
      setLoading(false)
      return
    }

    if (file.size_bytes > MAX_INLINE_PREVIEW_BYTES) {
      setTooLarge(true)
      setLoading(false)
      return
    }

    setTooLarge(false)
    const controller = new AbortController()
    let active = true
    setLoading(true)

    storageApi
      .fetchContent(file.id, 'inline', controller.signal)
      .then(async (blob) => {
        if (!active) return
        if (kind === 'text') {
          const text = await blob.text()
          if (!active) return
          setTruncated(text.length > MAX_TEXT_PREVIEW_CHARS)
          setPreviewText(text.slice(0, MAX_TEXT_PREVIEW_CHARS))
        } else {
          revokeCurrentUrl()
          const url = URL.createObjectURL(blob)
          objectUrlRef.current = url
          setPreviewUrl(url)
        }
      })
      .catch((err: unknown) => {
        if (!active || controller.signal.aborted) return
        message.error((err as Error)?.message || '预览失败')
        onClose()
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
      controller.abort()
      revokeCurrentUrl()
    }
  }, [open, file, onClose])

  return (
    <Modal
      title={file?.name || '预览'}
      open={open}
      onCancel={onClose}
      footer={[
        <Button key="open" onClick={() => file && onOpenLocal(file)}>
          用本地程序打开
        </Button>,
        <Button key="dl" onClick={() => file && onDownload(file)}>
          下载
        </Button>,
        <Button key="close" type="primary" onClick={onClose}>
          关闭
        </Button>,
      ]}
      width={860}
      destroyOnClose
    >
      {loading ? (
        <div className="grok-page-loading is-compact">
          <Spin />
        </div>
      ) : tooLarge && file ? (
        <p className="grok-muted">
          文件大小为 {formatStorageSize(file.size_bytes)}，超出在线内嵌预览上限（30 MB），请直接下载查看。
        </p>
      ) : previewKind === 'text' && previewText !== null ? (
        <>
          {truncated && (
            <p className="grok-muted" style={{ marginBottom: 8 }}>
              文件较长，仅展示前 200,000 个字符，完整内容请下载查看。
            </p>
          )}
          {previewText.length === 0 ? (
            <p className="grok-muted">（空文件）</p>
          ) : (
            <pre className="storage-preview-text">{previewText}</pre>
          )}
        </>
      ) : previewKind === 'image' && previewUrl ? (
        <img src={previewUrl} alt={file?.name} className="storage-preview-image" />
      ) : previewKind === 'pdf' && previewUrl ? (
        <iframe title="preview" src={previewUrl} className="storage-preview-frame" />
      ) : previewKind === 'video' && previewUrl ? (
        <video src={previewUrl} controls className="storage-preview-media" />
      ) : previewKind === 'audio' && previewUrl ? (
        <audio src={previewUrl} controls className="storage-preview-media" />
      ) : (
        <p className="grok-muted">该文件类型不支持安全内嵌预览，请使用「用本地程序打开」或下载。</p>
      )}
    </Modal>
  )
}

export default StoragePreviewModal
