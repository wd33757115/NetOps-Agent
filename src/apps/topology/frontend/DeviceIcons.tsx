import React from 'react'

export type DeviceRole =
  | 'router'
  | 'firewall'
  | 'waf'
  | 'lb'
  | 'ips'
  | 'appliance'
  | 'switch'
  | 'endpoint'
  | 'segment'
  | 'cluster'
  | 'candidate'

export interface RoleMeta {
  role: DeviceRole
  label: string
  tier: number
  accent: string
  bg: string
  border: string
}

export const ROLE_META: Record<DeviceRole, RoleMeta> = {
  router: { role: 'router', label: '路由器', tier: 0, accent: '#155ec4', bg: '#ebf3ff', border: '#9dc2f7' },
  firewall: { role: 'firewall', label: '防火墙', tier: 1, accent: '#c94c1a', bg: '#fff1eb', border: '#f5b89e' },
  waf: { role: 'waf', label: 'WAF', tier: 2, accent: '#9333ea', bg: '#f6eeff', border: '#d8b4fe' },
  lb: { role: 'lb', label: '负载均衡', tier: 2, accent: '#0e7490', bg: '#ecfeff', border: '#a5f3fc' },
  ips: { role: 'ips', label: 'IPS / 安全设备', tier: 2, accent: '#b45309', bg: '#fffbeb', border: '#fcd34d' },
  appliance: { role: 'appliance', label: '专用设备', tier: 2, accent: '#4f46e5', bg: '#eef2ff', border: '#c7d2fe' },
  switch: { role: 'switch', label: '交换机', tier: 3, accent: '#0d8268', bg: '#e8f7f3', border: '#9cd9ca' },
  candidate: { role: 'candidate', label: '未采集邻居', tier: 4, accent: '#64748b', bg: '#f1f5f9', border: '#cbd5e1' },
  cluster: { role: 'cluster', label: '设备聚合簇', tier: 4, accent: '#3348b8', bg: '#eef1ff', border: '#b2bef8' },
  endpoint: { role: 'endpoint', label: '终端端点', tier: 5, accent: '#475569', bg: '#f1f5f9', border: '#cbd5e1' },
  segment: { role: 'segment', label: '共享网段', tier: 5, accent: '#6d4bc4', bg: '#f3efff', border: '#cbbaf5' },
}

const MANUAL_ROLE_MAP: Record<string, DeviceRole> = {
  waf: 'waf',
  lb: 'lb',
  ips: 'ips',
  firewall: 'firewall',
  router: 'router',
  switch: 'switch',
  proxy: 'appliance',
  bastion: 'appliance',
  appliance: 'appliance',
  other: 'appliance',
}

export function inferDeviceRole(node: {
  id: string
  name?: string
  model_family?: string
  identity_status?: string
  manual_role?: string
}): DeviceRole {
  if (node.manual_role && MANUAL_ROLE_MAP[node.manual_role]) {
    return MANUAL_ROLE_MAP[node.manual_role]
  }
  if (node.identity_status === 'manual') return 'appliance'
  if (node.identity_status === 'cluster') return 'cluster'
  if (node.identity_status === 'segment') return 'segment'
  if (node.identity_status === 'endpoint' || node.identity_status === 'host' || node.id.includes(':host:')) {
    return 'endpoint'
  }
  if (node.identity_status === 'advertised' || node.identity_status === 'candidate') {
    return 'candidate'
  }
  const text = `${node.model_family || ''} ${node.name || ''}`.toUpperCase()
  if (/(?:^|[\s._-])(USG\w*|FW\w*|ASA\w*|SRX\w*|FGT\w*|FORTIGATE|FIREWALL|PALO|NGFW)(?=$|[\s._-])/.test(text)) return 'firewall'
  if (/(?:^|[\s._-])(AR\d+\w*|NE\d+\w*|ISR\w*|ASR\w*|CSR\w*|MX\d+\w*|CCR\w*|ROUTER|RTR|BR\d+\w*|GW\w*|PE\d*|CR\d*|RR\d*|P\d*)(?=$|[\s._-])/.test(text)) return 'router'
  if (/(?:^|[\s._-])(CE\d+\w*|S\d{3,4}\w*|NEXUS|N9K\w*|N7K\w*|CATALYST|C9\d+\w*|CORE\w*|DIST\w*|ACC\w*|LEAF\w*|SPINE\w*|SW\w*)(?=$|[\s._-])/.test(text)) return 'switch'
  return 'switch'
}

