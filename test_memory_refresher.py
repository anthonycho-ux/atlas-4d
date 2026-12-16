#!/usr/bin/env python3
"""Tests for SessionMemoryRefresher, POST /api/refresh-session, and CLI."""

from __future__ import annotations

import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request

from live_delta import LiveDeltaCollector
from memory_refresher import SessionMemoryRefresher
from wisdom_library import LensError, LensRotator, LibraryShelf, PersonaPool, SessionTranscriptReader
from wisdom_server import LocalGraphIndex, WisdomServer, WisdomService

ROOT = Path(__file__).resolve().parent


def _no_proxy_opener() -> urllib.request.OpenerDirector:
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


class _FixtureWorkspace:
    """Creates isolated Hermes/Devin/Claude/Aside stores + local-graph.json for tests."""

    def __init__(self, tmpdir: str):
        self.root = Path(tmpdir)
        self.hermes_db = self.root / "hermes.db"
        self.devin_db = self.root / "devin.db"
        self.claude_root = self.root / "claude"
        self.aside_root = self.root / "aside-extracted"
        self.aside_raw_root = self.root / "aside-raw"
        self.graph_path = self.root / "local-graph.json"
        self.cache_dir = self.root / "cache"
        self.shelf_dir = self.root / "shelves"
        self.claude_root.mkdir(parents=True, exist_ok=True)
        self.aside_root.mkdir(parents=True, exist_ok=True)
        self.aside_raw_root.mkdir(parents=True, exist_ok=True)
        self.shelf_dir.mkdir(parents=True, exist_ok=True)

        self.hermes_id = "hermes:h_sess_1"
        self.devin_id = "devin:d_sess_1"
        self.claude_id = "claude:proj/c_sess_1.jsonl"
        self.aside_id = "aside:a_sess_1"

        self._build_hermes()
        self._build_devin()
        self._build_claude()
        self._build_aside()
        self._write_graph(end_ts=1_780_000_500.0)

    def _build_hermes(self) -> None:
        con = sqlite3.connect(self.hermes_db)
        try:
            con.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY)")
            con.execute(
                "CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT)"
            )
            con.execute("INSERT INTO sessions (id) VALUES (?)", ("h_sess_1",))
            con.executemany(
                "INSERT INTO messages (session_id, role, content) VALUES (?, ?, ?)",
                [
                    ("h_sess_1", "user", "Build a fast memory refresher for agent sessions."),
                    ("h_sess_1", "assistant", "Implemented SessionMemoryRefresher with read-only SQLite access."),
                    ("h_sess_1", "assistant", "Pending: wire POST /api/refresh-session and verify tests?"),
                ],
            )
            con.commit()
        finally:
            con.close()

    def _build_devin(self) -> None:
        con = sqlite3.connect(self.devin_db)
        try:
            con.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY)")
            con.execute(
                "CREATE TABLE message_nodes (session_id TEXT, node_id INTEGER, chat_message TEXT)"
            )
            con.execute("INSERT INTO sessions (id) VALUES (?)", ("d_sess_1",))
            con.executemany(
                "INSERT INTO message_nodes (session_id, node_id, chat_message) VALUES (?, ?, ?)",
                [
                    ("d_sess_1", 1, json.dumps({"role": "user", "content": "Debug Devin SQLite timeout in indexer."})),
                    ("d_sess_1", 2, json.dumps({"role": "assistant", "content": "Fixed connection leak and verified WAL mode."})),
                    ("d_sess_1", 3, json.dumps({"role": "assistant", "content": "Error: pytest failed on fixture cleanup."})),
                ],
            )
            con.commit()
        finally:
            con.close()

    def _build_claude(self) -> None:
        target = self.claude_root / "proj" / "c_sess_1.jsonl"
        target.parent.mkdir(parents=True, exist_ok=True)
        lines = [
            json.dumps({"type": "user", "message": {"content": "Refactor WisdomServer routing into clean methods."}}),
            json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": "Updated WisdomService and added unit tests."}]}}),
            json.dumps({"type": "assistant", "message": {"content": "Need to run final integration check on port 0."}}),
        ]
        target.write_text("\n".join(lines) + "\n", encoding="utf-8")

    def _build_aside(self) -> None:
        (self.aside_root / "a_sess_1.json").write_text(
            json.dumps({"summary": "Browser audit", "outcome": "Completed"}),
            encoding="utf-8",
        )
        (self.aside_raw_root / "a_sess_1.json").write_text(
            json.dumps(
                {
                    "messages": [
                        {"role": "user", "text": "Inspect dashboard layout on localhost."},
                        {"role": "assistant", "text": "Captured screenshot and decided to keep 3-column grid."},
                        {"role": "assistant", "text": "TODO: check mobile breakpoint spacing."},
                    ]
                }
            ),
            encoding="utf-8",
        )

    def _write_graph(self, end_ts: float) -> None:
        nodes = [
            {
                "id": self.hermes_id,
                "agent": "hermes",
                "title": "Hermes Memory Refresher",
                "project": "atlas-4d",
                "cwd": "/workspace/atlas-4d",
                "start": end_ts - 600.0,
                "end": end_ts,
                "size": 3,
                "resume_cmd": "hermes --resume h_sess_1",
                "cluster_id": 1,
            },
            {
                "id": self.devin_id,
                "agent": "devin",
                "title": "Devin SQLite Timeout Fix",
                "project": "atlas-4d",
                "cwd": "/workspace/atlas-4d",
                "start": end_ts - 900.0,
                "end": end_ts - 100.0,
                "size": 3,
                "resume_cmd": "devin --resume d_sess_1",
                "cluster_id": 1,
            },
            {
                "id": self.claude_id,
                "agent": "claude",
                "title": "Claude WisdomServer Refactor",
                "project": "atlas-4d",
                "cwd": "/workspace/atlas-4d",
                "start": end_ts - 1200.0,
                "end": end_ts - 200.0,
                "size": 3,
                "resume_cmd": "cd /workspace/atlas-4d && claude --resume c_sess_1",
                "cluster_id": 1,
            },
            {
                "id": self.aside_id,
                "agent": "aside",
                "title": "Aside Dashboard Audit",
                "project": "atlas-4d",
                "cwd": "",
                "start": end_ts - 1500.0,
                "end": end_ts - 300.0,
                "size": 3,
                "resume_cmd": "aside session a_sess_1",
                "cluster_id": 1,
            },
        ]
        self.graph_path.write_text(
            json.dumps({"generated_at": end_ts, "nodes": nodes, "clusters": [{"id": "idea:1", "label": "Atlas"}]}),
            encoding="utf-8",
        )

    def make_reader(self) -> SessionTranscriptReader:
        return SessionTranscriptReader(
            graph_path=self.graph_path,
            hermes_db=self.hermes_db,
            devin_db=self.devin_db,
            claude_root=self.claude_root,
            aside_root=self.aside_root,
            aside_raw_root=self.aside_raw_root,
        )


