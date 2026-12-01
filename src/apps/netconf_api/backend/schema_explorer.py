"""Digital-twin standard table catalog, NETCONF module classifier, and YANG schema explorer.

Gives network operators full visibility into:
1. What standard tables & fields the digital twin consumes (STANDARD_CATALOG);
2. Which domain each device-announced hello YANG module belongs to (classify_module);
3. What containers, lists, keys, leaves, enums, and ready-to-use NETCONF subtree paths
   a downloaded YANG module exposes (parse_yang_schema).
"""

from __future__ import annotations

import re
from typing import Any

from .standard import CONVERTERS

DOMAINS: tuple[dict[str, str], ...] = (
    {"key": "platform", "label": "硬件与系统信息"},
    {"key": "interfaces", "label": "接口与 IP"},
    {"key": "routing", "label": "路由与 OSPF"},
    {"key": "l2", "label": "二层与聚合"},
    {"key": "lldp", "label": "LLDP 邻接"},
    {"key": "nat", "label": "NAT 转换"},
    {"key": "acl", "label": "ACL 过滤"},
    {"key": "security", "label": "防火墙安全策略"},
    {"key": "pbr", "label": "策略路由 PBR"},
)

STANDARD_CATALOG: tuple[dict[str, Any], ...] = (
    {
        "table": "platform-component",
        "title": "设备厂商 / 型号 / 版本",
        "domain": "platform",
        "rfc": "RFC 8348",
        "required": False,
        "description": "当设备未在 ietf-hardware / openconfig-platform 提供整机信息时，从厂商私有系统/硬件模块补采厂商、型号、软件版本与序列号。",
        "fields": [
            {"name": "name", "label": "组件/主机名", "required": True, "example": "CE-1 / chassis"},
            {"name": "class", "label": "组件类型", "required": False, "example": "chassis"},
            {"name": "mfg-name", "label": "厂商名", "required": False, "example": "Huawei"},
            {"name": "model-name", "label": "设备型号", "required": False, "example": "CE6800 / USG6306F"},
            {"name": "software-rev", "label": "软件版本", "required": False, "example": "YunShan OS V300R025C10SPC500"},
            {"name": "hardware-rev", "label": "硬件型号/版本", "required": False, "example": "USG6306F"},
            {"name": "serial-number", "label": "序列号 / ESN", "required": False, "example": "210235..."},
        ],
    },
    {
        "table": "interface",
        "title": "物理与逻辑接口",
        "domain": "interfaces",
        "rfc": "RFC 8343",
        "required": True,
        "description": "设备所有接口名称、状态、管理开关、所属 VRF 及子接口父口/VLAN。",
        "fields": [
            {"name": "name", "label": "接口名", "required": True, "example": "GE0/0/0"},
            {"name": "type", "label": "接口类型（新厂商推荐）", "required": False, "example": "ethernet / lag / vlanif / loopback / tunnel"},
            {"name": "enabled", "label": "管理开关", "required": False, "example": "true / false"},
            {"name": "oper-status", "label": "运行状态", "required": False, "example": "up / down"},
            {"name": "network-instance", "label": "所属 VRF", "required": False, "example": "default"},
            {"name": "description", "label": "接口描述", "required": False, "example": "to-USG"},
            {"name": "if-index", "label": "接口索引", "required": False, "example": "1"},
            {"name": "parent-interface", "label": "子接口父口", "required": False, "example": "Eth-Trunk1"},
            {"name": "outer-vlan-id", "label": "子接口外层 VLAN", "required": False, "example": "10"},
        ],
    },
    {
        "table": "ipv4-address",
        "title": "IPv4 接口地址",
        "domain": "interfaces",
        "rfc": "RFC 8344",
        "required": True,
        "description": "三层接口配置的 IPv4 地址与掩码长度，用于网段归属、网关定位与路径起终点解析。",
        "fields": [
            {"name": "interface", "label": "接口名", "required": True, "example": "GE0/0/0"},
            {"name": "ip", "label": "IPv4 地址", "required": True, "example": "10.0.12.2"},
            {"name": "prefix-length", "label": "前缀长度", "required": True, "example": "30"},
            {"name": "origin", "label": "地址来源", "required": False, "example": "static / dhcp / other"},
        ],
    },
    {
        "table": "ipv4-neighbor",
        "title": "ARP 邻居表",
        "domain": "interfaces",
        "rfc": "RFC 8344",
        "required": True,
        "description": "IPv4 到 MAC 的 ARP 映射，用于端点定位与终点可达性确认。",
        "fields": [
            {"name": "interface", "label": "出接口", "required": True, "example": "Eth-Trunk1.10"},
            {"name": "ip", "label": "邻居 IP", "required": True, "example": "10.1.10.10"},
            {"name": "link-layer-address", "label": "MAC 地址", "required": True, "example": "00:11:22:33:44:55"},
            {"name": "origin", "label": "学习方式", "required": False, "example": "dynamic / static"},
        ],
    },
    {
        "table": "route",
        "title": "IPv4 路由表 (RIB)",
        "domain": "routing",
        "rfc": "RFC 8349",
        "required": True,
        "description": "按 VRF 组织的最长前缀路由条目，决定转发路径逐跳选路。",
        "fields": [
            {"name": "network-instance", "label": "VRF 实例", "required": False, "example": "default"},
            {"name": "destination-prefix", "label": "目的网段", "required": True, "example": "10.1.20.0/24"},
            {"name": "protocol", "label": "路由协议", "required": False, "example": "direct / static / ospf / bgp"},
            {"name": "next-hop-address", "label": "下一跳 IP", "required": False, "example": "10.0.12.1"},
            {"name": "outgoing-interface", "label": "出接口", "required": False, "example": "GE0/0/0"},
            {"name": "preference", "label": "管理距离/优先级", "required": False, "example": "10"},
            {"name": "metric", "label": "度量值", "required": False, "example": "1"},
            {"name": "active", "label": "是否活跃路由", "required": False, "example": "true"},
            {"name": "special-next-hop", "label": "特殊下一跳", "required": False, "example": "blackhole / receive"},
        ],
    },
    {
        "table": "ospf-instance",
        "title": "OSPF 进程",
        "domain": "routing",
        "rfc": "RFC 9129",
        "required": False,
        "description": "OSPF 路由进程、所属 VRF 及 Router-ID。",
        "fields": [
            {"name": "name", "label": "进程号/名称", "required": True, "example": "1"},
            {"name": "network-instance", "label": "所属 VRF", "required": False, "example": "default"},
            {"name": "router-id", "label": "Router-ID", "required": False, "example": "10.255.0.2"},
        ],
    },
    {
        "table": "ospf-area",
        "title": "OSPF 区域",
        "domain": "routing",
        "rfc": "RFC 9129",
        "required": False,
        "description": "OSPF 进程下的区域清单与类型。",
        "fields": [
            {"name": "instance", "label": "进程号", "required": True, "example": "1"},
            {"name": "area-id", "label": "区域 ID", "required": True, "example": "0.0.0.0"},
            {"name": "area-type", "label": "区域类型", "required": False, "example": "normal / stub / nssa"},
        ],
    },
    {
        "table": "ospf-interface",
        "title": "OSPF 接口",
        "domain": "routing",
        "rfc": "RFC 9129",
        "required": False,
        "description": "加入 OSPF 的接口、区域与开销。",
        "fields": [
            {"name": "instance", "label": "进程号", "required": True, "example": "1"},
            {"name": "area-id", "label": "区域 ID", "required": True, "example": "0.0.0.0"},
            {"name": "interface", "label": "接口名", "required": True, "example": "GE0/0/0"},
            {"name": "cost", "label": "接口 Cost", "required": False, "example": "1"},
        ],
    },
    {
        "table": "ospf-neighbor",
        "title": "OSPF 邻居",
        "domain": "routing",
        "rfc": "RFC 9129",
        "required": False,
        "description": "OSPF 邻接状态与对端地址，用于交叉验证三层互联。",
        "fields": [
            {"name": "instance", "label": "进程号", "required": True, "example": "1"},
            {"name": "area-id", "label": "区域 ID", "required": True, "example": "0.0.0.0"},
            {"name": "interface", "label": "本端接口", "required": True, "example": "GE0/0/0"},
            {"name": "neighbor-router-id", "label": "邻居 Router-ID", "required": True, "example": "10.255.0.1"},
            {"name": "address", "label": "邻居接口 IP", "required": False, "example": "10.0.12.1"},
            {"name": "state", "label": "邻居状态", "required": False, "example": "full"},
        ],
    },
    {
        "table": "lldp-neighbor",
        "title": "LLDP 邻接表",
        "domain": "lldp",
        "rfc": "IEEE 802.1AB / OpenConfig",
        "required": True,
        "description": "物理链路发现核心依据：本端接口对应的远端机箱 ID、端口 ID 与系统名。",
        "fields": [
            {"name": "interface", "label": "本端接口", "required": True, "example": "GE0/0/0"},
            {"name": "chassis-id", "label": "远端机箱 ID", "required": True, "example": "fa:c7:11:22:33:44"},
            {"name": "chassis-id-subtype", "label": "机箱 ID 类型", "required": False, "example": "mac-address"},
            {"name": "port-id", "label": "远端端口 ID", "required": True, "example": "GE0/0/0"},
            {"name": "port-id-subtype", "label": "端口 ID 类型", "required": False, "example": "interface-name"},
            {"name": "system-name", "label": "远端主机名", "required": False, "example": "HUAWEI"},
        ],
    },
    {
        "table": "lldp-management-address",
        "title": "LLDP 管理地址",
        "domain": "lldp",
        "rfc": "IEEE 802.1AB / OpenConfig",
        "required": False,
        "description": "远端邻居通过 LLDP 通告的管理 IP，用于自动扩散发现下一台设备。",
        "fields": [
            {"name": "interface", "label": "本端接口", "required": True, "example": "GE0/0/0"},
            {"name": "remote-index", "label": "邻居索引", "required": False, "example": "1"},
            {"name": "address", "label": "远端管理 IP", "required": True, "example": "192.168.79.12"},
        ],
    },
    {
        "table": "lag",
        "title": "链路聚合组 (LAG)",
        "domain": "l2",
        "rfc": "IEEE 802.1AX",
        "required": False,
        "description": "Eth-Trunk / Bridge-Aggregation 聚合口定义与模式。",
        "fields": [
            {"name": "name", "label": "聚合口名", "required": True, "example": "Eth-Trunk1"},
            {"name": "mode", "label": "聚合模式", "required": False, "example": "lacp / static"},
        ],
    },
    {
        "table": "lag-member",
        "title": "聚合组成员口",
        "domain": "l2",
        "rfc": "IEEE 802.1AX",
        "required": False,
        "description": "聚合口包含的物理成员接口及选中状态。",
        "fields": [
            {"name": "lag", "label": "所属聚合口", "required": True, "example": "Eth-Trunk1"},
            {"name": "interface", "label": "成员接口", "required": True, "example": "GE1/0/1"},
            {"name": "selected", "label": "是否选中", "required": False, "example": "true / false"},
        ],
    },
    {
        "table": "bridge-port",
        "title": "二层交换端口模式",
        "domain": "l2",
        "rfc": "IEEE 802.1Q",
        "required": False,
        "description": "二层端口 Access / Trunk / Hybrid 类型、PVID 与放行 VLAN 列表。",
        "fields": [
            {"name": "interface", "label": "接口名", "required": True, "example": "Eth-Trunk1"},
            {"name": "mode", "label": "端口模式", "required": False, "example": "access / trunk / hybrid"},
            {"name": "pvid", "label": "缺省 VLAN", "required": False, "example": "10"},
            {"name": "allowed-vlans", "label": "放行 VLAN", "required": False, "example": "10,20"},
        ],
    },
    {
        "table": "vlan",
        "title": "VLAN 清单",
        "domain": "l2",
        "rfc": "IEEE 802.1Q",
        "required": False,
        "description": "设备上创建的 VLAN ID 与名称。",
        "fields": [
            {"name": "vlan-id", "label": "VLAN ID", "required": True, "example": "10"},
            {"name": "name", "label": "VLAN 名称", "required": False, "example": "CLIENT"},
        ],
    },
    {
        "table": "vlan-member",
        "title": "VLAN 成员端口",
        "domain": "l2",
        "rfc": "IEEE 802.1Q",
        "required": False,
        "description": "每个 VLAN 实际关联的接口成员，用于 F1/F5 二层放行与 Down SVI 核查。",
        "fields": [
            {"name": "vlan-id", "label": "VLAN ID", "required": True, "example": "10"},
            {"name": "interface", "label": "成员接口", "required": True, "example": "GE1/0/4"},
            {"name": "tagged", "label": "Tagged 标记", "required": False, "example": "true / false"},
        ],
    },
    {
        "table": "mac-entry",
        "title": "MAC 地址转发表",
        "domain": "l2",
        "rfc": "IEEE 802.1Q",
        "required": False,
        "description": "二层 MAC 学习表项，用于精确端点定位。",
        "fields": [
            {"name": "mac", "label": "MAC 地址", "required": True, "example": "00:11:22:33:44:55"},
            {"name": "vlan-id", "label": "所属 VLAN", "required": False, "example": "10"},
            {"name": "interface", "label": "出接口", "required": True, "example": "GE1/0/3"},
            {"name": "type", "label": "表项类型", "required": False, "example": "dynamic / static"},
        ],
    },
    {
        "table": "security-zone",
        "title": "防火墙安全域成员",
        "domain": "security",
        "rfc": "Vendor Zone",
        "required": False,
        "description": "防火墙各安全区域（trust/untrust/dmz）包含的接口列表。",
        "fields": [
            {"name": "zone", "label": "安全域名", "required": True, "example": "trust"},
            {"name": "interface", "label": "成员接口", "required": True, "example": "Eth-Trunk1.10"},
        ],
    },
    {
        "table": "security-policy-rule",
        "title": "防火墙域间安全策略规则",
        "domain": "security",
        "rfc": "Vendor Policy",
        "required": False,
        "description": "按执行顺序排列的安全策略主表（规则名、启停状态、动作、源/目的域）。",
        "fields": [
            {"name": "name", "label": "规则名", "required": True, "example": "permit-http"},
            {"name": "action", "label": "动作", "required": True, "example": "permit / deny"},
            {"name": "enabled", "label": "启用状态", "required": False, "example": "true / false"},
            {"name": "source-zone", "label": "源安全域", "required": False, "example": "trust"},
            {"name": "destination-zone", "label": "目的安全域", "required": False, "example": "dmz"},
        ],
    },
    {
        "table": "security-policy-source",
        "title": "安全策略源地址条件",
        "domain": "security",
        "rfc": "Vendor Policy",
        "required": False,
        "description": "安全策略规则引用的源 IP/网段/区间或地址组。",
        "fields": [
            {"name": "rule", "label": "所属规则", "required": True, "example": "permit-http"},
            {"name": "address-set", "label": "地址组名", "required": False, "example": "clients"},
            {"name": "prefix", "label": "源网段", "required": False, "example": "10.1.10.0/24"},
        ],
    },
    {
        "table": "security-policy-destination",
        "title": "安全策略目的地址条件",
        "domain": "security",
        "rfc": "Vendor Policy",
        "required": False,
        "description": "安全策略规则引用的目的 IP/网段/区间或地址组。",
        "fields": [
            {"name": "rule", "label": "所属规则", "required": True, "example": "permit-http"},
            {"name": "address-set", "label": "地址组名", "required": False, "example": "web-servers"},
            {"name": "prefix", "label": "目的网段", "required": False, "example": "10.1.20.10/32"},
        ],
    },
    {
        "table": "security-policy-service",
        "title": "安全策略服务/端口条件",
        "domain": "security",
        "rfc": "Vendor Policy",
        "required": False,
        "description": "安全策略规则引用的服务对象或协议/端口条件。",
        "fields": [
            {"name": "rule", "label": "所属规则", "required": True, "example": "permit-http"},
            {"name": "service-set", "label": "服务组名", "required": False, "example": "http"},
            {"name": "protocol", "label": "协议", "required": False, "example": "tcp / udp / icmp"},
        ],
    },
    {
        "table": "security-policy-default",
        "title": "安全策略缺省动作",
        "domain": "security",
        "rfc": "Vendor Policy",
        "required": False,
        "description": "全部策略规则未命中时的防火墙缺省动作（通常 deny）。",
        "fields": [
            {"name": "action", "label": "缺省动作", "required": True, "example": "deny / permit"},
        ],
    },
    {
        "table": "address-set-entry",
        "title": "防火墙地址组条目",
        "domain": "security",
        "rfc": "Vendor Policy",
        "required": False,
        "description": "安全策略与 NAT 策略引用的地址对象明细。",
        "fields": [
            {"name": "name", "label": "地址组名", "required": True, "example": "web-servers"},
            {"name": "prefix", "label": "网段", "required": False, "example": "10.1.20.0/24"},
            {"name": "start-ip", "label": "起始 IP", "required": False, "example": "10.1.20.10"},
            {"name": "end-ip", "label": "结束 IP", "required": False, "example": "10.1.20.20"},
        ],
    },
    {
        "table": "service-set-item",
        "title": "防火墙服务组条目",
        "domain": "security",
        "rfc": "Vendor Policy",
        "required": False,
        "description": "安全策略引用的服务对象协议及源/目的端口区间。",
        "fields": [
            {"name": "name", "label": "服务组名", "required": True, "example": "http"},
            {"name": "protocol", "label": "协议", "required": False, "example": "tcp"},
            {"name": "dest-port-start", "label": "目的起始端口", "required": False, "example": "80"},
            {"name": "dest-port-end", "label": "目的结束端口", "required": False, "example": "80"},
        ],
    },
    {
        "table": "nat-pool",
        "title": "NAT 地址池",
        "domain": "nat",
        "rfc": "RFC 8512",
        "required": False,
        "description": "源 NAT 转换使用的公网地址池区间与端口模式（PAT / No-PAT）。",
        "fields": [
            {"name": "name", "label": "地址池名", "required": True, "example": "pool-out"},
            {"name": "start-ip", "label": "起始 IP", "required": True, "example": "10.0.12.2"},
            {"name": "end-ip", "label": "结束 IP", "required": True, "example": "10.0.12.2"},
            {"name": "mode", "label": "转换模式", "required": False, "example": "pat / no-pat"},
        ],
    },
    {
        "table": "nat-policy-rule",
        "title": "域间 NAT 策略规则",
        "domain": "nat",
        "rfc": "RFC 8512",
        "required": False,
        "description": "防火墙按安全域匹配的源 NAT / 不转换策略规则。",
        "fields": [
            {"name": "name", "label": "规则名", "required": True, "example": "nat-internet"},
            {"name": "action", "label": "动作", "required": True, "example": "easy-ip / source / no-nat"},
            {"name": "source-zone", "label": "源安全域", "required": False, "example": "trust"},
            {"name": "destination-zone", "label": "目的安全域", "required": False, "example": "untrust"},
            {"name": "pool", "label": "地址池名", "required": False, "example": "pool-out"},
        ],
    },
    {
        "table": "nat-policy-source",
        "title": "NAT 策略源地址条件",
        "domain": "nat",
        "rfc": "RFC 8512",
        "required": False,
        "description": "域间 NAT 规则匹配的源网段或地址组。",
        "fields": [
            {"name": "rule", "label": "所属规则", "required": True, "example": "nat-internet"},
            {"name": "prefix", "label": "源网段", "required": False, "example": "10.1.10.0/24"},
        ],
    },
    {
        "table": "nat-policy-destination",
        "title": "NAT 策略目的地址条件",
        "domain": "nat",
        "rfc": "RFC 8512",
        "required": False,
        "description": "域间 NAT 规则匹配的目的网段或地址组。",
        "fields": [
            {"name": "rule", "label": "所属规则", "required": True, "example": "nat-internet"},
            {"name": "prefix", "label": "目的网段", "required": False, "example": "203.0.113.0/24"},
        ],
    },
    {
        "table": "nat-outbound",
        "title": "接口出向源 NAT",
        "domain": "nat",
        "rfc": "RFC 8512",
        "required": False,
        "description": "绑定在出接口上的传统源 NAT（ACL + 地址池 / Easy-IP）。",
        "fields": [
            {"name": "interface", "label": "出接口", "required": True, "example": "GE0/0/0"},
            {"name": "acl", "label": "匹配 ACL", "required": False, "example": "2000"},
            {"name": "pool", "label": "地址池", "required": False, "example": "1"},
        ],
    },
    {
        "table": "nat-server",
        "title": "目的 NAT / 端口映射",
        "domain": "nat",
        "rfc": "RFC 8512",
        "required": False,
        "description": "公网 IP:端口 到私网服务器的 DNAT 映射。",
        "fields": [
            {"name": "interface", "label": "入接口", "required": False, "example": "GE0/0/0"},
            {"name": "global-ip", "label": "公网地址", "required": True, "example": "203.0.113.10"},
            {"name": "local-ip", "label": "私网地址", "required": True, "example": "10.1.20.10"},
        ],
    },
    {
        "table": "nat-static",
        "title": "静态一对一 NAT",
        "domain": "nat",
        "rfc": "RFC 8512",
        "required": False,
        "description": "一对一静态地址转换。",
        "fields": [
            {"name": "global-ip", "label": "外部地址", "required": True, "example": "203.0.113.20"},
            {"name": "local-ip", "label": "内部地址", "required": True, "example": "10.1.20.20"},
        ],
    },
    {
        "table": "acl-group",
        "title": "ACL 列表头",
        "domain": "acl",
        "rfc": "RFC 8519",
        "required": False,
        "description": "设备上的 ACL 编号/名称与类型。",
        "fields": [
            {"name": "name", "label": "ACL 名/编号", "required": True, "example": "3002"},
            {"name": "type", "label": "ACL 类型", "required": False, "example": "ipv4 / basic / advance"},
        ],
    },
    {
        "table": "acl-entry",
        "title": "ACL 规则条目",
        "domain": "acl",
        "rfc": "RFC 8519",
        "required": False,
        "description": "ACL 内的五元组匹配条件与 permit/deny 动作。",
        "fields": [
            {"name": "acl", "label": "所属 ACL", "required": True, "example": "3002"},
            {"name": "rule-id", "label": "规则序号", "required": True, "example": "5"},
            {"name": "action", "label": "动作", "required": True, "example": "permit / deny"},
            {"name": "protocol", "label": "协议", "required": False, "example": "tcp / udp / icmp / ip"},
            {"name": "source-prefix", "label": "源网段", "required": False, "example": "10.1.10.0/24"},
            {"name": "destination-prefix", "label": "目的网段", "required": False, "example": "10.1.20.0/24"},
        ],
    },
    {
        "table": "acl-basic-rule",
        "title": "基本 ACL 规则",
        "domain": "acl",
        "rfc": "RFC 8519",
        "required": False,
        "description": "仅匹配源地址的基本 ACL 条目。",
        "fields": [
            {"name": "acl", "label": "所属 ACL", "required": True, "example": "2000"},
            {"name": "rule-id", "label": "规则序号", "required": True, "example": "5"},
            {"name": "action", "label": "动作", "required": True, "example": "permit / deny"},
            {"name": "source-prefix", "label": "源网段", "required": False, "example": "10.1.10.0/24"},
        ],
    },
    {
        "table": "acl-attachment",
        "title": "接口 ACL 绑定",
        "domain": "acl",
        "rfc": "RFC 8519",
        "required": False,
        "description": "接口入向/出向应用的报文过滤 ACL。",
        "fields": [
            {"name": "interface", "label": "接口名", "required": True, "example": "GE0/0/1"},
            {"name": "direction", "label": "方向", "required": True, "example": "ingress / egress"},
            {"name": "acl", "label": "绑定 ACL", "required": True, "example": "3002"},
        ],
    },
    {
        "table": "pbr-node",
        "title": "策略路由节点",
        "domain": "pbr",
        "rfc": "OpenConfig Policy Forwarding",
        "required": False,
        "description": "策略路由节点匹配条件与动作。",
        "fields": [
            {"name": "policy", "label": "策略名", "required": True, "example": "pbr-wan"},
            {"name": "node", "label": "节点号", "required": True, "example": "10"},
            {"name": "action", "label": "动作", "required": False, "example": "permit / deny"},
        ],
    },
    {
        "table": "pbr-next-hop",
        "title": "策略路由重定向下一跳",
        "domain": "pbr",
        "rfc": "OpenConfig Policy Forwarding",
        "required": False,
        "description": "策略路由指定的重定向下一跳地址。",
        "fields": [
            {"name": "policy", "label": "策略名", "required": True, "example": "pbr-wan"},
            {"name": "node", "label": "节点号", "required": True, "example": "10"},
            {"name": "next-hop", "label": "下一跳 IP", "required": True, "example": "10.0.12.1"},
        ],
    },
    {
        "table": "pbr-interface",
        "title": "接口策略路由绑定",
        "domain": "pbr",
        "rfc": "OpenConfig Policy Forwarding",
        "required": False,
        "description": "入接口绑定的策略路由名称。",
        "fields": [
            {"name": "interface", "label": "接口名", "required": True, "example": "GE0/0/1"},
            {"name": "policy", "label": "策略名", "required": True, "example": "pbr-wan"},
        ],
    },
)

