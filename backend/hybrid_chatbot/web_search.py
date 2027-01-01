"""
hybrid_chatbot/web_search.py
---------------------------
Web search for the chat agent: Tavily when it has a key, and DuckDuckGo, which
needs none, without a key or when Tavily fails. The older pipeline uses
DuckDuckGo with article extraction.
"""

from __future__ import annotations

import logging
import os
from datetime import date

from api_security import consume_provider_call, count_httpx_redirect
from urllib.parse import parse_qs, quote_plus, unquote, urlparse

import httpx
from bs4 import BeautifulSoup

logger = logging.getLogger("hybrid_chatbot.web_search")


TAVILY_URL = "https://api.tavily.com/search"


class WebSearchError(RuntimeError):
    """The search failed. The message is written for the model."""


class SearchRejected(WebSearchError):
    """The words or dates are not valid, so another search engine would not help."""


def tavily_key() -> str:
    return (os.getenv("TAVILY_API_KEY") or "").strip()


def search_web(query: str, start_date: str | None = None, end_date: str | None = None) -> list[dict]:
    """The best pages, from Tavily or else from DuckDuckGo."""
    if tavily_key():
        try:
            return tavily_search(query, start_date, end_date)
        except SearchRejected:
            raise
        except WebSearchError:
            pass  # already logged
    period = f"{start_date or '1990-01-01'}..{end_date or date.today()}" if start_date or end_date else None
    pages = WebSearchClient()._duckduckgo_search(query, 6, period)
    if not pages:
        raise WebSearchError("No pages came back: nothing was found, or web search is not available right now. "
                             "Try once more with other words and no dates. If that fails too, answer without it and say so.")
    return [{"title": page["title"], "url": page["url"], "text": page["snippet"]} for page in pages]


def tavily_search(query: str, start_date: str | None = None, end_date: str | None = None) -> list[dict]:
    """Title, address, date and text of the best pages. Uses one Tavily credit."""
    body = {"query": query, "search_depth": "basic", "max_results": 6, "include_published_date": True}
    body.update({name: value for name, value in (("start_date", start_date), ("end_date", end_date)) if value})
    consume_provider_call()
    try:
        response = httpx.post(TAVILY_URL, json=body, timeout=15.0, headers={"Authorization": f"Bearer {tavily_key()}"})
        if response.status_code in (400, 422):
            raise SearchRejected("The search was not accepted. Use a short query, and dates like 2025-02-14.")
        response.raise_for_status()
        results = response.json()["results"]
        return [
            {"title": item.get("title") or item["url"], "url": item["url"], "published": item.get("published_date"),
             "text": (item.get("content") or "")[:1200]}
            for item in results if str(item.get("url")).startswith(("https://", "http://"))
        ]
    except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError) as exc:
        status = exc.response.status_code if isinstance(exc, httpx.HTTPStatusError) else None
        logger.warning("Tavily search failed: %s", status or type(exc).__name__)  # 401 wrong key, 432/433 no credits left
        raise WebSearchError("Tavily is not available.") from exc


class WebSearchClient:
    def __init__(self):
        self.enabled = True  # DuckDuckGo search does not require an API key.

    def search_and_scrape(self, query: str, max_results: int = 4) -> list[dict]:
        results = self._duckduckgo_search(query, max_results=max_results)
        out: list[dict] = []
        for idx, item in enumerate(results, start=1):
            url = item.get("url", "")
            content = self._extract_article(url) if url else ""
            out.append(
                {
                    "rank": idx,
                    "title": item.get("title", ""),
                    "url": url,
                    "source": _host_from_url(url),
                    "snippet": item.get("snippet", "")[:500],
                    "content": content[:3000],
                }
            )
        return out

    def _duckduckgo_search(self, query: str, max_results: int, period: str | None = None) -> list[dict]:
        """``period``: "2025-02-13..2025-02-15" for pages from these days only."""
        # HTML endpoint has richer news/web results than the instant-answer API.
        url = f"https://duckduckgo.com/html/?q={quote_plus(query)}&kl=us-en"
        if period:
            url += f"&df={quote_plus(period)}"
        try:
            with httpx.Client(timeout=20.0, follow_redirects=True, event_hooks={"request": [count_httpx_redirect]}) as client:
                consume_provider_call()
                resp = client.get(
                    url,
                    headers={
                        "User-Agent": "Mozilla/5.0",
                        "Accept-Language": "en-US,en;q=0.9",
                    },
                )
                resp.raise_for_status()
        except Exception as exc:
            logger.warning("DuckDuckGo search failed: %s", type(exc).__name__)
            return []
        if resp.status_code != 200:  # 202 is its page for suspected robots
            logger.warning("DuckDuckGo search refused: %s", resp.status_code)
            return []

        soup = BeautifulSoup(resp.text, "html.parser")
        results: list[dict] = []

        nodes = soup.select(".result") or soup.select(".web-result")
        for node in nodes:
            a = node.select_one("a.result__a") or node.select_one("a")
            if not a:
                continue
            href = a.get("href", "").strip()
            title = a.get_text(" ", strip=True)
            if not href or not title:
                continue

            clean_url = _normalize_ddg_href(href)
            if not clean_url.startswith(("https://", "http://")) or "duckduckgo.com/y.js" in clean_url:  # y.js: adverts
                continue

            snippet_node = node.select_one(".result__snippet") or node.select_one(".result-snippet")
            snippet = snippet_node.get_text(" ", strip=True) if snippet_node else ""

            results.append(
                {
                    "title": title,
                    "url": clean_url,
                    "snippet": snippet,
                }
            )
            if len(results) >= max_results:
                break

        return results

    def _extract_article(self, url: str) -> str:
        try:
            with httpx.Client(timeout=20.0, follow_redirects=True, event_hooks={"request": [count_httpx_redirect]}) as client:
                consume_provider_call()
                resp = client.get(url, headers={"User-Agent": "Mozilla/5.0"})
                resp.raise_for_status()
                html = resp.text
        except Exception:
            return ""

        try:
            import trafilatura  # lazy: heavy import, only needed when scraping

            extracted = trafilatura.extract(
                html,
                include_comments=False,
                include_tables=False,
                favor_precision=True,
                no_fallback=False,
            )
            if extracted and extracted.strip():
                return " ".join(extracted.split())
        except Exception:
            pass

        try:
            soup = BeautifulSoup(html, "html.parser")
            paras = [p.get_text(" ", strip=True) for p in soup.find_all("p")]
            joined = " ".join(t for t in paras if t).strip()
            return joined[:3000]
        except Exception:
            return ""


def _normalize_ddg_href(href: str) -> str:
    href = href.strip()
    if href.startswith("//"):
        href = "https:" + href
    if "/l/?" in href:
        qs = parse_qs(urlparse(href).query)
        uddg = qs.get("uddg", [""])[0]
        if uddg:
            return unquote(uddg)
    return href


def _host_from_url(url: str) -> str:
    if not url:
        return ""
    return (
        url.replace("https://", "")
        .replace("http://", "")
        .split("/")[0]
        .strip()
    )
