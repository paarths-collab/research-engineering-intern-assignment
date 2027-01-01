"""The streaming HTTP contract, including real SQL and simulated provider event streams."""
import copy
import json
from contextlib import contextmanager

import httpx
import pytest
from fastapi.testclient import TestClient

import llm_models
from api_security import WorkLimitExceeded
from conftest import FakeLLM, make_pipeline
from hybrid_chatbot import api

HEADERS = {"Accept": "application/x-ndjson"}
ECHO = "Which subreddit has the highest echo-chamber lift in the dataset?"


@pytest.fixture
def client(built_db, monkeypatch):
    pipeline = make_pipeline(FakeLLM(raises=RuntimeError("offline")), built_db)
    monkeypatch.setattr(api, "pipeline", pipeline)
    monkeypatch.setattr(api.app, "middleware_stack", None)
    with TestClient(api.app) as http:
        yield http
    pipeline.sql_store.close()


@pytest.fixture
def provider(monkeypatch):
    monkeypatch.setenv("OPENROUTER_API_KEY", "test")
    monkeypatch.setenv("OPENROUTER_MODEL", "local")
    replies, requests = [], []

    @contextmanager
    def stream(method, url, **kwargs):
        assert method == "POST" and kwargs["json"]["stream"] is True
        requests.append(copy.deepcopy(kwargs["json"]))
        yield httpx.Response(200, headers={"content-type": "text/event-stream"}, content=replies.pop(0))

    monkeypatch.setattr(llm_models.httpx, "stream", stream)
    return replies, requests


def sse(*events):
    return ": keep-alive\n\n" + "".join(f"data: {json.dumps(event)}\n\n" for event in events) + "data: [DONE]\n\n"


def completed(*output):
    return {"type": "response.completed", "response": {"status": "completed", "output": list(output)}}


def message(text):
    return {"type": "message", "content": [{"type": "output_text", "text": text}]}


def ask(client, query=ECHO, **options):
    response = client.post("/query", headers=HEADERS, json={"query": query, **options})
    assert response.status_code == 200 and response.headers["content-type"] == api.NDJSON
    assert "no-transform" in response.headers["cache-control"]
    return [json.loads(line) for line in response.iter_lines()]


def test_answer_streams_before_its_checked_result(client, provider):
    replies, requests = provider
    replies.extend([
        sse(completed({"type": "function_call", "call_id": "1", "name": "query_dataset",
                       "arguments": json.dumps({"purpose": "top lift", "sql": "SELECT MAX(lift) AS lift FROM echo_chamber_scores"})})),
        sse({"type": "response.reasoning_text.delta", "delta": "internal"},
            {"type": "response.output_text.delta", "delta": "Answer "},
            {"type": "response.output_text.delta", "delta": "[here](https://invented.example/)."},
            completed(message("Answer [here](https://invented.example/)."))),
    ])
    events = ask(client)
    assert [e["type"] for e in events] == ["status", "status", "delta", "delta", "result"]
    assert events[1]["message"] == "Querying the dataset" and events[2]["text"] == "Answer "
    assert "internal" not in json.dumps(events)
    assert "26.704058" in requests[1]["input"][-1]["output"]
    result = events[-1]["result"]
    assert result["answer"] == "Answer here." and result["steps"][0]["row_count"] == 1
    assert result["evidence"][0]["type"] == "sql" and result["retrieval"]["web"] == "disabled"


def test_interrupted_provider_is_replaced_with_a_new_answer(client, provider, monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "test")
    replies, _ = provider
    replies.extend([sse({"type": "response.output_text.delta", "delta": "unfinished"}),
                    sse({"type": "response.output_text.delta", "delta": "Done."}, completed(message("Done.")))])
    events = ask(client)
    assert [e["type"] for e in events] == ["status", "delta", "status", "delta", "result"]
    assert events[2]["message"] == "Trying another model"
    assert events[-1]["result"]["answer"] == "Done."


