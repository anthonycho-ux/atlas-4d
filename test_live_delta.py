#!/usr/bin/env python3
"""Unit and integration tests for live_delta.py and wisdom_server.py live routes."""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

from live_delta import GraphRefresher, LiveDeltaCollector
from wisdom_server import LocalGraphIndex, WisdomServer, WisdomService

REPO_ROOT = Path(__file__).resolve().parent
PUBLIC_GRAPH = REPO_ROOT / "web" / "graph.json"
EXTRACT_PY = REPO_ROOT / "extract.py"
REAL_HERMES_DB = Path.home() / ".hermes" / "state.db"
REAL_DEVIN_DB = Path.home() / ".local" / "share" / "devin" / "cli" / "sessions.db"
REAL_CLAUDE_ROOT = Path.home() / ".claude" / "projects"


def _sha256(path: Path) -> str | None:
    try:
        digest = hashlib.sha256()
        with path.open("rb") as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(chunk)
        return digest.hexdigest()
    except OSError:
        return None


def _create_hermes_fixture(db_path: Path, now_ts: float) -> None:
    con = sqlite3.connect(str(db_path))
    try:
        con.execute("PRAGMA journal_mode=WAL")
        con.execute(
            """
            CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                source TEXT NOT NULL,
                started_at REAL NOT NULL,
                ended_at REAL,
                last_activity_at REAL,
                message_count INTEGER DEFAULT 0,
                tool_call_count INTEGER DEFAULT 0,
                title TEXT,
                cwd TEXT,
                git_repo_root TEXT
            )
            """
        )
        con.execute(
            """
            CREATE TABLE messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                role TEXT NOT NULL,
                content TEXT
            )
            """
        )
        rows = [
            ("h-live", "cli", now_ts - 300, now_ts - 60, now_ts - 60, 10, 4, "Live Hermes work", "/workspace/atlas-4d", "/workspace/atlas-4d"),
            ("h-recent", "telegram", now_ts - 3600, now_ts - 1800, now_ts - 1800, 5, 2, "Recent Hermes task", "/workspace/kiban", None),
            ("h-empty", "cron", now_ts - 100, now_ts - 90, now_ts - 90, 0, 0, "Empty shell", str(Path.home()), None),
            ("h-old", "discord", now_ts - 86400, now_ts - 86000, now_ts - 86000, 12, 3, "Old Hermes task", str(Path.home()), None),
        ]
        con.executemany(
            "INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            rows,
        )
        con.execute("INSERT INTO messages (session_id, role, content) VALUES ('h-live', 'user', 'SECRET_BODY_DO_NOT_READ')")
        con.commit()
    finally:
        con.close()


def _create_devin_fixture(db_path: Path, now_ts: float) -> None:
    con = sqlite3.connect(str(db_path))
    try:
        con.execute("PRAGMA journal_mode=WAL")
        con.execute(
            """
            CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                working_directory TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                last_activity_at INTEGER NOT NULL,
                title TEXT
            )
            """
        )
        con.execute(
            """
            CREATE TABLE message_nodes (
                row_id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                chat_message TEXT NOT NULL
            )
            """
        )
        con.execute("CREATE INDEX idx_message_nodes_session ON message_nodes(session_id)")
        con.execute("CREATE INDEX idx_sessions_activity ON sessions(last_activity_at DESC)")
        con.execute(
            "INSERT INTO sessions VALUES (?, ?, ?, ?, ?)",
            ("d-live", "/workspace/atlas-4d", int(now_ts - 500), int(now_ts - 120), "Devin live delta"),
        )
        con.execute(
            "INSERT INTO sessions VALUES (?, ?, ?, ?, ?)",
            ("d-old", "/workspace/atlas-4d", int(now_ts - 90000), int(now_ts - 89000), "Devin old session"),
        )
        for idx in range(7):
            con.execute(
                "INSERT INTO message_nodes (session_id, chat_message) VALUES (?, ?)",
                ("d-live", f"SECRET_DEVIN_NODE_{idx}"),
            )
        con.commit()
    finally:
        con.close()


