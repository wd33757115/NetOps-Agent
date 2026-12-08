"""Live, read-only diagnosis logins with the turn's own topology answers as context.

Which devices a turn may log into is bounded by the account's credentials and the
command policy, not by this turn's analysis: the topology answers instead supply
the platform of each named device, so commands and paging match the dialect. The
device-access App runs every call through a platform-controlled, audited session;
this workspace adds the evidence citation. A turn has no device or command count:
it is limited by the tokens it spends (the run's budget).
"""

import ipaddress
from threading import Lock

from src.platform.clock import beijing, in_beijing
from src.platform.device_access.catalog import TERMINAL_PREPARATION
from src.platform.tools import registry

from src.platform.authorization.client import authorize_worker

from . import automation, docset_scope, evidence, pcap_analyzer
from .repository import now as _now
from .workspace import DIAGNOSIS_SKILL, LIBRARY_DOCS_SKILL, READING_SKILL, DocumentWorkspace

RUN = "device_access__run"
DELTA = "device_access__delta_sample"
COMPARE = "device_access__compare_baseline"
ROWS = "device_access__compare_rows"
BASELINE = "inspection__read_baseline"
UPDATE_HYPOTHESES = "update_hypotheses"
PCAP_SUMMARY = "assistant__pcap_summary"
PCAP_INSPECT = "assistant__pcap_inspect"
PCAP_COMPARE = "assistant__pcap_compare"
PCAP_TOOLS = frozenset({PCAP_SUMMARY, PCAP_INSPECT, PCAP_COMPARE})
PCAP_SUMMARY_DEFINITION = {
    "name": PCAP_SUMMARY,
    "label": "抓包全局体检",
    "description": (
        "用确定性协议分析引擎（tshark）对用户上传的离线 PCAP/PCAPNG 做单遍全局体检（只读，不碰网络设备）。"
        "输出协议分布、网络握手 RTT vs 应用响应耗时对比、确定性异常聚合（SYN 无应答、Server/Client RST、"
        "TCP 重传率、ZeroWindow、PMTU 黑洞、ICMP 不可达、DNS 错/超时、TLS Alert、HTTP 4xx/5xx）以及异常置顶的 Top 12 会话与样本帧号。"
        "分析抓包附件时必须优先调用本工具，严禁靠文件名猜测。"
    ),
    "input_schema": {
        "type": "object",
        "properties": {
            "file_id": {"type": "string", "description": "本对话上传的抓包附件 file_id（见消息附件清单）"},
            "focus_ip": {"type": "string", "description": "可选，仅聚焦涉及该 IPv4/IPv6 地址的流量"},
            "focus_port": {"type": "integer", "minimum": 1, "maximum": 65535, "description": "可选，仅聚焦涉及该 TCP/UDP 端口的流量"},
        },
        "required": ["file_id"],
        "additionalProperties": False,
    },
}
PCAP_INSPECT_DEFINITION = {
    "name": PCAP_INSPECT,
    "label": "抓包帧级钻取",
    "description": (
        "对用户上传的离线抓包按流号（stream_id）、IP、端口、协议、异常标记、帧范围或受控 Wireshark display_filter "
        "做帧级时间线钻取（返回帧号、相对毫秒、Flags/Seq/Ack/Win/TTL、RTT、Expert 诊断与脱敏摘要，并给出可复现的过滤表达式）。"
    ),
    "input_schema": {
        "type": "object",
        "properties": {
            "file_id": {"type": "string", "description": "本对话上传的抓包附件 file_id"},
            "stream_id": {"type": "integer", "minimum": 0, "description": "推荐：从 pcap_summary 中取到的 tcp.stream / udp.stream 编号"},
            "protocol": {"type": "string", "enum": ["tcp", "udp", "icmp", "dns", "tls", "http"], "description": "可选协议筛选"},
            "ip": {"type": "string", "description": "可选 IPv4/IPv6 地址筛选"},
            "port": {"type": "integer", "minimum": 1, "maximum": 65535, "description": "可选 TCP/UDP 端口筛选"},
            "anomaly_only": {"type": "boolean", "description": "仅看重传/RST/ZeroWindow/ICMP报错/TLS Alert/DNS错/HTTP错等异常帧"},
            "frame_start": {"type": "integer", "minimum": 1, "description": "起始帧号（含）"},
            "frame_end": {"type": "integer", "minimum": 1, "description": "结束帧号（含）"},
            "display_filter": {"type": "string", "maxLength": 240, "description": "可选受控 Wireshark 显示过滤器（如 tcp.flags.reset == 1）"},
            "limit": {"type": "integer", "minimum": 1, "maximum": 80, "description": "最多返回帧数（默认 40，上限 80）"},
        },
        "required": ["file_id"],
        "additionalProperties": False,
    },
}
PCAP_COMPARE_DEFINITION = {
    "name": PCAP_COMPARE,
    "label": "双端抓包对齐对比",
    "description": (
        "对比客户端/发送端与服务端/防火墙对侧的两份离线抓包，自动按五元组与序列特征对齐（支持 NAT 地址改写穿透），"
        "精确算出正向丢包数/丢包率、反向丢包数、TTL 跳数差以及丢包尺寸分布（一眼识别 MTU 大包丢弃）。"
    ),
    "input_schema": {
        "type": "object",
        "properties": {
            "source_file_id": {"type": "string", "description": "源端（客户端/入口侧）抓包附件 file_id"},
            "target_file_id": {"type": "string", "description": "对端（服务端/出口侧）抓包附件 file_id"},
            "ip": {"type": "string", "description": "可选 IPv4/IPv6 地址筛选"},
            "port": {"type": "integer", "minimum": 1, "maximum": 65535, "description": "可选端口筛选"},
            "protocol": {"type": "string", "enum": ["tcp", "udp", "icmp"], "description": "可选传输层协议筛选"},
        },
        "required": ["source_file_id", "target_file_id"],
        "additionalProperties": False,
    },
}
HYPOTHESIS_STATUSES = frozenset({"pending", "testing", "confirmed", "likely", "eliminated"})
HYPOTHESES_DEFINITION = {
    "name": UPDATE_HYPOTHESES,
    "label": "更新诊断假设树",
    "description": (
        "维护本轮网络排障的动态假设账本与二分切入策略（纯推理状态记录，不访问任何设备）。"
        "排障启动时先列出 2–6 个主要根因假设（H1..H6）与切入策略（≥3 跳路径优先二分直切中点/防火墙/NAT边界）；"
        "每拿到关键证据后调用本工具更新状态：仅当拿到直接观测铁证（如看到具体阻断规则/黑洞路由/错包增长）才标 confirmed；"
        "靠排除法收敛但未直接登录验证的推断（如服务器主机侧/未纳管设备）必须标 likely，严禁标 confirmed。"
    ),
    "input_schema": {
        "type": "object",
        "properties": {
            "strategy": {
                "type": "string",
                "maxLength": 200,
                "description": "当前排查切入策略（如：路径二分先切 USG-1 防火墙边界，再核查 AR-1 回程路由）",
            },
            "items": {
                "type": "array",
                "minItems": 1,
                "maxItems": 8,
                "items": {
                    "type": "object",
                    "properties": {
                        "id": {
                            "type": "string",
                            "pattern": "^H[1-9][0-9]?$",
                            "description": "假设编号，如 H1、H2、H3",
                        },
                        "title": {
                            "type": "string",
                            "minLength": 2,
                            "maxLength": 120,
                            "description": "简明的根因假设描述",
                        },
                        "status": {
                            "type": "string",
                            "enum": ["pending", "testing", "confirmed", "likely", "eliminated"],
                            "description": "pending=待验证, testing=验证中, confirmed=直接铁证已证实, likely=排除法高概率候选(缺直接证据), eliminated=已排除",
                        },
                        "target": {
                            "type": "string",
                            "maxLength": 80,
                            "description": "关联设备、接口或边界（如 USG-1 / 192.168.79.12）",
                        },
                        "reason": {
                            "type": "string",
                            "maxLength": 240,
                            "description": "当前判据、证伪依据或下一步判别动作",
                        },
                        "evidence_ids": {
                            "type": "array",
                            "maxItems": 4,
                            "items": {"type": "string", "maxLength": 80},
                            "description": "支撑该状态的证据编号（如 evidence-xxxx）",
                        },
                    },
                    "required": ["id", "title", "status"],
                    "additionalProperties": False,
                },
            },
        },
        "required": ["items"],
        "additionalProperties": False,
    },
}
TOPOLOGY_TABLES = "topology__device_tables"
SCOPE_TOOLS = frozenset({
    "topology__trace_path",
    "topology__locate",
    TOPOLOGY_TABLES,
    "topology__compare_snapshots",
})
SERVER_FIELDS = ("platform", "platforms", "turn_id")


