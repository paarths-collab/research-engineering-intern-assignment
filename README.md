# 🧠 Narrative Intelligence Platform

> Transforming raw Reddit discussions into structured, explainable intelligence.

---

## 🎥 Demo & Overview

Online discussions today are not purely organic — they are shaped by narratives, biases, and amplification across communities. This platform converts unstructured Reddit data into **actionable intelligence** by analyzing how information emerges, spreads, and evolves.

👉 **[Watch the full demo here](https://youtu.be/qKnDmuBMlOY)**

> [!TIP]
> **Best Viewing Experience**: Set your browser zoom to **80%** for the most immersive and accurate display of the intelligence dashboards and network graphs.

---

## 🧩 Core Features

### 🌍 Global Incident Intelligence
- Clusters Reddit + news signals into real-world events.
- Tracks escalation patterns and generates AI-powered intelligence reports.
- The collection pipeline runs on demand (`POST /api/globe/pipeline/run`), not on a schedule. Live collection needs Reddit and news API credentials.

### 📈 Narrative Timeline
- Flags volume spikes in the daily post series using z-scores.
- Optionally drafts an explanation of the narratives behind a spike with an LLM (skipped when no LLM key is set).

### 🕸️ Ecosystem & Network Graph
- Models information flow between subreddits.
- Identifies key players: **Sources**, **Bridges**, and **Amplifiers**.

### 🎭 Perspective Simulation
- An illustrative persona roleplay sandbox: personas react to a news event, and debate/discussion modes add multi-round exchanges.
- Every output is labelled `simulated`. Reactions and debate rounds are LLM-written, with labelled template fallbacks (rounds also use the template above 24 turns). This is not observed community data and not a validated forecast of real audiences.

### 🤖 Interactive Intelligence Console
- The two-panel console at `/chatbot` sends `POST /api/chatbot/query` with `Accept: application/x-ndjson`. Each line contains a `status`, `delta`, `result` or `error` event. A new status clears preliminary text from the last step. Only the final result contains the checked answer, sources and evidence. Clients that omit this header still receive a single JSON response.
- **Chat agent** (`/api/chatbot/query`): the model chooses its tools, reads the results, and continues until it can answer. It knows the meaning, columns and date range of all 19 dataset tables.
- **Dataset tool**: read-only DuckDB `SELECT` queries over those tables, parsed and checked before they run, with a row cap and a time limit. A second tool reads the events of the Globe page.
- **Models**: two free OpenRouter models, then four models of Google's free tier, then OpenAI, for each provider whose key is set. The next one is used when one is busy or fails. `OPENROUTER_MODEL` and `GEMINI_MODEL` take other models, separated by commas. Google may use free-tier questions to improve its products, and its terms allow only the paid tier for apps offered to users in the EEA, Switzerland and the UK.
- **Web search**: Tavily when `TAVILY_API_KEY` is set (1,000 free searches a month), and DuckDuckGo, which needs no key, without it or when Tavily fails. An OpenAI model without a Tavily key uses OpenAI's own paid search. Switched on or off with `web_search`. Answers list their web sources.
- **Follow-ups**: earlier turns are sent in `history`.
- **Provenance**: each answer reports `steps` (with the SQL that ran), `sources`, `evidence`, `dataset` and `answer_mode`.
- **Without an AI provider**: a keyword pipeline (lexical retrieval, SQL templates, DuckDuckGo) answers the questions it can, and says so for the rest.

---

## 🏗️ System Architecture

```text
            ┌──────────────────────┐
            │   Reddit + News Data │
            └──────────┬───────────┘
                       │
                       ▼
            ┌──────────────────────┐
            │   Data Processing    │
            │  (Cleaning + Parsing)│
            └──────────┬───────────┘
                       │
                       ▼
            ┌──────────────────────┐
            │  Feature Engineering │
            │  - Domains & Topics  │
            │  - Growth Metrics    │
            └──────────┬───────────┘
                       │
    ┌──────────────────┼──────────────────┐
    ▼                  ▼                  ▼
┌──────────────┐ ┌──────────────┐ ┌──────────────┐
│  Timeline    │ │    Graph     │ │  Ecosystem   │
│  Analysis    │ │   Modeling   │ │  Analysis    │
└──────┬───────┘ └──────┬───────┘ └──────┬───────┘
       ▼                ▼                ▼
┌────────────────────────────────────────────────┐
│                Chat Agent Layer                │
│      (SQL tool, globe events, web search)      │
└───────────────────────┬────────────────────────┘
                        ▼
            ┌──────────────────────┐
            │  UI / Visualization  │
            └──────────────────────┘
```

---

## 🔁 The Intelligence Pipeline

1.  **Ingestion**: On-demand pipelines (the Globe pipeline and the streamgraph spike pipeline) fetch recent Reddit posts and news when triggered. The bundled analysis data is a historical CSV/DuckDB snapshot.
2.  **Detection**: Z-scores flag spikes in daily post volume; clustering groups posts into events.
3.  **Analysis**: Measures "information diets" through domain diversity and echo chamber metrics.
4.  **Reasoning**: The chatbot answers from retrieved dataset snippets and SQL results, reports which path produced the answer, and returns a labelled template answer when no LLM is available.
5.  **Simulation**: Persona roleplays produce simulated, labelled reactions for illustration. They are not predictions of how communities will react.

---

## ⚙️ Tech Stack

### Frontend
- **Framework**: Next.js 16, React 19
- **Styling**: Tailwind CSS, Framer Motion (Animations)
- **Visualizations**: D3.js, Recharts, React Flow
- **Geospatial**: CesiumJS / Resium

### Backend
- **Engine**: Python 3.12, FastAPI
- **Database**: DuckDB (for high-performance analytical queries)
- **Processing**: Pandas, NumPy, PyArrow (Parquet)

### AI & LLM
- **Client**: every mounted module calls the OpenAI Chat Completions API through `backend/llm_models.py`
- **Model**: `gpt-6.1-terra` by default; change it with `OPENAI_MODEL`.
- **Retrieval**: lexical token overlap and keyword-template SQL. No embeddings, vector store, or RAG framework on the mounted API.

### Deployment
- **Frontend**: Vercel builds only `frontend/`; Next.js forwards `/api/*` to the Render backend. `BACKEND_API_URL` overrides the verified production origin in `frontend/deployment.json`.
- **Backend**: existing Render Python service, one instance/worker. `render.yaml` additionally describes an optional paid Docker service with a persistent disk at `/app/data`; that migration is not required for the existing free deployment.
- **Local**: `docker-compose.yml` runs the backend container on port 8000

---

## 🛠️ Running the Backend

Requires Python 3.12 (see `.python-version` and `runtime.txt`).

```bash
python3.12 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

cd backend
uvicorn main:app --port 8000
```

The interactive API docs are served at `http://localhost:8000/docs`.

**Public AI access.** AI features need no sign-in: any visitor can run them, and they use the server's LLM key. `AI_DAILY_LIMIT` sets how many AI requests the server accepts per UTC day across all visitors (default 200; `0` turns AI off). One request can make several LLM calls, requests that call no provider are not counted, and the count restarts when the server restarts. It limits requests, not money, so also set a budget with your LLM provider. Globe pipeline runs, which make many paid calls and replace the globe data, are off unless `GLOBE_PIPELINE_ENABLED=true`. `/diag` is hidden unless `DEBUG=true`.

All API modules and Polar aliases share admission controls: 60 requests per client/module/minute, 10 work requests per minute across clients, and 2 active work requests. Each work request allows at most 32 downstream attempts, including retries and background work; no new attempt starts after 180 seconds. Provider calls have their own timeouts. Requests are capped at 256 KiB, with text and collection bounds. Perspective allows 64 nodes, 128 edges, 8 personas, 4 headlines, 12 persona/headline reactions, and 120 generated turns. Excess work returns 429; oversized bodies return 413 and invalid graph inputs return 422.

**Deployment constraint:** quotas, background slots, and pipeline locks are process-local. Run a single backend worker/instance. Serverless or horizontally scaled deployments need a shared admission store and job queue before scaling out. `FRONTEND_ORIGINS` controls cross-origin browser access (default: localhost and 127.0.0.1 on port 3000); CORS does not stop requests made outside a browser.

**Build the chatbot database (optional).** The API builds it on first use when it is missing. To build it ahead of time:

```bash
cd backend
python -m hybrid_chatbot.build_db [--db PATH] [--force] [--data-dir DIR]
```

The default output is `data/hybrid_chatbot.duckdb`. `--force` rebuilds tables that already exist.

**Tests.**

```bash
(cd backend && python -m pytest hybrid_chatbot/tests tests perspective/tests)
(cd backend/globe && python -m pytest)
(cd frontend && npm test && npm run build)
```

**Backend cold starts.** On Render's free plan the backend can take a few minutes to wake. The chatbot waits for the live backend for every question, including examples. Other panels can show saved responses from `frontend/public/snapshots/` or labelled samples assembled by `frontend/lib/sampleAnswers.mjs` while the backend starts. Refresh the saved copies with the commands below.

```bash
cd frontend
npm run snapshots          # public data from the deployed backend
npm run snapshots -- --ai  # also saves AI answers (uses the backend's LLM key)
```

**Environment variables** (names only; `backend/.env` is loaded if present):

| Area | Variables |
|---|---|
| LLM (all modules) | `OPENAI_API_KEY`, `OPENAI_MODEL` |
| Model overrides per feature (optional, OpenAI models only) | `HYBRID_LLM_MODEL`, `PERSPECTIVE_LLM_MODEL`, `PRIMARY_MODEL`, `FAST_MODEL`, `HIGH_MODEL`, `LITE_MODEL`, `LLM_MODEL` |
| Chatbot data | `HYBRID_DATA_DIR` (or `DATA_PATH`, `DATA_DIR`); `HYBRID_SQL_DB` or `HYBRID_SQL_DB_PATH` (DuckDB file); `HYBRID_REBUILD_SQL=1` |
| Perspective | `PERSPECTIVE_GLOBE_API_URL` |
| Globe | `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET`, `REDDIT_USER_AGENT`, `REDDIT_SUBREDDITS`, `NEWSAPI_KEY`, `NEWSDATA_KEY`, `GNEWS_KEY`, `TAVILY_API_KEY`, `CURRENTS_API_KEY` |
| Streamgraph | `DATABASE_URL` (optional, CSV fallback when empty) |
| Server | `PORT`, `DATA_PATH`, `FRONTEND_ORIGINS` (comma-separated CORS allowlist), `AI_DAILY_LIMIT`, `GLOBE_PIPELINE_ENABLED`, `RATE_LIMIT_MAX`, `WORK_LIMIT_MAX`, `RATE_LIMIT_WINDOW_SECONDS` |

**Health.**

- `GET /health` returns `status` of `"ok"` when every expected module is mounted and `"degraded"` when any failed. It also returns `modules` (`mounted`, `degraded`, or `unavailable`) and `module_load_errors`. It checks module loading, not data readiness, and always responds with HTTP 200.
- `GET /api/chatbot/health` reports `llm_ready`, `web_search_ready`, the SQL store state (`sql`), and `dataset_date_range`. Its status is `"ok"`, `"degraded"`, or `"unavailable"` according to SQL availability, with HTTP 200 in every case.

**Serverless (Vercel).** When `VERCEL` or `AWS_LAMBDA_FUNCTION_NAME` is set, the chatbot does not build into the project directory. It serves a complete prebuilt DuckDB if one is present. Otherwise it builds the SQL tables into an in-memory database on each cold start, or into a temp file when the CSVs exceed 128 MB. Nothing persists between invocations.

---

## ⚠️ Known Limits

- **Historical snapshot.** The bundled analysis data covers 2024-07-23 to 2025-02-18. The chatbot, streamgraph, network, and polar views read these files. Current data is fetched only by on-demand calls (the Globe pipeline and news endpoints, and the streamgraph spike pipeline). Nothing is scheduled in this repository.
- **Chatbot fallback coverage.** The agent can write read-only SQL. If all models are unavailable, the fallback uses the templates in `sql_engine.py` and lexical retrieval. The four console examples have database answers, which arrive in one piece. For news questions the fallback distinguishes Reddit headlines from independently verified coverage.
- **SQL scope must be supported.** Snapshot aggregates cannot answer dated questions; unsupported date/entity scopes and multiple-subreddit queries return `insufficient_coverage` with an explanation. No broader count or ranking is substituted. Trend evidence and synthesis prompts retain the full dated series.
- **Fallback retrieval is lexical.** It uses token overlap over snippets generated from CSV rows.
- **Globe news is per cluster.** Each event cluster carries only the news sources of its own events, up to five.
- **Input provenance is visible.** Globe and Perspective distinguish demo samples, pipeline snapshots, cached context, and unknown sources. A backend response does not establish that a headline is live reporting.
- **Simulation is illustrative.** Persona output is roleplay, labelled `simulated`, and not validated. `/api/perspective/simulate` fetches news context from the Globe API (`PERSPECTIVE_GLOBE_API_URL`, default localhost) and continues without it when that fails.
- **Rate limiting is in-memory.** It is kept per process, keyed by client IP and API prefix, with a default of 60 requests per 60 seconds. Counts reset on restart and are not shared across workers or instances.
- **No authentication.** Every endpoint is open, including `POST /api/globe/pipeline/run`, which triggers collection and LLM calls.
- **CORS is open.** The middleware allows all origins with credentials. `FRONTEND_ORIGINS` is parsed but not applied.
- **Serverless cold starts** rebuild the chatbot SQL in memory unless a complete prebuilt database is present.
- **Unified `/health` returns HTTP 200 when degraded.** Read the `status` field in the body.

---

## 📸 Screenshots

### Global Intelligence
![Globe](./assets/globe.png)

### Media Ecosystem
![Polar](./assets/polar.png)

### Narrative Timeline
![Timeline](./assets/timeline.png)

### Graph Analysis
![Graph](./assets/graph.png)

### Perspective Simulation
![Perspective](./assets/perspective.png)

### Chatbot Intelligence
![Chatbot](./assets/chatbot.png)

---

## 🧪 Case Study

This system was used to analyze political subreddits and observe how narratives differ across:

- r/democrats
- r/republican
- r/socialism
- r/neoliberal

**Key Insight:**
Different communities consume different media sources and frame the same events differently, leading to distinct narrative ecosystems.

---

## 🏁 Conclusion

This platform demonstrates how raw, chaotic social data can be transformed into structured insights and illustrative persona simulations. In the modern information landscape, the real power isn't just having data—**it's understanding the mechanics of how it spreads.**

---
*Created for the Research Engineering Intern Assignment.*

## Releasing the existing Render and Vercel services

The existing production project is `research-engineering-intern-assignment-bc9l`, serving `https://narrativesignal.vercel.app`. Its Git deployment source and the existing Render service use `paarths-collab/research-engineering-intern-assignment`. This is a separate repository from the repair checkout's `NarrativeSignal` origin; integrate the current production branch before publishing so its hero/globe changes survive.

Vercel builds the frontend only. The root `vercel.json` retains compatibility with a repository-root project using `@vercel/next`; a project with Root Directory `frontend` uses `frontend/vercel.json`. Both use the Next.js external API rewrite; neither deploys the legacy Python `api/index.py`. `frontend/deployment.json` supplies the verified existing Render origin for Git-based deployments, and server-side `BACKEND_API_URL` can override it. Local development defaults to localhost. Production browser requests use the same-origin `/api` proxy.

For the existing free Python Render service, retain its native runtime/start command and set `WEB_CONCURRENCY=1`, `DATA_PATH=./data`, `STREAMGRAPH2_DUCKDB_PATH=./data/streamgraph2.duckdb`, `LOG_DIR=./logs`, `NARRATIVE_BOOTSTRAP_NETWORK_DB=1`, `FRONTEND_ORIGINS=https://narrativesignal.vercel.app`, `OPENAI_API_KEY`, and optionally `AI_DAILY_LIMIT`. Update these keys by merging with existing provider secrets, not replacing the service environment. The bootstrap flag imports bundled network CSVs before serving requests. Free runtime storage is ephemeral: collection history and caches reset on restarts/deployments. Bundled datasets remain available after rebuilding. Persistent collection history requires an explicitly approved paid disk migration using the Docker Blueprint.

Verify `/health`, chatbot health, all dashboard API reads, and chatbot/simulation requests through the public frontend before treating a release as complete. Trigger a manual deploy only if Git auto-deploy did not already start one.
