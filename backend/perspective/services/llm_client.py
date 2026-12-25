from __future__ import annotations

import time

from llm_models import chat_completion_sync, llm_config


class PerspectiveLLMClient:
    def generate(self, prompt: str) -> tuple[str, float]:
        started = time.perf_counter()
        text = chat_completion_sync(
            [
                {
                    "role": "system",
                    "content": (
                        "You generate persona-grounded political reactions. "
                        "Follow output format exactly with Interpretation and Reaction sections."
                    ),
                },
                {"role": "user", "content": prompt},
            ],
            config=llm_config("PERSPECTIVE_LLM_MODEL", "LITE_MODEL"),
            max_tokens=500,
            temperature=0.7,
            timeout=40.0,
        )
        return text, time.perf_counter() - started
