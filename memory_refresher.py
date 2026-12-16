#!/usr/bin/env python3
"""Session Memory Refresher for atlas-4d agent sessions."""

from __future__ import annotations

import argparse
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import tempfile
import time
from typing import Callable

from live_delta import LiveDeltaCollector
from wisdom_library import (
    DEFAULT_GRAPH_PATH,
    LensError,
    LensRotator,
    SessionTranscriptReader,
    _clean_text,
)

DEFAULT_CACHE_DIR = Path(__file__).resolve().parent / "out" / "syntheses" / "refresher-cache"
VALID_MODES = ("fast", "deep")
VALID_AGENTS = ("hermes", "devin", "claude", "aside")

_OPEN_LOOP_RE = re.compile(
    r"(?:\?\s*$|\b(?:todo|fixme|next|blocked|blocker|pending|remaining|need to|needs to|waiting on|failed|error|traceback)\b)",
    re.IGNORECASE,
)
_DECISION_RE = re.compile(
    r"\b(?:decided|decision|implemented|created|added|fixed|updated|configured|verified|passed|merged|committed|built|wired|installed)\b",
    re.IGNORECASE,
)
_ERROR_RE = re.compile(
    r"(?:\b(?:error|exception|traceback|failed|failure|permission denied|timed out)\b)",
    re.IGNORECASE,
)


def _split_sentences(text: str) -> list[str]:
    parts = re.split(r"(?<=[.!?])\s+|\n+", text.strip())
    return [_clean_text(part, 240) for part in parts if _clean_text(part, 240)]


def _default_resume_cmd(session_id: str, agent: str, cwd: str = "") -> str:
    raw_id = session_id.split(":", 1)[1] if ":" in session_id else session_id
    if agent == "hermes":
        return f"hermes --resume {raw_id}"
    if agent == "devin":
        return f"devin --resume {raw_id}"
    if agent == "claude":
        if cwd:
            return f"cd {cwd} && claude --resume {raw_id}"
        return f"claude --resume {raw_id}"
    if agent == "aside":
        return f"aside session {raw_id}"
    return f"{agent} --resume {raw_id}"


@dataclass(frozen=True)
class SessionRecord:
    """Normalized metadata for a session from local-graph.json or live delta."""

    session_id: str
    agent: str
    title: str
    project: str
    cwd: str
    start: float
    end: float
    resume_cmd: str
    turn_count: int


class RefresherCache:
    """Disk-backed SHA-256 cache for session memory briefs."""

    def __init__(self, cache_dir: Path = DEFAULT_CACHE_DIR):
        self.cache_dir = Path(cache_dir)

    @staticmethod
    def build_key(session_id: str, end_timestamp: float, mode: str) -> str:
        raw = f"{session_id}\0{round(float(end_timestamp), 3):.3f}\0{mode}"
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()

    def _entry_path(self, key: str) -> Path:
        if not re.fullmatch(r"[0-9a-f]{64}", key):
            raise ValueError(f"invalid cache key: {key}")
        return self.cache_dir / f"{key}.json"

    def get(self, session_id: str, end_timestamp: float, mode: str) -> dict[str, object] | None:
        key = self.build_key(session_id, end_timestamp, mode)
        path = self._entry_path(key)
        if not path.is_file():
            return None
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        if not isinstance(payload, dict):
            return None
        if payload.get("session_id") != session_id or payload.get("mode_used") != mode:
            return None
        return payload

    def put(self, session_id: str, end_timestamp: float, mode: str, brief: dict[str, object]) -> Path:
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        key = self.build_key(session_id, end_timestamp, mode)
        target = self._entry_path(key)
        fd, tmp_name = tempfile.mkstemp(prefix=f".{key[:12]}-", suffix=".tmp", dir=str(self.cache_dir))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(brief, handle, ensure_ascii=False, indent=2)
                handle.write("\n")
            os.replace(tmp_name, target)
        except Exception:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise
        return target


