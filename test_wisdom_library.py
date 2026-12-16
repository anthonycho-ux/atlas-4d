#!/usr/bin/env python3
"""Unit tests for the local Wisdom Library primitives and HTTP API.

These tests intentionally use deterministic fixture lanes for LLM behavior.  They
read real session stores only through SessionTranscriptReader's bounded extraction
API and never print transcript contents in assertions.
"""

from __future__ import annotations

import copy
import hashlib
import json
import re
import sqlite3
import subprocess
import tempfile
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from unittest import mock

import wisdom_library
from wisdom_library import LensRotator, LibraryShelf, PersonaPool, SessionTranscriptReader
from wisdom_server import LocalGraphIndex, WisdomServer, WisdomService

REPO_ROOT = Path(__file__).resolve().parent
PUBLIC_GRAPH = REPO_ROOT / "web" / "graph.json"
LOCAL_GRAPH = REPO_ROOT / "web" / "local-graph.json"
TOKEN_RE = re.compile(r"[a-z0-9][a-z0-9_-]{2,30}")
GENERIC_TOPIC_TOKENS = {
    "persona",
    "expert",
    "expertise",
    "leadership",
    "thinking",
    "systems",
    "system",
    "the",
    "and",
    "for",
    "with",
}

_PUBLIC_GRAPH_HASH_BEFORE: str | None = None


def _sha256_file(path: Path) -> str | None:
    try:
        digest = hashlib.sha256()
        with path.open("rb") as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(chunk)
        return digest.hexdigest()
    except OSError:
        return None


def setUpModule() -> None:
    global _PUBLIC_GRAPH_HASH_BEFORE
    _PUBLIC_GRAPH_HASH_BEFORE = _sha256_file(PUBLIC_GRAPH)


def tearDownModule() -> None:
    # Module-level final check: even tests running after ZPublicGraphIntegrityTest
    # (if added later) must not mutate the public privacy graph.
    before = _PUBLIC_GRAPH_HASH_BEFORE
    after = _sha256_file(PUBLIC_GRAPH)
    if before != after:
        raise RuntimeError("web/graph.json hash changed during test_wisdom_library")


def _tokens(text: str) -> set[str]:
    return set(TOKEN_RE.findall((text or "").lower()))


def _persona_overlap(persona: dict[str, object], topic_tokens: set[str]) -> int:
    text = " ".join(
        str(part or "")
        for part in (persona.get("description"), persona.get("domain"), " ".join(persona.get("tags") or []))
    )
    return len(topic_tokens & _tokens(text))


def _persona_similarity(a: dict[str, object], b: dict[str, object]) -> float:
    a_tokens = _tokens(" ".join(a.get("tags") or []) + " " + str(a.get("domain") or ""))
    b_tokens = _tokens(" ".join(b.get("tags") or []) + " " + str(b.get("domain") or ""))
    if not a_tokens or not b_tokens:
        return 0.0
    return len(a_tokens & b_tokens) / max(1, len(a_tokens | b_tokens))


