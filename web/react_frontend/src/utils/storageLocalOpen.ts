// SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
// SPDX-License-Identifier: Apache-2.0

import { storageApi, type StorageFile } from '../services/api'

const OFFICE_PROTOCOL: Record<string, string> = {
  doc: 'ms-word',
  docx: 'ms-word',
  xls: 'ms-excel',
  xlsx: 'ms-excel',
  csv: 'ms-excel',
  ppt: 'ms-powerpoint',
  pptx: 'ms-powerpoint',
}

function extOf(name: string): string {
  const idx = name.lastIndexOf('.')
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : ''
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
  // Let the browser start consuming the Blob before releasing its download URL.
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

export function triggerUrlDownload(url: string, filename: string) {
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.rel = 'noopener noreferrer'
  document.body.appendChild(a)
  a.click()
  a.remove()
}

/** 通过短时效（5分钟）同源预签名 URL 流式直连下载，避免将大文件加载进 JS/BFF 内存。 */
export async function downloadFileDirect(file: StorageFile): Promise<void> {
  const { download_url, filename } = await storageApi.download(file.id)
  triggerUrlDownload(download_url, filename || file.name)
}

type OpenResult = 'office' | 'saved' | 'downloaded'

/** 尽量用本地关联程序打开（绝不在 URL 中泄露 JWT）；纯 Web 环境回退到流式下载。 */
export async function openWithLocalApp(file: StorageFile): Promise<OpenResult> {
  const ext = extOf(file.name)
  const officeProto = OFFICE_PROTOCOL[ext]
  if (officeProto) {
    // 使用短时效预签名地址（不含 JWT Access Token）
    const { download_url } = await storageApi.download(file.id)
    const absoluteUrl = new URL(download_url, window.location.origin).toString()
    window.location.href = `${officeProto}:ofe|u|${encodeURIComponent(absoluteUrl)}`
    return 'office'
  }

  const picker = (window as Window & { showSaveFilePicker?: Function }).showSaveFilePicker
  if (picker && file.size_bytes <= 50 * 1024 * 1024) {
    try {
      const handle = await picker({
        suggestedName: file.name,
        types: ext
          ? [
              {
                description: file.name,
                accept: { [file.content_type || 'application/octet-stream']: [`.${ext}`] },
              },
            ]
          : undefined,
      })
      const blob = await storageApi.fetchContent(file.id, 'attachment')
      const writable = await handle.createWritable()
      await writable.write(blob)
      await writable.close()
      return 'saved'
    } catch {
      /* 用户取消或浏览器拒绝则回退到普通下载 */
    }
  }

  await downloadFileDirect(file)
  return 'downloaded'
}