CATALOG_BY_TABLE: dict[str, dict[str, Any]] = {item["table"]: item for item in STANDARD_CATALOG}
DOMAIN_LABELS: dict[str, str] = {item["key"]: item["label"] for item in DOMAINS}


def catalog_payload() -> dict[str, Any]:
    return {
        "domains": list(DOMAINS),
        "tables": list(STANDARD_CATALOG),
        "converters": sorted(CONVERTERS.keys()),
    }


def table_meta(table_name: str) -> dict[str, Any]:
    item = CATALOG_BY_TABLE.get(table_name)
    if item:
        return {
            "table": table_name,
            "title": item["title"],
            "domain": item["domain"],
            "domain_label": DOMAIN_LABELS.get(item["domain"], item["domain"]),
            "rfc": item["rfc"],
            "required": item["required"],
            "description": item["description"],
        }
    return {
        "table": table_name,
        "title": table_name,
        "domain": "other",
        "domain_label": "扩展表",
        "rfc": "",
        "required": False,
        "description": "",
    }


# --- Module domain classifier -----------------------------------------------------------

MODULE_CATEGORIES: tuple[tuple[str, str, tuple[str, ...]], ...] = (
    ("monitoring", "NETCONF 监控/标准", ("ietf-netconf", "yang-library", "netconf-monitoring")),
    ("lldp", "LLDP 邻接", ("lldp",)),
    ("security", "防火墙安全策略/域", ("sec-policy", "security-policy", "sec-zone", "zone", "address-set", "service-set", "firewall", "utm", "ips")),
    ("nat_acl", "NAT / ACL / PBR", ("nat", "acl", "pbr", "policy-forwarding", "qos", "traffic-filter")),
    ("routing", "路由与 OSPF/BGP", ("routing", "route", "ospf", "bgp", "isis", "rib", "huawei-rm", "bfd", "vrrp")),
    ("l2", "二层 VLAN/MAC/LAG", ("vlan", "mac", "bridge", "l2", "lag", "trunk", "eth-trunk", "stp", "huawei-bd", "evpn", "vxlan")),
    ("interfaces", "接口与 IP", ("ifm", "interface", "ip-cfg", "arp", "ipv4", "ipv6", "network-instance", "huawei-ni", "vrf")),
    ("platform", "硬件与系统", ("hardware", "platform", "devm", "system", "sysm", "license", "entity", "inventory")),
)


