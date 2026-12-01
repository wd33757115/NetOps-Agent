import React, { useEffect, useMemo, useState } from 'react'
import { Alert, AutoComplete, Button, Divider, Drawer, Form, Input, InputNumber, Radio, Select, Space, message } from 'antd'
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons'
import { api } from '@netops/config/api'

export interface ManualConnectionItem {
  local_port: string
  peer_address: string
  peer_port?: string | null
  vlan?: number | null
}

export interface ManualVipItem {
  vip: string
  protocol: 'tcp' | 'udp' | 'any' | 'http' | 'https'
  port?: number | null
  backends: string[]
  note?: string | null
}

export interface ManualNodeRecord {
  id: string
  network_id: string
  name: string
  role: string
  vendor?: string | null
  model?: string | null
  access_mode: 'web_only' | 'no_collection' | 'opaque'
  deploy_mode: 'attached' | 'inline'
  management_ip?: string | null
  mgmt_url?: string | null
  addresses: string[]
  vips: ManualVipItem[]
  connections: ManualConnectionItem[]
  notes?: string | null
  created_at?: string | null
  updated_at?: string | null
}

export interface PeerDeviceOption {
  address: string
  name: string
  ports: string[]
}

const ROLE_OPTIONS = [
  { value: 'waf', label: 'WAF（Web 应用防火墙）' },
  { value: 'lb', label: '负载均衡（F5 / AD / SLB 等）' },
  { value: 'ips', label: 'IPS / 入侵防御' },
  { value: 'firewall', label: '防火墙（无采集能力）' },
  { value: 'proxy', label: '反向代理 / API 网关' },
  { value: 'bastion', label: '堡垒机 / SSL VPN' },
  { value: 'appliance', label: '其他专用安全/网络设备' },
  { value: 'router', label: '路由器（非采集）' },
  { value: 'switch', label: '交换机（非采集）' },
  { value: 'other', label: '其他设备' },
]

const ACCESS_OPTIONS = [
  { value: 'web_only', label: '仅 Web 界面管理（无 SSH/NETCONF）' },
  { value: 'no_collection', label: '暂未开通采集权限 / 接口' },
  { value: 'opaque', label: '第三方 / 黑盒托管设备' },
]

function parseError(err: unknown): string {
  const e = err as { response?: { data?: { detail?: unknown } }; message?: string }
  const detail = e?.response?.data?.detail
  if (typeof detail === 'string' && detail) return detail
  if (Array.isArray(detail) && detail.length > 0) {
    return detail.map(item => (typeof item === 'object' && item && 'msg' in item ? String((item as { msg: unknown }).msg) : String(item))).join('；')
  }
  return err instanceof Error ? err.message : '保存人工节点失败'
}

