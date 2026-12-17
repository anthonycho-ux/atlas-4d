#!/usr/bin/env python3
"""Extract local-only semantic session + idea-cluster index into web/local-graph.json.

Unlike extract.py (which produces the redacted, publishable web/graph.json),
this script builds a localhost-only navigator index with real titles, short
summaries, resume commands, 3D semantic GPS coordinates, semantic k-NN edges,
and emergent topic clusters across Hermes, Devin, Claude Code, and Mac Aside.

All SQLite stores are opened strictly read-only (?mode=ro).
"""

import argparse
import hashlib
import json
import math
import os
import re
import socket
import time
import urllib.error
import urllib.request
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
from scipy import sparse
from scipy.sparse.linalg import svds

try:
    from wisdom_library import LocalGatewayLane
except Exception:
    LocalGatewayLane = None

from extract import (
    CLAUDE_ROOT,
    DEVIN_DB,
    HERMES_DB,
    basename_project,
    build_edges,
    connect_readonly,
    decode_claude_project_path,
    finite_time,
    parse_iso_timestamp,
)

ROOT = Path(__file__).resolve().parent
OUT = ROOT / "web" / "local-graph.json"
CLUSTER_NAME_CACHE = ROOT / "out" / "syntheses" / "cluster-name-cache.json"
GATEWAY_HOST = "127.0.0.1"
GATEWAY_PORT = 3425
ASIDE_EXTRACTED_DIR = Path.home() / "Projects" / "agent-mindmap" / "extract" / "out" / "aside"

TOKEN_RE = re.compile(r"[a-z0-9][a-z0-9_-]{1,30}")
WHITESPACE_RE = re.compile(r"\s+")
TAG_PREFIX_RE = re.compile(r"^(?:\s*(?:<[^>]{1,120}>|\[[^\]]{1,80}\])\s*)+")
SHORT_TECH = frozenset({
    "ai", "ui", "ux", "db", "pr", "ci", "cd", "os", "vm", "ml",
    "js", "ts", "py", "go", "qt", "3d", "4d", "vr", "ar", "sh",
})
ACRONYM_MAP = {
    "spx": "SPX", "ai": "AI", "gpu": "GPU", "kni": "KNI", "cra": "CRA",
    "api": "API", "4d": "4D", "3d": "3D", "mcp": "MCP", "vm": "VM",
    "sql": "SQL", "ibkr": "IBKR", "ui": "UI", "ux": "UX", "cli": "CLI",
    "css": "CSS", "ml": "ML", "vr": "VR", "ar": "AR", "spz": "SPZ",
    "rgb": "RGB", "os": "OS", "db": "DB", "pr": "PR", "ci": "CI",
    "cd": "CD", "js": "JS", "ts": "TS", "py": "PY", "qt": "QT",
}
STOPWORDS = frozenset({
    "the", "and", "for", "with", "that", "this", "from", "into", "are", "was",
    "were", "have", "has", "had", "not", "but", "you", "your", "can", "will",
    "use", "using", "used", "session", "sessions", "user", "agent", "asks",
    "file", "files", "code", "project", "projects", "work", "make", "need",
    "want", "check", "run", "running", "one", "two", "all", "new", "how",
    "what", "when", "where", "why", "which", "then", "than", "also", "just",
    "more", "some", "only", "about", "there", "their", "they", "them", "been",
    "being", "does", "did", "doing", "out", "over", "after", "before",
    "between", "through", "other", "unknown", "aside",
    # Non-topical filler / path / timestamp / meta tokens
    "acho", "home", "users", "tmp", "json", "jsonl", "txt", "log", "md",
    "nov", "oct", "dec", "sep", "aug", "jul", "jun", "2026", "2025", "daily",
    "say", "reply", "context", "request", "verbatim", "relays", "subagent",
    "tool", "tools", "chat", "message", "messages", "prompt", "prompts",
    "task", "tasks", "please", "help", "like", "status", "test", "tests",
    "update", "fix", "build", "read", "write", "list", "show", "open",
    "start", "stop", "get", "set", "add", "old", "first", "last", "next",
    "back", "still", "most", "very", "good", "best", "fine", "sure", "okay",
    "yes", "none", "null", "true", "false", "error", "failed", "success",
    "done", "ready", "active", "local", "remote", "auto", "default", "config",
    "data", "info", "note", "notes", "plan", "report", "summary", "review",
    "audit", "sync", "pull", "push", "watch", "watches", "routine", "manifest",
    "routine-manifest", "meta-tick", "tick", "ms", "org", "com", "http",
    "https", "www", "html", "pdf", "png", "jpg", "mp4", "csv", "sql", "yaml",
    "toml", "xml", "api", "cli", "app", "web", "src", "out", "bin", "lib",
    "dev", "prod", "main", "master", "branch", "commit", "repo",
    "on", "to", "in", "of", "is", "at", "by", "or", "an", "as", "no", "it",
    "my", "we", "up", "do", "be", "so", "if", "via", "per",
    # Formatting / generic clutter tokens
    "indented", "below", "above", "merged", "scheduled", "results",
    "factor", "tagging", "verify", "model", "desk",
})


def strip_leading_tags(value):
    if not value:
        return ""
    return TAG_PREFIX_RE.sub("", str(value)).strip()


def clean_text(value, limit=220, fallback="", strip_tags=False):
    if not value:
        return fallback
    raw = strip_leading_tags(value) if strip_tags else str(value)
    text = WHITESPACE_RE.sub(" ", raw).strip()
    if not text:
        return fallback
    if len(text) > limit:
        return text[: limit - 1].rstrip() + "…"
    return text


HOME_DIR = str(Path.home()).rstrip("/")


def local_project(path):
    """basename_project, but show the home directory as '~' instead of the username."""
    if path and str(path).rstrip("/") == HOME_DIR:
        return "~"
    return basename_project(path)


