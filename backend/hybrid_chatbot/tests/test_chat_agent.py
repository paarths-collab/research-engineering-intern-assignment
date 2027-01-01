"""The chat agent: its tools, its loop and its providers. No network: the provider is replaced."""

from __future__ import annotations

import copy
import json

import httpx
import pytest
from fastapi.testclient import TestClient

import llm_models
from conftest import REPO_DATA_DIR, FakeLLM, make_pipeline
from hybrid_chatbot import agent as agent_module
from hybrid_chatbot import web_search
from hybrid_chatbot import api
from hybrid_chatbot.agent import TABLES, ChatAgent
from hybrid_chatbot.config import CSV_TABLES
from hybrid_chatbot.sql_engine import SQLStore


@pytest.fixture
def store(built_db):
    store = SQLStore(db_path=built_db, data_dir=REPO_DATA_DIR)
    yield store
    store.close()


def call(name="query_dataset", **arguments):
    return [{"type": "function_call", "call_id": "c1", "name": name, "arguments": json.dumps(arguments)}]


def text(answer="Done.", *annotations):
    return [{"type": "message", "content": [{"type": "output_text", "text": answer, "annotations": list(annotations)}]}]


@pytest.fixture
def provider(monkeypatch):
    """Both keys are set; returns a function that queues replies, and the list of requests."""
    monkeypatch.setenv("OPENROUTER_API_KEY", "or-key")
    monkeypatch.setenv("OPENAI_API_KEY", "oa-key")
    monkeypatch.setenv("OPENROUTER_MODEL", "some/model")
    monkeypatch.setenv("OPENAI_MODEL", "")
    replies, sent = [], []

    def post(url, json, timeout, headers):
        sent.append({"url": url, "key": headers["Authorization"], **copy.deepcopy(json)})
        reply = replies.pop(0)
        return reply if isinstance(reply, httpx.Response) else httpx.Response(200, json={"status": "completed", "output": reply})

    monkeypatch.setattr(llm_models.httpx, "post", post)
    return lambda *queue: replies.extend(queue), sent


def test_every_table_is_described(store):
    assert set(TABLES) == set(CSV_TABLES.values())
    prompt = ChatAgent(store)._instructions(True)
    assert "2024-07-23 to 2025-02-18" in prompt and "8687 rows" in prompt and "spread_strength BIGINT" in prompt


def test_it_queries_corrects_itself_and_answers(store, provider):
    queue, sent = provider
    queue(call(purpose="lift", sql="SELECT nope FROM echo_chamber_scores"),
          call(purpose="highest lift", sql="SELECT subreddit, lift FROM echo_chamber_scores ORDER BY lift DESC LIMIT 1;"),
          text("Anarchism."))
    result = ChatAgent(store).run("Most of an echo chamber?", [{"role": "user", "text": "Hi"}, {"role": "assistant", "text": "Hello"}], True)
    assert result["answer"] == "Anarchism." and result["answer_mode"] == "agent"
    assert [(step["kind"], step["text"], step["row_count"]) for step in result["steps"]] == [("dataset", "highest lift", 1)]
    assert result["evidence"][0]["rows"][0]["subreddit"] == "Anarchism"
    assert [item["content"] for item in sent[0]["input"]] == ["Hi", "Hello", "Most of an echo chamber?"]
    assert "error" in json.loads(sent[1]["input"][-1]["output"]) and "Anarchism" in sent[2]["input"][-1]["output"]


@pytest.mark.parametrize("sql", [
    "DROP TABLE clean_posts",
    "SELECT 1; DROP TABLE clean_posts",
    "SELECT 1) ; DROP TABLE clean_posts; SELECT * FROM (SELECT 1",
    "SELECT * FROM read_csv('/etc/passwd')",
    "SELECT * FROM '/etc/passwd'",
    "SELECT * FROM information_schema.tables",
])
def test_unsafe_sql_is_refused(store, sql):
    with pytest.raises(ValueError):
        store.select(sql, 10)


