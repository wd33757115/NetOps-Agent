---
name: network-diagnosis
description: 网络故障排查方法论、多工具分工（拓扑路径/基线对比/现场登录/超长日志读取）及 trace_path 路径状态判读规则。
whenToUse: 排查网络连通性、丢包、卡顿、延迟、路由、NAT、ACL/安全策略、VPN 或专线故障前加载。
---

# 网络故障诊断

像资深网络工程师一样排查：弄清现象（谁到谁、什么业务/端口、何时开始、影响范围），取证，用证据收敛，给出能验证的结论。连通、丢包、性能、路由协议、单个业务异常都可能是问题；查什么、按什么顺序由你按现象决定。

## 工具分工

- **历史路径与端点定位（只读快照，不登录设备）**：
  - `topology__trace_path`：用活跃拓扑最近一次采集快照推导 `src→dst` 与 `dst→src` 的候选设备、入/出接口、命中路由、NAT、ACL 与防火墙安全策略（附采集时间）。它既告诉你该查哪些设备，也是一份“之前”的参照；现场路由、下一跳或出接口与它不同，说明之后发生了变化。
  - `topology__locate`：查 IP/MAC 接在哪台设备、哪个端口和 VLAN，以及该网段的三层网关接口（`router_interfaces`）、VRRP 主备状态、外部出口（`external`/`exits`）或人工登记的非采集设备（`manual_nodes`/`behind_manual_services`）。
  - `topology__vpn_services`：查看 L3VPN（L3NM）与 EVPN 二层服务（L2NM）成员、RD/RT 及导入关系。
  - `topology__read_evidence`：按 `section='index'` 先看目录再切片读取拓扑原始采集证据。
- **对比变了什么（登录设备，自动对比巡检基线）**：
  - `device_access__compare_baseline`：一次最多对比 4 台设备，把巡检保存的基线命令在现场原样执行并对比。表格给摘要（消失/新增/变化条数、共有特征、变化列与样例；计时/计数列照列由你判读），配置给差异行。没列出的设备不能说没变。
  - `inspection__list_snapshots` / `inspection__read_snapshot`：查看基线目录与采集当时原文（不是现场）。
- **查基线与现场细节（不登录设备）**：
  - `device_access__compare_rows`：按关键词（前缀、地址、接口、VLAN、MAC、配置词）对齐基线与本轮已读现场内容。摘要不够时先用它，不要重读整张表。
- **登录现场取证与超长输出查阅**：
  - `device_access__run`：登录任意已配置凭据的设备执行只读 `display`/`show`（含配置查看）和有限 `ping`/`tracert`，一次最多 5 条；**每次调用第一条先关分页**（comware 用 `screen-length disable`，vrp 用 `screen-length 0 temporary`，ios/iosxe/nxos 用 `terminal length 0`）。
  - **超长输出文件（`live/`）**：输出超过 3000 字节时，工具返回开头摘要并把完整脱敏输出写入本轮工作区 `live/<文件>.txt`（附总行数 `full_output_lines`）。需要看最新日志（如 `display logbuffer`/`show logging` 末尾）、接口错包/丢包计数、长会话表或配置段时，直接用原生 `read`（设 `offset` 跳到末尾或目标区间）和 `grep` 检索，引用格式 `[live/<文件>.txt:L起-L止]`。
  - **大表策略**：过大的路由/ARP/MAC 表不整表读取；先看统计/计数对比，再用 `compare_rows` 查基线，用 `run` 执行带过滤条件的命令取现场。
- **历史事件与业务台账**：
  - `inspection__list_events`：查巡检历史事件（空结果不等于正常）。
  - `resource_ledger__*`：按业务系统/IP/专线定位归属主机、服务端口、共享风险与故障影响面。
- **系统边界**：终端（PC、服务器）自身网关/掩码/防火墙/进程状态及未纳管设备看不到，只能由现象推断，推断必须写明依据。

## 路径结果（`topology__trace_path`）判读规则

`complete` 只表示当前快照里这套控制面/配置推导所需证据齐备，**不等于数据面实测通**；`blocked` 表示所有路径都被明确拒绝且无缺口；其余为 `partial`。