class SessionMetadataResolver:
    """Resolves session metadata and search queries against local-graph.json and live delta."""

    def __init__(
        self,
        graph_path: Path = DEFAULT_GRAPH_PATH,
        delta_collector: LiveDeltaCollector | None = None,
    ):
        self.graph_path = Path(graph_path)
        self.delta_collector = delta_collector

    def _load_graph_nodes(self) -> dict[str, dict[str, object]]:
        try:
            graph = json.loads(self.graph_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return {}
        nodes = {}
        for node in graph.get("nodes", []):
            if isinstance(node, dict) and node.get("id"):
                nodes[str(node["id"])] = node
        return nodes

    def _live_sessions_by_id(self) -> dict[str, dict[str, object]]:
        if self.delta_collector is None:
            return {}
        try:
            payload = self.delta_collector.collect(since=0.0)
        except (OSError, sqlite3.Error, ValueError):
            return {}
        sessions = {}
        for item in payload.get("sessions", []):
            if isinstance(item, dict) and item.get("id"):
                sessions[str(item["id"])] = item
        return sessions

    def resolve_record(self, session_id: str, transcript: dict[str, object] | None = None) -> SessionRecord:
        agent = session_id.split(":", 1)[0] if ":" in session_id else "unknown"
        graph_node = self._load_graph_nodes().get(session_id) or {}
        live_node = self._live_sessions_by_id().get(session_id) or {}

        # Prefer live delta timestamps/size when newer than the static graph snapshot.
        graph_end = float(graph_node.get("end") or 0.0)
        live_end = float(live_node.get("end") or 0.0)
        primary = live_node if live_end > graph_end else (graph_node or live_node)

        title = _clean_text(
            primary.get("title")
            or graph_node.get("title")
            or (transcript or {}).get("title")
            or f"{agent} session",
            180,
        )
        project = _clean_text(
            primary.get("project") or graph_node.get("project") or "unknown",
            96,
        )
        cwd = str(graph_node.get("cwd") or "").strip()
        start = float(primary.get("start") or graph_node.get("start") or 0.0)
        end = max(graph_end, live_end)
        resume_cmd = str(
            graph_node.get("resume_cmd") or _default_resume_cmd(session_id, agent, cwd=cwd)
        ).strip()
        excerpts = (transcript or {}).get("excerpts") or []
        turn_count = int(primary.get("size") or graph_node.get("size") or len(excerpts))

        return SessionRecord(
            session_id=session_id,
            agent=agent,
            title=title,
            project=project,
            cwd=cwd,
            start=start,
            end=end,
            resume_cmd=resume_cmd,
            turn_count=turn_count,
        )

    def resolve_query(self, query_or_id: str) -> str:
        cleaned = (query_or_id or "").strip()
        if not cleaned:
            raise ValueError("session_id or search query must be non-empty")

        nodes = self._load_graph_nodes()
        if cleaned in nodes:
            return cleaned

        if ":" in cleaned and cleaned.split(":", 1)[0] in VALID_AGENTS:
            live = self._live_sessions_by_id()
            if cleaned in live:
                return cleaned
            return cleaned

        terms = [term for term in cleaned.lower().split() if term]
        best_match: tuple[int, float, str] | None = None
        for node_id, node in nodes.items():
            title = str(node.get("title") or "")
            project = str(node.get("project") or "")
            haystack = f"{node_id} {title} {project}".lower()
            score = 0
            if cleaned.lower() in haystack:
                score += 12
            for term in terms:
                if term in haystack:
                    score += 3
            if score > 0:
                candidate = (score, float(node.get("end") or 0.0), node_id)
                if best_match is None or candidate > best_match:
                    best_match = candidate

        if best_match is None:
            raise ValueError(f"no session matched query: {query_or_id}")
        return best_match[2]


class FastTranscriptAnalyzer:
    """Deterministic (<50ms, zero-LLM) extractor for session memory briefs."""

    def analyze(
        self,
        record: SessionRecord,
        transcript: dict[str, object],
        now_ts: float,
    ) -> dict[str, object]:
        excerpts = [
            item for item in (transcript.get("excerpts") or [])
            if isinstance(item, dict) and str(item.get("text") or "").strip()
        ]

        goal = self._extract_goal(excerpts, record.title)
        where_stopped = self._extract_where_stopped(excerpts, record.title)
        decisions_locked = self._extract_decisions(excerpts)
        open_loops = self._extract_open_loops(excerpts)
        next_move = self._build_next_move(open_loops, record.resume_cmd)

        span_seconds = max(0.0, record.end - record.start) if record.end and record.start else 0.0
        age_days = round(max(0.0, (now_ts - record.end) / 86400.0), 2) if record.end > 0 else 0.0
        citations = [str(item.get("excerpt_id")) for item in excerpts if item.get("excerpt_id")]

        return {
            "goal": goal,
            "where_stopped": where_stopped,
            "last_stopped": where_stopped,
            "decisions_locked": decisions_locked,
            "open_or_blocked": open_loops,
            "open_loops": open_loops,
            "next_move": next_move,
            "citations": citations[:6],
            "transcript_stats": {
                "turn_count": record.turn_count or len(excerpts),
                "excerpt_count": len(excerpts),
                "excerpt_chars": int(transcript.get("excerpt_chars") or 0),
                "span_seconds": round(span_seconds, 2),
                "age_days": age_days,
                "truncated": bool(transcript.get("truncated")),
            },
            "age_days": age_days,
        }

    @staticmethod
    def _extract_goal(excerpts: list[dict[str, object]], fallback_title: str) -> str:
        for item in excerpts:
            if str(item.get("role")) == "user":
                text = _clean_text(item.get("text"), 240)
                if text:
                    return text
        if excerpts:
            return _clean_text(excerpts[0].get("text"), 240)
        return fallback_title or "No user goal captured."

    @staticmethod
    def _extract_where_stopped(excerpts: list[dict[str, object]], fallback_title: str) -> str:
        if not excerpts:
            return f"No transcript excerpts found for {fallback_title}."
        latest = excerpts[-1]
        latest_text = _clean_text(latest.get("text"), 260)
        for item in reversed(excerpts[-2:]):
            text = _clean_text(item.get("text"), 260)
            if _ERROR_RE.search(text):
                role = str(item.get("role") or "assistant")
                return f"[{role}] {text}"
        role = str(latest.get("role") or "assistant")
        return f"[{role}] {latest_text}"

    @staticmethod
    def _extract_decisions(excerpts: list[dict[str, object]]) -> list[str]:
        found: list[str] = []
        seen: set[str] = set()
        for item in excerpts:
            if str(item.get("role")) != "assistant":
                continue
            for sentence in _split_sentences(str(item.get("text") or "")):
                if _DECISION_RE.search(sentence) and sentence not in seen:
                    seen.add(sentence)
                    found.append(sentence)
                    if len(found) >= 4:
                        return found
        return found

    @staticmethod
    def _extract_open_loops(excerpts: list[dict[str, object]]) -> list[str]:
        found: list[str] = []
        seen: set[str] = set()
        for item in reversed(excerpts[-3:]):
            for sentence in _split_sentences(str(item.get("text") or "")):
                if _OPEN_LOOP_RE.search(sentence) and sentence not in seen:
                    seen.add(sentence)
                    found.append(sentence)
                    if len(found) >= 4:
                        return found
        return found

    @staticmethod
    def _build_next_move(open_loops: list[str], resume_cmd: str) -> str:
        if open_loops:
            return f"Resolve: {open_loops[0]} | Resume: {resume_cmd}"
        return f"Resume session with: {resume_cmd}"


class DeepTranscriptSynthesizer:
    """LLM-grounded synthesizer using LensRotator from wisdom_library."""

    def __init__(self, lens_provider: Callable[[], LensRotator]):
        self._lens_provider = lens_provider

    def synthesize(
        self,
        record: SessionRecord,
        transcript: dict[str, object],
        fast_result: dict[str, object],
    ) -> dict[str, object]:
        excerpts = [
            item for item in (transcript.get("excerpts") or [])
            if isinstance(item, dict) and str(item.get("text") or "").strip()
        ]
        if not excerpts:
            raise LensError("no transcript excerpts available for deep synthesis")

        valid_ids = {str(item.get("excerpt_id")) for item in excerpts if item.get("excerpt_id")}
        prompt = self._build_prompt(record, excerpts)
        lens = self._lens_provider()
        raw = lens._complete(prompt, max_tokens=1400, temperature=0.2)
        parsed = LensRotator._extract_json(raw)
        if not isinstance(parsed, dict):
            raise LensError("deep synthesis output was not a JSON object")

        goal = _clean_text(parsed.get("goal") or fast_result["goal"], 280)
        where_stopped = _clean_text(parsed.get("where_stopped") or fast_result["where_stopped"], 320)
        decisions_locked = self._normalize_list(parsed.get("decisions_locked"), limit=5)
        open_or_blocked = self._normalize_list(parsed.get("open_or_blocked"), limit=5)
        next_move = _clean_text(parsed.get("next_move") or fast_result["next_move"], 280)

        raw_citations = self._normalize_list(parsed.get("citations"), limit=8)
        citations = [cid for cid in raw_citations if cid in valid_ids]
        if not citations:
            citations = list(fast_result.get("citations") or [])

        return {
            "goal": goal,
            "where_stopped": where_stopped,
            "last_stopped": where_stopped,
            "decisions_locked": decisions_locked,
            "open_or_blocked": open_or_blocked,
            "open_loops": open_or_blocked,
            "next_move": next_move,
            "citations": citations,
            "transcript_stats": fast_result["transcript_stats"],
            "age_days": fast_result["age_days"],
        }

    @staticmethod
    def _normalize_list(value: object, limit: int = 5) -> list[str]:
        if not isinstance(value, list):
            return []
        items: list[str] = []
        for entry in value:
            cleaned = _clean_text(entry, 240)
            if cleaned:
                items.append(cleaned)
            if len(items) >= limit:
                break
        return items

    @staticmethod
    def _build_prompt(record: SessionRecord, excerpts: list[dict[str, object]]) -> str:
        lines = [
            "You are summarizing an agent coding/work session so the user can resume it immediately.",
            "Return ONLY valid JSON with these exact keys:",
            '{"goal": string, "where_stopped": string, "decisions_locked": [string], "open_or_blocked": [string], "next_move": string, "citations": [excerpt_id]}',
            "Rules:",
            "- Ground every claim strictly in the provided excerpts.",
            "- Keep each field concise, concrete, and actionable.",
            "- citations must be excerpt_id strings from the excerpts below.",
            "",
            f"Session: {record.session_id} | Agent: {record.agent} | Project: {record.project} | Title: {record.title}",
            f"Resume command: {record.resume_cmd}",
            "",
            "Excerpts:",
        ]
        for item in excerpts:
            lines.append(f"[{item['excerpt_id']}] ({item['role']}): {item['text']}")
        return "\n".join(lines)


class SessionMemoryRefresher:
    """Produces cached, read-only fast or LLM-synthesized memory briefs for any session."""

    def __init__(
        self,
        reader: SessionTranscriptReader | None = None,
        graph_path: Path = DEFAULT_GRAPH_PATH,
        cache_dir: Path = DEFAULT_CACHE_DIR,
        delta_collector: LiveDeltaCollector | None = None,
        lens: LensRotator | None = None,
        lens_provider: Callable[[], LensRotator] | None = None,
    ):
        self.reader = reader or SessionTranscriptReader(graph_path=graph_path)
        self.graph_path = Path(graph_path)
        self.cache = RefresherCache(cache_dir=cache_dir)
        self.resolver = SessionMetadataResolver(
            graph_path=self.graph_path,
            delta_collector=delta_collector,
        )
        self.fast_analyzer = FastTranscriptAnalyzer()
        self._lens = lens
        self._lens_provider = lens_provider or self._default_lens_provider
        self.deep_synthesizer = DeepTranscriptSynthesizer(self._lens_provider)

    def _default_lens_provider(self) -> LensRotator:
        if self._lens is None:
            self._lens = LensRotator()
        return self._lens

    def resolve_session_id(self, query_or_id: str) -> str:
        return self.resolver.resolve_query(query_or_id)

    def refresh(
        self,
        session_id: str,
        mode: str = "deep",
        now_ts: float | None = None,
    ) -> dict[str, object]:
        cleaned_id = (session_id or "").strip()
        if not cleaned_id:
            raise ValueError("session_id must be a non-empty string")
        if mode not in VALID_MODES:
            raise ValueError(f"mode must be one of {VALID_MODES}")

        now = float(now_ts if now_ts is not None else time.time())
        record_hint = self.resolver.resolve_record(cleaned_id)

        cached = self.cache.get(cleaned_id, record_hint.end, mode)
        if cached is not None:
            result = dict(cached)
            result["cached"] = True
            return result

        transcript = self.reader.read_session(cleaned_id)
        record = self.resolver.resolve_record(cleaned_id, transcript=transcript)

        # Re-check cache if end timestamp was only discovered via live delta / transcript.
        if record.end != record_hint.end:
            cached = self.cache.get(cleaned_id, record.end, mode)
            if cached is not None:
                result = dict(cached)
                result["cached"] = True
                return result

        fast_result = self.fast_analyzer.analyze(record, transcript, now_ts=now)
        mode_used = "fast"
        body = fast_result

        if mode == "deep":
            try:
                body = self.deep_synthesizer.synthesize(record, transcript, fast_result)
                mode_used = "deep"
            except LensError:
                mode_used = "fast"
                body = fast_result

        brief: dict[str, object] = {
            "session_id": record.session_id,
            "title": record.title,
            "agent": record.agent,
            "project": record.project,
            "start": round(record.start, 3),
            "end": round(record.end, 3),
            "age_days": body["age_days"],
            "mode_used": mode_used,
            "cached": False,
            "goal": body["goal"],
            "where_stopped": body["where_stopped"],
            "last_stopped": body["last_stopped"],
            "decisions_locked": body["decisions_locked"],
            "open_or_blocked": body["open_or_blocked"],
            "open_loops": body["open_loops"],
            "next_move": body["next_move"],
            "citations": body["citations"],
            "transcript_stats": body["transcript_stats"],
            "resume_cmd": record.resume_cmd,
            "resume_with_context": self._build_resume_with_context(record, body),
            "generated_at": round(now, 3),
        }

        self.cache.put(record.session_id, record.end, mode_used, brief)
        return brief

    @staticmethod
    def _build_resume_with_context(record: SessionRecord, body: dict[str, object]) -> str:
        open_items = body.get("open_or_blocked") or []
        open_text = "; ".join(str(x) for x in open_items) if open_items else "None"
        return (
            f"Session: {record.title} ({record.session_id})\n"
            f"Goal: {body['goal']}\n"
            f"Where stopped: {body['where_stopped']}\n"
            f"Open/blocked: {open_text}\n"
            f"Next move: {body['next_move']}\n"
            f"Resume: {record.resume_cmd}"
        )

    @staticmethod
    def format_terminal_brief(brief: dict[str, object]) -> str:
        stats = brief.get("transcript_stats") or {}
        decisions = brief.get("decisions_locked") or []
        open_items = brief.get("open_or_blocked") or []
        lines = [
            f"=== {brief.get('title')} ===",
            f"ID: {brief.get('session_id')} | Agent: {brief.get('agent')} | Project: {brief.get('project')}",
            f"Mode: {brief.get('mode_used')} | Cached: {brief.get('cached')} | Age: {brief.get('age_days')}d | Turns: {stats.get('turn_count', 0)}",
            "",
            f"Goal: {brief.get('goal')}",
            f"Where stopped: {brief.get('where_stopped')}",
            f"Decisions locked: {'; '.join(str(x) for x in decisions) if decisions else 'None'}",
            f"Open / blocked: {'; '.join(str(x) for x in open_items) if open_items else 'None'}",
            f"Next move: {brief.get('next_move')}",
            f"Resume cmd: {brief.get('resume_cmd')}",
        ]
        return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Refresh memory for an atlas-4d agent session.")
    parser.add_argument("query", nargs="+", help="Session ID (e.g. hermes:...) or search query")
    parser.add_argument("--fast", action="store_true", help="Use deterministic fast mode (no LLM)")
    parser.add_argument("--json", action="store_true", dest="as_json", help="Print raw JSON brief")
    args = parser.parse_args(argv)

    refresher = SessionMemoryRefresher(delta_collector=LiveDeltaCollector())
    query_text = " ".join(args.query)
    try:
        session_id = refresher.resolve_session_id(query_text)
        brief = refresher.refresh(session_id, mode="fast" if args.fast else "deep")
    except (ValueError, FileNotFoundError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    if args.as_json:
        print(json.dumps(brief, ensure_ascii=False, indent=2))
    else:
        print(refresher.format_terminal_brief(brief))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
