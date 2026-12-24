"""A provider rate limit must be retried, not stored as a placeholder result."""
import asyncio
from types import SimpleNamespace

from app.pipeline import intelligence
from llm_models import LLMError


def _run(monkeypatch, errors):
    calls = []

    async def fake_analyse(post, event, bundle):
        calls.append(event.id)
        if errors:
            raise errors.pop(0)
        return "real result"

    async def no_wait(_seconds):
        return None

    monkeypatch.setattr(intelligence, "analyse_event", fake_analyse)
    monkeypatch.setattr(intelligence.asyncio, "sleep", no_wait)
    event = SimpleNamespace(id="e1", post_id="p1")
    results = asyncio.run(intelligence.analyse_all_events({"p1": object()}, [event], {"e1": object()}))
    return results, calls


def test_outer_loop_retries(monkeypatch):
    results, calls = _run(monkeypatch, [LLMError("OpenAI rate limit reached. Try again in a moment.", 429)])
    assert results == ["real result"]
    assert calls == ["e1", "e1"]


def test_analyse_event_passes_rate_limits_to_the_outer_loop(monkeypatch):
    async def limited(**_kwargs):
        raise LLMError("OpenAI rate limit reached. Try again in a moment.", 429)

    monkeypatch.setattr(intelligence, "request_chat_completion", limited)
    monkeypatch.setattr(intelligence, "_format_news_context", lambda _bundle: "")

    class Anything:
        id = "e1"
        def __getattr__(self, _name):
            return "text"

    try:
        asyncio.run(intelligence.analyse_event(Anything(), Anything(), Anything()))
    except LLMError as exc:
        assert exc.rate_limited
    else:
        raise AssertionError("the rate limit was swallowed")
