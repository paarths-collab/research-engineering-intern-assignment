from __future__ import annotations

from api_security import consume_provider_call, count_httpx_redirect
import json
import logging
import os
from llm_models import LLMEmptyAnswer, chat_completion_sync, llm_config
import re
import time
from itertools import combinations
from pathlib import Path

from concurrent.futures import ThreadPoolExecutor
from contextvars import copy_context

import httpx
from fastapi import HTTPException

from perspective.models.schemas import (
    PerspectiveGraphEdge,
    PerspectiveGraphNode,
    PerspectiveSimulateRequest,
    PerspectiveSimulateResponse,
)
from perspective.personas.default_personas import DEFAULT_PERSONAS, get_persona_map

logger = logging.getLogger("perspective.simulator")

SIMULATION_NOTICE = (
    "Simulated output: these are illustrative persona roleplays, not observed community data "
    "or a validated forecast of how real audiences will react."
)
GENERATION_LLM = "llm"
GENERATION_FALLBACK = "fallback_template"
GENERATION_TEMPLATE = "template"


def _source_labels(payload: dict) -> dict:
    """Keep input provenance distinct from the simulated output labels."""
    is_mock = (
        payload.get("is_mock") is True or payload.get("data_source") == "mock_sample"
        or str(payload.get("event_id") or payload.get("id") or "").startswith("mock-")
    )
    return {
        "is_mock": is_mock,
        "data_source": "mock_sample" if is_mock else payload.get("data_source") or "unknown",
        "data_generated_at": payload.get("data_generated_at"),
        "data_notice": payload.get("data_notice") or (
            "Built-in demo events, not real reporting." if is_mock else None
        ),
    }


