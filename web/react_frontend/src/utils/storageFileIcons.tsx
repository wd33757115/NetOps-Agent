// SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
// SPDX-License-Identifier: Apache-2.0

import React from 'react'
import {
  FileExcelOutlined,
  FileImageOutlined,
  FileMarkdownOutlined,
  FileOutlined,
  FilePdfOutlined,
  FilePptOutlined,
  FileTextOutlined,
  FileWordOutlined,
  FileZipOutlined,
  FolderFilled,
  FolderOpenFilled,
  SoundOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'

export type StorageIconKind = 'folder' | 'folder-open' | 'file'
export type StoragePreviewKind = 'text' | 'image' | 'pdf' | 'video' | 'audio' | null

const TEXT_EXTS = new Set(['txt', 'log', 'json', 'md', 'markdown', 'xml', 'yaml', 'yml', 'ini', 'cfg', 'conf', 'csv', 'cli'])
const SAFE_IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'ico'])
const VIDEO_EXTS = new Set(['mp4', 'webm'])
const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg'])
const DANGEROUS_EXTS = new Set(['svg', 'svgz', 'html', 'htm', 'xhtml', 'js', 'mjs'])
const DANGEROUS_CTS = new Set([
  'image/svg+xml',
  'text/html',
  'application/xhtml+xml',
  'application/javascript',
  'text/javascript',
])

function extOf(name: string): string {
  const idx = name.lastIndexOf('.')
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : ''
}

export function getStorageFileIcon(name: string, contentType?: string | null): React.ReactNode {
  const ext = extOf(name)
  const ct = (contentType || '').toLowerCase()

  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'ico'].includes(ext) || ct.startsWith('image/')) {
    return <FileImageOutlined className="storage-icon storage-icon-image" />
  }
  if (ext === 'pdf' || ct === 'application/pdf') {
    return <FilePdfOutlined className="storage-icon storage-icon-pdf" />
  }
  if (['doc', 'docx'].includes(ext) || ct.includes('word')) {
    return <FileWordOutlined className="storage-icon storage-icon-word" />
  }
  if (['xls', 'xlsx', 'csv'].includes(ext) || ct.includes('sheet') || ct.includes('excel')) {
    return <FileExcelOutlined className="storage-icon storage-icon-excel" />
  }
  if (['ppt', 'pptx'].includes(ext) || ct.includes('presentation') || ct.includes('powerpoint')) {
    return <FilePptOutlined className="storage-icon storage-icon-ppt" />
  }
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext) || ct.includes('zip') || ct.includes('compressed')) {
    return <FileZipOutlined className="storage-icon storage-icon-zip" />
  }
  if (['mp4', 'avi', 'mov', 'mkv', 'webm'].includes(ext) || ct.startsWith('video/')) {
    return <VideoCameraOutlined className="storage-icon storage-icon-video" />
  }
  if (['mp3', 'wav', 'flac', 'aac', 'ogg'].includes(ext) || ct.startsWith('audio/')) {
    return <SoundOutlined className="storage-icon storage-icon-audio" />
  }
  if (['md', 'markdown'].includes(ext)) {
    return <FileMarkdownOutlined className="storage-icon storage-icon-text" />
  }
  if (TEXT_EXTS.has(ext) || ct.startsWith('text/')) {
    return <FileTextOutlined className="storage-icon storage-icon-text" />
  }
  return <FileOutlined className="storage-icon storage-icon-default" />
}

export function getStorageFolderIcon(open = false): React.ReactNode {
  return open ? (
    <FolderOpenFilled className="storage-icon storage-icon-folder-open" />
  ) : (
    <FolderFilled className="storage-icon storage-icon-folder" />
  )
}

/** 统一前后端安全预览判定：禁止 SVG/HTML 内嵌渲染，音视频同时兼容扩展名与 MIME。 */
export function getPreviewKind(name: string, contentType?: string | null): StoragePreviewKind {
  const ext = extOf(name)
  const ct = (contentType || '').split(';')[0].trim().toLowerCase()

  if (DANGEROUS_EXTS.has(ext) || DANGEROUS_CTS.has(ct)) {
    return null
  }
  if (SAFE_IMAGE_EXTS.has(ext) || (ct.startsWith('image/') && ct !== 'image/svg+xml')) {
    return 'image'
  }
  if (ext === 'pdf' || ct === 'application/pdf') {
    return 'pdf'
  }
  if (VIDEO_EXTS.has(ext) || ct.startsWith('video/')) {
    return 'video'
  }
  if (AUDIO_EXTS.has(ext) || ct.startsWith('audio/')) {
    return 'audio'
  }
  if (TEXT_EXTS.has(ext) || ct === 'text/plain' || (ct.startsWith('text/') && ct !== 'text/html')) {
    return 'text'
  }
  return null
}

export function isPreviewableInBrowser(name: string, contentType?: string | null): boolean {
  return getPreviewKind(name, contentType) !== null
}