def classify_module(name: str, namespace: str = "") -> dict[str, Any]:
    low = f"{name} {namespace}".lower()
    is_standard = name.lower().startswith(("ietf-", "openconfig-", "ieee802-"))
    for key, label, keywords in MODULE_CATEGORIES:
        if any(kw in low for kw in keywords):
            return {
                "category": key,
                "category_label": label,
                "is_standard": is_standard,
                "twin_relevant": key in {"interfaces", "routing", "l2", "lldp", "security", "nat_acl", "platform"},
            }
    return {
        "category": "other",
        "category_label": "其他模块",
        "is_standard": is_standard,
        "twin_relevant": False,
    }


# --- Lightweight YANG Schema Explorer (zero external deps) ------------------------------

_DATA_NODE_KEYWORDS = frozenset({"container", "list", "leaf", "leaf-list", "choice", "case", "augment", "grouping"})


def _strip_yang_comments(text: str) -> str:
    """Remove // and /* ... */ comments while preserving string literals."""
    out: list[str] = []
    i, n = 0, len(text)
    in_quote: str | None = None
    while i < n:
        ch = text[i]
        if in_quote:
            out.append(ch)
            if ch == "\\" and in_quote == '"' and i + 1 < n:
                i += 1
                out.append(text[i])
            elif ch == in_quote:
                in_quote = None
            i += 1
            continue
        if ch in ('"', "'"):
            in_quote = ch
            out.append(ch)
            i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "/":
            i += 2
            while i < n and text[i] != "\n":
                i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            i += 2
            while i + 1 < n and not (text[i] == "*" and text[i + 1] == "/"):
                i += 1
            i += 2
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _tokenize_yang(text: str) -> list[str]:
    clean = _strip_yang_comments(text)
    tokens: list[str] = []
    i, n = 0, len(clean)
    while i < n:
        ch = clean[i]
        if ch.isspace():
            i += 1
            continue
        if ch in "{};":
            tokens.append(ch)
            i += 1
            continue
        if ch in ('"', "'"):
            quote = ch
            i += 1
            buf: list[str] = []
            while i < n and clean[i] != quote:
                if clean[i] == "\\" and quote == '"' and i + 1 < n:
                    i += 1
                buf.append(clean[i])
                i += 1
            i += 1  # closing quote
            val = "".join(buf)
            # Handle YANG string concatenation ("a" + "b")
            while True:
                j = i
                while j < n and clean[j].isspace():
                    j += 1
                if j < n and clean[j] == "+":
                    j += 1
                    while j < n and clean[j].isspace():
                        j += 1
                    if j < n and clean[j] in ('"', "'"):
                        q2 = clean[j]
                        j += 1
                        b2: list[str] = []
                        while j < n and clean[j] != q2:
                            if clean[j] == "\\" and q2 == '"' and j + 1 < n:
                                j += 1
                            b2.append(clean[j])
                            j += 1
                        i = j + 1
                        val += "".join(b2)
                        continue
                break
            tokens.append(val)
            continue
        start = i
        while i < n and not clean[i].isspace() and clean[i] not in "{};\"'":
            i += 1
        tokens.append(clean[start:i])
    return tokens