class PerspectiveSimulatorService:
    def __init__(self):
        self.persona_map = get_persona_map()
        self.prompt_personas = _load_prompt_personas()
        self.news_presets_cache: list[dict] = []
        self.news_presets_cached_at: float = 0.0

    def list_personas(self):
        if self.prompt_personas:
            return self.prompt_personas
        return DEFAULT_PERSONAS

    def list_news_presets(self, limit: int = 15) -> list[dict]:
        safe_limit = min(max(limit, 1), 30)
        cache_ttl_seconds = 300

        if self.news_presets_cache and (time.time() - self.news_presets_cached_at) < cache_ttl_seconds:
            return self.news_presets_cache[:safe_limit]

        live_events = self._fetch_globe_events(limit=max(safe_limit * 2, 20))
        live_presets = _build_presets_from_events(live_events, limit=max(safe_limit * 2, 20))
        cached_presets = _load_cached_news_presets(limit=max(safe_limit * 3, 30))

        merged: list[dict] = []
        seen_labels: set[str] = set()

        for item in [*live_presets, *cached_presets]:
            label = str(item.get("label") or "").strip().lower()
            if not label or label in seen_labels:
                continue
            seen_labels.add(label)
            merged.append(item)
            if len(merged) >= safe_limit:
                break

        if merged:
            self.news_presets_cache = merged
            self.news_presets_cached_at = time.time()
            return merged

        return self.news_presets_cache[:safe_limit] if self.news_presets_cache else []

    def simulate(self, payload: PerspectiveSimulateRequest) -> PerspectiveSimulateResponse:
        base_nodes = [
            n.model_copy(deep=True) for n in payload.nodes
            if n.type in {"persona", "news", "discussion", "debate"} and not n.data.get("generated_output")
        ]
        base_node_ids = {n.id for n in base_nodes}
        base_edges: list[PerspectiveGraphEdge] = []

        for e in payload.edges:
            if e.source in base_node_ids and e.target in base_node_ids:
                base_edges.append(
                    PerspectiveGraphEdge(
                        id=e.id,
                        source=e.source,
                        target=e.target,
                        type="smoothstep",
                        animated=True,
                        style=e.style,
                        sourceHandle=e.sourceHandle,
                        targetHandle=e.targetHandle,
                    )
                )

        personas_by_id = {n.id: n for n in base_nodes if n.type == "persona"}
        news_by_id = {n.id: n for n in base_nodes if n.type == "news"}
        connector_by_id = {n.id: n for n in base_nodes if n.type in {"discussion", "debate"}}
        connected_personas_by_news: dict[str, list[PerspectiveGraphNode]] = {nid: [] for nid in news_by_id}
        personas_by_connector: dict[str, list[PerspectiveGraphNode]] = {cid: [] for cid in connector_by_id}
        connector_to_news_ids: dict[str, set[str]] = {cid: set() for cid in connector_by_id}
        connector_modes_by_news: dict[str, set[str]] = {nid: set() for nid in news_by_id}
        connector_ids_by_news: dict[str, list[str]] = {nid: [] for nid in news_by_id}

        for edge in base_edges:
            if edge.source in personas_by_id and edge.target in news_by_id:
                connected_personas_by_news[edge.target].append(personas_by_id[edge.source])
                continue

            if edge.source in news_by_id and edge.target in personas_by_id:
                connected_personas_by_news[edge.source].append(personas_by_id[edge.target])
                continue

            if edge.source in personas_by_id and edge.target in connector_by_id:
                personas_by_connector[edge.target].append(personas_by_id[edge.source])
                continue

            if edge.source in connector_by_id and edge.target in personas_by_id:
                personas_by_connector[edge.source].append(personas_by_id[edge.target])
                continue

            if edge.source in connector_by_id and edge.target in news_by_id:
                connector_to_news_ids[edge.source].add(edge.target)
                continue

            if edge.source in news_by_id and edge.target in connector_by_id:
                connector_to_news_ids[edge.target].add(edge.source)

        for connector_id, personas in personas_by_connector.items():
            if not personas:
                continue
            news_ids = connector_to_news_ids.get(connector_id) or set()
            if not news_ids:
                continue
            connector_mode = str(connector_by_id.get(connector_id).type) if connector_id in connector_by_id else ""
            for news_id in news_ids:
                connected_personas_by_news[news_id].extend(personas)
                if connector_mode in {"discussion", "debate"}:
                    connector_modes_by_news[news_id].add(connector_mode)
                    if connector_id not in connector_ids_by_news[news_id]:
                        connector_ids_by_news[news_id].append(connector_id)

        # Validate the expanded graph before Globe lookup or any provider call.
        if len(personas_by_id) > 8 or len(news_by_id) > 4:
            raise HTTPException(422, "Simulation supports at most 8 personas and 4 headlines")
        reaction_count = 0
        turn_count = 0
        for news_id, personas in connected_personas_by_news.items():
            count = len(_unique_nodes(personas))
            reaction_count += count
            rounds = payload.debate_rounds if count > 1 and connector_modes_by_news[news_id] else 1
            turn_count += count * rounds
        if reaction_count > 12 or turn_count > 120:
            raise HTTPException(422, "Simulation exceeds 12 persona reactions or 120 generated turns; reduce connections or rounds")

        globe_events = self._fetch_globe_events(limit=30)

        for news_node in news_by_id.values():
            # A repeated simulation must match against the original headline context,
            # not against descriptions/reports injected by a previous run.
            news_node.data.setdefault("input_description", news_node.data.get("description", ""))
            news_node.data.setdefault("input_reports", news_node.data.get("globe_reports", []))
            news_node.data["description"] = news_node.data["input_description"]
            news_node.data["globe_reports"] = news_node.data["input_reports"]
            news_node.data.pop("globe_events", None)
            news_node.data.pop("globe_context_is_mock", None)
            self._enrich_news_node(news_node, globe_events)

        generated_nodes: list[PerspectiveGraphNode] = []
        generated_edges: list[PerspectiveGraphEdge] = []
        generated_meta: list[dict[str, str]] = []
        generated_modes: set[str] = set()
        all_reactions: list[dict] = []
        round_sources: set[str] = set()
        overall_summary = "No valid persona-news connections found for simulation."

        existing_edge_ids: set[str] = {str(e.id) for e in base_edges}
        existing_edge_pairs: set[tuple[str, str]] = {(str(e.source), str(e.target)) for e in base_edges}

        def add_generated_edge_safe(edge_id: str, source: str, target: str) -> None:
            pair = (str(source), str(target))
            if pair in existing_edge_pairs:
                return

            safe_id = str(edge_id)
            suffix = 1
            while safe_id in existing_edge_ids:
                safe_id = f"{edge_id}-{suffix}"
                suffix += 1

            generated_edges.append(
                PerspectiveGraphEdge(
                    id=safe_id,
                    source=source,
                    target=target,
                    type="smoothstep",
                    animated=True,
                    style={"strokeWidth": 2},
                )
            )
            existing_edge_ids.add(safe_id)
            existing_edge_pairs.add(pair)

        def write(news_id: str) -> tuple[list[dict], dict | None]:
            people = _unique_nodes(connected_personas_by_news[news_id])
            modes = connector_modes_by_news.get(news_id) or set()
            if not people:
                return [], None
            if len(people) == 1 or not modes:
                return _build_persona_reactions(people, news_by_id[news_id], "analysis", self.persona_map), None
            mode = "debate" if "debate" in modes else "discussion"
            reactions = _build_persona_reactions(people, news_by_id[news_id], mode, self.persona_map)
            return reactions, _write_rounds_via_llm(people, news_by_id[news_id], mode, reactions, payload.debate_rounds)

        # Headlines are independent, so a board with several takes about as long as its slowest one.
        with ThreadPoolExecutor(max_workers=4) as pool:
            tasks = {news_id: pool.submit(copy_context().run, write, news_id) for news_id in connected_personas_by_news}
            text_by_news = {news_id: task.result() for news_id, task in tasks.items()}

        for news_id, personas in connected_personas_by_news.items():
            unique_personas = _unique_nodes(personas)
            if len(unique_personas) == 0:
                continue

            if len(unique_personas) == 1:
                persona = unique_personas[0]
                news_node = news_by_id[news_id]
                detailed_reactions, _ = text_by_news[news_id]
                all_reactions.extend(detailed_reactions)
                generation_info = _summarize_generation(detailed_reactions)
                analysis_rounds = _build_connected_rounds(
                    personas=unique_personas,
                    mode="analysis",
                    reactions=detailed_reactions,
                    round_count=1,
                    persona_map=self.persona_map,
                )
                news_node.data["analysis_summary"] = (
                    f"Analysis view: {persona.data.get('label', 'Selected persona')} is reviewing this headline."
                )
                news_node.data["reactions"] = detailed_reactions
                news_node.data["rounds"] = analysis_rounds
                news_node.data["simulated"] = True
                news_node.data["generation"] = generation_info

                analysis_id = f"analysis-{news_id}"
                generated_nodes.append(
                    PerspectiveGraphNode(
                        id=analysis_id,
                        type="analysis",
                        position={
                            "x": float(news_node.position.get("x", 0.0)) + 120.0,
                            "y": float(news_node.position.get("y", 0.0)) + 220.0,
                        },
                        data={
                            "label": "Analysis",
                            "newsId": news_id,
                            "personaCount": 1,
                            "summary": news_node.data["analysis_summary"],
                            "reactions": detailed_reactions,
                            "rounds": analysis_rounds,
                            "simulated": True,
                            "generation": generation_info,
                        },
                    )
                )

                add_generated_edge_safe(f"e-{news_id}-{analysis_id}", news_id, analysis_id)
                add_generated_edge_safe(f"e-{persona.id}-{analysis_id}", persona.id, analysis_id)

                generated_meta.append(
                    {
                        "news_id": news_id,
                        "outcome": "analysis",
                        "persona_count": "1",
                        "distance": "0.000",
                    }
                )
                generated_modes.add("analysis")
                overall_summary = "Normal analysis generated for single persona and single news connection."
                continue

            news_node = news_by_id[news_id]
            active_modes = connector_modes_by_news.get(news_id) or set()

            # If no discussion/debate connector is used, keep this as analysis output.
            if not active_modes:
                detailed_reactions, _ = text_by_news[news_id]
                all_reactions.extend(detailed_reactions)
                generation_info = _summarize_generation(detailed_reactions)
                analysis_rounds = _build_connected_rounds(
                    personas=unique_personas,
                    mode="analysis",
                    reactions=detailed_reactions,
                    round_count=1,
                    persona_map=self.persona_map,
                )
                news_node.data["analysis_summary"] = "Analysis view generated from direct persona-headline connections."
                news_node.data["reactions"] = detailed_reactions
                news_node.data["rounds"] = analysis_rounds
                news_node.data["simulated"] = True
                news_node.data["generation"] = generation_info

                analysis_id = f"analysis-{news_id}"
                generated_nodes.append(
                    PerspectiveGraphNode(
                        id=analysis_id,
                        type="analysis",
                        position={
                            "x": float(news_node.position.get("x", 0.0)) + 120.0,
                            "y": float(news_node.position.get("y", 0.0)) + 220.0,
                        },
                        data={
                            "label": "Analysis",
                            "newsId": news_id,
                            "personaCount": len(unique_personas),
                            "summary": news_node.data["analysis_summary"],
                            "reactions": detailed_reactions,
                            "rounds": analysis_rounds,
                            "simulated": True,
                            "generation": generation_info,
                        },
                    )
                )

                add_generated_edge_safe(f"e-{news_id}-{analysis_id}", news_id, analysis_id)

                for persona in unique_personas:
                    add_generated_edge_safe(f"e-{persona.id}-{analysis_id}", persona.id, analysis_id)

                generated_meta.append(
                    {
                        "news_id": news_id,
                        "outcome": "analysis",
                        "persona_count": str(len(unique_personas)),
                        "distance": "0.000",
                    }
                )
                generated_modes.add("analysis")
                overall_summary = "Analysis generated for direct persona-headline connections."
                continue

            # Connector-led mode requires at least two personas.
            if len(unique_personas) < 2:
                continue

            disagreement = _estimate_disagreement(unique_personas, self.persona_map)
            selected_mode = "debate" if "debate" in active_modes else "discussion"
            selected_reactions, written = text_by_news[news_id]
            all_reactions.extend(selected_reactions)
            generation_info = _summarize_generation(selected_reactions)
            selected_rounds = written["rounds"] if written else _build_connected_rounds(
                personas=unique_personas,
                mode=selected_mode,
                reactions=selected_reactions,
                round_count=payload.debate_rounds,
                persona_map=self.persona_map,
            )
            if written:
                generation_info["rounds"] = GENERATION_LLM
            round_sources.add(generation_info["rounds"])

            selected_id = f"{selected_mode}-{news_id}"
            selected_label = "Debate" if selected_mode == "debate" else "Discussion"
            selected_summary = (
                "Competing framings create clear contention across connected personas."
                if selected_mode == "debate"
                else "Multiple personas are discussing implications from different angles."
            )
            if written and written["summary"]:
                selected_summary = written["summary"]

            # Track which requested connector node(s) produced this output so clients can
            # map the generated node back to the node the user placed.
            selected_connector_ids = [
                cid for cid in connector_ids_by_news.get(news_id, []) if connector_by_id[cid].type == selected_mode
            ]
            node_x = float(news_node.position.get("x", 0.0)) + (220.0 if selected_mode == "debate" else 0.0)
            node_y = float(news_node.position.get("y", 0.0)) + 240.0
            if len(selected_connector_ids) == 1 and len(connector_to_news_ids.get(selected_connector_ids[0], ())) == 1:
                # Unambiguous 1:1 connector -> keep the position the user gave their node.
                requested_pos = connector_by_id[selected_connector_ids[0]].position
                node_x = float(requested_pos.get("x", node_x))
                node_y = float(requested_pos.get("y", node_y))

            distance_value = round(disagreement, 3)
            node_data = {
                "label": selected_label,
                "generated_output": True,
                "newsId": news_id,
                "personaCount": len(unique_personas),
                "ideologicalDistance": distance_value,
                # snake_case alias: the frontend Debate/Discussion nodes read ideology_distance.
                "ideology_distance": distance_value,
                "summary": selected_summary,
                "reactions": selected_reactions,
                "rounds": selected_rounds,
                "simulated": True,
                "generation": generation_info,
            }
            if selected_connector_ids:
                node_data["connectorId"] = selected_connector_ids[0]
                node_data["connectorIds"] = selected_connector_ids

            generated_nodes.append(
                PerspectiveGraphNode(
                    id=selected_id,
                    type=selected_mode,
                    position={"x": node_x, "y": node_y},
                    data=node_data,
                )
            )

            add_generated_edge_safe(f"e-{news_id}-{selected_id}", selected_id, news_id)

            for persona in unique_personas:
                add_generated_edge_safe(f"e-{persona.id}-{selected_id}", persona.id, selected_id)

            generated_meta.append(
                {
                    "news_id": news_id,
                    "outcome": selected_mode,
                    "persona_count": str(len(unique_personas)),
                    "distance": f"{disagreement:.3f}",
                }
            )
            generated_modes.add(selected_mode)
            overall_summary = (
                "Debate generated from debate node connections."
                if selected_mode == "debate"
                else "Discussion generated from discussion node connections."
            )

        result_type = "analysis"
        if "debate" in generated_modes:
            result_type = "debate"
        elif "discussion" in generated_modes:
            result_type = "discussion"

        return PerspectiveSimulateResponse(
            nodes=[*base_nodes, *generated_nodes],
            edges=[*base_edges, *generated_edges],
            generated=generated_meta,
            result_type=result_type,
            summary=overall_summary,
            simulated=True,
            simulation_notice=SIMULATION_NOTICE,
            generation={
                **_summarize_generation(all_reactions),
                # Direct persona-to-headline views have no debate; only connector outputs count here.
                "rounds": GENERATION_TEMPLATE if not round_sources
                else round_sources.pop() if len(round_sources) == 1 else "mixed",
            },
        )

    def _fetch_globe_events(self, limit: int = 20) -> list[dict]:
        port = os.getenv("PORT", "8000")
        # uvicorn binds 0.0.0.0 (IPv4 only); "localhost" can resolve to ::1 first
        # in a container and the self-call is then refused. Match the Dockerfile
        # healthcheck and address the loopback interface explicitly.
        base_url = os.getenv("PERSPECTIVE_GLOBE_API_URL", f"http://127.0.0.1:{port}/api/globe")
        target = f"{base_url.rstrip('/')}/events/"

        try:
            with httpx.Client(timeout=8.0, follow_redirects=True, event_hooks={"request": [count_httpx_redirect]}) as client:
                consume_provider_call()
                response = client.get(target, params={"limit": max(limit, 1)})
            response.raise_for_status()
            payload = response.json() or {}
            events = payload.get("events") if isinstance(payload, dict) else []
            if isinstance(events, list):
                labels = _source_labels(payload)
                return [{**event, **labels} for event in events if isinstance(event, dict)]
        except Exception as exc:
            logger.warning("Failed to fetch Globe events for Perspective: %s", exc)

        return []

    def _enrich_news_node(self, node: PerspectiveGraphNode, globe_events: list[dict]) -> None:
        if not globe_events:
            return

        label = str(node.data.get("label") or "").strip()
        description = str(node.data.get("description") or "").strip()
        query_text = f"{label} {description}".strip()
        if not query_text:
            return

        ranked = []
        for event in globe_events:
            score = _event_relevance_score(query_text, event)
            if score <= 0:
                continue
            ranked.append((score, event))

        ranked.sort(key=lambda item: item[0], reverse=True)
        selected_events = [event for _, event in ranked[:3]]
        if not selected_events:
            return

        reports: list[dict] = []
        event_summaries: list[str] = []

        for event in selected_events:
            event_title = str(event.get("title") or "Global event").strip()
            summary = str(event.get("summary") or "").strip()
            implications = [str(item).strip() for item in (event.get("strategic_implications") or []) if str(item).strip()]
            event_summaries.append(
                f"{event_title}: {summary}" + (f" Implications: {'; '.join(implications[:3])}." if implications else "")
            )

            for source in _normalize_news_sources(event.get("news_sources") or []):
                reports.append(
                    {
                        "event_id": str(event.get("id") or "").strip(),
                        "event_title": event_title,
                        "title": source.get("title"),
                        "description": source.get("description"),
                        "source_name": source.get("source_name"),
                        "link": source.get("link"),
                        "pub_date": source.get("pub_date"),
                    }
                )

        if reports:
            deduped_reports: list[dict] = []
            seen_keys: set[str] = set()
            for report in reports:
                key = f"{report.get('title','')}|{report.get('link','')}"
                if key in seen_keys:
                    continue
                seen_keys.add(key)
                deduped_reports.append(report)
            reports = deduped_reports[:12]

        if event_summaries:
            enrichment = " ".join(event_summaries[:2]).strip()
            if description:
                node.data["description"] = f"{description} | Globe: {enrichment}"[:1200]
            else:
                node.data["description"] = f"Globe: {enrichment}"[:1200]

        node.data["globe_reports"] = reports
        node.data["globe_context_is_mock"] = any(_source_labels(event)["is_mock"] for event in selected_events)
        node.data["globe_events"] = [
            {
                "event_id": str(event.get("id") or "").strip(),
                "title": str(event.get("title") or "").strip(),
                "summary": str(event.get("summary") or "").strip(),
                "risk_level": str(event.get("risk_level") or "").strip(),
                "impact_score": event.get("impact_score"),
                **_source_labels(event),
                "strategic_implications": [
                    str(item).strip()
                    for item in (event.get("strategic_implications") or [])
                    if str(item).strip()
                ],
            }
            for event in selected_events
        ]


