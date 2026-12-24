"""
hybrid_chatbot/llm_client.py
---------------------------
Chatbot-facing wrapper around the shared LLM provider (see llm_models.py).
"""

from __future__ import annotations

import time

from llm_models import chat_completion_sync

from .config import chat_llm_config


class LLMClient:
    @property
    def config(self):
        return chat_llm_config()

    @property
    def api_key(self) -> str:
        return self.config.api_key

    @property
    def base_url(self) -> str:
        return self.config.base_url

    @property
    def model(self) -> str:
        return self.config.model

    def generate(self, system_prompt: str, user_prompt: str, max_tokens: int = 400) -> tuple[str, float]:
        t0 = time.perf_counter()
        text = chat_completion_sync(
            [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            config=self.config,
            max_tokens=max_tokens,
            temperature=0.2,
            timeout=30.0,
        )
        return text, time.perf_counter() - t0