def test_web_activity_sources_and_follow_up_context_survive_streaming(client, provider, monkeypatch):
    monkeypatch.setenv("OPENROUTER_API_KEY", "")
    monkeypatch.setenv("OPENAI_API_KEY", "test")
    replies, requests = provider
    source = {"type": "url_citation", "url": "https://news.example/report", "title": "Report"}
    answer = message("Coverage of the event.")
    answer["content"][0]["annotations"] = [source]
    replies.append(sse({"type": "response.web_search_call.in_progress"},
                       {"type": "response.output_text.delta", "delta": "Coverage"},
                       completed({"type": "web_search_call", "action": {"type": "search", "query": "headline"}}, answer)))
    events = ask(client, "What was in the news then?", web_search=True,
                 history=[{"role": "user", "text": "What day?"}, {"role": "assistant", "text": "Friday."}])
    assert [item["content"] for item in requests[0]["input"]][:2] == ["What day?", "Friday."]
    assert events[1]["message"] == "Searching the web"
    assert events[-1]["result"]["sources"][0]["url"] == source["url"]
    assert events[-1]["result"]["steps"] == [{"kind": "web", "text": "headline"}]


def test_gemini_stream_reassembles_calls_and_hides_thoughts(client, provider, monkeypatch):
    monkeypatch.setenv("OPENROUTER_API_KEY", "")
    monkeypatch.setenv("GEMINI_API_KEY", "test")
    monkeypatch.setenv("GEMINI_MODEL", "local")
    replies, requests = provider

    def chunk(finish=None, **delta):
        return {"choices": [{"delta": delta, "finish_reason": finish}]}

    replies.extend([
        sse(chunk(tool_calls=[{"index": 0, "id": "first", "extra_content": {"google": {"thought_signature": "sig"}},
                               "function": {"name": "query_dataset", "arguments": '{"sql":"SELECT COUNT(*) '}}]),
            chunk("tool_calls", tool_calls=[{"index": 0, "function": {"arguments": 'FROM clean_posts"}'}}])),
        sse(chunk(content="<th"), chunk(content="ought>internal</thou"), chunk(content="ght>8,687"), chunk("stop", content=" posts.")),
    ])
    events = ask(client, "How many posts?")
    assert [e["text"] for e in events if e["type"] == "delta"] == ["8,687", " posts."]
    assert events[-1]["result"]["answer"] == "8,687 posts."
    assert requests[1]["messages"][-2]["tool_calls"][0]["extra_content"]["google"]["thought_signature"] == "sig"
    assert "8687" in requests[1]["messages"][-1]["content"]


@pytest.mark.parametrize("query,expected", [
    (ECHO, ["Anarchism", "26.704058"]),
    ("What data do you have, and which dates does it cover?", ["8,687", "2024-07-23", "2025-02-18"]),
    ("What was the biggest spike in posts, and what was in the news then?", ["628", "2025-02-14", "r/politics"]),
    ("Which narratives spread the furthest, and who posted them first?", ["u/John3262005", "u/Healthy_Block3036", "u/drjjoyner"]),
])
def test_examples_use_real_database_if_providers_unavailable(client, query, expected):
    events = ask(client, query)
    assert [e["type"] for e in events] == ["status", "status", "result"]
    result = events[-1]["result"]
    assert result["answer_mode"] == "deterministic_sql" and not result["llm_used"]
    assert all(term in result["answer"] for term in expected)
    assert result["evidence"][0]["rows"] and "dataset_chunks" not in result
    assert result == client.post("/query", json={"query": query}).json()


def test_budget_error_is_terminal_after_headers(client, provider, monkeypatch):
    def reject():
        raise WorkLimitExceeded("internal detail")

    monkeypatch.setattr(llm_models, "consume_provider_call", reject)
    events = ask(client)
    assert [e["type"] for e in events] == ["status", "error"]
    assert "internal detail" not in events[-1]["message"]
    assert client.post("/query", headers=HEADERS, json={"query": ""}).status_code == 422
