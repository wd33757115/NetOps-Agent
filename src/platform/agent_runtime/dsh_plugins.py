"""DSH Cordis plugin assembly, native tool constants, and prompt attachment helpers."""

import base64
from pathlib import Path

from .dsh_prompts import SUBAGENT_PERSONA

NATIVE = {"read", "glob", "grep"}
SKILL_TOOL = "skill"
TODO_TOOL = "todo_write"
ASK_USER_TOOL = "ask_user_question"
SUBAGENT_TOOLS = frozenset({"subagent", "subagent_fork"})
SUBMIT_ANSWER = "mcp__netops__submit_answer"
HYPOTHESES_TOOL = "mcp__netops__update_hypotheses"


def skill_rows(skills_dir):
    """Official DSH skills: one generated root per turn, no project or user roots."""
    return [
        {"id": "skills", "name": "@deepseek-ai/dsh-skill"},
        {
            "id": "skill-files",
            "name": "@deepseek-ai/dsh-skill-filesystem",
            "config": {
                "includeDefaultRoots": False,
                "customSkillDirs": [str(skills_dir)],
                "watch": False,
            },
        },
        {"id": "skill-tool", "name": "@deepseek-ai/dsh-tool-skill"},
    ]


def prompt_images(catalog):
    """Images attached to this question, for a model that takes them (attachments.load)."""
    return [item for item in getattr(catalog, "attachments", None) or [] if item.get("image")]


def prompt_content(text, images):
    """The SDK prompt: text alone, or text and DSH image blocks the runtime stores as attachments."""
    if not images:
        return text
    return [
        {"type": "text", "text": text},
        *(
            {
                "type": "image",
                "data": base64.b64encode(item["image"]).decode(),
                "mimeType": item["media_type"],
            }
            for item in images
        ),
    ]