export default function ManualNodeDrawer({
  open,
  networkId,
  editing,
  preset,
  peerDevices,
  onClose,
  onSaved,
}: {
  open: boolean
  networkId?: string
  editing?: ManualNodeRecord | null
  preset?: Partial<ManualNodeRecord> | null
  peerDevices: PeerDeviceOption[]
  onClose: () => void
  onSaved: () => void
}) {
  const [form] = Form.useForm()
  const [saving, setSaving] = useState(false)
  const deployMode = Form.useWatch('deploy_mode', form)
  const watchedConnections = Form.useWatch('connections', form) as { peer_address?: string }[] | undefined

  const portsByPeer = useMemo(
    () => new Map(peerDevices.map(d => [d.address, d.ports])),
    [peerDevices],
  )

  useEffect(() => {
    if (!open) return
    const src = editing || preset
    if (src) {
      form.setFieldsValue({
        name: src.name || '',
        role: src.role || 'waf',
        vendor: src.vendor || '',
        model: src.model || '',
        access_mode: src.access_mode || 'web_only',
        deploy_mode: src.deploy_mode || 'attached',
        management_ip: src.management_ip || '',
        mgmt_url: src.mgmt_url || '',
        addresses_text: (src.addresses || []).join(', '),
        connections: (src.connections || []).map(c => ({
          local_port: c.local_port || 'eth0',
          peer_address: c.peer_address || '',
          peer_port: c.peer_port || '',
          vlan: c.vlan ?? undefined,
        })),
        vips: (src.vips || []).map(v => ({
          vip: v.vip,
          protocol: v.protocol || 'tcp',
          port: v.port ?? undefined,
          backends_text: (v.backends || []).join(', '),
          note: v.note || '',
        })),
        notes: src.notes || '',
      })
    } else {
      form.resetFields()
      form.setFieldsValue({
        role: 'waf',
        access_mode: 'web_only',
        deploy_mode: 'attached',
        connections: [{ local_port: 'eth0', peer_address: peerDevices[0]?.address || '', peer_port: '' }],
        vips: [],
      })
    }
  }, [open, editing, preset, form, peerDevices])

  const submit = async () => {
    if (!networkId) return
    try {
      const values = await form.validateFields()
      setSaving(true)
      const addresses = String(values.addresses_text || '')
        .split(/[\s,;，；]+/)
        .map((s: string) => s.trim())
        .filter(Boolean)
      const connections = (values.connections || [])
        .filter((c: { peer_address?: string }) => c && c.peer_address && c.peer_address.trim())
        .map((c: { local_port?: string; peer_address: string; peer_port?: string; vlan?: number }) => ({
          local_port: (c.local_port || 'eth0').trim(),
          peer_address: c.peer_address.trim(),
          peer_port: c.peer_port?.trim() || null,
          vlan: c.vlan ?? null,
        }))
      const vips = (values.vips || [])
        .filter((v: { vip?: string }) => v && v.vip && v.vip.trim())
        .map((v: { vip: string; protocol?: string; port?: number; backends_text?: string; note?: string }) => ({
          vip: v.vip.trim(),
          protocol: v.protocol || 'tcp',
          port: v.port ?? null,
          backends: String(v.backends_text || '')
            .split(/[\s,;，；]+/)
            .map((s: string) => s.trim())
            .filter(Boolean),
          note: v.note?.trim() || null,
        }))
      const payload = {
        name: values.name.trim(),
        role: values.role,
        vendor: values.vendor?.trim() || null,
        model: values.model?.trim() || null,
        access_mode: values.access_mode,
        deploy_mode: values.deploy_mode,
        management_ip: values.management_ip?.trim() || null,
        mgmt_url: values.mgmt_url?.trim() || null,
        addresses,
        vips,
        connections,
        notes: values.notes?.trim() || null,
      }
      if (editing) {
        await api.put(`/apps/topology/networks/${networkId}/manual-nodes/${editing.id}`, payload)
        message.success(`已更新人工节点「${payload.name}」`)
      } else {
        await api.post(`/apps/topology/networks/${networkId}/manual-nodes`, payload)
        message.success(`已登记人工节点「${payload.name}」并同步叠加到拓扑`)
      }
      onSaved()
      onClose()
    } catch (err) {
      if (err && typeof err === 'object' && 'errorFields' in err) return
      message.error(parseError(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Drawer
      title={editing ? `编辑人工节点 · ${editing.name}` : '人工登记非采集节点（WAF / 负载均衡等）'}
      open={open}
      onClose={onClose}
      width={620}
      destroyOnClose
      footer={
        <Space style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <Button onClick={onClose}>取消</Button>
          <Button type="primary" loading={saving} onClick={() => void submit()}>
            {editing ? '保存修改' : '登记并叠加到拓扑'}
          </Button>
        </Space>
      }
    >
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 16 }}
        message="人工节点保存在当前网络下，后续重新发现不会丢失；路径推导和 AI 排障遇到它时会如实提示需登录 Web 核查，绝不会冒充实采证据。"
      />

      <Form form={form} layout="vertical" size="middle">
        <div className="tp-manual-grid">
          <Form.Item name="name" label="设备名称" rules={[{ required: true, message: '请填写设备名称' }]}>
            <Input placeholder="如：生产 WAF-01 / F5-核心负载" />
          </Form.Item>
          <Form.Item name="role" label="设备角色" rules={[{ required: true }]}>
            <Select options={ROLE_OPTIONS} />
          </Form.Item>
        </div>

        <Form.Item name="deploy_mode" label="部署接入形态" rules={[{ required: true }]}>
          <Radio.Group optionType="button" buttonStyle="solid">
            <Radio.Button value="attached">旁挂 / 路由接入</Radio.Button>
            <Radio.Button value="inline">透明串接 / 网桥透传</Radio.Button>
          </Radio.Group>
        </Form.Item>

        {deployMode === 'inline' && (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 14 }}
            message="透明串接模式：请填写 2 条连接（分别指向链路上游和下游设备）。画布会自动将该设备插入两台设备之间，路径推导经过此链路时会自动挂出“经过透明串接人工设备”告警。"
          />
        )}

        <div className="tp-manual-grid">
          <Form.Item name="access_mode" label="无法采集原因">
            <Select options={ACCESS_OPTIONS} />
          </Form.Item>
          <Form.Item name="management_ip" label="管理 IP（可选）">
            <Input placeholder="如：192.168.79.50" />
          </Form.Item>
        </div>

        <div className="tp-manual-grid">
          <Form.Item name="vendor" label="厂商（可选）">
            <Input placeholder="如：长亭 / F5 / 深信服 / 山石" />
          </Form.Item>
          <Form.Item name="model" label="型号（可选）">
            <Input placeholder="如：SafeLine / BIG-IP i5800" />
          </Form.Item>
        </div>

        <Form.Item
          name="mgmt_url"
          label="Web 管理控制台链接（可选）"
          extra="排障时会在路径卡片和节点详情里显示为可点击链接，AI 也会引用提示人工登录核查"
        >
          <Input placeholder="https://192.168.79.50:9443" />
        </Form.Item>

        <Divider orientation="left" plain style={{ margin: '12px 0' }}>接入拓扑连接</Divider>
        <Form.List name="connections">
          {(fields, { add, remove }) => (
            <>
              {fields.map(({ key, name, ...rest }, idx) => {
                const selectedPeer = watchedConnections?.[idx]?.peer_address
                const peerPorts = (selectedPeer ? portsByPeer.get(selectedPeer) : undefined) || []
                return (
                  <div key={key} className="tp-manual-row-card">
                    <div className="tp-manual-conn-grid">
                      <Form.Item {...rest} name={[name, 'local_port']} label="本端端口" rules={[{ required: true, message: '必填' }]}>
                        <Input placeholder={idx === 0 ? 'eth0 / in' : 'eth1 / out'} />
                      </Form.Item>
                      <Form.Item {...rest} name={[name, 'peer_address']} label="对端设备 IP" rules={[{ required: true, message: '请选择或填写' }]}>
                        <AutoComplete
                          placeholder="选择或输入已采集设备 IP"
                          options={peerDevices.map(d => ({
                            value: d.address,
                            label: `${d.name} (${d.address})`,
                          }))}
                          filterOption={(input, opt) =>
                            String(opt?.label || '').toLowerCase().includes(input.toLowerCase()) ||
                            String(opt?.value || '').toLowerCase().includes(input.toLowerCase())
                          }
                        />
                      </Form.Item>
                      <Form.Item {...rest} name={[name, 'peer_port']} label="对端端口（可选）">
                        <AutoComplete
                          placeholder="如 GE1/0/1"
                          options={peerPorts.map(p => ({ value: p, label: p }))}
                          filterOption={(input, opt) =>
                            String(opt?.value || '').toLowerCase().includes(input.toLowerCase())
                          }
                        />
                      </Form.Item>
                      <Form.Item {...rest} name={[name, 'vlan']} label="VLAN">
                        <InputNumber min={1} max={4094} placeholder="可选" style={{ width: '100%' }} />
                      </Form.Item>
                      <Button
                        type="text"
                        danger
                        icon={<DeleteOutlined />}
                        style={{ marginTop: 30 }}
                        onClick={() => remove(name)}
                        aria-label="删除连接"
                      />
                    </div>
                  </div>
                )
              })}
              <Button
                type="dashed"
                block
                icon={<PlusOutlined />}
                onClick={() => add({ local_port: `eth${fields.length}`, peer_address: '', peer_port: '' })}
                style={{ marginBottom: 12 }}
              >
                添加一条对端连接
              </Button>
            </>
          )}
        </Form.List>

        <Divider orientation="left" plain style={{ margin: '12px 0' }}>业务地址与 VIP 映射（可选，用于负载均衡 / 代理）</Divider>
        <Form.Item
          name="addresses_text"
          label="业务接口 / 转发下一跳 IP（可选）"
          extra="多个 IP 用逗号、空格或换行分隔；路径下一跳或端点定位命中这些 IP 时会自动识别为此设备"
        >
          <Input placeholder="如：10.1.20.50, 10.1.10.50" />
        </Form.Item>

        <Form.List name="vips">
          {(fields, { add, remove }) => (
            <>
              {fields.map(({ key, name, ...rest }) => (
                <div key={key} className="tp-manual-row-card">
                  <div className="tp-manual-vip-grid">
                    <Form.Item {...rest} name={[name, 'vip']} label="VIP 地址" rules={[{ required: true, message: '必填' }]}>
                      <Input placeholder="10.1.20.100" />
                    </Form.Item>
                    <Form.Item {...rest} name={[name, 'protocol']} label="协议">
                      <Select options={['tcp', 'udp', 'http', 'https', 'any'].map(v => ({ value: v, label: v.toUpperCase() }))} />
                    </Form.Item>
                    <Form.Item {...rest} name={[name, 'port']} label="端口">
                      <InputNumber min={1} max={65535} placeholder="443" style={{ width: '100%' }} />
                    </Form.Item>
                    <Button
                      type="text"
                      danger
                      icon={<DeleteOutlined />}
                      style={{ marginTop: 30 }}
                      onClick={() => remove(name)}
                      aria-label="删除 VIP"
                    />
                  </div>
                  <div className="tp-manual-grid">
                    <Form.Item {...rest} name={[name, 'backends_text']} label="后端服务器 IP（逗号分隔）">
                      <Input placeholder="10.1.20.10, 10.1.20.11" />
                    </Form.Item>
                    <Form.Item {...rest} name={[name, 'note']} label="业务说明">
                      <Input placeholder="如：官网 HTTPS 入口" />
                    </Form.Item>
                  </div>
                </div>
              ))}
              <Button
                type="dashed"
                block
                icon={<PlusOutlined />}
                onClick={() => add({ vip: '', protocol: 'https', port: 443, backends_text: '', note: '' })}
                style={{ marginBottom: 14 }}
              >
                添加一条 VIP / 虚拟服务映射
              </Button>
            </>
          )}
        </Form.List>

        <Form.Item name="notes" label="运维备注（可选）">
          <Input.TextArea rows={3} placeholder="如：由安全团队维护，拦截日志查看 Web 控制台 → 攻击事件" />
        </Form.Item>
      </Form>
    </Drawer>
  )
}
