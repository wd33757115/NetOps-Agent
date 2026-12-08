"""Per-turn loopback MCP & LLM proxy bridge with zero-cache auth, budget guard, and evidence gate."""

import asyncio
import contextlib
import hmac
import json
import secrets
import time
from datetime import datetime, timezone

import httpx
from fastapi import HTTPException
from mcp import types
from mcp.server.fastmcp import FastMCP
from pydantic import ValidationError
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.responses import JSONResponse, StreamingResponse
from starlette.routing import Route

from src.apps.assistant.backend import answer_gate, tool_outputs, tool_trace
from src.platform.clock import beijing
from src.platform.device_access.contracts import DeviceAccessError

from .dsh_interaction import (
    INTERACTION_WAIT_SECONDS,
    _pending_interactions,
    format_command_reply,
)
from .dsh_plugins import (
    ASK_USER_TOOL,
    NATIVE,
    SKILL_TOOL,
    SUBAGENT_TOOLS,
    SUBMIT_ANSWER,
    TODO_TOOL,
)
from .usage import Usage

# Hard outer ceiling per model request; normal long conversations are handled earlier
# by DSH's tool-result-pruner + compaction-basic (~150k tokens on 1M-window models).
MAX_CONTEXT_CHARACTERS = 600_000
# Upstream HTTP statuses that dsh-llm-retry may safely retry under normal mode.
RETRYABLE_HTTP_STATUSES = frozenset({429, 500, 502, 503, 504})
DEFAULT_TOOL_TIMEOUT_SECONDS = 10.0
UNAVAILABLE = "Business query unavailable; do not infer absence or health"
MAX_OUTPUT_TOKENS = 8192
# Shares of a run's token budget: past the first the model is asked to converge, past the
# second only the answer may be submitted (the rest is left for that last request).
TOKEN_NOTICE, TOKEN_CLOSING = 0.6, 0.8
# Reasoning is output too: a thinking run gets room for it before the answer.
THINKING_OUTPUT_TOKENS = 32768


def output_cap(context):
    return MAX_OUTPUT_TOKENS if context.reasoning_effort == "off" else THINKING_OUTPUT_TOKENS


def tool_failure(exc, seconds):
    """Why a tool call failed, for errors whose text is ours; anything else stays opaque.

    One sentence for every failure once hid an exhausted command budget: the model
    took it for a syntax error and retried for three rounds.
    """
    if isinstance(exc, TimeoutError):
        text = f"工具调用超时（{seconds:.0f} 秒），结果未知"
    elif isinstance(exc, PermissionError):
        text = f"被拒绝：{exc}"
    elif isinstance(exc, ValidationError):
        fields = "；".join(
            f"{'.'.join(map(str, error['loc'])) or '参数'}：{error['msg']}"
            for error in exc.errors()[:5]
        )
        text = f"参数不符合工具要求：{fields}"
    elif isinstance(exc, HTTPException) and isinstance(exc.detail, str):
        text = f"查询失败（{exc.status_code}）：{exc.detail}"
    elif isinstance(exc, DeviceAccessError):
        text = f"设备访问失败：{exc.failure_code}"
    elif isinstance(exc, ValueError) and str(exc).startswith("Business evidence exceeds budget"):
        text = "结果超过证据大小上限，请缩小查询范围或降低 limit"
    else:
        return UNAVAILABLE
    return text + "；不要据此推断正常或故障"


class Guard(BaseHTTPMiddleware):
    async def dispatch(self, request, call_next):
        bridge = request.app.state.bridge
        if bridge.closed or not hmac.compare_digest(
            request.headers.get("authorization", ""), "Bearer " + bridge.token
        ):
            return JSONResponse({"error": "inactive run"}, status_code=401)
        return await call_next(request)