def fallback_session_title(proj, agent_label, start_ts):
    date_ymd = datetime.fromtimestamp(start_ts, tz=timezone.utc).strftime("%Y-%m-%d")
    if proj and proj not in ("unknown", "other", "Work", "Projects"):
        return f"{proj} · {date_ymd}"
    return f"{agent_label} · {date_ymd}"


def extract_claude_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict) and item.get("type") == "text":
                parts.append(str(item.get("text") or ""))
        return " ".join(parts)
    return ""


def load_hermes_local(now_ts):
    nodes = []
    parent_links = []
    delegation_links = []
    con = connect_readonly(HERMES_DB)
    try:
        rows = list(
            con.execute(
                """
                SELECT id, source, parent_session_id, started_at, ended_at,
                       message_count, tool_call_count, title, cwd, git_repo_root,
                       last_activity_at
                FROM sessions
                """
            )
        )
        # Fetch first user message per session for summary / fallback title.
        first_user = {}
        for session_id, content in con.execute(
            """
            SELECT m.session_id, m.content
            FROM messages m
            INNER JOIN (
                SELECT session_id, MIN(id) AS min_id
                FROM messages
                WHERE role = 'user' AND content IS NOT NULL AND length(trim(content)) > 0
                GROUP BY session_id
            ) first ON m.id = first.min_id
            """
        ):
            first_user[session_id] = clean_text(content, limit=240, strip_tags=True)

        ids = {row[0] for row in rows}
        key_to_id = {
            sk: sid
            for sk, sid in con.execute(
                "SELECT session_key, id FROM sessions WHERE session_key IS NOT NULL"
            )
        }
        skipped_empty = 0
        kept_ids = set()
        for (
            session_id, source, parent_id, started_at, ended_at,
            msg_count, tool_count, title, cwd, git_repo_root, last_activity_at
        ) in rows:
            start = finite_time(started_at)
            if start is None:
                continue
            end = finite_time(ended_at) or finite_time(last_activity_at) or start
            if end < start:
                end = start
            proj = local_project(git_repo_root or cwd)
            snippet = first_user.get(session_id, "")
            # Empty shells (cron launches / chats that never ran) carry no
            # content to title, place, or cluster; leave them off the map.
            if not int(msg_count or 0) and not int(tool_count or 0) and not title and not snippet:
                skipped_empty += 1
                continue
            kept_ids.add(session_id)
            fb = fallback_session_title(proj, f"hermes {source or 'cli'}", start)
            real_title = (
                clean_text(title, limit=96, strip_tags=True)
                or clean_text(snippet, limit=72, strip_tags=True)
                or fb
            )
            size = int(msg_count or 0) + int(tool_count or 0)
            nodes.append({
                "id": f"hermes:{session_id}",
                "agent": "hermes",
                "title": real_title,
                "summary": snippet or real_title,
                "project": proj,
                "cwd": cwd or git_repo_root or "",
                "start": round(start, 3),
                "end": round(end, 3),
                "size": size,
                "source": source or "unknown",
                "live": (now_ts - end) <= 600,
                "resume_cmd": f"hermes --resume {session_id}",
                "tags": [],
                "_raw_project": proj,
                "_raw_id": session_id,
            })
            if parent_id in ids and parent_id != session_id:
                parent_links.append((session_id, parent_id))
        parent_links = [(c, p) for c, p in parent_links if c in kept_ids and p in kept_ids]

        for origin_session, origin_session_id, parent_session_id in con.execute(
            "SELECT origin_session, origin_session_id, parent_session_id FROM async_delegations"
        ):
            origin_id = (
                origin_session_id if origin_session_id in ids
                else origin_session if origin_session in ids
                else key_to_id.get(origin_session)
            )
            child_id = parent_session_id if parent_session_id in ids else None
            if origin_id and child_id and origin_id != child_id \
                    and origin_id in kept_ids and child_id in kept_ids:
                delegation_links.append((child_id, origin_id))
    finally:
        con.close()
    return nodes, parent_links, delegation_links, skipped_empty


def load_devin_local(now_ts):
    nodes = []
    con = connect_readonly(DEVIN_DB)
    try:
        counts = dict(con.execute("SELECT session_id, COUNT(*) FROM message_nodes GROUP BY session_id"))
        first_prompts = {}
        for session_id, content in con.execute(
            """
            SELECT p.session_id, p.content
            FROM prompt_history p
            INNER JOIN (
                SELECT session_id, MIN(id) AS min_id
                FROM prompt_history
                WHERE is_shell = 0 AND content IS NOT NULL AND length(trim(content)) > 0
                GROUP BY session_id
            ) first ON p.id = first.min_id
            """
        ):
            first_prompts[session_id] = clean_text(content, limit=240)

        for session_id, working_dir, created_at, last_activity_at, title in con.execute(
            "SELECT id, working_directory, created_at, last_activity_at, title FROM sessions"
        ):
            start = finite_time(created_at)
            if start is None:
                continue
            end = finite_time(last_activity_at) or start
            if end < start:
                end = start
            proj = local_project(working_dir)
            snippet = first_prompts.get(session_id, "")
            fb = fallback_session_title(proj, "devin", start)
            real_title = (
                clean_text(title, limit=96, strip_tags=True)
                or clean_text(snippet, limit=72, strip_tags=True)
                or fb
            )
            nodes.append({
                "id": f"devin:{session_id}",
                "agent": "devin",
                "title": real_title,
                "summary": snippet or real_title,
                "project": proj,
                "cwd": working_dir or "",
                "start": round(start, 3),
                "end": round(end, 3),
                "size": int(counts.get(session_id, 0)),
                "source": "devin-cli",
                "live": (now_ts - end) <= 600,
                "resume_cmd": f"devin --resume {session_id}",
                "tags": [],
                "_raw_project": proj,
                "_raw_id": session_id,
            })
    finally:
        con.close()
    return nodes