class SessionMemoryRefresherTestCase(unittest.TestCase):
    def test_fast_brief_across_all_four_agents(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            fx = _FixtureWorkspace(tmpdir)
            refresher = SessionMemoryRefresher(
                reader=fx.make_reader(),
                graph_path=fx.graph_path,
                cache_dir=fx.cache_dir,
            )

            expectations = [
                (fx.hermes_id, "Build a fast memory refresher", "hermes --resume h_sess_1"),
                (fx.devin_id, "Debug Devin SQLite timeout", "devin --resume d_sess_1"),
                (fx.claude_id, "Refactor WisdomServer routing", "claude --resume c_sess_1"),
                (fx.aside_id, "Inspect dashboard layout", "aside session a_sess_1"),
            ]
            for session_id, goal_fragment, cmd_fragment in expectations:
                t0 = time.perf_counter()
                brief = refresher.refresh(session_id, mode="fast", now_ts=1_780_086_900.0)
                elapsed_ms = (time.perf_counter() - t0) * 1000.0
                self.assertLess(elapsed_ms, 50.0, f"{session_id} fast brief took {elapsed_ms:.2f}ms")
                self.assertEqual(brief["session_id"], session_id)
                self.assertEqual(brief["mode_used"], "fast")
                self.assertFalse(brief["cached"])
                self.assertIn(goal_fragment, str(brief["goal"]))
                self.assertTrue(brief["where_stopped"])
                self.assertEqual(brief["where_stopped"], brief["last_stopped"])
                self.assertTrue(brief["open_or_blocked"], f"{session_id} should detect open loops")
                self.assertEqual(brief["open_or_blocked"], brief["open_loops"])
                self.assertIn(cmd_fragment, str(brief["resume_cmd"]))
                self.assertIn(cmd_fragment, str(brief["next_move"]))
                self.assertIn("transcript_stats", brief)
                self.assertEqual(brief["transcript_stats"]["turn_count"], 3)

    def test_cache_hit_and_invalidation_when_end_advances(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            fx = _FixtureWorkspace(tmpdir)
            refresher = SessionMemoryRefresher(
                reader=fx.make_reader(),
                graph_path=fx.graph_path,
                cache_dir=fx.cache_dir,
            )

            first = refresher.refresh(fx.hermes_id, mode="fast", now_ts=1_780_001_000.0)
            self.assertFalse(first["cached"])

            second = refresher.refresh(fx.hermes_id, mode="fast", now_ts=1_780_002_000.0)
            self.assertTrue(second["cached"])
            self.assertEqual(second["goal"], first["goal"])

            # Advance end timestamp in local-graph.json -> cache key changes -> fresh computation.
            fx._write_graph(end_ts=1_780_000_999.0)
            third = refresher.refresh(fx.hermes_id, mode="fast", now_ts=1_780_002_500.0)
            self.assertFalse(third["cached"])
            self.assertEqual(third["end"], 1_780_000_999.0)

    def test_deep_mode_with_injected_llm_and_graceful_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            fx = _FixtureWorkspace(tmpdir)

            def fake_complete(prompt: str, max_tokens: int, temperature: float) -> str:
                del prompt, max_tokens, temperature
                return json.dumps(
                    {
                        "goal": "Build the SessionMemoryRefresher backend.",
                        "where_stopped": "Pending API wiring and unit test run.",
                        "decisions_locked": ["Use read-only SQLite connections"],
                        "open_or_blocked": ["Wire POST /api/refresh-session"],
                        "next_move": "Edit wisdom_server.py and run unittest.",
                        "citations": [f"{fx.hermes_id}#1", f"{fx.hermes_id}#3"],
                    }
                )

            deep_refresher = SessionMemoryRefresher(
                reader=fx.make_reader(),
                graph_path=fx.graph_path,
                cache_dir=fx.cache_dir,
                lens=LensRotator(complete_fn=fake_complete),
            )
            deep = deep_refresher.refresh(fx.hermes_id, mode="deep", now_ts=1_780_001_000.0)
            self.assertEqual(deep["mode_used"], "deep")
            self.assertFalse(deep["cached"])
            self.assertEqual(deep["goal"], "Build the SessionMemoryRefresher backend.")
            self.assertEqual(deep["decisions_locked"], ["Use read-only SQLite connections"])
            self.assertEqual(deep["citations"], [f"{fx.hermes_id}#1", f"{fx.hermes_id}#3"])

            # Fallback to fast mode when LLM lane raises LensError.
            def failing_lane() -> LensRotator:
                raise LensError("no gateway or claude CLI available")

            fallback_refresher = SessionMemoryRefresher(
                reader=fx.make_reader(),
                graph_path=fx.graph_path,
                cache_dir=fx.root / "cache-fallback",
                lens_provider=failing_lane,
            )
            fallback = fallback_refresher.refresh(fx.hermes_id, mode="deep", now_ts=1_780_001_000.0)
            self.assertEqual(fallback["mode_used"], "fast")
            self.assertIn("Build a fast memory refresher", str(fallback["goal"]))


class RefreshSessionRouteTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.fx = _FixtureWorkspace(self._tmpdir.name)
        graph = LocalGraphIndex(self.fx.graph_path)
        reader = self.fx.make_reader()
        delta_collector = LiveDeltaCollector(
            hermes_db=self.fx.root / "missing-hermes.db",
            devin_db=self.fx.root / "missing-devin.db",
            claude_root=self.fx.root / "missing-claude",
        )
        refresher = SessionMemoryRefresher(
            reader=reader,
            graph_path=self.fx.graph_path,
            cache_dir=self.fx.cache_dir,
            delta_collector=delta_collector,
            lens_provider=self._failing_lens,
        )
        service = WisdomService(
            graph=graph,
            personas=PersonaPool(roots=[]),
            reader=reader,
            shelf=LibraryShelf(self.fx.shelf_dir),
            delta_collector=delta_collector,
            refresher=refresher,
        )
        self.server = WisdomServer(port=0, service=service, web_root=ROOT / "web")
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base_url = f"http://127.0.0.1:{self.server.port}"
        self.opener = _no_proxy_opener()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.close()
        self.thread.join(timeout=2)
        self._tmpdir.cleanup()

    @staticmethod
    def _failing_lens() -> LensRotator:
        raise LensError("no lane in server test")

    def _post_json(
        self,
        path: str,
        body: object,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, object]]:
        data = json.dumps(body).encode("utf-8")
        req_headers = {"Content-Type": "application/json"}
        if headers:
            req_headers.update(headers)
        req = urllib.request.Request(f"{self.base_url}{path}", data=data, headers=req_headers, method="POST")
        try:
            with self.opener.open(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            return exc.code, json.loads(exc.read().decode("utf-8"))

    def test_post_refresh_session_valid_invalid_and_security_boundaries(self) -> None:
        status, payload = self._post_json(
            "/api/refresh-session",
            {"session_id": self.fx.hermes_id, "mode": "fast"},
        )
        self.assertEqual(status, 200)
        for key in (
            "session_id",
            "title",
            "agent",
            "project",
            "start",
            "end",
            "age_days",
            "mode_used",
            "cached",
            "goal",
            "where_stopped",
            "decisions_locked",
            "open_or_blocked",
            "next_move",
            "resume_cmd",
            "resume_with_context",
            "generated_at",
        ):
            self.assertIn(key, payload)
        self.assertEqual(payload["session_id"], self.fx.hermes_id)
        self.assertEqual(payload["mode_used"], "fast")
        self.assertFalse(payload["cached"])

        # Second call hits cache.
        status2, payload2 = self._post_json(
            "/api/refresh-session",
            {"session_id": self.fx.hermes_id, "mode": "fast"},
        )
        self.assertEqual(status2, 200)
        self.assertTrue(payload2["cached"])

        # 400 on empty or unknown session_id or bad mode.
        for bad_body in (
            {},
            {"session_id": "   "},
            {"session_id": 123},
            {"session_id": "hermes:does_not_exist"},
            {"session_id": self.fx.hermes_id, "mode": "invalid"},
        ):
            bad_status, _ = self._post_json("/api/refresh-session", bad_body)
            self.assertEqual(bad_status, 400)

        # 403 on non-loopback Host or Origin.
        s_host, _ = self._post_json(
            "/api/refresh-session",
            {"session_id": self.fx.hermes_id, "mode": "fast"},
            headers={"Host": "evil.example:8814"},
        )
        self.assertEqual(s_host, 403)

        s_origin, _ = self._post_json(
            "/api/refresh-session",
            {"session_id": self.fx.hermes_id, "mode": "fast"},
            headers={"Origin": "https://evil.example"},
        )
        self.assertEqual(s_origin, 403)


class CliAndUntouchedFilesTestCase(unittest.TestCase):
    def test_cli_smoke_fast_and_untouched_files(self) -> None:
        graph_path = ROOT / "web" / "local-graph.json"
        if not graph_path.is_file():
            self.skipTest("web/local-graph.json not present")
        graph = json.loads(graph_path.read_text(encoding="utf-8"))
        nodes = graph.get("nodes") or []
        if not nodes:
            self.skipTest("web/local-graph.json has no nodes")

        # Pick the first node whose transcript is readable by SessionTranscriptReader.
        reader = SessionTranscriptReader()
        target_id = None
        for node in nodes[:50]:
            sid = str(node.get("id") or "")
            if not sid:
                continue
            try:
                reader.read_session(sid)
                target_id = sid
                break
            except (OSError, ValueError, sqlite3.Error, json.JSONDecodeError):
                continue
        if target_id is None:
            self.skipTest("no readable session found in first 50 local-graph nodes")

        proc = subprocess.run(
            [sys.executable, str(ROOT / "memory_refresher.py"), target_id, "--fast", "--json"],
            cwd=str(ROOT),
            text=True,
            capture_output=True,
            timeout=15,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertEqual(data["session_id"], target_id)
        self.assertEqual(data["mode_used"], "fast")

        git_proc = subprocess.run(
            ["git", "diff", "--exit-code", "--", "web/graph.json", "extract.py"],
            cwd=str(ROOT),
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(git_proc.returncode, 0, git_proc.stdout + git_proc.stderr)


if __name__ == "__main__":
    unittest.main()
