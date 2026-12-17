#!/usr/bin/env python3
"""Local-only Wisdom Library primitives for Atlas 4D.

This module deliberately stays outside the public extract.py/graph.json privacy
pipeline.  It reads local transcripts only on demand, bounds them aggressively,
and sends bounded excerpts only to a live local LLM lane selected at runtime.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import stat
import subprocess
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Iterable

ROOT = Path(__file__).resolve().parent
DEFAULT_GRAPH_PATH = ROOT / "web" / "local-graph.json"
DEFAULT_SHELF_ROOT = ROOT / "out" / "syntheses" / "wisdom-library"
HOME = Path.home()
HERMES_DB = HOME / ".hermes" / "state.db"
DEVIN_DB = HOME / ".local" / "share" / "devin" / "cli" / "sessions.db"
CLAUDE_ROOT = HOME / ".claude" / "projects"
ASIDE_ROOT = HOME / "Projects" / "agent-mindmap" / "extract" / "out" / "aside"
PERSONA_POOL_ROOT = HOME / "kiban" / "raw" / "expert-persona-pool"
PERSONA_EXTRA_ROOT = HOME / "kiban" / "raw" / "personas"
GATEWAY_URL = "http://127.0.0.1:3425/v1/chat/completions"

EXCLUDED_PERSONA_FILES = {"01-sources.md", "02-synthesis.md", "03-gaps.md"}
TOKEN_RE = re.compile(r"[a-z0-9][a-z0-9_-]{2,30}")
WHITESPACE_RE = re.compile(r"\s+")
CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
NOISE_BLOCK_RE = re.compile(
    r"<(?:system_info|system_guidance|available_skills|rules|user-prompt-submit-hook)\b[^>]*>.*?</(?:system_info|system_guidance|available_skills|rules|user-prompt-submit-hook)>",
    re.IGNORECASE | re.DOTALL,
)
TAG_ONLY_RE = re.compile(r"^<[^>]+>$")
STOPWORDS = frozenset({
    "the", "and", "for", "with", "that", "this", "from", "into", "are", "was",
    "were", "have", "has", "had", "not", "but", "you", "your", "can", "will",
    "use", "using", "used", "session", "sessions", "user", "file", "files",
    "code", "project", "projects", "work", "make", "need", "want", "run", "one",
    "two", "all", "new", "how", "what", "when", "where", "why", "which", "then",
    "than", "also", "just", "more", "some", "only", "about", "there", "their",
    "they", "them", "been", "being", "does", "did", "doing", "out", "over", "after",
    "before", "through", "other", "unknown", "aside", "hermes", "claude", "devin",
    "local", "job", "jobs", "check", "checking", "result", "results", "tool", "tools",
    "write", "writing", "read", "reading", "loading", "start", "started", "line", "lines",
    "specific", "exactly", "block", "blocks", "rule", "rules", "raw", "final", "important",
    "human", "mode", "value", "environment", "failure",
})


def _tokens(text: str) -> set[str]:
    tokens = set()
    for tok in TOKEN_RE.findall((text or "").lower()):
        if tok in STOPWORDS or tok.isdigit():
            continue
        if len(tok) > 4 and tok.endswith("s") and not tok.endswith("ss"):
            tok = tok[:-1]
        tokens.add(tok)
    return tokens


def _clean_text(value: object, limit: int | None = None) -> str:
    if value is None:
        return ""
    text = str(value)
    text = NOISE_BLOCK_RE.sub(" ", text)
    text = CONTROL_RE.sub(" ", text)
    text = WHITESPACE_RE.sub(" ", text).strip()
    if TAG_ONLY_RE.match(text):
        return ""
    if limit is not None and len(text) > limit:
        return text[: max(0, limit - 1)].rstrip() + "…"
    return text


def _connect_readonly(path: Path) -> sqlite3.Connection:
    return sqlite3.connect(f"file:{path}?mode=ro", uri=True)


def _parse_frontmatter(text: str) -> tuple[dict[str, object], str]:
    if not text.startswith("---"):
        return {}, text
    end = text.find("\n---", 3)
    if end < 0:
        return {}, text
    raw = text[3:end].strip()
    body = text[end + 4 :].lstrip("\n")
    data: dict[str, object] = {}
    for line in raw.splitlines():
        if ":" not in line or line.lstrip().startswith("#"):
            continue
        key, value = line.split(":", 1)
        key = key.strip()
        value = value.strip()
        if value.startswith("[") and value.endswith("]"):
            inner = value[1:-1].strip()
            items = []
            if inner:
                for part in inner.split(","):
                    item = part.strip().strip("'\"")
                    if item:
                        items.append(item)
            data[key] = items
        else:
            data[key] = value.strip("'\"")
    return data, body


def _section(body: str, heading: str, limit: int = 1200) -> str:
    pattern = re.compile(rf"^##\s+{re.escape(heading)}\s*$", re.IGNORECASE | re.MULTILINE)
    match = pattern.search(body)
    if not match:
        return ""
    rest = body[match.end() :]
    next_heading = re.search(r"^##\s+", rest, flags=re.MULTILINE)
    section = rest[: next_heading.start()] if next_heading else rest
    return _clean_text(section, limit)


@dataclass(frozen=True)
class Persona:
    slug: str
    name: str
    description: str
    tags: tuple[str, ...]
    domain: str
    path: str
    body: str

    def metadata(self) -> dict[str, object]:
        return {
            "slug": self.slug,
            "name": self.name,
            "description": self.description,
            "tags": list(self.tags),
            "domain": self.domain,
        }

    def details(self) -> dict[str, object]:
        data = self.metadata()
        data.update({"path": self.path, "body": self.body})
        return data


class PersonaPool:
    """Loads and selects personas from the local persona registry."""

    def __init__(self, roots: Iterable[Path] | None = None):
        self._roots = tuple(roots or (PERSONA_POOL_ROOT, PERSONA_EXTRA_ROOT))
        self._personas: dict[str, Persona] | None = None

    def _load_file(self, path: Path) -> Persona | None:
        if path.name in EXCLUDED_PERSONA_FILES or path.name.endswith("-debate.md"):
            return None
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return None
        front, body = _parse_frontmatter(text)
        name = _clean_text(front.get("name") or path.stem.replace("-", " ").title(), 160)
        description = _clean_text(front.get("description") or "", 500)
        raw_tags = front.get("tags") or []
        if isinstance(raw_tags, str):
            tags = tuple(t.strip() for t in raw_tags.split(",") if t.strip())
        else:
            tags = tuple(str(t).strip() for t in raw_tags if str(t).strip())
        domain_text = _section(body, "Domain & Expertise")
        domain = _clean_text(domain_text or ", ".join(tags[:3]) or str(front.get("category") or "general"), 300)
        return Persona(
            slug=path.stem,
            name=name,
            description=description,
            tags=tags,
            domain=domain,
            path=str(path),
            body=body,
        )

    def _ensure_loaded(self) -> None:
        if self._personas is not None:
            return
        personas: dict[str, Persona] = {}
        for root in self._roots:
            if not root.is_dir():
                continue
            for path in sorted(root.glob("*.md")):
                persona = self._load_file(path)
                if persona:
                    personas[persona.slug] = persona
        self._personas = personas

    def list_personas(self) -> list[dict[str, object]]:
        self._ensure_loaded()
        assert self._personas is not None
        return [p.metadata() for p in sorted(self._personas.values(), key=lambda item: item.slug)]

    def get_persona(self, slug: str) -> dict[str, object]:
        self._ensure_loaded()
        assert self._personas is not None
        try:
            return self._personas[slug].details()
        except KeyError as exc:
            raise KeyError(f"unknown persona slug: {slug}") from exc

    def _persona_objects(self) -> list[Persona]:
        self._ensure_loaded()
        assert self._personas is not None
        return list(self._personas.values())

    def _relevance(self, persona: Persona, topic_tokens: set[str]) -> float:
        tag_tokens = _tokens(" ".join(persona.tags))
        desc_tokens = _tokens(persona.description)
        domain_tokens = _tokens(persona.domain)
        mental_models = _tokens(_section(persona.body, "Core Mental Models / Frameworks", 900))
        beliefs = _tokens(_section(persona.body, "Key Beliefs", 900))
        score = 0.0
        score += 5.0 * len(topic_tokens & tag_tokens)
        score += 2.7 * len(topic_tokens & domain_tokens)
        score += 2.0 * len(topic_tokens & desc_tokens)
        score += 1.1 * len(topic_tokens & mental_models)
        score += 0.7 * len(topic_tokens & beliefs)
        return score

    @staticmethod
    def _similarity(a: Persona, b: Persona) -> float:
        a_tokens = _tokens(" ".join(a.tags) + " " + a.domain)
        b_tokens = _tokens(" ".join(b.tags) + " " + b.domain)
        if not a_tokens or not b_tokens:
            return 0.0
        return len(a_tokens & b_tokens) / max(1, len(a_tokens | b_tokens))

    def match_contrasting(self, topic_text: str, k: int = 3) -> list[Persona]:
        """Select two domain-relevant lenses plus one orthogonal outsider.

        The selection follows persona-panel-deliberation: personas are useful for
        decorrelation, so agreement is not the goal.  The first two maximize
        topical fit; the final lens minimizes topical and peer overlap while
        remaining a coherent human-authored lens from the registry.
        """
        personas = self._persona_objects()
        if not personas:
            return []
        topic_tokens = _tokens(topic_text)
        scored = [(self._relevance(persona, topic_tokens), persona) for persona in personas]
        scored.sort(key=lambda item: (-item[0], item[1].slug))
        selected: list[Persona] = []
        for _score, persona in scored:
            if persona not in selected:
                selected.append(persona)
            if len(selected) >= min(2, k):
                break

        if k >= 3 and len(personas) > len(selected):
            outsiders = []
            for score, persona in scored:
                if persona in selected:
                    continue
                peer_similarity = max((self._similarity(persona, chosen) for chosen in selected), default=0.0)
                orthogonality = (1.0 / (1.0 + score)) + (1.0 - peer_similarity)
                outsiders.append((orthogonality, -score, persona.slug, persona))
            outsiders.sort(key=lambda item: (-item[0], item[1], item[2]))
            selected.append(outsiders[0][3])

        if len(selected) < k:
            for _score, persona in scored:
                if persona not in selected:
                    selected.append(persona)
                if len(selected) >= k:
                    break
        return selected[:k]


class SessionTranscriptReader:
    """Reads bounded user/assistant transcript excerpts from local session stores."""

    def __init__(
        self,
        graph_path: Path = DEFAULT_GRAPH_PATH,
        hermes_db: Path = HERMES_DB,
        devin_db: Path = DEVIN_DB,
        claude_root: Path = CLAUDE_ROOT,
        aside_root: Path = ASIDE_ROOT,
        aside_raw_root: Path | None = None,
        per_session_chars: int = 2600,
        per_slice_chars: int = 16000,
        max_excerpt_chars: int = 650,
    ):
        self.graph_path = graph_path
        self.hermes_db = hermes_db
        self.devin_db = devin_db
        self.claude_root = claude_root
        self.aside_root = aside_root
        if aside_raw_root is None:
            try:
                candidate = aside_root.parents[2] / "aside" / "sessions"
            except IndexError:
                candidate = aside_root / "sessions"
            aside_raw_root = candidate
        self.aside_raw_root = Path(aside_raw_root)
        self.per_session_chars = per_session_chars
        self.per_slice_chars = per_slice_chars
        self.max_excerpt_chars = max_excerpt_chars
        self._graph: dict[str, object] | None = None
        self._nodes_by_id: dict[str, dict[str, object]] | None = None

    def _graph_nodes(self) -> dict[str, dict[str, object]]:
        if self._nodes_by_id is not None:
            return self._nodes_by_id
        nodes: dict[str, dict[str, object]] = {}
        try:
            graph = json.loads(self.graph_path.read_text(encoding="utf-8"))
            for node in graph.get("nodes", []):
                if isinstance(node, dict) and node.get("id"):
                    nodes[str(node["id"])] = node
            self._graph = graph
        except (OSError, json.JSONDecodeError):
            self._graph = {}
        self._nodes_by_id = nodes
        return nodes

    @staticmethod
    def _selected_indexes(count: int, maximum: int = 8) -> list[int]:
        if count <= maximum:
            return list(range(count))
        points = {0, count - 1}
        for frac in (0.16, 0.32, 0.5, 0.68, 0.84, 0.93):
            points.add(min(count - 1, int(count * frac)))
        return sorted(points)

    def _bound_rows(self, rows: list[tuple[object, str, str]], session_id: str, title: str, agent: str) -> dict[str, object]:
        excerpts = []
        used = 0
        truncated = len(rows) > len(self._selected_indexes(len(rows)))
        for ordinal in self._selected_indexes(len(rows)):
            marker, role, content = rows[ordinal]
            text = _clean_text(content)
            if not text:
                continue
            remaining = self.per_session_chars - used
            if remaining <= 0:
                truncated = True
                break
            if len(text) > min(self.max_excerpt_chars, remaining):
                text = _clean_text(text, min(self.max_excerpt_chars, remaining))
                truncated = True
            if not text:
                continue
            used += len(text)
            excerpts.append({
                "excerpt_id": f"{session_id}#{len(excerpts) + 1}",
                "source_session_id": session_id,
                "source_title": title,
                "agent": agent,
                "role": role,
                "ordinal": int(ordinal),
                "marker": str(marker),
                "text": text,
            })
        return {
            "session_id": session_id,
            "agent": agent,
            "title": title,
            "excerpts": excerpts,
            "excerpt_chars": used,
            "truncated": truncated,
        }

    def _title_for(self, session_id: str, agent: str) -> str:
        node = self._graph_nodes().get(session_id) or {}
        return _clean_text(node.get("title") or f"{agent} session", 180)

    def _read_hermes(self, raw_id: str, session_id: str) -> dict[str, object]:
        title = self._title_for(session_id, "hermes")
        if not self.hermes_db.exists():
            raise FileNotFoundError(f"Hermes database not found: {self.hermes_db}")
        rows = []
        con = _connect_readonly(self.hermes_db)
        try:
            if not con.execute("SELECT 1 FROM sessions WHERE id = ?", (raw_id,)).fetchone():
                raise FileNotFoundError(f"Hermes session not found: {raw_id}")
            positions = list(con.execute(
                """
                SELECT id, role FROM messages
                WHERE session_id = ? AND role IN ('user','assistant')
                  AND content IS NOT NULL AND length(trim(content)) > 0
                ORDER BY id
                """,
                (raw_id,),
            ))
            for ordinal in self._selected_indexes(len(positions)):
                row_id, role = positions[ordinal]
                content = con.execute("SELECT content FROM messages WHERE id = ?", (row_id,)).fetchone()
                rows.append((ordinal, str(role), "" if content is None else str(content[0] or "")))
        finally:
            con.close()
        rows.sort(key=lambda row: int(row[0]))
        return self._bound_rows(rows, session_id, title, "hermes")

    def _read_devin(self, raw_id: str, session_id: str) -> dict[str, object]:
        title = self._title_for(session_id, "devin")
        if not self.devin_db.exists():
            raise FileNotFoundError(f"Devin database not found: {self.devin_db}")
        rows = []
        con = _connect_readonly(self.devin_db)
        try:
            if not con.execute("SELECT 1 FROM sessions WHERE id = ?", (raw_id,)).fetchone():
                raise FileNotFoundError(f"Devin session not found: {raw_id}")
            positions = list(con.execute(
                """
                SELECT node_id, json_extract(chat_message, '$.role') AS role
                FROM message_nodes
                WHERE session_id = ?
                  AND json_extract(chat_message, '$.role') IN ('user','assistant')
                  AND length(json_extract(chat_message, '$.content')) > 0
                ORDER BY node_id
                """,
                (raw_id,),
            ))
            for ordinal in self._selected_indexes(len(positions)):
                node_id, role = positions[ordinal]
                row = con.execute(
                    "SELECT json_extract(chat_message, '$.content') FROM message_nodes WHERE session_id = ? AND node_id = ?",
                    (raw_id, node_id),
                ).fetchone()
                rows.append((ordinal, str(role), "" if row is None else str(row[0] or "")))
        finally:
            con.close()
        rows.sort(key=lambda row: int(row[0]))
        return self._bound_rows(rows, session_id, title, "devin")

    @staticmethod
    def _claude_content_text(content: object) -> str:
        if isinstance(content, str):
            return content
        if isinstance(content, list):
            parts = []
            for item in content:
                if isinstance(item, dict) and item.get("type") == "text":
                    parts.append(str(item.get("text") or ""))
            return " ".join(parts)
        return ""

    @staticmethod
    def _confined_path(root: Path, raw_id: str, label: str) -> Path:
        candidate = (root / raw_id).resolve()
        resolved_root = root.resolve()
        if candidate != resolved_root and resolved_root not in candidate.parents:
            raise ValueError(f"{label} path escapes configured transcript root")
        return candidate

    def _read_claude(self, raw_id: str, session_id: str) -> dict[str, object]:
        title = self._title_for(session_id, "claude")
        path = self._confined_path(self.claude_root, raw_id, "Claude")
        if not path.is_file():
            raise FileNotFoundError(f"Claude transcript not found: {path}")
        candidates: list[tuple[int, str]] = []
        with path.open("r", encoding="utf-8", errors="replace") as handle:
            for line_no, raw_line in enumerate(handle):
                try:
                    rec = json.loads(raw_line)
                except json.JSONDecodeError:
                    continue
                role = rec.get("type")
                if role not in ("user", "assistant"):
                    continue
                text = self._claude_content_text((rec.get("message") or {}).get("content"))
                if _clean_text(text):
                    candidates.append((line_no, str(role)))
        wanted = set(self._selected_indexes(len(candidates)))
        rows = []
        if wanted:
            chosen_lines = {candidates[i][0]: (i, candidates[i][1]) for i in wanted}
            with path.open("r", encoding="utf-8", errors="replace") as handle:
                for line_no, raw_line in enumerate(handle):
                    if line_no not in chosen_lines:
                        continue
                    ordinal, role = chosen_lines[line_no]
                    try:
                        rec = json.loads(raw_line)
                    except json.JSONDecodeError:
                        continue
                    text = self._claude_content_text((rec.get("message") or {}).get("content"))
                    rows.append((ordinal, role, text))
        rows.sort(key=lambda row: int(row[0]))
        return self._bound_rows(rows, session_id, title, "claude")

    @staticmethod
    def _aside_embedded_text(raw: object) -> str:
        """Extract visible text from Aside's nested serialized message payloads."""
        text = str(raw or "")
        try:
            payload = json.loads(text)
        except (json.JSONDecodeError, TypeError):
            return text
        parts = []
        items = payload if isinstance(payload, list) else [payload]
        for item in items:
            if not isinstance(item, dict):
                continue
            role = str(item.get("role") or "")
            content = item.get("content")
            if role == "user" and isinstance(content, str):
                parts.append(content)
            elif role == "assistant":
                if isinstance(content, str):
                    parts.append(content)
                elif isinstance(content, list):
                    for chunk in content:
                        if isinstance(chunk, dict) and chunk.get("type") == "text":
                            parts.append(str(chunk.get("text") or ""))
        return "\n".join(part for part in parts if part) or text

    def _read_aside(self, raw_id: str, session_id: str) -> dict[str, object]:
        title = self._title_for(session_id, "aside")
        extracted_path = self._confined_path(self.aside_root, f"{raw_id}.json", "Aside")
        if not extracted_path.is_file():
            raise FileNotFoundError(f"Aside extracted record not found: {extracted_path}")
        raw_path = self._confined_path(self.aside_raw_root, f"{raw_id}.json", "Aside raw")
        if raw_path.is_file():
            rec = json.loads(raw_path.read_text(encoding="utf-8", errors="replace"))
            candidates = []
            for ordinal, message in enumerate(rec.get("messages") or []):
                if not isinstance(message, dict):
                    continue
                role = str(message.get("role") or "")
                if role not in ("user", "assistant"):
                    continue
                text = self._aside_embedded_text(message.get("text"))
                if _clean_text(text):
                    candidates.append((ordinal, role, text))
            rows = []
            for position in self._selected_indexes(len(candidates)):
                rows.append(candidates[position])
            rows.sort(key=lambda row: int(row[0]))
            return self._bound_rows(rows, session_id, title, "aside")

        rec = json.loads(extracted_path.read_text(encoding="utf-8", errors="replace"))
        rows = []
        if rec.get("summary"):
            rows.append((0, "summary", str(rec.get("summary"))))
        if rec.get("outcome"):
            rows.append((1, "outcome", str(rec.get("outcome"))))
        return self._bound_rows(rows, session_id, title, "aside")

    def read_session(self, session_id: str) -> dict[str, object]:
        if ":" not in session_id:
            raise ValueError(f"session id must be agent-prefixed: {session_id}")
        agent, raw_id = session_id.split(":", 1)
        if agent == "hermes":
            return self._read_hermes(raw_id, session_id)
        if agent == "devin":
            return self._read_devin(raw_id, session_id)
        if agent == "claude":
            return self._read_claude(raw_id, session_id)
        if agent == "aside":
            return self._read_aside(raw_id, session_id)
        raise ValueError(f"unsupported agent prefix: {agent}")

    def read_slice(self, session_ids: Iterable[str]) -> dict[str, object]:
        sessions = []
        flattened = []
        missing = []
        total_chars = 0
        truncated_slice = False
        for session_id in list(session_ids)[:15]:
            try:
                item = self.read_session(session_id)
            except (OSError, ValueError, sqlite3.Error, json.JSONDecodeError) as exc:
                missing.append({"session_id": session_id, "error": str(exc)})
                continue
            remaining = self.per_slice_chars - total_chars
            if remaining <= 0:
                truncated_slice = True
                break
            if item["excerpt_chars"] > remaining:
                allowed = []
                used = 0
                for excerpt in item["excerpts"]:
                    if used + len(excerpt["text"]) > remaining:
                        break
                    allowed.append(excerpt)
                    used += len(excerpt["text"])
                item["excerpts"] = allowed
                item["excerpt_chars"] = used
                item["truncated"] = True
                truncated_slice = True
            sessions.append(item)
            flattened.extend(item["excerpts"])
            total_chars += int(item["excerpt_chars"])
        return {
            "sessions": sessions,
            "excerpts": flattened,
            "missing": missing,
            "total_chars": total_chars,
            "truncated": truncated_slice,
            "bounds": {"per_session_chars": self.per_session_chars, "per_slice_chars": self.per_slice_chars},
        }