def _unique_nodes(nodes: list[PerspectiveGraphNode]) -> list[PerspectiveGraphNode]:
    out: list[PerspectiveGraphNode] = []
    seen: set[str] = set()
    for n in nodes:
        if n.id in seen:
            continue
        seen.add(n.id)
        out.append(n)
    return out


def _estimate_disagreement(personas: list[PerspectiveGraphNode], persona_map: dict) -> float:
    if len(personas) < 2:
        return 0.0

    distances: list[float] = []
    for left, right in combinations(personas, 2):
        lt = _extract_traits(left, persona_map)
        rt = _extract_traits(right, persona_map)

        set_l = set(lt)
        set_r = set(rt)
        union_size = max(len(set_l | set_r), 1)
        overlap = len(set_l & set_r)
        trait_distance = 1.0 - (overlap / union_size)

        orientation_distance = min(abs(_orientation_score(lt) - _orientation_score(rt)) / 8.0, 1.0)
        distances.append((trait_distance * 0.65) + (orientation_distance * 0.35))

    return sum(distances) / len(distances)


def _extract_traits(node: PerspectiveGraphNode, persona_map: dict) -> list[str]:
    raw_traits = node.data.get("traits") or []
    if isinstance(raw_traits, str):
        raw_traits = [t.strip() for t in raw_traits.split(",") if t.strip()]

    traits = [str(t).strip().lower() for t in raw_traits if str(t).strip()]
    name = str(node.data.get("name") or "").strip()
    mapped = persona_map.get(name)
    if mapped:
        traits.extend([str(t).strip().lower() for t in mapped.traits])
    return list(dict.fromkeys(traits))


