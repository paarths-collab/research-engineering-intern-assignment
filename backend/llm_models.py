"""
llm_models.py
-------------
One place that decides which LLM provider, model and key every AI feature uses,
and one OpenAI-compatible HTTP call shared by all of them.

Provider selection
  LLM_PROVIDER=openai|groq   explicit choice
  otherwise                  OpenAI when OPENAI_API_KEY is set, else Groq

Models
  OPENAI_MODEL overrides the OpenAI default. Feature-specific variables
  (LLM_MODEL, PRIMARY_MODEL, ...) still work, but a Groq-only model id left over
  in the environment is ignored while OpenAI is active, so changing the key is
  enough to switch providers.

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
GROQ_BASE_URL = "https://api.groq.com/openai/v1"

DEFAULT_OPENAI_MODEL = "gpt-6.1-terra"
DEFAULT_MODEL = "openai/gpt-oss-20b"  # Groq default
_PREFIX = "groq/"

MISSING_KEY_MESSAGE = "OPENAI_API_KEY is not configured on the server."

# Groq no longer serves these. A stale env var naming one fails at call time
# with model_not_found, which reads as an outage rather than a config problem —
# so fall back to the default and say so loudly instead.
DECOMMISSIONED = frozenset({
    "llama-3.3-70b-versatile",
    "llama-3.1-8b-instant",
    "llama2-70b-4096",
    "mixtral-8x7b-32768",
    "gemma-7b-it",
    "gemma-3-27b-it",
})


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


def _first_set(env_vars: tuple[str, ...]) -> str | None:
    for name in env_vars:
        value = os.getenv(name)
        if value and value.strip():
            return value.strip()
    return None


def _bare(model: str) -> str:
    return model[len(_PREFIX):] if model.startswith(_PREFIX) else model


def _resolve(env_vars: tuple[str, ...], default: str) -> str:
    """Bare, currently-served Groq model id from the first env var that is set."""
    model = _bare(_first_set(env_vars) or default)
    if model in DECOMMISSIONED:
        replacement = _bare(default)
        if replacement in DECOMMISSIONED:
            replacement = DEFAULT_MODEL
        logger.warning(
            "Model %r is decommissioned on Groq (from %s); using %r instead.",
            model, " / ".join(env_vars) or "default", replacement,
        )
        model = replacement
    return model


def groq_model(*env_vars: str, default: str = DEFAULT_MODEL) -> str:
    """Bare id for Groq, e.g. ``openai/gpt-oss-20b``."""
    return _resolve(env_vars, default)


def _is_openai_model(model: str) -> bool:
    """OpenAI ids: gpt-*, o3/o4-*, chatgpt-*, or a fine-tune. gpt-oss is Groq-hosted."""
    return bool(re.match(r"(gpt-(?!oss)|chatgpt-|o\d|ft:)", model))


def openai_model(*env_vars: str) -> str:
    for name in (*env_vars, "OPENAI_MODEL"):
        value = (os.getenv(name) or "").strip()
        if value and _is_openai_model(value):
            return value
        if value:
            logger.info("Ignoring %s=%r: not an OpenAI model.", name, value)
    return DEFAULT_OPENAI_MODEL


@dataclass(frozen=True)
class LLMConfig:
    provider: str  # "openai" | "groq" | "custom"
    api_key: str
    base_url: str
    model: str


def _env(name: str | None) -> str:
    return (os.getenv(name) or "").strip() if name else ""


def active_provider() -> str:
    choice = _env("LLM_PROVIDER").lower()
    if choice in {"openai", "groq"}:
        return choice
    if choice:
        logger.warning("Unknown LLM_PROVIDER=%r; choosing from the configured keys.", choice)
    return "groq" if _env("GROQ_API_KEY") and not _env("OPENAI_API_KEY") else "openai"


def llm_config(
    *model_env: str,
    groq_default: str = DEFAULT_MODEL,
    key_env: str | None = None,
    base_env: str | None = None,
) -> LLMConfig:
    """Resolve provider, key, endpoint and model for one feature.

    ``key_env``/``base_env`` name optional feature-specific overrides. A custom
    base URL takes its model id verbatim, because its catalogue is unknown.
    """
    provider = active_provider()
    base = _env(base_env).rstrip("/")
    override_key = _env(key_env)

    if base and base not in {OPENAI_BASE_URL, GROQ_BASE_URL}:
        # Never forward the OpenAI/Groq key to an unrelated host.
        return LLMConfig("custom", override_key, base, _first_set(model_env) or DEFAULT_OPENAI_MODEL)

    if provider == "openai":
        if override_key.startswith("gsk_"):
            override_key = ""  # leftover Groq key; do not send it to OpenAI
        return LLMConfig("openai", override_key or _env("OPENAI_API_KEY"), OPENAI_BASE_URL, openai_model(*model_env))
    return LLMConfig("groq", override_key or _env("GROQ_API_KEY"), _env("GROQ_BASE_URL").rstrip("/") or GROQ_BASE_URL,
                     groq_model(*model_env, default=groq_default))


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
    payload: dict = {"model": config.model, "messages": messages}
    if config.provider == "openai":
        payload["max_completion_tokens"] = max_tokens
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
    else:
        payload["max_tokens"] = max_tokens
        if temperature is not None:
            payload["temperature"] = temperature
    if json_object:
        payload["response_format"] = {"type": "json_object"}
    for param in _refused.get((config.base_url, config.model), ()):
        _drop_param(payload, param)
    return payload


REASONING_ALLOWANCE = 2000
# Parameters each model has refused, so later calls do not spend a request finding out again.
_refused: dict[tuple[str, str], set[str]] = {}


def _drop_param(payload: dict, param: str) -> None:
    if payload.pop(param, None) == "none" and param == "reasoning_effort":
        # The model will reason at its default effort: leave room for that and the answer.
        payload["max_completion_tokens"] += REASONING_ALLOWANCE


def _learn_refusal(config: LLMConfig, payload: dict, param: str) -> None:
    logger.warning("Model %s refused %s; retrying without it.", config.model, param)
    _refused.setdefault((config.base_url, config.model), set()).add(param)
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
    label = {"openai": "OpenAI", "groq": "Groq"}.get(config.provider, "LLM provider")
    if status == 401:
        message = f"{label} rejected the API key."
    elif status == 429 and code == "insufficient_quota":
        message = f"{label} account has no remaining credit."
    elif status == 429:
        message = f"{label} rate limit reached. Try again in a moment."
    elif status == 404:
        message = f"{label} model {config.model!r} is not available to this API key."
    else:
        message = f"{label} request failed (HTTP {status}{f', {code}' if code else ''})."
    logger.error("LLM call failed: provider=%s model=%s status=%s code=%s",
                 config.provider, config.model, status, code)
    return LLMError(message, status)


def _text_from(response: httpx.Response) -> str:
    try:
        choice = response.json()["choices"][0]
        content = choice["message"].get("content")
    except (ValueError, KeyError, IndexError, TypeError, AttributeError) as exc:
        raise LLMError("The LLM provider returned an unexpected response.") from exc
    text = (content or "").strip()
    if not text:
        raise LLMEmptyAnswer("The LLM provider returned an empty answer.")
    if choice.get("finish_reason") == "length":
        logger.warning("LLM answer was cut off at the token limit.")
    return text


def _request_args(config: LLMConfig) -> dict:
    if not config.api_key:
        raise LLMError(MISSING_KEY_MESSAGE if config.provider == "openai"
                       else "The LLM API key is not configured on the server.")
    return {
        "url": f"{config.base_url}/chat/completions",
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
        raise LLMError(f"Could not reach the LLM provider ({type(exc).__name__}).") from exc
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
        raise LLMError(f"Could not reach the LLM provider ({type(exc).__name__}).") from exc
    if response.status_code != 200:
        raise _error_from(response, config)
    return _text_from(response)
