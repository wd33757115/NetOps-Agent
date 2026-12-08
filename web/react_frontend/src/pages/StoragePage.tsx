// SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
// SPDX-License-Identifier: Apache-2.0

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Breadcrumb,
  Drawer,
  Dropdown,
  Input,
  Modal,
  Popconfirm,
  Progress,
  Select,
  Space,
  Spin,
  Table,
  Tree,
  message,
} from 'antd'
import type { MenuProps } from 'antd'
import type { DataNode } from 'antd/es/tree'
import {
  CloudUploadOutlined,
  CopyOutlined,
  DeleteOutlined,
  DownloadOutlined,
  EditOutlined,
  FolderAddOutlined,
  FolderOpenOutlined,
  FolderOutlined,
  ReloadOutlined,
  ScissorOutlined,
  ShareAltOutlined,
  TeamOutlined,
} from '@ant-design/icons'
import { useQuery, useQueryClient } from 'react-query'
import GrokShellLayout from '../components/Layout/GrokShellLayout'
import { GrokChip, GrokInfoBar, GrokToolBtn } from '../components/ui/GrokUi'
import StorageModals from '../components/storage/StorageModals'
import StoragePreviewModal from '../components/storage/StoragePreviewModal'
import StorageTeamDrawer from '../components/storage/StorageTeamDrawer'
import StorageUploadQueue, { type UploadTaskItem } from '../components/storage/StorageUploadQueue'
import { useAuth } from '../context/AuthContext'
import { useIsMobile } from '../hooks/useIsMobile'
import {
  storageApi,
  type StorageFile,
  type StorageFolder,
  type StorageListResult,
} from '../services/api'
import {
  getStorageFileIcon,
  getStorageFolderIcon,
  isPreviewableInBrowser,
} from '../utils/storageFileIcons'
import { downloadFileDirect, openWithLocalApp } from '../utils/storageLocalOpen'
import {
  flattenFolderOptions,
  formatStorageSize,
  isInvalidFolderMoveTarget,
  makeStorageRowKey,
  parseStorageRowKey,
  type FolderTreeNode,
} from '../utils/storageTree'

type Visibility = 'private' | 'shared'
type DragPayload = { kind: 'file' | 'folder'; id: string }
type ShareTarget = { kind: 'file' | 'folder'; id: string; name: string }
type TransferMode = 'move' | 'copy'
type SearchScope = 'folder' | 'all'
type SortBy = 'name' | 'updated_at' | 'size_bytes'
type SortOrder = 'asc' | 'desc'

const DRAG_MIME = 'application/x-netops-storage-item'
const PAGE_SIZE = 50

function isFolder(row: StorageFile | StorageFolder): row is StorageFolder {
  return !('size_bytes' in row)
}

function treeToNodes(
  node: FolderTreeNode,
  dropHandlers?: (folderId: string) => Record<string, unknown>
): DataNode[] {
  const children = (node.children || []).map((c) => treeToNodes(c, dropHandlers)[0]).filter(Boolean)
  return [
    {
      key: node.id,
      title: dropHandlers ? (
        <span className="storage-tree-node-title" {...dropHandlers(node.id)}>
          {node.name}
        </span>
      ) : (
        node.name
      ),
      icon: getStorageFolderIcon(false),
      children: children.length ? children : undefined,
    },
  ]
}

function putFileWithProgress(
  url: string,
  file: File,
  contentType: string,
  onProgress: (percent: number) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', url, true)
    xhr.setRequestHeader('Content-Type', contentType)
    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && evt.total > 0) {
        onProgress(Math.min(99, Math.round((evt.loaded / evt.total) * 100)))
      }
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(100)
        resolve()
      } else {
        reject(new Error(`上传 ${file.name} 失败: HTTP ${xhr.status}`))
      }
    }
    xhr.onerror = () => reject(new Error(`上传 ${file.name} 网络中断`))
    xhr.onabort = () => reject(new Error(`上传 ${file.name} 已取消`))
    xhr.send(file)
  })
}