def _orientation_score(traits: list[str]) -> float:
    score = 0.0
    joined = " ".join(traits)

    positive_markers = [
        "institutional",
        "regulatory",
        "global",
        "collective",
        "social stability",
        "accountability",
        "equity",
    ]
    negative_markers = [
        "nationalist",
        "anti-establishment",
        "skeptical",
        "limited government",
        "market",
        "sovereignty",
        "traditional",
    ]

    for marker in positive_markers:
        if marker in joined:
            score += 1.0
    for marker in negative_markers:
        if marker in joined:
            score -= 1.0

    return score


def _load_prompt_personas() -> list[dict]:
    prompts_file = Path(__file__).resolve().parent.parent / "prompts" / "persona_prompts.json"
    if not prompts_file.exists():
        return []

    try:
        data = json.loads(prompts_file.read_text(encoding="utf-8"))
    except Exception:
        logger.warning("Failed to parse persona prompt file: %s", prompts_file)
        return []

    if not isinstance(data, list):
        return []

    personas: list[dict] = []
    for item in data:
        if not isinstance(item, dict):
            continue
        subreddit = str(item.get("subreddit") or "").strip()
        persona_prompt = str(item.get("persona_prompt") or "").strip()
        if not subreddit or not persona_prompt:
            continue
        personas.append(
            {
                "name": subreddit,
                "type": "community",
                "traits": [],
                "style": "subreddit persona prompt",
                "bias": "",
                "prompt_key": "subreddit_persona",
                "subreddit": subreddit,
                "persona_prompt": persona_prompt,
            }
        )

    return personas


