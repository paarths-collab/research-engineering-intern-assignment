"""
llm_models.py
-------------
One place that decides which OpenAI model every AI feature uses, and one HTTP
call shared by all of them.

Settings
  OPENAI_API_KEY   the only key
  OPENAI_MODEL     default model for every feature
  Feature-specific variables (LLM_MODEL, PRIMARY_MODEL, ...) can pick another
  OpenAI model. A value that is not an OpenAI model is ignored.

Keys are read at call time, so nothing has to be imported in a special order.
"""

from __future__ import annotations

import logging
import os
import re
from dataclasses import dataclass

import httpx

from api_security import consume_provider_call

logger = logging.getLogger("narrativesignal.llm_models")

OPENAI_BASE_URL = "https://api.openai.com/v1"
DEFAULT_OPENAI_MODEL = "gpt-6.1-terra"

MISSING_KEY_MESSAGE = "OPENAI_API_KEY is not configured on the server."


class LLMError(RuntimeError):
    """A provider call failed. The message is safe to show to a client."""

    def __init__(self, message: str, status: int | None = None):
        super().__init__(message)
        self.status = status

    @property
    def rate_limited(self) -> bool:
        """A 429 that is worth waiting for. An empty account balance is not."""
        return self.status == 429 and "credit" not in str(self)


class LLMEmptyAnswer(LLMError):
    """The provider answered successfully but with no text."""


def _env(name: str) -> str:
    return (os.getenv(name) or "").strip()


def _is_openai_model(model: str) -> bool:
    """OpenAI ids: gpt-4*, gpt-6*, o3/o4-*, chatgpt-*, or a fine-tune."""
    return bool(re.match(r"(gpt-\d|chatgpt-|o\d|ft:)", model))


def openai_model(*env_vars: str) -> str:
    for name in (*env_vars, "OPENAI_MODEL"):
        value = _env(name)
        if value and _is_openai_model(value):
            return value
        if value:
            logger.info("Ignoring %s=%r: not an OpenAI model.", name, value)
    return DEFAULT_OPENAI_MODEL


@dataclass(frozen=True)
class LLMConfig:
    api_key: str
    model: str


def llm_config(*model_env: str) -> LLMConfig:
    """Key and model for one feature. ``model_env`` names its optional model overrides."""
    return LLMConfig(_env("OPENAI_API_KEY"), openai_model(*model_env))


def llm_ready() -> bool:
    return bool(llm_config().api_key)


def _is_reasoning_model(model: str) -> bool:
    return bool(re.match(r"(gpt-(?:[5-9]|\d{2})|o\d)", model))


def build_payload(
    config: LLMConfig,
    messages: list[dict],
    max_tokens: int,
    temperature: float | None = None,
    json_object: bool = False,
) -> dict:
    payload: dict = {"model": config.model, "messages": messages, "max_completion_tokens": max_tokens}
    if _is_reasoning_model(config.model):
        # Reasoning tokens count against the cap and can leave the answer
        # empty. These are short writing tasks, so keep the budget for text.
        # Sampling parameters are left out: reasoning models may reject them.
        effort = _env("OPENAI_REASONING_EFFORT") or "none"
        payload["reasoning_effort"] = effort
        if effort != "none":
            payload["max_completion_tokens"] += REASONING_ALLOWANCE
    elif temperature is not None:
        payload["temperature"] = temperature
    if json_object:
        payload["response_format"] = {"type": "json_object"}
    for param in _refused.get(config.model, ()):
        _drop_param(payload, param)
    return payload


REASONING_ALLOWANCE = 2000
# Parameters each model has refused, so later calls do not spend a request finding out again.
_refused: dict[str, set[str]] = {}


def _drop_param(payload: dict, param: str) -> None:
    if payload.pop(param, None) == "none" and param == "reasoning_effort":
        # The model will reason at its default effort: leave room for that and the answer.
        payload["max_completion_tokens"] += REASONING_ALLOWANCE