class LensError(RuntimeError):
    """Raised when no real, verifiable LLM lane output is available."""


@dataclass(frozen=True)
class LaneInfo:
    kind: str
    name: str
    model: str
    endpoint: str = ""

    def metadata(self) -> dict[str, str]:
        return {"kind": self.kind, "name": self.name, "model": self.model, "endpoint": self.endpoint}


class LocalGatewayLane:
    def __init__(self, model: str, endpoint: str = GATEWAY_URL, timeout: float = 180.0):
        self.info = LaneInfo("gateway", f"local gateway {model}", model, endpoint)
        self.timeout = timeout

    def complete(self, prompt: str, max_tokens: int = 2600, temperature: float = 0.3) -> str:
        payload = {
            "model": self.info.model,
            "messages": [{"role": "user", "content": prompt}],
            "max_tokens": max_tokens,
            "temperature": temperature,
        }
        req = urllib.request.Request(
            self.info.endpoint,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(req, timeout=self.timeout) as response:
                data = json.load(response)
        except urllib.error.HTTPError as exc:
            detail = ""
            try:
                detail = exc.read().decode("utf-8", errors="replace").strip()[:240]
            except Exception:
                detail = ""
            msg = f"local gateway lane {self.info.model} failed: HTTP {exc.code}"
            if detail:
                msg = f"{msg} ({detail})"
            raise LensError(msg) from exc
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
            raise LensError(f"local gateway lane {self.info.model} failed: {exc}") from exc
        choice = (data.get("choices") or [{}])[0]
        content = ((choice.get("message") or {}).get("content") or "").strip()
        if not content:
            raise LensError(f"local gateway lane {self.info.model} returned empty content")
        return content


class ClaudeCliLane:
    def __init__(self, timeout: float = 240.0):
        self.info = LaneInfo("claude-cli", "claude -p CLI", "claude-cli", "")
        self.timeout = timeout

    def complete(self, prompt: str, max_tokens: int = 2600, temperature: float = 0.3) -> str:
        del max_tokens, temperature
        try:
            proc = subprocess.run(
                ["claude", "-p", prompt],
                text=True,
                capture_output=True,
                timeout=self.timeout,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise LensError(f"claude -p lane failed: {exc}") from exc
        if proc.returncode != 0:
            raise LensError(f"claude -p exited {proc.returncode}: {proc.stderr[-500:]}")
        content = proc.stdout.strip()
        if not content:
            raise LensError("claude -p returned empty content")
        return content


class LensRotator:
    """Uses a verified local LLM lane for curation and source-cited lens rotation."""

    GATEWAY_MODELS = ("auto/gemini-4-carbon", "group/coding", "group/free-lane")

    def __init__(
        self,
        lane: object | None = None,
        complete_fn: Callable[[str, int, float], str] | None = None,
    ):
        if lane is None and complete_fn is None:
            lane = self.discover_lane()
        self._lane = lane
        self._complete_fn = complete_fn

    @classmethod
    def discover_lane(cls) -> object:
        errors = []
        for model in cls.GATEWAY_MODELS:
            lane = LocalGatewayLane(model, timeout=45.0)
            try:
                answer = lane.complete("Reply with exactly: LANES_OK", max_tokens=64, temperature=0.0)
                if "LANES_OK" in answer:
                    lane.timeout = 240.0
                    return lane
                errors.append(f"{model}: probe returned {answer[:80]!r}")
            except LensError as exc:
                errors.append(f"{model}: {exc}")
        lane = ClaudeCliLane(timeout=60.0)
        try:
            answer = lane.complete("Reply with exactly: LANES_OK")
            if "LANES_OK" in answer:
                lane.timeout = 300.0
                return lane
            errors.append(f"claude-cli: probe returned {answer[:80]!r}")
        except LensError as exc:
            errors.append(f"claude-cli: {exc}")
        detail = "; ".join(errors) or "no lanes probed"
        raise LensError(
            "No working local LLM lane found. Start the magpie gateway on "
            "http://127.0.0.1:3425 or configure a working `claude -p` CLI. "
            f"Probe details: {detail}"
        )

    @property
    def lane_info(self) -> dict[str, str]:
        lane = self._lane
        if lane is not None and hasattr(lane, "info"):
            return lane.info.metadata()
        return {"kind": "injected", "name": "injected completion lane", "model": "test", "endpoint": ""}

    def _complete(self, prompt: str, max_tokens: int = 2600, temperature: float = 0.3) -> str:
        if self._complete_fn is not None:
            return self._complete_fn(prompt, max_tokens, temperature)
        if self._lane is None:
            raise LensError("LensRotator has no completion lane")
        return self._lane.complete(prompt, max_tokens=max_tokens, temperature=temperature)

    @staticmethod
    def _extract_json(text: str) -> object:
        cleaned = text.strip()
        if cleaned.startswith("```"):
            cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned)
            cleaned = re.sub(r"\s*```$", "", cleaned)
        decoder = json.JSONDecoder()
        for start, char in enumerate(cleaned):
            if char not in "[{":
                continue
            try:
                value, _end = decoder.raw_decode(cleaned[start:])
                return value
            except json.JSONDecodeError:
                continue
        raise LensError(f"LLM output was not parseable JSON: {cleaned[:240]!r}")

    @staticmethod
    def _source_quotes(excerpts: list[dict[str, object]]) -> dict[str, str]:
        return {str(item.get("source_session_id")): str(item.get("text") or "") for item in excerpts}

    def _validate_blocks(self, value: object, excerpts: list[dict[str, object]]) -> tuple[list[dict[str, str]], list[str]]:
        errors = []
        if isinstance(value, dict):
            value = value.get("blocks")
        if not isinstance(value, list):
            return [], ["top-level JSON value is not a list of blocks"]
        by_session: dict[str, list[str]] = {}
        titles: dict[str, str] = {}
        for excerpt in excerpts:
            sid = str(excerpt.get("source_session_id"))
            by_session.setdefault(sid, []).append(str(excerpt.get("text") or ""))
            titles[sid] = str(excerpt.get("source_title") or "")
        blocks = []
        for index, raw in enumerate(value):
            if not isinstance(raw, dict):
                errors.append(f"block {index + 1} is not an object")
                continue
            block = {key: _clean_text(raw.get(key) or "", 1200) for key in ("title", "thought", "feeling", "quote")}
            block["source_session_id"] = str(raw.get("source_session_id") or "")
            if not all(block.get(key) for key in ("title", "thought", "feeling", "quote", "source_session_id")):
                errors.append(f"block {index + 1} is missing a required field")
                continue
            texts = by_session.get(block["source_session_id"])
            if not texts:
                errors.append(f"block {index + 1} cites unknown source_session_id {block['source_session_id']}")
                continue
            if len(block["quote"]) < 24:
                errors.append(f"block {index + 1} quote is too short to verify")
                continue
            if not any(block["quote"] in text for text in texts):
                errors.append(f"block {index + 1} quote is not an exact substring of the cited excerpt")
                continue
            block["source_title"] = titles.get(block["source_session_id"], "")
            blocks.append(block)
        min_blocks = 4 if len(excerpts) >= 4 else max(1, len(excerpts))
        if not min_blocks <= len(blocks) <= 8:
            errors.append(f"expected {min_blocks}–8 valid blocks, got {len(blocks)}")
        return blocks[:8], errors

    def curate_blocks(self, excerpts: list[dict[str, object]] | dict[str, object]) -> list[dict[str, str]]:
        if isinstance(excerpts, dict):
            flat = list(excerpts.get("excerpts") or [])
        else:
            flat = list(excerpts)
        if not flat:
            raise LensError("cannot curate blocks: transcript slice contains no excerpts")
        min_blocks = 4 if len(flat) >= 4 else max(1, len(flat))
        count_hint = f"{min_blocks} to 8" if min_blocks < 8 else "8"
        prompt_input = json.dumps(flat, ensure_ascii=False, indent=2)
        base_prompt = f"""Extract semantic memory blocks from these real local agent-session excerpts.

Return ONLY a JSON array of {count_hint} objects. Each object MUST have exactly these keys:
{{"title","thought","feeling","source_session_id","source_title","quote"}}

Rules:
- thought: the durable idea, decision, tension, or operational lesson in 1–2 sentences.
- feeling: the emotional or motivational state evidenced by the excerpt, in 1 sentence.
- source_session_id: copy exactly from the excerpt.
- source_title: copy exactly from the excerpt.
- quote: a contiguous exact substring copied verbatim from that same excerpt's text, at least 24 characters. Do not paraphrase it.
- Prefer user and assistant meaning, not commands, paths, system noise, or tool mechanics.
- Do not invent events, chronology, feelings, or citations.

EXCERPTS JSON:
{prompt_input}
"""
        errors: list[str] = []
        for attempt in range(2):
            prompt = base_prompt
            if errors:
                prompt += "\nPREVIOUS OUTPUT FAILED VALIDATION:\n" + "\n".join(f"- {err}" for err in errors[:10])
                prompt += "\nCorrect every error and return ONLY the corrected JSON array.\n"
            raw = self._complete(prompt, max_tokens=2800, temperature=0.15)
            try:
                value = self._extract_json(raw)
            except LensError as exc:
                errors = [str(exc)]
                continue
            blocks, errors = self._validate_blocks(value, flat)
            if not errors:
                return blocks
        raise LensError("LLM curation failed validation: " + "; ".join(errors[:8]))

    @staticmethod
    def _quote_fragment_present(output: str, blocks: list[dict[str, object]]) -> bool:
        for block in blocks:
            quote = str(block.get("quote") or "")
            if len(quote) < 24:
                continue
            width = min(24, len(quote))
            for start in range(0, len(quote) - width + 1):
                if quote[start : start + width] in output:
                    return True
        return False

    @staticmethod
    def _validate_input_blocks(blocks: list[dict[str, object]]) -> None:
        if not isinstance(blocks, list) or not blocks:
            raise ValueError("blocks must be a non-empty list")
        required = ("title", "thought", "feeling", "source_session_id", "source_title", "quote")
        for index, block in enumerate(blocks, start=1):
            if not isinstance(block, dict):
                raise ValueError(f"block {index} is not an object")
            missing = [key for key in required if not str(block.get(key) or "").strip()]
            if missing:
                raise ValueError(f"block {index} missing required fields: {', '.join(missing)}")
            if len(str(block.get("quote") or "")) < 24:
                raise ValueError(f"block {index} quote must be at least 24 characters")

    @staticmethod
    def _valid_citation_count(output: str, blocks: list[dict[str, object]]) -> tuple[int, int]:
        pattern = re.compile(r'\[cite:\s*([^\s\]]+)\s*::\s*"((?:\\.|[^"\\]){8,1200})"\s*\]')
        citations = [(match.group(1), match.group(2).replace('\\"', '"')) for match in pattern.finditer(output)]
        valid = 0
        for source_id, fragment in citations:
            for block in blocks:
                if str(block.get("source_session_id")) == source_id and fragment in str(block.get("quote") or ""):
                    valid += 1
                    break
        return len(citations), valid

    def rotate_lens(
        self,
        blocks: list[dict[str, object]],
        persona: dict[str, object],
        mode: str,
        prompt_style: str = "",
    ) -> str:
        mode_prompts = {
            "breakthrough": (
                "Write a breakthrough reframe: a non-obvious solution synthesis. Attack the frame itself, "
                "identify the hidden bottleneck, propose a concrete experiment or mechanism, and name what "
                "the obvious answer misses. Use sharp operational language."
            ),
            "story": (
                "Write a compelling short story or essay draft grounded in the lived record. Make it narrative, "
                "specific, and emotionally honest, but do not invent events or facts beyond the cited excerpts."
            ),
            "critique": (
                "Apply Critical Distance to challenge the user's framing across these curated blocks:\n"
                "1. Surface the implicit narrative the user is telling themselves across the blocks.\n"
                "2. Name contradicting or missing evidence directly from the cited transcripts (cite at least "
                "two exact [cite: source_session_id :: \"quote fragment\"] spans).\n"
                "3. Pose one Ben Hunt-style forcing question: \"Why am I focusing on this now?\""
            ),
        }
        if mode not in mode_prompts:
            raise ValueError("mode must be 'breakthrough', 'story', or 'critique'")
        normalized_style = str(prompt_style or "").strip().lower()
        if normalized_style not in ("", "standard", "contradiction_resolution"):
            raise ValueError("prompt_style must be 'standard' or 'contradiction_resolution'")
        self._validate_input_blocks(blocks)
        name = str(persona.get("name") or persona.get("slug") or "persona")
        mode_instructions = mode_prompts[mode]
        if normalized_style == "contradiction_resolution":
            distinct_sources = list(dict.fromkeys(str(block.get("source_session_id") or "") for block in blocks if block.get("source_session_id")))
            sources_note = ", ".join(distinct_sources[:5]) if distinct_sources else "the cited sessions"
            mode_instructions = (
                f"{mode_instructions}\n\n"
                "COLLISION PROMPT — CONTRADICTION -> RESOLUTION:\n"
                f"- Collide the distinct source sessions ({sources_note}) as competing theses or realities.\n"
                "- Surface the sharpest contradiction, friction, or unspoken trade-off between them.\n"
                "- Propose a concrete resolution, invariant, or third-way mechanism that reconciles both sides "
                "and grounds each side with exact [cite: source_session_id :: \"quote fragment\"] evidence."
            )
        persona_body = _clean_text(persona.get("body") or "", 3600)
        blocks_json = json.dumps(blocks, ensure_ascii=False, indent=2)
        base_prompt = f"""You are rotating the expert lens of {name} over source-grounded memory blocks.

PERSONA DESCRIPTION: {persona.get('description') or ''}
PERSONA DOMAIN: {persona.get('domain') or ''}
PERSONA TAGS: {', '.join(str(t) for t in (persona.get('tags') or []))}
PERSONA FRAMEWORK TEXT:
{persona_body}

TASK MODE: {mode.upper()}
{mode_instructions}

CITATION CONTRACT — mandatory:
- Every output must explicitly cite the evidence it uses.
- Use this exact citation form at least twice: [cite: SOURCE_SESSION_ID :: "exact quote fragment"]
- SOURCE_SESSION_ID must exactly match a block's source_session_id.
- The quote fragment must be copied verbatim from that block's quote.
- Do not fabricate citations, facts, chronology, or emotional states.
- Output Markdown prose only; no JSON, no preface about being an AI.

CURATED BLOCKS JSON:
{blocks_json}
"""
        errors: list[str] = []
        source_ids = {str(block.get("source_session_id")) for block in blocks}
        for _attempt in range(2):
            prompt = base_prompt
            if errors:
                prompt += "\nPREVIOUS OUTPUT FAILED VALIDATION:\n" + "\n".join(f"- {err}" for err in errors)
                prompt += "\nCorrect the output and satisfy the citation contract exactly.\n"
            output = self._complete(prompt, max_tokens=3200, temperature=0.55 if mode == "story" else 0.35).strip()
            errors = []
            if len(output) < 220:
                errors.append("output is too short")
            citation_count, valid_citations = self._valid_citation_count(output, blocks)
            if citation_count < 2:
                errors.append("output contains fewer than two exact [cite: ... :: \"quote\"] citations")
            if valid_citations < 2:
                errors.append("fewer than two citations pair an exact source_session_id with a verbatim fragment from that block quote")
            if not errors:
                return output
        raise LensError("LLM lens rotation failed citation validation: " + "; ".join(errors))


class LibraryShelf:
    """Persists accepted Wisdom Library outputs as local markdown artifacts."""

    def __init__(self, root: Path = DEFAULT_SHELF_ROOT):
        self.root = Path(root)

    @staticmethod
    def _slugify(title: str) -> str:
        slug = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")
        return slug[:70] or "wisdom-artifact"

    @staticmethod
    def normalize_parent_ids(raw: object) -> list[str]:
        if not isinstance(raw, (list, tuple)):
            return []
        seen: set[str] = set()
        out: list[str] = []
        for item in raw:
            sid = str(item or "").strip()
            if not sid or sid in seen:
                continue
            seen.add(sid)
            out.append(sid)
            if len(out) >= 12:
                break
        return out

    @staticmethod
    def _split_frontmatter(text: str) -> tuple[dict[str, object], str]:
        if not text.startswith("---"):
            return {}, text
        end = text.find("\n---", 3)
        if end < 0:
            return {}, text
        raw_meta = text[3:end].strip()
        body = text[end + 4 :].lstrip("\n")
        if raw_meta.startswith("{"):
            try:
                parsed = json.loads(raw_meta)
                if isinstance(parsed, dict):
                    return parsed, body
            except json.JSONDecodeError:
                pass
        return _parse_frontmatter(text)

    @staticmethod
    def _extract_heading_title(body: str, fallback: str) -> str:
        for line in body.splitlines():
            if line.startswith("#"):
                heading = line.lstrip("# ").strip()
                if heading:
                    return heading
        return fallback

    @staticmethod
    def _extract_summary(body: str, limit: int = 200) -> str:
        for line in body.splitlines():
            stripped = line.strip()
            if not stripped or stripped.startswith("#"):
                continue
            cleaned = re.sub(r'\[cite:\s*[^\s\]]+\s*::\s*"[^"]*"\s*\]', "", stripped)
            cleaned = _clean_text(cleaned, limit)
            if cleaned:
                return cleaned
        return ""

    def save(self, title: str, content: str, metadata: dict[str, object] | None = None) -> Path:
        if not title.strip():
            raise ValueError("title is required")
        if not content.strip():
            raise ValueError("content is required")
        self.root.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        digest = hashlib.sha256(content.encode("utf-8")).hexdigest()[:10]
        filename = f"{stamp}-{self._slugify(title)}-{digest}.md"
        path = self.root / filename
        meta = dict(metadata or {})
        if "parent_session_ids" in meta:
            meta["parent_session_ids"] = self.normalize_parent_ids(meta.get("parent_session_ids"))
        meta.setdefault("title", title)
        meta.setdefault("created_at", datetime.now(timezone.utc).isoformat())
        front = "---\n" + json.dumps(meta, ensure_ascii=False, indent=2) + "\n---\n\n"
        tmp = path.with_suffix(".tmp")
        tmp.write_text(front + content.rstrip() + "\n", encoding="utf-8")
        os.replace(tmp, path)
        return path

    def synthesis_record(self, filename: str, text: str, modified: str = "") -> dict[str, object] | None:
        meta, body = self._split_frontmatter(text)
        parent_ids = self.normalize_parent_ids(meta.get("parent_session_ids"))
        if not parent_ids:
            return None
        stem = Path(filename).stem
        title = _clean_text(meta.get("title") or self._extract_heading_title(body, stem), 160) or stem
        return {
            "id": f"synthesis:{filename}",
            "filename": filename,
            "title": title,
            "mode": str(meta.get("mode") or "breakthrough"),
            "persona_slug": str(meta.get("persona_slug") or ""),
            "prompt_style": str(meta.get("prompt_style") or "standard"),
            "parent_session_ids": parent_ids,
            "created_at": str(meta.get("created_at") or modified or ""),
            "summary": self._extract_summary(body),
        }

    def read_shelf(self, filename: str) -> str:
        """Read one shelf artifact by flat markdown basename, symlink-safe.

        The strict flat-basename regex already bars any path component
        trickery; opening the shelf directory once and resolving the file with
        dir_fd additionally pins the parent so a swapped directory or final
        symlink cannot redirect the read. No path.resolve() is used, so
        symlink-loop RuntimeErrors cannot occur.
        """
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*\.md", filename):
            raise ValueError("invalid shelf filename")
        flags = os.O_RDONLY
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        if hasattr(os, "O_NONBLOCK"):
            flags |= os.O_NONBLOCK
        if hasattr(os, "O_DIRECTORY") and hasattr(os, "open"):
            root_fd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY)
            try:
                try:
                    fd = os.open(filename, flags, dir_fd=root_fd)
                except FileNotFoundError:
                    raise
                except OSError as exc:  # e.g. ELOOP when O_NOFOLLOW rejects a symlink
                    raise ValueError("invalid shelf file") from exc
            finally:
                os.close(root_fd)
        else:  # pragma: no cover - non-Linux fallback
            try:
                fd = os.open(self.root / filename, flags)
            except FileNotFoundError:
                raise
            except OSError as exc:
                raise ValueError("invalid shelf file") from exc
        with os.fdopen(fd, "r", encoding="utf-8") as handle:
            if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
                raise ValueError("invalid shelf file")
            return handle.read()

    def _iter_safe_shelves(self) -> list[tuple[os.stat_result, Path, str]]:
        if not self.root.is_dir():
            return []
        entries = []
        for path in self.root.glob("*.md"):
            try:
                st = path.lstat()
            except OSError:
                continue
            if not stat.S_ISREG(st.st_mode):
                continue  # skips symlinks (S_ISLNK) and non-regular files
            entries.append((st, path))
        entries.sort(key=lambda item: item[0].st_mtime, reverse=True)
        loaded: list[tuple[os.stat_result, Path, str]] = []
        for st, path in entries:
            try:
                # read_shelf goes through dir_fd+O_NOFOLLOW: a path swapped for
                # a symlink between lstat and read can no longer disclose
                # anything outside the shelf root. The saved lstat supplies
                # bytes/mtime so metadata never follows a later symlink.
                text = self.read_shelf(path.name)
            except (OSError, ValueError):
                continue
            loaded.append((st, path, text))
        return loaded

    def list_shelves(self) -> list[dict[str, object]]:
        items = []
        for st, path, text in self._iter_safe_shelves():
            meta, body = self._split_frontmatter(text)
            title = self._extract_heading_title(body, "") or str(meta.get("title") or path.stem)
            item: dict[str, object] = {
                "path": str(path),
                "filename": path.name,
                "title": title,
                "bytes": st.st_size,
                "modified": datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat(),
            }
            parent_ids = self.normalize_parent_ids(meta.get("parent_session_ids"))
            if parent_ids:
                item["parent_session_ids"] = parent_ids
            if meta.get("mode"):
                item["mode"] = str(meta["mode"])
            if meta.get("persona_slug"):
                item["persona_slug"] = str(meta["persona_slug"])
            if meta.get("prompt_style"):
                item["prompt_style"] = str(meta["prompt_style"])
            items.append(item)
        return items

    def list_syntheses(self) -> list[dict[str, object]]:
        syntheses: list[dict[str, object]] = []
        for st, path, text in self._iter_safe_shelves():
            modified = datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat()
            rec = self.synthesis_record(path.name, text, modified=modified)
            if rec is not None:
                syntheses.append(rec)
        return syntheses
