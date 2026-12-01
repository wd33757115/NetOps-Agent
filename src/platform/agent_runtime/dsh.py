"""Official DSH runtime lifecycle glue; delegates prompts, plugins, interaction, and MCP bridge."""

import asyncio
import contextlib
import json
import logging
import os
import signal
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import httpx
import uvicorn

from src.apps.assistant.backend import answer_gate

from .base import AgentEvent
from .dsh_bridge import (
    DEFAULT_TOOL_TIMEOUT_SECONDS,
    MAX_CONTEXT_CHARACTERS,
    MAX_OUTPUT_TOKENS,
    RETRYABLE_HTTP_STATUSES,
    THINKING_OUTPUT_TOKENS,
    TOKEN_CLOSING,
    TOKEN_NOTICE,
    UNAVAILABLE,
    Bridge,
    Guard,
    output_cap,
    tool_failure,
)
from .dsh_interaction import (
    INTERACTION_WAIT_SECONDS,
    _pending_interactions,
    cancel_run_interactions,
    format_command_reply,
    generate_session_title,
    resolve_interaction,
)
from .dsh_plugins import (
    ASK_USER_TOOL,
    NATIVE,
    SKILL_TOOL,
    SUBAGENT_TOOLS,
    SUBMIT_ANSWER,
    TODO_TOOL,
    patch_file,
    prompt_content,
    prompt_images,
    skill_rows,
)
from .dsh_prompts import (
    AUTOMATION,
    DIAGNOSIS,
    DOCS,
    DOCSETS,
    DRAWIO,
    EVIDENCE,
    LIVE,
    READ_ONLY,
    SUBAGENT_PERSONA,
    system_prompt,
)
from .session_store import clear_native_sessions, key, native_logs, scope_key, session_home
from .timeline import requests_path

logger = logging.getLogger(__name__)

ROOT = Path(__file__).resolve().parents[3]
MAX_CONCURRENCY = max(1, int(os.environ.get("NETOPS_DSH_MAX_CONCURRENCY", "4")))
QUEUE_WAIT_SECONDS = 120
_slots = asyncio.Semaphore(MAX_CONCURRENCY)

__all__ = [
    "ASK_USER_TOOL",
    "AUTOMATION",
    "Bridge",
    "DEFAULT_TOOL_TIMEOUT_SECONDS",
    "DIAGNOSIS",
    "DOCS",
    "DOCSETS",
    "DRAWIO",
    "DshRuntime",
    "EVIDENCE",
    "Guard",
    "INTERACTION_WAIT_SECONDS",
    "LIVE",
    "MAX_CONCURRENCY",
    "MAX_CONTEXT_CHARACTERS",
    "MAX_OUTPUT_TOKENS",
    "NATIVE",
    "QUEUE_WAIT_SECONDS",
    "READ_ONLY",
    "RETRYABLE_HTTP_STATUSES",
    "ROOT",
    "SKILL_TOOL",
    "SUBAGENT_PERSONA",
    "SUBAGENT_TOOLS",
    "SUBMIT_ANSWER",
    "THINKING_OUTPUT_TOKENS",
    "TODO_TOOL",
    "TOKEN_CLOSING",
    "TOKEN_NOTICE",
    "UNAVAILABLE",
    "_pending_interactions",
    "_slots",
    "cancel_run_interactions",
    "format_command_reply",
    "generate_session_title",
    "httpx",
    "output_cap",
    "patch_file",
    "prompt_content",
    "prompt_images",
    "resolve_interaction",
    "skill_rows",
    "system_prompt",
    "tool_failure",
]