def _learn_refusal(config: LLMConfig, payload: dict, param: str) -> None:
    logger.warning("Model %s refused %s; retrying without it.", config.model, param)
    _refused.setdefault(config.model, set()).add(param)
    _drop_param(payload, param)


_OPTIONAL_PARAMS = ("reasoning_effort", "temperature", "response_format")


def _rejected_param(response: httpx.Response, payload: dict) -> str | None:
    """Name of an optional parameter this model refused, if that is why it failed."""
    if response.status_code != 400:
        return None
    try:
        param = (response.json().get("error") or {}).get("param")
    except (ValueError, AttributeError):
        return None
    return param if param in _OPTIONAL_PARAMS and param in payload else None


def _error_from(response: httpx.Response, config: LLMConfig) -> LLMError:
    status = response.status_code
    # The provider body can echo part of the key, so it goes to neither client nor log.
    code = ""
    try:
        code = str((response.json().get("error") or {}).get("code") or "")
    except (ValueError, AttributeError):
        pass
    if status == 401:
        message = "OpenAI rejected the API key."
    elif status == 429 and code == "insufficient_quota":
        message = "OpenAI account has no remaining credit."
    elif status == 429:
        message = "OpenAI rate limit reached. Try again in a moment."
    elif status == 404:
        message = f"OpenAI model {config.model!r} is not available to this API key."
    else:
        message = f"OpenAI request failed (HTTP {status}{f', {code}' if code else ''})."
    logger.error("LLM call failed: model=%s status=%s code=%s",
                 config.model, status, code)
    return LLMError(message, status)


def _text_from(response: httpx.Response) -> str:
    try:
        choice = response.json()["choices"][0]
        content = choice["message"].get("content")
    except (ValueError, KeyError, IndexError, TypeError, AttributeError) as exc:
        raise LLMError("OpenAI returned an unexpected response.") from exc
    text = (content or "").strip()
    if not text:
        raise LLMEmptyAnswer("OpenAI returned an empty answer.")
    if choice.get("finish_reason") == "length":
        logger.warning("LLM answer was cut off at the token limit.")
    return text


def _request_args(config: LLMConfig) -> dict:
    if not config.api_key:
        raise LLMError(MISSING_KEY_MESSAGE)
    return {
        "url": f"{OPENAI_BASE_URL}/chat/completions",
        "headers": {"Authorization": f"Bearer {config.api_key}", "Content-Type": "application/json"},
    }


async def chat_completion(
    messages: list[dict],
    *,
    config: LLMConfig | None = None,
    max_tokens: int = 800,
    temperature: float | None = None,
    json_object: bool = False,
    timeout: float = 90.0,
) -> str:
    """Run one chat completion and return its text, or raise LLMError."""
    config = config or llm_config()
    args = _request_args(config)
    payload = build_payload(config, messages, max_tokens, temperature, json_object)
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            while True:
                consume_provider_call()
                response = await client.post(json=payload, **args)
                param = _rejected_param(response, payload)
                if not param:
                    break
                _learn_refusal(config, payload, param)
    except httpx.HTTPError as exc:
        raise LLMError(f"Could not reach OpenAI ({type(exc).__name__}).") from exc
    if response.status_code != 200:
        raise _error_from(response, config)
    return _text_from(response)


def chat_completion_sync(
    messages: list[dict],
    *,
    config: LLMConfig | None = None,
    max_tokens: int = 800,
    temperature: float | None = None,
    json_object: bool = False,
    timeout: float = 90.0,
) -> str:
    """Blocking twin of chat_completion for code that runs in worker threads."""
    config = config or llm_config()
    args = _request_args(config)
    payload = build_payload(config, messages, max_tokens, temperature, json_object)
    try:
        with httpx.Client(timeout=timeout) as client:
            while True:
                consume_provider_call()
                response = client.post(json=payload, **args)
                param = _rejected_param(response, payload)
                if not param:
                    break
                _learn_refusal(config, payload, param)
    except httpx.HTTPError as exc:
        raise LLMError(f"Could not reach OpenAI ({type(exc).__name__}).") from exc
    if response.status_code != 200:
        raise _error_from(response, config)
    return _text_from(response)
