"""Process-local API access, admission limits, and shared downstream-call budgets."""
from __future__ import annotations

import json
import math
import os
import threading
import time
from collections import OrderedDict
from contextvars import ContextVar
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

from starlette.responses import JSONResponse

MAX_BODY_BYTES = 256 * 1024
MAX_PROVIDER_CALLS = 32
MAX_WORK_SECONDS = 180
DEFAULT_DAILY_LIMIT = 200


class WorkLimitExceeded(RuntimeError):
    pass


@dataclass
class WorkBudget:
    remaining: int = MAX_PROVIDER_CALLS
    deadline: float = field(default_factory=lambda: time.monotonic() + MAX_WORK_SECONDS)
    exhausted: bool = False
    used: int = 0
    lock: threading.Lock = field(default_factory=threading.Lock)

    def consume(self):
        with self.lock:
            if self.remaining <= 0 or time.monotonic() >= self.deadline:
                self.exhausted = True
                raise WorkLimitExceeded("Request provider-call or time budget exceeded")
            self.remaining -= 1
            self.used += 1


_work_budget: ContextVar[WorkBudget | None] = ContextVar("narrative_work_budget", default=None)


def consume_provider_call():
    """Reserve before each outbound attempt, including fallbacks and retries.

    Async children and sync handler threads share the same locked budget object.
    CLI jobs outside an HTTP request retain their own existing execution policy.
    """
    budget = _work_budget.get()
    if budget is not None:
        budget.consume()


def count_httpx_redirect(request):
    """Callers reserve the first attempt; HTTPX copies extensions on redirects."""
    if request.extensions.get("narrative_attempt_reserved"):
        consume_provider_call()
    request.extensions["narrative_attempt_reserved"] = True


async def count_async_httpx_redirect(request):
    count_httpx_redirect(request)


def work_budget_active():
    return _work_budget.get() is not None


def ensure_work_budget():
    budget = _work_budget.get()
    if budget is not None and budget.exhausted:
        raise WorkLimitExceeded("Request provider-call or time budget exceeded")


def _bounded_json(value, depth=0):
    if depth > 12:
        return False
    if isinstance(value, float):
        return math.isfinite(value)
    if isinstance(value, str):
        return len(value) <= 8000
    if isinstance(value, list):
        return len(value) <= 512 and all(_bounded_json(v, depth + 1) for v in value)
    if isinstance(value, dict):
        return len(value) <= 128 and all(len(k) <= 128 and _bounded_json(v, depth + 1) for k, v in value.items())
    return True


def _utc_now():
    return datetime.now(timezone.utc)


