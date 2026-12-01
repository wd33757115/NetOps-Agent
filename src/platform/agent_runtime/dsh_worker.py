"""Credential-minimal SDK subprocess. NetOps never implements the Agent loop here."""

import json
import sys
import threading
import traceback
from contextlib import nullcontext

from deepseek_harness import DeepSeekHarness


def main():
    config = json.loads(sys.stdin.readline())
    harness = DeepSeekHarness(**config["harness"])
    timer = threading.Timer(config["timeout"], harness.close)
    timer.start()
    try:
        trace_path = config.get("trace_path")
        session_title = None
        with open(trace_path, "a", encoding="utf-8") if trace_path else nullcontext() as trace:

            def record(notification):
                nonlocal session_title
                if notification.method == "session.event":
                    ev = notification.payload.get("event")
                    if isinstance(ev, dict) and ev.get("type") == "session/title":
                        data = ev.get("data") or {}
                        source = data.get("source") or {}
                        title = data.get("title")
                        if source.get("kind") == "provider" and isinstance(title, str) and title.strip():
                            session_title = title.strip()
                if trace is not None:
                    trace.write(
                        json.dumps(
                            {"method": notification.method, "payload": notification.payload},
                            ensure_ascii=False,
                        )
                        + "\n"
                    )
                    trace.flush()

            result = harness.run(
                config["prompt"], session_id=config["session_id"], on_notification=record
            )
        # ASCII-only JSON: the Windows console code page (gbk) cannot encode every character
        # a model answer may contain (e.g. U+2194), and this line is the worker's wire protocol.
        print(
            json.dumps(
                {
                    "finish_reason": result.finish_reason,
                    "text": result.final_response,
                    "session_title": session_title,
                },
                ensure_ascii=True,
            ),
            flush=True,
        )
    except Exception:
        traceback.print_exc(file=sys.stderr)
        print(
            json.dumps({"finish_reason": "error", "text": "", "error": traceback.format_exc()[-1500:]}),
            flush=True,
        )
    finally:
        timer.cancel()
        harness.close()


if __name__ == "__main__":
    main()