def _parse_statements(tokens: list[str], pos: int = 0) -> tuple[list[dict[str, Any]], int]:
    stmts: list[dict[str, Any]] = []
    n = len(tokens)
    while pos < n:
        tok = tokens[pos]
        if tok == "}":
            return stmts, pos + 1
        if tok in (";", "{"):
            pos += 1
            continue
        kw = tok
        pos += 1
        arg = None
        if pos < n and tokens[pos] not in ("{", ";", "}"):
            arg = tokens[pos]
            pos += 1
        children: list[dict[str, Any]] = []
        if pos < n and tokens[pos] == "{":
            children, pos = _parse_statements(tokens, pos + 1)
        elif pos < n and tokens[pos] == ";":
            pos += 1
        stmts.append({"kw": kw, "arg": arg, "children": children})
    return stmts, pos


def _first_child(stmt: dict[str, Any], kw: str) -> str | None:
    for child in stmt.get("children", []):
        if child["kw"] == kw:
            return child.get("arg")
    return None


def _extract_enums(stmt: dict[str, Any]) -> list[str]:
    enums: list[str] = []
    for child in stmt.get("children", []):
        if child["kw"] == "type":
            for sub in child.get("children", []):
                if sub["kw"] == "enum" and sub.get("arg"):
                    enums.append(sub["arg"])
    return enums[:30]


