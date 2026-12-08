# NetOps-Agent 原生 PCAP 离线抓包分析设计方案

> 状态：已实现并完成实机验收（`assistant 0.17.1`）  
> 目标应用：`assistant`（后端工作区工具 + 附件链路 + 诊断技能）与 `web/react_frontend`（上传入口 + PCAP 诊断卡片）  
> 底层引擎：本机/容器 `tshark`（Wireshark CLI，只读离线解析）

---

## 1. 背景与设计目标

当前 NetOps-Agent 已具备控制面与转发面状态排障能力（拓扑路径计算、结构化设备表、实时只读命令、基线对比、时间差分取证），但在以下三类高频实战场景中仍缺数据面直接证据：

1. **网络 vs 主机/应用定责最后一公里**：网络设备侧查完无丢包、无阻断策略，但客户端仍报错/超时，无法用硬证据确认是服务端拒连（RST）、应用处理慢（TTFB 数秒）、还是接收窗口打满（ZeroWindow）。
2. **协议层隐性故障**：PMTU 黑洞（小包通、大包重传或 ICMP Fragmentation Needed）、TCP 重传/乱序/丢段、DNS 超时/NXDOMAIN、TLS 握手 Alert。
3. **跨设备中间丢包定界**：网工在客户端和服务端/防火墙同时抓了包，需要快速比对哪批包发出去了但对端没收到、TTL 经过了几跳。

### 核心设计原则（不可妥协）
- **抓包与析包彻底解耦**：绝不让 LLM 在生产网络设备上构造或下发任何 CLI 抓包命令，也绝不开放 `tshark -i` 实时抓包权限。仅分析运维人员主动上传到聊天中的离线 `.pcap` / `.pcapng` / `.cap` 文件。
- **确定性引擎算事实，LLM 只读铁证做联合归因**：绝不把原始二进制或数万行 `tcpdump` 文本塞进模型上下文；由 `tshark` 单遍流式提取字段 + Python 确定性聚合算出精确指标、异常事件和帧号，再由 LLM 结合拓扑/设备配置联合推导根因。
- **安全边界与零幻觉**：严格魔数校验、路径隔离、进程沙箱、载荷脱敏、24 KB 证据预算与不可篡改 `[evidence-xxxx]` 引用。

---

## 2. 端到端架构

```
用户上传 .pcap/.pcapng/.cap（≤ 50 MB）
        │
        ▼
[附件网关] attachments.upload()
  - 后缀白名单 + 文件头魔数校验（PCAP 大小端微秒/纳秒、PCAPNG SHB）
  - 存入用户个人网盘「问答附件」（复用现有 MinIO + 配额 + 权限体系）
        │
        ▼
[回合准备] turns.execute() -> DiagnosticWorkspace.prepare()
  - 按当前用户权限重读 PCAP 附件，落盘到服务端私有目录：
    `<run_dir>/pcaps/<file_id>.<ext>`（位于 DSH 可读根 `self.root` 之外！）
  - 仅当本对话存在 PCAP 附件时，才向模型开放 PCAP 工具；否则工具列表零侵入
        │
        ▼
[确定性解析引擎] src/apps/assistant/backend/pcap_analyzer.py
  - 自动发现 tshark（NETOPS_TSHARK_BIN -> PATH -> Windows 标准目录）
  - `shell=False` + `-n`（禁用 DNS 反查）+ 超时硬上限（20s）+ 帧数上限保护
  - 单遍流式 `tshark -T fields` 提取排障关键字段，Python O(N) 聚合指标与异常
  - 输出统一脱敏并截断至 ≤ 21 KB -> evidence.capture() 落成 [evidence-xxxx]
        │
        ▼
[排障闭环]
  - LLM 读取铁证 -> 更新 HypothesisBoard（confirmed/eliminated）
  - 如为网络丢包/黑洞 -> 自动衔接 topology__trace_path / device_access__run / delta_sample
  - 前端 ChatPcapCard 渲染冷静极简 PCAP 诊断卡 + 点击查看原始证据抽屉
```

---

## 3. 文件上传、校验与安全隔离