def _iso_utc(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat().replace("+00:00", "Z")


def _create_claude_fixture(claude_root: Path, now_ts: float) -> tuple[Path, Path, Path]:
    proj_dir = claude_root / "-home-acho-Work-atlas-4d"
    proj_dir.mkdir(parents=True, exist_ok=True)

    # Small recent file
    recent_file = proj_dir / "session-recent.jsonl"
    recent_lines = [
        json.dumps({"type": "user", "timestamp": _iso_utc(now_ts - 480), "message": {"content": "Inspect live delta"}}),
        json.dumps({"type": "ai-title", "aiTitle": "Claude recent delta"}),
        json.dumps({"type": "last-prompt", "timestamp": _iso_utc(now_ts - 120), "lastPrompt": "Verify live feed"}),
    ]
    recent_file.write_text("\n".join(recent_lines) + "\n", encoding="utf-8")
    os.utime(recent_file, (now_ts - 120, now_ts - 120))

    # Large (>96KB) recent file to test bounded header/tail parsing
    large_file = proj_dir / "session-large.jsonl"
    head_rec = json.dumps({"type": "custom-title", "customTitle": "Large Claude session", "timestamp": _iso_utc(now_ts - 900)})
    filler_rec = json.dumps({"type": "assistant", "message": {"content": "x" * 1024}})
    tail_rec = json.dumps({"type": "last-prompt", "lastPrompt": "Tail prompt", "timestamp": _iso_utc(now_ts - 60)})
    with large_file.open("w", encoding="utf-8") as handle:
        handle.write(head_rec + "\n")
        for _ in range(95):
            handle.write(filler_rec + "\n")
        handle.write(tail_rec + "\n")
    os.utime(large_file, (now_ts - 60, now_ts - 60))

    # Old file that must never be opened when since is newer
    old_file = proj_dir / "session-old.jsonl"
    old_file.write_text(json.dumps({"type": "user", "message": {"content": "Old"}}) + "\n", encoding="utf-8")
    os.utime(old_file, (now_ts - 86400, now_ts - 86400))

    return recent_file, large_file, old_file


class LiveDeltaCollectorTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.now_ts = 1796680800.0
        self.hermes_db = self.root / "hermes.db"
        self.devin_db = self.root / "devin.db"
        self.claude_root = self.root / "claude"
        _create_hermes_fixture(self.hermes_db, self.now_ts)
        _create_devin_fixture(self.devin_db, self.now_ts)
        self.recent_claude, self.large_claude, self.old_claude = _create_claude_fixture(self.claude_root, self.now_ts)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_collect_uses_readonly_uri_and_skips_message_bodies(self) -> None:
        uris: list[tuple[str, bool]] = []
        traced_sql: list[str] = []
        real_connect = sqlite3.connect

        def spy_connect(database: str, *args, **kwargs):
            uris.append((str(database), bool(kwargs.get("uri"))))
            con = real_connect(database, *args, **kwargs)
            con.set_trace_callback(traced_sql.append)
            return con

        collector = LiveDeltaCollector(
            hermes_db=self.hermes_db,
            devin_db=self.devin_db,
            claude_root=self.claude_root,
            clock=lambda: self.now_ts,
        )
        with mock.patch("live_delta.sqlite3.connect", side_effect=spy_connect):
            payload = collector.collect(since=self.now_ts - 2000, graph_generated_at=self.now_ts - 2000)

        self.assertEqual(len(uris), 2)
        for uri, is_uri in uris:
            self.assertTrue(is_uri)
            self.assertIn("?mode=ro", uri)
            self.assertTrue(uri.startswith("file:"))

        joined_sql = "\n".join(traced_sql).lower()
        self.assertNotIn("from messages", joined_sql)
        self.assertNotIn("chat_message", joined_sql)
        self.assertNotIn("prompt_history", joined_sql)

        ids = {s["id"] for s in payload["sessions"]}
        self.assertIn("hermes:h-live", ids)
        self.assertIn("hermes:h-recent", ids)
        self.assertNotIn("hermes:h-empty", ids)
        self.assertNotIn("hermes:h-old", ids)
        self.assertIn("devin:d-live", ids)
        self.assertNotIn("devin:d-old", ids)
        self.assertIn("claude:-home-acho-Work-atlas-4d/session-recent.jsonl", ids)
        self.assertIn("claude:-home-acho-Work-atlas-4d/session-large.jsonl", ids)
        self.assertNotIn("claude:-home-acho-Work-atlas-4d/session-old.jsonl", ids)

        devin_item = next(s for s in payload["sessions"] if s["id"] == "devin:d-live")
        self.assertEqual(devin_item["size"], 7)
        self.assertEqual(devin_item["source"], "devin-cli")
        self.assertTrue(devin_item["live"])

        large_item = next(s for s in payload["sessions"] if s["id"].endswith("session-large.jsonl"))
        self.assertEqual(large_item["title"], "Large Claude session")
        self.assertEqual(large_item["source"], "claude-code")

        self.assertEqual(payload["counts"]["total"], len(payload["sessions"]))
        self.assertEqual(payload["counts"]["hermes"], 2)
        self.assertEqual(payload["counts"]["devin"], 1)
        self.assertEqual(payload["counts"]["claude"], 2)

    def test_old_claude_files_are_never_opened_and_live_window_included(self) -> None:
        opened_paths: list[Path] = []
        orig_open = Path.open

        def spy_open(path_self: Path, *args, **kwargs):
            opened_paths.append(path_self)
            return orig_open(path_self, *args, **kwargs)

        collector = LiveDeltaCollector(
            hermes_db=self.hermes_db,
            devin_db=self.devin_db,
            claude_root=self.claude_root,
            clock=lambda: self.now_ts,
        )
        # Even when since == now_ts, live sessions within last 10 min must be included.
        with mock.patch.object(Path, "open", autospec=True, side_effect=spy_open):
            payload = collector.collect(since=self.now_ts, graph_generated_at=self.now_ts - 3000)

        self.assertNotIn(self.old_claude, opened_paths)
        ids = {s["id"] for s in payload["sessions"]}
        self.assertIn("hermes:h-live", ids)
        self.assertNotIn("hermes:h-recent", ids)
        self.assertIn("devin:d-live", ids)
        self.assertTrue(all(s["live"] for s in payload["sessions"]))

    def test_cap_100_newest_across_stores(self) -> None:
        con = sqlite3.connect(str(self.hermes_db))
        try:
            for idx in range(130):
                end = self.now_ts - 10 - idx
                con.execute(
                    "INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (f"bulk-{idx}", "cli", end - 10, end, end, 3, 1, f"Bulk {idx}", str(Path.home()), None),
                )
            con.commit()
        finally:
            con.close()

        collector = LiveDeltaCollector(
            hermes_db=self.hermes_db,
            devin_db=self.devin_db,
            claude_root=self.claude_root,
            clock=lambda: self.now_ts,
        )
        payload = collector.collect(since=0.0, graph_generated_at=0.0)
        self.assertEqual(len(payload["sessions"]), 100)
        self.assertEqual(payload["counts"]["total"], 100)
        ends = [s["end"] for s in payload["sessions"]]
        self.assertEqual(ends, sorted(ends, reverse=True))

    def test_missing_stores_return_empty(self) -> None:
        collector = LiveDeltaCollector(
            hermes_db=self.root / "missing-hermes.db",
            devin_db=self.root / "missing-devin.db",
            claude_root=self.root / "missing-claude",
            clock=lambda: self.now_ts,
        )
        payload = collector.collect(since=0.0, graph_generated_at=0.0)
        self.assertEqual(payload["sessions"], [])
        self.assertEqual(payload["counts"], {"hermes": 0, "devin": 0, "claude": 0, "live": 0, "total": 0})

    def test_real_stores_latency_smoke(self) -> None:
        if not (REAL_HERMES_DB.is_file() and REAL_DEVIN_DB.is_file() and REAL_CLAUDE_ROOT.is_dir()):
            self.skipTest("real local agent stores not present")
        local_graph = REPO_ROOT / "web" / "local-graph.json"
        since = 0.0
        if local_graph.is_file():
            since = float(json.loads(local_graph.read_text(encoding="utf-8")).get("generated_at") or 0.0)

        collector = LiveDeltaCollector()
        payload = collector.collect(since=since, graph_generated_at=since)
        self.assertLess(payload["elapsed_ms"], 150.0)
        self.assertLessEqual(len(payload["sessions"]), 100)
        required_keys = {"id", "agent", "title", "project", "start", "end", "live", "size", "source"}
        for item in payload["sessions"]:
            self.assertTrue(required_keys.issubset(item.keys()))
        print(
            f"\nreal_live_delta elapsed_ms={payload['elapsed_ms']} "
            f"counts={payload['counts']}"
        )


class GraphRefresherTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.graph_path = self.root / "local-graph.json"
        self.graph_path.write_text(json.dumps({"generated_at": 1000.0, "nodes": [{"id": "a"}], "clusters": []}), encoding="utf-8")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_single_flight_and_on_complete_reload_order(self) -> None:
        started_event = threading.Event()
        release_event = threading.Event()
        calls: list[list[str]] = []
        observed_status_in_callback: list[str] = []

        def fake_runner(cmd: list[str]) -> subprocess.CompletedProcess[str]:
            calls.append(cmd)
            started_event.set()
            release_event.wait(timeout=5)
            self.graph_path.write_text(
                json.dumps({"generated_at": 2000.0, "nodes": [{"id": "a"}, {"id": "b"}], "clusters": []}),
                encoding="utf-8",
            )
            return subprocess.CompletedProcess(cmd, 0, stdout="ok", stderr="")

        def on_complete() -> None:
            observed_status_in_callback.append(refresher.status()["status"])

        refresher = GraphRefresher(
            script_path=self.root / "extract_local.py",
            graph_path=self.graph_path,
            on_complete=on_complete,
            runner=fake_runner,
        )
        self.assertEqual(refresher.status()["node_count"], 1)

        first = refresher.trigger()
        self.assertTrue(first["started"])
        self.assertFalse(first["already_running"])
        self.assertEqual(first["status"], "running")
        self.assertTrue(started_event.wait(timeout=2))

        second = refresher.trigger()
        self.assertFalse(second["started"])
        self.assertTrue(second["already_running"])
        self.assertEqual(second["status"], "running")

        release_event.set()
        self.assertTrue(refresher.wait(timeout=5))

        final = refresher.status()
        self.assertEqual(len(calls), 1)
        self.assertEqual(observed_status_in_callback, ["running"])
        self.assertEqual(final["status"], "idle")
        self.assertEqual(final["generated_at"], 2000.0)
        self.assertEqual(final["node_count"], 2)
        self.assertIsNone(final["error"])
        self.assertIsNotNone(final["finished_at"])

    def test_error_status_on_nonzero_exit(self) -> None:
        def failing_runner(cmd: list[str]) -> subprocess.CompletedProcess[str]:
            return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="boom failure")

        refresher = GraphRefresher(
            script_path=self.root / "extract_local.py",
            graph_path=self.graph_path,
            runner=failing_runner,
        )
        refresher.trigger()
        self.assertTrue(refresher.wait(timeout=5))
        status = refresher.status()
        self.assertEqual(status["status"], "error")
        self.assertIn("boom failure", status["error"])


class LiveServerRoutesTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.now_ts = 1796680800.0
        self.hermes_db = self.root / "hermes.db"
        self.devin_db = self.root / "devin.db"
        self.claude_root = self.root / "claude"
        _create_hermes_fixture(self.hermes_db, self.now_ts)
        _create_devin_fixture(self.devin_db, self.now_ts)
        _create_claude_fixture(self.claude_root, self.now_ts)

        self.graph_path = self.root / "local-graph.json"
        self.graph_path.write_text(
            json.dumps({
                "generated_at": self.now_ts - 2000,
                "nodes": [{"id": "hermes:old", "title": "Initial node", "project": "atlas-4d", "agent": "hermes", "start": 100.0, "end": 200.0}],
                "clusters": [],
            }),
            encoding="utf-8",
        )
        self.index = LocalGraphIndex(self.graph_path)
        self.collector = LiveDeltaCollector(
            hermes_db=self.hermes_db,
            devin_db=self.devin_db,
            claude_root=self.claude_root,
            clock=lambda: self.now_ts,
        )
        self.refresh_release = threading.Event()

        def fake_runner(cmd: list[str]) -> subprocess.CompletedProcess[str]:
            self.refresh_release.wait(timeout=5)
            self.graph_path.write_text(
                json.dumps({
                    "generated_at": self.now_ts,
                    "nodes": [
                        {"id": "hermes:old", "title": "Initial node", "project": "atlas-4d", "agent": "hermes", "start": 100.0, "end": 200.0},
                        {"id": "hermes:reloaded", "title": "Reloaded live crystal", "project": "atlas-4d", "agent": "hermes", "start": 300.0, "end": 400.0},
                    ],
                    "clusters": [],
                }),
                encoding="utf-8",
            )
            return subprocess.CompletedProcess(cmd, 0, stdout="reloaded", stderr="")

        self.refresher = GraphRefresher(
            script_path=self.root / "extract_local.py",
            graph_path=self.graph_path,
            on_complete=self.index.reload,
            runner=fake_runner,
        )
        self.service = WisdomService(
            graph=self.index,
            delta_collector=self.collector,
            graph_refresher=self.refresher,
            stream_interval=0.1,
        )
        # Always bind ephemeral port 0; never touch port 8814.
        self.server = WisdomServer(port=0, service=self.service)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base_url = f"http://127.0.0.1:{self.server.port}"

    def tearDown(self) -> None:
        self.refresh_release.set()
        self.server.shutdown()
        self.server.close()
        self.thread.join(timeout=3)
        self.tmp.cleanup()

    def _request_json(
        self,
        method: str,
        path: str,
        body: dict[str, object] | None = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, object]]:
        data = None if body is None else json.dumps(body).encode("utf-8")
        req_headers = dict(headers or {})
        if body is not None and "Content-Type" not in req_headers:
            req_headers["Content-Type"] = "application/json"
        req = urllib.request.Request(self.base_url + path, data=data, headers=req_headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            with exc:
                return exc.code, json.loads(exc.read().decode("utf-8"))

    def test_live_delta_route_and_security_boundaries(self) -> None:
        status, payload = self._request_json("GET", "/api/live-delta")
        self.assertEqual(status, 200)
        self.assertEqual(payload["graph_generated_at"], round(self.now_ts - 2000, 3))
        self.assertIn("elapsed_ms", payload)
        self.assertGreaterEqual(payload["counts"]["total"], 4)

        status, bad_since = self._request_json("GET", "/api/live-delta?since=not-a-number")
        self.assertEqual(status, 400)
        self.assertIn("error", bad_since)

        status, forbidden = self._request_json(
            "GET",
            "/api/live-delta",
            headers={"Origin": "https://evil.example"},
        )
        self.assertEqual(status, 403)
        self.assertIn("error", forbidden)

    def test_sse_live_stream_initial_event_heartbeat_and_clean_shutdown(self) -> None:
        req = urllib.request.Request(self.base_url + "/api/live-stream", method="GET")
        with urllib.request.urlopen(req, timeout=5) as resp:
            self.assertEqual(resp.status, 200)
            self.assertTrue(resp.headers.get("Content-Type", "").startswith("text/event-stream"))
            lines: list[str] = []
            while True:
                raw = resp.readline()
                if not raw:
                    self.fail("SSE stream closed before completing initial event")
                line = raw.decode("utf-8").rstrip("\r\n")
                lines.append(line)
                if line == "" and any(item.startswith("data: ") for item in lines):
                    break
            self.assertEqual(lines[0], "event: delta")
            data_line = next(item for item in lines if item.startswith("data: "))
            event_payload = json.loads(data_line[len("data: "):])
            self.assertEqual(event_payload["graph_generated_at"], round(self.now_ts - 2000, 3))
            self.assertGreaterEqual(len(event_payload["sessions"]), 4)

            # Wait briefly for one heartbeat frame when nothing changed.
            hb_line = resp.readline().decode("utf-8")
            self.assertEqual(hb_line, ": heartbeat\n")

        # Server shutdown must return promptly even after SSE client disconnect.
        t0 = time.monotonic()
        self.server.shutdown()
        self.thread.join(timeout=2)
        self.assertFalse(self.thread.is_alive())
        self.assertLess(time.monotonic() - t0, 1.5)

    def test_refresh_graph_single_flight_and_index_reload(self) -> None:
        # Must reject non-JSON POST and bad Origin.
        req = urllib.request.Request(self.base_url + "/api/refresh-graph", data=b"{}", method="POST")
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req, timeout=5)
        self.assertEqual(ctx.exception.code, 400)
        ctx.exception.close()

        status, forbidden = self._request_json(
            "POST",
            "/api/refresh-graph",
            body={},
            headers={"Origin": "https://evil.example"},
        )
        self.assertEqual(status, 403)
        self.assertIn("error", forbidden)

        # Trigger refresh twice -> single flight.
        status, first = self._request_json("POST", "/api/refresh-graph", body={})
        self.assertEqual(status, 200)
        self.assertEqual(first["status"], "running")
        self.assertTrue(first["started"])

        status, second = self._request_json("POST", "/api/refresh-graph", body={})
        self.assertEqual(status, 200)
        self.assertEqual(second["status"], "running")
        self.assertTrue(second["already_running"])

        self.refresh_release.set()
        self.assertTrue(self.refresher.wait(timeout=5))

        status, poll = self._request_json("GET", "/api/refresh-status")
        self.assertEqual(status, 200)
        self.assertEqual(poll["status"], "idle")
        self.assertEqual(poll["node_count"], 2)
        self.assertEqual(poll["generated_at"], self.now_ts)

        # Confirm LocalGraphIndex reloaded in-place.
        status, search_res = self._request_json("GET", "/api/search?q=Reloaded%20live%20crystal")
        self.assertEqual(status, 200)
        self.assertEqual(len(search_res["sessions"]), 1)
        self.assertEqual(search_res["sessions"][0]["id"], "hermes:reloaded")


class ZUntouchedFilesTestCase(unittest.TestCase):
    def test_public_graph_and_extract_untouched(self) -> None:
        self.assertIsNotNone(_sha256(PUBLIC_GRAPH))
        self.assertIsNotNone(_sha256(EXTRACT_PY))
        proc = subprocess.run(
            ["git", "diff", "--exit-code", "--", "web/graph.json", "extract.py"],
            cwd=REPO_ROOT,
            text=True,
            capture_output=True,
            timeout=15,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, (proc.stdout + proc.stderr)[:400])


if __name__ == "__main__":
    unittest.main()