def test_a_query_is_capped_in_rows_and_in_time(store):
    assert len(store.select("SELECT title FROM clean_posts -- all", 7)) == 7
    with pytest.raises(Exception, match="(?i)interrupt"):
        store.select("SELECT COUNT(*) FROM clean_posts a, clean_posts b, clean_posts c WHERE a.score + b.score > c.score", 7, timeout=0.3)


DUCK_PAGE = """<div class="result"><a class="result__a" href="https://duckduckgo.com/y.js?ad=1">Advert</a></div>
<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fd.example%2Fx">D</a><a class="result__snippet">Found.</a></div>"""


@pytest.fixture
def duck(monkeypatch):
    """Returns the addresses that DuckDuckGo was asked for, and the replies to give."""
    asked, replies = [], []

    def get(self, url, **rest):
        asked.append(url)
        reply = replies.pop(0) if replies else httpx.Response(200, text=DUCK_PAGE)
        reply.request = httpx.Request("GET", url)
        return reply

    monkeypatch.setattr(httpx.Client, "get", get)
    return asked, replies


def test_without_a_tavily_key_duckduckgo_searches(store, provider, duck):
    queue, sent = provider
    asked, replies = duck
    queue(call("web_search", query="big news", start_date="2025-02-13", end_date="2025-02-15"), text("Yes."), call("web_search", query="x"), text("No."))
    agent = ChatAgent(store)

    result = agent.run("News?", [], True)
    assert result["sources"] == [{"type": "web", "url": "https://d.example/x", "title": "D"}]  # no advert
    assert result["steps"] == [{"kind": "web", "text": "big news"}] and result["retrieval"]["web"] == "duckduckgo"
    assert "q=big+news" in asked[0] and "df=2025-02-13..2025-02-15" in asked[0]
    assert all(tool["type"] == "function" for tool in sent[0]["tools"])  # no paid search
    assert json.loads(sent[1]["input"][-1]["output"])["pages"][0]["text"] == "Found."

    replies.append(httpx.Response(202, text=DUCK_PAGE))  # refused as a robot
    assert agent.run("News?", [], True)["sources"] == [] and "df=" not in asked[1]
    assert "not available" in sent[3]["input"][-1]["output"]


def test_web_search_does_not_run_when_the_user_switched_it_off(store, provider, duck):
    queue, sent = provider
    queue(call("web_search", query="news"), text())
    result = ChatAgent(store).run("News?", [], False)
    assert duck[0] == [] and result["steps"] == [] and result["retrieval"]["web"] == "disabled"
    assert "web_search" not in [tool["name"] for tool in sent[0]["tools"]] and "switched off" in sent[0]["instructions"]
    assert "no tool" in sent[1]["input"][-1]["output"]


def test_openai_uses_its_own_search_without_a_tavily_key(store, provider):
    queue, sent = provider
    nested = {"type": "url_citation", "url_citation": {"url": "https://a.example/x", "title": "A"}}
    unsafe = {"type": "url_citation", "url": "javascript:alert(1)", "title": "B"}
    queue(httpx.Response(402, json={"error": {"code": 402}}),  # OpenRouter has no credit: OpenAI answers
          [{"type": "web_search_call", "action": {"type": "search", "queries": ["more news"]}}, *text("Yes.", nested, nested, unsafe)])
    result = ChatAgent(store).run("News?", [], True)
    assert result["sources"] == [{"type": "web", "url": "https://a.example/x", "title": "A"}]
    assert result["retrieval"]["web"] == "openai" and result["steps"] == [{"kind": "web", "text": "more news"}]
    assert sent[0]["url"] == "https://openrouter.ai/api/v1/responses"
    assert sent[1]["url"] == "https://api.openai.com/v1/responses" and {"type": "web_search"} in sent[1]["tools"]
    assert "web_search_call.action.sources" in sent[1]["include"]
    assert sent[1]["key"] == "Bearer oa-key" and sent[1]["model"] == "gpt-6.1-terra"


