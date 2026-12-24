"""Provider selection and request shape. No network: httpx is stubbed."""
import asyncio
import json
import sys
from pathlib import Path

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import llm_models as llm

ENV = ("LLM_PROVIDER", "OPENAI_API_KEY", "GROQ_API_KEY", "GROQ_BASE_URL", "OPENAI_MODEL", "PRIMARY_MODEL",
       "OPENAI_REASONING_EFFORT", "FEATURE_KEY", "FEATURE_URL")


@pytest.fixture(autouse=True)
def clean_env(monkeypatch):
    for name in ENV:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(llm, "_refused", {})


def reply(text="ok", status=200, **error):
    body = {"error": error} if error else {"choices": [{"message": {"content": text}}]}
    return httpx.Response(status, json=body)


def stub(monkeypatch, *responses):
    """Route both client classes to canned responses and record what was sent."""
    sent, queue = [], list(responses)

    def handler(request):
        sent.append((str(request.url), request.headers["authorization"], json.loads(request.content)))
        return queue.pop(0)

    transport = httpx.MockTransport(handler)
    sync_client, async_client = httpx.Client, httpx.AsyncClient
    monkeypatch.setattr(llm.httpx, "Client", lambda **kw: sync_client(transport=transport, **kw))
    monkeypatch.setattr(llm.httpx, "AsyncClient", lambda **kw: async_client(transport=transport, **kw))
    return sent


def test_openai_wins_when_both_keys_are_set_and_groq_still_works_alone(monkeypatch):
    monkeypatch.setenv("GROQ_API_KEY", "gsk_x")
    assert llm.llm_config().provider == "groq"
    monkeypatch.setenv("OPENAI_API_KEY", "sk-x")
    config = llm.llm_config()
    assert (config.provider, config.base_url, config.api_key) == ("openai", llm.OPENAI_BASE_URL, "sk-x")
    monkeypatch.setenv("LLM_PROVIDER", "groq")
    assert llm.llm_config().api_key == "gsk_x"


def test_blank_or_missing_key_is_not_ready(monkeypatch):
    assert not llm.llm_ready()
    monkeypatch.setenv("OPENAI_API_KEY", "  ")
    assert not llm.llm_ready()
    with pytest.raises(llm.LLMError, match="OPENAI_API_KEY"):
        llm.chat_completion_sync([])


@pytest.mark.parametrize("stale", ["openai/gpt-oss-20b", "gpt-oss-120b", "groq/openai/gpt-oss-20b", "llama-3.3-70b-versatile"])
def test_leftover_groq_model_names_are_ignored_on_openai(monkeypatch, stale):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-x")
    monkeypatch.setenv("PRIMARY_MODEL", stale)
    assert llm.llm_config("PRIMARY_MODEL").model == llm.DEFAULT_OPENAI_MODEL
    monkeypatch.setenv("OPENAI_MODEL", "gpt-6-sol")
    assert llm.llm_config("PRIMARY_MODEL").model == "gpt-6-sol"


def test_keys_never_cross_providers_or_reach_a_custom_host(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-x")
    monkeypatch.setenv("FEATURE_KEY", "gsk_leftover")
    assert llm.llm_config(key_env="FEATURE_KEY").api_key == "sk-x"
    monkeypatch.delenv("FEATURE_KEY")
    monkeypatch.setenv("FEATURE_URL", "https://other.example/v1")
    assert llm.llm_config(key_env="FEATURE_KEY", base_env="FEATURE_URL").api_key == ""


def test_payload_matches_each_model_family():
    make = lambda provider, model: llm.build_payload(llm.LLMConfig(provider, "k", "u", model), [], 100, 0.3)
    reasoning = make("openai", "gpt-6.1-terra")
    assert reasoning["max_completion_tokens"] == 100 and reasoning["reasoning_effort"] == "none"
    assert "temperature" not in reasoning and "max_tokens" not in reasoning
    chat = make("openai", "gpt-4.1-mini")
    assert chat["temperature"] == 0.3 and "reasoning_effort" not in chat
    groq = make("groq", "openai/gpt-oss-20b")
    assert groq["max_tokens"] == 100 and "max_completion_tokens" not in groq


@pytest.mark.parametrize("asynchronous", [False, True])
def test_refused_optional_parameter_is_dropped_once(monkeypatch, asynchronous):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-x")
    sent = stub(monkeypatch, reply(status=400, param="reasoning_effort"), reply("answer"), reply("next"))
    messages = [{"role": "user", "content": "hi"}]
    text = asyncio.run(llm.chat_completion(messages)) if asynchronous else llm.chat_completion_sync(messages)
    assert text == "answer"
    assert sent[0][0] == "https://api.openai.com/v1/chat/completions" and sent[0][1] == "Bearer sk-x"
    assert "reasoning_effort" in sent[0][2] and "reasoning_effort" not in sent[1][2]
    # Default-effort reasoning needs room, and the next call does not ask again.
    assert sent[1][2]["max_completion_tokens"] > sent[0][2]["max_completion_tokens"]
    assert llm.chat_completion_sync(messages) == "next"
    assert len(sent) == 3 and "reasoning_effort" not in sent[2][2]


@pytest.mark.parametrize("response, message", [
    (reply(status=401, code="invalid_api_key", message="Incorrect key sk-secret"), "rejected the API key"),
    (reply(status=429, code="insufficient_quota", message="x"), "no remaining credit"),
    (reply(status=404, code="model_not_found", message="x"), "not available"),
    (reply(text=None), "empty answer"),
])
def test_failures_are_clear_and_do_not_echo_the_provider(monkeypatch, response, message):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-x")
    stub(monkeypatch, response)
    with pytest.raises(llm.LLMError, match=message) as caught:
        llm.chat_completion_sync([])
    assert "sk-secret" not in str(caught.value)


def test_rate_limit_is_worth_waiting_for_but_an_empty_balance_is_not():
    assert llm.LLMError("OpenAI rate limit reached. Try again in a moment.", 429).rate_limited
    assert not llm.LLMError("OpenAI account has no remaining credit.", 429).rate_limited
    assert not llm.LLMError("OpenAI request failed (HTTP 500).", 500).rate_limited
