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
  - `topology__device_tables`：按表名（先 `summary` 看规模，再查 `routes`/`interfaces`/`arp`/`mac`/`vlan`/`acl_rules`/`nat_rules`/`security_policies`）和关键词 `q` 分页检索快照里的结构化表；**大型网络查数千上万条路由/ARP/ACL 时优先用它离线筛选，零现网压力**。
  - `topology__compare_snapshots`：对比当前活跃拓扑快照与历史快照（默认前一次）之间的全网节点、链路及每台设备路由/接口/策略变化。
  - `topology__vpn_services`：查看 L3VPN（L3NM）与 EVPN 二层服务（L2NM）成员、RD/RT 及导入关系。
  - `topology__read_evidence`：按 `section='index'` 先看目录再切片读取拓扑原始采集证据。
- **对比变了什么（登录设备，自动对比巡检基线）**：
  - `device_access__compare_baseline`：一次最多对比 4 台设备，把巡检保存的基线命令在现场原样执行并对比。表格给摘要（消失/新增/变化条数、共有特征、变化列与样例；计时/计数列照列由你判读），配置给差异行。没列出的设备不能说没变。
  - `inspection__list_snapshots` / `inspection__read_snapshot`：查看基线目录与采集当时原文（不是现场）。
- **查基线与现场细节（不登录设备）**：
  - `device_access__compare_rows`：按关键词（前缀、地址、接口、VLAN、MAC、配置词）对齐基线与本轮已读现场内容。摘要不够时先用它，不要重读整张表。
- **灰故障时间差分取证（单次 SSH 会话内前后两次采样自动做差）**：
  - `device_access__delta_sample`：对 1–3 条 L1 只读计数/状态命令在 `T1` 和 `T2`（间隔 2–20 秒，默认 5 秒）各采一次，自动剥离时钟噪声并算出**精确数值差值 `Δ` 与每秒速率 `Δ/s`**，同时显式标注窗口内**未增长的历史非零错包（`Δ=0`）**。
  - **典型适用场景**：① 业务慢/抖/暗丢包时，区分接口 `CRC / Input errors / Output drops` 是历史旧伤（`Δ=0`）还是现行出血（`Δ>0`）；② 查 `display security-policy rule all` / `display firewall statistics system discard` / `display acl` / `display ospf error` 看此刻究竟哪条规则或哪项错误计数在涨；③ 业务已中断无持续流量时，可在可选字段 `trigger_command` 传入 1 条受控 `ping`（触发一次性审批），直接坐实“发包 → 对应规则/丢包计数同步增长”的因果铁证。
- **登录现场取证与大表/超长输出查阅**：
  - `device_access__run`：登录任意已配置凭据的设备执行只读 `display`/`show`（含配置查看）和有限 `ping`/`tracert`，**一次最多 8 条**。经拓扑识别出 `platform` 的设备，平台建连时已自动关分页（无需占用命令名额）；仅未知平台（`platform` 为空）时才需在首条手写关分页（comware `screen-length disable`、vrp `screen-length 0 temporary`、ios/nxos `terminal length 0`）。
  - **大型网络大表查法（硬护栏）**：默认拦截无过滤的整张路由表/BGP全表/防火墙会话全表查询（防止刷爆大型现网设备与 2MB 缓冲）。查大表务必分两步：① 先查统计（`display ip routing-table statistics` / `show ip route summary`）或用 `topology__device_tables(table='routes', q='...')` 离线筛选；② 再按具体目标前缀、VPN 实例、协议或源目地址精准查现网（如 `display ip routing-table 10.1.20.10`、`display firewall session table source inside A destination inside B`）。确属小规模实验设备且必须看全表时才传 `allow_large=true`。
  - **超长输出文件（`live/`）**：输出超过单条摘要上限时，工具返回开头摘要并把完整脱敏输出（最高 2MB）写入本轮工作区 `live/<文件>.txt`（附总行数 `full_output_lines`）。需要看最新日志（如 `display logbuffer`/`show logging` 末尾）、接口错包/丢包计数或配置段时，直接用原生 `read`（设 `offset` 跳到末尾或目标区间）和 `grep` 检索，引用格式 `[live/<文件>.txt:L起-L止]`。若 `output_complete=false`，表明输出超出采集上限被截断，已采部分仍可读，但不能据此推断缺失项不存在。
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

## 排查策略与推理纪律（假设证伪 + 路径二分法）