### 3.1 附件类型与大小策略
修改 [attachments.py](file:///c:/Users/wangd/PycharmProjects/PythonProject/netops-agent/src/apps/assistant/backend/attachments.py)、[api.py](file:///c:/Users/wangd/PycharmProjects/PythonProject/netops-agent/src/apps/assistant/backend/api.py)、[InputArea.tsx](file:///c:/Users/wangd/PycharmProjects/PythonProject/netops-agent/web/react_frontend/src/components/InputArea.tsx)：

- 新增 `PCAP = {".pcap": "application/vnd.tcpdump.pcap", ".pcapng": "application/x-pcapng", ".cap": "application/vnd.tcpdump.pcap"}`，`kind_of()` 返回 `"pcap"`。
- 大小上限分档：普通附件维持 `10 MB`，PCAP 附件放宽至 **`MAX_PCAP_BYTES = 50 * 1024 * 1024`（50 MB）**（网盘底层 `STORAGE_MAX_FILE_BYTES` 已支持 500 MB）。
- **魔数强校验**（上传时执行，防伪造文件喂给 `tshark`）：
  - `d4 c3 b2 a1` / `a1 b2 c3 d4`（经典 libpcap，微秒级）
  - `4d 3c b2 a1` / `a1 b2 3c 4d`（经典 libpcap，纳秒级）
  - `0a 0d 0d 0a`（PCAPNG Section Header Block）
  - 魔数不匹配直接返回 `422` 提示「文件内容不是有效的 PCAP/PCAPNG 抓包格式」。

### 3.2 路径隔离与进程安全
- **物理隔离**：PCAP 字节绝不写入 `self.root`（防止 DSH `read`/`grep` 误读二进制），而是写入 `self.root.parent / "pcaps"`，模型只能通过 `file_id`（对照 `self.pcap_files` 白名单）引用，绝不接受路径参数。
- **单回合上限**：最多挂载本对话最近的 `MAX_READABLE_PCAPS = 4` 个 PCAP 文件（足够覆盖客户端+防火墙+服务端多点联合排查）。
- **子进程防注入与防卡死**：
  - 严格 `subprocess.run([tshark_bin, ...], shell=False, capture_output=True, timeout=20)`；
  - 始终传 `-n` 禁止反查域名/服务名，避免触发外网 DNS 请求或卡顿；
  - 始终传 `-o tcp.calculate_timestamps:TRUE` 启用 TCP 流相对时间戳与增量计算；
  - 单文件最大分析帧数保护 `MAX_SCAN_FRAMES = 100_000`（超限时自动截断并显式标记 `truncated: true`，告知模型仅覆盖前 10 万帧，严禁推断后续无异常）。
- **受控 Display Filter 校验**：`assistant__pcap_inspect` 优先使用结构化筛选字段（`stream_id` / `ip` / `port` / `protocol` / `anomaly_only` / `frame_start` / `frame_end`）；可选 `display_filter` 仅允许长度 ≤ 240 且匹配安全字符白名单 `[A-Za-z0-9_.\-:=!<>&|()\[\],'" /]`，语法错误直接友好返回给模型修正。
- **敏感信息脱敏**：默认不抽取 HTTP Cookie / Authorization / Set-Cookie / Body 载荷；HTTP URI 仅保留路径并剥离敏感 query 参数（`token`/`password`/`secret`/`key`/`auth`）；所有输出字符串统一过凭据脱敏规则。

---

## 4. 三大只读原生工具设计

工具命名采用 `assistant__pcap_*` 前缀，复用现有 [evidence.py](file:///c:/Users/wangd/PycharmProjects/PythonProject/netops-agent/src/apps/assistant/backend/evidence.py) 的 `app_id = tool.split("__", 1)[0]` 机制（自动归属 `assistant` 权限域，无需新建应用包或改动权限表），每次调用自动沉淀为不可变 `[evidence-xxxx]` 证据。

### 工具 1：`assistant__pcap_summary`（全局体检与异常聚合）
- **触发条件**：本对话存在 ≥1 个 PCAP 附件时自动装配。
- **输入参数**：
  - `file_id: string`（必填，来自消息附件清单）
  - `focus_ip?: string`（可选，仅聚焦涉及某 IP 的流量）
  - `focus_port?: int`（可选，仅聚焦涉及某端口的流量）
- **底层实现**：单遍 `tshark -n -r <file> -T fields` 流式提取核心字段 + Python 确定性状态机聚合（O(N) 扫一遍即得全貌）。
- **返回结构（严格 ≤ 21 KB）**：
  - `file`: `{file_id, name, size_bytes, packets_total, analyzed_packets, truncated, duration_seconds, start_time, end_time}`
  - `protocols`: Top 10 协议分布（`protocol, packets, bytes, pct`）
  - `latency_profile`:
    - `tcp_handshake_rtt_ms`: `{samples, min, p50, p95, max}`（纯网络 RTT）
    - `app_response_ms`: `{samples, min, p50, p95, max}`（TCP 建连后客户端首请求到服务端首业务回包的耗时 + HTTP `http.time`，直接区分**网慢 vs 应用慢**）
    - `dns_rtt_ms`: `{samples, min, p50, p95, max}`
  - `anomalies`: 按严重度（`critical > warning > info`）和频次排序的确定性异常列表（最多 15 类），每项含 `{kind, severity, title, count, affected_streams, sample_frames, detail}`：
    - `tcp_syn_no_response`：只发 SYN 未收到 SYN-ACK（含重试次数与目的 IP:Port）
    - `tcp_rst_by_server` / `tcp_rst_by_client`：明确区分由服务端拒连/重置还是客户端主动重置
    - `tcp_retransmission`：重传数、重传率 %、Fast Retransmit 数、Top 重传流
    - `tcp_zero_window`：明确标出哪一侧通告 ZeroWindow（接收端处理不过来）
    - `tcp_out_of_order` / `tcp_lost_segment` / `tcp_dup_ack`
    - `icmp_pmtu_needed`（Type 3 Code 4）/ `icmp_unreachable` / `icmp_ttl_exceeded`
    - `dns_error`（NXDOMAIN / SERVFAIL / REFUSED / 无应答查询）
    - `tls_alert`（含具体 Alert 描述与 SNI）/ `tls_handshake_incomplete`
    - `http_error`（4xx/5xx 统计）/ `high_app_latency`（网络 RTT 低但应用响应 > 500 ms）
  - `top_flows`: Top 12 会话（**异常流强制置顶**，其余按包数降序），含：`stream_id, proto, client, server, packets, bytes, state, retrans, dup_ack, rst_by, zero_win_by, handshake_rtt_ms, app_latency_ms, client_ttl, server_ttl, first_frame, last_frame`
  - `verdict_facts`: 3–6 条纯事实提炼句（不含主观猜测），方便模型与前端直接引用。

### 工具 2：`assistant__pcap_inspect`（受控按流/条件帧级钻取）
- **触发条件**：本对话存在 ≥1 个 PCAP 附件时自动装配。
- **输入参数**：
  - `file_id: string`（必填）
  - `stream_id?: int`（推荐，直接钻取 `pcap_summary` 里的某条异常 TCP/UDP 流）
  - `protocol?: "tcp" | "udp" | "icmp" | "dns" | "tls" | "http"`
  - `ip?: string`、`port?: int`
  - `anomaly_only?: bool`（仅看异常帧：重传/RST/ZeroWindow/ICMP 报错/TLS Alert/DNS 错）
  - `frame_start?: int`、`frame_end?: int`
  - `display_filter?: string`（受控高级过滤，经字符白名单校验）
  - `limit?: int`（默认 40，最大 80）
- **返回结构（严格 ≤ 21 KB）**：
  - `filter_applied`: 实际生效的 Wireshark Display Filter（透明可复现，网工可直接复制到本地 Wireshark）
  - `matched_total`、`returned`、`truncated`
  - `frames`: 精简帧列表 `[{frame, rel_ms, src, dst, proto, len, ttl, flags, seq, ack, win, payload_len, rtt_ms, expert, summary}]`
  - `stream_summary`（当指定 `stream_id` 时附加：双向包数/字节数、状态转换时间线、握手 RTT、最大应用响应间隔、观测到的最大帧长用于排查 MTU）。

### 工具 3：`assistant__pcap_compare`（双端抓包对齐定界）
- **触发条件**：仅当本对话存在 **≥2 个 PCAP 附件** 时自动装配。
- **输入参数**：
  - `source_file_id: string`（发送端/客户端侧抓包）
  - `target_file_id: string`（接收端/服务端/防火墙对侧抓包）
  - `ip?: string`、`port?: int`、`protocol?: "tcp" | "udp" | "icmp"`
- **对齐算法**：
  - 先用精确五元组 + 序列特征对齐：
    - TCP：`(src_ip, dst_ip, src_port, dst_port, tcp.seq, tcp.len, flags_core)`
    - UDP/ICMP：`(proto, src_ip, dst_ip, ip.id, len)`
  - 若精确五元组匹配率为 0（典型 NAT 场景），自动回退到 NAT 感知签名 `(proto, dst_port_or_icmp_seq, tcp.seq, tcp.len, ip.id)` 并显式标注 `nat_detected: true` + 展示源/目地址改写对照！
- **返回结构（严格 ≤ 21 KB）**：
  - `matched_count`、`only_in_source_count`（正向中途丢包）、`only_in_target_count`（反向丢包或仅对侧存在）
  - `loss_rate_pct`、`ttl_delta`（如 `-2` 表示中间经过 2 跳三层转发）
  - `size_profile`（对比丢弃包与成功包的平均/最大包长——一眼识别 MTU/大包丢弃）
  - `sample_dropped_frames`（正向未到达对端的代表帧号/时间/长度/Flags）
  - `sample_return_dropped_frames`（反向未回达源端的代表帧号）
  - `nat_translation`（若检测到 NAT 改写，列出观测到的地址端口映射）
  - `verdict_facts`: 纯确定性定界结论（如「源端发出 10 个 TCP 包，目的端仅收到 6 个，丢包率 40%，且丢失包均为 1500B 大包，TTL 减少 2 跳」）。

---

## 5. 与排障引擎闭环（SKILL.md 与轨迹）

1. **更新 [SKILL.md](file:///c:/Users/wangd/PycharmProjects/PythonProject/netops-agent/src/apps/assistant/skills/network-diagnosis/SKILL.md)**，新增「抓包取证（PCAP）联合排障规范」：
   - 对话含 PCAP 附件时，第一步必须先调 `assistant__pcap_summary` 建立抓包事实，严禁凭文件名猜测；
   - 将异常流进一步用 `assistant__pcap_inspect(stream_id=...)` 取到具体帧号后，才可将假设树对应项标 `confirmed`（引用 `[evidence-xxxx]` + 帧号 `#N`）；
   - 双端抓包直接优先调 `assistant__pcap_compare` 一刀切开“中间网络丢”还是“对端收到了但慢/拒”；
   - 若抓包指向网络侧丢包（SYN 无应答 / PMTU / 双端丢包），顺手把抓包里的五元组带入 `topology__trace_path`、`device_access__run` 或 `device_access__delta_sample`，形成“数据面抓包 + 控制面设备配置”双证据闭环。
2. **进度与轨迹人话化**：
   - [progress.py](file:///c:/Users/wangd/PycharmProjects/PythonProject/netops-agent/src/apps/assistant/backend/progress.py)：`assistant__pcap_summary` → 「抓包全局体检」、`assistant__pcap_inspect` → 「抓包帧级钻取」、`assistant__pcap_compare` → 「双端抓包对齐对比」。
   - [tool_trace.py](file:///c:/Users/wangd/PycharmProjects/PythonProject/netops-agent/src/apps/assistant/backend/tool_trace.py) & [traceFormat.ts](file:///c:/Users/wangd/PycharmProjects/PythonProject/netops-agent/web/react_frontend/src/utils/traceFormat.ts)：展示可读文件名、流号或对比文件对。

---

## 6. 前端 UI 设计（冷静极简风格）

与现有 `HypothesisBoard`、`ChatBaselineDiffCard`、`ChatDeltaSampleCard` 保持完全一致的视觉语言（白底 `#ffffff` + `#e2e8f0` 细边 + `#f8fafc` 标题带 + 等宽 `tabular-nums` 数字）：

1. **上传入口改造**（[InputArea.tsx](file:///c:/Users/wangd/PycharmProjects/PythonProject/netops-agent/web/react_frontend/src/components/InputArea.tsx) & [AttachmentIcon.tsx](file:///c:/Users/wangd/PycharmProjects/PythonProject/netops-agent/web/react_frontend/src/components/AttachmentIcon.tsx)）：
   - `ACCEPT` 增加 `.pcap,.pcapng,.cap`；
   - PCAP 校验上限 50 MB（并给出清晰提示），配专属抓包图标。
2. **新增 `ChatPcapCard.tsx` + `ChatPcapCard.css`**（挂载于 [EvidenceLinks.tsx](file:///c:/Users/wangd/PycharmProjects/PythonProject/netops-agent/web/react_frontend/src/components/EvidenceLinks.tsx)）：
   - **`pcap_summary` 视图**：
     - 头部：`抓包分析 · <文件名> · <包数> 包 · <时长>s` + 右侧「原始证据」按钮；
     - 延迟定责对比条（存在样本时显示）：`网络握手 RTT (p50/max)` vs `应用响应耗时 (p50/max)`，一眼辨明网慢还是应用慢；
     - 异常发现区：红/琥珀色冷静胶囊，展示异常类型、计数与样本帧号（`#1, #4, #9`）；
     - 关键会话表（可折叠/默认展示 Top 6，含异常流）：`流 # | 会话五元组 | 状态 | 重传 | 握手 RTT | 应用耗时`。
   - **`pcap_compare` 视图**：
     - 头部：`双端抓包对齐 · <源包> ⇄ <对端包>` + 右侧「原始证据」按钮；
     - 4 格精简指标带：`双端匹配` / `源→对端丢失` / `对端→源丢失` / `TTL 跳数差`（如检测到 NAT 显示 NAT 标记）；
     - 丢包特征摘要（如是否集中在大包）与代表丢包帧号。

---

## 7. 实施拆分与严格验收标准

| 阶段 | 交付项 | 验收标准 |
|---|---|---|
| 1. 核心引擎 | `pcap_analyzer.py`（tshark 自动发现、魔数校验、单遍流式 summary/inspect/compare、脱敏与 24KB 截断） | 构造 5 份真实 libpcap 二进制测试夹具（SYN 黑洞、Server RST、应用慢+ZeroWindow、PMTU 黑洞、双端丢包+TTL 差），真实 `tshark` 实跑单测全部精准通过 |
| 2. 附件与工作区 | `attachments.py`、`api.py`、`workspace.py`、`diagnostic_workspace.py`、`progress.py`、`tool_trace.py`、`SKILL.md` | 魔数非法 422 拦截；50MB 限额生效；PCAP 落在 `self.root.parent/pcaps` 隔离目录；无 PCAP 对话不暴露工具；有 ≥2 PCAP 自动开放 `pcap_compare` |
| 3. 前端与卡片 | `InputArea.tsx`、`AttachmentIcon.tsx`、`ChatPcapCard.tsx/.css`、`EvidenceLinks.tsx`、`traceFormat.ts` | ESLint 0 警告、Vitest 全过、`check:utf8` 与 `vite build` 成功 |
| 4. 发布与实机验收 | 升级 `assistant` 应用包并重启服务栈；浏览器实机上传真实 `.pcap`（单包异常 + 双端对比）完成全链路问答 | 0 个 HTTP 4xx/5xx；`ChatPcapCard` 渲染完整清晰（附实机截图审阅）；Agent 引用帧号并正确驱动假设树收敛 |

---

## 8. 风险与边界说明

1. **部署环境依赖 `tshark`**：当前 Windows 主机已安装 `Wireshark 4.6.4 (tshark.exe)`；若后续迁移至 Linux/Docker 生产环境，只需在镜像中安装 `tshark` 包（`apt install -y tshark`，无需 GUI）。缺失 `tshark` 时引擎会优雅降级返回明确提示，不导致问答崩溃。
2. **加密流量边界**：HTTPS/TLS 加密载荷本身不可解密，但引擎仍能精准诊断 **TCP 层（SYN/RST/重传/ZeroWindow/RTT）、DNS 层、TLS 握手与 Alert 层（含明文 SNI 与握手失败原因）**——覆盖生产排障 90%+ 的真实定位需求。
3. **超大抓包（>10 万帧）**：默认流式扫描前 10 万帧并在结果中明确标注 `truncated: true`，避免拖垮 Worker；同时支持通过 `focus_ip` / `focus_port` 下推给 `tshark -Y` 预过滤，从而对大文件中的特定会话做 100% 全量精查。