def _tether_member_ids() -> list[str]:
    try:
        graph = json.loads(LOCAL_GRAPH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []
    ids: list[str] = []
    for cluster in graph.get("clusters", []):
        if not isinstance(cluster, dict):
            continue
        for session_id in cluster.get("tether_members") or []:
            if isinstance(session_id, str) and ":" in session_id and session_id not in ids:
                ids.append(session_id)
    return ids


def _group_by_agent(session_ids: list[str]) -> dict[str, list[str]]:
    grouped: dict[str, list[str]] = {}
    for session_id in session_ids:
        agent = session_id.split(":", 1)[0]
        grouped.setdefault(agent, []).append(session_id)
    return grouped


class PersonaPoolTestCase(unittest.TestCase):
    def test_real_persona_pool_loads_metadata_and_exclusions(self) -> None:
        pool = PersonaPool()
        if not any(root.is_dir() for root in pool._roots):  # local fixture absence only
            self.skipTest("local persona roots are not present on this host")

        personas = pool.list_personas()
        self.assertGreater(len(personas), 0, "real persona pool should contain at least one persona")
        slugs = {str(item["slug"]) for item in personas}

        for excluded in ("01-sources", "02-synthesis", "03-gaps"):
            self.assertNotIn(excluded, slugs)
        self.assertFalse(
            any(slug.endswith("-debate") for slug in slugs),
            "debate files must not be loaded as personas",
        )

        expected_keys = {"slug", "name", "description", "tags", "domain"}
        for item in personas:
            self.assertEqual(set(item.keys()), expected_keys)
            self.assertIsInstance(item["slug"], str)
            self.assertTrue(item["slug"])
            self.assertIsInstance(item["name"], str)
            self.assertIsInstance(item["description"], str)
            self.assertIsInstance(item["tags"], list)
            self.assertIsInstance(item["domain"], str)

        first_slug = str(personas[0]["slug"])
        detail = pool.get_persona(first_slug)
        self.assertTrue(expected_keys.issubset(detail.keys()))
        self.assertIn("path", detail)
        self.assertIn("body", detail)
        self.assertTrue(str(detail["path"]).endswith(".md"))
        self.assertIsInstance(detail["body"], str)
        with self.assertRaises(KeyError):
            pool.get_persona("atlas-test-persona-that-does-not-exist")

    def test_real_persona_pool_includes_ben_hunt(self) -> None:
        pool = PersonaPool()
        if not any(root.is_dir() for root in pool._roots):  # local fixture absence only
            self.skipTest("local persona roots are not present on this host")

        slugs = {str(item["slug"]) for item in pool.list_personas()}
        self.assertIn("ben-hunt", slugs)
        detail = pool.get_persona("ben-hunt")
        self.assertTrue(str(detail.get("body") or "").strip())

    def test_match_contrasting_has_two_domain_lenses_and_orthogonal_outsider(self) -> None:
        pool = PersonaPool()
        if not pool.list_personas():
            self.skipTest("local persona pool is empty")

        candidate_topics = (
            "human memory reconstruction episodic memory cognition neuroscience",
            "privacy encrypted messaging freedom entrepreneurship cryptography",
            "software engineering programming debugging compression algorithms",
            "sports promotion combat sports entertainment business",
            "hacker journalism whistleblower ethics ephemeral infrastructure",
        )
        selected_topic = ""
        selected: list[dict[str, object]] = []
        overlaps: list[int] = []
        best_similarity = 1.0

        for topic in candidate_topics:
            matched = pool.match_contrasting(topic, k=3)
            if len(matched) != 3:
                continue
            metadata = [persona.metadata() for persona in matched]
            topic_tokens = _tokens(topic) - GENERIC_TOPIC_TOKENS
            trial_overlaps = [_persona_overlap(item, topic_tokens) for item in metadata]
            outsider_similarity = max(
                _persona_similarity(metadata[2], metadata[0]),
                _persona_similarity(metadata[2], metadata[1]),
            )
            if (
                trial_overlaps[0] > 0
                and trial_overlaps[1] > 0
                and trial_overlaps[2] < min(trial_overlaps[0], trial_overlaps[1])
                and outsider_similarity <= 0.5
            ):
                selected_topic = topic
                selected = metadata
                overlaps = trial_overlaps
                best_similarity = outsider_similarity
                break

        self.assertTrue(
            selected,
            "no candidate topic produced the expected relevant/relevant/orthogonal structure; "
            f"tested {len(candidate_topics)} topics",
        )
        slugs = [str(item["slug"]) for item in selected]
        self.assertEqual(len(slugs), 3)
        self.assertEqual(len(set(slugs)), 3, "matched personas must be distinct")
        self.assertGreater(overlaps[0], 0, f"first lens is not topically relevant for {selected_topic!r}")
        self.assertGreater(overlaps[1], 0, f"second lens is not topically relevant for {selected_topic!r}")
        self.assertLess(
            overlaps[2],
            min(overlaps[0], overlaps[1]),
            "third lens should be an outsider rather than the next domain-relevant lens",
        )
        self.assertLessEqual(best_similarity, 0.5, "outsider lens overlaps too strongly with domain lenses")


class SessionTranscriptReaderTestCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tether_ids = _tether_member_ids()

    def _reader(self) -> SessionTranscriptReader:
        return SessionTranscriptReader(per_session_chars=300, per_slice_chars=900, max_excerpt_chars=120)

    def _dynamic_representative_ids(self, reader: SessionTranscriptReader) -> list[str]:
        """Pick live tether IDs, preferring readable samples with extractable text.

        A source type with no extractable text is still represented by its first
        tether candidate; that edge case is valid input and must not fail the test.
        """
        grouped = _group_by_agent(self.tether_ids)
        chosen: list[str] = []
        for agent in ("hermes", "claude", "devin", "aside"):
            candidates = grouped.get(agent) or []
            if not candidates:
                continue
            selected = candidates[0]
            for session_id in candidates[:6]:
                try:
                    item = reader.read_session(session_id)
                except (OSError, ValueError, sqlite3.Error, json.JSONDecodeError):
                    continue
                selected = session_id
                if item.get("excerpts"):
                    break
            chosen.append(selected)
        for session_id in self.tether_ids:
            if len(chosen) >= 5:
                break
            if session_id not in chosen:
                chosen.append(session_id)
        return chosen[:8]

    def _assert_excerpt_shape(self, excerpt: dict[str, object], max_chars: int) -> None:
        required = {
            "excerpt_id",
            "source_session_id",
            "source_title",
            "agent",
            "role",
            "ordinal",
            "marker",
            "text",
        }
        self.assertTrue(required.issubset(excerpt.keys()))
        self.assertIsInstance(excerpt["text"], str)
        self.assertTrue(excerpt["text"])
        self.assertLessEqual(len(excerpt["text"]), max_chars)
        self.assertNotIn("\x00", excerpt["text"])
        self.assertIsInstance(excerpt["ordinal"], int)
        self.assertIsInstance(excerpt["role"], str)
        self.assertTrue(excerpt["role"])
        self.assertIsInstance(excerpt["agent"], str)
        self.assertIn(":", str(excerpt["source_session_id"]))

    def test_dynamic_cluster_tether_slice_is_bounded_and_structured(self) -> None:
        if not self.tether_ids:
            self.skipTest("web/local-graph.json exposes no cluster tether members")
        reader = self._reader()
        ids = self._dynamic_representative_ids(reader)
        if not ids:
            self.skipTest("no dynamically discoverable tether member IDs")
        result = reader.read_slice(ids)

        self.assertEqual(
            set(result.keys()),
            {"sessions", "excerpts", "missing", "total_chars", "truncated", "bounds"},
        )
        self.assertEqual(result["bounds"]["per_session_chars"], 300)
        self.assertEqual(result["bounds"]["per_slice_chars"], 900)
        self.assertLessEqual(len(result["sessions"]), 8)
        self.assertLessEqual(result["total_chars"], 900)
        self.assertIsInstance(result["truncated"], bool)
        self.assertIsInstance(result["missing"], list)
        self.assertEqual(
            result["total_chars"],
            sum(int(item["excerpt_chars"]) for item in result["sessions"]),
        )
        self.assertEqual(
            len(result["excerpts"]),
            sum(len(item["excerpts"]) for item in result["sessions"]),
        )

        represented_agents = {sid.split(":", 1)[0] for sid in ids}
        self.assertGreaterEqual(
            len(represented_agents),
            2,
            "dynamic tether sample should cover at least two local source types when available",
        )

        for session in result["sessions"]:
            required = {"session_id", "agent", "title", "excerpts", "excerpt_chars", "truncated"}
            self.assertTrue(required.issubset(session.keys()))
            self.assertLessEqual(session["excerpt_chars"], 300)
            self.assertEqual(
                session["excerpt_chars"],
                sum(len(excerpt["text"]) for excerpt in session["excerpts"]),
            )
            self.assertIsInstance(session["truncated"], bool)
            for excerpt in session["excerpts"]:
                self._assert_excerpt_shape(excerpt, 120)

        if not result["excerpts"]:
            self.skipTest(
                "the dynamically selected tether sample had no extractable text in any source type"
            )
        for excerpt in result["excerpts"]:
            self._assert_excerpt_shape(excerpt, 120)

    def test_sqlite_backed_reads_use_readonly_uri_connections(self) -> None:
        reader = self._reader()
        expected_connections = int(reader.hermes_db.exists()) + int(reader.devin_db.exists())
        if expected_connections == 0:
            self.skipTest("neither Hermes nor Devin sqlite store exists on this host")

        original_connect = wisdom_library.sqlite3.connect
        observed: list[tuple[str, dict[str, object]]] = []

        def recording_connect(database, *args, **kwargs):
            observed.append((str(database), dict(kwargs)))
            return original_connect(database, *args, **kwargs)

        # Deliberately nonexistent IDs still exercise the real sqlite connection path
        # without depending on drifting live session content.
        with mock.patch.object(wisdom_library.sqlite3, "connect", side_effect=recording_connect):
            if reader.hermes_db.exists():
                try:
                    reader.read_session("hermes:atlas-test-definitely-missing-000000000000")
                except FileNotFoundError:
                    pass  # current behavior: missing sqlite session IDs fail after opening read-only
            if reader.devin_db.exists():
                try:
                    reader.read_session("devin:atlas-test-definitely-missing-000000000000")
                except FileNotFoundError:
                    pass  # current behavior: missing sqlite session IDs fail after opening read-only

        self.assertGreaterEqual(len(observed), expected_connections)
        for database, kwargs in observed:
            self.assertTrue(database.startswith("file:"), database)
            self.assertIn("mode=ro", database)
            self.assertIs(kwargs.get("uri"), True)

    def test_missing_unsupported_and_empty_slice_edge_cases(self) -> None:
        reader = self._reader()

        empty = reader.read_slice([])
        self.assertEqual(empty["sessions"], [])
        self.assertEqual(empty["excerpts"], [])
        self.assertEqual(empty["missing"], [])
        self.assertEqual(empty["total_chars"], 0)
        self.assertFalse(empty["truncated"])

        with self.assertRaises(ValueError):
            reader.read_session("unsupported-agent:abc")

        missing = reader.read_slice(
            [
                "unsupported-agent:abc",
                "claude:atlas-test-missing-project/atlas-test-missing-file.jsonl",
            ]
        )
        self.assertEqual(len(missing["missing"]), 2)
        self.assertEqual(missing["sessions"], [])
        self.assertEqual(missing["excerpts"], [])
        self.assertIn("unsupported agent prefix", missing["missing"][0]["error"])
        self.assertIn("Claude transcript not found", missing["missing"][1]["error"])

        if reader.hermes_db.exists():
            try:
                item = reader.read_session("hermes:atlas-test-definitely-missing-111111111111")
            except FileNotFoundError as exc:
                self.assertIn("Hermes session not found", str(exc))
            else:
                self.assertEqual(item["excerpts"], [])
                self.assertEqual(item["excerpt_chars"], 0)
        if reader.devin_db.exists():
            try:
                item = reader.read_session("devin:atlas-test-definitely-missing-111111111111")
            except FileNotFoundError as exc:
                self.assertIn("Devin session not found", str(exc))
            else:
                self.assertEqual(item["excerpts"], [])
                self.assertEqual(item["excerpt_chars"], 0)


class LibraryShelfTestCase(unittest.TestCase):
    def test_save_and_list_roundtrip_in_temporary_directory(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "wisdom-shelf"
            shelf = LibraryShelf(root)
            self.assertEqual(shelf.list_shelves(), [])

            content = (
                "# Roundtrip Shelf Test\n\n"
                "A deterministic artifact with [cite: fixture-session :: "
                "\"a sufficiently long exact quote fragment\"].\n"
            )
            metadata = {"mode": "breakthrough", "persona": "fixture", "test": True}
            path = shelf.save("Roundtrip Shelf Test", content, metadata)

            self.assertTrue(path.is_file())
            self.assertEqual(path.parent, root)
            self.assertTrue(path.name.endswith(".md"))
            text = path.read_text(encoding="utf-8")
            self.assertIn('"mode": "breakthrough"', text)
            self.assertIn('"test": true', text)
            self.assertTrue(text.endswith(content.rstrip() + "\n"))

            shelves = shelf.list_shelves()
            self.assertEqual(len(shelves), 1)
            item = shelves[0]
            self.assertEqual(item["path"], str(path))
            self.assertEqual(item["filename"], path.name)
            self.assertEqual(item["title"], "Roundtrip Shelf Test")
            self.assertEqual(item["bytes"], path.stat().st_size)
            self.assertIn("modified", item)

            with self.assertRaises(ValueError):
                shelf.save("", "content")
            with self.assertRaises(ValueError):
                shelf.save("title", "")

    def test_read_shelf_roundtrip_and_rejections(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "wisdom-shelf"
            shelf = LibraryShelf(root)
            content = "# Read Me\n\nExact markdown body.\n"
            metadata = {"mode": "story", "persona_slug": "fixture"}
            path = shelf.save("Read Me", content, metadata)

            text = shelf.read_shelf(path.name)
            self.assertEqual(text, path.read_text(encoding="utf-8"))
            self.assertIn('"mode": "story"', text)
            self.assertTrue(text.endswith("Exact markdown body.\n"))

            with self.assertRaises(FileNotFoundError):
                shelf.read_shelf("missing-file.md")
            for bad in (
                "../outside.md",
                "..\\outside.md",
                "/abs/path.md",
                "sub/dir.md",
                "artifact.txt",
                "artifact",
                ".md",
                "%2e%2e%2fsecret.md",
                "",
            ):
                with self.assertRaises(ValueError, msg=bad):
                    shelf.read_shelf(bad)

            outside = Path(tmp) / "outside.md"
            outside.write_text("secret outside root", encoding="utf-8")
            link = root / "linked.md"
            try:
                link.symlink_to(outside)
            except OSError:
                self.skipTest("symlinks unsupported on this platform")
            with self.assertRaises(ValueError):
                shelf.read_shelf(link.name)
            self.assertNotIn(
                "secret outside root",
                json.dumps(shelf.list_shelves()),
            )


FIXTURE_EXCERPTS = [
    {
        "excerpt_id": "hermes:fixture-alpha#1",
        "source_session_id": "hermes:fixture-alpha",
        "source_title": "Fixture alpha memory graph",
        "agent": "hermes",
        "role": "user",
        "ordinal": 0,
        "marker": "0",
        "text": "We need a privacy preserving memory graph that lets local agents recall decisions without leaking message content.",
    },
    {
        "excerpt_id": "hermes:fixture-alpha#2",
        "source_session_id": "hermes:fixture-alpha",
        "source_title": "Fixture alpha memory graph",
        "agent": "hermes",
        "role": "assistant",
        "ordinal": 1,
        "marker": "1",
        "text": "The safest extraction boundary is metadata first, with bounded transcript reads only when a person explicitly opens the library.",
    },
    {
        "excerpt_id": "claude:fixture-beta#1",
        "source_session_id": "claude:fixture-beta",
        "source_title": "Fixture beta delegation lane",
        "agent": "claude",
        "role": "user",
        "ordinal": 0,
        "marker": "0",
        "text": "Parallel delegation lanes worked best when each worker owned disjoint files and reported measured evidence.",
    },
    {
        "excerpt_id": "claude:fixture-beta#2",
        "source_session_id": "claude:fixture-beta",
        "source_title": "Fixture beta delegation lane",
        "agent": "claude",
        "role": "assistant",
        "ordinal": 1,
        "marker": "1",
        "text": "The operational lesson was to verify outputs with deterministic tests before merging any agent generated implementation.",
    },
]


def _json_tail(prompt: str, marker: str) -> object:
    tail = prompt.split(marker, 1)[1].lstrip()
    value, _end = json.JSONDecoder().raw_decode(tail)
    return value


def deterministic_completion(prompt: str, max_tokens: int, temperature: float) -> str:
    """Deterministic fixture completion lane for LensRotator validation paths."""
    del max_tokens, temperature
    if "Extract semantic memory blocks" in prompt:
        excerpts = _json_tail(prompt, "EXCERPTS JSON:")
        blocks = []
        for index, excerpt in enumerate(excerpts[:4], start=1):
            text = str(excerpt["text"])
            quote = text[:80]
            blocks.append(
                {
                    "title": f"Fixture block {index}",
                    "thought": f"Deterministic thought synthesized from fixture excerpt {index}.",
                    "feeling": "Focused, careful, and motivated by verifiable local evidence.",
                    "source_session_id": str(excerpt["source_session_id"]),
                    "source_title": str(excerpt["source_title"]),
                    "quote": quote,
                }
            )
        return json.dumps(blocks)

    if "You are rotating the expert lens" in prompt:
        blocks = _json_tail(prompt, "CURATED BLOCKS JSON:")
        citations = []
        for block in blocks[:2]:
            quote = str(block["quote"])
            width = min(60, len(quote))
            fragment = quote[:width] if width >= 24 else quote
            citations.append(f'[cite: {block["source_session_id"]} :: "{fragment}"]')
        while len(citations) < 2:
            block = blocks[0]
            quote = str(block["quote"])
            width = min(60, len(quote))
            fragment = quote[:width] if width >= 24 else quote
            citations.append(f'[cite: {block["source_session_id"]} :: "{fragment}"]')
        if "TASK MODE: CRITIQUE" in prompt:
            return (
                "Implicit narrative: the blocks assume tighter control alone creates insight. "
                f"Contradicting or missing evidence: {citations[0]} shows a privacy boundary, while "
                f"{citations[1]} focuses on delegation without measuring whether users act on the output. "
                "Forcing question: Why am I focusing on this now? Because unverified narrative comfort "
                "feels safer than testing whether the mechanism actually changes decisions."
            )
        return (
            "The hidden bottleneck is not memory volume but trusted activation. "
            "A privacy preserving memory graph becomes useful only when retrieval, citation, and human review stay coupled. "
            f"{citations[0]} The first record shows that the design constraint is explicit, not decorative. "
            f"{citations[1]} The second record turns delegation into an operational control system. "
            "The breakthrough move is to treat every lens rotation as a verifiable experiment: bounded inputs, exact citations, "
            "and a shelf artifact that can be audited later. This avoids the obvious answer of adding more unstructured memory."
        )

    raise RuntimeError("deterministic fixture lane received an unexpected prompt")


class FixtureTranscriptReader:
    def __init__(self) -> None:
        self.requested: list[list[str]] = []

    def read_slice(self, session_ids) -> dict[str, object]:
        ids = [str(item) for item in session_ids]
        self.requested.append(ids)
        excerpts = copy.deepcopy(FIXTURE_EXCERPTS)
        sessions = []
        for session_id in sorted({str(item["source_session_id"]) for item in excerpts}):
            owned = [item for item in excerpts if item["source_session_id"] == session_id]
            sessions.append(
                {
                    "session_id": session_id,
                    "agent": session_id.split(":", 1)[0],
                    "title": str(owned[0]["source_title"]),
                    "excerpts": owned,
                    "excerpt_chars": sum(len(item["text"]) for item in owned),
                    "truncated": False,
                }
            )
        return {
            "sessions": sessions,
            "excerpts": excerpts,
            "missing": [],
            "total_chars": sum(len(item["text"]) for item in excerpts),
            "truncated": False,
            "bounds": {"per_session_chars": 1000, "per_slice_chars": 4000},
        }


def _write_persona(root: Path, slug: str, name: str, tags: list[str], domain: str, description: str) -> None:
    root.joinpath(f"{slug}.md").write_text(
        "---\n"
        f"name: {name}\n"
        f"description: {description}\n"
        f"tags: [{', '.join(tags)}]\n"
        "---\n\n"
        "## Domain & Expertise\n"
        f"{domain}\n\n"
        "## Core Mental Models / Frameworks\n"
        "Use evidence, inversion, and explicit uncertainty.\n\n"
        "## Key Beliefs\n"
        "Claims need citations and operational tests.\n",
        encoding="utf-8",
    )


class WisdomServerApiTestCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = tempfile.TemporaryDirectory()
        cls.tmp_root = Path(cls.tmp.name)
        try:
            graph_path = cls.tmp_root / "fixture-local-graph.json"
            fixture_ids = ["hermes:fixture-alpha", "claude:fixture-beta"]
            graph_path.write_text(
                json.dumps(
                    {
                        "nodes": [
                            {
                                "id": "hermes:fixture-alpha",
                                "title": "Fixture alpha memory graph",
                                "project": "fixture",
                                "agent": "hermes",
                                "start": 1,
                                "end": 2,
                                "size": 10,
                                "cluster_id": 7,
                            },
                            {
                                "id": "claude:fixture-beta",
                                "title": "Fixture beta delegation lane",
                                "project": "fixture",
                                "agent": "claude",
                                "start": 3,
                                "end": 4,
                                "size": 8,
                                "cluster_id": 7,
                            },
                        ],
                        "clusters": [
                            {
                                "id": "idea:7",
                                "label": "fixture wisdom cluster",
                                "count": 2,
                                "agents": {"hermes": 1, "claude": 1},
                                "tether_members": fixture_ids,
                                "members": fixture_ids,
                                "x": 1,
                                "y": 2,
                                "z": 3,
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )

            persona_root = cls.tmp_root / "personas"
            persona_root.mkdir()
            _write_persona(
                persona_root,
                "alpha-memory",
                "Alpha Memory",
                ["memory", "cognition"],
                "Human memory, retrieval, cognition, and privacy boundaries",
                "A memory researcher lens for fixture tests",
            )
            _write_persona(
                persona_root,
                "beta-systems",
                "Beta Systems",
                ["systems", "verification"],
                "Distributed systems, verification, and operational controls",
                "A systems verification lens for fixture tests",
            )
            _write_persona(
                persona_root,
                "gamma-outside",
                "Gamma Outside",
                ["mycology", "ecology"],
                "Forest ecology, symbiosis, succession, and distributed organisms",
                "An orthogonal ecological lens for fixture tests",
            )

            cls.fixture_reader = FixtureTranscriptReader()
            cls.shelf_root = cls.tmp_root / "shelf"
            service = WisdomService(
                graph=LocalGraphIndex(graph_path),
                personas=PersonaPool(roots=[persona_root]),
                reader=cls.fixture_reader,
                shelf=LibraryShelf(cls.shelf_root),
                lens=LensRotator(complete_fn=deterministic_completion),
            )
            cls.server = WisdomServer(port=0, service=service, web_root=REPO_ROOT / "web")
            cls.thread = threading.Thread(
                target=cls.server.httpd.serve_forever,
                kwargs={"poll_interval": 0.05},
                daemon=True,
            )
            cls.thread.start()
            cls.base_url = f"http://127.0.0.1:{cls.server.port}"
        except Exception:
            cls.tmp.cleanup()
            raise

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.httpd.shutdown()
        cls.server.close()
        cls.thread.join(timeout=5)
        cls.tmp.cleanup()
        if cls.thread.is_alive():
            raise RuntimeError("wisdom test server thread did not shut down cleanly")

    def _request_json(self, method: str, path: str, payload: dict[str, object] | None = None):
        data = None
        headers = {}
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(
            self.base_url + path,
            data=data,
            headers=headers,
            method=method,
        )
        with urllib.request.urlopen(request, timeout=5) as response:
            body = response.read().decode("utf-8")
            return response.status, json.loads(body)

    def test_api_personas(self) -> None:
        status, payload = self._request_json("GET", "/api/personas")
        self.assertEqual(status, 200)
        personas = payload.get("personas")
        self.assertIsInstance(personas, list)
        self.assertEqual(len(personas), 3)
        self.assertIn("alpha-memory", {item["slug"] for item in personas})
        for item in personas:
            self.assertEqual(set(item.keys()), {"slug", "name", "description", "tags", "domain"})

    def test_api_search(self) -> None:
        query = urllib.parse.quote("fixture wisdom")
        status, payload = self._request_json("GET", f"/api/search?q={query}")
        self.assertEqual(status, 200)
        self.assertEqual(payload["query"], "fixture wisdom")
        self.assertIn("idea:7", {item["id"] for item in payload["clusters"]})
        session_ids = {item["id"] for item in payload["sessions"]}
        self.assertIn("hermes:fixture-alpha", session_ids)
        self.assertIn("claude:fixture-beta", session_ids)

    def test_api_curate(self) -> None:
        status, payload = self._request_json(
            "POST",
            "/api/curate",
            {
                "session_ids": ["hermes:fixture-alpha", "claude:fixture-beta"],
                "limit": 5,
            },
        )
        self.assertEqual(status, 200)
        self.assertIn("hermes:fixture-alpha", payload["session_ids"])
        self.assertIn("claude:fixture-beta", payload["session_ids"])
        self.assertEqual(payload["missing"], [])
        self.assertFalse(payload["truncated"])
        self.assertEqual(payload["lane"]["kind"], "injected")

        blocks = payload["blocks"]
        self.assertGreaterEqual(len(blocks), 4)
        self.assertLessEqual(len(blocks), 8)
        for block in blocks:
            self.assertTrue(
                {"title", "thought", "feeling", "source_session_id", "source_title", "quote"}.issubset(block.keys())
            )
            self.assertGreaterEqual(len(block["quote"]), 24)
            matching = [
                excerpt
                for excerpt in FIXTURE_EXCERPTS
                if excerpt["source_session_id"] == block["source_session_id"]
            ]
            self.assertTrue(any(block["quote"] in excerpt["text"] for excerpt in matching))

        personas = payload["personas"]
        self.assertEqual(len(personas), 3)
        self.assertEqual(len({item["slug"] for item in personas}), 3)

    def test_api_reframe_satisfies_citation_validation(self) -> None:
        blocks = []
        for index, excerpt in enumerate(FIXTURE_EXCERPTS[:2], start=1):
            blocks.append(
                {
                    "title": f"Fixture block {index}",
                    "thought": "A source-grounded fixture thought.",
                    "feeling": "Careful and focused.",
                    "source_session_id": excerpt["source_session_id"],
                    "source_title": excerpt["source_title"],
                    "quote": excerpt["text"][:80],
                }
            )

        for mode in ("breakthrough", "story", "critique"):
            with self.subTest(mode=mode):
                status, payload = self._request_json(
                    "POST",
                    "/api/reframe",
                    {"blocks": blocks, "persona_slug": "alpha-memory", "mode": mode},
                )
                self.assertEqual(status, 200)
                output = payload[mode]
                self.assertEqual(payload["mode"], mode)
                self.assertGreater(len(output), 220)
                self.assertGreaterEqual(output.count("[cite:"), 2)
                self.assertIn(str(blocks[0]["source_session_id"]), output)
                quote = str(blocks[0]["quote"])
                fragment = quote[: min(60, len(quote))]
                self.assertIn(fragment, output)
                self.assertEqual(payload["lane"]["kind"], "injected")
                self.assertEqual(payload["persona"]["slug"], "alpha-memory")
                if mode == "critique":
                    self.assertIn("Why am I focusing on this now?", output)

    def test_critique_mode_prompt_and_citation_validation(self) -> None:
        blocks = [
            {
                "title": f"Fixture block {index}",
                "thought": "A source-grounded fixture thought.",
                "feeling": "Careful and focused.",
                "source_session_id": excerpt["source_session_id"],
                "source_title": excerpt["source_title"],
                "quote": excerpt["text"][:80],
            }
            for index, excerpt in enumerate(FIXTURE_EXCERPTS[:2], start=1)
        ]
        persona = {
            "slug": "ben-hunt",
            "name": "Ben Hunt",
            "description": "Critical Distance and narrative structure",
            "domain": "narrative, markets, epistemology",
            "tags": ["narrative", "critical-distance"],
            "body": "Ask what story is being told and why now.",
        }
        seen_prompts: list[str] = []

        def capture_complete(prompt: str, max_tokens: int, temperature: float) -> str:
            seen_prompts.append(prompt)
            return deterministic_completion(prompt, max_tokens, temperature)

        rotator = LensRotator(complete_fn=capture_complete)
        output = rotator.rotate_lens(blocks, persona, "critique")
        self.assertIn("Why am I focusing on this now?", output)
        self.assertTrue(seen_prompts)
        self.assertIn("TASK MODE: CRITIQUE", seen_prompts[0])
        self.assertIn("implicit narrative", seen_prompts[0].lower())
        self.assertIn("contradicting or missing evidence", seen_prompts[0].lower())
        self.assertIn("Why am I focusing on this now?", seen_prompts[0])

        bad_rotator = LensRotator(
            complete_fn=lambda _p, _m, _t: "This critique has no citations at all, even though it is long enough to pass the minimum character length check for lens rotation output."
            * 2
        )
        with self.assertRaises(wisdom_library.LensError):
            bad_rotator.rotate_lens(blocks, persona, "critique")

        with self.assertRaises(ValueError):
            rotator.rotate_lens(blocks, persona, "invalid-mode")

    def test_api_save_and_shelves_roundtrip(self) -> None:
        content = (
            "# API Shelf Artifact\n\n"
            "Deterministic cited output [cite: hermes:fixture-alpha :: "
            "\"We need a privacy preserving memory graph\"].\n"
        )
        status, saved = self._request_json(
            "POST",
            "/api/save",
            {"title": "API Shelf Artifact", "content": content, "metadata": {"mode": "breakthrough"}},
        )
        self.assertEqual(status, 200)
        path = Path(saved["path"])
        self.assertTrue(path.is_file())
        self.assertEqual(path.parent, self.shelf_root)
        self.assertEqual(saved["filename"], path.name)

        status, payload = self._request_json("GET", "/api/shelves")
        self.assertEqual(status, 200)
        shelves = payload["shelves"]
        self.assertIn(path.name, {item["filename"] for item in shelves})
        item = next(item for item in shelves if item["filename"] == path.name)
        self.assertEqual(item["title"], "API Shelf Artifact")
        self.assertGreater(item["bytes"], 0)

    def _request_status(self, method: str, path: str):
        request = urllib.request.Request(self.base_url + path, method=method)
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, response.read().decode("utf-8")
        except urllib.error.HTTPError as exc:
            with exc:
                return exc.code, exc.read().decode("utf-8")

    def test_api_shelf_read_roundtrip(self) -> None:
        content = (
            "# Read Route Artifact\n\n"
            "Body with [cite: claude:fixture-beta :: \"fixture quote text\"].\n"
        )
        status, saved = self._request_json(
            "POST",
            "/api/save",
            {"title": "Read Route Artifact", "content": content, "metadata": {"mode": "breakthrough"}},
        )
        self.assertEqual(status, 200)
        filename = saved["filename"]
        expected_text = (self.shelf_root / filename).read_text(encoding="utf-8")

        status, body = self._request_status("GET", f"/api/shelves/{urllib.parse.quote(filename)}")
        self.assertEqual(status, 200)
        payload = json.loads(body)
        self.assertEqual(payload["filename"], filename)
        self.assertEqual(payload["content"], expected_text)
        self.assertNotIn(str(self.shelf_root), body)

    def test_api_shelf_read_missing_and_invalid(self) -> None:
        status, _ = self._request_status("GET", "/api/shelves/definitely-missing.md")
        self.assertEqual(status, 404)

        invalid_paths = [
            "/api/shelves/..%2F..%2Fsecret.md",
            "/api/shelves/../secret.md",
            "/api/shelves/%2Fetc%2Fpasswd.md",
            "/api/shelves/sub%2Fdir.md",
            "/api/shelves/artifact.txt",
            "/api/shelves/%252e%252e%252fsecret.md",
            "/api/shelves/.md",
        ]
        for raw_path in invalid_paths:
            status, body = self._request_status("GET", raw_path)
            self.assertEqual(status, 400, msg=f"{raw_path} -> {status} {body}")
            self.assertNotIn("secret", body.lower())

    def test_api_shelf_read_rejects_symlink(self) -> None:
        outside = self.tmp_root / "outside-secret.md"
        outside.write_text("outside the shelf root", encoding="utf-8")
        link = self.shelf_root / "linked-secret.md"
        try:
            link.symlink_to(outside)
        except OSError:
            self.skipTest("symlinks unsupported on this platform")
        status, body = self._request_status("GET", f"/api/shelves/{link.name}")
        self.assertIn(status, (400, 404))
        self.assertNotIn("outside the shelf root", body)

    def test_routing_root_and_static_assets(self) -> None:
        status, body = self._request_status("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("Atlas 4D", body)
        status, body = self._request_status("GET", "/strata.html")
        self.assertEqual(status, 200)
        self.assertIn("mode", body)
        status, body = self._request_status("GET", "/app.js")
        self.assertEqual(status, 200)
        self.assertTrue(body.lstrip().startswith("import"))


class ZPublicGraphIntegrityTestCase(unittest.TestCase):
    def test_public_graph_json_is_untouched(self) -> None:
        self.assertIsNotNone(_PUBLIC_GRAPH_HASH_BEFORE, "web/graph.json was not readable at test start")
        self.assertEqual(
            _sha256_file(PUBLIC_GRAPH),
            _PUBLIC_GRAPH_HASH_BEFORE,
            "web/graph.json file hash changed while tests ran",
        )
        proc = subprocess.run(
            ["git", "diff", "--exit-code", "--", "web/graph.json"],
            cwd=REPO_ROOT,
            text=True,
            capture_output=True,
            timeout=15,
            check=False,
        )
        detail = (proc.stdout + proc.stderr)[:500]
        self.assertEqual(proc.returncode, 0, f"git diff reports web/graph.json is dirty: {detail}")


if __name__ == "__main__":
    unittest.main()