def _normalize_news_sources(news_sources: list[dict]) -> list[dict]:
    normalized: list[dict] = []
    for source in news_sources:
        if not isinstance(source, dict):
            continue
        title = str(source.get("title") or "").strip()
        if not title:
            continue
        normalized.append(
            {
                "title": title,
                "description": str(
                    source.get("description")
                    or source.get("summary")
                    or source.get("snippet")
                    or ""
                ).strip(),
                "source_name": str(source.get("source_name") or source.get("source") or "Unknown").strip(),
                "link": str(source.get("link") or source.get("url") or "").strip(),
                "pub_date": str(source.get("pub_date") or source.get("published_at") or "").strip(),
            }
        )
    return normalized


def _build_presets_from_events(events: list[dict], limit: int) -> list[dict]:
    presets: list[dict] = []
    for event in events[:limit]:
        sources = _normalize_news_sources(event.get("news_sources") or [])
        implications = [str(item).strip() for item in (event.get("strategic_implications") or []) if str(item).strip()]
        summary = str(event.get("summary") or "").strip()

        description_parts = []
        if summary:
            description_parts.append(summary)
        if implications:
            description_parts.append(f"Implications: {'; '.join(implications[:3])}")

        label = str(event.get("title") or "Global Event").strip()
        if not label:
            continue

        presets.append(
            {
                "label": label,
                "description": " | ".join(description_parts) if description_parts else "No summary available.",
                "event_id": str(event.get("id") or "").strip(),
                "risk_level": str(event.get("risk_level") or "").strip(),
                "impact_score": event.get("impact_score"),
                "strategic_implications": implications,
                "reports": sources,
                **_source_labels(event),
            }
        )
    return presets


def _load_cached_news_presets(limit: int = 30, cache_path: Path | None = None) -> list[dict]:
    if cache_path is None:
        data_dir = Path(os.getenv("DATA_PATH", str(Path(__file__).resolve().parents[3] / "data")))
        cache_path = data_dir / "ai_cache.json"
    if not cache_path.exists():
        return []

    try:
        cache_payload = json.loads(cache_path.read_text(encoding="utf-8"))
    except Exception:
        logger.warning("Failed to parse cached Globe headlines from %s", cache_path)
        return []

    if not isinstance(cache_payload, dict):
        return []

    presets: list[dict] = []

    for value in cache_payload.values():
        if not isinstance(value, dict):
            continue

        event_id = ""
        event_title = ""
        event_summary = ""

        if isinstance(value.get("aggregated_context"), dict):
            event_ctx = value.get("aggregated_context") or {}
            event = event_ctx.get("event") or {}
            event_id = str(event.get("event_id") or "").strip()
            event_title = str(event.get("title") or "").strip()
            event_summary = str(event.get("summary") or "").strip()

        cache_labels = _source_labels({**value, "event_id": value.get("event_id") or event_id})
        if cache_labels["data_source"] == "unknown":
            cache_labels["data_source"] = "cached_analysis"
        articles = []
        if isinstance(value.get("news_context"), dict):
            articles = value.get("news_context", {}).get("articles") or []
        elif isinstance(value.get("articles_used"), list):
            articles = value.get("articles_used") or []

        normalized_articles = _normalize_news_sources(articles if isinstance(articles, list) else [])
        for article in normalized_articles:
            title = str(article.get("title") or "").strip()
            if not title:
                continue

            description_parts = []
            if article.get("description"):
                description_parts.append(str(article.get("description")))
            if event_title:
                description_parts.append(f"Context: {event_title}")
            elif event_summary:
                description_parts.append(f"Context: {event_summary}")

            presets.append(
                {
                    "label": title,
                    "description": " | ".join(description_parts)[:1200],
                    "event_id": event_id,
                    "risk_level": "",
                    "impact_score": None,
                    "strategic_implications": [],
                    "reports": [article],
                    **cache_labels,
                }
            )

            if len(presets) >= limit:
                return presets

    return presets