def _build_node(
    stmt: dict[str, Any],
    parent_path: list[str],
    namespace: str,
    suggested: list[dict[str, Any]],
    depth: int = 0,
) -> dict[str, Any] | None:
    kw = stmt["kw"]
    arg = stmt.get("arg") or ""
    if kw not in _DATA_NODE_KEYWORDS or depth > 12:
        return None
    if kw == "augment":
        # Normalize "/a:b/c:d" into local path hint
        raw_steps = [s.split(":")[-1] for s in arg.strip("/").split("/") if s]
        cur_path = raw_steps
    elif kw in ("choice", "case", "grouping"):
        cur_path = list(parent_path)
    else:
        cur_path = [*parent_path, arg]

    node: dict[str, Any] = {
        "kind": kw,
        "name": arg,
        "path": "/".join(cur_path) if cur_path else arg,
    }
    desc = _first_child(stmt, "description")
    if desc:
        node["description"] = re.sub(r"\s+", " ", desc).strip()[:180]
    cfg = _first_child(stmt, "config")
    if cfg is not None:
        node["config"] = cfg != "false"
    if kw == "list":
        key = _first_child(stmt, "key")
        if key:
            node["keys"] = key.split()
    if kw in ("leaf", "leaf-list"):
        t = _first_child(stmt, "type")
        if t:
            node["type"] = t
        enums = _extract_enums(stmt)
        if enums:
            node["enums"] = enums
        return node

    children: list[dict[str, Any]] = []
    direct_leaves: list[dict[str, Any]] = []
    for child in stmt.get("children", []):
        built = _build_node(child, cur_path, namespace, suggested, depth + 1)
        if built is not None:
            children.append(built)
            if built["kind"] in ("leaf", "leaf-list"):
                direct_leaves.append(
                    {
                        "name": built["name"],
                        "type": built.get("type"),
                        "enums": built.get("enums"),
                    }
                )
    if children:
        node["children"] = children

    if kw in ("container", "list") and cur_path:
        suggested.append(
            {
                "kind": kw,
                "name": arg,
                "path": "/".join(cur_path),
                "namespace": namespace,
                "keys": node.get("keys", []),
                "leaf_count": len(direct_leaves),
                "leaves": direct_leaves[:30],
                "description": node.get("description", ""),
            }
        )
    return node