class APISecurityMiddleware:
    """Bound every API route, including mount aliases. Work is public, so a daily cap limits its cost.

    Counters are intentionally per process. Run one worker until a shared admission
    store/queue is installed. Forwarded IP headers are not trusted here.
    """

    def __init__(self, app, standalone=False, read_limit=None, work_limit=None, concurrency=2, window=None, daily_limit=None):
        self.app = app
        self.standalone = standalone
        self.read_limit = read_limit if read_limit is not None else int(os.getenv("RATE_LIMIT_MAX", "60"))
        self.work_limit = work_limit if work_limit is not None else int(os.getenv("WORK_LIMIT_MAX", "10"))
        self.window = window if window is not None else int(os.getenv("RATE_LIMIT_WINDOW_SECONDS", "60"))
        self.daily_limit = daily_limit if daily_limit is not None else int(os.getenv("AI_DAILY_LIMIT", "").strip() or DEFAULT_DAILY_LIMIT)
        if self.daily_limit < 0:
            raise ValueError("AI_DAILY_LIMIT must be zero or more")
        if min(self.read_limit, self.work_limit, self.window, concurrency) < 1:
            raise ValueError("API limits must be positive")
        self.concurrency = concurrency
        self.active = 0
        self.read_buckets = OrderedDict()
        self.work_bucket = []
        self.day = None
        self.used_today = 0
        self.lock = threading.Lock()

    @staticmethod
    def _group(path):
        segment = path.split("/", 3)[2] if path.startswith("/api/") else "chatbot"
        return segment if segment in {"globe", "network", "stream", "chatbot", "perspective"} else "polar"

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope.get("narrative_security_checked"):
            return await self.app(scope, receive, send)
        path, method = scope["path"], scope["method"]
        protected_path = self.standalone or path == "/api" or path.startswith("/api/") or path == "/diag"
        if not protected_path or method == "OPTIONS":
            return await self.app(scope, receive, send)
        work = method not in {"GET", "HEAD"}

        async def reject(status, detail, retry_after=None):
            headers = {"Retry-After": str(retry_after or self.window)} if status == 429 else {}
            await JSONResponse({"detail": detail}, status_code=status, headers=headers)(scope, receive, send)

        if path == "/diag" and os.getenv("DEBUG", "").strip().lower() not in {"1", "true", "yes"}:
            return await reject(404, "Not Found")

        now = time.monotonic()
        client = (scope.get("client") or ("unknown", 0))[0]
        key = (client, self._group(path))
        with self.lock:
            # LRU cap plus expiry prevent arbitrary client addresses growing memory.
            for old_key in list(self.read_buckets):
                bucket = [t for t in self.read_buckets[old_key] if now - t < self.window]
                if bucket:
                    self.read_buckets[old_key] = bucket
                else:
                    del self.read_buckets[old_key]
            bucket = self.read_buckets.get(key, [])
            throttled = len(bucket) >= self.read_limit
            if not throttled:
                bucket.append(now)
                self.read_buckets[key] = bucket
                self.read_buckets.move_to_end(key)
                while len(self.read_buckets) > 4096:
                    self.read_buckets.popitem(last=False)
        if throttled:
            return await reject(429, "API request rate limit exceeded")

        body = bytearray()
        if work:
            # Check the actual stream, not only the optional Content-Length header.
            while True:
                message = await receive()
                if message["type"] == "http.disconnect":
                    return
                chunk = message.get("body", b"")
                if len(body) + len(chunk) > MAX_BODY_BYTES:
                    return await reject(413, "Request body exceeds 256 KiB")
                body.extend(chunk)
                if not message.get("more_body", False):
                    break
            if body:
                try:
                    payload = json.loads(body)
                except (ValueError, RecursionError):
                    return await reject(422, "Request body must be valid JSON")
                if not _bounded_json(payload):
                    return await reject(422, "Request JSON exceeds nesting, text, or collection limits")
            now = time.monotonic()
            with self.lock:
                utc = _utc_now()
                if self.day != utc.date():
                    self.day, self.used_today = utc.date(), 0
                day = self.day
                spent = self.used_today >= self.daily_limit
                self.work_bucket = [t for t in self.work_bucket if now - t < self.window]
                admitted = not spent and self.active < self.concurrency and len(self.work_bucket) < self.work_limit
                if admitted:
                    self.active += 1
                    self.used_today += 1
                    self.work_bucket.append(now)
            if spent:
                midnight = datetime.combine(day + timedelta(days=1), datetime.min.time(), timezone.utc)
                return await reject(429, "Daily AI limit reached. It resets at midnight UTC.",
                                    max(1, math.ceil((midnight - utc).total_seconds())))
            if not admitted:
                return await reject(429, "The AI is busy. Wait a minute and try again.")

        async def replay():
            nonlocal body
            if body is not None:
                value, body = bytes(body), None
                return {"type": "http.request", "body": value, "more_body": False}
            return await receive()

        budget = WorkBudget() if work else None
        context_token = _work_budget.set(budget)
        replaced = False
        response_started = False

        async def bounded_send(message):
            nonlocal replaced, response_started
            if message["type"] == "http.response.start":
                response_started = True
            if message["type"] == "http.response.start" and budget and budget.exhausted:
                replaced = True
                await JSONResponse({"detail": "Request provider-call or time budget exceeded"}, status_code=429, headers={"Retry-After": str(self.window)})(scope, replay, send)
            elif not replaced:
                await send(message)

        scope["narrative_security_checked"] = True
        try:
            # Await includes Starlette background tasks: the slot remains reserved.
            await self.app(scope, replay if work else receive, bounded_send)
        except WorkLimitExceeded:
            if not response_started:
                await reject(429, "Request provider-call or time budget exceeded")
            elif not replaced:
                raise
        finally:
            _work_budget.reset(context_token)
            if work:
                with self.lock:
                    self.active -= 1
                    # Requests that never called a provider cost nothing, so they do not count.
                    if budget.used == 0 and self.day == day:
                        self.used_today -= 1