def load_claude_local(now_ts):
    nodes = []
    if not CLAUDE_ROOT.is_dir():
        return nodes
    for dirpath, _dirnames, filenames in os.walk(CLAUDE_ROOT):
        for filename in filenames:
            if not filename.endswith(".jsonl"):
                continue
            path = Path(dirpath) / filename
            rel = path.relative_to(CLAUDE_ROOT).as_posix()
            parts = path.relative_to(CLAUDE_ROOT).parts
            encoded_proj = parts[0] if len(parts) > 1 else "unknown"
            decoded_path = decode_claude_project_path(encoded_proj)
            proj = local_project(decoded_path)

            first_ts = None
            last_ts = None
            line_count = 0
            summary_title = None
            custom_title = None
            ai_title = None
            last_prompt = None
            first_user_msg = None
            try:
                with path.open("r", encoding="utf-8", errors="replace") as handle:
                    for raw_line in handle:
                        line_count += 1
                        line = raw_line.strip()
                        if not line:
                            continue
                        try:
                            rec = json.loads(line)
                        except json.JSONDecodeError:
                            continue
                        ts = parse_iso_timestamp(rec.get("timestamp"))
                        if ts is not None:
                            if first_ts is None or ts < first_ts:
                                first_ts = ts
                            if last_ts is None or ts > last_ts:
                                last_ts = ts
                        rtype = rec.get("type")
                        if rtype == "summary" and rec.get("summary") and not summary_title:
                            summary_title = clean_text(rec.get("summary"), limit=96)
                        elif rtype == "custom-title" and rec.get("customTitle") and not custom_title:
                            custom_title = clean_text(rec.get("customTitle"), limit=96)
                        elif rtype == "ai-title" and rec.get("aiTitle") and not ai_title:
                            ai_title = clean_text(rec.get("aiTitle"), limit=96)
                        elif rtype == "agent-name" and rec.get("agentName") and not ai_title:
                            ai_title = clean_text(rec.get("agentName"), limit=96)
                        elif rtype == "last-prompt" and rec.get("lastPrompt"):
                            last_prompt = clean_text(rec.get("lastPrompt"), limit=240, strip_tags=True)
                        elif rtype == "user" and not first_user_msg:
                            msg = rec.get("message") or {}
                            txt = clean_text(extract_claude_text(msg.get("content")), limit=240, strip_tags=True)
                            if txt and not txt.startswith("<"):
                                first_user_msg = txt
            except OSError:
                continue

            mtime = path.stat().st_mtime
            start = first_ts or mtime
            end = last_ts or mtime
            if end < start:
                end = start
            raw_id = path.stem
            fb = fallback_session_title(proj, "claude-code", start)
            real_title = (
                custom_title
                or ai_title
                or summary_title
                or clean_text(first_user_msg, limit=72, strip_tags=True)
                or clean_text(last_prompt, limit=72)
                or fb
            )
            if not first_user_msg and last_prompt:
                first_user_msg = last_prompt
            nodes.append({
                "id": f"claude:{rel}",
                "agent": "claude",
                "title": real_title,
                "summary": first_user_msg or summary_title or real_title,
                "project": proj,
                "cwd": decoded_path,
                "start": round(start, 3),
                "end": round(end, 3),
                "size": line_count,
                "source": "claude-code",
                "live": (now_ts - end) <= 600,
                "resume_cmd": f"cd {decoded_path} && claude --resume {raw_id}",
                "tags": [],
                "_raw_project": proj,
                "_raw_id": rel,
            })
    return nodes


def load_aside_local(now_ts):
    nodes = []
    if not ASIDE_EXTRACTED_DIR.is_dir():
        return nodes
    for path in ASIDE_EXTRACTED_DIR.glob("*.json"):
        try:
            rec = json.loads(path.read_text(encoding="utf-8", errors="replace"))
        except (OSError, json.JSONDecodeError):
            continue
        ts = parse_iso_timestamp(rec.get("created_at"))
        if ts is None:
            continue
        sid = str(rec.get("id") or path.stem)
        tags = [str(t) for t in (rec.get("tags") or []) if t][:6]
        entities = [str(e) for e in (rec.get("entities") or []) if e][:6]
        proj = tags[0] if tags else "aside"
        title = clean_text(rec.get("title"), limit=96, fallback="aside session")
        summary = clean_text(rec.get("summary"), limit=240, fallback=title)
        n_msgs = int(rec.get("n_messages") or 2)
        nodes.append({
            "id": f"aside:{sid}",
            "agent": "aside",
            "title": title,
            "summary": summary,
            "project": proj,
            "cwd": "",
            "start": round(ts, 3),
            "end": round(ts, 3),
            "size": n_msgs,
            "source": "mac-aside",
            "live": (now_ts - ts) <= 600,
            "resume_cmd": f"aside session {sid}",
            "tags": tags + entities,
            "_raw_project": proj,
            "_raw_id": sid,
        })
    return nodes


DATE_OR_TMP_RE = re.compile(r"^(?:\d{4}[-_]\d{2}(?:[-_]\d{2})?|t[_-][0-9a-f]{6,}|[0-9a-f]{8,})$")


def tokenize(text, unigrams_only=False):
    tokens = [
        t for t in TOKEN_RE.findall(text.lower())
        if (len(t) >= 3 or t in SHORT_TECH)
        and t not in STOPWORDS
        and not t.isdigit()
        and not DATE_OR_TMP_RE.match(t)
    ]
    if unigrams_only:
        return tokens
    bigrams = [f"{a}_{b}" for a, b in zip(tokens, tokens[1:])]
    return tokens + bigrams


def format_term_title(term):
    parts = [p for p in re.split(r"[-_]+", term) if p]
    formatted = []
    for part in parts:
        if part in ACRONYM_MAP:
            formatted.append(ACRONYM_MAP[part])
        else:
            formatted.append(part.capitalize())
    return " ".join(formatted)


