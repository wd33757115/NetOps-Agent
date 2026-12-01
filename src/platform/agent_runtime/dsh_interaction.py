"""Human-in-the-loop interaction broker, slash-command formatting, and async session title generation."""

import asyncio
import logging

import httpx

logger = logging.getLogger(__name__)

INTERACTION_WAIT_SECONDS = 180
# In-flight human interaction futures keyed by (actor_id, run_id, interaction_id).
_pending_interactions: dict[tuple[str, str, str], tuple[asyncio.AbstractEventLoop, asyncio.Future]] = {}


def resolve_interaction(actor_id: str, run_id: str, interaction_id: str, payload: dict) -> bool:
    """Resolve one pending mid-turn human interaction (question answer or approval outcome)."""
    entry = _pending_interactions.pop((actor_id, run_id, interaction_id), None)
    if entry is None:
        return False
    loop, future = entry

    def _deliver():
        if not future.done():
            future.set_result(payload)

    loop.call_soon_threadsafe(_deliver)
    return True


def cancel_run_interactions(actor_id: str, run_id: str) -> None:
    """Fail-close any pending interactions when a run finishes, cancels, or times out."""
    keys = [k for k in list(_pending_interactions) if k[0] == actor_id and k[1] == run_id]
    for k in keys:
        resolve_interaction(*k, {"cancelled": True, "outcome": "cancelled"})


def format_command_reply(command: str, kind: str, text: str) -> str:
    """Format a DSH slash-command execution outcome as a concise Chinese assistant reply."""
    text = (text or "").strip()
    if command == "/compact":
        if kind == "success":
            if "No compactable history" in text:
                return "当前会话暂无可压缩的历史记录。"
            return f"已完成手动上下文压缩（{text}）。后续提问将基于压缩后的上下文继续。"
        return f"未能完成上下文压缩：{text or '请稍后重试。'}"
    return text or f"命令 {command} 执行完成。"


async def generate_session_title(question: str, model_id: str | None = None) -> str | None:
    """Generate a concise <=12 CJK-char title for a new conversation via a lightweight auxiliary call."""
    cleaned_q = " ".join(str(question or "").split()).strip()
    if not cleaned_q:
        return None
    from src.common.config import get_settings

    settings = get_settings()
    endpoint = (settings.DEEPSEEK_BASE_URL or "").rstrip("/")
    api_key = settings.DEEPSEEK_API_KEY
    if not endpoint.startswith("https://") or not api_key:
        return None
    body = {
        "model": model_id or settings.LLM_MODEL,
        "messages": [
            {
                "role": "system",
                "content": (
                    "你是会话标题生成器。根据用户的第一条消息，总结一个简洁准确的中文短标题"
                    "（不超过 12 个汉字，不要加引号、书名号、序号或末尾标点，只输出标题本身）。"
                ),
            },
            {"role": "user", "content": cleaned_q[:1200]},
        ],
        "max_tokens": 48,
        "temperature": 0.2,
        "stream": False,
        # deepseek-v4 models think by default; reasoning would consume the whole 48-token
        # budget and leave an empty title (same switch the main runs send).
        "thinking": {"type": "disabled"},
    }
    try:
        async with httpx.AsyncClient(timeout=15, trust_env=False) as client:
            resp = await client.post(
                endpoint + "/chat/completions",
                json=body,
                headers={"Authorization": "Bearer " + api_key},
            )
            resp.raise_for_status()
            data = resp.json()
        raw = (((data.get("choices") or [{}])[0].get("message") or {}).get("content") or "").strip()
        title = " ".join(raw.splitlines()).strip(" \"'“”‘’《》【】。.!！?？:：")[:40]
        if not title:
            logger.warning("Session title generation returned empty content")
        return title or None
    except Exception as exc:
        logger.warning("Session title generation failed: %s: %s", type(exc).__name__, exc)
        return None
