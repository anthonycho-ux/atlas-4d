#!/usr/bin/env python3
"""Two-speed real-time session delta collector and background graph refresher.

All SQLite stores are opened strictly read-only (?mode=ro) and only metadata
columns are queried (never message bodies).  Claude JSONL sessions are scanned
by mtime stat first and parsed via bounded header/tail reads only for recent
files.
"""

from __future__ import annotations

import json
import math
import os
import re
import sqlite3
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

from extract import (
    CLAUDE_ROOT,
    DEVIN_DB,
    HERMES_DB,
    basename_project,
    decode_claude_project_path,
    finite_time,
    parse_iso_timestamp,
)

ROOT = Path(__file__).resolve().parent
DEFAULT_HERMES_DB = Path(HERMES_DB)
DEFAULT_DEVIN_DB = Path(DEVIN_DB)
DEFAULT_CLAUDE_ROOT = Path(CLAUDE_ROOT)
DEFAULT_LOCAL_GRAPH_PATH = ROOT / "web" / "local-graph.json"
DEFAULT_EXTRACT_LOCAL_SCRIPT = ROOT / "extract_local.py"
DEFAULT_LIMIT = 100
DEFAULT_LIVE_WINDOW_SECONDS = 600.0
DEFAULT_CLAUDE_HEAD_BYTES = 32768
DEFAULT_CLAUDE_TAIL_BYTES = 32768

TAG_PREFIX_RE = re.compile(r"^(?:\s*(?:<[^>]{1,120}>|\[[^\]]{1,80}\])\s*)+")
WHITESPACE_RE = re.compile(r"\s+")