export function DeviceIcon({ role, size = 20 }: { role: DeviceRole; size?: number }) {
  const color = ROLE_META[role].accent
  switch (role) {
    case 'waf':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 3L4.5 6.2v5.4c0 4.6 3.2 8.2 7.5 9.4 4.3-1.2 7.5-4.8 7.5-9.4V6.2L12 3z" stroke={color} strokeWidth="1.8" strokeLinejoin="round" />
          <path d="M8.5 11.2h7M12 7.8v6.8" stroke={color} strokeWidth="1.6" strokeLinecap="round" />
          <circle cx="12" cy="11.2" r="3.4" stroke={color} strokeWidth="1.4" />
        </svg>
      )
    case 'lb':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="5.5" cy="12" r="2.2" stroke={color} strokeWidth="1.7" />
          <circle cx="18.5" cy="6.5" r="2.1" stroke={color} strokeWidth="1.7" />
          <circle cx="18.5" cy="12" r="2.1" stroke={color} strokeWidth="1.7" />
          <circle cx="18.5" cy="17.5" r="2.1" stroke={color} strokeWidth="1.7" />
          <path d="M7.7 12h8.7M7.7 12l4-5.5h4.7M7.7 12l4 5.5h4.7" stroke={color} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )
    case 'ips':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 3L4.5 6.2v5.4c0 4.6 3.2 8.2 7.5 9.4 4.3-1.2 7.5-4.8 7.5-9.4V6.2L12 3z" stroke={color} strokeWidth="1.8" strokeLinejoin="round" />
          <path d="M12 8.2v4.3" stroke={color} strokeWidth="1.8" strokeLinecap="round" />
          <circle cx="12" cy="15.4" r="1.1" fill={color} />
        </svg>
      )
    case 'appliance':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3.5" y="5" width="17" height="14" rx="2.5" stroke={color} strokeWidth="1.8" strokeDasharray="3 2" />
          <circle cx="12" cy="12" r="3.6" stroke={color} strokeWidth="1.5" />
          <path d="M8.5 12h7M12 8.4a5.2 5.2 0 010 7.2M12 8.4a5.2 5.2 0 000 7.2" stroke={color} strokeWidth="1.3" />
        </svg>
      )
    case 'router':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="9.2" stroke={color} strokeWidth="1.8" />
          <path d="M12 5.5v4.2m0 0l-2-2m2 2l2-2" stroke={color} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M12 18.5v-4.2m0 0l-2 2m2-2l2 2" stroke={color} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M5.5 12h4.2m0 0l-2-2m2 2l-2 2" stroke={color} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M18.5 12h-4.2m0 0l2-2m-2 2l2 2" stroke={color} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )
    case 'firewall':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" stroke={color} strokeWidth="1.8" />
          <path d="M3.5 9.5h17M3.5 14.5h17M9.5 4.5v5M14.5 9.5v5M9.5 14.5v5" stroke={color} strokeWidth="1.6" />
        </svg>
      )
    case 'switch':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3" y="5" width="18" height="14" rx="2.5" stroke={color} strokeWidth="1.8" />
          <path d="M7 9.5h10m0 0l-2.3-2.1M17 9.5l-2.3 2.1" stroke={color} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M17 14.5H7m0 0l2.3-2.1M7 14.5l2.3 2.1" stroke={color} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )
    case 'cluster':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3.5" y="4" width="13" height="10" rx="2" stroke={color} strokeWidth="1.7" />
          <path d="M7.5 14v3.5a2 2 0 002 2h9a2 2 0 002-2v-7a2 2 0 00-2-2h-2" stroke={color} strokeWidth="1.7" strokeLinecap="round" />
          <circle cx="8" cy="9" r="1.2" fill={color} />
          <circle cx="12" cy="9" r="1.2" fill={color} />
        </svg>
      )
    case 'segment':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M7.5 17.5h9.2a3.8 3.8 0 00.5-7.55A5.2 5.2 0 007.2 8.7a3.6 3.6 0 00.3 8.8z" stroke={color} strokeWidth="1.8" strokeLinejoin="round" />
        </svg>
      )
    case 'endpoint':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="4" y="4.5" width="16" height="11.5" rx="2" stroke={color} strokeWidth="1.8" />
          <path d="M9 19.5h6M12 16v3.5" stroke={color} strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      )
    default:
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="4" y="4" width="16" height="16" rx="4" stroke={color} strokeWidth="1.7" strokeDasharray="3 2.5" />
          <circle cx="12" cy="12" r="2.2" fill={color} />
        </svg>
      )
  }
}
