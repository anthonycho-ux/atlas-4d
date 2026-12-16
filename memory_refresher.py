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
import urllib.parse

from live_delta import LiveDeltaCollector
from wisdom_library import (
    DEFAULT_GRAPH_PATH,
    LensError,
    LensRotator,
    SessionTranscriptReader,
    _clean_text,
)

DEFAULT_CACHE_DIR = Path(__file__).resolve().parent / "out" / "syntheses" / "refresher-cache"
DEFAULT_MEDIA_ROOTS = (
    Path(__file__).resolve().parent / "out",
    Path.home() / ".gemini" / "antigravity" / "brain",
)
CACHE_VERSION = "v3"
VALID_MODES = ("fast", "deep")
VALID_AGENTS = ("hermes", "devin", "claude", "aside")
MAX_MEDIA_ITEMS = 2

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
_TENSION_RE = re.compile(
    r"(?:\b(?:error|exception|traceback|failed|failure|permission denied|timed out|timeout|blocked|blocker|conflict|mismatch|stuck|broken|unexpected|instead|however)\b)",
    re.IGNORECASE,
)
_XML_TAG_RE = re.compile(r"</?[A-Za-z_][A-Za-z0-9_.:-]*(?:\s+[^>]*)?/?>")
_LOG_PREFIX_RE = re.compile(r"(?:^|\s)\[(?:user|assistant|tool|system)\]\s*:?\s*", re.IGNORECASE)
_TRAILING_DIR_PATH_RE = re.compile(r"(?<![:\w])(?:~|\.{1,2})?(?:/[A-Za-z0-9._@-]+){3,}/(?=\s|$)")
_ABS_PATH_CLUTTER_RE = re.compile(r"(?<![:\w])(?:~|\.{1,2})?(?:/[A-Za-z0-9._@-]+){2,}/([A-Za-z0-9._@-]+)")
_REL_PATH_CLUTTER_RE = re.compile(r"(?<![:\w/])(?:[A-Za-z0-9._@-]+/){3,}([A-Za-z0-9._@-]+)")
_STDOUT_NOISE_RE = re.compile(
    r"(?:^Traceback \(most recent call last\):|^\s*File \"[^\"]+\", line \d+|^[=\-_]{6,}|^\s*\$\s+)",
    re.IGNORECASE,
)
_SHORT_FS_PATH_RE = re.compile(
    r"(?<![:\w])(?:/(?:tmp|out|home|Users|var|etc|opt|usr)/)([A-Za-z0-9._@-]+)"
)
_MEDIA_PATH_RE = re.compile(
    r"(?:~|/)[^\s\"'<>()\[\]{}|\\,;]+\.(?:png|jpe?g|webp)(?=$|[\s\"'<>()\[\]{}|\\,;:])",
    re.IGNORECASE,
)


def _sanitize_text(value: object, limit: int | None = None) -> str:
    """Strip XML/HTML tags, raw role prefixes, and deep multi-slash path clutter."""
    text = _clean_text(value)
    if not text:
        return ""
    text = _XML_TAG_RE.sub(" ", text)
    # Apply twice to collapse stacked prefixes like "[user] [tool] ...".
    text = _LOG_PREFIX_RE.sub(" ", text)
    text = _LOG_PREFIX_RE.sub(" ", text)
    text = _TRAILING_DIR_PATH_RE.sub(" ", text)
    text = _ABS_PATH_CLUTTER_RE.sub(r"\1", text)
    text = _REL_PATH_CLUTTER_RE.sub(r"\1", text)
    return _clean_text(text, limit)


def _clip_words(text: str, max_words: int) -> str:
    """Clip sanitized text to at most max_words space-delimited words."""
    words = [w for w in (text or "").split() if w]
    if not words:
        return ""
    clipped = " ".join(words[:max_words]).rstrip(",;:-|")
    return clipped


def _sanitize_headline(value: object, max_words: int = 12) -> str:
    """Sanitize text for display headlines/chips: no XML, role tags, or raw filesystem paths."""
    cleaned = _sanitize_text(value)
    if not cleaned:
        return ""
    cleaned = _SHORT_FS_PATH_RE.sub(r"\1", cleaned)
    return _clip_words(cleaned, max_words)


