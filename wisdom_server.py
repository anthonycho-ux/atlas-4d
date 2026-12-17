#!/usr/bin/env python3
"""Localhost-only Atlas Wisdom Library server.

Serves web/ statically and exposes local JSON APIs for on-demand transcript
slices, persona matching, lens rotation, and shelf persistence.  The server is
stdlib-only and never binds a non-loopback interface.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import threading
import time
import urllib.parse
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Callable, Iterable

from live_delta import GraphRefresher, LiveDeltaCollector
from memory_refresher import SessionMemoryRefresher
from wisdom_library import (
    DEFAULT_GRAPH_PATH,
    DEFAULT_SHELF_ROOT,
    LensError,
    LensRotator,
    LibraryShelf,
    PersonaPool,
    SessionTranscriptReader,
)

ROOT = Path(__file__).resolve().parent
WEB_ROOT = ROOT / "web"
MAX_API_BODY_BYTES = 2 * 1024 * 1024
AWAY_GAP_THRESHOLD_HOURS = 6.0
AWAY_MAX_THREADS = 5
THOUGHT_RHYMES_DEFAULT_LIMIT = 3
THOUGHT_RHYMES_MAX_LIMIT = 10
THOUGHT_RHYMES_MIN_GAP_DAYS = 7.0
RHYME_TOKEN_RE = re.compile(r"[0-9a-zA-Z\uac00-\ud7a3]{2,32}")
RHYME_STOPWORDS = frozenset({
    "the", "and", "for", "with", "from", "that", "this", "into", "about",
    "session", "untitled", "unknown", "hermes", "devin", "claude", "aside",
    "work", "task", "test", "fix", "check", "update", "using", "when",
    "what", "how", "why", "where", "your", "have", "will", "just", "make",
    "need", "some", "more", "than", "then", "also", "been", "were", "are",
})
DEFAULT_FAVORITE_PROBLEMS_PATH = Path.home() / ".config" / "atlas-4d" / "favorite-problems.json"
MIN_RECOMMENDED_FAVORITE_PROBLEMS = 5
MAX_FAVORITE_PROBLEMS = 12
MAX_FAVORITE_PROBLEM_LENGTH = 240
FAVORITE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
FAVORITE_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
DEFAULT_FAVORITE_PROBLEMS = (
    "How do we cure multi-agent session amnesia?",
    "What am I missing outside coding logs?",
    "Where do recurring debugging knots point to a missing abstraction?",
    "Which ideas keep resurfacing across separate projects without converging?",
    "What high-leverage tool or habit would eliminate half of today's friction?",
)
ROUTINE_KEYWORDS = (
    "routine ledger",
    "fleet health",
    "watchdog",
    "daily pulse",
    "daily tidy",
    "self-review",
    "crumpet-unlock-watch",
    "marketplace deal scan",
    "fleet-consolidation-scout",
    "dispatcher",
    "market desk",
)


def _finite_timestamp(value: object) -> float | None:
    try:
        ts = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(ts) or ts <= 0:
        return None
    return ts


def _compute_lifecycle(min_start: float, max_end: float, ref_now: float) -> str:
    active_days = max(0.0, (ref_now - max_end) / 86400.0)
    span_days = max(0.0, (max_end - min_start) / 86400.0)
    if active_days <= 7.0:
        return "Emerging" if span_days < 21.0 else "Peaking"
    if active_days <= 30.0:
        return "Cooling"
    return "Dormant"


def _tokenize_rhyme_node(node: dict[str, object]) -> frozenset[str]:
    tags = node.get("tags")
    tag_text = " ".join(str(t) for t in tags) if isinstance(tags, list) else str(tags or "")
    raw = " ".join(
        str(part or "")
        for part in (node.get("title"), node.get("summary"), node.get("project"), tag_text)
    ).lower()
    return frozenset(
        tok for tok in RHYME_TOKEN_RE.findall(raw)
        if tok not in RHYME_STOPWORDS and not tok.isdigit()
    )


def _format_time_gap_label(anchor_ts: float, cand_ts: float) -> str:
    if anchor_ts <= 0.0 or cand_ts <= 0.0:
        return "cross-session"
    diff_sec = anchor_ts - cand_ts
    direction = "earlier" if diff_sec >= 0 else "later"
    abs_sec = abs(diff_sec)
    abs_days = abs_sec / 86400.0
    if abs_days >= 60.0:
        return f"{round(abs_days / 30.0)}mo {direction}"
    if abs_days >= 14.0:
        return f"{round(abs_days / 7.0)}w {direction}"
    if abs_days >= 1.0:
        return f"{round(abs_days)}d {direction}"
    if abs_sec >= 3600.0:
        return f"{round(abs_sec / 3600.0)}h {direction}"
    return "same day"


class LocalGraphIndex:
    """Read-only query facade over web/local-graph.json."""

    def __init__(self, path: Path = DEFAULT_GRAPH_PATH):
        self.path = Path(path)
        self._lock = threading.RLock()
        self._graph: dict[str, object] | None = None
        self._nodes_by_id: dict[str, dict[str, object]] | None = None
        self._clusters_by_id: dict[str, dict[str, object]] | None = None
        self._neighbors_by_id: dict[str, list[dict[str, object]]] | None = None
        self._tokens_by_id: dict[str, frozenset[str]] | None = None

    def _load(self) -> dict[str, object]:
        with self._lock:
            if self._graph is not None:
                return self._graph
            try:
                graph = json.loads(self.path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                graph = {"nodes": [], "clusters": []}
            self._graph = graph
            nodes_by_id: dict[str, dict[str, object]] = {}
            tokens_by_id: dict[str, frozenset[str]] = {}
            neighbors_by_id: dict[str, list[dict[str, object]]] = {}
            for node in graph.get("nodes", []):
                if not isinstance(node, dict) or not node.get("id"):
                    continue
                sid = str(node.get("id"))
                nodes_by_id[sid] = node
                tokens_by_id[sid] = _tokenize_rhyme_node(node)
                raw_neighbors = node.get("neighbors")
                if isinstance(raw_neighbors, list):
                    bucket = neighbors_by_id.setdefault(sid, [])
                    for item in raw_neighbors:
                        if isinstance(item, dict) and item.get("id"):
                            bucket.append({
                                "id": str(item.get("id")),
                                "kind": str(item.get("kind") or "semantic"),
                                "weight": float(item.get("weight") or 0.5),
                            })
                        elif isinstance(item, str) and item:
                            bucket.append({"id": item, "kind": "semantic", "weight": 0.5})
            for edge in graph.get("edges", []):
                if not isinstance(edge, dict):
                    continue
                a = str(edge.get("a") or "")
                b = str(edge.get("b") or "")
                if not a or not b or a == b:
                    continue
                kind = str(edge.get("kind") or "semantic")
                try:
                    weight = float(edge.get("weight") if edge.get("weight") is not None else 0.5)
                except (TypeError, ValueError):
                    weight = 0.5
                if not math.isfinite(weight):
                    weight = 0.5
                neighbors_by_id.setdefault(a, []).append({"id": b, "kind": kind, "weight": weight})
                neighbors_by_id.setdefault(b, []).append({"id": a, "kind": kind, "weight": weight})
            self._nodes_by_id = nodes_by_id
            self._tokens_by_id = tokens_by_id
            self._neighbors_by_id = neighbors_by_id
            self._clusters_by_id = {
                str(c.get("id")): c
                for c in graph.get("clusters", [])
                if isinstance(c, dict) and c.get("id")
            }
            return graph

    def reload(self) -> tuple[float | None, int]:
        """Invalidate cached index data and reload from disk atomically."""
        with self._lock:
            self._graph = None
            self._nodes_by_id = None
            self._clusters_by_id = None
            self._neighbors_by_id = None
            self._tokens_by_id = None
            graph = self._load()
            raw_gen = graph.get("generated_at")
            try:
                gen = float(raw_gen) if raw_gen is not None else None
            except (TypeError, ValueError):
                gen = None
            if gen is not None and not math.isfinite(gen):
                gen = None
            return gen, len(self._nodes_by_id or {})

    @property
    def generated_at(self) -> float:
        graph = self._load()
        try:
            value = float(graph.get("generated_at") or 0.0)
        except (TypeError, ValueError):
            return 0.0
        return value if math.isfinite(value) else 0.0

    @property
    def node_count(self) -> int:
        return len(self.nodes)

    @property
    def nodes(self) -> dict[str, dict[str, object]]:
        with self._lock:
            self._load()
            assert self._nodes_by_id is not None
            return self._nodes_by_id

    @property
    def clusters(self) -> dict[str, dict[str, object]]:
        with self._lock:
            self._load()
            assert self._clusters_by_id is not None
            return self._clusters_by_id

    def search(self, query: str, limit: int = 12) -> dict[str, object]:
        q = " ".join((query or "").strip().lower().split())
        if len(q) < 2:
            return {"query": query, "clusters": [], "sessions": []}
        terms = [part for part in q.split() if part]

        def score_text(text: str) -> int:
            lowered = text.lower()
            score = 0
            if q in lowered:
                score += 12
            for term in terms:
                if term in lowered:
                    score += 3
            return score

        cluster_hits = []
        for cluster in self.clusters.values():
            label = str(cluster.get("label") or "")
            agents = " ".join(str(k) for k in (cluster.get("agents") or {}).keys())
            score = score_text(label + " " + agents + " " + str(cluster.get("id") or ""))
            if score:
                cluster_hits.append((score, -int(cluster.get("count") or 0), {
                    "id": cluster.get("id"),
                    "label": label,
                    "count": cluster.get("count"),
                    "agents": cluster.get("agents"),
                    "x": cluster.get("x"), "y": cluster.get("y"), "z": cluster.get("z"),
                    "kind": "cluster",
                }))
        cluster_hits.sort(key=lambda item: (-item[0], item[1], str(item[2]["id"])))

        session_hits = []
        for node in self.nodes.values():
            haystack = " ".join(str(node.get(key) or "") for key in ("id", "title", "project", "summary", "agent"))
            score = score_text(haystack)
            if score:
                session_hits.append((score, -float(node.get("end") or 0), {
                    "id": node.get("id"),
                    "title": node.get("title"),
                    "project": node.get("project"),
                    "agent": node.get("agent"),
                    "start": node.get("start"),
                    "end": node.get("end"),
                    "cluster_id": node.get("cluster_id"),
                    "sx": node.get("sx"), "sy": node.get("sy"), "sz": node.get("sz"),
                    "kind": "session",
                }))
        session_hits.sort(key=lambda item: (-item[0], item[1], str(item[2]["id"])))
        return {
            "query": query,
            "clusters": [item[2] for item in cluster_hits[:limit]],
            "sessions": [item[2] for item in session_hits[:limit]],
        }

    def resolve_slice(
        self,
        cluster_id: str | None = None,
        session_ids: Iterable[str] | None = None,
        limit: int = 10,
        exact: bool = False,
        extra_known_ids: Iterable[str] | None = None,
    ) -> list[str]:
        limit = max(5, min(15, int(limit or 10)))
        explicit = [str(s) for s in (session_ids or []) if s]
        known_extra = {str(s) for s in (extra_known_ids or []) if s}
        if explicit:
            unknown = [sid for sid in explicit if sid not in self.nodes and sid not in known_extra]
            if unknown:
                raise ValueError(f"unknown session id(s): {', '.join(unknown[:3])}")
            chosen = []
            for sid in explicit:
                if sid not in chosen:
                    chosen.append(sid)
                if len(chosen) >= limit:
                    return chosen
            if exact:
                return chosen[:limit]
            first_node = self.nodes.get(chosen[0]) if chosen else None
            cluster_numeric = first_node.get("cluster_id") if first_node else None
            if cluster_numeric is not None:
                self._fill_from_cluster(chosen, f"idea:{cluster_numeric}", limit)
            if first_node and len(chosen) < min(5, limit):
                self._fill_related_sessions(chosen, first_node, limit)
            return chosen[:limit]
        if not cluster_id:
            return []
        chosen: list[str] = []
        self._fill_from_cluster(chosen, str(cluster_id), limit)
        return chosen[:limit]

    def _fill_related_sessions(self, chosen: list[str], first_node: dict[str, object], limit: int) -> None:
        project = str(first_node.get("project") or "")
        agent = str(first_node.get("agent") or "")
        center = float(first_node.get("start") or 0)
        candidates = []
        for node in self.nodes.values():
            sid = str(node.get("id") or "")
            if not sid or sid in chosen:
                continue
            same_project = project and node.get("project") == project
            same_agent = agent and node.get("agent") == agent
            if not (same_project or same_agent):
                continue
            distance = abs(float(node.get("start") or 0) - center)
            priority = 0 if same_project else 1
            candidates.append((priority, distance, sid))
        candidates.sort()
        for _priority, _distance, sid in candidates:
            chosen.append(sid)
            if len(chosen) >= limit:
                return

    def _fill_from_cluster(self, chosen: list[str], cluster_id: str, limit: int) -> None:
        cluster = self.clusters.get(cluster_id)
        candidates: list[str] = []
        if cluster:
            for key in ("tether_members", "members"):
                candidates.extend(str(s) for s in (cluster.get(key) or []) if s)
        numeric = None
        if cluster_id.startswith("idea:"):
            try:
                numeric = int(cluster_id.split(":", 1)[1])
            except ValueError:
                numeric = None
        if numeric is not None:
            rest = [
                node for node in self.nodes.values()
                if node.get("cluster_id") == numeric
            ]
            rest.sort(key=lambda n: (-int(n.get("size") or 0), str(n.get("id"))))
            candidates.extend(str(n.get("id")) for n in rest if n.get("id"))
        for sid in candidates:
            if sid not in chosen:
                chosen.append(sid)
            if len(chosen) >= limit:
                return

    def _cluster_for_node(self, node: dict[str, object]) -> dict[str, object] | None:
        cid = node.get("cluster_id")
        if cid is None:
            return None
        key = str(cid)
        return self.clusters.get(key) or self.clusters.get(
            key[5:] if key.startswith("idea:") else f"idea:{key}"
        )

    @staticmethod
    def _is_routine_node(node: dict[str, object], cluster: dict[str, object] | None) -> bool:
        role = str((cluster or {}).get("role") or "").strip().lower()
        if role == "routine":
            return True
        if str(node.get("source") or "").strip().lower() == "cron":
            return True
        haystack = f"{node.get('title') or ''} {node.get('project') or ''}".lower()
        return any(kw in haystack for kw in ROUTINE_KEYWORDS)

    def away_brief(
        self,
        now: float | None = None,
        limit: int = AWAY_MAX_THREADS,
        gap_hours_threshold: float = AWAY_GAP_THRESHOLD_HOURS,
    ) -> dict[str, object]:
        """Return 3-5 recent non-routine threads plus the latest inactivity gap."""
        clamped_limit = max(1, min(AWAY_MAX_THREADS, int(limit or AWAY_MAX_THREADS)))
        now_ts = float(now if now is not None else time.time())
        ref_now = max(now_ts, self.generated_at)

        candidates: list[tuple[float, str, dict[str, object], dict[str, object] | None]] = []
        for node in self.nodes.values():
            sid = str(node.get("id") or "")
            if not sid:
                continue
            cluster = self._cluster_for_node(node)
            if self._is_routine_node(node, cluster):
                continue
            last_ts = _finite_timestamp(node.get("end")) or _finite_timestamp(node.get("start"))
            if last_ts is None:
                continue
            candidates.append((last_ts, sid, node, cluster))

        candidates.sort(key=lambda item: (-item[0], item[1]))
        if not candidates:
            return {
                "gap_hours": 0.0,
                "gap_detected": False,
                "auto_active": False,
                "window_label": "No active non-routine threads",
                "reference_time": round(ref_now, 3),
                "threads": [],
            }

        newest_ts = candidates[0][0]
        current_gap_hours = max(0.0, (ref_now - newest_ts) / 3600.0)
        gap_hours = round(current_gap_hours, 2)
        gap_detected = current_gap_hours >= gap_hours_threshold

        if not gap_detected:
            scan_upto = min(len(candidates) - 1, clamped_limit)
            for idx in range(scan_upto):
                pair_gap = (candidates[idx][0] - candidates[idx + 1][0]) / 3600.0
                if pair_gap > gap_hours_threshold:
                    gap_hours = round(pair_gap, 2)
                    gap_detected = True
                    break

        chosen = candidates[:clamped_limit]
        threads: list[dict[str, object]] = []
        for last_ts, sid, node, cluster in chosen:
            c_start = _finite_timestamp((cluster or {}).get("start")) or _finite_timestamp(node.get("start")) or last_ts
            c_end = _finite_timestamp((cluster or {}).get("end")) or last_ts
            idle_hours = round(max(0.0, (ref_now - last_ts) / 3600.0), 2)
            threads.append(
                {
                    "id": sid,
                    "title": str(node.get("title") or sid),
                    "agent": str(node.get("agent") or "hermes"),
                    "project": str(node.get("project") or ""),
                    "last_activity_at": round(last_ts, 3),
                    "cluster_id": cluster.get("id") if cluster else None,
                    "cluster_label": str((cluster or {}).get("label") or ""),
                    "cluster_role": str((cluster or {}).get("role") or "Active Build"),
                    "life_cycle": _compute_lifecycle(c_start, c_end, ref_now),
                    "gap_hours": gap_hours if gap_detected else idle_hours,
                    "idle_hours": idle_hours,
                }
            )

        window_label = (
            f"{gap_hours:.1f}h inactivity gap"
            if gap_detected
            else f"Latest active window ({gap_hours:.1f}h idle)"
        )
        return {
            "gap_hours": gap_hours,
            "gap_detected": gap_detected,
            "auto_active": gap_detected,
            "window_label": window_label,
            "reference_time": round(ref_now, 3),
            "threads": threads,
        }

    def thought_rhymes(
        self,
        session_id: str,
        limit: int = THOUGHT_RHYMES_DEFAULT_LIMIT,
        *,
        extra_sessions: Iterable[dict[str, object]] | None = None,
    ) -> dict[str, object]:
        """Return top cross-month (>7d gap) or cross-agent semantic matches."""
        sid = str(session_id or "").strip()
        if not sid:
            raise ValueError("session_id must be a non-empty string")
        try:
            limit_val = int(limit)
        except (TypeError, ValueError) as exc:
            raise ValueError("limit must be an integer") from exc
        if limit_val < 1 or limit_val > THOUGHT_RHYMES_MAX_LIMIT:
            raise ValueError(f"limit must be between 1 and {THOUGHT_RHYMES_MAX_LIMIT}")

        with self._lock:
            self._load()
            assert self._nodes_by_id is not None
            assert self._neighbors_by_id is not None
            assert self._tokens_by_id is not None

            extra_map: dict[str, dict[str, object]] = {}
            for item in extra_sessions or ():
                if isinstance(item, dict) and item.get("id"):
                    eid = str(item.get("id"))
                    if eid not in self._nodes_by_id:
                        extra_map[eid] = item

            anchor = self._nodes_by_id.get(sid) or extra_map.get(sid)
            if anchor is None:
                raise ValueError(f"unknown session_id: {sid}")

            anchor_agent = str(anchor.get("agent") or "").strip().lower()
            anchor_ts = _finite_timestamp(anchor.get("end")) or _finite_timestamp(anchor.get("start")) or 0.0
            anchor_cluster_raw = anchor.get("cluster_id")
            anchor_cluster_key = str(anchor_cluster_raw).removeprefix("idea:") if anchor_cluster_raw is not None else None
            anchor_cluster_obj = self._cluster_for_node(anchor)
            anchor_project = str(anchor.get("project") or "").strip().lower()
            anchor_tokens = self._tokens_by_id.get(sid) or _tokenize_rhyme_node(anchor)

            direct_edges: dict[str, list[tuple[str, float]]] = {}
            anchor_neighbor_ids: set[str] = set()
            for edge in self._neighbors_by_id.get(sid, []):
                nid = str(edge.get("id") or "")
                if not nid or nid == sid:
                    continue
                anchor_neighbor_ids.add(nid)
                direct_edges.setdefault(nid, []).append((
                    str(edge.get("kind") or "semantic"),
                    float(edge.get("weight") or 0.5),
                ))

            bridge_weights: dict[str, float] = {}
            if anchor_cluster_obj:
                for bridge in anchor_cluster_obj.get("bridges") or ():
                    if not isinstance(bridge, dict):
                        continue
                    target_raw = str(bridge.get("target") or "").removeprefix("idea:")
                    if target_raw:
                        try:
                            bw = float(bridge.get("weight") or 0.25)
                        except (TypeError, ValueError):
                            bw = 0.25
                        bridge_weights[target_raw] = max(bridge_weights.get(target_raw, 0.0), bw)

            all_candidates = list(self._nodes_by_id.values()) + list(extra_map.values())
            scored: list[tuple[float, float, str, dict[str, object]]] = []
            for cand in all_candidates:
                cid = str(cand.get("id") or "")
                if not cid or cid == sid:
                    continue
                cand_cluster = self._cluster_for_node(cand)
                if self._is_routine_node(cand, cand_cluster):
                    continue

                cand_agent = str(cand.get("agent") or "").strip().lower()
                diff_agent = bool(anchor_agent and cand_agent and cand_agent != anchor_agent)
                cand_ts = _finite_timestamp(cand.get("end")) or _finite_timestamp(cand.get("start")) or 0.0
                gap_days = abs(anchor_ts - cand_ts) / 86400.0 if (anchor_ts > 0.0 and cand_ts > 0.0) else 0.0
                far_in_time = gap_days > THOUGHT_RHYMES_MIN_GAP_DAYS
                if not (diff_agent or far_in_time):
                    continue

                edge_score = 0.0
                reasons: list[str] = []
                edges_for_cand = direct_edges.get(cid)
                if edges_for_cand:
                    best_kind = ""
                    for kind, weight in edges_for_cand:
                        if kind == "semantic":
                            edge_score += 5.0 * max(0.25, min(1.5, weight))
                            best_kind = "semantic edge"
                        elif kind == "parent":
                            edge_score += 4.5
                            best_kind = best_kind or "thought trail"
                        else:
                            edge_score += 2.2 * max(0.3, min(1.2, weight))
                            best_kind = best_kind or kind.replace("_", " ")
                    if best_kind:
                        reasons.append(best_kind)

                cand_neighbor_ids = {
                    str(e.get("id")) for e in self._neighbors_by_id.get(cid, []) if e.get("id")
                }
                shared_neighbors = (anchor_neighbor_ids & cand_neighbor_ids) - {sid, cid}
                if shared_neighbors:
                    edge_score += min(2.4, 0.8 * len(shared_neighbors))
                    if not edges_for_cand:
                        reasons.append(f"{len(shared_neighbors)} shared link{'s' if len(shared_neighbors) != 1 else ''}")

                cand_tokens = self._tokens_by_id.get(cid) or _tokenize_rhyme_node(cand)
                shared_tokens = sorted(anchor_tokens & cand_tokens)
                token_score = 0.0
                if shared_tokens:
                    union_len = max(1, len(anchor_tokens | cand_tokens))
                    jaccard = len(shared_tokens) / union_len
                    token_score = min(5.5, len(shared_tokens) * 1.2 + jaccard * 4.5)
                    reasons.append(
                        f"{len(shared_tokens)} shared term{'s' if len(shared_tokens) != 1 else ''}"
                    )

                cand_cluster_raw = cand.get("cluster_id")
                cand_cluster_key = str(cand_cluster_raw).removeprefix("idea:") if cand_cluster_raw is not None else None
                cluster_score = 0.0
                if anchor_cluster_key and cand_cluster_key and anchor_cluster_key == cand_cluster_key:
                    cluster_score += 2.4
                    reasons.append("same idea cluster")
                elif cand_cluster_key and cand_cluster_key in bridge_weights:
                    cluster_score += 1.5 * bridge_weights[cand_cluster_key]
                    reasons.append("bridged cluster")

                cand_project = str(cand.get("project") or "").strip().lower()
                project_score = 0.0
                if anchor_project and anchor_project != "unknown" and cand_project == anchor_project:
                    project_score += 1.8
                    if not edges_for_cand:
                        reasons.append("same project")

                semantic_score = edge_score + token_score + cluster_score + project_score
                if semantic_score <= 0.0:
                    continue

                total_score = (
                    semantic_score
                    + (0.85 if diff_agent else 0.0)
                    + (min(1.4, gap_days / 30.0) if far_in_time else 0.0)
                )
                if diff_agent:
                    reasons.append("cross-agent")
                if far_in_time:
                    reasons.append(f"{round(gap_days)}d apart")

                scored.append((
                    total_score,
                    gap_days,
                    cid,
                    {
                        "id": cid,
                        "title": str(cand.get("title") or cid),
                        "agent": str(cand.get("agent") or "hermes"),
                        "project": str(cand.get("project") or ""),
                        "start": cand.get("start"),
                        "end": cand.get("end"),
                        "cluster_id": cand.get("cluster_id"),
                        "cluster_label": str((cand_cluster or {}).get("label") or ""),
                        "score": round(total_score, 3),
                        "cross_agent": diff_agent,
                        "gap_days": round(gap_days, 2),
                        "time_gap_label": _format_time_gap_label(anchor_ts, cand_ts),
                        "reasons": reasons[:4],
                        "shared_terms": shared_tokens[:5],
                    },
                ))

            scored.sort(key=lambda item: (-item[0], -item[1], item[2]))
            return {
                "session_id": sid,
                "limit": limit_val,
                "rhymes": [item[3] for item in scored[:limit_val]],
            }


class FavoriteProblemsStore:
    """Thread-safe JSON store for Feynman's 5-12 Standing Questions."""

    def __init__(
        self,
        path: Path | str = DEFAULT_FAVORITE_PROBLEMS_PATH,
        *,
        clock: Callable[[], float] = time.time,
        seed_defaults: bool = True,
    ):
        self.path = Path(path)
        self.clock = clock
        self.seed_defaults = bool(seed_defaults)
        self._lock = threading.RLock()
        self._seeded_cache: list[dict[str, object]] | None = None

    @staticmethod
    def _clean_question(value: object) -> str:
        if not isinstance(value, str):
            raise ValueError("question must be a string")
        cleaned = FAVORITE_CONTROL_RE.sub(" ", value)
        cleaned = " ".join(cleaned.split()).strip()
        if len(cleaned) < 3:
            raise ValueError("question must be at least 3 characters")
        if len(cleaned) > MAX_FAVORITE_PROBLEM_LENGTH:
            raise ValueError(f"question must be at most {MAX_FAVORITE_PROBLEM_LENGTH} characters")
        return cleaned

    @staticmethod
    def _validate_id(value: object) -> str:
        if not isinstance(value, str) or not FAVORITE_ID_RE.fullmatch(value.strip()):
            raise ValueError("id must be a valid standing question identifier")
        return value.strip()

    @staticmethod
    def _make_id(question: str, existing_ids: set[str]) -> str:
        slug = re.sub(r"[^a-z0-9]+", "-", question.lower()).strip("-")[:24].strip("-")
        digest = hashlib.sha256(question.encode("utf-8")).hexdigest()[:8]
        base = f"fp-{slug}-{digest}" if slug else f"fp-{digest}"
        candidate = base[:64]
        suffix = 2
        while candidate in existing_ids:
            tail = f"-{suffix}"
            candidate = base[: 64 - len(tail)] + tail
            suffix += 1
        return candidate

    def _build_seed_items(self) -> list[dict[str, object]]:
        if not self.seed_defaults:
            return []
        if self._seeded_cache is None:
            now_ts = round(float(self.clock()), 3)
            items: list[dict[str, object]] = []
            seen: set[str] = set()
            for idx, text in enumerate(DEFAULT_FAVORITE_PROBLEMS, start=1):
                qid = f"fp-seed-{idx}"
                seen.add(qid)
                items.append({
                    "id": qid,
                    "question": text,
                    "created_at": now_ts,
                    "updated_at": now_ts,
                })
            self._seeded_cache = items
        return [dict(item) for item in self._seeded_cache]

    def _normalize_loaded(self, raw: object) -> list[dict[str, object]]:
        records = raw.get("questions") if isinstance(raw, dict) else raw
        if not isinstance(records, list):
            return []
        items: list[dict[str, object]] = []
        seen_ids: set[str] = set()
        now_ts = round(float(self.clock()), 3)
        for entry in records[:MAX_FAVORITE_PROBLEMS]:
            if isinstance(entry, str):
                text = self._clean_question(entry)
                qid = self._make_id(text, seen_ids)
                created = now_ts
                updated = now_ts
            elif isinstance(entry, dict):
                try:
                    text = self._clean_question(entry.get("question"))
                except ValueError:
                    continue
                raw_id = entry.get("id")
                if isinstance(raw_id, str) and FAVORITE_ID_RE.fullmatch(raw_id.strip()) and raw_id.strip() not in seen_ids:
                    qid = raw_id.strip()
                else:
                    qid = self._make_id(text, seen_ids)
                created = _finite_timestamp(entry.get("created_at")) or now_ts
                updated = _finite_timestamp(entry.get("updated_at")) or created
            else:
                continue
            seen_ids.add(qid)
            items.append({
                "id": qid,
                "question": text,
                "created_at": round(created, 3),
                "updated_at": round(updated, 3),
            })
        return items

    def _read_locked(self) -> list[dict[str, object]]:
        if self.path.is_symlink():
            raise ValueError("favorite-problems store path cannot be a symlink")
        if not self.path.exists():
            return self._build_seed_items()
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return []
        return self._normalize_loaded(raw)

    def _write_locked(self, items: list[dict[str, object]]) -> None:
        if self.path.is_symlink():
            raise ValueError("favorite-problems store path cannot be a symlink")
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "version": 1,
            "questions": items,
        }
        tmp = self.path.with_name(f".{self.path.name}.{os.getpid()}.tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, self.path)

    def list_questions(self) -> dict[str, object]:
        with self._lock:
            items = self._read_locked()
            return {
                "questions": items,
                "min_recommended": MIN_RECOMMENDED_FAVORITE_PROBLEMS,
                "max_count": MAX_FAVORITE_PROBLEMS,
            }

    def add_question(self, question: object) -> dict[str, object]:
        text = self._clean_question(question)
        with self._lock:
            items = self._read_locked()
            if len(items) >= MAX_FAVORITE_PROBLEMS:
                raise ValueError(f"maximum {MAX_FAVORITE_PROBLEMS} standing questions allowed")
            lowered = text.lower()
            if any(str(item.get("question") or "").lower() == lowered for item in items):
                raise ValueError("standing question already exists")
            existing_ids = {str(item["id"]) for item in items}
            now_ts = round(float(self.clock()), 3)
            created = {
                "id": self._make_id(text, existing_ids),
                "question": text,
                "created_at": now_ts,
                "updated_at": now_ts,
            }
            items.append(created)
            self._write_locked(items)
            return {
                "ok": True,
                "action": "add",
                "question": created,
                "questions": items,
                "min_recommended": MIN_RECOMMENDED_FAVORITE_PROBLEMS,
                "max_count": MAX_FAVORITE_PROBLEMS,
            }

    def update_question(self, question_id: object, question: object) -> dict[str, object]:
        qid = self._validate_id(question_id)
        text = self._clean_question(question)
        with self._lock:
            items = self._read_locked()
            lowered = text.lower()
            target = None
            for item in items:
                if item["id"] == qid:
                    target = item
                elif str(item.get("question") or "").lower() == lowered:
                    raise ValueError("standing question already exists")
            if target is None:
                raise ValueError(f"unknown standing question id: {qid}")
            target["question"] = text
            target["updated_at"] = round(float(self.clock()), 3)
            self._write_locked(items)
            return {
                "ok": True,
                "action": "update",
                "question": dict(target),
                "questions": items,
                "min_recommended": MIN_RECOMMENDED_FAVORITE_PROBLEMS,
                "max_count": MAX_FAVORITE_PROBLEMS,
            }

    def delete_question(self, question_id: object) -> dict[str, object]:
        qid = self._validate_id(question_id)
        with self._lock:
            items = self._read_locked()
            remaining = [item for item in items if item["id"] != qid]
            if len(remaining) == len(items):
                raise ValueError(f"unknown standing question id: {qid}")
            self._write_locked(remaining)
            return {
                "ok": True,
                "action": "delete",
                "deleted_id": qid,
                "questions": remaining,
                "min_recommended": MIN_RECOMMENDED_FAVORITE_PROBLEMS,
                "max_count": MAX_FAVORITE_PROBLEMS,
            }

    def mutate(self, payload: dict[str, object]) -> dict[str, object]:
        if not isinstance(payload, dict):
            raise ValueError("JSON body must be an object")
        raw_action = payload.get("action")
        if raw_action is None:
            action = "update" if (payload.get("id") is not None and "question" in payload) else "add"
        elif isinstance(raw_action, str):
            action = raw_action.strip().lower()
        else:
            raise ValueError("action must be a string")

        if action == "add":
            return self.add_question(payload.get("question"))
        if action == "update":
            return self.update_question(payload.get("id"), payload.get("question"))
        if action == "delete":
            return self.delete_question(payload.get("id"))
        raise ValueError("action must be add, update, or delete")


class WisdomService:
    """Coordinates graph lookup, transcript extraction, lenses, and shelves."""

    def __init__(
        self,
        graph: LocalGraphIndex | None = None,
        personas: PersonaPool | None = None,
        reader: SessionTranscriptReader | None = None,
        shelf: LibraryShelf | None = None,
        lens: LensRotator | None = None,
        delta_collector: LiveDeltaCollector | None = None,
        graph_refresher: GraphRefresher | None = None,
        refresher: SessionMemoryRefresher | None = None,
        favorite_problems: FavoriteProblemsStore | None = None,
        favorite_problems_path: Path | str | None = None,
        stream_interval: float = 10.0,
        clock: Callable[[], float] = time.time,
    ):
        self.graph = graph or LocalGraphIndex()
        self.personas = personas or PersonaPool()
        self.reader = reader or SessionTranscriptReader()
        self.shelf = shelf or LibraryShelf()
        self._lens = lens
        self.delta_collector = delta_collector or LiveDeltaCollector()
        self.graph_refresher = graph_refresher or GraphRefresher(
            graph_path=self.graph.path,
            on_complete=self.reload_graph,
        )
        self.refresher = refresher or SessionMemoryRefresher(
            reader=self.reader,
            graph_path=self.graph.path,
            delta_collector=self.delta_collector,
            lens_provider=self.lens,
        )
        self.favorite_problems = favorite_problems or FavoriteProblemsStore(
            favorite_problems_path if favorite_problems_path is not None else DEFAULT_FAVORITE_PROBLEMS_PATH,
            clock=clock,
        )
        self.stream_interval = max(0.05, float(stream_interval))
        self.clock = clock

    def lens(self) -> LensRotator:
        if self._lens is None:
            self._lens = LensRotator()
        return self._lens

    def list_personas(self) -> list[dict[str, object]]:
        return self.personas.list_personas()

    def search(self, query: str) -> dict[str, object]:
        return self.graph.search(query)

    def curate(self, payload: dict[str, object]) -> dict[str, object]:
        raw_session_ids = payload.get("session_ids") if isinstance(payload.get("session_ids"), list) else None
        strict_slice = bool(payload.get("strict_slice"))
        extra_known_ids: set[str] = set()
        if raw_session_ids:
            missing_from_graph = [str(s) for s in raw_session_ids if s and str(s) not in self.graph.nodes]
            if missing_from_graph:
                live_sessions = self.live_delta(since=0.0).get("sessions") or []
                extra_known_ids = {
                    str(item.get("id"))
                    for item in live_sessions
                    if isinstance(item, dict) and item.get("id")
                }
        ids = self.graph.resolve_slice(
            cluster_id=payload.get("cluster_id"),
            session_ids=raw_session_ids,
            limit=int(payload.get("limit") or 10),
            exact=strict_slice,
            extra_known_ids=extra_known_ids,
        )
        if not ids:
            raise ValueError("no sessions found for the requested cluster/session slice")
        transcript = self.reader.read_slice(ids)
        if not transcript["excerpts"]:
            raise ValueError("resolved slice produced no readable transcript excerpts")
        blocks = self.lens().curate_blocks(transcript["excerpts"])
        topic_parts = []
        if payload.get("cluster_id"):
            cluster = self.graph.clusters.get(str(payload.get("cluster_id"))) or {}
            topic_parts.append(str(cluster.get("label") or ""))
        topic_parts.extend(str(s.get("title") or "") for s in transcript["sessions"])
        topic_parts.extend(str(b.get("title") or "") + "\n" + str(b.get("thought") or "") for b in blocks)
        matched = self.personas.match_contrasting("\n".join(topic_parts), k=3)
        return {
            "session_ids": ids,
            "sessions": [
                {k: v for k, v in item.items() if k != "excerpts"}
                for item in transcript["sessions"]
            ],
            "missing": transcript["missing"],
            "truncated": transcript["truncated"],
            "bounds": transcript["bounds"],
            "blocks": blocks,
            "personas": [p.metadata() for p in matched],
            "lane": self.lens().lane_info,
        }

    def reframe(self, payload: dict[str, object]) -> dict[str, object]:
        blocks = payload.get("blocks")
        if not isinstance(blocks, list):
            raise ValueError("blocks must be a list")
        slug = str(payload.get("persona_slug") or "")
        mode = str(payload.get("mode") or "breakthrough")
        if mode not in ("breakthrough", "story", "critique"):
            raise ValueError("mode must be breakthrough, story, or critique")
        prompt_style = str(payload.get("prompt_style") or "").strip().lower()
        if prompt_style not in ("", "standard", "contradiction_resolution"):
            raise ValueError("prompt_style must be standard or contradiction_resolution")
        persona = self.personas.get_persona(slug)
        output = self.lens().rotate_lens(blocks, persona, mode, prompt_style=prompt_style)
        return {
            mode: output,
            "mode": mode,
            "prompt_style": prompt_style or "standard",
            "persona": self.personas.get_persona(slug) | {"body": ""},
            "lane": self.lens().lane_info,
        }

    def save(self, payload: dict[str, object]) -> dict[str, object]:
        title = str(payload.get("title") or "")
        content = str(payload.get("content") or "")
        metadata = dict(payload.get("metadata")) if isinstance(payload.get("metadata"), dict) else {}
        if isinstance(payload.get("parent_session_ids"), list) and "parent_session_ids" not in metadata:
            metadata["parent_session_ids"] = payload["parent_session_ids"]
        if "parent_session_ids" in metadata:
            metadata["parent_session_ids"] = self.shelf.normalize_parent_ids(metadata.get("parent_session_ids"))
        path = self.shelf.save(title, content, metadata)
        synthesis = None
        if metadata.get("parent_session_ids"):
            try:
                text = self.shelf.read_shelf(path.name)
                synthesis = self.shelf.synthesis_record(path.name, text)
            except (OSError, ValueError):
                synthesis = None
        return {"path": str(path), "filename": path.name, "synthesis": synthesis}

    def shelves(self) -> list[dict[str, object]]:
        return self.shelf.list_shelves()

    def syntheses(self) -> list[dict[str, object]]:
        return self.shelf.list_syntheses()

    def reload_graph(self) -> tuple[float | None, int]:
        return self.graph.reload()

    def live_delta(self, since: float | None = None) -> dict[str, object]:
        graph_generated_at = self.graph.generated_at
        target_since = graph_generated_at if since is None else since
        return self.delta_collector.collect(
            since=target_since,
            graph_generated_at=graph_generated_at,
        )

    def refresh_graph(self) -> dict[str, object]:
        return self.graph_refresher.trigger()

    def refresh_status(self) -> dict[str, object]:
        return self.graph_refresher.status()

    def away_brief(self, limit: int = AWAY_MAX_THREADS) -> dict[str, object]:
        return self.graph.away_brief(now=float(self.clock()), limit=limit)

    def thought_rhymes(
        self,
        session_id: str,
        limit: int = THOUGHT_RHYMES_DEFAULT_LIMIT,
    ) -> dict[str, object]:
        sid = (session_id or "").strip()
        if not sid:
            raise ValueError("session_id must be a non-empty string")
        extra_sessions: list[dict[str, object]] = []
        if sid not in self.graph.nodes:
            live_sessions = self.live_delta(since=0.0).get("sessions") or []
            extra_sessions = [
                item for item in live_sessions
                if isinstance(item, dict) and item.get("id")
            ]
        return self.graph.thought_rhymes(sid, limit=limit, extra_sessions=extra_sessions)

    def list_favorite_problems(self) -> dict[str, object]:
        return self.favorite_problems.list_questions()

    def mutate_favorite_problems(self, payload: dict[str, object]) -> dict[str, object]:
        return self.favorite_problems.mutate(payload)

    def refresh_session(self, payload: dict[str, object]) -> dict[str, object]:
        raw_id = payload.get("session_id")
        if not isinstance(raw_id, str) or not raw_id.strip():
            raise ValueError("session_id must be a non-empty string")
        session_id = raw_id.strip()
        mode = payload.get("mode", "deep")
        if not isinstance(mode, str) or mode not in ("fast", "deep"):
            raise ValueError("mode must be 'fast' or 'deep'")
        known = session_id in self.graph.nodes
        if not known:
            live_sessions = self.live_delta(since=0.0).get("sessions") or []
            known = any(isinstance(item, dict) and item.get("id") == session_id for item in live_sessions)
        if not known:
            raise ValueError(f"unknown session_id: {session_id}")
        return self.refresher.refresh(session_id, mode=mode)


class WisdomRequestHandler(SimpleHTTPRequestHandler):
    """HTTP handler bound to one WisdomService instance by the server factory."""

    service: WisdomService
    stop_event: threading.Event | None = None

    def __init__(
        self,
        *args,
        service: WisdomService | None = None,
        stop_event: threading.Event | None = None,
        directory: str | None = None,
        **kwargs,
    ):
        if service is not None:
            self.service = service
        if stop_event is not None:
            self.stop_event = stop_event
        super().__init__(*args, directory=directory or str(WEB_ROOT), **kwargs)

    def log_message(self, fmt: str, *args) -> None:
        print(f"{self.address_string()} - {fmt % args}")

    def guess_type(self, path: str) -> str:
        suffix = Path(urllib.parse.urlparse(path).path).suffix.lower()
        return {
            ".js": "text/javascript; charset=utf-8",
            ".mjs": "text/javascript; charset=utf-8",
            ".html": "text/html; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".json": "application/json; charset=utf-8",
            ".spz": "application/octet-stream",
            ".worker.js": "text/javascript; charset=utf-8",
        }.get(suffix, super().guess_type(path))

    def _json(self, status: int, payload: object) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _error(self, status: int, message: str) -> None:
        self._json(status, {"error": message})

    def _browser_boundary_ok(self) -> bool:
        host = (self.headers.get("Host") or "").split(":", 1)[0].lower()
        if host not in {"127.0.0.1", "localhost"}:
            return False
        origin = self.headers.get("Origin")
        if origin:
            origin_host = (urllib.parse.urlparse(origin).hostname or "").lower()
            if origin_host not in {"127.0.0.1", "localhost"}:
                return False
        return True

    def _read_json_body(self) -> dict[str, object]:
        content_type = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
        if content_type != "application/json":
            raise ValueError("POST APIs require Content-Type: application/json")
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        if length > MAX_API_BODY_BYTES:
            raise ValueError(f"request body too large; max {MAX_API_BODY_BYTES} bytes")
        raw = self.rfile.read(length)
        value = json.loads(raw.decode("utf-8"))
        if not isinstance(value, dict):
            raise ValueError("JSON body must be an object")
        return value

    @staticmethod
    def _parse_optional_since(raw_since: str | None) -> float | None:
        if raw_since is None or not raw_since.strip():
            return None
        try:
            value = float(raw_since)
        except ValueError as exc:
            raise ValueError("since must be a valid unix timestamp") from exc
        if not math.isfinite(value) or value < 0:
            raise ValueError("since must be a finite non-negative unix timestamp")
        return value

    @staticmethod
    def _delta_fingerprint(payload: dict[str, object]) -> tuple[object, ...]:
        sessions = payload.get("sessions")
        session_sig = tuple(
            (item.get("id"), item.get("end"), item.get("size"), item.get("live"), item.get("title"))
            for item in (sessions if isinstance(sessions, list) else ())
            if isinstance(item, dict)
        )
        return (payload.get("graph_generated_at"), session_sig)

    def _write_sse(self, text: str) -> None:
        self.wfile.write(text.encode("utf-8"))
        self.wfile.flush()

    def _handle_live_stream(self, since: float | None = None) -> None:
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()
        self.close_connection = True

        stop_event = self.stop_event
        interval = max(0.05, float(self.service.stream_interval))
        try:
            initial = self.service.live_delta(since=since)
            last_fp = self._delta_fingerprint(initial)
            self._write_sse(f"event: delta\ndata: {json.dumps(initial, ensure_ascii=False)}\n\n")
            while not (stop_event and stop_event.is_set()):
                if stop_event is not None:
                    if stop_event.wait(interval):
                        break
                else:
                    time.sleep(interval)
                current = self.service.live_delta(since=since)
                fp = self._delta_fingerprint(current)
                if fp != last_fp:
                    last_fp = fp
                    self._write_sse(f"event: delta\ndata: {json.dumps(current, ensure_ascii=False)}\n\n")
                else:
                    self._write_sse(": heartbeat\n\n")
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            return

    def _read_since_param(self, parsed: urllib.parse.ParseResult) -> float | None:
        params = urllib.parse.parse_qs(parsed.query)
        raw_since = (params.get("since") or [None])[0]
        return self._parse_optional_since(raw_since)

    def do_GET(self) -> None:  # noqa: N802 - stdlib handler naming
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/api/personas":
            self._json(200, {"personas": self.service.list_personas()})
            return
        if parsed.path == "/api/search":
            params = urllib.parse.parse_qs(parsed.query)
            self._json(200, self.service.search((params.get("q") or [""])[0]))
            return
        if parsed.path in {"/api/away-brief", "/api/favorite-problems", "/api/live-delta", "/api/live-stream", "/api/refresh-status", "/api/shelves", "/api/syntheses", "/api/thought-rhymes"} or parsed.path.startswith("/api/shelves/"):
            if not self._browser_boundary_ok():
                self._error(403, "forbidden host or origin")
                return
        if parsed.path == "/api/thought-rhymes":
            params = urllib.parse.parse_qs(parsed.query)
            session_id = (params.get("session_id") or [""])[0].strip()
            raw_limit = (params.get("limit") or [None])[0]
            limit = THOUGHT_RHYMES_DEFAULT_LIMIT
            if raw_limit is not None and raw_limit.strip():
                try:
                    limit = int(raw_limit)
                except ValueError:
                    self._error(400, "limit must be an integer")
                    return
                if limit < 1 or limit > THOUGHT_RHYMES_MAX_LIMIT:
                    self._error(400, f"limit must be between 1 and {THOUGHT_RHYMES_MAX_LIMIT}")
                    return
            try:
                self._json(200, self.service.thought_rhymes(session_id, limit=limit))
            except ValueError as exc:
                self._error(400, str(exc))
            return
        if parsed.path == "/api/favorite-problems":
            try:
                self._json(200, self.service.list_favorite_problems())
            except ValueError as exc:
                self._error(400, str(exc))
            return
        if parsed.path == "/api/away-brief":
            params = urllib.parse.parse_qs(parsed.query)
            raw_limit = (params.get("limit") or [None])[0]
            limit = AWAY_MAX_THREADS
            if raw_limit is not None and raw_limit.strip():
                try:
                    limit = int(raw_limit)
                except ValueError:
                    self._error(400, "limit must be an integer")
                    return
                if limit < 1 or limit > AWAY_MAX_THREADS:
                    self._error(400, f"limit must be between 1 and {AWAY_MAX_THREADS}")
                    return
            self._json(200, self.service.away_brief(limit=limit))
            return
        if parsed.path in {"/api/live-delta", "/api/live-stream"}:
            try:
                since = self._read_since_param(parsed)
            except ValueError as exc:
                self._error(400, str(exc))
                return
            if parsed.path == "/api/live-delta":
                self._json(200, self.service.live_delta(since=since))
            else:
                self._handle_live_stream(since=since)
            return
        if parsed.path == "/api/refresh-status":
            self._json(200, self.service.refresh_status())
            return
        if parsed.path == "/api/shelves":
            self._json(200, {"shelves": self.service.shelves()})
            return
        if parsed.path == "/api/syntheses":
            self._json(200, {"syntheses": self.service.syntheses()})
            return
        if parsed.path.startswith("/api/shelves/"):
            if not self._browser_boundary_ok():
                self._error(403, "forbidden host or origin")
                return
            suffix = parsed.path[len("/api/shelves/"):]
            try:
                filename = urllib.parse.unquote(suffix, errors="strict")
                content = self.service.shelf.read_shelf(filename)
            except ValueError as exc:
                self._error(400, str(exc))
                return
            except FileNotFoundError:
                self._error(404, "shelf not found")
                return
            self._json(200, {"filename": filename, "content": content})
            return
        if parsed.path == "/api/session-media":
            if not self._browser_boundary_ok():
                self._error(403, "forbidden host or origin")
                return
            params = urllib.parse.parse_qs(parsed.query)
            session_id = (params.get("session_id") or [""])[0].strip()
            raw_idx = (params.get("idx") or ["0"])[0].strip()
            if not session_id:
                self._error(400, "session_id must be a non-empty string")
                return
            try:
                idx = int(raw_idx)
            except ValueError:
                self._error(400, "idx must be a non-negative integer")
                return
            if idx < 0:
                self._error(400, "idx must be a non-negative integer")
                return
            try:
                media_path = self.service.refresher.resolve_media_file(session_id, idx)
                data = media_path.read_bytes()
            except ValueError as exc:
                self._error(400, str(exc))
                return
            except FileNotFoundError:
                self._error(404, "session media not found")
                return
            content_type = {
                ".png": "image/png",
                ".jpg": "image/jpeg",
                ".jpeg": "image/jpeg",
                ".webp": "image/webp",
            }.get(media_path.suffix.lower())
            if not content_type:
                self._error(404, "unsupported media type")
                return
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(data)
            return
        if parsed.path.startswith("/api/"):
            self._error(404, "unknown API endpoint")
            return
        super().do_GET()

    def do_POST(self) -> None:  # noqa: N802 - stdlib handler naming
        parsed = urllib.parse.urlparse(self.path)
        if not parsed.path.startswith("/api/"):
            self._error(404, "unknown endpoint")
            return
        if not self._browser_boundary_ok():
            self._error(403, "forbidden host or origin")
            return
        try:
            payload = self._read_json_body()
            if parsed.path == "/api/curate":
                self._json(200, self.service.curate(payload))
            elif parsed.path == "/api/reframe":
                self._json(200, self.service.reframe(payload))
            elif parsed.path == "/api/save":
                self._json(200, self.service.save(payload))
            elif parsed.path == "/api/refresh-graph":
                self._json(200, self.service.refresh_graph())
            elif parsed.path == "/api/refresh-session":
                self._json(200, self.service.refresh_session(payload))
            elif parsed.path == "/api/favorite-problems":
                self._json(200, self.service.mutate_favorite_problems(payload))
            else:
                self._error(404, "unknown API endpoint")
        except LensError as exc:
            self._error(503, str(exc))
        except (ValueError, KeyError, json.JSONDecodeError) as exc:
            self._error(400, str(exc))
        except Exception as exc:  # server boundary: report rather than crash a worker thread
            self._error(500, f"internal wisdom-server error: {type(exc).__name__}: {exc}")


class WisdomServer:
    """Owning wrapper for a loopback ThreadingHTTPServer."""

    def __init__(self, port: int = 8814, service: WisdomService | None = None, web_root: Path = WEB_ROOT):
        self.service = service or WisdomService()
        self.web_root = Path(web_root)
        self._stop_event = threading.Event()
        service = self.service
        stop_event = self._stop_event

        class Handler(WisdomRequestHandler):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, service=service, stop_event=stop_event, directory=str(web_root), **kwargs)

        self.handler_class = Handler
        self.httpd = ThreadingHTTPServer(("127.0.0.1", int(port)), Handler)

    @property
    def port(self) -> int:
        return int(self.httpd.server_address[1])

    def serve_forever(self) -> None:
        host, port = self.httpd.server_address
        print(f"wisdom_server serving {self.web_root} + APIs on http://{host}:{port}")
        self.httpd.serve_forever()

    def shutdown(self) -> None:
        self._stop_event.set()
        self.httpd.shutdown()

    def close(self) -> None:
        self._stop_event.set()
        self.httpd.server_close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8814, help="loopback port (default: 8814)")
    args = parser.parse_args(argv)
    server = WisdomServer(port=args.port)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
