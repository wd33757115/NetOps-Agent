// SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
// SPDX-License-Identifier: Apache-2.0

import React, { useEffect, useMemo, useRef, useState } from 'react'
import { DesktopOutlined } from '@ant-design/icons'
import { api } from '../config/api'
import './DeviceQuickPicker.css'

export interface SavedDeviceItem {
  id: string
  name: string
  host: string
  port?: number
}

let cachedSessions: Promise<SavedDeviceItem[]> | null = null
const loadSessions = () =>
  (cachedSessions ??= api
    .get<SavedDeviceItem[]>('/apps/device-access/sessions')
    .then(({ data }) => (Array.isArray(data) ? data : []))
    .catch(err => {
      cachedSessions = null
      throw err
    }))

/** 快捷选择已保存的设备会话并插入到输入框（如 `AR-1 (192.168.79.11)`）。 */
export default function DeviceQuickPicker({
  onPick,
  disabled,
}: {
  onPick: (device: SavedDeviceItem) => void
  disabled?: boolean
}) {
  const [devices, setDevices] = useState<SavedDeviceItem[]>([])
  const [open, setOpen] = useState(false)
  const [filter, setFilter] = useState('')
  const box = useRef<HTMLDivElement>(null)

  useEffect(() => {
    void loadSessions()
      .then(setDevices)
      .catch(() => undefined)
  }, [])

  useEffect(() => {
    if (!open) return
    const close = (event: MouseEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent ? event.key === 'Escape' : !box.current?.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', close)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', close)
    }
  }, [open])

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase()
    if (!q) return devices
    return devices.filter(
      d => d.name.toLowerCase().includes(q) || d.host.toLowerCase().includes(q),
    )
  }, [devices, filter])

  if (!devices.length) return null

  return (
    <div className="device-picker" ref={box}>
      <button
        type="button"
        className="device-picker-toggle"
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        title="快捷插入已配置的设备名称与管理 IP"
        aria-label="插入设备"
        onClick={() => {
          setFilter('')
          setOpen(prev => !prev)
        }}
      >
        <DesktopOutlined aria-hidden="true" />
        <span className="device-picker-label">设备</span>
      </button>

      {open && (
        <div className="device-picker-panel" role="dialog" aria-label="选择设备">
          <div className="device-picker-head">
            <span className="device-picker-heading">快捷插入设备</span>
            <span className="device-picker-count">{devices.length} 台</span>
          </div>
          {devices.length > 5 && (
            <input
              type="text"
              className="device-picker-search"
              placeholder="筛选设备名或 IP…"
              value={filter}
              onChange={e => setFilter(e.target.value)}
              autoFocus
            />
          )}
          <ul>
            {filtered.map(device => (
              <li key={device.id}>
                <button
                  type="button"
                  onClick={() => {
                    onPick(device)
                    setOpen(false)
                  }}
                >
                  <span className="device-picker-name">{device.name}</span>
                  <code className="device-picker-ip">{device.host}</code>
                </button>
              </li>
            ))}
            {filtered.length === 0 && (
              <li className="device-picker-empty">未匹配到设备</li>
            )}
          </ul>
          <p className="device-picker-note">点击后自动插入「设备名 (管理 IP)」，方便直接发起多设备核查。</p>
        </div>
      )}
    </div>
  )
}