class Bridge:
    def __init__(self, context, catalog, events, *, transport=None):
        self.context, self.catalog, self.events = context, catalog, events
        self.token, self.closed = secrets.token_urlsafe(32), False
        self.calls, self.rounds = 0, 0
        self.closing = False
        self.transport = transport
        self.allowed = set(NATIVE)
        # Business tool metadata collected purely from definitions(); zero business names live here.
        self.tool_timeouts: dict[str, float] = {}
        self.tool_labels: dict[str, str] = {}
        self.approval_rules: dict[str, dict] = {}
        self.started_at = time.monotonic()
        self.input_characters = 0
        self.usage = {}
        self.failure_code = None
        self.timings = {}
        self.authorization_checks = 0
        self.tool_starts = {}
        self.answer_feedback = None
        self.command_result = None
        self.session_title = None
        self.model_finish_reason = None
        self.sdk_finish_reason = None
        # Durable runs keep each round's request as the provider received it.
        self.request_log = None
        # The model this run uses; the deployment default is filled in at start.
        self.model_id = context.model

    def max_tool_timeout(self) -> float:
        """Largest declared tool timeout in this run, used to size the MCP client timeout."""
        if not self.tool_timeouts:
            return DEFAULT_TOOL_TIMEOUT_SECONDS
        return max(DEFAULT_TOOL_TIMEOUT_SECONDS, max(self.tool_timeouts.values()))

    def log_request(self, round_number, request, started, usage=None, error=None):
        """The session log holds what DSH built; this is what left after our changes."""
        if self.request_log is None:
            return
        row = {
            "round": round_number,
            "at": beijing(datetime.now(timezone.utc)),
            "seconds": round(time.monotonic() - started, 3),
            "finish_reason": usage.finish_reason if usage else None,
            "usage": usage.tokens if usage else None,
            "error": error,
            "request": request,
        }
        # A record that cannot be written must not cost the user the answer.
        with contextlib.suppress(OSError):
            with self.request_log.open("a", encoding="utf-8") as file:
                file.write(json.dumps(row, ensure_ascii=False) + "\n")

    def tokens_used(self):
        """Tokens the provider reported for this run, else an estimate from what was sent."""
        return self.usage.get("total_tokens") or self.input_characters // 3

    def measured(self, name, started):
        self.timings[name] = self.timings.get(name, 0) + (time.monotonic() - started) * 1000

    def statistics(self):
        return {
            "model_rounds": self.rounds,
            "tool_calls": self.calls,
            "elapsed_ms": round((time.monotonic() - self.started_at) * 1000),
            "model_input_characters": self.input_characters,
            "usage": self.usage or None,
            "authorization_checks": self.authorization_checks,
            "timings_ms": {key: round(value) for key, value in self.timings.items()},
            "model_finish_reason": self.model_finish_reason,
            "sdk_finish_reason": self.sdk_finish_reason,
            "max_output_tokens": output_cap(self.context),
            "max_total_tokens": self.context.max_total_tokens,
            "model": self.model_id,
            "reasoning_effort": self.context.reasoning_effort,
        }

    async def observe_completion(self, chunks, started, sent=None):
        usage = Usage()
        try:
            async for chunk in chunks:
                if self.closed:
                    raise PermissionError("Run closed")
                data = chunk.encode("utf-8") if isinstance(chunk, str) else chunk
                usage.feed(data)
                # Mark this before the SDK consumes an incomplete tool-call JSON response.
                if usage.finish_reason == "length":
                    self.failure_code = "model_output_truncated"
                # Thinking models stream reasoning in delta.reasoning_content; tee it
                # as events for hosts that show the process (the chat path filters
                # event kinds, so this stays invisible there).
                text = data.decode("utf-8", "replace")
                if "reasoning_content" in text:
                    for line in text.split("\n"):
                        if line.startswith("data:") and len(line) < 128000:
                            try:
                                payload = json.loads(line[5:])
                                for choice in payload.get("choices") or []:
                                    piece = (choice.get("delta") or {}).get("reasoning_content")
                                    if piece:
                                        self.events.put_nowait(
                                            ("reasoning_delta", {"text": str(piece)})
                                        )
                            except (ValueError, TypeError, AttributeError):
                                pass
                yield chunk
        except httpx.TimeoutException:
            self.failure_code = "provider_timeout"
            raise
        except httpx.HTTPError:
            self.failure_code = "model_unavailable"
            raise
        finally:
            self.measured("model", started)
            self.model_finish_reason = usage.finish_reason
            for key, value in (usage.tokens or {}).items():
                self.usage[key] = self.usage.get(key, 0) + value
            if sent is not None:
                self.log_request(*sent, started, usage)

    async def check(self):
        if self.closed:
            raise PermissionError("Run closed")
        started = time.monotonic()
        try:
            await asyncio.to_thread(self.catalog.check)
        finally:
            self.authorization_checks += 1
            self.measured("authorization", started)

    async def before(self, request):
        try:
            await self.check()
            data = await request.json()
            if self.closing and data["name"] != SUBMIT_ANSWER:
                raise PermissionError("Run is reserved for answer submission")
            calls = self.context.max_tool_calls
            if data["name"] not in self.allowed or (calls is not None and self.calls >= calls):
                raise PermissionError("Tool budget or scope exceeded")
            # The guard admits linked read-only directories; the workspace decides which.
            authorize_path = getattr(self.catalog, "authorize_path", None)
            if authorize_path is not None:
                await asyncio.to_thread(
                    authorize_path, data["name"], data.get("arguments") or {}
                )
            self.calls += 1
            self.tool_starts[data["call_id"]] = time.monotonic()
            detail = await asyncio.to_thread(
                self.catalog.describe_tool, data["name"], data.get("arguments") or {}
            )
            self.events.put_nowait(
                (
                    "tool_started",
                    {
                        "tool": data["name"],
                        "call_id": data["call_id"],
                        "label": self.tool_labels.get(data["name"], ""),
                        "detail": detail,
                        "is_subagent": bool(data.get("is_subagent")),
                        "operation": self.catalog.tool_operation(
                            data["name"], data.get("arguments") or {}
                        ),
                    },
                )
            )
            return JSONResponse({"ok": True})
        except Exception:
            return JSONResponse({"error": "tool unavailable"}, status_code=403)

    async def after(self, request):
        try:
            await self.check()
            data = await request.json()
            started = self.tool_starts.pop(data["call_id"], None)
            if started is not None:
                self.measured("tools", started)
            if data["name"] == "read" and data["ok"]:
                await asyncio.to_thread(self.catalog.record_read, data["value"])
            if (
                data["name"] == TODO_TOOL
                and data["ok"]
                and not data.get("is_subagent")
                and isinstance(data.get("value"), dict)
                and isinstance(data["value"].get("todos"), list)
            ):
                self.events.put_nowait(("todos", {"items": data["value"]["todos"]}))
            if (
                data["name"] == "mcp__netops__update_hypotheses"
                and data["ok"]
                and not data.get("is_subagent")
            ):
                board = getattr(self.catalog, "hypotheses", None)
                if isinstance(board, dict) and isinstance(board.get("items"), list):
                    self.events.put_nowait(("hypotheses", board))
            success = data["ok"]
            summary = tool_trace.summary(data["name"], data.get("summary"), success)
            if data["name"] == "mcp__netops__update_hypotheses" and success:
                board = getattr(self.catalog, "hypotheses", None)
                if isinstance(board, dict) and isinstance(board.get("items"), list):
                    items = board["items"]
                    c_conf = sum(1 for i in items if i.get("status") == "confirmed")
                    c_like = sum(1 for i in items if i.get("status") == "likely")
                    c_test = sum(1 for i in items if i.get("status") == "testing")
                    c_elim = sum(1 for i in items if i.get("status") == "eliminated")
                    c_pend = sum(1 for i in items if i.get("status") == "pending")
                    parts = [
                        p
                        for p in (
                            f"{c_conf} 已证实" if c_conf else "",
                            f"{c_like} 高概率候选" if c_like else "",
                            f"{c_test} 验证中" if c_test else "",
                            f"{c_elim} 已排除" if c_elim else "",
                            f"{c_pend} 待验证" if c_pend else "",
                        )
                        if p
                    ]
                    summary = f"假设树（{len(items)} 项）：" + (" · ".join(parts) if parts else "已更新")
            if data["name"] == SUBMIT_ANSWER and self.answer_feedback:
                success = success and self.answer_feedback["accepted"]
                summary = self.answer_feedback["message"]
            preview_tools = NATIVE | SUBAGENT_TOOLS
            self.events.put_nowait(
                (
                    "tool_finished",
                    {
                        "tool": data["name"],
                        "call_id": data["call_id"],
                        "success": success,
                        "summary": summary,
                        "output": (
                            tool_trace.result_preview(self.catalog.root, data.get("output"))
                            if data["name"] in preview_tools
                            else None
                        ),
                        "evidence": (
                            tool_outputs.from_callback(
                                data["name"], data.get("output"), self.catalog.business_evidence
                            )
                            if success
                            and data["name"]
                            not in (preview_tools | {TODO_TOOL, ASK_USER_TOOL, SKILL_TOOL})
                            else None
                        ),
                    },
                )
            )
            return JSONResponse({"ok": True})
        except Exception:
            return JSONResponse({"error": "result unavailable"}, status_code=403)

    async def interaction(self, request):
        """Hold a DSH human-in-the-loop request (ask_user_question / user-approval) until resolved."""
        interaction_id = secrets.token_hex(8)
        key_tuple = (self.context.actor_id, self.context.run_id, interaction_id)
        try:
            await self.check()
            data = await request.json()
            kind = data.get("kind")
            if kind not in {"question", "approval"}:
                return JSONResponse({"error": "unsupported interaction kind"}, status_code=400)
            payload = {"id": interaction_id, "kind": kind, "status": "pending"}
            if kind == "question":
                raw_qs = data.get("questions") if isinstance(data.get("questions"), list) else []
                questions = []
                for q in raw_qs[:6]:
                    if not isinstance(q, dict) or not q.get("id") or not q.get("question"):
                        continue
                    item = {
                        "id": str(q["id"])[:64],
                        "question": str(q["question"])[:600],
                        "multi_select": bool(q.get("multiSelect") or q.get("multi_select")),
                    }
                    if q.get("header"):
                        item["header"] = str(q["header"])[:80]
                    if isinstance(q.get("options"), list):
                        item["options"] = [
                            {
                                "label": str(opt.get("label") or "")[:120],
                                **(
                                    {"description": str(opt["description"])[:240]}
                                    if opt.get("description")
                                    else {}
                                ),
                            }
                            for opt in q["options"][:8]
                            if isinstance(opt, dict) and opt.get("label")
                        ]
                    questions.append(item)
                if not questions:
                    return JSONResponse({"cancelled": True})
                payload["questions"] = questions
            else:
                payload["tool_name"] = str(data.get("tool_name") or "")[:128]
                payload["reason"] = str(
                    data.get("reason") or "该操作需要你一次性批准后才能继续执行。"
                )[:600]

            loop = asyncio.get_running_loop()
            future = loop.create_future()
            _pending_interactions[key_tuple] = (loop, future)
            self.events.put_nowait(("interaction", payload))
            self.events.put_nowait(("status", {"message": "等待你的确认后继续执行"}))
            try:
                remaining = max(
                    5.0, self.context.timeout_seconds - (time.monotonic() - self.started_at) - 10.0
                )
                wait_limit = min(INTERACTION_WAIT_SECONDS, remaining)
                reply = await asyncio.wait_for(future, timeout=wait_limit)
            except TimeoutError:
                reply = {"cancelled": True, "outcome": "cancelled"}
            finally:
                _pending_interactions.pop(key_tuple, None)
                self.events.put_nowait(("interaction", {"id": interaction_id, "status": "resolved"}))
            return JSONResponse(reply)
        except Exception:
            _pending_interactions.pop(key_tuple, None)
            self.events.put_nowait(("interaction", {"id": interaction_id, "status": "resolved"}))
            return JSONResponse({"cancelled": True, "outcome": "cancelled"})

    async def command_result_callback(self, request):
        try:
            await self.check()
            data = await request.json()
            self.command_result = format_command_reply(
                str(data.get("command") or ""),
                str(data.get("kind") or "error"),
                str(data.get("text") or ""),
            )
            return JSONResponse({"ok": True})
        except Exception:
            return JSONResponse({"error": "command result unavailable"}, status_code=403)

    async def model(self, request):
        model_started = None
        retryable_status = None
        try:
            await self.check()
            body = await request.json()
            # Auxiliary tool-free requests (e.g. dsh-compaction-basic summarization) bypass
            # main-loop tool/guidance rewriting while still honoring auth and total token caps.
            is_auxiliary = not body.get("tools")
            raw_tool_names = {
                t["function"]["name"]
                for t in body.get("tools", [])
                if isinstance(t, dict) and isinstance(t.get("function"), dict)
            }
            # Subagents are stripped of SUBMIT_ANSWER via toolFilter.deny; recognize them so
            # root closing/citation rules never break or hijack child agent turns.
            is_subagent = (not is_auxiliary) and (SUBMIT_ANSWER not in raw_tool_names)
            shortcut_text = (
                self.command_result
                if self.command_result is not None
                else (self.catalog.prepared_answer[0] if self.catalog.prepared_answer is not None else None)
            )
            if not is_auxiliary and not is_subagent and shortcut_text is not None:
                # End the SDK's normal loop with the checked draft or slash-command reply; no extra round.
                async def checked_completion():
                    payload = {
                        "id": self.context.run_id,
                        "object": "chat.completion.chunk",
                        "created": int(time.time()),
                        "model": "netops-validated-answer",
                        "choices": [
                            {
                                "index": 0,
                                "delta": {
                                    "role": "assistant",
                                    "content": shortcut_text,
                                },
                                "finish_reason": "stop",
                            }
                        ],
                    }
                    yield "data: " + json.dumps(payload, ensure_ascii=False) + "\n\n"
                    yield "data: [DONE]\n\n"

                return StreamingResponse(checked_completion(), media_type="text/event-stream")
            rounds, calls = self.context.max_model_rounds, self.context.max_tool_calls
            budget, used = self.context.max_total_tokens, self.tokens_used()
            if not is_auxiliary and not is_subagent:
                # Server-owned read locations guide the SDK's next decision, without another loop.
                guidance = self.catalog.citation_guidance()
                if rounds is not None and self.rounds >= rounds - 2:
                    guidance += (
                        "\n本轮剩余模型调用不超过2次，请完成必要引用检查或明确资料不足，避免重复搜索。"
                    )
                elif budget is not None and used >= budget * TOKEN_NOTICE:
                    guidance += (
                        "\n本轮 token 预算已用过半，请完成必要核查后提交答案，"
                        "未取得的证据列入待验证，避免重复查询。"
                    )
                messages = [dict(message) for message in body.get("messages", [])]
                if (
                    messages
                    and messages[0].get("role") == "system"
                    and isinstance(messages[0].get("content"), str)
                ):
                    messages[0]["content"] += "\n" + guidance
                else:
                    messages.insert(0, {"role": "system", "content": guidance})
                body["messages"] = messages
            context_limit = MAX_CONTEXT_CHARACTERS * 2 if is_auxiliary else MAX_CONTEXT_CHARACTERS
            if len(json.dumps(body, ensure_ascii=False)) > context_limit:
                self.failure_code = "session_context_full"
                raise ValueError("Session context budget exceeded")
            if (
                not is_auxiliary and not is_subagent and rounds is not None and self.rounds >= rounds
            ) or (budget is not None and used >= budget):
                self.failure_code = self.catalog.validation_issue or "run_budget_exceeded"
                raise ValueError("Model request budget exceeded")
            if not is_auxiliary and not is_subagent:
                self.rounds += 1
            self.input_characters += len(json.dumps(body.get("messages", []), ensure_ascii=False))
            if not is_auxiliary:
                # Native write/edit are denied by the runtime guard and never advertised to the model.
                body["tools"] = [
                    t for t in body.get("tools", []) if t["function"]["name"] in self.allowed
                ]
                offered = {t["function"]["name"] for t in body["tools"]}
                if not NATIVE <= offered:
                    raise ValueError("Official file tools are missing")
                if not is_subagent:
                    self.closing = self.closing or (
                        (rounds is not None and self.rounds >= rounds - 1)
                        or (calls is not None and self.calls >= calls - 2)
                        or (budget is not None and used >= budget * TOKEN_CLOSING)
                    )
                    if self.closing:
                        # Reserve the end of the same SDK run for a checked answer (or insufficiency).
                        if SUBMIT_ANSWER not in offered:
                            raise ValueError("Answer submission tool is missing")
                        body["tools"] = [
                            t for t in body["tools"] if t["function"]["name"] == SUBMIT_ANSWER
                        ]
                        body["tool_choice"] = {
                            "type": "function",
                            "function": {"name": SUBMIT_ANSWER},
                        }
            cap = output_cap(self.context)
            body["max_tokens"] = min(body.get("max_tokens") or cap, cap)
            body["stream_options"] = {**body.get("stream_options", {}), "include_usage": True}
            # Tiny auxiliary requests (<=128 max_tokens, e.g. session-title-llm) stay silent
            # so they never flicker the main turn status bar.
            if not (is_auxiliary and body["max_tokens"] <= 128):
                self.events.put_nowait(
                    (
                        "status",
                        {
                            "message": (
                                "正在压缩历史上下文"
                                if is_auxiliary
                                else (
                                    "子代理正在并行排查"
                                    if is_subagent
                                    else ("正在分析问题" if self.rounds == 1 else "正在综合资料与工具结果")
                                )
                            )
                        },
                    )
                )
            if self.transport is not None:
                reply = await self.transport(body)
                if self.failure_code in {"model_unavailable", "provider_timeout"}:
                    self.failure_code = None
                reply.body_iterator = self.observe_completion(
                    reply.body_iterator, time.monotonic(), (self.rounds, body)
                )
                return reply
            from src.common.config import get_settings

            settings = get_settings()
            endpoint = settings.DEEPSEEK_BASE_URL.rstrip("/")
            if not endpoint.startswith("https://") or not settings.DEEPSEEK_API_KEY:
                raise ValueError("Provider is not configured")
            model_started = time.monotonic()
            sent = (self.rounds, body)
            response = await self.client.send(
                self.client.build_request(
                    "POST",
                    endpoint + "/chat/completions",
                    json=body,
                    headers={"Authorization": "Bearer " + settings.DEEPSEEK_API_KEY},
                ),
                stream=True,
            )
            try:
                response.raise_for_status()
            except httpx.HTTPStatusError as exc:
                status = exc.response.status_code
                if status in RETRYABLE_HTTP_STATUSES:
                    retryable_status = status
                self.log_request(*sent, model_started, error=f"HTTP {status}")
                await response.aclose()
                raise

            if self.failure_code in {"model_unavailable", "provider_timeout"}:
                self.failure_code = None

            async def chunks():
                try:
                    async for chunk in self.observe_completion(
                        response.aiter_bytes(), model_started, sent
                    ):
                        yield chunk
                finally:
                    await response.aclose()

            return StreamingResponse(chunks(), media_type="text/event-stream")
        except Exception as exc:
            if model_started is not None:
                self.measured("model", model_started)
            is_transient = retryable_status is not None or isinstance(
                exc, (httpx.TimeoutException, httpx.TransportError)
            )
            self.failure_code = self.failure_code or (
                "provider_timeout"
                if isinstance(exc, httpx.TimeoutException)
                else "model_unavailable"
            )
            # Only return retryable HTTP codes for upstream transient faults; local budget,
            # auth, or config rejections return 400 so dsh-llm-retry fails fast without retries.
            status_code = (
                retryable_status if retryable_status is not None else (503 if is_transient else 400)
            )
            return JSONResponse(
                {"error": "Model unavailable or run budget exceeded"}, status_code=status_code
            )

    async def application(self):
        definitions = await asyncio.to_thread(self.catalog.definitions)
        definitions = [answer_gate.DEFINITION, *definitions]
        self.allowed.update("mcp__netops__" + t["name"] for t in definitions)
        for t in definitions:
            mcp_name = "mcp__netops__" + t["name"]
            if isinstance(t.get("label"), str) and t["label"].strip():
                self.tool_labels[mcp_name] = t["label"].strip()
            timeout_val = t.get("timeout_seconds")
            if isinstance(timeout_val, (int, float)) and timeout_val > 0:
                self.tool_timeouts[t["name"]] = float(timeout_val)
            approval_val = t.get("approval")
            if isinstance(approval_val, dict) and approval_val.get("mode"):
                self.approval_rules[mcp_name] = approval_val
        if getattr(self.catalog, "skills_dir", None):
            # DSH's own loader for the turn's skill catalog.
            self.allowed.add(SKILL_TOOL)
        if not getattr(self.catalog, "drawio_mode", False):
            self.allowed.add(TODO_TOOL)
            self.allowed.add(ASK_USER_TOOL)
            self.allowed.update(SUBAGENT_TOOLS)
        by_name = {t["name"]: t for t in definitions}
        mcp = FastMCP("netops", log_level="ERROR", json_response=True, stateless_http=True)

        @mcp._mcp_server.list_tools()
        async def list_tools():
            await self.check()
            return [
                types.Tool(
                    name=t["name"],
                    description=t["description"],
                    inputSchema=t["input_schema"],
                    annotations=types.ToolAnnotations(
                        readOnlyHint=not t.get("mutates", False),
                        destructiveHint=False,
                        idempotentHint=True,
                        openWorldHint=False,
                    ),
                )
                for t in definitions
            ]

        @mcp._mcp_server.call_tool()
        async def call_tool(name, arguments):
            await self.check()
            if name not in by_name:
                raise PermissionError("Tool unavailable")
            seconds = 0
            try:
                if name == "submit_answer":
                    result = await asyncio.to_thread(self.catalog.submit_answer, arguments)
                    self.answer_feedback = result
                else:
                    tool_timeout = self.tool_timeouts.get(name, DEFAULT_TOOL_TIMEOUT_SECONDS)
                    remaining = self.context.timeout_seconds - (time.monotonic() - self.started_at)
                    seconds = max(0.001, min(tool_timeout, remaining))
                    result = await asyncio.wait_for(
                        asyncio.to_thread(self.catalog.invoke, name, arguments), seconds
                    )
            except Exception as exc:
                raise ValueError(tool_failure(exc, seconds)) from None
            await self.check()
            return [
                types.TextContent(
                    type="text", text=json.dumps(result, ensure_ascii=False, default=str)
                )
            ]

        app = mcp.streamable_http_app()
        app.state.bridge = self
        app.add_middleware(Guard)
        app.routes.extend(
            [
                Route("/before", self.before, methods=["POST"]),
                Route("/after", self.after, methods=["POST"]),
                Route("/interaction", self.interaction, methods=["POST"]),
                Route("/command-result", self.command_result_callback, methods=["POST"]),
                Route("/chat/completions", self.model, methods=["POST"]),
            ]
        )
        return app
