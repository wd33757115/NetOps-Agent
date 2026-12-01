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
from src.platform.tools import registry

from src.platform.authorization.client import authorize_worker

from . import automation, docset_scope, evidence
from .repository import now as _now
from .workspace import DIAGNOSIS_SKILL, LIBRARY_DOCS_SKILL, READING_SKILL, DocumentWorkspace

RUN = "device_access__run"
COMPARE = "device_access__compare_baseline"
ROWS = "device_access__compare_rows"
BASELINE = "inspection__read_baseline"
SCOPE_TOOLS = frozenset({"topology__trace_path", "topology__locate"})
SERVER_FIELDS = ("platform", "platforms", "turn_id")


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
        self.automation = set()  # Skill/Workflow tools offered this turn
        self.skills_dir = None  # the turn's DSH skill root, when it has one
        self.lock = Lock()

    def definitions(self):
        definitions = super().definitions()
        available = registry.available_tools(
            actor_id=self.actor_id, names={RUN, COMPARE, ROWS, BASELINE, *automation.NAMES}
        )
        offered = self.automation_tools(
            [tool for tool in available if tool["name"] in automation.NAMES]
        )
        available = [tool for tool in available if tool["name"] not in automation.NAMES]
        has_baseline = any(tool["name"] == BASELINE for tool in available)
        extra = [tool for tool in available if tool["name"] == RUN
                 or (tool["name"] in {COMPARE, ROWS} and has_baseline)]
        for tool in extra:
            schema = tool["input_schema"]
            for field in SERVER_FIELDS:
                schema["properties"].pop(field, None)
                if field in schema.get("required", []):
                    schema["required"].remove(field)
            scope = "本轮 topology__trace_path 或 topology__locate 结果中出现的"
            tool["description"] += (
                f"。只查{scope}设备，不登录设备，不占命令预算"
                if tool["name"] == ROWS
                else "。登录任意已配置凭据的设备；先关分页——每次调用的 commands 第一条必须是"
                "关分页命令："
                "comware 发 screen-length disable，vrp 发 screen-length 0 temporary，"
                "ios/iosxe/nxos 发 terminal length 0（忘记时该命令以 output_incomplete 失败，"
                "补发后重查即可）；设备方言见本轮拓扑结果中的 platform 字段，"
                "按平台写命令（comware/vrp 用 display，ios/nxos 用 show）"
            )
        return definitions + extra + offered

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
                if device.get("platform") and device["address"] not in self.scope:
                    self.scope[device["address"]] = device["platform"]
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

    def invoke(self, name, arguments):
        if name == ROWS:
            return self.rows(arguments)
        if name in automation.NAMES:
            return self.automate(name, arguments)
        if name not in {RUN, COMPARE}:
            result = super().invoke(name, arguments)
            if name in SCOPE_TOOLS:
                opened = self.open_for_devices(self.widen(result["data"]))
                if opened:
                    result["notice"] += (
                        "。已按路径上设备的型号展开产品文档集：" + "、".join(opened)
                    )
            return result
        self.check()
        allowed = {"host", "commands", "purpose"} if name == RUN else {"hosts", "purpose"}
        if set(arguments) - allowed:
            raise PermissionError("Platform and turn are filled by the server")
        requested = [arguments.get("host", "")] if name == RUN else arguments.get("hosts") or []
        try:
            hosts = [str(ipaddress.ip_address(str(host).strip())) for host in requested]
            hosts = list(dict.fromkeys(hosts))
        except ValueError:
            raise PermissionError("需要设备管理地址") from None
        if not hosts:
            raise PermissionError("需要设备管理地址")
        with self.lock:
            # The platform is context, not authorization: a device this turn's
            # topology never named logs in with its commands judged by text alone.
            platforms = {host: self.scope.get(host) for host in hosts}
        server = (
            {"host": hosts[0], "platform": platforms[hosts[0]]}
            if name == RUN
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
                and item.get("output_complete")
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
            tail_hint = (
                "（文件内容已截断至上限）" if staged["truncated"] else ""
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

    def rows(self, arguments):
        """Look rows up in this turn's reads of a scoped device; no login."""
        self.check()
        if set(arguments) - {"host", "command", "match", "limit"}:
            raise PermissionError("Turn is filled by the server")
        try:
            host = str(ipaddress.ip_address(str(arguments.get("host", "")).strip()))
        except ValueError:
            raise PermissionError("需要设备管理地址") from None
        with self.lock:
            if host not in self.scope:
                raise PermissionError(f"{host} 不在本轮路径计算或终端定位的结果中")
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