def _event_relevance_score(query_text: str, event: dict) -> float:
    query_tokens = _tokenize(query_text)
    if not query_tokens:
        return 0.0

    event_parts = [
        str(event.get("title") or ""),
        str(event.get("summary") or ""),
        " ".join(str(item) for item in (event.get("strategic_implications") or [])),
    ]

    for source in _normalize_news_sources(event.get("news_sources") or [])[:8]:
        event_parts.append(source.get("title") or "")
        event_parts.append(source.get("description") or "")

    event_tokens = _tokenize(" ".join(event_parts))
    if not event_tokens:
        return 0.0

    overlap = len(query_tokens & event_tokens)
    if overlap == 0:
        return 0.0

    return overlap / max(len(query_tokens), 1)


def _tokenize(text: str) -> set[str]:
    raw_tokens = re.findall(r"[a-z0-9]+", text.lower())
    stop_words = {
        "the",
        "and",
        "for",
        "with",
        "that",
        "this",
        "from",
        "into",
        "about",
        "news",
        "event",
        "report",
    }
    return {token for token in raw_tokens if len(token) > 2 and token not in stop_words}


def _build_persona_reactions(
    personas: list[PerspectiveGraphNode],
    news_node: PerspectiveGraphNode,
    mode: str,
    persona_map: dict,
) -> list[dict]:
    news_title = str(news_node.data.get("label") or "this event").strip()
    news_summary = str(news_node.data.get("description") or "").strip()
    reports = news_node.data.get("globe_reports") or []

    def react(persona: PerspectiveGraphNode) -> dict:
        persona_name = str(persona.data.get("label") or persona.data.get("name") or persona.id).strip()
        reaction, generation, model, fallback_reason = _generate_persona_reaction_with_source(
            persona_name=persona_name,
            persona_traits=_extract_traits(persona, persona_map),
            persona_prompt=str(persona.data.get("description") or persona.data.get("persona_prompt") or "").strip(),
            mode=mode,
            news_title=news_title,
            news_summary=news_summary,
            reports=reports,
        )
        item = {
            "personaId": persona.id,
            "persona": persona_name,
            "mode": mode,
            "reaction": reaction,
            "generation": generation,
            "simulated": True,
        }
        if model:
            item["model"] = model
        if fallback_reason:
            item["fallback_reason"] = fallback_reason
        return item

    if len(personas) < 2:
        return [react(persona) for persona in personas]
    # One slow reply should not delay the others. Each task runs in a copy of the
    # request context, so all of them still draw on the same provider-call budget.
    with ThreadPoolExecutor(max_workers=4) as pool:
        tasks = [pool.submit(copy_context().run, react, persona) for persona in personas]
        return [task.result() for task in tasks]


def _generate_persona_reaction_via_llm(
    persona_name: str,
    persona_traits: list[str],
    persona_prompt: str,
    mode: str,
    news_title: str,
    news_summary: str,
    reports: list[dict],
) -> str:
    text, _generation, _model, _reason = _generate_persona_reaction_with_source(
        persona_name=persona_name,
        persona_traits=persona_traits,
        persona_prompt=persona_prompt,
        mode=mode,
        news_title=news_title,
        news_summary=news_summary,
        reports=reports,
    )
    return text