def parse_yang_schema(yang_text: str, module_name: str | None = None) -> dict[str, Any]:
    """Parse YANG module text into a navigable data tree + ready-to-browse path suggestions."""
    tokens = _tokenize_yang(yang_text or "")
    stmts, _ = _parse_statements(tokens, 0)
    mod = next((s for s in stmts if s["kw"] in ("module", "submodule")), None)
    if mod is None:
        return {
            "module": module_name or "",
            "namespace": "",
            "prefix": "",
            "revision": None,
            "description": "",
            "tree": [],
            "suggested_paths": [],
            "raw_length": len(yang_text or ""),
        }
    name = mod.get("arg") or module_name or ""
    namespace = _first_child(mod, "namespace") or ""
    prefix = _first_child(mod, "prefix") or ""
    revision = _first_child(mod, "revision")
    desc = _first_child(mod, "description") or ""
    suggested: list[dict[str, Any]] = []
    tree: list[dict[str, Any]] = []
    for child in mod.get("children", []):
        if child["kw"] in ("container", "list", "augment"):
            built = _build_node(child, [], namespace, suggested, depth=0)
            if built is not None:
                tree.append(built)
    # Prioritize lists first (the actual table rows), then containers
    suggested.sort(key=lambda item: (0 if item["kind"] == "list" else 1, len(item["path"].split("/")), item["path"]))
    return {
        "module": name,
        "namespace": namespace,
        "prefix": prefix,
        "revision": revision,
        "description": re.sub(r"\s+", " ", desc).strip()[:240],
        "tree": tree,
        "suggested_paths": suggested[:120],
        "raw_length": len(yang_text or ""),
    }