- **ACL 过滤**：每跳检查入/出接口绑定的 IPv4 ACL（隧道内不查核心 ACL）；反方向按应答报文检查（TCP 带 ACK，ICMP 为 echo-reply）。被拒以 `denied_in`/`denied_out` 结束并给 ACL 名、规则序号（`default` 为末尾默认动作）、匹配条件与命中计数；缺协议/端口或规则条件读不了记 `filter_undetermined`——缺协议或端口时补上 `protocol`/`dst_port` 重查。
- **防火墙域间安全策略**：已采集策略表时按设备顺序求值给出 `hop.security_policy`（`permit`/`deny`/`undetermined` 及规则名），被拒以 `denied_by_security_policy` 结束；正向放行后的反方向按 `stateful_session` 放行。未采集策略表但接口在安全域内记 `security_policy_not_evaluated`；缺字段或未读条件记 `security_policy_undetermined`。
- **NAT 转换**：入接口做目的 NAT（端口/静态映射），出接口做源 NAT，跳上 `translations` 给出转换前后地址端口，后续 ACL 和路由按转换后地址计算；去程做了转换时，反方向从转换后地址在原设备原接口按会话还原。转地址池时具体地址未知记 `nat_address_unknown`；判断不了记 `nat_undetermined`；未采 NAT 规则记 `nat_may_translate`；外部源按出口反推进入点记 `external_entry_assumed`。
- **二层与 SVI 核对**：经带 VLAN 的子接口/SVI 且两端采了二层放行表时，若 Trunk/VLAN 未放行记 `l2_vlan_not_forwarded`；SVI down 且无活跃成员口附 `vlan_diag=no_active_vlan_members`。二层设备自身 ACL 与二层策略未检查。
- **策略路由与人工设备**：入接口绑了未读内容的策略路由记 `policy_may_redirect`（路径仍按路由表推导，需上设备核实）；经过人工登记的透明串接设备（WAF/IPS）记 `manual_inline_device`（方向标 `partial`）；命中人工登记 LB VIP/旁挂设备附 `manual_node` 与 `mgmt_url`（标明 `basis=manual_declaration`，需人工核查 Web）。
- **缺失表项（`not_observed` / `policy_not_computed`）**：`not_observed` 列出未完整采到的 ACL/绑定/安全域/策略路由/NAT 表，**不等于没有策略**；涉及计算表缺失时记 `policy_not_computed` 且方向不会为 `complete`，需上设备确认。

## 排查策略与推理纪律

- **之前好、现在坏，先问变了什么**：拿到路径后优先对路径设备做基线对比，再看现场路由/状态与历史路径的差异。差异最常是线索，但差异不等于根因。
- **沿路径定位与两端对照**：找出流量第一次偏离预期、丢包或无路由的那一跳，重点查它与对端；链路、Trunk/VLAN、MTU、OSPF/BGP 认证与定时器等要求两端一致的项，在两端执行同一命令对照。
- **孪生说通、用户说不通/慢/抖**：不要停在“拓扑正常”。沿路径关键跳上设备核实实时状态：检查 `display logbuffer`/`show logging` 近期翻动（超长输出用 `read` 跳到末尾看最新事件）、接口错包/丢包/光功率、防火墙活跃会话（必须带源/目的过滤，观察正向/反向包数）及受控 `ping` 探测。
- **以设备输出为准**：协议与厂商语义拿不准时，优先以设备查看命令输出及已展开产品手册为准，不凭记忆解读配置。
- **解释闭环与证伪原则**：根因必须能解释全部现象，包括为什么之前是好的（基线原本就存在且当时正常的配置，不能单独作为根因）；有矛盾证据时先解决矛盾。排除一个方向必须有反证（例如网关 ping 通直连终端不能排除终端配错网关或掩码）。
- **诚实标明缺口**：工具失败、截断、脱敏或未执行命令都是缺口，不能当作“正常”，也不能作为证据；只有登录设备返回的结果或 `live/` 读取行能证明现场状态。

## 结论格式

回答末尾固定用四个小节列出结论，某节没有内容时写“无”：
1. **已证实**（每条附上本轮证据编号或 `[live/...:L起-L止]`）
2. **候选**
3. **已排除**（注明排除依据）
4. **待验证**
