"""Short-window time-delta sampling (Delta Probe) for live grey-failure diagnosis.

Runs 1–3 read-only L1 commands twice inside ONE platform-controlled SSH session,
separated by a bounded wait interval (or an optional L2 active probe trigger), and
computes vendor-agnostic numeric & structural deltas (T2 - T1, rate/sec) using
text_compare / text_table without vendor-specific CLI parsers.
"""

from __future__ import annotations

import difflib
import json
import re
import time
from typing import Any

from src.platform.clock import beijing
from src.platform.device_access import AccessContext, AccessGrant, text_table
from src.platform.device_access.command_policy import classify
from src.platform.device_access.contracts import DeviceAccessError
from src.platform.device_access.sessions import SessionBudget
from src.platform.device_access.text_compare import (
    comparable_lines,
    compare_text,
    tabular,
    unusable,
)

from . import diagnosis, live_outputs, service
from .models import now
from .sessions import write_audit

MAX_COMMANDS = 3
MIN_INTERVAL_SECONDS = 2
MAX_INTERVAL_SECONDS = 20
MAX_RESULT_BYTES = 22500
MAX_NUMERIC_DELTAS = 30
MAX_STABLE_COUNTERS = 10
MAX_RAW_DIFF_LINES = 40

# 过滤设备输出里的纯时间戳、时钟和常规倒计时行，避免噪声淹没真正的计数变化
_CLOCK_LINE_RE = re.compile(
    r"^\s*(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}:\d{2}(?:\.\d+)?(?:\s*[+-]\d{2}:?\d{2})?|"
    r"(?:current\s+time|system\s+time|time\s+stamp|last\s+clearing\s+of|uptime\s+is)\b.*)$",
    re.IGNORECASE,
)
_SEPARATOR_LINE_RE = re.compile(r"^\s*[-=_]{5,}\s*$")
_TIMER_NOISE_RE = re.compile(
    r"(?i)\b(?:uptime|up\s+time|dead\s+timer|hold\s+time|age|elapsed|last\s+300\s+seconds|"
    r"time\s+stamp|current\s+time)\b"
)
_NUMBER_RE = re.compile(r"(?<![A-Za-z0-9_./:-])(-?\d+(?:,\d{3})*(?:\.\d+)?)(?![A-Za-z0-9_./:-])")
_FAULT_KEYWORD_RE = re.compile(
    r"(?i)\b(?:crc|error|errors|err|drop|drops|dropped|discard|discards|discarded|"
    r"loss|lost|runt|runts|giant|giants|abort|aborts|overrun|overruns|underrun|"
    r"collision|collisions|mismatch|deny|denied|fail|failed|failure|reject|rejected|"
    r"timeout|flap|flaps|deleted|retrans|bad|invalid|corrupt|pause|tail)\b"
)
_TRAFFIC_KEYWORD_RE = re.compile(
    r"(?i)\b(?:hit|hits|packet|packets|pkt|pkts|byte|bytes|octets|frame|frames|"
    r"input|output|rx|tx|unicast|broadcast|multicast|permit|matched|total|active|added|"
    r"power|dbm|temp|temperature|cpu|memory|session|sessions)\b"
)


def _parse_number(token: str) -> int | float | None:
    raw = str(token or "").strip().replace(",", "")
    if not raw or not re.fullmatch(r"-?\d+(?:\.\d+)?", raw):
        return None
    try:
        return float(raw) if "." in raw else int(raw)
    except ValueError:
        return None


def _round_num(value: int | float) -> int | float:
    if isinstance(value, int):
        return value
    rounded = round(value, 3)
    return int(rounded) if rounded == int(rounded) else rounded


def _category_for(label: str, delta: int | float) -> str:
    if _FAULT_KEYWORD_RE.search(label):
        return "fault_counter" if delta != 0 else "stable_fault_counter"
    return "traffic_counter"


