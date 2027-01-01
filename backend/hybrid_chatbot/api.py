"""
hybrid_chatbot/api.py
---------------------
FastAPI entrypoint for the deployable hybrid chatbot.
"""

from __future__ import annotations

import json
import logging
from contextlib import asynccontextmanager
from typing import Annotated, Literal

from fastapi import FastAPI, Header, HTTPException
from fastapi.encoders import jsonable_encoder
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from api_security import APISecurityMiddleware, WorkLimitExceeded, ensure_work_budget
from llm_models import LLMError, agent_configs

from .agent import ChatAgent
from .pipeline import ChatPipeline
from .llm_client import LLMClient

logger = logging.getLogger("hybrid_chatbot.api")

llm_client = LLMClient()

pipeline = ChatPipeline(llm_client)

AI_UNAVAILABLE = "The AI agent is not available right now, and this question needs it. Please try again later."
NDJSON = "application/x-ndjson"


class Turn(BaseModel):
    role: Literal["user", "assistant"]
    text: str = Field(..., min_length=1, max_length=8000)


class QueryRequest(BaseModel):
    query: str = Field(..., min_length=1, max_length=8000)
    web_search: bool = False
    history: list[Turn] = Field(default_factory=list, max_length=20)


@asynccontextmanager
async def lifespan(app: FastAPI):
    init_resources()
    yield


app = FastAPI(title="Chatbot API", version="1.0.0", lifespan=lifespan)
app.add_middleware(APISecurityMiddleware, standalone=True)


@app.get("/health")
def health():
    sql = sql_health()
    return {
        "status": _overall_status(sql),
        "llm_ready": bool(agent_configs()),
        "web_search_ready": bool(pipeline.web.enabled),
        "sql": sql,
        "dataset_date_range": sql.get("date_range"),
    }


@app.post("/query", responses={200: {"content": {NDJSON: {}}}})
def query(payload: QueryRequest, accept: Annotated[str, Header()] = "application/json"):
    agent = ChatAgent(pipeline.sql_store)
    history = [turn.model_dump() for turn in payload.history]
    if NDJSON in accept.lower():
        return StreamingResponse(
            _stream(agent, payload, history), media_type=NDJSON,
            headers={"Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no", "Vary": "Accept"},
        )
    try:
        return agent.run(payload.query, history, payload.web_search)
    except LLMError as exc:
        logger.warning("Agent unavailable, using the pipeline: %s", exc)
    return _fallback(payload)


def _line(event: dict) -> str:
    return json.dumps(jsonable_encoder(event), ensure_ascii=False, allow_nan=False) + "\n"


def _stream(agent: ChatAgent, payload: QueryRequest, history: list[dict]):
    # A synchronous iterator keeps blocking provider and SQL calls off the ASGI event loop.
    yield _line({"type": "status", "message": "Reading the question"})
    try:
        try:
            for event in agent.events(payload.query, history, payload.web_search):
                yield _line(event)
        except LLMError as exc:
            logger.warning("Agent unavailable, using the pipeline: %s", exc)
            yield _line({"type": "status", "message": "Checking the dataset directly"})
            yield _line({"type": "result", "result": _fallback(payload)})
    except WorkLimitExceeded:
        yield _line({"type": "error", "message": "Request limit reached. Try a shorter question."})
    except Exception:
        # HTTP headers are already sent. Do not forward raw provider errors or accept a partial answer.
        logger.exception("Chatbot stream failed")
        yield _line({"type": "error", "message": "The answer was interrupted. Please try again."})


def _fallback(payload: QueryRequest) -> dict:
    try:
        result = pipeline.run(payload.query, web_search=payload.web_search)
        ensure_work_budget()
    except WorkLimitExceeded:
        raise
    except Exception as exc:
        logger.exception("Chatbot pipeline failed: %s", exc)
        raise HTTPException(status_code=500, detail="Chatbot request failed")

    if result["answer_mode"] == "out_of_dataset":
        result["answer"] = AI_UNAVAILABLE
    for internal in ("route", "timing", "dataset_chunks", "web_articles"):
        result.pop(internal)
    return result


def _overall_status(sql: dict) -> str:
    """Overall health: 'ok' only when SQL is fully ready, 'degraded' with some tables
    missing, 'unavailable' when no table could be served (HTTP 200 in every case)."""
    state = sql.get("state")
    if state == "ready":
        return "ok"
    if state == "degraded":
        return "degraded"
    return "unavailable"


def sql_health() -> dict:
    """SQL store status (initializing it if needed) plus the dataset date range."""
    store = pipeline.sql_store
    status = store.initialize().to_dict()
    try:
        start, end = store.dataset_date_range()
    except Exception as exc:  # noqa: BLE001
        logger.warning("Dataset date range unavailable: %s", exc)
        start = end = None
    status["date_range"] = {
        "start": start.isoformat() if start else None,
        "end": end.isoformat() if end else None,
    }
    return status


def init_resources() -> dict:
    """Initialize chatbot resources (safe to call multiple times).

    Builds/opens the SQL store; failures are logged and recorded in the store status
    (surfaced by GET /health) rather than raised, so the app still starts.
    """
    try:
        status = pipeline.sql_store.initialize()
    except Exception as exc:  # noqa: BLE001 - never block startup
        logger.exception("Chatbot SQL initialization failed: %s", exc)
        return {"state": "unavailable", "error": str(exc)}
    if status.state == "ready":
        logger.info("Chatbot SQL ready (%d tables, storage=%s)", len(status.available_tables), status.storage)
    else:
        logger.warning(
            "Chatbot SQL %s: missing=%s error=%s", status.state, status.missing_tables, status.error
        )
    return status.to_dict()