def test_pages_searched_are_listed_when_the_answer_cites_none(store, provider):
    queue, _ = provider
    queue([{"type": "web_search_call", "action": {"type": "search", "query": "x", "sources": [
        {"type": "url", "url": "https://a.example"}, {"type": "url", "url": "https://a.example"}, {"type": "url", "url": "file:///x"}]}}, *call("globe_events")], text())
    assert [source["url"] for source in ChatAgent(store).run("News?", [], True)["sources"]] == ["https://a.example"]


def test_a_result_cut_off_by_limit_says_so(store):
    def ask(sql):
        return ChatAgent(store)._use("query_dataset", json.dumps({"purpose": "x", "sql": sql}), [], [], [])

    assert "INCOMPLETE" in ask("SELECT title FROM clean_posts LIMIT 5")["note"]
    assert "INCOMPLETE" in ask("SELECT title FROM clean_posts")["note"]
    complete = ask("SELECT DISTINCT subreddit FROM clean_posts LIMIT 50")
    assert complete["rows"] and "note" not in complete


def test_a_busy_free_model_is_replaced_by_the_next_one(store, provider, monkeypatch):
    queue, sent = provider
    monkeypatch.setenv("OPENROUTER_MODEL", "")
    queue(httpx.Response(429, json={"error": {"code": 429}}), text("Hello."))
    result = ChatAgent(store).run("Hi", [], False)
    assert result["answer"] == "Hello." and result["retrieval"]["model"] == sent[1]["model"]
    assert sent[0]["model"] != sent[1]["model"] and all(request["model"].endswith(":free") for request in sent)


def test_misspelled_links_are_repaired_and_invented_ones_removed():
    page = "https://news.example/blog/pam-bondi-moves-to-drop-the-case-rcna193130"
    wiki = "https://en.wikipedia.org/wiki/Mercury_(planet)"
    seen = json.dumps([{"url": page}, {"url": wiki}, {"permalink": "/r/politics/comments/abc/title/"}])
    check = lambda link: agent_module._real_links(f"See {link}.", seen, [page, wiki])
    assert check(f"[A]({page.replace('pam', 'pum')})") == f"See [A]({page})."
    assert check("[B](https://made-up.example/story)") == "See B."
    for link in (f"[A]({page})", f"[W]({wiki})", "[R](https://www.reddit.com/r/politics/comments/abc/title/)", "[S](/stream)"):
        assert check(link) == f"See {link}."


def test_gemini_answers_when_openrouter_fails(store, provider, duck, monkeypatch):
    queue, sent = provider
    monkeypatch.setenv("GEMINI_API_KEY", "g-key")
    signed = {"role": "assistant", "content": None, "tool_calls": [
        {"id": "g1", "type": "function", "extra_content": {"google": {"thought_signature": "abc"}},
         "function": {"name": "query_dataset", "arguments": json.dumps({"purpose": "posts", "sql": "SELECT COUNT(*) AS n FROM clean_posts"})}},
        {"id": "g2", "type": "function", "function": {"name": "web_search", "arguments": json.dumps({"query": "news"})}},
    ]}
    queue(httpx.Response(402, json={"error": {"code": 402}}), httpx.Response(429, json=[{"error": {"code": 429}}]),
          httpx.Response(200, json={"choices": [{"message": signed}]}),
          httpx.Response(200, json={"choices": [{"message": {"role": "assistant", "content": "<thought>Count\nthem.</thought>There are 8687 posts."}}]}))
    result = ChatAgent(store).run("How many posts?", [{"role": "assistant", "text": "Hello."}], True)

    assert result["answer"] == "There are 8687 posts." and [step["kind"] for step in result["steps"]] == ["dataset", "web"]
    assert result["sources"][0]["url"] == "https://d.example/x" and result["retrieval"]["web"] == "duckduckgo"
    assert sent[1]["model"] != sent[2]["model"] == sent[3]["model"] == result["retrieval"]["model"]
    assert sent[3]["url"].startswith("https://generativelanguage.googleapis.com/") and sent[3]["key"] == "Bearer g-key"
    assert [message["role"] for message in sent[3]["messages"]] == ["system", "assistant", "user", "assistant", "tool", "tool"]
    assert sent[3]["messages"][3] == signed  # unchanged, with the signature
    assert sent[3]["messages"][4]["tool_call_id"] == "g1" and "8687" in sent[3]["messages"][4]["content"]
    assert "additionalProperties" not in json.dumps(sent[3]["tools"])


