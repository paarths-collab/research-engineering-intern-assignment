"""
llm_models.py
-------------
One place that decides which model every AI feature uses, and the HTTP calls
shared by all of them.

Settings
  OPENAI_API_KEY      key for every feature
  OPENAI_MODEL        default model for every feature
  OPENROUTER_API_KEY  optional; the chat agent asks OpenRouter first when it is set
  OPENROUTER_MODEL    the chat agent's models there, separated by commas, in the order to try them
  GEMINI_API_KEY      optional; the chat agent asks Google's free tier when OpenRouter fails
  GEMINI_MODEL        the chat agent's models there, separated by commas
  Feature-specific variables (LLM_MODEL, PRIMARY_MODEL, ...) can pick another
  OpenAI model. A value that is not an OpenAI model is ignored.

Keys are read at call time, so nothing has to be imported in a special order.
"""

from __future__ import annotations

import json
import logging
import os
import re
import time
from collections.abc import Generator
from dataclasses import dataclass

import httpx

from api_security import consume_provider_call

logger = logging.getLogger("narrativesignal.llm_models")

OPENAI_BASE_URL = "https://api.openai.com/v1"
DEFAULT_OPENAI_MODEL = "gpt-6.1-terra"
OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1"
# Free models that were tested with the agent's tools. Free models can be busy, so there are two.
DEFAULT_OPENROUTER_MODELS = "nvidia/nemotron-3-ultra-550b-a55b:free,nvidia/nemotron-3.5-super-vl:free"
GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai"
# All are free and answered with the agent's tools. Limits reported in late 2026 (Google shows the current ones only
# in AI Studio): each Flash-Lite 500 requests a day; Hydrogen 20; Gemma 14,400, but only about 16,000 tokens a minute,
# which is one or two questions. 3.1 Flash-Lite can shut down from 2027-05-07. Left out: gemma-4-31b-it and
# gemini-3.8-flash, which were overloaded or timed out on every try.
DEFAULT_GEMINI_MODELS = "gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-4-hydrogen,gemma-4-26b-a4b-it"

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
    provider: str = "OpenAI"


def llm_config(*model_env: str) -> LLMConfig:
    """Key and model for one feature. ``model_env`` names its optional model overrides."""
    return LLMConfig(_env("OPENAI_API_KEY"), openai_model(*model_env))


def llm_ready() -> bool:
    return bool(llm_config().api_key)


def agent_configs() -> list[LLMConfig]:
    """Every model that the chat agent can use, in the order to try them."""
    configs = []
    for provider, name, default in (("OpenRouter", "OPENROUTER", DEFAULT_OPENROUTER_MODELS), ("Gemini", "GEMINI", DEFAULT_GEMINI_MODELS)):
        if key := _env(f"{name}_API_KEY"):
            models = (_env(f"{name}_MODEL") or default).split(",")
            configs += [LLMConfig(key, model.strip(), provider) for model in models if model.strip()]
    if key := _env("OPENAI_API_KEY"):
        configs.append(LLMConfig(key, openai_model("HYBRID_LLM_MODEL")))
    return configs


def _is_reasoning_model(model: str) -> bool:
    return bool(re.match(r"(gpt-(?:[5-9]|\d{2})|o\d)", model.removeprefix("openai/")))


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
        message = f"{config.provider} rejected the API key."
    elif status == 402 or (status == 429 and code in ("insufficient_quota", "credit_balance_exhausted")):
        message = f"{config.provider} account has no remaining credit."
    elif status == 429:
        message = f"{config.provider} rate limit reached. Try again in a moment."
    elif status == 404:
        message = f"{config.provider} model {config.model!r} is not available to this API key."
    else:
        message = f"{config.provider} request failed (HTTP {status}{f', {code}' if code else ''})."
    logger.error("LLM call failed: provider=%s model=%s status=%s code=%s",
                 config.provider, config.model, status, code)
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


def _agent_request(config: LLMConfig, instructions: str, items: list[dict], tools: list[dict]) -> tuple[str, dict]:
    if config.provider == "Gemini":
        return f"{GEMINI_BASE_URL}/chat/completions", _gemini_payload(config, instructions, items, tools)
    payload: dict = {"model": config.model, "instructions": instructions, "input": items,
                     "max_output_tokens": 6000, "store": False}
    if tools:
        payload["tools"] = tools
    include = []
    if {"type": "web_search"} in tools:
        include.append("web_search_call.action.sources")  # OpenRouter sends the sources unasked
    if _is_reasoning_model(config.model):
        payload["reasoning"] = {"effort": _env("OPENAI_REASONING_EFFORT") or "low"}
        include.append("reasoning.encrypted_content")  # nothing is stored, so the next step sends it back
    if include:
        payload["include"] = include
    base_url = OPENROUTER_BASE_URL if config.provider == "OpenRouter" else OPENAI_BASE_URL
    return f"{base_url}/responses", payload


def _agent_output(config: LLMConfig, body: dict) -> list[dict]:
    if body.get("error") or body.get("status") in ("failed", "incomplete"):
        raise LLMError(f"{config.provider} could not finish the answer.")
    if config.provider == "Gemini":
        return _gemini_output(body["choices"][0]["message"])
    return body["output"]