class RoutineQuarantine:
    """Identifies automated routine, cron, and watchdog sessions for quarantine."""

    KEYWORDS = (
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

    def is_routine(self, node):
        if str(node.get("source") or "").strip().lower() == "cron":
            return True
        haystack = " ".join([
            str(node.get("title") or ""),
            str(node.get("project") or ""),
        ]).lower()
        return any(kw in haystack for kw in self.KEYWORDS)

    def partition(self, nodes):
        non_routine, routine = [], []
        for node in nodes:
            if self.is_routine(node):
                routine.append(node)
            else:
                non_routine.append(node)
        return non_routine, routine


class ClusterRoleClassifier:
    """Deterministically classifies each cluster into a cognitive role."""

    KNOT_SIGNALS = frozenset({
        "lockout", "locked", "mfa", "2fa", "otp", "error", "errors", "alert",
        "alerts", "timeout", "timeouts", "fail", "failed", "failure", "broken",
        "crash", "crashed", "blocked", "bug", "debug", "issue", "retry",
        "incident", "troubleshoot", "diagnose", "auth",
    })
    BUILD_SIGNALS = frozenset({
        "build", "fix", "implement", "implementation", "spec", "test", "tests",
        "testing", "ui", "ux", "repo", "feature", "refactor", "deploy",
        "migration", "patch", "pr", "commit", "cli", "api", "css", "html",
        "js", "ts", "python", "component", "endpoint", "schema", "pipeline",
        "plugin", "skill", "server", "dashboard", "app", "web",
    })
    THESIS_SIGNALS = frozenset({
        "research", "philosophy", "wisdom", "notebook", "strategy", "strategic",
        "thesis", "theory", "architecture", "essay", "writing", "knowledge",
        "memory", "curate", "curation", "persona", "lenses", "analysis",
        "study", "synthesis", "north", "star", "roadmap", "vision", "concept",
        "market", "macro", "options", "trading", "portfolio", "quant",
    })

    def classify(self, member_nodes, start_ts, end_ts, label=""):
        n = max(1, len(member_nodes))
        knot_hits = 0.0
        build_hits = 0.0
        thesis_hits = 0.0
        for node in member_nodes:
            text = " ".join([
                str(node.get("title") or ""),
                str(node.get("project") or ""),
                " ".join(node.get("tags") or []),
            ]).lower()
            toks = set(TOKEN_RE.findall(text))
            if toks & self.KNOT_SIGNALS:
                knot_hits += len(toks & self.KNOT_SIGNALS)
            if toks & self.BUILD_SIGNALS:
                build_hits += len(toks & self.BUILD_SIGNALS)
            if toks & self.THESIS_SIGNALS:
                thesis_hits += len(toks & self.THESIS_SIGNALS)

        label_toks = set(TOKEN_RE.findall((label or "").lower()))
        knot_score = (knot_hits / n) + 0.5 * len(label_toks & self.KNOT_SIGNALS)
        build_score = (build_hits / n) + 0.5 * len(label_toks & self.BUILD_SIGNALS)
        thesis_score = (thesis_hits / n) + 0.5 * len(label_toks & self.THESIS_SIGNALS)

        span_days = max(0.0, float(end_ts - start_ts)) / 86400.0
        if span_days >= 60.0:
            thesis_score += 0.6

        if knot_score > build_score and knot_score > thesis_score and knot_score > 0.0:
            return "Unresolved Knot"
        if thesis_score > build_score:
            return "Core Thesis"
        return "Active Build"


class ClusterNamer:
    """Optionally refines cluster labels via group/free-lane with local caching."""

    TENSION_ROLES = frozenset({"Core Thesis", "Unresolved Knot"})

    def __init__(self, cache_path=CLUSTER_NAME_CACHE, enabled=True):
        self.cache_path = Path(cache_path)
        self.enabled = bool(enabled and LocalGatewayLane is not None)
        self._cache = self._load_cache()
        self._lane = None
        self._probed = False
        self._dirty = False

    def _load_cache(self):
        if not self.cache_path.is_file():
            return {}
        try:
            data = json.loads(self.cache_path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except (OSError, json.JSONDecodeError):
            return {}

    def save_cache(self):
        if not self._dirty:
            return
        self.cache_path.parent.mkdir(parents=True, exist_ok=True)
        self.cache_path.write_text(
            json.dumps(self._cache, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        self._dirty = False

    def _ensure_lane(self):
        if not self.enabled:
            return None
        if self._probed:
            return self._lane
        self._probed = True
        try:
            with socket.create_connection((GATEWAY_HOST, GATEWAY_PORT), timeout=1.5):
                pass
        except OSError:
            self._lane = None
            return None
        self._lane = LocalGatewayLane("group/free-lane", timeout=20.0)
        return self._lane

    @staticmethod
    def _top_titles(member_nodes, limit=10):
        ranked = sorted(
            member_nodes,
            key=lambda n: (int(n.get("size") or 0), float(n.get("end") or 0.0)),
            reverse=True,
        )
        titles = []
        seen = set()
        for node in ranked:
            t = str(node.get("title") or "").strip()
            if t and t not in seen:
                seen.add(t)
                titles.append(t)
                if len(titles) >= limit:
                    break
        return titles

    @classmethod
    def _signature(cls, titles, role=None):
        prefix = f"{role}:tension-v1\n" if role in cls.TENSION_ROLES else ""
        raw = (prefix + "\n".join(titles)).encode("utf-8")
        return hashlib.sha256(raw).hexdigest()[:16]

    @classmethod
    def _clean_name(cls, raw, fallback, role=None):
        if not raw:
            return fallback
        line = str(raw).strip().splitlines()[0].strip()
        line = line.strip("\"'`*_#:- ")
        line = WHITESPACE_RE.sub(" ", line).strip()
        words = line.split()
        is_tension = role in cls.TENSION_ROLES
        max_words = 12 if is_tension else 7
        max_chars = 96 if is_tension else 64
        if not (1 <= len(words) <= max_words) or len(line) > max_chars:
            return fallback
        return line

    @staticmethod
    def build_prompt(titles, fallback_label, role=None):
        bullet_list = "\n".join(f"- {t}" for t in titles)
        if role == "Core Thesis":
            return (
                "Name this Core Thesis cluster as a single crisp open question, central thesis claim, "
                "or unresolved design tension (4 to 9 words). Avoid flat topic nouns like 'Memory & Tools'; "
                "capture the live question or claim these sessions keep circling (end with '?' if a question). "
                "Return ONLY the line, no quotes or markdown.\n\n"
                f"Top session titles:\n{bullet_list}\n\nFallback keywords: {fallback_label}"
            )
        if role == "Unresolved Knot":
            return (
                "Name this Unresolved Knot cluster as a single sharp open friction question or tension "
                "(4 to 9 words, ending with '?' if a question). Avoid flat topic nouns like 'Auth & Errors'; "
                "name what keeps breaking, colliding, or stalling across these sessions. "
                "Return ONLY the line, no quotes or markdown.\n\n"
                f"Top session titles:\n{bullet_list}\n\nFallback keywords: {fallback_label}"
            )
        return (
            "Name this cluster of related software/research sessions in 3 to 5 crisp, "
            "human-readable words (Title Case). Return ONLY the label, no quotes or punctuation.\n\n"
            f"Top session titles:\n{bullet_list}\n\nFallback keywords: {fallback_label}"
        )

    def name_cluster(self, member_nodes, fallback_label, role=None):
        if not self.enabled:
            return fallback_label
        titles = self._top_titles(member_nodes, limit=10)
        if not titles:
            return fallback_label
        sig = self._signature(titles, role=role)
        cached = self._cache.get(sig)
        if isinstance(cached, str) and cached.strip():
            return cached.strip()

        lane = self._ensure_lane()
        if lane is None:
            return fallback_label

        prompt = self.build_prompt(titles, fallback_label, role=role)
        try:
            raw = lane.complete(prompt, max_tokens=48, temperature=0.2)
            cleaned = self._clean_name(raw, fallback_label, role=role)
            if cleaned != fallback_label:
                self._cache[sig] = cleaned
                self._dirty = True
            return cleaned
        except Exception:
            return fallback_label


def _compute_ctfidf_labels(valid_c_ids, cluster_idxs, cf, cluster_df):
    k_valid = len(valid_c_ids)
    labels = {}
    label_tokens = {}
    used = set()
    for c in valid_c_ids:
        idxs = cluster_idxs[c]
        c_freq = cf[c]
        scored = []
        for tok, cnt in c_freq.items():
            score = (cnt / max(1, len(idxs))) * (math.log((1.0 + k_valid) / (1.0 + cluster_df[tok])) + 0.5)
            scored.append((score, cnt, tok))
        scored.sort(key=lambda x: (x[0], x[1]), reverse=True)

        chosen = []
        for _score, _cnt, tok in scored:
            if any(tok in ch or ch in tok for ch in chosen):
                continue
            chosen.append(tok)
            if len(chosen) >= 3:
                break

        nice = [format_term_title(t) for t in chosen[:2]]
        label = " & ".join(nice) if len(nice) == 2 else (nice[0] if nice else f"Topic {c}")
        if label in used and len(chosen) >= 3:
            label = " · ".join(format_term_title(t) for t in chosen[:3])
            tok_set = set(chosen[:3])
        else:
            tok_set = set(chosen[:2])
        if label in used:
            label = f"{label} ({len(idxs)})"
        used.add(label)
        labels[c] = label
        label_tokens[c] = tok_set
    return labels, label_tokens


def _merge_duplicate_clusters(valid_c_ids, cluster_idxs, centroids, cf, emb):
    """Merge non-routine clusters with label Jaccard >= 0.5 or centroid cosine >= 0.85."""
    valid_c_ids = list(valid_c_ids)
    for _ in range(len(valid_c_ids)):
        if len(valid_c_ids) < 2:
            break
        cluster_df = Counter()
        for c in valid_c_ids:
            for tok in cf[c]:
                cluster_df[tok] += 1
        _labels, label_tokens = _compute_ctfidf_labels(valid_c_ids, cluster_idxs, cf, cluster_df)

        best_pair = None
        best_score = -1.0
        for i, a in enumerate(valid_c_ids):
            toks_a = label_tokens[a]
            for b in valid_c_ids[i + 1:]:
                toks_b = label_tokens[b]
                union = toks_a | toks_b
                jaccard = (len(toks_a & toks_b) / len(union)) if union else 0.0
                cos = float(np.dot(centroids[a], centroids[b]))
                if jaccard >= 0.5 or cos >= 0.85:
                    score = max(jaccard, cos)
                    if score > best_score:
                        best_score = score
                        best_pair = (a, b)

        if best_pair is None:
            break
        a, b = best_pair
        merged_idxs = np.concatenate([cluster_idxs[a], cluster_idxs[b]])
        cluster_idxs[a] = merged_idxs
        mean_vec = emb[merged_idxs].mean(axis=0)
        norm = np.linalg.norm(mean_vec)
        centroids[a] = mean_vec / (norm if norm > 0 else 1.0)
        cf[a] = cf[a] + cf[b]
        valid_c_ids.remove(b)
        del cluster_idxs[b]
        del cf[b]

    cluster_df = Counter()
    for c in valid_c_ids:
        for tok in cf[c]:
            cluster_df[tok] += 1
    labels, _ = _compute_ctfidf_labels(valid_c_ids, cluster_idxs, cf, cluster_df)
    return valid_c_ids, labels


def _curated_tether_members(by_agent_nodes, limit=12):
    for ag in by_agent_nodes:
        by_agent_nodes[ag].sort(key=lambda item: (item[0], item[1]), reverse=True)
    tether_members = []
    ag_keys = sorted(by_agent_nodes.keys(), key=lambda ag: -len(by_agent_nodes[ag]))
    cursor = 0
    while len(tether_members) < limit:
        added = False
        for ag in ag_keys:
            lst = by_agent_nodes[ag]
            if cursor < len(lst):
                tether_members.append(lst[cursor][2])
                added = True
                if len(tether_members) >= limit:
                    break
        if not added:
            break
        cursor += 1
    return tether_members


def _populate_cluster_nodes(member_nodes, cluster_id, center_xyz, local_xy=None):
    cx, cy, cz = center_xyz
    m = len(member_nodes)
    pod_r = min(6.2, 2.4 + math.sqrt(m) * 0.24)
    log_sizes = [math.log1p(max(0, node["size"])) for node in member_nodes]
    s_min, s_max = min(log_sizes), max(log_sizes)
    s_span = (s_max - s_min) or 1.0

    agents_count = Counter()
    by_agent_nodes = {}
    member_ids = []
    min_s, max_s = float("inf"), 0.0
    for local_k, node in enumerate(member_nodes):
        node["cluster_id"] = cluster_id
        member_ids.append(node["id"])
        agents_count[node["agent"]] += 1
        by_agent_nodes.setdefault(node["agent"], []).append((node["size"], node["end"], node["id"]))
        min_s = min(min_s, node["start"])
        max_s = max(max_s, node["end"])

        golden = local_k * 2.39996323
        jitter_r = 0.28 + 0.72 * ((local_k % 7) / 6.0)
        rx = float(local_xy[local_k, 0]) * (pod_r * 0.68) if local_xy is not None else 0.0
        rz = float(local_xy[local_k, 1]) * (pod_r * 0.68) if local_xy is not None else 0.0
        lx = rx + math.cos(golden) * (pod_r * 0.32 * jitter_r)
        lz = rz + math.sin(golden) * (pod_r * 0.32 * jitter_r)
        size_norm = (log_sizes[local_k] - s_min) / s_span
        sy = cy - 4.0 - (1.0 - size_norm) * 6.8

        node["sx"] = round(cx + lx, 3)
        node["sy"] = round(sy, 3)
        node["sz"] = round(cz + lz, 3)

    tether_members = _curated_tether_members(by_agent_nodes, limit=12)
    return member_ids, agents_count, tether_members, min_s, max_s


def _repel_island_centers(pos2d):
    k_all = len(pos2d)
    if k_all == 0:
        return pos2d
    radii = np.linalg.norm(pos2d, axis=1)
    pct = float(np.percentile(radii, 95)) if k_all > 0 else 1.0
    r_scale = 34.0 / (pct or 1.0)
    pos2d = pos2d * r_scale

    min_dist = 15.5
    for _it in range(150):
        for a in range(k_all):
            for b in range(a + 1, k_all):
                dx = pos2d[b, 0] - pos2d[a, 0]
                dy = pos2d[b, 1] - pos2d[a, 1]
                dist = math.hypot(dx, dy)
                if dist < min_dist:
                    if dist < 1e-4:
                        ang = ((a * 7 + b * 13) % 360) * math.pi / 180.0
                        ux, uy = math.cos(ang), math.sin(ang)
                    else:
                        ux, uy = dx / dist, dy / dist
                    push = (min_dist - dist) * 0.35
                    pos2d[a, 0] -= ux * push
                    pos2d[a, 1] -= uy * push
                    pos2d[b, 0] += ux * push
                    pos2d[b, 1] += uy * push
        for a in range(k_all):
            r = math.hypot(pos2d[a, 0], pos2d[a, 1])
            if r < 6.0:
                if r < 1e-4:
                    ang = a * 2.39996323
                    pos2d[a, 0], pos2d[a, 1] = math.cos(ang) * 6.0, math.sin(ang) * 6.0
                else:
                    pos2d[a] *= (r + (6.0 - r) * 0.35) / r
            elif r > 44.0:
                pos2d[a] *= (r - (r - 44.0) * 0.35) / r

    for a in range(k_all):
        r = math.hypot(pos2d[a, 0], pos2d[a, 1])
        if r > 44.0:
            pos2d[a] *= 44.0 / r
        elif r < 6.0 and r > 1e-4:
            pos2d[a] *= 6.0 / r
    return pos2d


def compute_semantic_layout(nodes, max_vocab=6000, svd_dims=24, use_llm=True):
    """Compute TF-IDF + SVD embeddings, constellation island 3D coords, pod edges, and clusters."""
    if not nodes:
        return [], []

    non_routine_nodes, routine_nodes = RoutineQuarantine().partition(nodes)
    n_nr = len(non_routine_nodes)

    valid_c_ids = []
    cluster_idxs = {}
    centroids = {}
    cf = {}
    labels_by_c = {}
    emb = None

    if n_nr > 0:
        docs = []
        df = Counter()
        for node in non_routine_nodes:
            text = " ".join([
                node["title"],
                node["title"],  # up-weight title
                node["project"],
                " ".join(node.get("tags") or []),
                node["summary"],
            ])
            toks = tokenize(text)
            docs.append(toks)
            for tok in set(toks):
                df[tok] += 1

        max_df = max(2, int(n_nr * 0.45))
        vocab_items = [(tok, cnt) for tok, cnt in df.items() if 2 <= cnt <= max_df]
        vocab_items.sort(key=lambda x: x[1], reverse=True)
        vocab = {tok: idx for idx, (tok, _) in enumerate(vocab_items[:max_vocab])}
        v_size = len(vocab)

        if v_size >= 4 and n_nr >= 4:
            rows, cols, vals = [], [], []
            for i, toks in enumerate(docs):
                tf = Counter(t for t in toks if t in vocab)
                if not tf:
                    continue
                for tok, cnt in tf.items():
                    j = vocab[tok]
                    idf = math.log((1.0 + n_nr) / (1.0 + df[tok])) + 1.0
                    rows.append(i)
                    cols.append(j)
                    vals.append((1.0 + math.log(cnt)) * idf)

            mat = sparse.csr_matrix((vals, (rows, cols)), shape=(n_nr, v_size), dtype=np.float32)
            k = min(svd_dims, min(mat.shape) - 1)
            if k >= 2:
                u, s, _vt = svds(mat, k=k)
                order = np.argsort(s)[::-1]
                u = u[:, order]
                s = s[order]
                emb = u * s
                norms = np.linalg.norm(emb, axis=1, keepdims=True)
                norms[norms == 0] = 1.0
                emb = emb / norms

                num_clusters = min(20, max(12, n_nr // 280))
                num_clusters = min(num_clusters, n_nr)
                rng = np.random.default_rng(42)
                c_vecs = emb[rng.choice(n_nr, size=num_clusters, replace=False)].copy()
                assign = np.zeros(n_nr, dtype=np.int32)
                for _ in range(10):
                    assign = np.argmax(emb @ c_vecs.T, axis=1)
                    for c in range(len(c_vecs)):
                        mask = assign == c
                        if np.any(mask):
                            mean_vec = emb[mask].mean(axis=0)
                            norm = np.linalg.norm(mean_vec)
                            c_vecs[c] = mean_vec / (norm if norm > 0 else 1.0)

                for c in range(len(c_vecs)):
                    idxs = np.where(assign == c)[0]
                    if len(idxs) < 3:
                        continue
                    valid_c_ids.append(c)
                    cluster_idxs[c] = idxs
                    centroids[c] = c_vecs[c]
                    c_freq = Counter()
                    for idx in idxs:
                        node = non_routine_nodes[int(idx)]
                        uni = set(tokenize(
                            " ".join([node["title"], node["title"], node["project"], " ".join(node.get("tags") or [])]),
                            unigrams_only=True,
                        ))
                        for tok in uni:
                            c_freq[tok] += 1
                    cf[c] = c_freq

                if valid_c_ids:
                    valid_c_ids, labels_by_c = _merge_duplicate_clusters(
                        valid_c_ids, cluster_idxs, centroids, cf, emb
                    )

    routine_cid = (max(valid_c_ids) + 1) if valid_c_ids else 0
    all_c_ids = list(valid_c_ids) + ([routine_cid] if routine_nodes else [])
    if not all_c_ids:
        for idx, node in enumerate(nodes):
            angle = (idx / max(1, len(nodes))) * math.pi * 2
            node["sx"] = round(math.cos(angle) * 28.0, 3)
            node["sy"] = round(math.log1p(max(0, node["size"])) * 3.0, 3)
            node["sz"] = round(math.sin(angle) * 28.0, 3)
            node["cluster_id"] = 0
        return [], []

    # 1. Force-repelled 2D island centers
    k_nr = len(valid_c_ids)
    if k_nr > 0:
        C_mat = np.stack([centroids[c] for c in valid_c_ids], axis=0)
        C_centered = C_mat - C_mat.mean(axis=0, keepdims=True)
        if k_nr >= 3 and C_centered.shape[1] >= 2:
            u_c, s_c, _ = np.linalg.svd(C_centered, full_matrices=False)
            pos2d_nr = (u_c[:, :2] * s_c[:2]).astype(np.float64)
        else:
            pos2d_nr = np.array([
                [math.cos(i * 2.0 * math.pi / k_nr), math.sin(i * 2.0 * math.pi / k_nr)]
                for i in range(k_nr)
            ], dtype=np.float64)
        if routine_nodes:
            pos2d = np.vstack([pos2d_nr, np.array([[0.0, 0.0]], dtype=np.float64)])
        else:
            pos2d = pos2d_nr
    else:
        C_mat = None
        pos2d = np.array([[18.0, 0.0]], dtype=np.float64)

    pos2d = _repel_island_centers(pos2d)

    # Staggered island heights cy in [14.0, 24.5]
    counts_log = [
        math.log1p(len(cluster_idxs[c]) if c in cluster_idxs else len(routine_nodes))
        for c in all_c_ids
    ]
    min_cl, max_cl = min(counts_log), max(counts_log)
    span_cl = (max_cl - min_cl) or 1.0
    cluster_centers = {}
    for rank, c in enumerate(all_c_ids):
        norm_c = (counts_log[rank] - min_cl) / span_cl
        stagger = ((rank % 3) - 1) * 1.9
        cy = max(14.0, min(24.5, 16.0 + norm_c * 6.5 + stagger))
        cluster_centers[c] = (float(pos2d[rank, 0]), float(cy), float(pos2d[rank, 1]))

    # 2. Build cluster records (non-routine + optional quarantined routine cluster)
    clusters = []
    role_classifier = ClusterRoleClassifier()
    namer = ClusterNamer(enabled=use_llm)
    c_sim_mat = (C_mat @ C_mat.T) if C_mat is not None else None
    c_id_to_pos = {c: idx for idx, c in enumerate(valid_c_ids)}

    for c in valid_c_ids:
        idxs = cluster_idxs[c]
        cx, cy, cz = cluster_centers[c]
        member_nodes = [non_routine_nodes[int(idx)] for idx in idxs]

        sub_emb = emb[idxs]
        res = sub_emb - centroids[c]
        if len(idxs) >= 3 and res.shape[1] >= 2:
            ru, rs, _ = np.linalg.svd(res, full_matrices=False)
            local_xy = ru[:, :2] * rs[:2]
            l_max = float(np.percentile(np.linalg.norm(local_xy, axis=1), 95)) or 1.0
            local_xy = local_xy / l_max
        else:
            local_xy = np.zeros((len(idxs), 2), dtype=np.float64)

        member_ids, agents_count, tether_members, min_s, max_s = _populate_cluster_nodes(
            member_nodes, c, (cx, cy, cz), local_xy=local_xy
        )

        fallback_label = labels_by_c[c]
        preliminary_role = role_classifier.classify(member_nodes, min_s, max_s, label=fallback_label)
        label = namer.name_cluster(member_nodes, fallback_label, role=preliminary_role)
        role = role_classifier.classify(member_nodes, min_s, max_s, label=label)

        pos_c = c_id_to_pos[c]
        sims_c = [
            (float(c_sim_mat[pos_c, c_id_to_pos[other_c]]), other_c)
            for other_c in valid_c_ids
            if other_c != c
        ]
        sims_c.sort(reverse=True)
        bridges = [
            {"target": f"idea:{other_c}", "weight": round(sim, 3)}
            for sim, other_c in sims_c[:2]
        ]

        clusters.append({
            "id": f"idea:{c}",
            "label": label,
            "role": role,
            "count": int(len(idxs)),
            "agents": dict(agents_count),
            "start": round(min_s, 3),
            "end": round(max_s, 3),
            "x": round(cx, 3),
            "y": round(cy, 3),
            "z": round(cz, 3),
            "members": member_ids[:40],
            "tether_members": tether_members,
            "bridges": bridges,
        })

    namer.save_cache()

    if routine_nodes:
        cx, cy, cz = cluster_centers[routine_cid]
        member_ids, agents_count, tether_members, min_s, max_s = _populate_cluster_nodes(
            routine_nodes, routine_cid, (cx, cy, cz), local_xy=None
        )
        clusters.append({
            "id": f"idea:{routine_cid}",
            "label": "Automated Ops & Routines",
            "role": "Routine",
            "count": int(len(routine_nodes)),
            "agents": dict(agents_count),
            "start": round(min_s, 3),
            "end": round(max_s, 3),
            "x": round(cx, 3),
            "y": round(cy, 3),
            "z": round(cz, 3),
            "members": member_ids[:40],
            "tether_members": tether_members,
            "bridges": [],
        })

    # Fallback coords for any outlier nodes not in a >=3 cluster
    for idx, node in enumerate(nodes):
        if "sx" not in node:
            ang = idx * 2.39996323
            node["sx"] = round(math.cos(ang) * 42.0, 3)
            node["sy"] = round(8.0 + math.log1p(max(0, node["size"])) * 1.5, 3)
            node["sz"] = round(math.sin(ang) * 42.0, 3)

    # 3. Curated intra-cluster top-2 k-NN semantic edges (sim >= 0.60, max 55 per cluster)
    semantic_edges = []
    seen_pairs = set()
    for c in valid_c_ids:
        idxs = cluster_idxs[c]
        sub_emb = emb[idxs]
        sim_mat = sub_emb @ sub_emb.T
        candidates = []
        m = len(idxs)
        for local_i in range(m):
            row_s = sim_mat[local_i]
            row_s[local_i] = -1.0
            top_k = np.argsort(row_s)[-2:]
            i_global = int(idxs[local_i])
            for local_j in top_k:
                sim = float(row_s[local_j])
                if sim < 0.60:
                    continue
                j_global = int(idxs[int(local_j)])
                a, b = non_routine_nodes[i_global]["id"], non_routine_nodes[j_global]["id"]
                pair = (a, b) if a < b else (b, a)
                if pair not in seen_pairs:
                    seen_pairs.add(pair)
                    candidates.append((sim, a, b))
        candidates.sort(key=lambda x: x[0], reverse=True)
        for sim, a, b in candidates[:55]:
            semantic_edges.append({
                "a": a,
                "b": b,
                "kind": "semantic",
                "weight": round(sim, 3),
            })

    return semantic_edges, clusters


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description="Extract local-only semantic session + idea-cluster index.")
    parser.add_argument(
        "--no-llm",
        action="store_true",
        help="Skip local gateway ClusterNamer probe and keep cleaned c-TF-IDF labels.",
    )
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    t0 = time.time()
    now_ts = t0
    hermes_nodes, parent_links, delegation_links, hermes_skipped_empty = load_hermes_local(now_ts)
    devin_nodes = load_devin_local(now_ts)
    claude_nodes = load_claude_local(now_ts)
    aside_nodes = load_aside_local(now_ts)

    nodes = hermes_nodes + devin_nodes + claude_nodes + aside_nodes
    struct_edges, _ = build_edges(nodes, parent_links, delegation_links)
    sem_edges, clusters = compute_semantic_layout(nodes, use_llm=not args.no_llm)
    edges = struct_edges + sem_edges

    # Strip private helper keys before writing
    public_nodes = []
    for node in sorted(nodes, key=lambda n: (n["start"], n["id"])):
        clean = {k: v for k, v in node.items() if not k.startswith("_")}
        public_nodes.append(clean)

    payload = {
        "generated_at": round(now_ts, 3),
        "stats": {
            "total": len(public_nodes),
            "hermes": len(hermes_nodes),
            "devin": len(devin_nodes),
            "claude": len(claude_nodes),
            "aside": len(aside_nodes),
            "hermes_skipped_empty": hermes_skipped_empty,
            "clusters": len(clusters),
            "edges_structural": len(struct_edges),
            "edges_semantic": len(sem_edges),
        },
        "nodes": public_nodes,
        "edges": edges,
        "clusters": clusters,
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    encoded = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    OUT.write_text(encoded + "\n", encoding="utf-8")
    elapsed = time.time() - t0
    print(
        f"local_extract ok elapsed={elapsed:.2f}s total={len(public_nodes)} "
        f"(hermes={len(hermes_nodes)} [skipped_empty={hermes_skipped_empty}] devin={len(devin_nodes)} claude={len(claude_nodes)} aside={len(aside_nodes)}) "
        f"clusters={len(clusters)} edges={len(edges)} bytes={len(encoded.encode('utf-8'))} path={OUT}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
