#!/usr/bin/env python3

import json
import math
import os
import sqlite3
import unittest
from datetime import datetime, timezone
from pathlib import Path

import render

ROOT = Path(__file__).resolve().parent
GRAPH_PATH = ROOT / "web" / "graph.json"
HERMES_DB = "/home/acho/.hermes/state.db"
DEVIN_DB = "/home/acho/.local/share/devin/cli/sessions.db"
CLAUDE_ROOT = Path("/home/acho/.claude/projects")
NODE_KEYS = {"id", "agent", "title", "project", "start", "end", "size", "source"}
EDGE_KEYS = {"a", "b", "kind"}
TEST_DATES = ["2026-10-01", "2026-11-01", "2026-11-27"]


def readonly(path):
    return sqlite3.connect(f"file:{path}?mode=ro", uri=True)


def claude_file_count():
    total = 0
    for _dirpath, _dirnames, filenames in os.walk(CLAUDE_ROOT):
        total += sum(1 for filename in filenames if filename.endswith(".jsonl"))
    return total


def epoch_utc(date_text):
    return datetime.fromisoformat(date_text).replace(tzinfo=timezone.utc).timestamp()


def rolling_hashes(text, width=40):
    if len(text) < width:
        return
    modulus = 1 << 64
    mask = modulus - 1
    base = 1315423911
    power = pow(base, width - 1, modulus)
    value = 0
    for index in range(width):
        value = (value * base + ord(text[index])) & mask
    yield value, 0
    for index in range(width, len(text)):
        old = ord(text[index - width])
        new = ord(text[index])
        value = ((value - old * power) * base + new) & mask
        yield value, index - width + 1


class GraphTestCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not GRAPH_PATH.exists():
            raise unittest.SkipTest("web/graph.json does not exist; run python3 extract.py")
        cls.graph_text = GRAPH_PATH.read_text(encoding="utf-8")
        cls.graph = json.loads(cls.graph_text)
        cls.nodes = cls.graph["nodes"]
        cls.edges = cls.graph["edges"]

    def assert_within_one_percent(self, actual, expected, label):
        tolerance = max(1.0, expected * 0.01)
        self.assertLessEqual(
            abs(actual - expected),
            tolerance,
            f"{label}: graph={actual} source={expected} tolerance={tolerance}",
        )

    def test_node_counts_match_sources(self):
        graph_counts = {"hermes": 0, "devin": 0, "claude": 0}
        for node in self.nodes:
            graph_counts[node["agent"]] = graph_counts.get(node["agent"], 0) + 1

        con = readonly(HERMES_DB)
        try:
            hermes_expected = con.execute("SELECT COUNT(*) FROM sessions").fetchone()[0]
        finally:
            con.close()
        con = readonly(DEVIN_DB)
        try:
            devin_expected = con.execute("SELECT COUNT(*) FROM sessions").fetchone()[0]
        finally:
            con.close()
        claude_expected = claude_file_count()

        self.assert_within_one_percent(graph_counts.get("hermes", 0), hermes_expected, "hermes count")
        self.assert_within_one_percent(graph_counts.get("devin", 0), devin_expected, "devin count")
        self.assert_within_one_percent(graph_counts.get("claude", 0), claude_expected, "claude count")
        print(f"counts graph/source hermes={graph_counts.get('hermes', 0)}/{hermes_expected} devin={graph_counts.get('devin', 0)}/{devin_expected} claude={graph_counts.get('claude', 0)}/{claude_expected} claude_diff={abs(graph_counts.get('claude', 0) - claude_expected)} claude_tolerance={max(1.0, claude_expected * 0.01):.2f}")

    def test_key_allowlist_and_node_validity(self):
        self.assertEqual(set(self.graph), {"nodes", "edges"})
        for node in self.nodes:
            self.assertEqual(set(node), NODE_KEYS, node.get("id"))
            self.assertIn(node["agent"], {"hermes", "devin", "claude"})
            self.assertLessEqual(len(node["title"]), 80)
            self.assertTrue(math.isfinite(node["start"]) and node["start"] > 0)
            self.assertTrue(math.isfinite(node["end"]) and node["end"] >= node["start"])
            self.assertIsInstance(node["size"], int)
        for edge in self.edges:
            self.assertEqual(set(edge), EDGE_KEYS)
            self.assertIn(edge["kind"], {"parent", "delegation", "same_project"})
        ids = {node["id"] for node in self.nodes}
        self.assertTrue(all(edge["a"] in ids and edge["b"] in ids for edge in self.edges))
        self.assertGreater(sum(1 for edge in self.edges if edge["kind"] == "parent"), 0)
        self.assertLess(GRAPH_PATH.stat().st_size, 5 * 1024 * 1024)
        print(f"key_allowlist nodes={len(self.nodes)} edges={len(self.edges)} graph_bytes={GRAPH_PATH.stat().st_size}")

    def test_no_node_title_is_message_content(self):
        node_title_count = sum(1 for node in self.nodes if len(node["title"]) >= 40)
        required_titles = sorted({node["title"] for node in self.nodes if len(node["title"]) >= 40})
        titles = sorted({node["title"] for node in self.nodes if len(node["title"]) >= 30})
        self.assertTrue(set(required_titles).issubset(set(titles)))
        separator = "\0"
        contents = []
        scanned_rows = 0
        scanned_chars = 0
        con = readonly(HERMES_DB)
        try:
            for (content,) in con.execute("SELECT content FROM messages WHERE content IS NOT NULL"):
                if not isinstance(content, str):
                    continue
                scanned_rows += 1
                scanned_chars += len(content)
                contents.append(content)
        finally:
            con.close()
        if any(separator in title for title in titles):
            scan_mode = "row-wise"
            leaks = sorted({title for content in contents for title in titles if title in content})
        else:
            scan_mode = "joined-rows"
            bounded_corpus = separator.join(contents)
            leaks = [title for title in titles if title in bounded_corpus]
        print(
            f"title_scan node_titles_len_ge40={node_title_count} unique_required={len(required_titles)} "
            f"stricter_scan_len_ge30={len(titles)} rows={scanned_rows} chars={scanned_chars} "
            f"scan_mode={scan_mode} matches={len(leaks)} matches=0-required"
        )
        self.assertEqual(len(leaks), 0, "node titles appear in message content")

    def test_no_message_content_leak(self):
        con = readonly(HERMES_DB)
        try:
            rows = [
                row[0]
                for row in con.execute(
                    "SELECT content FROM messages WHERE content IS NOT NULL AND LENGTH(content) >= 40 ORDER BY RANDOM() LIMIT 20"
                )
            ]
        finally:
            con.close()
        self.assertEqual(len(rows), 20)

        graph_windows = {}
        for fingerprint, position in rolling_hashes(self.graph_text, 40):
            graph_windows.setdefault(fingerprint, position)
        leaks = []
        for row_index, content in enumerate(rows):
            for fingerprint, position in rolling_hashes(content, 40):
                graph_position = graph_windows.get(fingerprint)
                if graph_position is None:
                    continue
                candidate = content[position:position + 40]
                if self.graph_text[graph_position:graph_position + 40] == candidate:
                    leaks.append((row_index, position, graph_position))
                    break
        print(f"privacy_scan bodies={len(rows)} window_chars=40 rows_with_matches={len(leaks)} matches=0-required")
        self.assertEqual(leaks, [])


class RenderedTimeAxisTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not GRAPH_PATH.exists():
            raise unittest.SkipTest("web/graph.json does not exist; run python3 extract.py")
        cls.graph = json.loads(GRAPH_PATH.read_text(encoding="utf-8"))
        cls.nodes = cls.graph["nodes"]
        cls.server, cls.web_port = render.start_web_server()
        first = f"http://127.0.0.1:{cls.web_port}/?t={TEST_DATES[0]}&static=1"
        cls.process = cls.profile = cls.log_handle = None
        try:
            cls.process, cls.profile, cls.log_handle, ws_url = render.launch_browser(
                first, ROOT / "out" / "chromium-test.log"
            )
            cls.cdp = render.CDPClient(ws_url)
            cls.cdp.command("Page.enable")
            cls.cdp.command("Runtime.enable")
            render.wait_until_ready(cls.cdp)
        except Exception:
            cls.tearDownClass()
            raise

    @classmethod
    def tearDownClass(cls):
        if getattr(cls, "cdp", None):
            cls.cdp.close()
        if getattr(cls, "process", None):
            cls.process.terminate()
            try:
                cls.process.wait(timeout=3)
            except Exception:
                cls.process.kill()
        if getattr(cls, "log_handle", None):
            cls.log_handle.close()
        if getattr(cls, "profile", None):
            cls.profile.cleanup()
        if getattr(cls, "server", None):
            cls.server.shutdown()
            cls.server.server_close()

    def test_empty_gap_skip_playback(self):
        gaps = self.cdp.evaluate("window.atlasEmptyGaps")
        if not gaps:
            self.skipTest("current graph has no empty stretch longer than seven days")
        gap = max(gaps, key=lambda item: item["skippedDays"])
        start = datetime.fromisoformat(gap["start"].replace("Z", "+00:00")).timestamp()
        end = datetime.fromisoformat(gap["end"].replace("Z", "+00:00")).timestamp()
        candidate = start + 3600
        jumped = self.cdp.evaluate(f"window.atlasSkipEmptyForward({candidate:.3f})")
        self.assertAlmostEqual(jumped, end, places=2)
        stats = self.cdp.evaluate(f"window.atlasSetTime({jumped:.3f})")
        label = self.cdp.evaluate("document.getElementById('date-label').textContent")
        self.assertIn("jumped", label)
        self.assertIsNotNone(stats.get("lastJump"))
        print(
            f"empty_gap_skip gaps={len(gaps)} tested_skip_days={gap['skippedDays']:.1f} "
            "date_label_shows_jump=yes"
        )

    def test_rendered_visible_counts_monotonic_and_exact(self):
        rendered_counts = []
        expected_counts = []
        for date_text in TEST_DATES:
            timestamp = epoch_utc(date_text)
            stats = self.cdp.evaluate(f"window.atlasSetTime({timestamp:.3f})")
            self.assertIsInstance(stats, dict)
            rendered = stats["visibleCount"]
            expected = sum(1 for node in self.nodes if node["start"] <= timestamp)
            rendered_counts.append(rendered)
            expected_counts.append(expected)
            self.assertEqual(rendered, expected, date_text)
        self.assertEqual(rendered_counts, sorted(rendered_counts))
        print("rendered visible counts:", rendered_counts, "expected:", expected_counts)


if __name__ == "__main__":
    unittest.main()
