// SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
// SPDX-License-Identifier: Apache-2.0

import React, { useEffect, useMemo, useState } from 'react'
import { Button, Drawer, Empty, Input, Modal, Popconfirm, Select, Space, Table, message } from 'antd'
import { DeleteOutlined, PlusOutlined, TeamOutlined, UserAddOutlined } from '@ant-design/icons'
import { useQuery } from 'react-query'
import { GrokChip, GrokRowAction, GrokToolBtn } from '../ui/GrokUi'
import {
  storageApi,
  userAdminApi,
  type ManagedUser,
  type StorageTeam,
  type StorageTeamMember,
} from '../../services/api'

interface StorageTeamDrawerProps {
  open: boolean
  isMobile: boolean
  isAdmin: boolean
  teams: StorageTeam[]
  onClose: () => void
  onTeamsChanged: () => void
  onTeamDeleted: (deletedTeamId: string) => void
}

const StorageTeamDrawer: React.FC<StorageTeamDrawerProps> = ({
  open,
  isMobile,
  isAdmin,
  teams,
  onClose,
  onTeamsChanged,
  onTeamDeleted,
}) => {
  const manageableTeams = useMemo(
    () => (isAdmin ? teams : teams.filter((t) => t.role === 'owner')),
    [isAdmin, teams]
  )

  const [adminTeamId, setAdminTeamId] = useState<string | undefined>()
  const [createTeamOpen, setCreateTeamOpen] = useState(false)
  const [creatingTeam, setCreatingTeam] = useState(false)
  const [newTeamName, setNewTeamName] = useState('')
  const [newTeamDesc, setNewTeamDesc] = useState('')
  const [addMemberUserId, setAddMemberUserId] = useState<string | undefined>()
  const [addMemberRole, setAddMemberRole] = useState('member')
  const [addingMember, setAddingMember] = useState(false)

  useEffect(() => {
    if (!manageableTeams.length) {
      setAdminTeamId(undefined)
      return
    }
    if (!adminTeamId || !manageableTeams.some((t) => t.id === adminTeamId)) {
      setAdminTeamId(manageableTeams[0].id)
    }
  }, [manageableTeams, adminTeamId])

  const { data: allUsers = [] } = useQuery('storage-all-users', userAdminApi.list, {
    enabled: isAdmin && open,
    refetchOnWindowFocus: false,
  })

  const { data: teamMembers = [], refetch: refetchMembers } = useQuery<StorageTeamMember[]>(
    ['storage-team-members', adminTeamId],
    () => storageApi.listTeamMembers(adminTeamId!),
    { enabled: open && !!adminTeamId, refetchOnWindowFocus: false }
  )

  const selectedTeam = useMemo(
    () => manageableTeams.find((t) => t.id === adminTeamId),
    [manageableTeams, adminTeamId]
  )

  const canManageSelectedMembers = isAdmin || selectedTeam?.role === 'owner'

  const userNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const u of allUsers) {
      map.set(String(u.id), u.username)
    }
    return map
  }, [allUsers])

  const existingMemberIds = useMemo(
    () => new Set(teamMembers.map((m) => m.user_id)),
    [teamMembers]
  )

  const handleCreateTeam = async () => {
    const name = newTeamName.trim()
    if (!name) {
      message.warning('请输入团队名称')
      return
    }
    setCreatingTeam(true)
    try {
      const created = await storageApi.createTeam({
        name,
        description: newTeamDesc.trim() || undefined,
      })
      message.success('团队已创建')
      setNewTeamName('')
      setNewTeamDesc('')
      setCreateTeamOpen(false)
      setAdminTeamId(created.id)
      onTeamsChanged()
    } catch (e: unknown) {
      message.error((e as Error).message || '创建团队失败')
    } finally {
      setCreatingTeam(false)
    }
  }

  const handleAddMember = async () => {
    if (!adminTeamId) return
    const uid = (addMemberUserId || '').trim()
    if (!uid) {
      message.warning('请选择或输入用户 ID')
      return
    }
    setAddingMember(true)
    try {
      await storageApi.addTeamMember(adminTeamId, { user_id: uid, role: addMemberRole })
      message.success('成员已添加')
      setAddMemberUserId(undefined)
      refetchMembers()
      onTeamsChanged()
    } catch (e: unknown) {
      message.error((e as Error).message || '添加成员失败')
    } finally {
      setAddingMember(false)
    }
  }

  const handleRoleChange = async (userId: string, role: string) => {
    if (!adminTeamId) return
    try {
      await storageApi.updateTeamMemberRole(adminTeamId, userId, role)
      message.success('权限已更新')
      refetchMembers()
    } catch (e: unknown) {
      message.error((e as Error).message || '更新权限失败')
    }
  }

  const handleRemoveMember = async (userId: string) => {
    if (!adminTeamId) return
    try {
      await storageApi.removeTeamMember(adminTeamId, userId)
      message.success('已移除')
      refetchMembers()
      onTeamsChanged()
    } catch (e: unknown) {
      message.error((e as Error).message || '移除成员失败')
    }
  }

  const handleDeleteTeam = async () => {
    if (!adminTeamId) return
    const deletingId = adminTeamId
    try {
      await storageApi.deleteTeam(deletingId)
      message.success('团队已删除')
      setAdminTeamId(undefined)
      onTeamDeleted(deletingId)
      onTeamsChanged()
    } catch (e: unknown) {
      message.error((e as Error).message || '删除团队失败')
    }
  }

  const memberColumns = [
    {
      title: '成员',
      dataIndex: 'user_id',
      key: 'user_id',
      render: (uid: string) => (
        <div>
          <div>{userNameById.get(uid) || uid}</div>
          <div className="grok-muted" style={{ fontSize: 12 }}>
            ID {uid}
          </div>
        </div>
      ),
    },
    {
      title: '权限',
      dataIndex: 'role',
      key: 'role',
      width: 140,
      render: (role: string, row: StorageTeamMember) => (
        <Select
          size="small"
          value={role}
          disabled={!canManageSelectedMembers}
          style={{ width: 120 }}
          onChange={(v) => void handleRoleChange(row.user_id, v)}
          options={[
            { value: 'owner', label: '所有者' },
            { value: 'member', label: '成员' },
            { value: 'viewer', label: '只读' },
          ]}
        />
      ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 88,
      render: (_: unknown, row: StorageTeamMember) =>
        canManageSelectedMembers ? (
          <Popconfirm title="确认移除该成员？" onConfirm={() => void handleRemoveMember(row.user_id)}>
            <GrokRowAction danger icon={<DeleteOutlined />}>
              移除
            </GrokRowAction>
          </Popconfirm>
        ) : null,
    },
  ]

  return (
    <>
      <Drawer
        title="团队管理"
        width={isMobile ? '100%' : 720}
        open={open}
        onClose={onClose}
        className="grok-team-drawer"
        destroyOnClose
      >
        <div className="grok-team-drawer-layout">
          <aside className="grok-team-list">
            <div className="grok-team-list-head">
              <h3>团队列表</h3>
              {isAdmin && (
                <Button type="primary" size="small" icon={<PlusOutlined />} onClick={() => setCreateTeamOpen(true)}>
                  新建
                </Button>
              )}
            </div>
            <div className="grok-team-list-body">
              {manageableTeams.length === 0 ? (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无可管理团队" />
              ) : (
                manageableTeams.map((team: StorageTeam) => (
                  <button
                    key={team.id}
                    type="button"
                    className={`grok-team-card${adminTeamId === team.id ? ' is-active' : ''}`}
                    onClick={() => setAdminTeamId(team.id)}
                  >
                    <div className="grok-team-card-name">{team.name}</div>
                    <div className="grok-team-card-meta">
                      {team.member_count} 名成员
                      {team.description ? ` · ${team.description}` : ''}
                    </div>
                  </button>
                ))
              )}
            </div>
          </aside>

          <div className="grok-team-detail">
            {!adminTeamId || !selectedTeam ? (
              <div className="grok-team-empty">
                <TeamOutlined style={{ fontSize: 28, color: '#cbd5e1' }} />
                <p>请从左侧选择一个团队，管理成员与权限</p>
              </div>
            ) : (
              <>
                <div className="grok-team-detail-head">
                  <h2>{selectedTeam.name}</h2>
                  {selectedTeam.description && (
                    <p className="grok-team-detail-desc">{selectedTeam.description}</p>
                  )}
                  <div className="grok-team-detail-actions">
                    <GrokChip>{selectedTeam.member_count} 名成员</GrokChip>
                    {isAdmin && (
                      <Popconfirm
                        title="确认删除该团队？"
                        description="删除后团队共享空间将不再可访问"
                        onConfirm={() => void handleDeleteTeam()}
                      >
                        <GrokToolBtn className="is-danger" icon={<DeleteOutlined />}>
                          删除团队
                        </GrokToolBtn>
                      </Popconfirm>
                    )}
                  </div>
                </div>

                <div className="grok-team-detail-body">
                  <div className="grok-panel-head">
                    <h3 className="grok-panel-title">成员与权限</h3>
                  </div>

                  {canManageSelectedMembers && (
                    <div className="grok-team-add-row">
                      <UserAddOutlined style={{ color: '#94a3b8' }} />
                      {isAdmin ? (
                        <Select
                          style={{ minWidth: 180, flex: 1 }}
                          placeholder="选择用户"
                          value={addMemberUserId}
                          onChange={setAddMemberUserId}
                          showSearch
                          optionFilterProp="label"
                          options={(allUsers as ManagedUser[])
                            .filter((u) => !existingMemberIds.has(String(u.id)))
                            .map((u) => ({ value: String(u.id), label: `${u.username} (#${u.id})` }))}
                        />
                      ) : (
                        <Input
                          style={{ minWidth: 180, flex: 1 }}
                          placeholder="输入用户 ID"
                          value={addMemberUserId || ''}
                          onChange={(e) => setAddMemberUserId(e.target.value)}
                        />
                      )}
                      <Select
                        style={{ width: 110 }}
                        value={addMemberRole}
                        onChange={setAddMemberRole}
                        options={[
                          { value: 'owner', label: '所有者' },
                          { value: 'member', label: '成员' },
                          { value: 'viewer', label: '只读' },
                        ]}
                      />
                      <Button
                        type="primary"
                        icon={<PlusOutlined />}
                        loading={addingMember}
                        onClick={() => void handleAddMember()}
                      >
                        添加
                      </Button>
                    </div>
                  )}

                  <section className="grok-panel grok-panel-flush">
                    <Table
                      className="grok-table"
                      size="small"
                      rowKey="id"
                      columns={memberColumns}
                      dataSource={teamMembers}
                      pagination={false}
                      locale={{ emptyText: '暂无成员，请添加用户' }}
                    />
                  </section>
                </div>
              </>
            )}
          </div>
        </div>
      </Drawer>

      <Modal
        title="新建团队"
        open={createTeamOpen}
        onCancel={() => setCreateTeamOpen(false)}
        onOk={() => void handleCreateTeam()}
        confirmLoading={creatingTeam}
        okText="创建"
      >
        <Space direction="vertical" style={{ width: '100%' }} size="middle">
          <Input
            placeholder="团队名称"
            value={newTeamName}
            onChange={(e) => setNewTeamName(e.target.value)}
            onPressEnter={() => void handleCreateTeam()}
          />
          <Input.TextArea
            placeholder="团队描述（可选）"
            value={newTeamDesc}
            onChange={(e) => setNewTeamDesc(e.target.value)}
            rows={3}
          />
        </Space>
      </Modal>
    </>
  )
}

export default StorageTeamDrawer