def patch_file(
    home,
    port,
    *,
    active_diagnostics=False,
    durable=False,
    thinking=False,
    skills_dir=None,
    images=False,
    spill_dir=None,
    enable_subagent=True,
    enable_todo=True,
    enable_interaction=True,
    enable_compact_command=True,
    mcp_tool_timeout_ms=None,
):
    import yaml

    rows = [
        {"id": name, "disabled": True}
        for name in (
            "persistent-bash",
            "persistent-pwsh",
            "terminal-bash",
            "terminal-pwsh",
        )
    ]
    rows.append(
        {
            "id": "llm-deepseek",
            "config": {
                "protocol": "chat-completions",
                # Off unless the conversation chose a reasoning effort.
                "thinking": "enabled" if thinking else "disabled",
                "streamIdleTimeoutMs": 35000,
                # Bounded normal retry for transient upstream 429/5xx/timeout/transport faults.
                "retryPolicy": {
                    "mode": "normal",
                    "maxRetries": 2,
                    "backoff": {
                        "initialDelayMs": 500,
                        "maxDelayMs": 4000,
                        "jitterRatio": 0.1,
                    },
                },
            },
        }
    )
    # Session logs stay on our server, never uploaded as an extra provider API.
    rows.append({"id": "session-log-deepseek", "disabled": True})
    if durable:
        rows.append(
            {
                "insert": [
                    {"id": "netops-session", "name": str(Path(__file__).with_name("dsh_session.cjs"))},
                    {"id": "session-checkpoint-policy", "name": "@deepseek-ai/dsh-session-checkpoint-policy"},
                ]
            }
        )
    spill_plugins = (
        [
            {
                "id": "spill-local",
                "name": "@deepseek-ai/dsh-spill-local",
                "config": {"root": str(spill_dir), "cleanupPeriodDays": 7},
            },
            {
                "id": "spill-policy",
                "name": "@deepseek-ai/dsh-spill-policy",
                "config": {"maxInlineBytes": 50000},
            },
        ]
        if spill_dir
        else []
    )
    todo_plugins = (
        [
            {
                "id": "tool-todo",
                "name": "@deepseek-ai/dsh-tool-todo",
                "config": {"allowParallelInProgress": True},
            }
        ]
        if enable_todo
        else []
    )
    subagent_deny = [
        SUBMIT_ANSWER,
        HYPOTHESES_TOOL,
        "subagent",
        "subagent_fork",
        *([TODO_TOOL] if enable_todo else []),
        *([ASK_USER_TOOL] if enable_interaction else []),
    ]
    interaction_plugins = (
        [
            {"id": "user-questions", "name": "@deepseek-ai/dsh-user-questions"},
            {"id": "tool-ask-user", "name": "@deepseek-ai/dsh-tool-ask-user"},
            {
                "id": "approval",
                "name": "@deepseek-ai/dsh-user-approval",
                "config": {"policy": "ask"},
            },
        ]
        if enable_interaction
        else []
    )
    # Note: @deepseek-ai/dsh-session-title-first-prompt-llm cannot be mounted in sdk-runtime
    # 0.1.5-rc.1 because its transitive dependency @deepseek-ai/dsh-session-title-llm is omitted
    # from the bundled executable; NetOps generates concise first-turn titles asynchronously instead.
    compact_command_plugins = (
        [
            {"id": "commands", "name": "@deepseek-ai/dsh-commands"},
            {"id": "command-compact", "name": "@deepseek-ai/dsh-command-compact"},
        ]
        if enable_compact_command
        else []
    )
    subagent_plugins = (
        [
            {"id": "subagent", "name": "@deepseek-ai/dsh-subagent"},
            {
                "id": "subagent-spawn-in-process",
                "name": "@deepseek-ai/dsh-subagent-spawn-in-process",
                "config": {"providerName": "spawn"},
            },
            {
                "id": "subagent-fork-in-process",
                "name": "@deepseek-ai/dsh-subagent-fork-in-process",
                "config": {"providerName": "fork"},
            },
            {
                "id": "tool-subagent",
                "name": "@deepseek-ai/dsh-tool-subagent",
                "config": {
                    "provider": "spawn",
                    "toolName": "subagent",
                    "enableRunInBackground": False,
                    "backgroundMode": "one-shot",
                    "maxDepth": 1,
                    "persona": SUBAGENT_PERSONA,
                    "toolFilter": {"deny": subagent_deny},
                },
            },
            {
                "id": "tool-subagent-fork",
                "name": "@deepseek-ai/dsh-tool-subagent",
                "config": {
                    "provider": "fork",
                    "toolName": "subagent_fork",
                    "enableRunInBackground": False,
                    "backgroundMode": "one-shot",
                    "maxDepth": 1,
                    "toolFilter": {"deny": subagent_deny},
                },
            },
        ]
        if enable_subagent
        else []
    )
    timeout_ms = (
        int(mcp_tool_timeout_ms)
        if mcp_tool_timeout_ms is not None
        else (80000 if active_diagnostics else 10000)
    )
    rows.append(
        {
            "insert": [
                {"id": "files", "name": "@deepseek-ai/dsh-fs-local"},
                {
                    "id": "file-tools",
                    "name": "@deepseek-ai/dsh-tool-fs",
                    "config": {"readLimit": 100, "readMaxBytes": 8000, "readMaxLineLength": 2000},
                },
                {
                    "id": "search-tools",
                    "name": "@deepseek-ai/dsh-tool-fs-search",
                    "config": {
                        "sampleOverCapGlobResults": False,
                        "globMaxResults": 60,
                        "grepMaxMatches": 40,
                        "grepMaxLineBytes": 500,
                        "rawOutputMaxBytes": 1000000,
                        "timeoutMs": 10000,
                    },
                },
                # Context pressure metering, model-free tool-output pruning, and automatic compaction.
                {"id": "token-meter", "name": "@deepseek-ai/dsh-token-meter"},
                {
                    "id": "tool-result-pruner",
                    "name": "@deepseek-ai/dsh-compaction-tool-result-pruner",
                    "config": {"thresholdChars": 8192, "headChars": 4096, "tailChars": 1024},
                },
                {
                    "id": "compaction-basic",
                    "name": "@deepseek-ai/dsh-compaction-basic",
                    "config": {
                        "thresholdRatio": 0.15,
                        "retainRatio": 0.05,
                        "maxTokens": 4096,
                        "compactionRetries": 1,
                        "maxOverflowRetries": 1,
                        "auto": True,
                    },
                },
                # Spill oversized plain-text tool outputs to private session files with preview.
                *spill_plugins,
                # Structured todo checklist, human-in-the-loop interaction, slash commands, and parallel subagents.
                *todo_plugins,
                *interaction_plugins,
                *compact_command_plugins,
                *subagent_plugins,
                # Loop hygiene, cooperative tool timeouts, and Beijing-time step clock.
                {
                    "id": "repeat-tool-reminder",
                    "name": "@deepseek-ai/dsh-repeat-tool-reminder",
                    "config": {
                        "thresholds": [3, 5, 8],
                        "exclude": [
                            HYPOTHESES_TOOL,
                            *([TODO_TOOL] if enable_todo else []),
                            *([ASK_USER_TOOL] if enable_interaction else []),
                        ],
                        "argumentsPreviewChars": 500,
                    },
                },
                {"id": "timeout-policy", "name": "@deepseek-ai/dsh-tool-call-timeout-policy"},
                {
                    "id": "time-context",
                    "name": "@deepseek-ai/dsh-time-context",
                    "config": {"timeZone": "Asia/Shanghai", "refreshIntervalMs": 60000},
                },
                *(skill_rows(skills_dir) if skills_dir else []),
                # DSH keeps attached images in its own store below the session's DSH home.
                *([{"id": "attachments", "name": "@deepseek-ai/dsh-attachment-local"}] if images else []),
                {"id": "netops-boundary", "name": str(Path(__file__).with_name("dsh_guard.cjs"))},
                {
                    "id": "netops-mcp",
                    "name": "@deepseek-ai/dsh-mcp-client",
                    "config": {
                        "transport": "streamable-http",
                        "serverName": "netops",
                        "url": f"http://127.0.0.1:{port}/mcp",
                        "headers": {"Authorization": "__RUN_TOKEN__"},
                        "toolCallTimeoutMs": timeout_ms,
                        "failOnStartupError": True,
                        "reconnect": {"enabled": False},
                    },
                },
            ]
        }
    )
    text = yaml.safe_dump(rows, allow_unicode=True, sort_keys=False)
    text = text.replace(
        "Authorization: __RUN_TOKEN__",
        "Authorization: !!js \"'Bearer ' + process.env.NETOPS_DSH_RUN_TOKEN\"",
    )
    path = home / "netops.patch.yml"
    path.write_text(text, encoding="utf-8")
    return path