def _generate_persona_reaction_with_source(
    persona_name: str,
    persona_traits: list[str],
    persona_prompt: str,
    mode: str,
    news_title: str,
    news_summary: str,
    reports: list[dict],
) -> tuple[str, str, str | None, str | None]:
    """Return (text, generation, model, fallback_reason).

    generation is "llm" when the LLM produced the text, otherwise "fallback_template".
    model is set only for "llm"; fallback_reason is set only for "fallback_template".
    """
    config = _perspective_llm_config()

    trait_text = ", ".join(persona_traits[:8]) if persona_traits else "no explicit traits provided"
    report_lines = []
    for report in (reports or [])[:6]:
        if not isinstance(report, dict):
            continue
        title = str(report.get("title") or "").strip()
        source = str(report.get("source_name") or "Unknown source").strip()
        desc = str(report.get("description") or "").strip()
        if not title:
            continue
        line = f"- [{source}] {title}"
        if desc:
            line += f" :: {desc[:220]}"
        report_lines.append(line)

    report_block = "\n".join(report_lines) if report_lines else "- No supporting articles were available in cache."

    mode_instruction = {
        "analysis": "I am giving my solo analysis.",
        "discussion": "I am participating in a discussion and trying to persuade constructively.",
        "debate": "I am in a direct debate and I am aggressively defending my interpretation.",
    }.get(mode, "I am analyzing this event.")

    prompt = f"""You are roleplaying as this persona and MUST answer in first person (I, me, my).

Persona name: {persona_name}
Persona traits: {trait_text}
Persona profile prompt: {persona_prompt or 'N/A'}
Mode: {mode}

News headline:
{news_title}

News context summary:
{news_summary or 'N/A'}

Supporting articles:
{report_block}

Task:
Write a detailed persona reaction in first person that is specific, evidence-linked, and opinionated.

Formatting requirements:
1) Start with one sentence that clearly states my immediate reaction.
2) Then write 3 short paragraphs with concrete reasoning that references the headline and at least 2 supporting articles when available.
3) End with a bullet list titled 'What I would do next' with 3 actionable steps.
4) Keep it between 220 and 420 words.
5) Do NOT break character and do NOT use third person for myself.

Critical requirement:
Use first-person voice throughout (I, my, me)."""

    fallback_reason = "missing_key"
    if config.api_key:
        try:
            text = chat_completion_sync(
                [
                    {
                        "role": "system",
                        "content": "You produce high-fidelity first-person persona analysis grounded in provided evidence.",
                    },
                    {"role": "user", "content": prompt},
                ],
                config=config,
                max_tokens=900,
                temperature=0.35,
            )
            return text, GENERATION_LLM, config.model, None
        except LLMEmptyAnswer:
            fallback_reason = "empty"
        except Exception as exc:
            fallback_reason = "error"
            logger.warning("Persona reaction generation failed for %s: %s", persona_name, exc)

    persona_label = (persona_name or "").strip() or "this persona"
    lens_text = " ".join((persona_prompt or "").split())
    if len(lens_text) > 240:
        lens_text = lens_text[:240].rsplit(" ", 1)[0].rstrip(" ,;:.") + "..."
    lens_sentence = f"The lens I was given is: {lens_text}. " if lens_text else ""

    fallback_intro = {
        "analysis": "My immediate reaction is cautious but focused: I think this event has deeper second-order effects than the headline alone suggests.",
        "discussion": "My immediate reaction is to engage constructively: I think we can align on facts while still disagreeing on priorities.",
        "debate": "My immediate reaction is blunt: I strongly disagree with the dominant framing and I think it ignores critical risks.",
    }.get(mode, "My immediate reaction is that this headline demands closer scrutiny before anyone jumps to conclusions.")
    fallback_intro = f"As {persona_label}, {fallback_intro[0].lower()}{fallback_intro[1:]}"

    source_text = "; ".join(
        [f"{str(r.get('source_name') or 'source')}: {str(r.get('title') or '')}" for r in (reports or [])[:3] if isinstance(r, dict)]
    ) or "no high-confidence supporting sources"

    fallback_text = (
        f"{fallback_intro}\n\n"
        f"I am reading '{news_title}' through my own lens shaped by {trait_text}. {lens_sentence}My first priority is to test whether the claim is structurally credible, who benefits from this framing, and where the hidden costs will land. "
        f"I do not treat headlines as neutral: I look for strategic intent, missing context, and signs of narrative amplification.\n\n"
        f"From the available reporting, I anchor my interpretation on {source_text}. I weigh this against the event summary ({news_summary or 'limited summary available'}) and ask whether the evidence supports escalation, de-escalation, or uncertainty. "
        f"If evidence is mixed, I explicitly downgrade confidence and avoid pretending certainty.\n\n"
        f"In practical terms, my position is that this situation should be treated as dynamic, not static. I would keep updating my view as new verified details emerge, and I would separate emotional reaction from operational judgment so my conclusions remain defensible.\n\n"
        "What I would do next\n"
        "- I would track at least three independent sources and note where their claims converge or diverge.\n"
        "- I would identify the highest-impact risk pathway and define one trigger that would force me to revise my position.\n"
        "- I would communicate my stance with explicit confidence levels so decisions are calibrated to uncertainty."
    )
    return fallback_text, GENERATION_FALLBACK, None, fallback_reason


def _summarize_generation(reactions: list[dict]) -> dict:
    llm_count = sum(1 for r in reactions if r.get("generation") == GENERATION_LLM)
    models = sorted({str(r["model"]) for r in reactions if r.get("generation") == GENERATION_LLM and r.get("model")})
    return {
        "reactions": {
            GENERATION_LLM: llm_count,
            GENERATION_FALLBACK: len(reactions) - llm_count,
        },
        "rounds": GENERATION_TEMPLATE,
        "model": ", ".join(models) if models else None,
    }


def _perspective_llm_config():
    return llm_config(
        "PERSPECTIVE_LLM_MODEL", "PERSPECTIVE_GROQ_MODEL", groq_default="openai/gpt-oss-120b",
        key_env="PERSPECTIVE_LLM_API_KEY", base_env="PERSPECTIVE_LLM_BASE_URL",
    )


# Longer exchanges would outlast the request timeout, so they use the template instead.
MAX_LLM_TURNS = 24