class LiveDeltaCollector:
    """Fast read-only delta collector across Hermes, Devin, and Claude stores."""

    def __init__(
        self,
        hermes_db: Path = DEFAULT_HERMES_DB,
        devin_db: Path = DEFAULT_DEVIN_DB,
        claude_root: Path = DEFAULT_CLAUDE_ROOT,
        limit: int = DEFAULT_LIMIT,
        live_window_seconds: float = DEFAULT_LIVE_WINDOW_SECONDS,
        claude_head_bytes: int = DEFAULT_CLAUDE_HEAD_BYTES,
        claude_tail_bytes: int = DEFAULT_CLAUDE_TAIL_BYTES,
        clock: Callable[[], float] = time.time,
        home_dir: str | None = None,
    ):
        self._hermes_db = Path(hermes_db)
        self._devin_db = Path(devin_db)
        self._claude_root = Path(claude_root)
        self._limit = max(1, int(limit))
        self._live_window_seconds = max(0.0, float(live_window_seconds))
        self._claude_head_bytes = max(1024, int(claude_head_bytes))
        self._claude_tail_bytes = max(1024, int(claude_tail_bytes))
        self._clock = clock
        self._home_dir = (home_dir if home_dir is not None else str(Path.home())).rstrip("/")

    def collect(
        self,
        since: float | None = None,
        graph_generated_at: float | None = None,
    ) -> dict[str, object]:
        """Collect up to `limit` newest delta or live sessions across local stores."""
        t0 = time.perf_counter()
        now_ts = float(self._clock())
        base_gen = float(graph_generated_at or 0.0)
        since_ts = base_gen if since is None else float(since)
        if not math.isfinite(since_ts):
            raise ValueError("since must be finite")

        # Capture both sessions newer than `since` and currently live sessions.
        cutoff = min(since_ts, now_ts - self._live_window_seconds)

        candidates: list[dict[str, object]] = []
        candidates.extend(self._collect_hermes(since_ts, cutoff, now_ts))
        candidates.extend(self._collect_devin(since_ts, cutoff, now_ts))
        candidates.extend(self._collect_claude(since_ts, cutoff, now_ts))

        candidates.sort(key=lambda item: (-float(item["end"]), -float(item["start"]), str(item["id"])))
        sessions = candidates[: self._limit]

        counts = {
            "hermes": 0,
            "devin": 0,
            "claude": 0,
            "live": 0,
            "total": len(sessions),
        }
        for item in sessions:
            agent = str(item["agent"])
            if agent in counts:
                counts[agent] += 1
            if item["live"]:
                counts["live"] += 1

        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        return {
            "server_time": round(now_ts, 3),
            "graph_generated_at": round(base_gen, 3),
            "elapsed_ms": elapsed_ms,
            "sessions": sessions,
            "counts": counts,
        }

    def _connect_readonly(self, path: Path) -> sqlite3.Connection:
        return sqlite3.connect(f"file:{path.as_posix()}?mode=ro", uri=True, timeout=1.0)

    def _local_project(self, path_value: str | None) -> str:
        if path_value and str(path_value).rstrip("/") == self._home_dir:
            return "~"
        return basename_project(path_value)

    @staticmethod
    def _clean_text(value: object, limit: int = 96, strip_tags: bool = False) -> str:
        if not value:
            return ""
        raw = TAG_PREFIX_RE.sub("", str(value)).strip() if strip_tags else str(value)
        text = WHITESPACE_RE.sub(" ", raw).strip()
        if not text:
            return ""
        if len(text) > limit:
            return text[: max(0, limit - 1)].rstrip() + "…"
        return text

    @staticmethod
    def _fallback_title(project: str, agent_label: str, start_ts: float) -> str:
        date_ymd = datetime.fromtimestamp(start_ts, tz=timezone.utc).strftime("%Y-%m-%d")
        if project and project not in ("unknown", "other", "Work", "Projects"):
            return f"{project} · {date_ymd}"
        return f"{agent_label} · {date_ymd}"

    def _build_session(
        self,
        *,
        session_id: str,
        agent: str,
        title: str,
        project: str,
        start: float,
        end: float,
        size: int,
        source: str,
        now_ts: float,
    ) -> dict[str, object]:
        return {
            "id": session_id,
            "agent": agent,
            "title": title,
            "project": project,
            "start": round(start, 3),
            "end": round(end, 3),
            "live": (now_ts - end) <= self._live_window_seconds,
            "size": int(max(0, size)),
            "source": source,
        }

    def _include_session(self, end: float, since_ts: float, now_ts: float) -> bool:
        return end > since_ts or (now_ts - end) <= self._live_window_seconds

    def _collect_hermes(self, since_ts: float, cutoff: float, now_ts: float) -> list[dict[str, object]]:
        if not self._hermes_db.is_file():
            return []
        sessions: list[dict[str, object]] = []
        con = self._connect_readonly(self._hermes_db)
        try:
            rows = con.execute(
                """
                SELECT id, source, started_at, ended_at, last_activity_at,
                       message_count, tool_call_count, title, cwd, git_repo_root
                FROM sessions
                WHERE message_count > 0
                  AND (COALESCE(last_activity_at, started_at) > ? OR ended_at > ?)
                ORDER BY COALESCE(ended_at, last_activity_at, started_at) DESC
                LIMIT ?
                """,
                (cutoff, cutoff, self._limit),
            ).fetchall()
        finally:
            con.close()

        for (
            session_id,
            source,
            started_at,
            ended_at,
            last_activity_at,
            msg_count,
            tool_count,
            title,
            cwd,
            git_repo_root,
        ) in rows:
            start = finite_time(started_at)
            if start is None:
                continue
            end = finite_time(ended_at) or finite_time(last_activity_at) or start
            if end < start:
                end = start
            if not self._include_session(end, since_ts, now_ts):
                continue
            proj = self._local_project(git_repo_root or cwd)
            src = str(source or "unknown")
            real_title = (
                self._clean_text(title, limit=96, strip_tags=True)
                or self._fallback_title(proj, f"hermes {src}", start)
            )
            size = int(msg_count or 0) + int(tool_count or 0)
            sessions.append(
                self._build_session(
                    session_id=f"hermes:{session_id}",
                    agent="hermes",
                    title=real_title,
                    project=proj,
                    start=start,
                    end=end,
                    size=size,
                    source=src,
                    now_ts=now_ts,
                )
            )
        return sessions

    def _collect_devin(self, since_ts: float, cutoff: float, now_ts: float) -> list[dict[str, object]]:
        if not self._devin_db.is_file():
            return []
        con = self._connect_readonly(self._devin_db)
        try:
            rows = con.execute(
                """
                SELECT id, working_directory, created_at, last_activity_at, title
                FROM sessions
                WHERE last_activity_at > ?
                ORDER BY last_activity_at DESC
                LIMIT ?
                """,
                (cutoff, self._limit),
            ).fetchall()
            matched: list[tuple[str, str | None, float, float, str | None]] = []
            for session_id, working_dir, created_at, last_activity_at, title in rows:
                start = finite_time(created_at)
                if start is None:
                    continue
                end = finite_time(last_activity_at) or start
                if end < start:
                    end = start
                if self._include_session(end, since_ts, now_ts):
                    matched.append((str(session_id), working_dir, start, end, title))

            counts: dict[str, int] = {}
            if matched:
                # Covering index idx_message_nodes_session avoids touching node bodies.
                placeholders = ",".join("?" for _ in matched)
                counts = dict(
                    con.execute(
                        f"SELECT session_id, COUNT(*) FROM message_nodes WHERE session_id IN ({placeholders}) GROUP BY session_id",
                        [item[0] for item in matched],
                    ).fetchall()
                )
        finally:
            con.close()

        sessions: list[dict[str, object]] = []
        for session_id, working_dir, start, end, title in matched:
            proj = self._local_project(working_dir)
            real_title = (
                self._clean_text(title, limit=96, strip_tags=True)
                or self._fallback_title(proj, "devin", start)
            )
            sessions.append(
                self._build_session(
                    session_id=f"devin:{session_id}",
                    agent="devin",
                    title=real_title,
                    project=proj,
                    start=start,
                    end=end,
                    size=int(counts.get(session_id, 0)),
                    source="devin-cli",
                    now_ts=now_ts,
                )
            )
        return sessions

    def _collect_claude(self, since_ts: float, cutoff: float, now_ts: float) -> list[dict[str, object]]:
        if not self._claude_root.is_dir():
            return []
        candidates: list[tuple[float, int, Path]] = []
        for dirpath, _dirnames, filenames in os.walk(self._claude_root):
            for filename in filenames:
                if not filename.endswith(".jsonl"):
                    continue
                path = Path(dirpath) / filename
                try:
                    st = path.stat()
                except OSError:
                    continue
                if st.st_mtime > cutoff:
                    candidates.append((float(st.st_mtime), int(st.st_size), path))

        candidates.sort(key=lambda item: item[0], reverse=True)
        sessions: list[dict[str, object]] = []
        for mtime, byte_size, path in candidates[: self._limit]:
            session = self._read_claude_metadata(path, byte_size, mtime, since_ts, now_ts)
            if session is not None:
                sessions.append(session)
        return sessions

    def _read_claude_metadata(
        self,
        path: Path,
        byte_size: int,
        mtime: float,
        since_ts: float,
        now_ts: float,
    ) -> dict[str, object] | None:
        try:
            with path.open("rb") as handle:
                if byte_size <= self._claude_head_bytes + self._claude_tail_bytes:
                    head = handle.read()
                    tail = b""
                else:
                    head = handle.read(self._claude_head_bytes)
                    handle.seek(max(0, byte_size - self._claude_tail_bytes))
                    tail = handle.read(self._claude_tail_bytes)
        except OSError:
            return None

        first_ts: float | None = None
        last_ts: float | None = None
        custom_title: str | None = None
        ai_title: str | None = None
        summary_title: str | None = None
        last_prompt: str | None = None
        first_user_msg: str | None = None

        sample_bytes = len(head) + len(tail)
        sample_lines = 0
        for chunk in (head, tail):
            if not chunk:
                continue
            for raw_line in chunk.splitlines():
                sample_lines += 1
                line = raw_line.strip()
                if not (line.startswith(b"{") and line.endswith(b"}")):
                    continue
                try:
                    rec = json.loads(line.decode("utf-8", errors="replace"))
                except (json.JSONDecodeError, ValueError):
                    continue
                if not isinstance(rec, dict):
                    continue
                ts = parse_iso_timestamp(rec.get("timestamp"))
                if ts is not None:
                    if first_ts is None or ts < first_ts:
                        first_ts = ts
                    if last_ts is None or ts > last_ts:
                        last_ts = ts
                rtype = rec.get("type")
                if rtype == "custom-title" and rec.get("customTitle"):
                    custom_title = self._clean_text(rec.get("customTitle"), limit=96)
                elif rtype == "ai-title" and rec.get("aiTitle"):
                    ai_title = self._clean_text(rec.get("aiTitle"), limit=96)
                elif rtype == "agent-name" and rec.get("agentName") and not ai_title:
                    ai_title = self._clean_text(rec.get("agentName"), limit=96)
                elif rtype == "summary" and rec.get("summary") and not summary_title:
                    summary_title = self._clean_text(rec.get("summary"), limit=96)
                elif rtype == "last-prompt" and rec.get("lastPrompt"):
                    last_prompt = self._clean_text(rec.get("lastPrompt"), limit=240, strip_tags=True)
                elif rtype == "user" and not first_user_msg:
                    msg = rec.get("message")
                    if isinstance(msg, dict):
                        txt = self._clean_text(self._extract_claude_text(msg.get("content")), limit=240, strip_tags=True)
                        if txt and not txt.startswith("<"):
                            first_user_msg = txt

        start = first_ts if first_ts is not None else mtime
        end = last_ts if last_ts is not None else mtime
        if end < start:
            end = start
        if not self._include_session(end, since_ts, now_ts):
            return None

        rel = path.relative_to(self._claude_root).as_posix()
        parts = path.relative_to(self._claude_root).parts
        encoded_proj = parts[0] if len(parts) > 1 else "unknown"
        proj = self._local_project(decode_claude_project_path(encoded_proj))
        real_title = (
            custom_title
            or ai_title
            or summary_title
            or self._clean_text(first_user_msg, limit=72, strip_tags=True)
            or self._clean_text(last_prompt, limit=72)
            or self._fallback_title(proj, "claude-code", start)
        )
        if not tail:
            size = sample_lines
        elif sample_bytes > 0 and sample_lines > 0:
            size = max(sample_lines, round(byte_size * (sample_lines / sample_bytes)))
        else:
            size = max(1, byte_size // 4096)

        return self._build_session(
            session_id=f"claude:{rel}",
            agent="claude",
            title=real_title,
            project=proj,
            start=start,
            end=end,
            size=size,
            source="claude-code",
            now_ts=now_ts,
        )

    @staticmethod
    def _extract_claude_text(content: object) -> str:
        if isinstance(content, str):
            return content
        if isinstance(content, list):
            parts = [
                str(item.get("text") or "")
                for item in content
                if isinstance(item, dict) and item.get("type") == "text"
            ]
            return " ".join(parts)
        return ""


class GraphRefresher:
    """Single-flight background runner for extract_local.py + reload callback."""

    def __init__(
        self,
        script_path: Path = DEFAULT_EXTRACT_LOCAL_SCRIPT,
        graph_path: Path = DEFAULT_LOCAL_GRAPH_PATH,
        python_executable: str = sys.executable,
        on_complete: Callable[[], object] | None = None,
        runner: Callable[[list[str]], subprocess.CompletedProcess[str]] | None = None,
        clock: Callable[[], float] = time.time,
        cwd: Path | None = None,
    ):
        self._script_path = Path(script_path)
        self._graph_path = Path(graph_path)
        self._python_executable = python_executable
        self._on_complete = on_complete
        self._runner = runner
        self._clock = clock
        self._cwd = Path(cwd) if cwd is not None else self._script_path.parent
        self._lock = threading.Lock()
        self._status = "idle"
        self._started_at: float | None = None
        self._finished_at: float | None = None
        self._generated_at: float | None = None
        self._node_count: int | None = None
        self._error: str | None = None
        self._thread: threading.Thread | None = None
        self._load_graph_metadata_unlocked()

    def _load_graph_metadata_unlocked(self) -> None:
        if not self._graph_path.is_file():
            return
        try:
            graph = json.loads(self._graph_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return
        if not isinstance(graph, dict):
            return
        gen = finite_time(graph.get("generated_at"))
        if gen is not None:
            self._generated_at = round(gen, 3)
        nodes = graph.get("nodes")
        if isinstance(nodes, list):
            self._node_count = len(nodes)

    def _snapshot_unlocked(self) -> dict[str, object]:
        return {
            "status": self._status,
            "started_at": self._started_at,
            "finished_at": self._finished_at,
            "generated_at": self._generated_at,
            "node_count": self._node_count,
            "error": self._error,
        }

    def status(self) -> dict[str, object]:
        """Return a thread-safe snapshot of the current refresh status."""
        with self._lock:
            if self._status == "idle" and self._generated_at is None:
                self._load_graph_metadata_unlocked()
            return self._snapshot_unlocked()

    def trigger(self) -> dict[str, object]:
        """Start extract_local.py in the background unless already running."""
        with self._lock:
            if self._status == "running":
                payload = self._snapshot_unlocked()
                payload["started"] = False
                payload["already_running"] = True
                return payload
            self._status = "running"
            self._started_at = round(float(self._clock()), 3)
            self._finished_at = None
            self._error = None
            thread = threading.Thread(
                target=self._run_worker,
                name="atlas-graph-refresh",
                daemon=True,
            )
            self._thread = thread
            payload = self._snapshot_unlocked()
            payload["started"] = True
            payload["already_running"] = False
            thread.start()
            return payload

    def wait(self, timeout: float | None = None) -> bool:
        """Wait for any in-flight refresh thread to finish."""
        with self._lock:
            thread = self._thread
        if thread is None:
            return True
        thread.join(timeout=timeout)
        return not thread.is_alive()

    def _execute_script(self) -> subprocess.CompletedProcess[str]:
        cmd = [self._python_executable, str(self._script_path)]
        if self._runner is not None:
            return self._runner(cmd)
        return subprocess.run(
            cmd,
            cwd=str(self._cwd),
            text=True,
            capture_output=True,
            check=False,
        )

    def _run_worker(self) -> None:
        try:
            proc = self._execute_script()
            if proc.returncode != 0:
                detail = (proc.stderr or proc.stdout or f"exit code {proc.returncode}").strip()
                raise RuntimeError(detail[-500:] if detail else f"exit code {proc.returncode}")
            if self._on_complete is not None:
                self._on_complete()
            with self._lock:
                self._load_graph_metadata_unlocked()
                self._status = "idle"
                self._finished_at = round(float(self._clock()), 3)
                self._error = None
        except Exception as exc:  # worker boundary: surface error in status instead of silent thread death
            with self._lock:
                self._status = "error"
                self._finished_at = round(float(self._clock()), 3)
                self._error = str(exc)[:500]