def respond(config: LLMConfig, instructions: str, items: list[dict], tools: list[dict], timeout: float) -> list[dict]:
    """One complete model step, including function calls and provider-side searches."""
    url, payload = _agent_request(config, instructions, items, tools)
    consume_provider_call()
    try:
        response = httpx.post(url, json=payload, timeout=timeout, headers={"Authorization": f"Bearer {config.api_key}"})
    except httpx.HTTPError as exc:
        raise LLMError(f"Could not reach {config.provider} ({type(exc).__name__}).") from exc
    if response.status_code != 200:
        raise _error_from(response, config)
    try:
        return _agent_output(config, response.json())
    except (ValueError, KeyError, IndexError, TypeError, AttributeError) as exc:
        raise LLMError(f"{config.provider} returned an unexpected response.") from exc


def _gemini_payload(config: LLMConfig, instructions: str, items: list[dict], tools: list[dict]) -> dict:
    messages: list[dict] = [{"role": "system", "content": instructions}]
    for item in items:
        if "role" in item:
            messages.append({"role": item["role"], "content": item["content"]})
        elif item["type"] == "function_call_output":
            messages.append({"role": "tool", "tool_call_id": item["call_id"], "content": item["output"]})
        elif "gemini_message" in item:
            messages.append(item["gemini_message"])
    payload: dict = {"model": config.model, "messages": messages, "max_tokens": 8000}
    if tools:
        payload["tools"] = [{"type": "function", "function": {
            "name": tool["name"], "description": tool["description"],
            "parameters": {key: value for key, value in tool["parameters"].items() if key != "additionalProperties"},
        }} for tool in tools]
    return payload


def _gemini_output(message: dict) -> list[dict]:
    calls = [{"type": "function_call", "call_id": call["id"], "name": call["function"]["name"],
              "arguments": call["function"]["arguments"]} for call in message.get("tool_calls") or []]
    if calls:
        # Gemini refuses the next step unless its message comes back unchanged, with its thought signatures.
        calls[0]["gemini_message"] = message
        return calls
    text = re.sub(r"<thought>.*?(</thought>|$)", "", message.get("content") or "", flags=re.DOTALL)  # Gemma sends its thinking too
    return [{"type": "message", "content": [{"type": "output_text", "text": text}]}]


def _gemini_chunk(message: dict, delta: dict) -> str:
    """Merge streamed calls by index, keeping Google's signatures for the next request."""
    for part in delta.get("tool_calls") or []:
        calls = message.setdefault("tool_calls", [])
        index = part.get("index", len(calls))
        if index == len(calls):
            calls.append({"type": "function", "function": {"arguments": ""}})
        call = calls[index]
        call.update({k: v for k, v in part.items() if k not in ("function", "index") and v is not None})
        function = part.get("function") or {}
        if function.get("name"):
            call["function"]["name"] = function["name"]
        call["function"]["arguments"] += function.get("arguments") or ""
    text = delta.get("content") or ""
    if text:
        message["content"] = (message.get("content") or "") + text
    return text


def respond_stream(config: LLMConfig, instructions: str, items: list[dict], tools: list[dict],
                   timeout: float) -> Generator[dict, None, list[dict]]:
    """Yield public text as it arrives. Return the complete step for tool calls and citations."""
    url, payload = _agent_request(config, instructions, items, tools)
    headers = {"Authorization": f"Bearer {config.api_key}", "Accept": "text/event-stream"}
    deadline = time.monotonic() + timeout
    consume_provider_call()
    try:
        with httpx.stream("POST", url, json={**payload, "stream": True}, headers=headers, timeout=timeout) as response:
            if response.status_code != 200:
                response.read()
                raise _error_from(response, config)
            if "application/json" in response.headers.get("content-type", ""):
                response.read()  # some compatible endpoints ignore stream=True
                return _agent_output(config, response.json())

            message = {"role": "assistant", "content": None}
            visible = ""
            for line in response.iter_lines():
                if time.monotonic() > deadline:
                    raise LLMError(f"{config.provider} took too long to answer.")
                if not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if data == "[DONE]":
                    break
                event = json.loads(data)
                kind = event.get("type")
                if event.get("error") or kind in ("error", "response.failed", "response.incomplete"):
                    raise LLMError(f"{config.provider} could not finish the answer.")
                if config.provider == "Gemini":
                    if not event.get("choices"):
                        continue
                    choice = event["choices"][0]
                    if _gemini_chunk(message, choice.get("delta") or {}):
                        # Gemma sometimes puts <thought> in content, even split across chunks.
                        content = re.sub(r"<[^>]*$", "", message["content"])
                        public = re.sub(r"<thought>.*?(</thought>|$)", "", content, flags=re.DOTALL)
                        if len(public) > len(visible):
                            yield {"type": "delta", "text": public[len(visible):]}
                            visible = public
                    if choice.get("finish_reason") in ("stop", "tool_calls"):
                        return _gemini_output(message)
                    if choice.get("finish_reason"):
                        break
                elif kind == "response.output_text.delta" and event.get("delta"):
                    yield {"type": "delta", "text": event["delta"]}
                elif kind == "response.web_search_call.in_progress":
                    yield {"type": "status", "message": "Searching the web"}
                elif kind == "response.completed":
                    return _agent_output(config, event["response"])
            raise LLMError(f"{config.provider} ended the stream before completing the answer.")
    except httpx.HTTPError as exc:
        raise LLMError(f"Could not reach {config.provider} ({type(exc).__name__}).") from exc
    except (ValueError, KeyError, IndexError, TypeError, AttributeError) as exc:
        raise LLMError(f"{config.provider} returned an unexpected response.") from exc