def extract_xml_leaves(
    xml_text: str,
    row_path: str,
    namespace: str,
    namespaces: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Extract relative XML leaf paths and distinct sample values from a live NETCONF reply."""
    from defusedxml import ElementTree

    ns_map = dict(namespaces or {})
    uri_to_prefix = {uri: prefix for prefix, uri in ns_map.items()}

    def _ns(tag: str) -> str:
        return tag[1:].partition("}")[0] if tag.startswith("{") else ""

    def _local(tag: str) -> str:
        return tag.rpartition("}")[2]

    try:
        root = ElementTree.fromstring(xml_text or "<data/>")
    except Exception:
        return {"row_count": 0, "leaves": []}

    steps = [s.strip() for s in (row_path or "").split("/") if s.strip()]
    if not steps:
        return {"row_count": 0, "leaves": []}

    # Resolve qualified steps along the path
    cur_uri = namespace
    q_steps: list[str] = []
    for step in steps:
        if ":" in step:
            pref, _, loc = step.partition(":")
            cur_uri = ns_map.get(pref, cur_uri)
            q_steps.append(f"{{{cur_uri}}}{loc}")
        else:
            q_steps.append(f"{{{cur_uri}}}{step}")

    head, *rest = q_steps
    inner = "/".join(rest)
    rows = [
        found
        for top in root.iter(head)
        for found in (top.findall(inner) if rest else [top])
    ]
    # Fallback by local tag name if namespace differed
    if not rows:
        target_local = steps[-1].split(":")[-1]
        rows = [el for el in root.iter() if _local(el.tag) == target_local]

    parent_map = {child: parent for parent in root.iter() for child in parent}
    leaf_samples: dict[str, list[str]] = {}
    leaf_counts: dict[str, int] = {}

    def _record(key: str, val: str):
        leaf_counts[key] = leaf_counts.get(key, 0) + 1
        arr = leaf_samples.setdefault(key, [])
        if val not in arr and len(arr) < 12:
            arr.append(val)

    def _walk(elem, base_ns: str, prefix: str = "", depth: int = 0):
        if depth > 6:
            return
        for child in elem:
            c_ns = _ns(child.tag)
            c_loc = _local(child.tag)
            if c_ns and c_ns != base_ns:
                pref = uri_to_prefix.get(c_ns)
                step_name = f"{pref}:{c_loc}" if pref else c_loc
            else:
                step_name = c_loc
            full = f"{prefix}{step_name}"
            if len(child):
                _walk(child, c_ns or base_ns, full + "/", depth + 1)
            else:
                txt = (child.text or "").strip()
                if txt:
                    _record(full, txt[:120])

    for row in rows[:200]:
        row_ns = _ns(row.tag) or cur_uri
        _walk(row, row_ns)
        # Also expose immediate scalar leaves on parent / grandparent (../key)
        anc = parent_map.get(row)
        up = ".."
        for _ in range(2):
            if anc is None:
                break
            for sibling in anc:
                if len(sibling) == 0:
                    txt = (sibling.text or "").strip()
                    if txt:
                        _record(f"{up}/{_local(sibling.tag)}", txt[:120])
            anc = parent_map.get(anc)
            up = f"{up}/.."

    leaves = [
        {"leaf": k, "count": leaf_counts[k], "samples": leaf_samples[k]}
        for k in sorted(leaf_counts.keys(), key=lambda x: (x.startswith(".."), x))
    ]
    return {"row_count": len(rows), "leaves": leaves[:150]}