def _normalize_platform(value) -> str | None:
    """从拓扑实采的 platform/os_family/profile_id 提取已注册 CLI 方言（只读配置表，不硬编码厂商映射）。"""
    candidates = []
    if isinstance(value, dict):
        for key in ("cli", "os_family", "platform", "profile_id"):
            item = value.get(key)
            if isinstance(item, str) and item.strip():
                candidates.append(item.strip().lower())
    elif isinstance(value, str) and value.strip():
        candidates.append(value.strip().lower())
    if not candidates:
        return None
    for text in candidates:
        if text in TERMINAL_PREPARATION:
            return text
    try:
        from src.apps.topology.backend.collectors import families

        rows = [row for row, _ in families.signatures()]
    except Exception:
        rows = []
    for text in candidates:
        for row in rows:
            cli = row.get("cli")
            if cli in TERMINAL_PREPARATION and text in {
                (row.get("id") or "").lower(),
                (row.get("profile_id") or "").lower(),
            }:
                return cli
    return None


def devices_in(value):
    """Every collected device named anywhere in a topology answer."""
    if isinstance(value, dict):
        own = [value] if value.get("collected") and value.get("address") else []
        return own + [d for item in value.values() for d in devices_in(item)]
    if isinstance(value, list):
        return [d for item in value for d in devices_in(item)]
    return []