def _write_rounds_via_llm(
    personas: list[PerspectiveGraphNode],
    news_node: PerspectiveGraphNode,
    mode: str,
    reactions: list[dict],
    round_count: int,
) -> dict | None:
    """Have the model write the exchange as {"summary", "rounds"}, or None to use the template."""
    names = [str(p.data.get("label") or p.data.get("name") or p.id).strip() for p in personas]
    config = _perspective_llm_config()
    if (
        not config.api_key
        or len(names) * round_count > MAX_LLM_TURNS
        or len(set(names)) != len(names)
        # If the model could not voice every persona, do not invent positions for them here.
        or any(item.get("generation") != GENERATION_LLM for item in reactions)
    ):
        return None

    positions = "\n\n".join(f"{item['persona']}:\n{item['reaction'][:1200]}" for item in reactions)
    tone = (
        "a sharp debate: each turn must rebut a specific point another speaker made"
        if mode == "debate"
        else "a constructive discussion: each turn must build on or question a specific point another speaker made"
    )
    prompt = f"""Write {tone}.

News headline: {news_node.data.get("label") or "this event"}
Speakers, in speaking order: {json.dumps(names)}

Opening positions already stated:
{positions}

Write exactly {round_count} round(s). In every round each speaker speaks once, in the order given,
in first person, in 35 to 70 words. Move the argument forward each round and do not repeat the opening positions.
Use only facts found in the headline and positions above.

Return only JSON:
{{"summary": "one sentence on where they disagree or agree",
 "rounds": [{{"summary": "one sentence on what this round changed",
   "turns": [{{"persona": "speaker name exactly as given", "text": "what they say"}}]}}]}}"""
    try:
        raw = chat_completion_sync(
            [
                {"role": "system", "content": "You write grounded multi-speaker exchanges and answer in JSON only."},
                {"role": "user", "content": prompt},
            ],
            config=config,
            max_tokens=400 + 160 * len(names) * round_count,
            temperature=0.5,
            json_object=True,
        )
        written = json.loads(raw[raw.index("{"):raw.rindex("}") + 1])
        rounds = []
        for index, item in enumerate(written["rounds"], start=1):
            turns = [
                {
                    "persona": str(turn["persona"]).strip(),
                    "text": str(turn["text"]).strip(),
                    "generation": GENERATION_LLM,
                    "model": config.model,
                    "simulated": True,
                }
                for turn in item["turns"]
            ]
            if [turn["persona"] for turn in turns] != names or not all(turn["text"] for turn in turns):
                raise ValueError("speakers do not match the board")
            rounds.append({
                "round": index,
                "title": f"Round {index}",
                "summary": str(item.get("summary") or "").strip(),
                "turns": turns,
                "generation": GENERATION_LLM,
                "model": config.model,
                "simulated": True,
            })
        if len(rounds) != round_count:
            raise ValueError("wrong number of rounds")
        return {"summary": str(written.get("summary") or "").strip(), "rounds": rounds}
    except Exception as exc:
        logger.warning("Written %s rounds unavailable, using the template: %s", mode, exc)
        return None


def _build_connected_rounds(
    personas: list[PerspectiveGraphNode],
    mode: str,
    reactions: list[dict],
    round_count: int,
    persona_map: dict,
) -> list[dict]:
    safe_rounds = max(1, min(int(round_count or 1), 20))
    base_reaction_map = {
        str(item.get("persona") or ""): str(item.get("reaction") or "")
        for item in reactions
    }

    opposite_map = _build_opposite_persona_map(personas, persona_map)

    rounds: list[dict] = []
    prev_round_summary = "Initial positions are being established."

    for round_index in range(1, safe_rounds + 1):
        turns = []
        for persona in personas:
            persona_name = str(persona.data.get("label") or persona.data.get("name") or persona.id)
            base = base_reaction_map.get(persona_name, "")
            short_base = base[:420].strip()
            target_name = opposite_map.get(persona_name, persona_name)
            target_base = base_reaction_map.get(target_name, short_base)[:320].strip()

            if round_index == 1:
                question = (
                    f"Given the headline context, how do you justify your position when I see these risks differently?"
                )
                answer = (
                    f"From {target_name}'s side, the response is that their framework prioritizes: {target_base or 'risk control and evidence-based sequencing.'}"
                )
            else:
                connective = (
                    "Building on the previous round"
                    if mode == "discussion"
                    else "Responding directly to the previous round"
                )
                question = (
                    f"{connective}, my counter-question to {target_name} is: how do you address the unresolved tension from prior summary -> {prev_round_summary}?"
                )
                answer = (
                    f"{target_name} answers by refining their claim: {target_base or 'they accept partial uncertainty but defend their priority ordering.'}"
                )

            turn_text = (
                f"My position update: {short_base} "
                f"Counter-question to {target_name}: {question} "
                f"Answer from {target_name}: {answer}"
            )

            turns.append(
                {
                    "persona": persona_name,
                    "target": target_name,
                    "question": question,
                    "answer": answer,
                    "text": turn_text,
                    "generation": GENERATION_TEMPLATE,
                    "simulated": True,
                }
            )

        round_summary = _summarize_round(turns, mode, round_index)
        rounds.append(
            {
                "round": round_index,
                "title": f"Round {round_index}",
                "summary": round_summary,
                "turns": turns,
                "generation": GENERATION_TEMPLATE,
                "simulated": True,
            }
        )
        prev_round_summary = round_summary

    return rounds


def _build_opposite_persona_map(personas: list[PerspectiveGraphNode], persona_map: dict) -> dict[str, str]:
    names = [str(p.data.get("label") or p.data.get("name") or p.id) for p in personas]
    if len(personas) <= 1:
        return {name: name for name in names}

    traits_by_name = {
        str(p.data.get("label") or p.data.get("name") or p.id): _extract_traits(p, persona_map)
        for p in personas
    }
    orient_by_name = {name: _orientation_score(traits_by_name.get(name, [])) for name in names}

    opposite_map: dict[str, str] = {}
    for name in names:
        farthest = None
        farthest_dist = -1.0
        for other in names:
            if other == name:
                continue
            dist = abs(orient_by_name.get(name, 0.0) - orient_by_name.get(other, 0.0))
            if dist > farthest_dist:
                farthest_dist = dist
                farthest = other
        opposite_map[name] = farthest or name

    return opposite_map


def _summarize_round(turns: list[dict], mode: str, round_index: int) -> str:
    persona_names = [str(turn.get("persona") or "") for turn in turns if turn.get("persona")]
    people = ", ".join(persona_names[:4]) if persona_names else "participants"

    if mode == "debate":
        return f"Round {round_index} intensified disagreements between {people}, with sharper challenges on assumptions and risk framing."
    if mode == "discussion":
        return f"Round {round_index} advanced a connected discussion among {people}, clarifying trade-offs and partial common ground."
    return f"Round {round_index} captured structured analysis updates from {people}."