const StoragePage: React.FC = () => {
  const { user } = useAuth()
  const isMobile = useIsMobile()
  const queryClient = useQueryClient()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const externalDragDepthRef = useRef(0)

  const [visibility, setVisibility] = useState<Visibility>('private')
  const [teamId, setTeamId] = useState<string | undefined>()
  const [folderId, setFolderId] = useState<string | undefined>()
  const [page, setPage] = useState(1)
  const [sortBy, setSortBy] = useState<SortBy>('name')
  const [sortOrder, setSortOrder] = useState<SortOrder>('asc')
  const [searchInput, setSearchInput] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [searchScope, setSearchScope] = useState<SearchScope>('folder')

  const [folderModalOpen, setFolderModalOpen] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [creatingFolder, setCreatingFolder] = useState(false)

  const [shareModalOpen, setShareModalOpen] = useState(false)
  const [shareTarget, setShareTarget] = useState<ShareTarget | null>(null)
  const [shareTeamId, setShareTeamId] = useState<string | undefined>()
  const [shareTargetFolderId, setShareTargetFolderId] = useState<string | undefined>()
  const [sharing, setSharing] = useState(false)

  const [renameModalOpen, setRenameModalOpen] = useState(false)
  const [renameTarget, setRenameTarget] = useState<{ kind: 'file' | 'folder'; id: string; name: string } | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [renaming, setRenaming] = useState(false)

  const [transferModalOpen, setTransferModalOpen] = useState(false)
  const [transferMode, setTransferMode] = useState<TransferMode>('move')
  const [transferTargets, setTransferTargets] = useState<DragPayload[]>([])
  const [transferTargetFolderId, setTransferTargetFolderId] = useState<string | undefined>()
  const [transferring, setTransferring] = useState(false)

  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewFile, setPreviewFile] = useState<StorageFile | null>(null)

  const [uploadTasks, setUploadTasks] = useState<UploadTaskItem[]>([])
  const [uploading, setUploading] = useState(false)
  const [externalFileDragOver, setExternalFileDragOver] = useState(false)
  const [dropTargetId, setDropTargetId] = useState<string | null>(null)

  const [teamDrawerOpen, setTeamDrawerOpen] = useState(false)
  const [selectedRowKeys, setSelectedRowKeys] = useState<React.Key[]>([])
  const [mobileTreeOpen, setMobileTreeOpen] = useState(false)

  const isAdmin = user?.role === 'admin'
  const canWriteGlobal = isAdmin || user?.role === 'operator'

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim())
      setPage(1)
    }, 280)
    return () => window.clearTimeout(timer)
  }, [searchInput])

  const { data: teams = [], refetch: refetchTeams } = useQuery('storage-teams', storageApi.listTeams, {
    refetchOnWindowFocus: false,
  })

  const currentTeam = useMemo(() => teams.find((t) => t.id === teamId), [teams, teamId])
  const writableTeams = useMemo(
    () => teams.filter((t) => isAdmin || t.role === 'owner' || t.role === 'member'),
    [teams, isAdmin]
  )
  const canOpenTeamManager = isAdmin || teams.some((t) => t.role === 'owner')

  // 结合全局角色与当前团队成员角色判定实际写权限（团队 viewer 自动降级为只读）
  const effectiveCanWrite = useMemo(() => {
    if (!canWriteGlobal) return false
    if (visibility === 'shared') {
      if (!currentTeam) return false
      return isAdmin || currentTeam.role === 'owner' || currentTeam.role === 'member'
    }
    return true
  }, [canWriteGlobal, visibility, currentTeam, isAdmin])

  const listKey = [
    'storage-list',
    visibility,
    teamId,
    folderId,
    debouncedSearch,
    searchScope,
    sortBy,
    sortOrder,
    page,
  ]
  const { data: listing, isLoading, refetch } = useQuery<StorageListResult>(
    listKey,
    () =>
      storageApi.list({
        visibility,
        team_id: visibility === 'shared' ? teamId : undefined,
        folder_id: folderId,
        q: debouncedSearch || undefined,
        scope: debouncedSearch ? searchScope : 'folder',
        sort_by: sortBy,
        sort_order: sortOrder,
        page,
        page_size: PAGE_SIZE,
      }),
    {
      enabled: visibility === 'private' || !!teamId,
      refetchOnWindowFocus: false,
    }
  )

  const { data: treeData } = useQuery<FolderTreeNode>(
    ['storage-tree', visibility, teamId],
    () =>
      storageApi.folderTree({
        visibility,
        team_id: visibility === 'shared' ? teamId : undefined,
      }),
    {
      enabled: visibility === 'private' || !!teamId,
      refetchOnWindowFocus: false,
    }
  )

  const { data: shareTeamTree } = useQuery(
    ['storage-share-tree', shareTeamId],
    () => storageApi.folderTree({ visibility: 'shared', team_id: shareTeamId }),
    { enabled: !!shareTeamId && shareModalOpen, refetchOnWindowFocus: false }
  )

  useEffect(() => {
    if (visibility === 'shared') {
      if (teams.length === 0) {
        if (teamId) setTeamId(undefined)
      } else if (!teamId || !teams.some((t) => t.id === teamId)) {
        setTeamId(teams[0].id)
        setFolderId(undefined)
      }
    }
  }, [visibility, teams, teamId])

  useEffect(() => {
    setSelectedRowKeys([])
  }, [folderId, visibility, teamId, page, debouncedSearch])

  const invalidate = useCallback(() => {
    queryClient.invalidateQueries('storage-list')
    queryClient.invalidateQueries('storage-tree')
    queryClient.invalidateQueries('storage-teams')
  }, [queryClient])

  const currentFolderId = folderId || listing?.folder?.id

  const folderOptions = useMemo(
    () => (treeData ? flattenFolderOptions(treeData) : []),
    [treeData]
  )

  const shareFolderOptions = useMemo(
    () => (shareTeamTree ? flattenFolderOptions(shareTeamTree as FolderTreeNode) : []),
    [shareTeamTree]
  )

  const tableData = useMemo(
    () => [
      ...(listing?.folders || []).map((f) => ({ ...f, key: makeStorageRowKey('folder', f.id) })),
      ...(listing?.files || []).map((f) => ({ ...f, key: makeStorageRowKey('file', f.id) })),
    ],
    [listing]
  )

  const totalItems = (listing?.total_folders ?? listing?.folders.length ?? 0) + (listing?.total_files ?? listing?.files.length ?? 0)

  const storageStats = useMemo(() => {
    const folders = listing?.total_folders ?? listing?.folders.length ?? 0
    const files = listing?.total_files ?? listing?.files.length ?? 0
    const bytes = (listing?.files || []).reduce((sum, f) => sum + (f.size_bytes || 0), 0)
    return { folders, files, bytes }
  }, [listing])

  const fileById = useMemo(() => {
    const map = new Map<string, StorageFile>()
    for (const f of listing?.files || []) map.set(f.id, f)
    return map
  }, [listing])

  const folderById = useMemo(() => {
    const map = new Map<string, StorageFolder>()
    for (const f of listing?.folders || []) map.set(f.id, f)
    if (listing?.folder) map.set(listing.folder.id, listing.folder)
    return map
  }, [listing])

  const handleCreateFolder = async () => {
    const name = newFolderName.trim()
    if (!name) {
      message.warning('请输入文件夹名称')
      return
    }
    setCreatingFolder(true)
    try {
      await storageApi.createFolder({
        name,
        parent_id: currentFolderId,
        visibility,
        team_id: visibility === 'shared' ? teamId : undefined,
      })
      message.success('文件夹已创建')
      setFolderModalOpen(false)
      setNewFolderName('')
      invalidate()
    } catch (e: unknown) {
      message.error((e as Error).message || '创建失败')
    } finally {
      setCreatingFolder(false)
    }
  }

  const handleUploadFiles = useCallback(
    async (files: FileList | File[] | null) => {
      const list = files ? Array.from(files) : []
      if (!list.length || !effectiveCanWrite) return

      setUploading(true)
      const batchTasks: UploadTaskItem[] = list.map((file, idx) => ({
        id: `${Date.now()}-${idx}-${file.name}`,
        filename: file.name,
        size: file.size,
        percent: 0,
        status: 'queued',
      }))
      setUploadTasks((prev) => [...batchTasks, ...prev].slice(0, 30))

      const updateTask = (id: string, patch: Partial<UploadTaskItem>) => {
        setUploadTasks((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)))
      }

      let successCount = 0
      let failCount = 0

      try {
        for (let i = 0; i < list.length; i += 1) {
          const file = list[i]
          const taskId = batchTasks[i].id
          updateTask(taskId, { status: 'uploading', percent: 0 })
          try {
            const contentType = file.type || 'application/octet-stream'
            const init = await storageApi.uploadInit({
              filename: file.name,
              folder_id: currentFolderId,
              visibility,
              team_id: visibility === 'shared' ? teamId : undefined,
              content_type: contentType,
              size_bytes: file.size,
              conflict_policy: 'rename',
            })
            await putFileWithProgress(init.upload_url, file, contentType, (percent) => {
              updateTask(taskId, { percent })
            })
            await storageApi.uploadComplete({ file_id: init.file_id, size_bytes: file.size })
            updateTask(taskId, { status: 'done', percent: 100 })
            successCount += 1
          } catch (err: unknown) {
            failCount += 1
            updateTask(taskId, {
              status: 'error',
              error: (err as Error)?.message || '上传失败',
            })
          }
        }
        if (successCount > 0) {
          invalidate()
        }
        if (failCount === 0) {
          message.success(`已上传 ${successCount} 个文件`)
        } else if (successCount > 0) {
          message.warning(`上传完成：成功 ${successCount} 个，失败 ${failCount} 个`)
        } else {
          message.error(`上传失败（${failCount} 个文件），请查看右下角上传队列`)
        }
      } finally {
        setUploading(false)
        if (fileInputRef.current) fileInputRef.current.value = ''
      }
    },
    [effectiveCanWrite, currentFolderId, visibility, teamId, invalidate]
  )

  const handleDownload = useCallback(async (file: StorageFile) => {
    try {
      await downloadFileDirect(file)
    } catch (e: unknown) {
      message.error((e as Error).message || '下载失败')
    }
  }, [])

  const openFile = useCallback(async (file: StorageFile) => {
    if (isPreviewableInBrowser(file.name, file.content_type)) {
      setPreviewFile(file)
      setPreviewOpen(true)
      return
    }
    try {
      const result = await openWithLocalApp(file)
      if (result === 'office') {
        message.info('正在尝试用本机 Office 打开，请稍候…')
      } else if (result === 'saved') {
        message.success('文件已保存到所选位置，请从资源管理器打开')
      } else {
        message.info('已开始下载，可在浏览器下载栏点击「打开」使用本地程序')
      }
    } catch (e: unknown) {
      message.error((e as Error).message || '打开失败')
    }
  }, [])

  const openShareModal = (target: ShareTarget) => {
    setShareTarget(target)
    setShareTeamId(writableTeams[0]?.id)
    setShareTargetFolderId(undefined)
    setShareModalOpen(true)
  }

  const handleShare = async () => {
    if (!shareTarget || !shareTeamId) {
      message.warning('请选择目标团队')
      return
    }
    setSharing(true)
    try {
      if (shareTarget.kind === 'file') {
        await storageApi.share({
          file_id: shareTarget.id,
          team_id: shareTeamId,
          target_folder_id: shareTargetFolderId,
        })
      } else {
        await storageApi.shareFolder({
          folder_id: shareTarget.id,
          team_id: shareTeamId,
          target_folder_id: shareTargetFolderId,
        })
      }
      message.success('已分享到团队空间')
      setShareModalOpen(false)
      setShareTarget(null)
    } catch (e: unknown) {
      message.error((e as Error).message || '分享失败')
    } finally {
      setSharing(false)
    }
  }

  const openRenameModal = (kind: 'file' | 'folder', id: string, name: string) => {
    setRenameTarget({ kind, id, name })
    setRenameValue(name)
    setRenameModalOpen(true)
  }

  const handleRename = async () => {
    if (!renameTarget) return
    const name = renameValue.trim()
    if (!name) {
      message.warning('名称不能为空')
      return
    }
    setRenaming(true)
    try {
      if (renameTarget.kind === 'file') {
        await storageApi.renameFile(renameTarget.id, name)
      } else {
        await storageApi.renameFolder(renameTarget.id, name)
      }
      message.success('重命名成功')
      setRenameModalOpen(false)
      setRenameTarget(null)
      invalidate()
    } catch (e: unknown) {
      message.error((e as Error).message || '重命名失败')
    } finally {
      setRenaming(false)
    }
  }

  const validateMoveTarget = useCallback(
    (payload: DragPayload, targetFolderId: string): string | null => {
      if (payload.kind === 'folder' && isInvalidFolderMoveTarget(treeData, payload.id, targetFolderId)) {
        return '不能将文件夹移动到自身或其子目录'
      }
      if (payload.kind === 'file') {
        const file = fileById.get(payload.id)
        if (file?.folder_id === targetFolderId) return '文件已在此文件夹中'
      } else {
        const folder = folderById.get(payload.id) || (listing?.folders || []).find((f) => f.id === payload.id)
        if (folder?.parent_id === targetFolderId) return '文件夹已在此目录下'
      }
      return null
    },
    [treeData, fileById, folderById, listing]
  )

  const handleMove = useCallback(
    async (payloads: DragPayload[], targetFolderId: string) => {
      for (const payload of payloads) {
        const err = validateMoveTarget(payload, targetFolderId)
        if (err) {
          message.warning(err)
          return
        }
      }
      let ok = 0
      let fail = 0
      let lastErr = ''
      for (const payload of payloads) {
        try {
          if (payload.kind === 'file') {
            await storageApi.moveFile(payload.id, targetFolderId)
          } else {
            await storageApi.moveFolder(payload.id, targetFolderId)
          }
          ok += 1
        } catch (e: unknown) {
          fail += 1
          lastErr = (e as Error)?.message || '移动失败'
        }
      }
      if (ok > 0) {
        setSelectedRowKeys([])
        invalidate()
      }
      if (fail === 0) {
        message.success(ok > 1 ? `已移动 ${ok} 项` : '已移动')
      } else if (ok > 0) {
        message.warning(`部分移动成功（成功 ${ok}，失败 ${fail}）：${lastErr}`)
      } else {
        message.error(lastErr || '移动失败')
      }
    },
    [invalidate, validateMoveTarget]
  )

  const handleCopy = useCallback(
    async (fileIds: string[], targetFolderId: string) => {
      let ok = 0
      let fail = 0
      let lastErr = ''
      for (const fileId of fileIds) {
        try {
          await storageApi.copyFile(fileId, targetFolderId)
          ok += 1
        } catch (e: unknown) {
          fail += 1
          lastErr = (e as Error)?.message || '复制失败'
        }
      }
      if (ok > 0) {
        setSelectedRowKeys([])
        invalidate()
      }
      if (fail === 0) {
        message.success(ok > 1 ? `已复制 ${ok} 个文件` : '已复制')
      } else if (ok > 0) {
        message.warning(`部分复制成功（成功 ${ok}，失败 ${fail}）：${lastErr}`)
      } else {
        message.error(lastErr || '复制失败')
      }
    },
    [invalidate]
  )

  const openTransferModal = (mode: TransferMode, targets: DragPayload[]) => {
    setTransferMode(mode)
    setTransferTargets(targets)
    setTransferTargetFolderId(currentFolderId)
    setTransferModalOpen(true)
  }

  const confirmTransfer = async () => {
    if (!transferTargetFolderId || transferTargets.length === 0) return
    setTransferring(true)
    try {
      if (transferMode === 'move') {
        await handleMove(transferTargets, transferTargetFolderId)
      } else {
        const fileIds = transferTargets.filter((t) => t.kind === 'file').map((t) => t.id)
        if (fileIds.length === 0) {
          message.warning('目前仅支持复制文件')
          return
        }
        await handleCopy(fileIds, transferTargetFolderId)
      }
      setTransferModalOpen(false)
    } finally {
      setTransferring(false)
    }
  }

  const payloadsFromSelection = useCallback((): DragPayload[] => {
    return selectedRowKeys
      .map((key) => parseStorageRowKey(String(key)))
      .filter((x): x is DragPayload => x !== null)
  }, [selectedRowKeys])

  const handleDeleteFolder = async (id: string) => {
    try {
      await storageApi.deleteFolder(id)
      message.success('文件夹已删除')
      if (folderId === id) setFolderId(undefined)
      invalidate()
    } catch (e: unknown) {
      message.error((e as Error).message || '删除失败')
    }
  }

  const handleDeleteFile = async (id: string) => {
    try {
      await storageApi.deleteFile(id)
      message.success('文件已删除')
      invalidate()
    } catch (e: unknown) {
      message.error((e as Error).message || '删除失败')
    }
  }

  const handleBatchDelete = async () => {
    const payloads = payloadsFromSelection()
    if (!payloads.length) return
    let ok = 0
    let fail = 0
    let lastErr = ''
    for (const p of payloads) {
      try {
        if (p.kind === 'file') {
          await storageApi.deleteFile(p.id)
        } else {
          await storageApi.deleteFolder(p.id)
        }
        ok += 1
      } catch (e: unknown) {
        fail += 1
        lastErr = (e as Error)?.message || '删除失败'
      }
    }
    if (ok > 0) {
      setSelectedRowKeys([])
      invalidate()
    }
    if (fail === 0) {
      message.success(`已删除 ${ok} 项`)
    } else if (ok > 0) {
      message.warning(`部分删除成功（成功 ${ok}，失败 ${fail}）：${lastErr}`)
    } else {
      message.error(lastErr || '删除失败')
    }
  }

  const handleBatchDownload = async () => {
    const fileIds = payloadsFromSelection().filter((p) => p.kind === 'file').map((p) => p.id)
    if (!fileIds.length) {
      message.warning('请选择要下载的文件')
      return
    }
    for (const id of fileIds) {
      const file = fileById.get(id)
      if (file) await handleDownload(file)
    }
  }

  const setDragData = (e: React.DragEvent, payload: DragPayload) => {
    const rowKey = makeStorageRowKey(payload.kind, payload.id)
    const keys =
      selectedRowKeys.includes(rowKey) && selectedRowKeys.length > 1
        ? selectedRowKeys
        : [rowKey]
    e.dataTransfer.setData(
      DRAG_MIME,
      JSON.stringify({ items: keys.map((k) => parseStorageRowKey(String(k))).filter(Boolean) })
    )
    e.dataTransfer.effectAllowed = 'move'
  }

  const getDragData = (e: React.DragEvent): DragPayload[] => {
    const raw = e.dataTransfer.getData(DRAG_MIME)
    if (!raw) return []
    try {
      const parsed = JSON.parse(raw) as { items?: DragPayload[] } | DragPayload
      if ('items' in parsed && Array.isArray(parsed.items)) return parsed.items
      return [parsed as DragPayload]
    } catch {
      return []
    }
  }

  const isInternalDrag = (e: React.DragEvent): boolean =>
    Array.from(e.dataTransfer.types || []).includes(DRAG_MIME)

  const bindDropZone = useCallback(
    (targetId: string) => ({
      onDragOver: (e: React.DragEvent) => {
        if (!effectiveCanWrite || !isInternalDrag(e)) return
        e.preventDefault()
        e.stopPropagation()
        e.dataTransfer.dropEffect = 'move'
        setDropTargetId(targetId)
      },
      onDragLeave: (e: React.DragEvent) => {
        e.stopPropagation()
        setDropTargetId((prev) => (prev === targetId ? null : prev))
      },
      onDrop: (e: React.DragEvent) => {
        if (!isInternalDrag(e)) return
        e.preventDefault()
        e.stopPropagation()
        setDropTargetId(null)
        if (!effectiveCanWrite) return
        const payloads = getDragData(e)
        if (payloads.length) void handleMove(payloads, targetId)
      },
    }),
    [effectiveCanWrite, handleMove]
  )

  // 主区支持从本地操作系统拖入文件直接上传（Google Drive 交互体验）
  const handleExternalDragEnter = (e: React.DragEvent) => {
    if (!effectiveCanWrite || isInternalDrag(e)) return
    if (Array.from(e.dataTransfer.types || []).includes('Files')) {
      e.preventDefault()
      externalDragDepthRef.current += 1
      setExternalFileDragOver(true)
    }
  }

  const handleExternalDragOver = (e: React.DragEvent) => {
    if (!effectiveCanWrite || isInternalDrag(e)) return
    if (Array.from(e.dataTransfer.types || []).includes('Files')) {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
    }
  }

  const handleExternalDragLeave = (e: React.DragEvent) => {
    if (isInternalDrag(e)) return
    externalDragDepthRef.current = Math.max(0, externalDragDepthRef.current - 1)
    if (externalDragDepthRef.current === 0) {
      setExternalFileDragOver(false)
    }
  }

  const handleExternalDrop = (e: React.DragEvent) => {
    if (isInternalDrag(e)) return
    e.preventDefault()
    externalDragDepthRef.current = 0
    setExternalFileDragOver(false)
    if (!effectiveCanWrite) return
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      void handleUploadFiles(e.dataTransfer.files)
    }
  }

  const treeNodes = useMemo(
    () => (treeData ? treeToNodes(treeData, effectiveCanWrite ? bindDropZone : undefined) : []),
    [treeData, effectiveCanWrite, bindDropZone]
  )

  const buildContextMenu = (row: StorageFile | StorageFolder): MenuProps => {
    const folder = isFolder(row)
    const isRoot = folder && row.parent_id === null
    const file = folder ? null : row

    const items: MenuProps['items'] = []

    if (folder) {
      items.push({
        key: 'open',
        icon: <FolderOpenOutlined />,
        label: '打开',
        onClick: () => {
          setFolderId(row.id)
          setPage(1)
        },
      })
    } else if (file) {
      items.push({
        key: 'open',
        icon: <FolderOpenOutlined />,
        label: isPreviewableInBrowser(file.name, file.content_type) ? '预览' : '打开',
        onClick: () => void openFile(file),
      })
      items.push({
        key: 'download',
        icon: <DownloadOutlined />,
        label: '下载',
        onClick: () => void handleDownload(file),
      })
    }

    if (effectiveCanWrite && !isRoot) {
      if (!folder) {
        items.push({
          key: 'copy',
          icon: <CopyOutlined />,
          label: '复制到…',
          onClick: () => openTransferModal('copy', [{ kind: 'file', id: row.id }]),
        })
      }
      items.push({
        key: 'move',
        icon: <ScissorOutlined />,
        label: '移动到…',
        onClick: () => openTransferModal('move', [{ kind: folder ? 'folder' : 'file', id: row.id }]),
      })
      items.push({
        key: 'rename',
        icon: <EditOutlined />,
        label: '重命名',
        onClick: () => openRenameModal(folder ? 'folder' : 'file', row.id, row.name),
      })
    }

    if (canWriteGlobal && writableTeams.length > 0 && !isRoot) {
      items.push({
        key: 'share',
        icon: <ShareAltOutlined />,
        label: '分享到团队',
        onClick: () => openShareModal({ kind: folder ? 'folder' : 'file', id: row.id, name: row.name }),
      })
    }

    if (effectiveCanWrite && !isRoot) {
      items.push({ type: 'divider' })
      items.push({
        key: 'delete',
        icon: <DeleteOutlined />,
        label: '删除',
        danger: true,
        onClick: () => {
          Modal.confirm({
            title: folder ? '确认删除该文件夹及其全部内容？' : '确认删除该文件？',
            okText: '删除',
            okType: 'danger',
            onOk: async () => {
              if (folder) await handleDeleteFolder(row.id)
              else await handleDeleteFile(row.id)
            },
          })
        },
      })
    }

    return { items }
  }

  const columns = [
    {
      title: '名称',
      dataIndex: 'name',
      key: 'name',
      sorter: true,
      sortOrder: sortBy === 'name' ? (sortOrder === 'asc' ? ('ascend' as const) : ('descend' as const)) : null,
      render: (_: string, row: StorageFile | StorageFolder) => {
        const folder = isFolder(row)
        return (
          <Dropdown menu={buildContextMenu(row)} trigger={['contextMenu']}>
            <div
              className={`storage-row-name${dropTargetId === row.id ? ' is-drop-target' : ''}`}
              draggable={effectiveCanWrite}
              onDragStart={(e) => setDragData(e, { kind: folder ? 'folder' : 'file', id: row.id })}
              {...(folder && effectiveCanWrite ? bindDropZone(row.id) : {})}
            >
              <Space>
                {folder ? getStorageFolderIcon(false) : getStorageFileIcon(row.name, row.content_type)}
                <span className="storage-name-text">{row.name}</span>
              </Space>
            </div>
          </Dropdown>
        )
      },
    },
    {
      title: '大小',
      key: 'size_bytes',
      width: 110,
      sorter: true,
      sortOrder: sortBy === 'size_bytes' ? (sortOrder === 'asc' ? ('ascend' as const) : ('descend' as const)) : null,
      responsive: ['sm'] as const,
      render: (_: unknown, row: StorageFile | StorageFolder) =>
        isFolder(row) ? <span className="grok-muted">—</span> : formatStorageSize(row.size_bytes),
    },
    {
      title: '更新时间',
      key: 'updated_at',
      width: 168,
      sorter: true,
      sortOrder: sortBy === 'updated_at' ? (sortOrder === 'asc' ? ('ascend' as const) : ('descend' as const)) : null,
      responsive: ['lg'] as const,
      render: (_: unknown, row: StorageFile | StorageFolder) =>
        row.updated_at ? new Date(row.updated_at).toLocaleString() : <span className="grok-muted">—</span>,
    },
    {
      title: '类型',
      key: 'type',
      width: 88,
      responsive: ['md'] as const,
      render: (_: unknown, row: StorageFile | StorageFolder) =>
        isFolder(row) ? <GrokChip>文件夹</GrokChip> : <GrokChip>文件</GrokChip>,
    },
  ]

  const toolbar = (
    <>
      <Input
        className="grok-search-input"
        placeholder={searchScope === 'all' ? '搜索整个空间…' : '搜索当前目录…'}
        allowClear
        value={searchInput}
        onChange={(e) => setSearchInput(e.target.value)}
      />
      <Select
        size="small"
        value={searchScope}
        onChange={(v) => {
          setSearchScope(v)
          setPage(1)
        }}
        style={{ width: 96 }}
        options={[
          { value: 'folder', label: '当前目录' },
          { value: 'all', label: '整个空间' },
        ]}
      />
      {isMobile && (
        <GrokToolBtn icon={<FolderOutlined />} onClick={() => setMobileTreeOpen(true)}>
          目录
        </GrokToolBtn>
      )}
      <GrokToolBtn icon={<ReloadOutlined />} onClick={() => void refetch()}>
        刷新
      </GrokToolBtn>
      {canOpenTeamManager && (
        <GrokToolBtn icon={<TeamOutlined />} onClick={() => setTeamDrawerOpen(true)}>
          团队管理
        </GrokToolBtn>
      )}
      {effectiveCanWrite && (
        <>
          <GrokToolBtn icon={<FolderAddOutlined />} onClick={() => setFolderModalOpen(true)}>
            新建文件夹
          </GrokToolBtn>
          <GrokToolBtn
            primary
            icon={<CloudUploadOutlined />}
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
          >
            {uploading ? '上传中…' : '上传'}
          </GrokToolBtn>
        </>
      )}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        onChange={(e) => void handleUploadFiles(e.target.files)}
      />
    </>
  )

  const selectedCount = selectedRowKeys.length
  const breadcrumbItems = listing?.breadcrumb || []
  const quota = listing?.quota
  const quotaPercent = quota && quota.limit_bytes > 0
    ? Math.min(100, Math.round((quota.used_bytes / quota.limit_bytes) * 100))
    : 0

  const renderFolderTree = (onNavigate?: () => void) => (
    <Tree
      showIcon
      selectedKeys={folderId ? [folderId] : listing?.folder ? [listing.folder.id] : []}
      onSelect={(keys) => {
        if (keys.length === 0) return
        setFolderId(String(keys[0]))
        setPage(1)
        onNavigate?.()
      }}
      treeData={treeNodes}
      defaultExpandAll
    />
  )

  return (
    <GrokShellLayout title="网盘" subtitle="个人与团队文件存储，支持多选、桌面拖入上传与右键操作" toolbar={toolbar}>
      <div className="grok-stat-grid">
        <div className="grok-stat-card">
          <div className="grok-stat-label">当前目录文件夹</div>
          <div className="grok-stat-value">{isLoading ? '—' : storageStats.folders}</div>
        </div>
        <div className="grok-stat-card">
          <div className="grok-stat-label">当前目录文件</div>
          <div className="grok-stat-value">{isLoading ? '—' : storageStats.files}</div>
        </div>
        <div className="grok-stat-card">
          <div className="grok-stat-label">
            {visibility === 'private' && quota ? '个人存储配额' : '当前页文件大小'}
          </div>
          {visibility === 'private' && quota ? (
            <div>
              <div className="grok-stat-value grok-stat-value-sm">
                {formatStorageSize(quota.used_bytes)} / {formatStorageSize(quota.limit_bytes)}
              </div>
              <Progress
                percent={quotaPercent}
                size="small"
                showInfo={false}
                status={quotaPercent >= 90 ? 'exception' : 'normal'}
                style={{ marginTop: 4 }}
              />
            </div>
          ) : (
            <div className="grok-stat-value grok-stat-value-sm">
              {isLoading ? '—' : formatStorageSize(storageStats.bytes)}
            </div>
          )}
        </div>
        <div className="grok-stat-card">
          <div className="grok-stat-label">可访问团队</div>
          <div className="grok-stat-value">{teams.length}</div>
        </div>
      </div>

      <GrokInfoBar>
        <strong>操作提示</strong>
        <span>双击打开</span>
        <span>·</span>
        <span>右键菜单</span>
        <span>·</span>
        <span>
          {effectiveCanWrite
            ? '支持从本地拖入文件上传，或将条目拖放至目录树 / 面包屑 / 子文件夹'
            : '当前空间仅支持预览与下载'}
        </span>
        {!effectiveCanWrite && (
          <>
            <span>·</span>
            <GrokChip tone="warn">只读模式</GrokChip>
          </>
        )}
      </GrokInfoBar>

      <div className="grok-storage-scope">
        <div className="grok-storage-space-bar">
          <div className="grok-storage-space-bar-left">
            <div className="grok-segmented" role="tablist" aria-label="网盘空间">
              <button
                type="button"
                role="tab"
                className={`grok-segmented-btn${visibility === 'private' ? ' is-active' : ''}`}
                onClick={() => {
                  setVisibility('private')
                  setFolderId(undefined)
                  setPage(1)
                }}
              >
                我的文件
              </button>
              <button
                type="button"
                role="tab"
                className={`grok-segmented-btn${visibility === 'shared' ? ' is-active' : ''}`}
                onClick={() => {
                  setVisibility('shared')
                  setFolderId(undefined)
                  setPage(1)
                }}
              >
                团队共享
              </button>
            </div>
            {visibility === 'shared' && (
              <Select
                className="grok-storage-team-select"
                placeholder="选择团队"
                value={teamId}
                onChange={(v) => {
                  setTeamId(v)
                  setFolderId(undefined)
                  setPage(1)
                }}
                options={teams.map((t) => ({
                  value: t.id,
                  label: `${t.name}（${t.member_count} 人）`,
                }))}
              />
            )}
            {visibility === 'shared' && currentTeam && (
              <GrokChip tone={effectiveCanWrite ? undefined : 'warn'}>
                {effectiveCanWrite ? (currentTeam.role === 'owner' ? '所有者' : '可编辑') : '只读成员'}
              </GrokChip>
            )}
          </div>
        </div>

        {visibility === 'shared' && teams.length === 0 && (
          <div className="grok-notice">
            暂无团队空间。{isAdmin ? '点击工具栏「团队管理」创建团队并添加成员。' : '请联系管理员创建团队。'}
          </div>
        )}

        {(visibility === 'private' || teamId) && (
          <div className="grok-storage-layout">
            <aside className="grok-panel-bordered grok-storage-sidebar grok-storage-tree">
              <div className="grok-panel-head">
                <h3 className="grok-panel-title">文件夹</h3>
              </div>
              <p className="storage-hint">
                {effectiveCanWrite ? '拖放条目到目标节点即可移动' : '点击目录节点切换位置'}
              </p>
              <div className="grok-storage-sidebar-body">{renderFolderTree()}</div>
            </aside>

            <section className="grok-storage-main-panel">
              <div
                className={`grok-storage-main${externalFileDragOver ? ' is-external-drop-active' : ''}`}
                onDragEnter={handleExternalDragEnter}
                onDragOver={handleExternalDragOver}
                onDragLeave={handleExternalDragLeave}
                onDrop={handleExternalDrop}
              >
                {externalFileDragOver && (
                  <div className="storage-drop-overlay">
                    <CloudUploadOutlined style={{ fontSize: 32 }} />
                    <span>松开鼠标即可上传文件到当前目录</span>
                  </div>
                )}

                <div className="grok-storage-main-head">
                  <Breadcrumb
                    className="grok-storage-breadcrumb"
                    items={breadcrumbItems.map((b, index) => {
                      const isLast = index === breadcrumbItems.length - 1
                      return {
                        title: (
                          <span
                            className={`storage-breadcrumb-item${dropTargetId === b.id ? ' is-drop-target' : ''}`}
                            {...(effectiveCanWrite && !isLast ? bindDropZone(b.id) : {})}
                          >
                            <button
                              type="button"
                              className={`grok-breadcrumb-link${isLast ? ' is-current' : ''}`}
                              onClick={() => {
                                if (!isLast) {
                                  setFolderId(b.id)
                                  setPage(1)
                                }
                              }}
                            >
                              {b.name}
                            </button>
                          </span>
                        ),
                      }
                    })}
                  />
                </div>

                {selectedCount > 0 && (
                  <div className="storage-batch-bar">
                    <span>
                      已选 <strong>{selectedCount}</strong> 项
                    </span>
                    <div className="storage-batch-actions">
                      <GrokToolBtn icon={<DownloadOutlined />} onClick={() => void handleBatchDownload()}>
                        下载
                      </GrokToolBtn>
                      {effectiveCanWrite && (
                        <>
                          <GrokToolBtn
                            icon={<ScissorOutlined />}
                            onClick={() => openTransferModal('move', payloadsFromSelection())}
                          >
                            移动
                          </GrokToolBtn>
                          <GrokToolBtn
                            icon={<CopyOutlined />}
                            onClick={() => {
                              const files = payloadsFromSelection().filter((p) => p.kind === 'file')
                              if (!files.length) {
                                message.warning('请选择要复制的文件')
                                return
                              }
                              openTransferModal('copy', files)
                            }}
                          >
                            复制
                          </GrokToolBtn>
                          <Popconfirm
                            title={`确认删除选中的 ${selectedCount} 项？`}
                            onConfirm={() => void handleBatchDelete()}
                          >
                            <GrokToolBtn className="is-danger" icon={<DeleteOutlined />}>
                              删除
                            </GrokToolBtn>
                          </Popconfirm>
                        </>
                      )}
                      <GrokToolBtn onClick={() => setSelectedRowKeys([])}>取消</GrokToolBtn>
                    </div>
                  </div>
                )}

                <section className="grok-panel grok-panel-flush">
                  {isLoading ? (
                    <div className="grok-page-loading is-compact">
                      <Spin />
                    </div>
                  ) : tableData.length === 0 ? (
                    <div className="storage-empty-hint">
                      {debouncedSearch ? (
                        <>未找到匹配「{debouncedSearch}」的项目</>
                      ) : (
                        <>
                          此目录为空
                          <br />
                          {effectiveCanWrite
                            ? '点击「上传」或将本地文件直接拖入此处'
                            : '当前暂无可浏览文件'}
                        </>
                      )}
                    </div>
                  ) : (
                    <Table
                      className="grok-table storage-file-table"
                      rowKey="key"
                      columns={columns}
                      dataSource={tableData}
                      pagination={
                        totalItems > PAGE_SIZE
                          ? {
                              current: page,
                              pageSize: PAGE_SIZE,
                              total: totalItems,
                              showSizeChanger: false,
                              showTotal: (t) => `共 ${t} 项`,
                              onChange: (nextPage) => setPage(nextPage),
                            }
                          : false
                      }
                      onChange={(_pagination, _filters, sorter) => {
                        const s = Array.isArray(sorter) ? sorter[0] : sorter
                        if (s && s.columnKey && s.order) {
                          setSortBy(String(s.columnKey) as SortBy)
                          setSortOrder(s.order === 'descend' ? 'desc' : 'asc')
                          setPage(1)
                        } else {
                          setSortBy('name')
                          setSortOrder('asc')
                        }
                      }}
                      size={isMobile ? 'small' : 'middle'}
                      rowSelection={{
                        selectedRowKeys,
                        onChange: setSelectedRowKeys,
                        selections: [Table.SELECTION_ALL, Table.SELECTION_INVERT],
                      }}
                      onRow={(row) => ({
                        onDoubleClick: () => {
                          if (isFolder(row)) {
                            setFolderId(row.id)
                            setPage(1)
                          } else {
                            void openFile(row as StorageFile)
                          }
                        },
                      })}
                      locale={{ emptyText: ' ' }}
                    />
                  )}
                </section>
              </div>
            </section>
          </div>
        )}
      </div>

      <Drawer
        title="文件夹"
        placement="left"
        open={mobileTreeOpen}
        onClose={() => setMobileTreeOpen(false)}
        width={Math.min(300, typeof window !== 'undefined' ? window.innerWidth * 0.86 : 300)}
      >
        {renderFolderTree(() => setMobileTreeOpen(false))}
      </Drawer>

      <StorageModals
        folderModalOpen={folderModalOpen}
        newFolderName={newFolderName}
        creatingFolder={creatingFolder}
        onNewFolderNameChange={setNewFolderName}
        onCloseFolderModal={() => setFolderModalOpen(false)}
        onConfirmCreateFolder={() => void handleCreateFolder()}
        renameModalOpen={renameModalOpen}
        renameValue={renameValue}
        renaming={renaming}
        onRenameValueChange={setRenameValue}
        onCloseRenameModal={() => setRenameModalOpen(false)}
        onConfirmRename={() => void handleRename()}
        transferModalOpen={transferModalOpen}
        transferMode={transferMode}
        transferCount={transferTargets.length}
        transferTargetFolderId={transferTargetFolderId}
        folderOptions={folderOptions}
        transferring={transferring}
        onTransferTargetChange={setTransferTargetFolderId}
        onCloseTransferModal={() => setTransferModalOpen(false)}
        onConfirmTransfer={() => void confirmTransfer()}
        shareModalOpen={shareModalOpen}
        shareTargetName={shareTarget?.name || ''}
        shareTeamId={shareTeamId}
        shareTargetFolderId={shareTargetFolderId}
        shareFolderOptions={shareFolderOptions}
        shareTeams={writableTeams}
        sharing={sharing}
        onShareTeamChange={(v) => {
          setShareTeamId(v)
          setShareTargetFolderId(undefined)
        }}
        onShareTargetFolderChange={setShareTargetFolderId}
        onCloseShareModal={() => setShareModalOpen(false)}
        onConfirmShare={() => void handleShare()}
      />

      <StoragePreviewModal
        file={previewFile}
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        onDownload={(file) => void handleDownload(file)}
        onOpenLocal={(file) => void openWithLocalApp(file)}
      />

      <StorageTeamDrawer
        open={teamDrawerOpen}
        isMobile={isMobile}
        isAdmin={isAdmin}
        teams={teams}
        onClose={() => setTeamDrawerOpen(false)}
        onTeamsChanged={() => {
          void refetchTeams()
          invalidate()
        }}
        onTeamDeleted={(deletedId) => {
          if (teamId === deletedId) {
            setTeamId(undefined)
            setFolderId(undefined)
          }
        }}
      />

      <StorageUploadQueue
        tasks={uploadTasks}
        onClearFinished={() =>
          setUploadTasks((prev) => prev.filter((t) => t.status === 'queued' || t.status === 'uploading'))
        }
      />
    </GrokShellLayout>
  )
}

export default StoragePage
