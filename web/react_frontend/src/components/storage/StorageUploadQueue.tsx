// SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
// SPDX-License-Identifier: Apache-2.0

import React from 'react'
import { Button, Progress } from 'antd'
import {
  CheckCircleFilled,
  CloseCircleFilled,
  CloseOutlined,
  CloudUploadOutlined,
  LoadingOutlined,
} from '@ant-design/icons'
import { formatStorageSize } from '../../utils/storageTree'

export type UploadTaskStatus = 'queued' | 'uploading' | 'done' | 'error'

export interface UploadTaskItem {
  id: string
  filename: string
  size: number
  percent: number
  status: UploadTaskStatus
  error?: string
}

interface StorageUploadQueueProps {
  tasks: UploadTaskItem[]
  onClearFinished: () => void
}

const StorageUploadQueue: React.FC<StorageUploadQueueProps> = ({ tasks, onClearFinished }) => {
  if (tasks.length === 0) return null

  const activeCount = tasks.filter((t) => t.status === 'queued' || t.status === 'uploading').length
  const doneCount = tasks.filter((t) => t.status === 'done').length
  const errorCount = tasks.filter((t) => t.status === 'error').length

  return (
    <div className="storage-upload-queue" role="status" aria-live="polite">
      <div className="storage-upload-queue-head">
        <div className="storage-upload-queue-title">
          <CloudUploadOutlined />
          <span>
            {activeCount > 0
              ? `正在上传 ${activeCount} 个文件`
              : errorCount > 0
                ? `上传完成（成功 ${doneCount}，失败 ${errorCount}）`
                : `已完成 ${doneCount} 个上传`}
          </span>
        </div>
        {activeCount === 0 && (
          <Button
            type="text"
            size="small"
            icon={<CloseOutlined />}
            onClick={onClearFinished}
            aria-label="关闭上传队列"
          />
        )}
      </div>
      <div className="storage-upload-queue-list">
        {tasks.map((task) => (
          <div key={task.id} className="storage-upload-queue-item">
            <div className="storage-upload-queue-row">
              <span className="storage-upload-queue-name" title={task.filename}>
                {task.filename}
              </span>
              <span className="storage-upload-queue-meta">
                {formatStorageSize(task.size)}
                {task.status === 'done' && <CheckCircleFilled style={{ color: '#16a34a', marginLeft: 6 }} />}
                {task.status === 'error' && <CloseCircleFilled style={{ color: '#dc2626', marginLeft: 6 }} />}
                {(task.status === 'uploading' || task.status === 'queued') && (
                  <LoadingOutlined style={{ color: '#2563eb', marginLeft: 6 }} />
                )}
              </span>
            </div>
            {(task.status === 'uploading' || task.status === 'queued') && (
              <Progress percent={task.percent} size="small" showInfo={false} style={{ margin: '2px 0 0' }} />
            )}
            {task.status === 'error' && task.error && (
              <div className="storage-upload-queue-error">{task.error}</div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

export default StorageUploadQueue