def _strip_clock_lines(lines: list[str]) -> list[str]:
    return [
        line
        for line in lines
        if not _CLOCK_LINE_RE.match(line) and not _SEPARATOR_LINE_RE.match(line)
    ]


def _extract_label_before(line: str, pos: int) -> str:
    """Extract the closest meaningful counter label preceding a number at `pos`."""
    prefix = line[:pos].rstrip(" :=,\t(")
    # 取最近分隔符（逗号、分号、双空格）之后的键名，避免整行过长
    parts = re.split(r"[,;|\t]|  +", prefix)
    candidate = (parts[-1] if parts else prefix).strip(" :-=")
    if not candidate and len(parts) >= 2:
        candidate = parts[-2].strip(" :-=")
    if not candidate:
        candidate = line.strip()[:60]
    return candidate[:64]


def _extract_line_deltas(
    old_lines: list[str],
    new_lines: list[str],
    elapsed: float,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Pair aligned non-table lines and compute numeric deltas + stable nonzero fault counters."""
    deltas: list[dict[str, Any]] = []
    stable: list[dict[str, Any]] = []
    seen_stable: set[tuple[str, Any]] = set()

    matcher = difflib.SequenceMatcher(None, old_lines, new_lines, autojunk=False)
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            for line in new_lines[j1:j2]:
                if not _FAULT_KEYWORD_RE.search(line) or _TIMER_NOISE_RE.search(line):
                    continue
                for m in _NUMBER_RE.finditer(line):
                    val = _parse_number(m.group(1))
                    if val is None or val <= 0:
                        continue
                    label = _extract_label_before(line, m.start())
                    if not _FAULT_KEYWORD_RE.search(label):
                        continue
                    key = (label, val)
                    if key not in seen_stable:
                        seen_stable.add(key)
                        stable.append({"metric": label, "value": val, "delta": 0})
            continue

        if tag != "replace":
            continue
        for old_line, new_line in zip(old_lines[i1:i2], new_lines[j1:j2]):
            if _TIMER_NOISE_RE.search(old_line) and not _FAULT_KEYWORD_RE.search(old_line):
                continue
            old_matches = list(_NUMBER_RE.finditer(old_line))
            new_matches = list(_NUMBER_RE.finditer(new_line))
            if not old_matches or len(old_matches) != len(new_matches):
                continue
            # 确认数字之外的文本骨架一致，防止把无关的两行强行相减
            old_skel = _NUMBER_RE.sub("#", old_line).strip()
            new_skel = _NUMBER_RE.sub("#", new_line).strip()
            if old_skel != new_skel:
                continue
            for om, nm in zip(old_matches, new_matches):
                v1 = _parse_number(om.group(1))
                v2 = _parse_number(nm.group(1))
                if v1 is None or v2 is None:
                    continue
                label = _extract_label_before(new_line, nm.start())
                if v1 == v2:
                    if v2 > 0 and _FAULT_KEYWORD_RE.search(label):
                        key = (label, v2)
                        if key not in seen_stable:
                            seen_stable.add(key)
                            stable.append({"metric": label, "value": v2, "delta": 0})
                    continue
                diff_val = _round_num(v2 - v1)
                rate = round(float(diff_val) / max(elapsed, 0.1), 2)
                deltas.append(
                    {
                        "scope": "line",
                        "metric": label,
                        "before": v1,
                        "after": v2,
                        "delta": diff_val,
                        "rate_per_sec": rate,
                        "category": _category_for(label, diff_val),
                    }
                )
    return deltas, stable


def _extract_table_deltas(
    pairs: list[tuple[Any, Any]],
    elapsed: float,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Extract row+column numeric deltas from paired CLI tables via text_table.keyed."""
    deltas: list[dict[str, Any]] = []
    stable: list[dict[str, Any]] = []
    seen_stable: set[tuple[str, str, Any]] = set()

    for old_tbl, new_tbl in pairs:
        try:
            names, key_indexes, old_map, new_map = text_table.keyed(old_tbl, new_tbl)
        except Exception:
            continue
        for row_key, new_row in new_map.items():
            old_row = old_map.get(row_key)
            if old_row is None:
                continue
            key_parts = [str(k).strip() for k in row_key if str(k).strip()]
            # 若主键只是数字序号（如 RULE ID=1），补充同行的非纯数字语义列（如 RULE NAME / ACTION）提升可读性
            extra_labels = [
                str(new_row[i]).strip()
                for i in range(len(new_row))
                if i not in key_indexes
                and str(new_row[i]).strip()
                and _parse_number(new_row[i]) is None
                and str(new_row[i]).strip().lower() not in {"enable", "disable", "up", "down", "-"}
            ]
            label_parts = list(dict.fromkeys([*key_parts, *extra_labels[:2]]))
            scope_label = " / ".join(label_parts)[:64] or "row"
            row_context = " ".join(str(c) for c in new_row)
            for col_idx, col_name in enumerate(names):
                if col_idx in key_indexes or col_idx >= len(old_row) or col_idx >= len(new_row):
                    continue
                if _TIMER_NOISE_RE.search(col_name):
                    continue
                v1 = _parse_number(old_row[col_idx])
                v2 = _parse_number(new_row[col_idx])
                if v1 is None or v2 is None:
                    continue
                if v1 != v2:
                    diff_val = _round_num(v2 - v1)
                    rate = round(float(diff_val) / max(elapsed, 0.1), 2)
                    combined = f"{row_context} {col_name}"
                    deltas.append(
                        {
                            "scope": scope_label,
                            "metric": col_name,
                            "before": v1,
                            "after": v2,
                            "delta": diff_val,
                            "rate_per_sec": rate,
                            "category": _category_for(combined, diff_val),
                        }
                    )
                elif v2 > 0 and _FAULT_KEYWORD_RE.search(f"{row_context} {col_name}"):
                    s_key = (scope_label, col_name, v2)
                    if s_key not in seen_stable:
                        seen_stable.add(s_key)
                        stable.append(
                            {
                                "scope": scope_label,
                                "metric": col_name,
                                "value": v2,
                                "delta": 0,
                            }
                        )
    return deltas, stable


def compute_delta(
    before_text: str,
    after_text: str,
    *,
    elapsed_seconds: float,
    command: str = "",
) -> dict[str, Any]:
    """Compute vendor-agnostic numeric + structural delta between T1 and T2 outputs."""
    old_raw = _strip_clock_lines(comparable_lines(before_text, command))
    new_raw = _strip_clock_lines(comparable_lines(after_text, command))
    pairs, rest_old, rest_new = (
        text_table.pair_all(old_raw, new_raw) if tabular(command) else ([], old_raw, new_raw)
    )

    # 若某张表仅单侧匹配（表头被误切），退回按行差分兜底，确保绝不漏算计数变化
    fallback_old: list[str] = []
    fallback_new: list[str] = []
    matched_pairs: list[tuple[Any, Any]] = []
    for old_tbl, new_tbl in pairs:
        if not old_tbl.rows or not new_tbl.rows:
            if old_tbl.rows:
                fallback_old.extend([old_tbl.header, *old_tbl.rows])
            if new_tbl.rows:
                fallback_new.extend([new_tbl.header, *new_tbl.rows])
        else:
            matched_pairs.append((old_tbl, new_tbl))

    tbl_deltas, tbl_stable = _extract_table_deltas(matched_pairs, elapsed_seconds)
    line_deltas, line_stable = _extract_line_deltas(
        [*rest_old, *fallback_old], [*rest_new, *fallback_new], elapsed_seconds
    )

    # 故障计数变化排最前，其次按变化绝对值降序，确保最关键线索绝不被截断
    all_deltas = tbl_deltas + line_deltas
    all_deltas.sort(
        key=lambda d: (
            0 if d.get("category") == "fault_counter" else 1,
            -abs(float(d.get("delta") or 0)),
        )
    )
    stable_counters = (tbl_stable + line_stable)[:MAX_STABLE_COUNTERS]

    comparison = compare_text("\n".join(old_raw), "\n".join(new_raw), command=command)
    raw_diff = [
        line
        for line in (comparison.get("diff") or [])
        if not (
            (line.startswith("+") or line.startswith("-"))
            and _CLOCK_LINE_RE.match(line[1:])
        )
    ]

    # 检测表格行新增/消失（如震荡、会话新建/消失）
    structural_changes: list[str] = []
    for table in comparison.get("tables") or []:
        parts = []
        for key, label in (("added", "新增"), ("removed", "消失"), ("changed", "变化")):
            cnt = (table.get(key) or {}).get("count", 0)
            if cnt:
                parts.append(f"{label} {cnt} 行")
        if parts:
            structural_changes.append("，".join(parts))

    has_change = bool(all_deltas or structural_changes or raw_diff)
    fault_deltas = [d for d in all_deltas if d.get("category") == "fault_counter"]

    if not has_change:
        if stable_counters:
            summary = (
                f"窗口 {elapsed_seconds:.1f}s 内无新增变化（{len(stable_counters)} 项历史非零错包/丢包计数 Δ=0，非现行故障）"
            )
        else:
            summary = f"窗口 {elapsed_seconds:.1f}s 内无任何计数或状态变化"
    else:
        pieces = []
        if fault_deltas:
            top = fault_deltas[0]
            prefix = f"{top['scope']}·" if top.get("scope") and top["scope"] != "line" else ""
            pieces.append(
                f"检测到 {len(fault_deltas)} 项异常计数增长（如 {prefix}{top['metric']} {top['before']}→{top['after']}, Δ={top['delta']:+}）"
            )
        elif all_deltas:
            top = all_deltas[0]
            prefix = f"{top['scope']}·" if top.get("scope") and top["scope"] != "line" else ""
            pieces.append(
                f"{len(all_deltas)} 项计数变化（如 {prefix}{top['metric']} {top['before']}→{top['after']}, Δ={top['delta']:+}）"
            )
        if structural_changes:
            pieces.append("表格" + "；".join(structural_changes[:3]))
        if stable_counters:
            pieces.append(f"另有 {len(stable_counters)} 项历史错包计数 Δ=0")
        summary = f"窗口 {elapsed_seconds:.1f}s：" + "；".join(pieces)

    return {
        "status": "changed" if has_change else "unchanged",
        "summary": summary,
        "numeric_deltas": all_deltas[:MAX_NUMERIC_DELTAS],
        "numeric_deltas_total": len(all_deltas),
        "stable_nonzero_counters": stable_counters,
        "structural_changes": structural_changes[:6],
        "diff": raw_diff[:MAX_RAW_DIFF_LINES],
        "diff_truncated": len(raw_diff) > MAX_RAW_DIFF_LINES,
    }


def _bounded(view: dict[str, Any]) -> dict[str, Any]:
    """Ensure serialized delta evidence always fits under 24KB."""
    def _size(obj):
        return len(json.dumps(obj, ensure_ascii=False, sort_keys=True, default=str, indent=2).encode())

    for cmd in view.get("commands") or []:
        while _size(view) >= MAX_RESULT_BYTES and cmd.get("diff"):
            cmd["diff"] = cmd["diff"][: len(cmd["diff"]) // 2]
            cmd["diff_truncated"] = True
        while _size(view) >= MAX_RESULT_BYTES and len(cmd.get("numeric_deltas") or []) > 8:
            cmd["numeric_deltas"] = cmd["numeric_deltas"][:-4]
    return view


def sample(
    owner: str,
    host: str,
    platform: str | None,
    commands: list[str],
    purpose: str,
    turn_id: str,
    *,
    interval_seconds: int = 5,
    trigger_command: str | None = None,
) -> dict[str, Any]:
    """Run T1 -> wait/trigger -> T2 in one SSH session and compute numeric deltas."""
    ref = f"diagnosis-delta:{turn_id}:{host}"
    view: dict[str, Any] = {
        "host": host,
        "platform": platform,
        "mode": "triggered" if trigger_command else "passive",
        "requested_interval_seconds": interval_seconds,
        "observed_at": beijing(now()),
        "commands": [],
    }

    planned = list(commands[:MAX_COMMANDS])
    runnable: list[tuple[int, str]] = []
    pre_entries: dict[int, dict[str, Any]] = {}

    for idx, text in enumerate(planned):
        guard_reason = diagnosis.large_table_guard_reason(text, platform)
        if guard_reason:
            pre_entries[idx] = {
                "command": text,
                "status": "not_executed",
                "reason": guard_reason,
            }
            continue
        verdict = classify(text)
        if verdict.level != "L1":
            pre_entries[idx] = {
                "command": text,
                "status": "not_executed",
                "policy_level": verdict.level,
                "reason": (
                    "时间差分采样仅允许 L1 只读查看命令；主动探测命令请填在 trigger_command 字段中"
                    if verdict.level == "L2"
                    else diagnosis.why_not_run(platform, text, verdict.level)
                ),
            }
            continue
        runnable.append((idx, text))

    trigger_text = (trigger_command or "").strip() or None
    if trigger_text:
        t_verdict = classify(trigger_text)
        if t_verdict.level != "L2":
            view["trigger"] = {
                "command": trigger_text,
                "status": "not_executed",
                "policy_level": t_verdict.level,
                "reason": (
                    "trigger_command 仅允许受控 L2 探测命令（如 ping/tracert）；"
                    + diagnosis.why_not_run(platform, trigger_text, t_verdict.level)
                ),
            }
            trigger_text = None

    if not runnable:
        view["login"] = "skipped"
        view["commands"] = [pre_entries[i] for i in range(len(planned))]
        return view

    guard = service._guard(owner, "账号不能执行时间差分采样")
    handle = None
    try:
        guard()
        port, username, password, device_name = diagnosis.login_for(owner, host)
        access = service.access(ref, host, port, username, password, device_name=device_name)
        handle = access.open_session(
            AccessContext(
                owner, service.APP_ID, (AccessGrant(ref, ref, action="device.session"),), turn_id
            ),
            ref,
            platform=platform,
            purpose=purpose,
            budget=SessionBudget(
                total_seconds=95,
                idle_seconds=35,
                max_commands=len(runnable) * 2 + (1 if trigger_text else 0),
                max_probes=1 if trigger_text else 0,
            ),
            audit=write_audit,
            should_continue=guard,
        )
    except DeviceAccessError as exc:
        view.update(
            login="failed",
            failure_code=exc.failure_code,
            notice="登录失败，不自动重试；请在 SSH 终端检查该设备的会话或默认用户名密码。",
        )
        return view

    view["login"] = "succeeded"
    t1_results: dict[int, tuple[Any, float]] = {}
    t2_results: dict[int, tuple[Any, float]] = {}
    t1_wall: str | None = None
    t2_wall: str | None = None

    try:
        # Phase T1
        t1_wall = beijing(now())
        for idx, text in runnable:
            guard()
            try:
                res = handle.run(text, read_timeout=20)
            except DeviceAccessError as exc:
                pre_entries[idx] = {
                    "command": text,
                    "status": "failed",
                    "failure_code": exc.failure_code,
                }
                break
            view.setdefault("session_id", res.execution_id)
            if res.execution_status != "succeeded" or res.failure_code:
                pre_entries[idx] = {
                    "command": text,
                    "policy_level": res.policy_level,
                    "status": "failed",
                    "failure_code": res.failure_code or "command_failed",
                }
                if getattr(handle, "closed", False):
                    break
                continue
            t1_results[idx] = (res, time.monotonic())

        # Optional trigger or passive interval wait
        if t1_results and not getattr(handle, "closed", False):
            if trigger_text:
                guard()
                try:
                    t_res = handle.run(trigger_text, read_timeout=25)
                    view["trigger"] = {
                        "command": trigger_text,
                        "policy_level": t_res.policy_level,
                        "status": t_res.execution_status,
                        "evidence_ref": t_res.evidence_ref,
                        "output": (t_res.output or "")[:1200],
                    }
                    if t_res.failure_code:
                        view["trigger"]["failure_code"] = t_res.failure_code
                except DeviceAccessError as exc:
                    view["trigger"] = {
                        "command": trigger_text,
                        "status": "failed",
                        "failure_code": exc.failure_code,
                    }
                if not getattr(handle, "closed", False):
                    # 触发后稍作缓冲，让转发面计数刷新
                    settle = min(2, interval_seconds)
                    for _ in range(settle):
                        guard()
                        time.sleep(1.0)
            else:
                for _ in range(interval_seconds):
                    guard()
                    time.sleep(1.0)
        elif trigger_text and "trigger" not in view:
            view["trigger"] = {
                "command": trigger_text,
                "status": "skipped",
                "reason": "T1 采样未成功或会话已中断，未执行触发探测",
            }

        # Phase T2
        if t1_results and not getattr(handle, "closed", False):
            t2_wall = beijing(now())
            for idx, text in runnable:
                if idx not in t1_results:
                    continue
                guard()
                try:
                    res = handle.run(text, read_timeout=20)
                except DeviceAccessError as exc:
                    pre_entries[idx] = {
                        "command": text,
                        "status": "failed",
                        "failure_code": exc.failure_code,
                    }
                    break
                t2_results[idx] = (res, time.monotonic())
                view["observed_at"] = beijing(res.finished_at)
                if res.execution_status == "succeeded" and res.output and res.failure_code is None:
                    live_outputs.keep(turn_id, host, text, res.output, res.finished_at)
                if getattr(handle, "closed", False):
                    break
    finally:
        if handle is not None:
            handle.close()

    view["t1_at"] = t1_wall
    view["t2_at"] = t2_wall
    elapsed_samples: list[float] = []

    for idx, text in enumerate(planned):
        if idx in pre_entries:
            view["commands"].append(pre_entries[idx])
            continue
        r1_pair = t1_results.get(idx)
        r2_pair = t2_results.get(idx)
        if not r1_pair or not r2_pair:
            view["commands"].append(
                {
                    "command": text,
                    "status": "unavailable",
                    "reason": "未取得完整 T1/T2 两次采样，无法计算差分",
                }
            )
            continue
        r1, m1 = r1_pair
        r2, m2 = r2_pair
        elapsed = max(0.1, round(m2 - m1, 2))
        elapsed_samples.append(elapsed)
        item: dict[str, Any] = {
            "command": text,
            "policy_level": r2.policy_level,
            "elapsed_seconds": elapsed,
            "t1_evidence_ref": r1.evidence_ref,
            "t2_evidence_ref": r2.evidence_ref,
        }
        if (
            r1.execution_status != "succeeded"
            or r2.execution_status != "succeeded"
            or r1.failure_code
            or r2.failure_code
        ):
            item["status"] = "failed"
            item["failure_code"] = r2.failure_code or r1.failure_code or "command_failed"
            view["commands"].append(item)
            continue
        bad1 = unusable(r1.output, text)
        bad2 = unusable(r2.output, text)
        if bad1 or bad2:
            item["status"] = "unavailable"
            item["reason"] = f"设备回显不可比对（{bad1 or bad2}）"
            view["commands"].append(item)
            continue
        delta_info = compute_delta(r1.output, r2.output, elapsed_seconds=elapsed, command=text)
        item.update(delta_info)
        if not r1.output_complete or not r2.output_complete:
            item["output_complete"] = False
            item["note"] = "部分输出超过采集上限被截断，差分仅覆盖已采到的前半段"
        view["commands"].append(item)

    if elapsed_samples:
        view["actual_interval_seconds"] = round(sum(elapsed_samples) / len(elapsed_samples), 2)
    return _bounded(view)
