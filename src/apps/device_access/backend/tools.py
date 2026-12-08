from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict

from src.platform.tools.registry import Tool

from . import baseline_compare, delta_sample, diagnosis, saved, service
from .schemas import DeltaSample, DiagnosisRun, Read


class Empty(BaseModel):
    model_config = ConfigDict(extra="forbid")


def run(user, body):
    if not user.can_execute_skills():
        raise HTTPException(403, "当前账号不能登录设备诊断")
    return diagnosis.run(
        user.user_id,
        body.host,
        body.platform,
        body.commands,
        body.purpose,
        body.turn_id,
        allow_large=body.allow_large,
    )


def run_delta_sample(user, body):
    if not user.can_execute_skills():
        raise HTTPException(403, "当前账号不能执行时间差分采样")
    return delta_sample.sample(
        user.user_id,
        body.host,
        body.platform,
        body.commands,
        body.purpose,
        body.turn_id,
        interval_seconds=body.interval_seconds,
        trigger_command=body.trigger_command,
    )


def compare_baseline(user, body):
    if not user.can_execute_skills():
        raise HTTPException(403, "当前账号不能登录设备对比基线")
    return baseline_compare.compare(user.user_id, body)


def tool_view(result):
    import copy
    import hashlib

    result = copy.deepcopy(result)
    for command in result.get("result", {}).get("commands", []):
        raw = command.get("output", "").encode()
        command["output_sha256"] = hashlib.sha256(raw).hexdigest()
        command["output_excerpt_complete"] = len(raw) <= 6000
        command["output"] = raw[:6000].decode(errors="ignore")
    result["observed_at"] = result.get("result", {}).get("observed_at")
    return result


def compare_rows(user, body):
    return baseline_compare.rows(user.user_id, body)


TOOLS = [
    Tool(
        "compare_baseline",
        "看设备和之前比变了什么：每台设备登录一次，把巡检为它保存的每条基线命令"
        "（配置、接口、路由表、OSPF 邻居、ARP、MAC、VLAN、LLDP 等，以实际保存的为准）"
        "在现场原样执行一次再对比。表格按条目对比，给出每张表消失、新增、内容变化各多少，"
        "多数条目共有的值（如同一个下一跳、接口）、哪几列变了和少量例子；配置等文本给差异行。"
        "要看具体条目用 compare_rows；超大的表不整表读取。不接受任意命令，不自动重试",
        baseline_compare.CompareBaseline,
        compare_baseline,
        mutates=True,
        label="对比基线与现场",
        timeout_seconds=75.0,
    ),
    Tool(
        "compare_rows",
        "按关键词（前缀、地址、接口、VLAN、MAC、配置关键词等）查一条命令在基线和本轮现场的内容："
        "表格条目按键对齐，标出只在基线、只在现场、哪几列变了；配置按段给出。现场一侧取自本轮"
        "compare_baseline 或 run 已读取的输出（大表可先用 run 执行带过滤条件的命令），不登录设备",
        baseline_compare.CompareRows,
        compare_rows,
        label="查基线与现场条目",
    ),
    Tool(
        "run",
        "登录已配置凭据的设备，执行只读 display/show（含配置查看）或有限的"
        " ping/tracert，一次最多 8 条；需审批和配置命令不会执行。默认拦截无过滤的大表全量命令"
        "（如路由全表/BGP全表/防火墙会话全表），大表请查 statistics 或按前缀/源目过滤（小规模设备确需全量可传 allow_large=true）。"
        "结果里是每条输出的开头部分，完整输出（最高 2MB）保留到本轮并写入工作区 live/ 只读文件供 read/grep 查阅并按行号引用，"
        "也可用 compare_rows 按关键词查；每步写入审计，登录失败不自动重试",
        DiagnosisRun,
        run,
        mutates=True,
        label="执行设备诊断命令",
        timeout_seconds=95.0,
        approval={
            "mode": "command_pattern",
            "field": "commands",
            "pattern": r"^\s*(ping|tracert|traceroute)\b",
            "reason": "即将在设备（{host}）执行主动发包探测命令：{matched}，需要你一次性批准。",
        },
    ),
    Tool(
        "delta_sample",
        "灰故障时间差分取证：单次 SSH 登录对 1–3 条只读计数/状态命令在 T1 与 T2（间隔 2–20 秒）各采一次并自动做数值差分（Δ 与 Δ/s），"
        "专治控制面全绿但业务慢/抖/暗丢包——立刻区分历史旧错包（Δ=0）与现行增长故障（Δ>0），或验证防火墙策略/ACL/丢包计数实时命中。"
        "纯被动采样（不填 trigger_command）无需人工审批；若需在 T1 与 T2 之间发受控 ping 验证因果计数增长，可填 trigger_command（触发一次性审批）。",
        DeltaSample,
        run_delta_sample,
        mutates=True,
        label="时间差分采样取证",
        timeout_seconds=100.0,
        approval={
            "mode": "command_pattern",
            "field": "trigger_command",
            "pattern": r"^\s*(ping|tracert|traceroute)\b",
            "reason": "时间差分采样期间将在设备（{host}）执行触发探测命令：{matched}，需要你一次性批准。",
        },
    ),
    Tool(
        "read_operation",
        "查询本人设备采集原始证据、时间和失败状态",
        Read,
        lambda user, body: tool_view(service.read(user.user_id, body.operation_id)),
        evidence=True,
        label="查询设备采集原文",
    ),
    Tool(
        "list_sessions",
        "列出本人已保存的 SSH 会话名称和设备地址，不返回用户名密码",
        Empty,
        lambda user, body: [
            {key: row[key] for key in ("id", "name", "host", "port")}
            for row in saved.list_sessions(user.user_id)
        ],
        evidence=True,
        label="列出已保存 SSH 会话",
    ),
]