class DshRuntime:
    def __init__(self, *, transport=None, sessions_root=None, durable=None):
        self.transport = transport
        # durable=False 强制走临时运行目录（按次隔离、跑完自动清理，不落会话
        # 历史）；不传或传 True 保持原判定，既有调用方行为不变。
        if durable is False:
            self.sessions_root = None
        else:
            self.sessions_root = (
                sessions_root
                if sessions_root is not None
                else (ROOT / ".runtime/assistant-sessions" if transport is None else None)
            )
        self.active = {}

    async def cancel(self, run_id, *, actor_id):
        entry = self.active.get(run_id)
        if entry is None:
            return False
        actor, task, bridge = entry
        if actor != actor_id:
            raise PermissionError("Run belongs to another user")
        bridge.closed = True
        task.cancel()
        return True

    async def start(self, context, messages, catalog):
        if context.actor_id != catalog.actor_id or context.run_id in self.active:
            raise PermissionError("Invalid run identity")
        events = asyncio.Queue()
        bridge = Bridge(context, catalog, events, transport=self.transport)
        task = asyncio.create_task(self._run(context, messages, bridge))
        self.active[context.run_id] = (context.actor_id, task, bridge)
        try:
            yield AgentEvent(context.run_id, "run_started", {"executor": "dsh"})
            # Queue wait has its own bounded timeout inside _run so queuing never eats execution time.
            async with asyncio.timeout(context.timeout_seconds + QUEUE_WAIT_SECONDS + 15):
                while not task.done() or not events.empty():
                    try:
                        kind, data = await asyncio.wait_for(events.get(), 0.1)
                        yield AgentEvent(context.run_id, kind, data)
                    except TimeoutError:
                        pass
                answer, citations = await task
                yield AgentEvent(context.run_id, "metrics", bridge.statistics())
                if bridge.session_title:
                    yield AgentEvent(context.run_id, "title", {"title": bridge.session_title})
                for citation in citations:
                    yield AgentEvent(context.run_id, "citation", citation)
                yield AgentEvent(context.run_id, "text_delta", {"text": answer})
                yield AgentEvent(context.run_id, "completed")
        except asyncio.CancelledError:
            yield AgentEvent(context.run_id, "metrics", bridge.statistics())
            yield AgentEvent(context.run_id, "cancelled", {"code": "cancelled"})
        except TimeoutError:
            yield AgentEvent(context.run_id, "metrics", bridge.statistics())
            yield AgentEvent(
                context.run_id, "failed", {"code": bridge.failure_code or "deadline_exceeded"}
            )
        except Exception:
            logger.exception("DSH run %s failed", context.run_id)
            yield AgentEvent(context.run_id, "metrics", bridge.statistics())
            yield AgentEvent(
                context.run_id, "failed", {"code": bridge.failure_code or "dsh_run_failed"}
            )
        finally:
            bridge.closed = True
            cancel_run_interactions(context.actor_id, context.run_id)
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
            self.active.pop(context.run_id, None)

    async def _run(self, context, messages, bridge):
        if _slots.locked():
            bridge.events.put_nowait(
                ("status", {"message": "当前并发任务已满，正在排队等待执行槽位"})
            )
        try:
            async with asyncio.timeout(QUEUE_WAIT_SECONDS):
                await _slots.acquire()
        except TimeoutError:
            bridge.failure_code = "queue_timeout"
            raise
        try:
            # Start the execution clock only after acquiring a concurrency slot.
            bridge.started_at = time.monotonic()
            async with asyncio.timeout(context.timeout_seconds):
                if self.sessions_root is not None:
                    with session_home(
                        self.sessions_root, context.actor_id, context.session_id
                    ) as home:
                        return await self._run_at(context, messages, bridge, home, durable=True)
                run_root = (ROOT / ".runtime/assistant-runs").resolve()
                run_root.mkdir(parents=True, exist_ok=True)
                with tempfile.TemporaryDirectory(
                    dir=run_root, prefix="turn-", ignore_cleanup_errors=True
                ) as directory:
                    home = Path(directory).resolve()
                    if home.parent != run_root:
                        raise RuntimeError("Invalid temporary run directory")
                    return await self._run_at(context, messages, bridge, home)
        finally:
            _slots.release()

    async def _run_at(self, context, messages, bridge, home, *, durable=False):
        setup_started = time.monotonic()
        workspace = home / "documents"
        await asyncio.to_thread(bridge.catalog.prepare, workspace)
        app = await bridge.application()
        runtime_home = home
        if durable:
            runtime_home = home / "scopes" / scope_key(bridge.catalog, bridge.allowed)
            runtime_home.mkdir(parents=True, exist_ok=True)
        session_id = key(context.actor_id + ":" + context.session_id) if durable else "netops"
        sessions_dir = runtime_home / "sessions"
        resume_allowed = getattr(context, "resume_session", True)
        if durable and not resume_allowed:
            clear_native_sessions(sessions_dir)
        continued = durable and resume_allowed and any(native_logs(sessions_dir))
        last_user_text = (
            str(messages[-1].get("content") or "").strip()
            if messages and messages[-1].get("role") == "user"
            else ""
        )
        slash_command = "/compact" if last_user_text == "/compact" else ""
        if slash_command == "/compact" and (not durable or not continued):
            return format_command_reply("/compact", "success", "No compactable history yet."), []
        trace_path = None
        if durable:
            runs = runtime_home / "runs"
            runs.mkdir(exist_ok=True)
            trace_path = runs / (key(context.run_id) + ".jsonl")
            bridge.request_log = requests_path(trace_path)
            bridge.request_log.parent.mkdir(exist_ok=True)
            trace_path.with_suffix(".json").write_text(
                json.dumps(
                    {
                        "run_id": context.run_id,
                        "conversation_id": context.session_id,
                        "session_id": session_id,
                        "continued": continued,
                        "started_at": time.time(),
                    }
                ),
                encoding="utf-8",
            )
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        server = uvicorn.Server(uvicorn.Config(app, log_level="error", timeout_graceful_shutdown=2))
        # The Gateway, not a per-turn loopback server, owns process signals.
        server.capture_signals = contextlib.nullcontext
        server_task = asyncio.create_task(server.serve(sockets=[sock]))
        proc = None
        try:
            for _ in range(100):
                if server.started:
                    break
                if server_task.done():
                    await server_task
                    raise RuntimeError("Tool server did not start")
                await asyncio.sleep(0.02)
            if not server.started:
                raise RuntimeError("Tool server startup timed out")
            spill_dir = (runtime_home / "spills").resolve()
            spill_dir.mkdir(parents=True, exist_ok=True)
            if hasattr(bridge.catalog, "spill_root"):
                bridge.catalog.spill_root = spill_dir
            drawio_mode = bool(getattr(bridge.catalog, "drawio_mode", False))
            patch = patch_file(
                runtime_home,
                port,
                active_diagnostics=getattr(bridge.catalog, "active_diagnostics", False),
                durable=durable,
                thinking=context.reasoning_effort != "off",
                skills_dir=getattr(bridge.catalog, "skills_dir", None),
                images=bool(prompt_images(bridge.catalog)),
                spill_dir=spill_dir,
                enable_subagent=not drawio_mode,
                enable_todo=not drawio_mode,
                enable_interaction=not drawio_mode,
                enable_compact_command=(durable and not drawio_mode),
                mcp_tool_timeout_ms=int((bridge.max_tool_timeout() + 5) * 1000),
            )
            env = {
                k: v
                for k, v in os.environ.items()
                if k.upper() in {"SYSTEMROOT", "WINDIR", "COMSPEC", "PATH"}
            }
            # DSH's scratch space (ripgrep spill directories) stays inside the run's home:
            # endpoint protection may deny an unsigned runtime the user's %TEMP%, and
            # grep/glob then fail to start.
            scratch = runtime_home / "tmp"
            scratch.mkdir(exist_ok=True)
            env.update(TEMP=str(scratch), TMP=str(scratch), TMPDIR=str(scratch))
            read_roots = [
                *(str(p) for p in getattr(bridge.catalog, "read_roots", list)()),
                str(spill_dir),
            ]
            env.update(
                NETOPS_DSH_RUN_TOKEN=bridge.token,
                NETOPS_DSH_CALLBACK=f"http://127.0.0.1:{port}",
                NETOPS_DSH_TOOLS=json.dumps(sorted(bridge.allowed)),
                NETOPS_DSH_APPROVAL_RULES=json.dumps(bridge.approval_rules, ensure_ascii=False),
                NETOPS_DSH_SESSION_ID=session_id,
                NETOPS_DSH_SLASH_COMMAND=slash_command,
                NETOPS_DSH_READ_ROOTS=json.dumps(read_roots),
                DSH_SYSTEM_PROMPT=system_prompt(
                    getattr(bridge.catalog, "active_diagnostics", False),
                    bool(getattr(bridge.catalog, "automation", None)),
                    docsets=bool(getattr(bridge.catalog, "docset_catalog", None)),
                    drawio=bool(getattr(bridge.catalog, "drawio_mode", False)),
                ),
            )
            from src.common.config import get_settings

            bridge.model_id = context.model or get_settings().LLM_MODEL
            config = {
                "harness": {
                    "dsh_home": str(runtime_home),
                    "profile": "sdk-minimal",
                    "patches": [str(patch)],
                    "cwd": str(workspace),
                    "runtime_cwd": str(workspace),
                    "api_key": bridge.token,
                    "base_url": f"http://127.0.0.1:{port}",
                    "model": bridge.model_id,
                    "max_tokens": output_cap(context),
                    **(
                        {"reasoning_effort": context.reasoning_effort}
                        if context.reasoning_effort != "off"
                        else {}
                    ),
                    "initialize_timeout_seconds": 15,
                    "request_timeout_seconds": context.timeout_seconds,
                },
                "timeout": context.timeout_seconds,
                "trace_path": str(trace_path) if trace_path else None,
                "session_id": session_id,
                "prompt": prompt_content(
                    messages[-1]["content"] if continued else json.dumps(messages, ensure_ascii=False),
                    prompt_images(bridge.catalog),
                ),
            }
            proc = await asyncio.create_subprocess_exec(
                sys.executable,
                str(Path(__file__).with_name("dsh_worker.py")),
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env=env,
                cwd=workspace,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
                start_new_session=os.name != "nt",
            )
            bridge.measured("setup", setup_started)
            title_task = None
            if (
                durable
                and not continued
                and not drawio_mode
                and not slash_command
                and self.transport is None
                and last_user_text
            ):
                title_task = asyncio.create_task(
                    generate_session_title(last_user_text, bridge.model_id)
                )
            try:
                async with httpx.AsyncClient(timeout=35, trust_env=False) as bridge.client:
                    output, errors = await proc.communicate((json.dumps(config) + "\n").encode())
                try:
                    result = json.loads(output)
                except ValueError:
                    logger.error(
                        "DSH worker %s produced no JSON: returncode=%s stderr=%s stdout=%s",
                        context.run_id,
                        proc.returncode,
                        errors[-800:].decode(errors="replace"),
                        output[-400:].decode(errors="replace"),
                    )
                    raise
                if result.get("finish_reason") != "completed" or proc.returncode != 0:
                    logger.error(
                        "DSH worker %s: returncode=%s result=%s stderr=%s",
                        context.run_id,
                        proc.returncode,
                        str(result)[:600],
                        errors[-600:].decode(errors="replace"),
                    )
                reason = result.get("finish_reason")
                bridge.sdk_finish_reason = (
                    reason
                    if reason in {"completed", "error", "cancelled", "interrupted", "stopped"}
                    else "other"
                )
                if bridge.failure_code == "model_output_truncated":
                    raise RuntimeError("Incomplete model output must not be published")
                if proc.returncode != 0 or result["finish_reason"] != "completed":
                    raise RuntimeError("DSH did not complete")
                if isinstance(result.get("session_title"), str) and result["session_title"].strip():
                    bridge.session_title = result["session_title"].strip()
                elif title_task is not None:
                    with contextlib.suppress(Exception):
                        generated = await asyncio.wait_for(title_task, timeout=2.0)
                        if generated:
                            bridge.session_title = generated
            finally:
                if title_task is not None and not title_task.done():
                    title_task.cancel()
                    with contextlib.suppress(asyncio.CancelledError, Exception):
                        await title_task
            await bridge.check()
            if slash_command and bridge.command_result is not None:
                return bridge.command_result, []
            if bridge.catalog.validation_issue:
                bridge.failure_code = bridge.catalog.validation_issue
                raise ValueError("Draft was not corrected")
            if bridge.closing and bridge.catalog.prepared_answer is None:
                bridge.failure_code = "run_budget_exceeded"
                raise ValueError("Finalization ended without a checked answer")
            try:
                validation_started = time.monotonic()
                try:
                    prepared = bridge.catalog.prepared_answer
                    answer = prepared[0] if prepared is not None else result["text"]
                    # Recheck sources and business-App access immediately before publishing.
                    refs = (
                        await asyncio.to_thread(bridge.catalog.references, answer)
                        if prepared is None or prepared[1]
                        else []
                    )
                finally:
                    bridge.measured("citation_validation", validation_started)
            except ValueError as exc:
                bridge.failure_code = answer_gate.reason(exc)[0]
                raise
            return answer, refs
        finally:
            bridge.closed = True
            if proc is not None and proc.returncode is None:
                # Reap the SDK host and its runtime/search descendants on Windows.
                if os.name == "nt":
                    killer = await asyncio.create_subprocess_exec(
                        "taskkill",
                        "/PID",
                        str(proc.pid),
                        "/T",
                        "/F",
                        stdout=asyncio.subprocess.DEVNULL,
                        stderr=asyncio.subprocess.DEVNULL,
                        creationflags=subprocess.CREATE_NO_WINDOW,
                    )
                    await killer.wait()
                else:
                    os.killpg(proc.pid, signal.SIGKILL)
                await proc.wait()
            server.should_exit = True
            with contextlib.suppress(Exception):
                await asyncio.wait_for(server_task, 5)
            sock.close()