def test_tavily_searches_when_its_key_is_set_and_duckduckgo_when_it_fails(store, provider, duck, monkeypatch):
    queue, sent = provider
    monkeypatch.setenv("TAVILY_API_KEY", "tv-key")
    searched, replies = [], [
        httpx.Response(200, json={"results": [{"title": "A", "url": "https://a.example", "content": "x" * 5000, "published_date": "2025-02-14"},
                                              {"title": "B", "url": "https://b.example", "content": "y"}, {"title": "C", "url": "javascript:x", "content": "z"}]}),
        httpx.Response(432, json={"detail": {"error": "limit"}}),
        httpx.Response(422, json={"detail": []}),
    ]

    def post(url, json, timeout, headers):
        searched.append((url, headers["Authorization"], json))
        reply = replies.pop(0)
        reply.request = httpx.Request("POST", url)
        return reply

    ask_model = llm_models.httpx.post
    monkeypatch.setattr(httpx, "post", lambda url, **rest: (post if url == web_search.TAVILY_URL else ask_model)(url, **rest))
    queue(call("web_search", query="news", start_date="2025-02-13"), text("See [A](https://a.example)."), call("web_search", query="news"), text("Yes."),
          call("web_search", query="news", start_date="soon"), text("No search."))
    agent = ChatAgent(store)

    result = agent.run("News?", [], True)
    assert result["sources"] == [{"type": "web", "url": "https://a.example", "title": "A"}] and result["retrieval"]["web"] == "tavily"
    assert result["steps"] == [{"kind": "web", "text": "news"}]
    assert searched[0][1] == "Bearer tv-key" and searched[0][2]["start_date"] == "2025-02-13" and "end_date" not in searched[0][2]
    assert all(tool["type"] == "function" for tool in sent[0]["tools"])  # not the paid search as well
    pages = json.loads(sent[1]["input"][-1]["output"])["pages"]
    assert [page["url"] for page in pages] == ["https://a.example", "https://b.example"] and len(pages[0]["text"]) == 1200

    assert duck[0] == []

    assert [source["url"] for source in agent.run("News?", [], True)["sources"]] == ["https://d.example/x"]  # no credits left
    assert agent.run("News?", [], True)["sources"] == [] and len(duck[0]) == 1  # wrong dates: the model corrects them
    assert "dates like" in sent[5]["input"][-1]["output"]


def test_the_last_step_has_no_tools(store, provider):
    queue, sent = provider
    queue(*[call("globe_events")] * (agent_module.MAX_STEPS - 1), text("Enough."))
    assert ChatAgent(store).run("Events?", [], False)["answer"] == "Enough."
    assert "tools" not in sent[-1] and "risk_level" in sent[1]["input"][-1]["output"]


def test_the_api_uses_the_agent_and_falls_back_to_the_pipeline(built_db, provider, monkeypatch):
    monkeypatch.setattr(api.app, "middleware_stack", None)
    pipeline = make_pipeline(FakeLLM(), built_db)
    monkeypatch.setattr(api, "pipeline", pipeline)
    http, (queue, _) = TestClient(api.app), provider
    question = {"query": "Which subreddit has the highest echo-chamber lift?", "history": [{"role": "user", "text": "Hi"}]}
    queue(text("From the agent."))
    assert http.post("/query", json=question).json()["answer"] == "From the agent."
    queue(*[httpx.Response(429, json={"error": {"code": "credit_balance_exhausted"}})] * 2)
    body = http.post("/query", json=question).json()
    assert body["answer_mode"] == "deterministic_sql" and "Anarchism" in body["answer"]
    assert http.post("/query", json={"query": "Hi", "history": [{"role": "system", "text": "x"}]}).status_code == 422
    pipeline.sql_store.close()