def _discover_media_files(
    excerpts: list[dict[str, object]],
    media_roots: tuple[Path, ...] = DEFAULT_MEDIA_ROOTS,
    limit: int = MAX_MEDIA_ITEMS,
) -> list[Path]:
    """Find up to `limit` real, non-symlink image files confined inside `media_roots`."""
    resolved_roots: list[Path] = []
    for root in media_roots:
        try:
            if root.exists() and not root.is_symlink():
                resolved_roots.append(root.resolve(strict=True))
        except OSError:
            continue
    if not resolved_roots:
        return []

    found: list[Path] = []
    seen: set[Path] = set()
    for item in excerpts:
        text = str(item.get("text") or "")
        if not text:
            continue
        for match in _MEDIA_PATH_RE.finditer(text):
            raw_path = match.group(0)
            candidate = Path(os.path.expanduser(raw_path))
            try:
                if candidate.is_symlink():
                    continue
                resolved = candidate.resolve(strict=True)
                if not resolved.is_file():
                    continue
                if not any(resolved.is_relative_to(root) for root in resolved_roots):
                    continue
            except OSError:
                continue
            if resolved in seen:
                continue
            seen.add(resolved)
            found.append(resolved)
            if len(found) >= limit:
                return found
    return found


def _build_value_hook(
    decisions_locked: list[object],
    plot: object,
    goal: object,
    fallback_title: str,
) -> str:
    """Build a crisp <=12-word headline summarizing what the session achieved or is about."""
    for candidate in (
        decisions_locked[0] if decisions_locked else "",
        plot,
        goal,
        fallback_title,
    ):
        headline = _sanitize_headline(candidate, max_words=12)
        if headline:
            return headline
    return "Session memory brief"


def _build_chips(
    decisions_locked: list[object],
    plot: object,
    goal: object,
    tension: object,
    open_or_blocked: list[object],
    cliffhanger: object,
    agent: str,
    fallback_title: str,
) -> dict[str, str]:
    """Build <=6-word scannable outcome, friction, and next_action chips."""
    outcome = ""
    for candidate in (
        decisions_locked[0] if decisions_locked else "",
        plot,
        goal,
        fallback_title,
    ):
        outcome = _sanitize_headline(candidate, max_words=6)
        if outcome:
            break
    if not outcome:
        outcome = "Session recorded"

    tension_text = _sanitize_text(tension)
    friction = _sanitize_headline(tension_text, max_words=6) if tension_text else ""

    next_source: object = ""
    if open_or_blocked:
        next_source = open_or_blocked[0]
    elif _sanitize_text(cliffhanger):
        next_source = cliffhanger
    else:
        next_source = f"Resume {agent} session" if agent else "Resume session"
    next_action = _sanitize_headline(next_source, max_words=6) or "Resume session"

    return {
        "outcome": outcome,
        "friction": friction,
        "next_action": next_action,
    }


def _build_arc_beats(
    turn_count: int,
    tension_count: int,
    cliffhanger: object,
    tension: object,
    open_or_blocked: list[object],
    age_days: float,
    aftermath_count: int,
    narrative_state: str,
) -> dict[str, object]:
    """Build compact story-arc metrics for visual-first session cards."""
    has_cliffhanger = bool(_sanitize_text(cliffhanger) or _sanitize_text(tension) or open_or_blocked)
    if has_cliffhanger:
        ending = "cliffhanger"
    elif age_days > 2.0 or narrative_state in {"Cooling", "Dormant"}:
        ending = "cooling"
    else:
        ending = "resolved"
    return {
        "turns": int(turn_count),
        "tension_count": int(tension_count),
        "ending": ending,
        "aftermath_count": int(aftermath_count),
        "narrative_state": str(narrative_state or "Emerging"),
    }