class DiagnosticWorkspace(DocumentWorkspace):
    active_diagnostics = True

    def __init__(self, actor_id, *, run_id, **kwargs):
        super().__init__(actor_id, **kwargs)
        self.run_id = run_id
        self.scope = {}  # management address -> identified platform
        self.hypotheses = {"strategy": "", "items": []}  # 实时动态假设账本
        self.automation = set()  # Skill/Workflow tools offered this turn
        self.skills_dir = None  # the turn's DSH skill root, when it has one
        self.lock = Lock()

    def definitions(self):
        definitions = super().definitions()
        available = registry.available_tools(
            actor_id=self.actor_id, names={RUN, DELTA, COMPARE, ROWS, BASELINE, *automation.NAMES}
        )
        offered = self.automation_tools(
            [tool for tool in available if tool["name"] in automation.NAMES]
        )
        available = [tool for tool in available if tool["name"] not in automation.NAMES]
        has_baseline = any(tool["name"] == BASELINE for tool in available)
        extra = [tool for tool in available if tool["name"] in {RUN, DELTA}
                 or (tool["name"] in {COMPARE, ROWS} and has_baseline)]
        for tool in extra:
            schema = tool["input_schema"]
            for field in SERVER_FIELDS:
                schema["properties"].pop(field, None)
                if field in schema.get("required", []):
                    schema["required"].remove(field)
            scope = "本轮已读取或拓扑命中的"
            tool["description"] += (
                f"。查{scope}设备的基线与本轮已读现场输出，不登录设备，不占命令预算"
                if tool["name"] == ROWS
                else "。登录任意已配置凭据的设备；经拓扑识别出 platform 的设备由平台建连自动关分页（无需占用命令名额），"
                "仅未识别平台（platform 为空）时才需在首条手写关分页命令："
                "comware 发 screen-length disable，vrp 发 screen-length 0 temporary，"
                "ios/iosxe/nxos 发 terminal length 0；按平台写命令（comware/vrp 用 display，ios/nxos 用 show）"
            )
        pcap_tools = []
        pcap_count = self._pcap_count()
        if pcap_count >= 1:
            pcap_tools.extend([PCAP_SUMMARY_DEFINITION, PCAP_INSPECT_DEFINITION])
        if pcap_count >= 2:
            pcap_tools.append(PCAP_COMPARE_DEFINITION)
        return [*definitions, HYPOTHESES_DEFINITION, *pcap_tools, *extra, *offered]

    def _pcap_count(self) -> int:
        if self.pcap_files:
            return len(self.pcap_files)
        return sum(
            1
            for item in self.attachments
            if item.get("type") == "pcap" and not item.get("unavailable") and not item.get("dropped")
        )

    def automation_tools(self, tools):
        """Skill and Workflow tools for accounts that may execute (admin, operator).

        What the account may run is written as a DSH skill root; DSH lists it in the
        session's skill catalog and its ``skill`` tool loads one before the model acts.
        """
        self.automation, self.skills_dir = set(), None
        # Read-only guidance skills run nothing and are offered to every user on demand.
        reading = [DIAGNOSIS_SKILL]
        if self.files or self.attachment_files:
            reading.append(LIBRARY_DOCS_SKILL)
        if self.docset_catalog:
            reading.append(READING_SKILL)
        executable = bool(tools) and automation.can_execute(
            authorize_worker(self.actor_id, "assistant")
        )
        skills = automation.chat_skills(self.actor_id) if executable else []
        workflows = automation.chat_workflows() if executable else []
        if self.root is not None and (skills or workflows or reading):
            self.skills_dir = automation.write_skill_catalog(
                self.root.parent / "skills", skills, workflows, reading
            )
        if not skills and not workflows:
            return []
        offered = []
        for tool in tools:
            properties = tool["input_schema"]["properties"]
            if tool["name"] == automation.RUN_SKILL:
                if not skills:
                    continue
                properties["skill"]["enum"] = [skill["name"] for skill in skills]
            elif tool["name"] == automation.START_WORKFLOW:
                if not workflows:
                    continue
                properties["workflow"]["enum"] = [flow["name"] for flow in workflows]
                # Attachments come from the conversation, filled in by the server.
                properties.pop("attachments", None)
                tool["input_schema"].get("$defs", {}).pop("Attachment", None)
            elif not workflows:
                continue
            tool["description"] += "；先用 skill 工具加载对应技能的说明，按说明填写参数"
            offered.append(tool)
        self.automation = {tool["name"] for tool in offered}
        return offered

    def widen(self, result):
        """Remember each device's identified platform from a topology answer; an
        unidentified device stays out, its commands are then judged by text alone."""
        with self.lock:
            added = []
            for device in devices_in(result):
                platform = _normalize_platform(device.get("platform"))
                if platform and device["address"] not in self.scope:
                    self.scope[device["address"]] = platform
                    added.append(device["address"])
            return added

    def open_for_devices(self, addresses):
        """Doc sets covering the devices a topology answer named: the version a device
        runs when the library has it, else the newest. Titles of what was opened."""
        if not self.docset_catalog or not addresses or len(self.mounted) >= docset_scope.LIMIT:
            return []
        opened = []
        for device in docset_scope.inventory(addresses):
            matches = [d for d in self.docset_catalog if docset_scope.for_device(device, d)]
            running = (device.get("os_version") or "").replace(" ", "").casefold()
            exact = [
                d for d in matches
                if (version := d["metadata"].get("software_version", "").casefold())
                and running.startswith(version)
            ]
            newest = sorted(matches, key=lambda d: d["created_at"], reverse=True)
            for docset in (exact or newest)[:1]:
                if any(d["id"] == docset["id"] for d in self.mounted.values()):
                    continue
                if len(self.mounted) >= docset_scope.LIMIT:
                    break
                if not self.cache_ready(docset):
                    continue  # Never build a cache inside a tool's time limit.
                prefix = self.mount(docset, "device")
                opened.append(f"{docset['title']}（目录 {prefix}）")
        if opened:
            self.write_docsets()
        return opened

    def update_hypotheses(self, arguments):
        """Record or update this turn's diagnosis hypothesis tree (pure reasoning state)."""
        self.check()
        if not isinstance(arguments, dict) or not isinstance(arguments.get("items"), list):
            raise ValueError("items 必须为非空假设列表")
        strategy = str(arguments.get("strategy") or "").strip()[:200]
        cleaned = []
        seen_ids = set()
        for raw in arguments["items"][:8]:
            if not isinstance(raw, dict):
                continue
            hid = str(raw.get("id") or "").strip().upper()[:8]
            title = str(raw.get("title") or "").strip()[:120]
            status = str(raw.get("status") or "").strip()
            if not hid or not title or status not in HYPOTHESIS_STATUSES or hid in seen_ids:
                continue
            seen_ids.add(hid)
            entry = {"id": hid, "title": title, "status": status}
            target = str(raw.get("target") or "").strip()[:80]
            if target:
                entry["target"] = target
            reason = str(raw.get("reason") or "").strip()[:240]
            if reason:
                entry["reason"] = reason
            ev_ids = raw.get("evidence_ids")
            if isinstance(ev_ids, list):
                valid_ev = [str(e).strip()[:80] for e in ev_ids[:4] if isinstance(e, str) and e.strip()]
                if valid_ev:
                    entry["evidence_ids"] = valid_ev
            cleaned.append(entry)
        if not cleaned:
            raise ValueError("至少需要 1 条有效假设（需包含 id/title/status）")
        snapshot = {"strategy": strategy, "items": cleaned}
        with self.lock:
            self.hypotheses = snapshot
        counts = {
            s: sum(1 for item in cleaned if item["status"] == s)
            for s in ("confirmed", "likely", "testing", "eliminated", "pending")
        }
        parts = []
        if counts["confirmed"]:
            parts.append(f"{counts['confirmed']} 已证实")
        if counts["likely"]:
            parts.append(f"{counts['likely']} 高概率候选")
        if counts["testing"]:
            parts.append(f"{counts['testing']} 验证中")
        if counts["eliminated"]:
            parts.append(f"{counts['eliminated']} 已排除")
        if counts["pending"]:
            parts.append(f"{counts['pending']} 待验证")
        summary = f"假设树（{len(cleaned)} 项）：" + " · ".join(parts)
        return {"ok": True, "summary": summary, **snapshot}

    def invoke(self, name, arguments):
        if name == UPDATE_HYPOTHESES:
            return self.update_hypotheses(arguments)
        if name in PCAP_TOOLS:
            return self._invoke_pcap(name, arguments)
        if name == ROWS:
            return self.rows(arguments)
        if name in automation.NAMES:
            return self.automate(name, arguments)
        if name not in {RUN, DELTA, COMPARE}:
            result = super().invoke(name, arguments)
            if name in SCOPE_TOOLS:
                opened = self.open_for_devices(self.widen(result["data"]))
                if opened:
                    result["notice"] += (
                        "。已按路径上设备的型号展开产品文档集：" + "、".join(opened)
                    )
            return result
        self.check()
        if name == RUN:
            allowed = {"host", "commands", "purpose", "allow_large"}
        elif name == DELTA:
            allowed = {"host", "commands", "interval_seconds", "trigger_command", "purpose"}
        else:
            allowed = {"hosts", "purpose"}
        if set(arguments) - allowed:
            raise PermissionError("Platform and turn are filled by the server")
        requested = [arguments.get("host", "")] if name in {RUN, DELTA} else arguments.get("hosts") or []
        try:
            hosts = [str(ipaddress.ip_address(str(host).strip())) for host in requested]
            hosts = list(dict.fromkeys(hosts))
        except ValueError:
            raise PermissionError("需要设备管理地址") from None
        if not hosts:
            raise PermissionError("需要设备管理地址")
        with self.lock:
            # The platform is context, not authorization: a device nothing
            # identified stays None (commands are judged by text alone).
            platforms = {host: self.scope.get(host) for host in hosts}
        missing = [host for host, plat in platforms.items() if not plat]
        if missing and TOPOLOGY_TABLES in self.evidence_tools:
            resolved = {}
            for host in missing:
                try:
                    snap = registry.invoke(
                        TOPOLOGY_TABLES,
                        {"address": host, "table": "summary"},
                        actor_id=self.actor_id,
                    )
                except Exception:
                    continue
                plat = _normalize_platform(
                    snap.get("platform") if isinstance(snap, dict) else None
                )
                if plat:
                    resolved[host] = plat
            if resolved:
                with self.lock:
                    for host, plat in resolved.items():
                        self.scope.setdefault(host, plat)
                        platforms[host] = self.scope[host]
        server = (
            {"host": hosts[0], "platform": platforms[hosts[0]]}
            if name in {RUN, DELTA}
            else {"hosts": hosts, "platforms": platforms}
        )
        result = in_beijing(
            registry.invoke(
                name, {**arguments, **server, "turn_id": self.run_id}, actor_id=self.actor_id
            )
        )
        if name == RUN:
            self._stage_truncated_outputs(result)
        reference = evidence.capture(name, result)
        self.business_evidence[reference["id"]] = reference
        return {
            "data": result,
            "citation": reference["citation"],
            "retrieved_at": reference["retrieved_at"],
            "notice": "本轮只读命令的现场观测；未执行的命令不能作为证据，登录失败不得重试。",
        }

    def _stage_truncated_outputs(self, result):
        """Write full redacted outputs of truncated live commands into live/ for read/grep."""
        if not isinstance(result, dict) or self.root is None:
            return
        host = result.get("host")
        if not host:
            return
        from src.apps.device_access.backend import live_outputs

        retrieved_at = beijing(_now())
        for item in result.get("commands") or []:
            if not (
                isinstance(item, dict)
                and item.get("output_truncated")
                and item.get("failure_code") is None
            ):
                continue
            command = item.get("command")
            stored = live_outputs.get(self.run_id, host, command) if command else None
            if not stored:
                continue
            full_output, observed_at = stored
            observed = in_beijing(observed_at) if observed_at is not None else result.get("observed_at")
            with self.lock:
                staged = self.stage_live_output(
                    host,
                    command,
                    full_output,
                    observed_at=observed,
                    retrieved_at=retrieved_at,
                )
            if staged is None:
                continue
            item["full_output_file"] = staged["file"]
            item["full_output_lines"] = staged["lines"]
            incomplete = item.get("output_complete") is False
            tail_hint = (
                "（设备输出超采集上限已被截断，切勿推断缺失项不存在）"
                if incomplete
                else ("（文件内容已截断至上限）" if staged["truncated"] else "")
            )
            item["note"] = (
                f"输出较长，这里是开头部分；完整脱敏输出已写入本轮工作区 {staged['file']}"
                f"（共 {staged['lines']} 行{tail_hint}），可用 read（如设 offset 跳到末尾看最新日志"
                f"或错误计数）和 grep 检索，引用格式 [{staged['file']}:L起-L止]；"
                "也可用 device_access__compare_rows 按关键词查"
            )

    def automate(self, name, arguments):
        """Run a Skill or a Workflow for the user; the answer cites what it returned."""
        self.check()
        if name not in self.automation:
            raise PermissionError("Tool is outside this turn's contract")
        if name == automation.START_WORKFLOW:
            arguments = {
                **{key: value for key, value in arguments.items() if key != "attachments"},
                "attachments": [
                    {"file_id": item["file_id"], "name": item["name"], "current": item.get("current", False)}
                    for item in self.attachments if not item.get("unavailable")
                ],
            }
        result = in_beijing(registry.invoke(name, arguments, actor_id=self.actor_id))
        reference = evidence.capture(name, result)
        self.business_evidence[reference["id"]] = reference
        return {
            "data": result,
            "citation": reference["citation"],
            "retrieved_at": reference["retrieved_at"],
            "notice": "这是本轮按用户要求执行的结果；下载链接原样提供给用户。",
        }

    def _resolve_pcap(self, file_id):
        fid = str(file_id or "").strip()
        if not fid or fid not in self.pcap_files:
            available = ", ".join(
                f"{item['file_id']}({item['name']})" for item in self.pcap_files.values()
            )
            raise PermissionError(
                f"file_id 不在本轮可用的 PCAP 附件列表中（可用：{available or '无'}）"
            )
        return self.pcap_files[fid]

    def _invoke_pcap(self, name, arguments):
        """Run deterministic offline PCAP analysis on server-staged attachments only."""
        self.check()
        args = arguments if isinstance(arguments, dict) else {}
        try:
            if name == PCAP_SUMMARY:
                entry = self._resolve_pcap(args.get("file_id"))
                result = pcap_analyzer.summarize(
                    entry["path"],
                    file_id=entry["file_id"],
                    filename=entry["name"],
                    size_bytes=entry["size"],
                    focus_ip=args.get("focus_ip"),
                    focus_port=args.get("focus_port"),
                )
            elif name == PCAP_INSPECT:
                entry = self._resolve_pcap(args.get("file_id"))
                result = pcap_analyzer.inspect(
                    entry["path"],
                    file_id=entry["file_id"],
                    filename=entry["name"],
                    stream_id=args.get("stream_id"),
                    protocol=args.get("protocol"),
                    ip=args.get("ip"),
                    port=args.get("port"),
                    anomaly_only=bool(args.get("anomaly_only")),
                    frame_start=args.get("frame_start"),
                    frame_end=args.get("frame_end"),
                    display_filter=args.get("display_filter"),
                    limit=args.get("limit") or pcap_analyzer.DEFAULT_INSPECT_LIMIT,
                )
            else:
                src_entry = self._resolve_pcap(args.get("source_file_id"))
                dst_entry = self._resolve_pcap(args.get("target_file_id"))
                if src_entry["file_id"] == dst_entry["file_id"]:
                    raise pcap_analyzer.PcapError("invalid_request", "双端对比必须选择两份不同的抓包文件")
                result = pcap_analyzer.compare(
                    src_entry["path"],
                    dst_entry["path"],
                    source_file_id=src_entry["file_id"],
                    source_name=src_entry["name"],
                    target_file_id=dst_entry["file_id"],
                    target_name=dst_entry["name"],
                    ip=args.get("ip"),
                    port=args.get("port"),
                    protocol=args.get("protocol"),
                )
        except pcap_analyzer.PcapError as exc:
            result = {
                "status": "unavailable" if exc.code == "tshark_unavailable" else "error",
                "error_code": exc.code,
                "error": exc.message,
            }
        reference = evidence.capture(name, result)
        self.business_evidence[reference["id"]] = reference
        return {
            "data": result,
            "citation": reference["citation"],
            "retrieved_at": reference["retrieved_at"],
            "notice": "本轮离线抓包的确定性解析铁证；结论中请注明具体帧号与证据编号。",
        }

    def rows(self, arguments):
        """Look rows up in this turn's reads of a scoped device; no login."""
        self.check()
        if set(arguments) - {"host", "command", "match", "limit"}:
            raise PermissionError("Turn is filled by the server")
        try:
            host = str(ipaddress.ip_address(str(arguments.get("host", "")).strip()))
        except ValueError:
            raise PermissionError("需要设备管理地址") from None
        from src.apps.device_access.backend import live_outputs

        with self.lock:
            in_scope = host in self.scope
        if not in_scope and not live_outputs.outputs(self.run_id, host):
            raise PermissionError(f"{host} 不在本轮拓扑定位或现场采集范围内")
        result = in_beijing(
            registry.invoke(
                ROWS, {**arguments, "host": host, "turn_id": self.run_id}, actor_id=self.actor_id
            )
        )
        reference = evidence.capture(ROWS, result)
        self.business_evidence[reference["id"]] = reference
        return {
            "data": result,
            "citation": reference["citation"],
            "retrieved_at": reference["retrieved_at"],
            "notice": "按关键词查到的基线与本轮已读取的现场内容；没有再次登录设备。",
        }
