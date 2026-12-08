// SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
// SPDX-License-Identifier: Apache-2.0

import React from 'react'
import { Input, Modal, Select, Space } from 'antd'
import type { StorageTeam } from '../../services/api'

export type FolderOption = { value: string; label: string }

interface StorageModalsProps {
  // 新建文件夹
  folderModalOpen: boolean
  newFolderName: string
  creatingFolder: boolean
  onNewFolderNameChange: (v: string) => void
  onCloseFolderModal: () => void
  onConfirmCreateFolder: () => void

  // 重命名
  renameModalOpen: boolean
  renameValue: string
  renaming: boolean
  onRenameValueChange: (v: string) => void
  onCloseRenameModal: () => void
  onConfirmRename: () => void

  // 移动 / 复制
  transferModalOpen: boolean
  transferMode: 'move' | 'copy'
  transferCount: number
  transferTargetFolderId?: string
  folderOptions: FolderOption[]
  transferring: boolean
  onTransferTargetChange: (v: string) => void
  onCloseTransferModal: () => void
  onConfirmTransfer: () => void

  // 分享到团队
  shareModalOpen: boolean
  shareTargetName: string
  shareTeamId?: string
  shareTargetFolderId?: string
  shareFolderOptions: FolderOption[]
  shareTeams: StorageTeam[]
  sharing: boolean
  onShareTeamChange: (teamId: string) => void
  onShareTargetFolderChange: (folderId: string | undefined) => void
  onCloseShareModal: () => void
  onConfirmShare: () => void
}

const StorageModals: React.FC<StorageModalsProps> = ({
  folderModalOpen,
  newFolderName,
  creatingFolder,
  onNewFolderNameChange,
  onCloseFolderModal,
  onConfirmCreateFolder,
  renameModalOpen,
  renameValue,
  renaming,
  onRenameValueChange,
  onCloseRenameModal,
  onConfirmRename,
  transferModalOpen,
  transferMode,
  transferCount,
  transferTargetFolderId,
  folderOptions,
  transferring,
  onTransferTargetChange,
  onCloseTransferModal,
  onConfirmTransfer,
  shareModalOpen,
  shareTargetName,
  shareTeamId,
  shareTargetFolderId,
  shareFolderOptions,
  shareTeams,
  sharing,
  onShareTeamChange,
  onShareTargetFolderChange,
  onCloseShareModal,
  onConfirmShare,
}) => {
  return (
    <>
      <Modal
        title={transferMode === 'move' ? '移动到' : '复制到'}
        open={transferModalOpen}
        onCancel={onCloseTransferModal}
        onOk={onConfirmTransfer}
        confirmLoading={transferring}
        okText={transferMode === 'move' ? '移动' : '复制'}
      >
        <p className="grok-muted" style={{ marginBottom: 12 }}>
          {transferMode === 'move'
            ? `将 ${transferCount} 项移动到：`
            : `将 ${transferCount} 个文件复制到：`}
        </p>
        <Select
          style={{ width: '100%' }}
          showSearch
          optionFilterProp="label"
          placeholder="选择目标文件夹"
          value={transferTargetFolderId}
          onChange={onTransferTargetChange}
          options={folderOptions}
        />
      </Modal>

      <Modal
        title="新建文件夹"
        open={folderModalOpen}
        onCancel={onCloseFolderModal}
        onOk={onConfirmCreateFolder}
        confirmLoading={creatingFolder}
        okText="创建"
      >
        <Input
          placeholder="文件夹名称"
          value={newFolderName}
          onChange={(e) => onNewFolderNameChange(e.target.value)}
          onPressEnter={onConfirmCreateFolder}
        />
      </Modal>

      <Modal
        title={`分享到团队：${shareTargetName}`}
        open={shareModalOpen}
        onCancel={onCloseShareModal}
        onOk={onConfirmShare}
        confirmLoading={sharing}
        okText="分享"
      >
        <Space direction="vertical" style={{ width: '100%' }} size="middle">
          <div>
            <div className="grok-muted" style={{ marginBottom: 6 }}>
              目标团队
            </div>
            <Select
              style={{ width: '100%' }}
              placeholder="选择可写入的团队"
              value={shareTeamId}
              onChange={onShareTeamChange}
              options={shareTeams.map((t) => ({ value: t.id, label: t.name }))}
            />
          </div>
          <div>
            <div className="grok-muted" style={{ marginBottom: 6 }}>
              团队内目标文件夹（可选）
            </div>
            <Select
              style={{ width: '100%' }}
              allowClear
              placeholder="默认放入团队根目录"
              value={shareTargetFolderId}
              onChange={onShareTargetFolderChange}
              options={shareFolderOptions}
            />
          </div>
        </Space>
      </Modal>

      <Modal
        title="重命名"
        open={renameModalOpen}
        onCancel={onCloseRenameModal}
        onOk={onConfirmRename}
        confirmLoading={renaming}
        okText="保存"
      >
        <Input
          value={renameValue}
          onChange={(e) => onRenameValueChange(e.target.value)}
          onPressEnter={onConfirmRename}
        />
      </Modal>
    </>
  )
}

export default StorageModals