def _split_sentences(text: str) -> list[str]:
    cleaned = _XML_TAG_RE.sub(" ", text or "")
    parts = re.split(r"(?<=[.!?])\s+|\n+", cleaned.strip())
    sentences: list[str] = []
    for part in parts:
        raw = part.strip()
        if not raw or _STDOUT_NOISE_RE.match(raw):
            continue
        sanitized = _sanitize_text(raw, 240)
        if sanitized:
            sentences.append(sanitized)
    return sentences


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
        raw = f"{CACHE_VERSION}\0{session_id}\0{round(float(end_timestamp), 3):.3f}\0{mode}"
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
        if (
            payload.get("session_id") != session_id
            or payload.get("mode_used") != mode
            or "plot" not in payload
            or "arc_beats" not in payload
        ):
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

    def _load_graph_data(
        self,
    ) -> tuple[dict[str, dict[str, object]], dict[str, str], dict[str, str]]:
        try:
            graph = json.loads(self.graph_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return {}, {}, {}
        nodes: dict[str, dict[str, object]] = {}
        for node in graph.get("nodes", []):
            if isinstance(node, dict) and node.get("id"):
                nodes[str(node["id"])] = node
        cluster_labels: dict[str, str] = {}
        member_to_cluster: dict[str, str] = {}
        for cluster in graph.get("clusters", []):
            if not isinstance(cluster, dict) or not cluster.get("id"):
                continue
            cid = str(cluster["id"])
            label = _sanitize_text(cluster.get("label"), 96)
            if label:
                cluster_labels[cid] = label
            for member in cluster.get("members") or []:
                member_to_cluster[str(member)] = cid
        return nodes, cluster_labels, member_to_cluster

    def _load_graph_nodes(self) -> dict[str, dict[str, object]]:
        nodes, _, _ = self._load_graph_data()
        return nodes

    def resolve_narrative_context(
        self,
        record: SessionRecord,
        now_ts: float,
    ) -> dict[str, object]:
        """Compute Ben Hunt 'why_now' and 'narrative_state' from graph + live delta."""
        nodes, cluster_labels, member_to_cluster = self._load_graph_data()
        live_sessions = self._live_sessions_by_id()

        merged: dict[str, dict[str, object]] = {}
        for sid, node in nodes.items():
            merged[sid] = {
                "project": _clean_text(node.get("project") or "", 96),
                "end": float(node.get("end") or 0.0),
                "cluster_id": node.get("cluster_id"),
            }
        for sid, item in live_sessions.items():
            prev = merged.get(sid, {})
            live_end = float(item.get("end") or 0.0)
            merged[sid] = {
                "project": _clean_text(item.get("project") or prev.get("project") or "", 96),
                "end": max(float(prev.get("end") or 0.0), live_end),
                "cluster_id": item.get("cluster_id") if item.get("cluster_id") is not None else prev.get("cluster_id"),
            }

        target = merged.get(record.session_id, {})
        raw_cid = target.get("cluster_id")
        cluster_label = ""
        if raw_cid is not None:
            cluster_label = (
                cluster_labels.get(f"idea:{raw_cid}")
                or cluster_labels.get(str(raw_cid))
                or ""
            )
        if not cluster_label:
            mapped_cid = member_to_cluster.get(record.session_id)
            if mapped_cid:
                cluster_label = cluster_labels.get(mapped_cid, "")

        project = record.project if record.project and record.project != "unknown" else ""
        newer_in_project = 0
        total_in_project = 0
        if project:
            for sid, info in merged.items():
                if info.get("project") == project:
                    total_in_project += 1
                    if sid != record.session_id and float(info.get("end") or 0.0) > record.end:
                        newer_in_project += 1
            total_in_project = max(1, total_in_project)

        if cluster_label and newer_in_project > 0 and project:
            plural = "s" if newer_in_project != 1 else ""
            why_now = f"Part of '{cluster_label}' — {newer_in_project} newer session{plural} followed in '{project}' after this paused."
        elif cluster_label and project:
            plural = "s" if total_in_project != 1 else ""
            why_now = f"Last active touchpoint in '{cluster_label}' / '{project}' ({total_in_project} total session{plural} in this thread)."
        elif newer_in_project > 0 and project:
            plural = "s" if newer_in_project != 1 else ""
            why_now = f"{newer_in_project} newer session{plural} followed in '{project}' after this paused ({total_in_project} total)."
        elif project:
            plural = "s" if total_in_project != 1 else ""
            why_now = f"Last active touchpoint in '{project}' ({total_in_project} total session{plural} in this thread)."
        elif cluster_label:
            why_now = f"Part of '{cluster_label}' thread."
        else:
            why_now = "Standalone session — no newer follow-ups recorded in this thread."

        age_days = max(0.0, (now_ts - record.end) / 86400.0) if record.end > 0 else 0.0
        if age_days <= 2.0:
            narrative_state = "Emerging" if (total_in_project <= 2 and newer_in_project == 0) else "Peaking"
        elif age_days <= 14.0:
            narrative_state = "Cooling"
        else:
            narrative_state = "Dormant"

        return {
            "why_now": why_now,
            "narrative_state": narrative_state,
            "aftermath_count": newer_in_project,
        }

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
        plot = self._extract_plot(goal, record.title)
        tension = self._extract_tension(excerpts)
        tension_count = self._count_tensions(excerpts)
        cliffhanger = self._extract_cliffhanger(open_loops, excerpts)
        value_hook = _build_value_hook(decisions_locked, plot, goal, record.title)
        chips = _build_chips(
            decisions_locked=decisions_locked,
            plot=plot,
            goal=goal,
            tension=tension,
            open_or_blocked=open_loops,
            cliffhanger=cliffhanger,
            agent=record.agent,
            fallback_title=record.title,
        )

        span_seconds = max(0.0, record.end - record.start) if record.end and record.start else 0.0
        age_days = round(max(0.0, (now_ts - record.end) / 86400.0), 2) if record.end > 0 else 0.0
        citations = [str(item.get("excerpt_id")) for item in excerpts if item.get("excerpt_id")]
        turn_count = record.turn_count or len(excerpts)

        return {
            "value_hook": value_hook,
            "chips": chips,
            "plot": plot,
            "tension": tension,
            "tension_count": tension_count,
            "cliffhanger": cliffhanger,
            "goal": goal,
            "where_stopped": where_stopped,
            "last_stopped": where_stopped,
            "decisions_locked": decisions_locked,
            "open_or_blocked": open_loops,
            "open_loops": open_loops,
            "next_move": next_move,
            "citations": citations[:6],
            "transcript_stats": {
                "turn_count": turn_count,
                "excerpt_count": len(excerpts),
                "excerpt_chars": int(transcript.get("excerpt_chars") or 0),
                "span_seconds": round(span_seconds, 2),
                "age_days": age_days,
                "truncated": bool(transcript.get("truncated")),
            },
            "turn_count": turn_count,
            "age_days": age_days,
        }

    @staticmethod
    def _extract_goal(excerpts: list[dict[str, object]], fallback_title: str) -> str:
        for item in excerpts:
            if str(item.get("role")) == "user":
                text = _sanitize_text(item.get("text"), 240)
                if text:
                    return text
        if excerpts:
            text = _sanitize_text(excerpts[0].get("text"), 240)
            if text:
                return text
        return _sanitize_text(fallback_title, 240) or "No user goal captured."

    @staticmethod
    def _extract_where_stopped(excerpts: list[dict[str, object]], fallback_title: str) -> str:
        if not excerpts:
            return f"No transcript excerpts found for {fallback_title}."
        for item in reversed(excerpts[-2:]):
            text = _sanitize_text(item.get("text"), 260)
            if text and _ERROR_RE.search(text):
                return text
        for item in reversed(excerpts):
            text = _sanitize_text(item.get("text"), 260)
            if text:
                return text
        return f"No transcript excerpts found for {fallback_title}."

    @staticmethod
    def _extract_plot(goal: str, fallback_title: str) -> str:
        sentences = _split_sentences(goal)
        base = sentences[0] if sentences else (_sanitize_text(fallback_title, 240) or "Session work")
        if base and base[-1] not in ".!?":
            base = f"{base}."
        return base

    @staticmethod
    def _extract_tension(excerpts: list[dict[str, object]]) -> str:
        for item in reversed(excerpts):
            for sentence in reversed(_split_sentences(str(item.get("text") or ""))):
                if _TENSION_RE.search(sentence):
                    return sentence
        return ""

    @staticmethod
    def _count_tensions(excerpts: list[dict[str, object]]) -> int:
        count = 0
        for item in excerpts:
            for sentence in _split_sentences(str(item.get("text") or "")):
                if _TENSION_RE.search(sentence):
                    count += 1
        return count

    @staticmethod
    def _extract_cliffhanger(
        open_loops: list[str],
        excerpts: list[dict[str, object]],
    ) -> str:
        if open_loops:
            return open_loops[0]
        for item in reversed(excerpts[-2:]):
            for sentence in reversed(_split_sentences(str(item.get("text") or ""))):
                if sentence.endswith("?"):
                    return sentence
        return ""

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

        plot = _sanitize_text(parsed.get("plot") or parsed.get("goal") or fast_result["plot"], 260)
        raw_tension = parsed.get("tension")
        if raw_tension is None:
            tension = str(fast_result.get("tension") or "")
        else:
            tension = _sanitize_text(raw_tension, 260)
            if tension.lower() in {"none", "n/a", "null", "smooth"}:
                tension = ""
        raw_cliffhanger = parsed.get("cliffhanger")
        if raw_cliffhanger is None:
            cliffhanger = str(fast_result.get("cliffhanger") or "")
        else:
            cliffhanger = _sanitize_text(raw_cliffhanger, 260)
            if cliffhanger.lower() in {"none", "n/a", "null"}:
                cliffhanger = ""

        goal = _sanitize_text(parsed.get("goal") or plot or fast_result["goal"], 280)
        where_stopped = _sanitize_text(
            parsed.get("where_stopped") or cliffhanger or fast_result["where_stopped"],
            320,
        )
        decisions_locked = self._normalize_list(parsed.get("decisions_locked"), limit=5)
        open_or_blocked = self._normalize_list(parsed.get("open_or_blocked"), limit=5)
        next_move = _sanitize_text(parsed.get("next_move") or fast_result["next_move"], 280)

        raw_citations = self._normalize_list(parsed.get("citations"), limit=8)
        citations = [cid for cid in raw_citations if cid in valid_ids]
        if not citations:
            citations = list(fast_result.get("citations") or [])

        raw_hook = parsed.get("value_hook")
        value_hook = _sanitize_headline(raw_hook, max_words=12) if isinstance(raw_hook, str) else ""
        if not value_hook:
            value_hook = _build_value_hook(decisions_locked, plot, goal, record.title)

        default_chips = _build_chips(
            decisions_locked=decisions_locked,
            plot=plot,
            goal=goal,
            tension=tension,
            open_or_blocked=open_or_blocked,
            cliffhanger=cliffhanger,
            agent=record.agent,
            fallback_title=record.title,
        )
        raw_chips = parsed.get("chips")
        if isinstance(raw_chips, dict):
            chips = {
                "outcome": _sanitize_headline(raw_chips.get("outcome"), max_words=6) or default_chips["outcome"],
                "friction": (
                    _sanitize_headline(raw_chips.get("friction"), max_words=6)
                    if tension
                    else ""
                ),
                "next_action": _sanitize_headline(raw_chips.get("next_action"), max_words=6) or default_chips["next_action"],
            }
        else:
            chips = default_chips

        return {
            "value_hook": value_hook,
            "chips": chips,
            "plot": plot,
            "tension": tension,
            "tension_count": fast_result.get("tension_count", 0),
            "cliffhanger": cliffhanger,
            "goal": goal,
            "where_stopped": where_stopped,
            "last_stopped": where_stopped,
            "decisions_locked": decisions_locked,
            "open_or_blocked": open_or_blocked,
            "open_loops": open_or_blocked,
            "next_move": next_move,
            "citations": citations,
            "transcript_stats": fast_result["transcript_stats"],
            "turn_count": fast_result["turn_count"],
            "age_days": fast_result["age_days"],
        }

    @staticmethod
    def _normalize_list(value: object, limit: int = 5) -> list[str]:
        if not isinstance(value, list):
            return []
        items: list[str] = []
        for entry in value:
            cleaned = _sanitize_text(entry, 240)
            if cleaned:
                items.append(cleaned)
            if len(items) >= limit:
                break
        return items

    @staticmethod
    def _build_prompt(record: SessionRecord, excerpts: list[dict[str, object]]) -> str:
        lines = [
            "You are summarizing an agent coding/work session in crisp, human narrative prose (Ben Hunt style) so the user can resume immediately.",
            "Return ONLY valid JSON with these exact keys:",
            '{"plot": string, "tension": string, "cliffhanger": string, "goal": string, "where_stopped": string, "decisions_locked": [string], "open_or_blocked": [string], "next_move": string, "citations": [excerpt_id]}',
            "Rules:",
            "- Ground every claim strictly in the provided excerpts.",
            "- Write in crisp human narrative prose; never use log-stream phrasing ([user], [assistant], [tool]) or raw stdout tails.",
            "- plot: one plain human sentence describing what the user was trying to prove or build.",
            "- tension: what obstacle, failure, or fork fought back (empty string \"\" if the session went smoothly).",
            "- cliffhanger: the open question, unverified gap, or decision still waiting.",
            "- citations must be excerpt_id strings from the excerpts below.",
            "",
            f"Session: {record.session_id} | Agent: {record.agent} | Project: {record.project} | Title: {record.title}",
            f"Resume command: {record.resume_cmd}",
            "",
            "Excerpts:",
        ]
        for item in excerpts:
            clean_excerpt = _sanitize_text(item.get("text"), 600)
            if clean_excerpt:
                lines.append(f"[{item['excerpt_id']}] ({item['role']}): {clean_excerpt}")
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
        media_roots: tuple[Path, ...] | list[Path] | None = None,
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
        self.media_roots = tuple(Path(p) for p in media_roots) if media_roots is not None else DEFAULT_MEDIA_ROOTS

    def _default_lens_provider(self) -> LensRotator:
        if self._lens is None:
            self._lens = LensRotator()
        return self._lens

    def resolve_session_id(self, query_or_id: str) -> str:
        return self.resolver.resolve_query(query_or_id)

    def resolve_media_file(self, session_id: str, idx: int) -> Path:
        """Resolve the idx-th confined image file mentioned in a session's transcript."""
        cleaned_id = (session_id or "").strip()
        if not cleaned_id:
            raise ValueError("session_id must be a non-empty string")
        if not isinstance(idx, int) or isinstance(idx, bool) or idx < 0:
            raise ValueError("idx must be a non-negative integer")
        transcript = self.reader.read_session(cleaned_id)
        excerpts = [
            item for item in (transcript.get("excerpts") or [])
            if isinstance(item, dict) and str(item.get("text") or "").strip()
        ]
        files = _discover_media_files(excerpts, media_roots=self.media_roots, limit=MAX_MEDIA_ITEMS)
        if idx >= len(files):
            raise FileNotFoundError(f"media index {idx} not found for {cleaned_id}")
        return files[idx]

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

        narrative_ctx = self.resolver.resolve_narrative_context(record, now_ts=now)
        excerpts = [
            item for item in (transcript.get("excerpts") or [])
            if isinstance(item, dict) and str(item.get("text") or "").strip()
        ]
        media_files = _discover_media_files(excerpts, media_roots=self.media_roots, limit=MAX_MEDIA_ITEMS)
        encoded_sid = urllib.parse.quote(record.session_id, safe="")
        media_urls = [f"/api/session-media?session_id={encoded_sid}&idx={i}" for i in range(len(media_files))]
        arc_beats = _build_arc_beats(
            turn_count=int(body["turn_count"]),
            tension_count=int(body.get("tension_count") or 0),
            cliffhanger=body["cliffhanger"],
            tension=body["tension"],
            open_or_blocked=list(body["open_or_blocked"] or []),
            age_days=float(body["age_days"]),
            aftermath_count=int(narrative_ctx.get("aftermath_count") or 0),
            narrative_state=str(narrative_ctx["narrative_state"]),
        )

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
            "value_hook": body["value_hook"],
            "arc_beats": arc_beats,
            "chips": body["chips"],
            "media_urls": media_urls,
            "plot": body["plot"],
            "tension": body["tension"],
            "cliffhanger": body["cliffhanger"],
            "why_now": narrative_ctx["why_now"],
            "narrative_state": narrative_ctx["narrative_state"],
            "turn_count": body["turn_count"],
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
            f"=== {brief.get('title')} ({brief.get('narrative_state', 'Unknown')}) ===",
            f"ID: {brief.get('session_id')} | Agent: {brief.get('agent')} | Project: {brief.get('project')}",
            f"Mode: {brief.get('mode_used')} | Cached: {brief.get('cached')} | Age: {brief.get('age_days')}d | Turns: {brief.get('turn_count', stats.get('turn_count', 0))}",
            f"Why now: {brief.get('why_now')}",
            "",
            f"Plot: {brief.get('plot')}",
            f"Tension: {brief.get('tension') or 'Smooth'}",
            f"Cliffhanger: {brief.get('cliffhanger') or 'None'}",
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