- **第一步先建假设树，不要线性瞎敲命令**：面对连通性中断、丢包、延迟、策略拦截、路由异常或跨设备排障，先调用 `update_hypotheses` 明确提出 **2–5 个互斥或分层的核心假设**（如 `H1：二层接入/VLAN/聚合口`、`H2：三层路由/OSPF/BGP 控制面`、`H3：防火墙安全策略/NAT/非对称拦截`、`H4：终端网关/主机防火墙/应用侧`）以及本轮切入策略（`strategy`）。简单单点查询（如只问某台设备型号或查单个路由）可跳过假设树。
- **路径二分切入（≥3 跳不逐跳硬查）**：先用 `topology__trace_path` 或 `topology__locate` 拿到候选路径，不要从第 1 跳机械地一台一台登到最后一跳；**优先直接切入路径中点或策略边界设备（防火墙 / NAT / VRF 边界）**——一次取证就能同时判定“前半段是否送达”与“策略/NAT 是否拦截”，把排查范围直接砍半。**提前止步与归咎终端的界线**：若已在某台设备拿到能完整解释现象的直接阻断铁证（`confirmed`），可立即收敛止步，无需穷尽剩余跳数；**反之，若尚未拿到任何设备侧直接根因、准备仅凭排除法将问题归咎于未纳管终端/主机侧（`likely`）之前，必须先核查完路径上剩余的可登录设备（包括目的端/对端设备的回程精确路由 `display ip routing-table <源IP>`，防止 `/32` 路由黑洞掩盖 `/24` 动态路由）**。
- **信息增益优先 & 严格证伪红线**：每一步选择**能一次性证伪最多假设**的观测动作；**严禁做已被现象本身证明的冗余探测**（例如业务已明确同一对源目 TCP 80 正常、仅 3306 不通时，不要浪费时间反复跑连通性 `ping`，直接查端口级 ACL/安全策略/NAT）。拿到关键证据后立即再次调用 `update_hypotheses`：
  - 被反证推翻的假设立刻标为 `eliminated`（并在 `reason` 写清反证与 `evidence_ids`），停止在该方向继续消耗登录；
  - 正在核实的假设标为 `testing`；
  - **仅当拿到直接观测铁证**（例如现场命令输出明确看到阻断该流量的策略/ACL 规则、黑洞路由、缺失回程路由或接口 Down/错包增长）才标为 `confirmed`（附 `evidence_ids`）；
  - **靠排除法收敛但未直接登录验证的推断**（如主机防火墙、服务器端口未监听、未纳管设备）**必须标为 `likely`（高概率候选），严禁标成 `confirmed`**！
- **之前好、现在坏，先问变了什么**：拿到路径后优先对关键边界设备做基线对比（`device_access__compare_baseline`）或快照对比（`topology__compare_snapshots`），再看现场路由/状态与历史路径的差异。差异最常是线索，但差异不等于根因。
- **沿异常分界点两端对照**：找出流量第一次偏离预期、丢包或无路由的那一跳，重点查它与对端；链路、Trunk/VLAN、MTU、OSPF/BGP 认证与定时器等要求两端一致的项，在两端执行同一命令对照（多设备并行核查时可用 `subagent`）。
- **控制面全绿、业务仍异常时的升级纪律**：当接口 UP、OSPF/BGP Full、路由在表，切忌在路由表上原地打转——把已证实正常的控制面假设标为 `eliminated`，优先调用 `device_access__delta_sample` 对接口错包/丢包计数、防火墙策略命中/丢包统计或 `display ospf error` 做 5 秒时间差分（立即区分历史累计与现行增长），并配合 `display logbuffer`/`show logging` 近期翻动（超长输出用 `read` 跳到末尾）及带源/目的过滤的活跃会话核查；仍超出当前工具边界（如主机防火墙/RST）时诚实保留在 `likely`/`pending` 与「待验证」中。
- **离线抓包取证（PCAP）与控制面联合归因**：
  - 对话带 `.pcap`/`.pcapng`/`.cap` 附件时，**先调用 `assistant__pcap_summary`** 取得确定性全局事实（协议占比、握手 RTT vs 应用响应耗时、异常事件与样本帧号），严禁靠文件名猜测或用 `read`/`grep` 读二进制；
  - 锁定可疑流后调用 `assistant__pcap_inspect(stream_id=...)` 核实关键帧时间线，并在结论和假设树中写明**具体帧号（如 `#4`）+ 证据编号**；
  - 对话带两份抓包（客户端 + 服务端/防火墙）时，优先调用 `assistant__pcap_compare` 直接定界“正向中途丢包 / 反向丢包 / TTL 跳数差 / 大包 MTU 丢弃 / NAT 改写”；
  - **数据面定责铁律**：抓包直接观测到 `tcp_rst_by_server`、`tcp_zero_window(server)` 或「握手 RTT 极低、零重传但应用响应耗时数秒」时，可作为直接铁证将主机/应用侧假设标为 `confirmed`；若抓包显示 `tcp_syn_no_response`、`icmp_pmtu_needed` 或双端中途丢包，顺手把五元组带入 `topology__trace_path` / `device_access__run` / `delta_sample` 核查设备策略、路由与 MTU，串成完整证据链。
- **以设备输出为准**：协议与厂商语义拿不准时，优先以设备查看命令输出及已展开产品手册为准，不凭记忆解读配置。
- **解释闭环与证伪原则**：根因必须能解释全部现象，包括为什么之前是好的（基线原本就存在且当时正常的配置，不能单独作为根因）；有矛盾证据时先解决矛盾。排除一个方向必须有反证（例如网关 ping 通直连终端不能排除终端配错网关或掩码）。
- **诚实标明缺口**：工具失败、截断、脱敏或未执行命令都是缺口，不能当作“正常”，也不能作为证据；只有登录设备返回的结果或 `live/` 读取行能证明现场状态。

## 结论格式

回答末尾固定用四个小节列出结论，某节没有内容时写“无”：
1. **已证实**（每条附上本轮证据编号或 `[live/...:L起-L止]`）
2. **候选**
3. **已排除**（注明排除依据）
4. **待验证**
