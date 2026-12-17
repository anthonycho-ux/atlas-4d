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
import extract_local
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

    def test_api_away_brief_route_and_guards(self) -> None:
        status, payload = self._request_json("GET", "/api/away-brief")
        self.assertEqual(status, 200)
        self.assertIn("gap_hours", payload)
        self.assertIsInstance(payload.get("threads"), list)
        self.assertEqual(len(payload["threads"]), 2)
        required_keys = {
            "id",
            "title",
            "agent",
            "last_activity_at",
            "cluster_role",
            "life_cycle",
            "gap_hours",
        }
        for item in payload["threads"]:
            self.assertTrue(required_keys.issubset(item.keys()), msg=f"missing keys in {item}")

        status, _ = self._request_status("GET", "/api/away-brief?limit=abc")
        self.assertEqual(status, 400)
        status, _ = self._request_status("GET", "/api/away-brief?limit=0")
        self.assertEqual(status, 400)

        bad_req = urllib.request.Request(
            self.base_url + "/api/away-brief",
            headers={"Origin": "https://evil.example"},
            method="GET",
        )
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(bad_req, timeout=5)
        self.assertEqual(ctx.exception.code, 403)
        ctx.exception.close()


class AwayBriefTestCase(unittest.TestCase):
    def _serve_graph(self, graph_payload: dict[str, object], now_ts: float):
        tmp = tempfile.TemporaryDirectory()
        tmp_root = Path(tmp.name)
        graph_path = tmp_root / "local-graph.json"
        graph_path.write_text(json.dumps(graph_payload), encoding="utf-8")
        persona_root = tmp_root / "personas"
        persona_root.mkdir()
        shelf_root = tmp_root / "shelf"
        service = WisdomService(
            graph=LocalGraphIndex(graph_path),
            personas=PersonaPool(roots=[persona_root]),
            shelf=LibraryShelf(shelf_root),
            lens=LensRotator(complete_fn=lambda p, m, t: ""),
            clock=lambda: now_ts,
        )
        server = WisdomServer(port=0, service=service, web_root=REPO_ROOT / "web")
        thread = threading.Thread(target=server.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        return tmp, server, thread

    @staticmethod
    def _get_json(port: int, path: str) -> tuple[int, dict[str, object]]:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))

    def test_away_brief_detects_inactivity_gap_and_excludes_routine(self) -> None:
        base = 1_790_000_000.0
        now_ts = base + 8.5 * 3600.0
        graph = {
            "generated_at": base + 60.0,
            "clusters": [
                {"id": "idea:1", "label": "Memory Architecture", "role": "Core Thesis", "start": base - 30 * 86400, "end": base},
                {"id": "idea:2", "label": "Auth Lockout", "role": "Unresolved Knot", "start": base - 2 * 86400, "end": base - 1800},
                {"id": "idea:3", "label": "Strata UI", "role": "Active Build", "start": base - 3 * 86400, "end": base - 3600},
                {"id": "idea:12", "label": "Automated Ops & Routines", "role": "Routine", "start": base - 10 * 86400, "end": now_ts - 60},
            ],
            "nodes": [
                {"id": "hermes:cron-1", "title": "Routine Ping", "agent": "hermes", "source": "cron", "start": now_ts - 120, "end": now_ts - 60, "cluster_id": 12},
                {"id": "hermes:watchdog-1", "title": "Fleet Health Watchdog", "agent": "hermes", "source": "local", "start": now_ts - 300, "end": now_ts - 240, "cluster_id": 1},
                {"id": "devin:t1", "title": "Wire away brief endpoint", "agent": "devin", "source": "devin-cli", "start": base - 600, "end": base, "cluster_id": 3},
                {"id": "claude:t2", "title": "Fix OAuth refresh knot", "agent": "claude", "source": "claude-code", "start": base - 2400, "end": base - 1800, "cluster_id": 2},
                {"id": "hermes:t3", "title": "Curate morning memory", "agent": "hermes", "source": "local", "start": base - 4000, "end": base - 3600, "cluster_id": 1},
                {"id": "aside:t4", "title": "Review visual hierarchy", "agent": "aside", "source": "aside", "start": base - 5600, "end": base - 5400, "cluster_id": 3},
                {"id": "devin:t5", "title": "Older architecture note", "agent": "devin", "source": "devin-cli", "start": base - 8000, "end": base - 7200, "cluster_id": 1},
            ],
        }
        tmp, server, thread = self._serve_graph(graph, now_ts)
        try:
            status, payload = self._get_json(server.port, "/api/away-brief")
            self.assertEqual(status, 200)
            self.assertTrue(payload["gap_detected"])
            self.assertTrue(payload["auto_active"])
            self.assertAlmostEqual(payload["gap_hours"], 8.5, places=2)
            threads = payload["threads"]
            self.assertEqual(len(threads), 5)
            self.assertEqual([t["id"] for t in threads], ["devin:t1", "claude:t2", "hermes:t3", "aside:t4", "devin:t5"])
            self.assertEqual(threads[0]["cluster_role"], "Active Build")
            self.assertEqual(threads[1]["cluster_role"], "Unresolved Knot")
            self.assertEqual(threads[2]["cluster_role"], "Core Thesis")
            self.assertEqual(threads[2]["life_cycle"], "Peaking")
            self.assertEqual(threads[1]["life_cycle"], "Emerging")

            status3, payload3 = self._get_json(server.port, "/api/away-brief?limit=3")
            self.assertEqual(status3, 200)
            self.assertEqual(len(payload3["threads"]), 3)
        finally:
            server.httpd.shutdown()
            server.close()
            thread.join(timeout=5)
            tmp.cleanup()

    def test_away_brief_detects_inter_session_gap_and_active_window_fallback(self) -> None:
        base = 1_790_000_000.0
        now_ts = base + 1800.0  # 0.5h since latest session
        graph_with_gap = {
            "generated_at": base,
            "clusters": [
                {"id": "idea:1", "label": "Build", "role": "Active Build", "start": base - 86400, "end": base},
            ],
            "nodes": [
                {"id": "devin:s1", "title": "Morning resume", "agent": "devin", "source": "local", "start": base - 600, "end": base, "cluster_id": 1},
                {"id": "claude:s2", "title": "Morning check", "agent": "claude", "source": "local", "start": base - 1200, "end": base - 900, "cluster_id": 1},
                {"id": "hermes:s3", "title": "Last night wrap", "agent": "hermes", "source": "local", "start": base - 900 - 7.5 * 3600 - 300, "end": base - 900 - 7.5 * 3600, "cluster_id": 1},
                {"id": "aside:s4", "title": "Last night draft", "agent": "aside", "source": "aside", "start": base - 900 - 8.5 * 3600, "end": base - 900 - 8.0 * 3600, "cluster_id": 1},
            ],
        }
        tmp, server, thread = self._serve_graph(graph_with_gap, now_ts)
        try:
            status, payload = self._get_json(server.port, "/api/away-brief")
            self.assertEqual(status, 200)
            self.assertTrue(payload["gap_detected"])
            self.assertAlmostEqual(payload["gap_hours"], 7.5, places=2)
            self.assertEqual(len(payload["threads"]), 4)
        finally:
            server.httpd.shutdown()
            server.close()
            thread.join(timeout=5)
            tmp.cleanup()

        # Fallback: no >6h gap -> gap_detected False, returns latest active window
        now_active = base + 5400.0  # 1.5h idle
        graph_active = {
            "generated_at": base,
            "clusters": [
                {"id": "idea:1", "label": "Active", "role": "Active Build", "start": base - 7200, "end": base},
            ],
            "nodes": [
                {"id": "devin:a1", "title": "Session 1", "agent": "devin", "source": "local", "start": base - 300, "end": base, "cluster_id": 1},
                {"id": "claude:a2", "title": "Session 2", "agent": "claude", "source": "local", "start": base - 1800, "end": base - 1500, "cluster_id": 1},
                {"id": "hermes:a3", "title": "Session 3", "agent": "hermes", "source": "local", "start": base - 3600, "end": base - 3000, "cluster_id": 1},
            ],
        }
        tmp2, server2, thread2 = self._serve_graph(graph_active, now_active)
        try:
            status, payload = self._get_json(server2.port, "/api/away-brief")
            self.assertEqual(status, 200)
            self.assertFalse(payload["gap_detected"])
            self.assertFalse(payload["auto_active"])
            self.assertAlmostEqual(payload["gap_hours"], 1.5, places=2)
            self.assertEqual(len(payload["threads"]), 3)
        finally:
            server2.httpd.shutdown()
            server2.close()
            thread2.join(timeout=5)
            tmp2.cleanup()


class FavoriteProblemsTestCase(unittest.TestCase):
    def _serve_favorite_problems(self, now_ts: float = 1_790_000_000.0):
        tmp = tempfile.TemporaryDirectory()
        tmp_root = Path(tmp.name)
        graph_path = tmp_root / "local-graph.json"
        graph_path.write_text(json.dumps({"generated_at": now_ts, "clusters": [], "nodes": []}), encoding="utf-8")
        persona_root = tmp_root / "personas"
        persona_root.mkdir()
        shelf_root = tmp_root / "shelf"
        fp_path = tmp_root / "favorite-problems.json"
        service = WisdomService(
            graph=LocalGraphIndex(graph_path),
            personas=PersonaPool(roots=[persona_root]),
            shelf=LibraryShelf(shelf_root),
            lens=LensRotator(complete_fn=lambda p, m, t: ""),
            favorite_problems_path=fp_path,
            clock=lambda: now_ts,
        )
        server = WisdomServer(port=0, service=service, web_root=REPO_ROOT / "web")
        thread = threading.Thread(target=server.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        return tmp, tmp_root, fp_path, server, thread

    @staticmethod
    def _req(port: int, method: str, path: str, body: dict[str, object] | None = None, headers: dict[str, str] | None = None):
        raw = None if body is None else json.dumps(body).encode("utf-8")
        req_headers = dict(headers or {})
        if body is not None and "Content-Type" not in req_headers:
            req_headers["Content-Type"] = "application/json"
        req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=raw, headers=req_headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            with exc:
                return exc.code, json.loads(exc.read().decode("utf-8"))

    def test_favorite_problems_get_post_add_update_delete_and_empty(self) -> None:
        tmp, tmp_root, fp_path, server, thread = self._serve_favorite_problems()
        try:
            # Seeded defaults when file is absent, without leaking filesystem path.
            status, initial = self._req(server.port, "GET", "/api/favorite-problems")
            self.assertEqual(status, 200)
            self.assertEqual(initial["min_recommended"], 5)
            self.assertEqual(initial["max_count"], 12)
            self.assertEqual(len(initial["questions"]), 5)
            self.assertNotIn(str(tmp_root), json.dumps(initial))

            # Add a 6th Standing Question
            status, added = self._req(
                server.port,
                "POST",
                "/api/favorite-problems",
                {"action": "add", "question": "  Why do daemon   restarts drop live state?  "},
            )
            self.assertEqual(status, 200)
            self.assertTrue(added["ok"])
            self.assertEqual(added["action"], "add")
            self.assertEqual(added["question"]["question"], "Why do daemon restarts drop live state?")
            self.assertEqual(len(added["questions"]), 6)
            self.assertTrue(fp_path.is_file())
            new_id = added["question"]["id"]

            # Update that question
            status, updated = self._req(
                server.port,
                "POST",
                "/api/favorite-problems",
                {"action": "update", "id": new_id, "question": "How do we make daemon restarts lossless?"},
            )
            self.assertEqual(status, 200)
            self.assertEqual(updated["action"], "update")
            self.assertEqual(updated["question"]["question"], "How do we make daemon restarts lossless?")
            self.assertEqual(len(updated["questions"]), 6)

            # Delete all questions down to empty and verify GET stays empty (no re-seed)
            for item in list(updated["questions"]):
                status, deleted = self._req(
                    server.port,
                    "POST",
                    "/api/favorite-problems",
                    {"action": "delete", "id": item["id"]},
                )
                self.assertEqual(status, 200)
                self.assertEqual(deleted["deleted_id"], item["id"])

            status, empty_state = self._req(server.port, "GET", "/api/favorite-problems")
            self.assertEqual(status, 200)
            self.assertEqual(empty_state["questions"], [])
        finally:
            server.httpd.shutdown()
            server.close()
            thread.join(timeout=5)
            tmp.cleanup()

    def test_favorite_problems_validation_cap_and_boundary_checks(self) -> None:
        tmp, _tmp_root, fp_path, server, thread = self._serve_favorite_problems()
        try:
            # Browser boundary checks (GET and POST reject non-loopback Origin / Host)
            status, _ = self._req(
                server.port,
                "GET",
                "/api/favorite-problems",
                headers={"Origin": "https://evil.example"},
            )
            self.assertEqual(status, 403)

            status, _ = self._req(
                server.port,
                "POST",
                "/api/favorite-problems",
                {"action": "add", "question": "Blocked origin?"},
                headers={"Origin": "https://evil.example"},
            )
            self.assertEqual(status, 403)

            status, _ = self._req(
                server.port,
                "GET",
                "/api/favorite-problems",
                headers={"Host": "evil.example:8814"},
            )
            self.assertEqual(status, 403)

            # Content-Type enforcement
            req = urllib.request.Request(
                f"http://127.0.0.1:{server.port}/api/favorite-problems",
                data=b'{"action":"add","question":"Test"}',
                headers={"Content-Type": "text/plain"},
                method="POST",
            )
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(req, timeout=5)
            self.assertEqual(ctx.exception.code, 400)
            ctx.exception.close()

            # Validation rejections
            for bad_payload in (
                {"action": "add", "question": "no"},
                {"action": "add", "question": "x" * 241},
                {"action": "add", "question": "How do we cure multi-agent session amnesia?"},
                {"action": "update", "id": "missing-id", "question": "Valid updated question?"},
                {"action": "delete", "id": "missing-id"},
                {"action": "purge"},
            ):
                status, err = self._req(server.port, "POST", "/api/favorite-problems", bad_payload)
                self.assertEqual(status, 400, msg=f"{bad_payload} -> {status} {err}")

            # Enforce max 12 cap (5 seeded + 7 added = 12, 13th rejected)
            for idx in range(7):
                status, _ = self._req(
                    server.port,
                    "POST",
                    "/api/favorite-problems",
                    {"action": "add", "question": f"Standing question number {idx + 6}?"},
                )
                self.assertEqual(status, 200)
            status, cap_err = self._req(
                server.port,
                "POST",
                "/api/favorite-problems",
                {"action": "add", "question": "Thirteenth standing question?"},
            )
            self.assertEqual(status, 400)
            self.assertIn("12", cap_err["error"])
            self.assertTrue(fp_path.is_file())
        finally:
            server.httpd.shutdown()
            server.close()
            thread.join(timeout=5)
            tmp.cleanup()


class ClusterNamerPromptTestCase(unittest.TestCase):
    def test_tension_prompts_and_no_llm_deterministic_fallback(self) -> None:
        titles = ["Fix OAuth refresh race", "Token lockout on daemon restart"]
        thesis_prompt = extract_local.ClusterNamer.build_prompt(titles, "OAuth & Lockout", role="Core Thesis")
        knot_prompt = extract_local.ClusterNamer.build_prompt(titles, "OAuth & Lockout", role="Unresolved Knot")
        build_prompt = extract_local.ClusterNamer.build_prompt(titles, "OAuth & Lockout", role="Active Build")

        self.assertIn("open question", thesis_prompt.lower())
        self.assertIn("open friction question", knot_prompt.lower())
        self.assertIn("Title Case", build_prompt)

        cleaned_q = extract_local.ClusterNamer._clean_name(
            "Why do OAuth refreshes still race across daemon restarts?",
            "OAuth & Lockout",
            role="Unresolved Knot",
        )
        self.assertEqual(cleaned_q, "Why do OAuth refreshes still race across daemon restarts?")

        with tempfile.TemporaryDirectory() as tmp:
            cache_path = Path(tmp) / "cluster-name-cache.json"
            cache_path.write_text(json.dumps({"stale": "Ignored Name"}), encoding="utf-8")
            namer = extract_local.ClusterNamer(cache_path=cache_path, enabled=False)
            nodes = [{"title": t, "size": 10, "end": 100.0} for t in titles]
            self.assertEqual(namer.name_cluster(nodes, "OAuth & Lockout", role="Core Thesis"), "OAuth & Lockout")
            self.assertEqual(namer.name_cluster(nodes, "OAuth & Lockout", role="Unresolved Knot"), "OAuth & Lockout")


class Phase3CollisionAndSynthesisTestCase(unittest.TestCase):
    def _serve_collision_fixture(self):
        tmp = tempfile.TemporaryDirectory()
        tmp_root = Path(tmp.name)
        graph_path = tmp_root / "local-graph.json"
        graph_path.write_text(
            json.dumps(
                {
                    "generated_at": 1_790_000_000.0,
                    "clusters": [
                        {"id": "idea:7", "label": "Memory Boundaries", "role": "Core Thesis", "count": 2},
                        {"id": "idea:9", "label": "Delegation Lanes", "role": "Active Build", "count": 1},
                        {"id": "idea:11", "label": "Auth Knot", "role": "Unresolved Knot", "count": 1},
                    ],
                    "nodes": [
                        {
                            "id": "hermes:fixture-alpha",
                            "title": "Fixture alpha memory graph",
                            "project": "fixture",
                            "agent": "hermes",
                            "start": 1_788_000_000.0,
                            "end": 1_788_001_000.0,
                            "size": 45,
                            "cluster_id": 7,
                        },
                        {
                            "id": "devin:fixture-gamma",
                            "title": "Unrelated cluster sibling",
                            "project": "fixture",
                            "agent": "devin",
                            "start": 1_788_002_000.0,
                            "end": 1_788_003_000.0,
                            "size": 30,
                            "cluster_id": 7,
                        },
                        {
                            "id": "claude:fixture-beta",
                            "title": "Fixture beta delegation lane",
                            "project": "fixture",
                            "agent": "claude",
                            "start": 1_789_500_000.0,
                            "end": 1_789_501_000.0,
                            "size": 60,
                            "cluster_id": 9,
                        },
                        {
                            "id": "hermes:fixture-delta",
                            "title": "Auth refresh race knot",
                            "project": "fixture",
                            "agent": "hermes",
                            "start": 1_789_900_000.0,
                            "end": 1_789_901_000.0,
                            "size": 25,
                            "cluster_id": 11,
                        },
                    ],
                }
            ),
            encoding="utf-8",
        )
        persona_root = tmp_root / "personas"
        persona_root.mkdir()
        _write_persona(
            persona_root,
            "alpha-memory",
            "Alpha Memory",
            ["memory", "cognition"],
            "Memory boundaries and retrieval",
            "Memory lens",
        )
        _write_persona(
            persona_root,
            "beta-systems",
            "Beta Systems",
            ["systems", "verification"],
            "Verification and controls",
            "Systems lens",
        )
        _write_persona(
            persona_root,
            "gamma-outside",
            "Gamma Outside",
            ["ecology", "mycology"],
            "Ecological succession",
            "Outsider lens",
        )

        seen_prompts: list[str] = []

        def recording_completion(prompt: str, max_tokens: int, temperature: float) -> str:
            seen_prompts.append(prompt)
            return deterministic_completion(prompt, max_tokens, temperature)

        shelf_root = tmp_root / "shelf"
        service = WisdomService(
            graph=LocalGraphIndex(graph_path),
            personas=PersonaPool(roots=[persona_root]),
            reader=FixtureTranscriptReader(),
            shelf=LibraryShelf(shelf_root),
            lens=LensRotator(complete_fn=recording_completion),
        )
        server = WisdomServer(port=0, service=service, web_root=REPO_ROOT / "web")
        thread = threading.Thread(target=server.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        return tmp, tmp_root, shelf_root, seen_prompts, server, thread

    @staticmethod
    def _req(port: int, method: str, path: str, body: dict[str, object] | None = None, headers: dict[str, str] | None = None):
        raw = None if body is None else json.dumps(body).encode("utf-8")
        req_headers = dict(headers or {})
        if body is not None and "Content-Type" not in req_headers:
            req_headers["Content-Type"] = "application/json"
        req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=raw, headers=req_headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            with exc:
                return exc.code, json.loads(exc.read().decode("utf-8"))

    def test_multi_session_collision_curate_strict_slice_and_contradiction_reframe(self) -> None:
        tmp, _tmp_root, _shelf_root, seen_prompts, server, thread = self._serve_collision_fixture()
        try:
            # Strict slice keeps ONLY the 2 pinned collision nodes across clusters/agents
            status, curated = self._req(
                server.port,
                "POST",
                "/api/curate",
                {
                    "session_ids": ["hermes:fixture-alpha", "claude:fixture-beta"],
                    "limit": 5,
                    "strict_slice": True,
                },
            )
            self.assertEqual(status, 200)
            self.assertEqual(curated["session_ids"], ["hermes:fixture-alpha", "claude:fixture-beta"])
            self.assertNotIn("devin:fixture-gamma", curated["session_ids"])
            self.assertGreaterEqual(len(curated["blocks"]), 4)

            for mode in ("breakthrough", "story", "critique"):
                with self.subTest(mode=mode):
                    status, reframed = self._req(
                        server.port,
                        "POST",
                        "/api/reframe",
                        {
                            "blocks": curated["blocks"],
                            "persona_slug": "alpha-memory",
                            "mode": mode,
                            "prompt_style": "contradiction_resolution",
                        },
                    )
                    self.assertEqual(status, 200)
                    self.assertEqual(reframed["mode"], mode)
                    self.assertEqual(reframed["prompt_style"], "contradiction_resolution")
                    self.assertGreater(len(reframed[mode]), 220)
                    self.assertIn("CONTRADICTION -> RESOLUTION", seen_prompts[-1])
                    self.assertIn("hermes:fixture-alpha", seen_prompts[-1])
                    self.assertIn("claude:fixture-beta", seen_prompts[-1])

            status, err = self._req(
                server.port,
                "POST",
                "/api/reframe",
                {
                    "blocks": curated["blocks"],
                    "persona_slug": "alpha-memory",
                    "mode": "breakthrough",
                    "prompt_style": "unsupported_style",
                },
            )
            self.assertEqual(status, 400)
            self.assertIn("prompt_style", err["error"])
        finally:
            server.httpd.shutdown()
            server.close()
            thread.join(timeout=5)
            tmp.cleanup()

    def test_minted_synthesis_save_and_list_roundtrip_and_boundary(self) -> None:
        tmp, tmp_root, shelf_root, _seen_prompts, server, thread = self._serve_collision_fixture()
        try:
            # Non-synthesis shelf artifact without parent_session_ids should not mint a marble
            status, plain_saved = self._req(
                server.port,
                "POST",
                "/api/save",
                {
                    "title": "Plain Shelf Note",
                    "content": "# Plain Shelf Note\n\nNo parent session links here.\n",
                    "metadata": {"mode": "story"},
                },
            )
            self.assertEqual(status, 200)
            self.assertIsNone(plain_saved["synthesis"])

            # Fluid collision synthesis with duplicate parent_session_ids -> minted synthesis
            content = (
                "# Collision Synthesis: Memory × Delegation\n\n"
                "Reconciling privacy boundaries with verification lanes "
                "[cite: hermes:fixture-alpha :: \"We need a privacy preserving memory graph\"] "
                "and [cite: claude:fixture-beta :: \"Parallel delegation lanes worked best\"].\n"
            )
            status, saved = self._req(
                server.port,
                "POST",
                "/api/save",
                {
                    "title": "Collision Synthesis: Memory x Delegation",
                    "content": content,
                    "metadata": {
                        "selection_kind": "collision",
                        "mode": "breakthrough",
                        "prompt_style": "contradiction_resolution",
                        "persona_slug": "alpha-memory",
                        "parent_session_ids": [
                            "hermes:fixture-alpha",
                            "claude:fixture-beta",
                            "hermes:fixture-alpha",
                        ],
                    },
                },
            )
            self.assertEqual(status, 200)
            synth = saved["synthesis"]
            self.assertIsInstance(synth, dict)
            self.assertEqual(synth["id"], f"synthesis:{saved['filename']}")
            self.assertEqual(synth["filename"], saved["filename"])
            self.assertEqual(synth["mode"], "breakthrough")
            self.assertEqual(synth["prompt_style"], "contradiction_resolution")
            self.assertEqual(synth["persona_slug"], "alpha-memory")
            self.assertEqual(synth["parent_session_ids"], ["hermes:fixture-alpha", "claude:fixture-beta"])

            saved_text = (shelf_root / saved["filename"]).read_text(encoding="utf-8")
            self.assertIn("parent_session_ids", saved_text)

            status, listed = self._req(server.port, "GET", "/api/syntheses")
            self.assertEqual(status, 200)
            syntheses = listed["syntheses"]
            self.assertEqual(len(syntheses), 1)
            self.assertEqual(syntheses[0]["filename"], saved["filename"])
            self.assertEqual(syntheses[0]["parent_session_ids"], ["hermes:fixture-alpha", "claude:fixture-beta"])
            self.assertNotIn(str(tmp_root), json.dumps(listed))
            self.assertNotIn(plain_saved["filename"], {s["filename"] for s in syntheses})

            # Boundary guard on GET /api/syntheses
            status, _ = self._req(
                server.port,
                "GET",
                "/api/syntheses",
                headers={"Origin": "https://evil.example"},
            )
            self.assertEqual(status, 403)
        finally:
            server.httpd.shutdown()
            server.close()
            thread.join(timeout=5)
            tmp.cleanup()


class ThoughtRhymesTestCase(unittest.TestCase):
    @staticmethod
    def _req(port: int, method: str, path: str, headers: dict[str, str] | None = None):
        req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", headers=dict(headers or {}), method=method)
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            with exc:
                return exc.code, json.loads(exc.read().decode("utf-8"))

    def test_thought_rhymes_filtering_validation_and_boundary(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        try:
            tmp_root = Path(tmp.name)
            now_ts = 1_780_000_000.0
            day = 86400.0
            graph_path = tmp_root / "local-graph.json"
            graph = {
                "generated_at": now_ts,
                "nodes": [
                    {
                        "id": "hermes:anchor",
                        "agent": "hermes",
                        "title": "OAuth token refresh deadlock",
                        "summary": "Investigating refresh rotation race across workers",
                        "project": "auth-core",
                        "start": now_ts - 1.0 * day,
                        "end": now_ts - 0.5 * day,
                        "size": 80,
                        "cluster_id": 1,
                    },
                    {
                        # Same agent, only 2d apart -> MUST BE EXCLUDED despite strong overlap
                        "id": "hermes:recent-same-agent",
                        "agent": "hermes",
                        "title": "OAuth token refresh rotation fix",
                        "summary": "Same week follow-up on refresh race",
                        "project": "auth-core",
                        "start": now_ts - 2.5 * day,
                        "end": now_ts - 2.0 * day,
                        "size": 60,
                        "cluster_id": 1,
                    },
                    {
                        # Different agent, same day -> INCLUDED (cross-agent)
                        "id": "devin:cross-agent",
                        "agent": "devin",
                        "title": "Worker token refresh race condition",
                        "summary": "Unit tests for OAuth refresh rotation",
                        "project": "auth-core",
                        "start": now_ts - 0.8 * day,
                        "end": now_ts - 0.4 * day,
                        "size": 55,
                        "cluster_id": 1,
                    },
                    {
                        # Same agent, >7d apart (22d) -> INCLUDED (>7d gap)
                        "id": "hermes:old-rhyme",
                        "agent": "hermes",
                        "title": "Session token refresh race in proxy",
                        "summary": "Earlier investigation of token expiry and deadlock",
                        "project": "gateway",
                        "start": now_ts - 22.5 * day,
                        "end": now_ts - 22.0 * day,
                        "size": 95,
                        "cluster_id": 2,
                    },
                    {
                        # Different agent + >7d apart (35d) + semantic edge -> INCLUDED
                        "id": "claude:deep-rhyme",
                        "agent": "claude",
                        "title": "Auth boundary design spec",
                        "summary": "Notes on token lease invariants",
                        "project": "docs",
                        "start": now_ts - 35.0 * day,
                        "end": now_ts - 34.8 * day,
                        "size": 40,
                        "cluster_id": 3,
                    },
                    {
                        # Routine cron node with matching keywords -> MUST BE EXCLUDED
                        "id": "hermes:cron-watchdog",
                        "agent": "claude",
                        "title": "Watchdog OAuth token refresh check",
                        "summary": "Automated daily pulse",
                        "project": "auth-core",
                        "source": "cron",
                        "start": now_ts - 25.0 * day,
                        "end": now_ts - 25.0 * day,
                        "size": 5,
                        "cluster_id": 1,
                    },
                    {
                        # Zero semantic overlap despite >7d and different agent -> MUST BE EXCLUDED
                        "id": "aside:unrelated",
                        "agent": "aside",
                        "title": "Sourdough fermentation schedule",
                        "summary": "Baking hydration notes",
                        "project": "kitchen",
                        "start": now_ts - 40.0 * day,
                        "end": now_ts - 40.0 * day,
                        "size": 30,
                        "cluster_id": 9,
                    },
                ],
                "edges": [
                    {"a": "hermes:anchor", "b": "hermes:recent-same-agent", "kind": "semantic", "weight": 0.99},
                    {"a": "hermes:anchor", "b": "claude:deep-rhyme", "kind": "semantic", "weight": 0.91},
                    {"a": "hermes:anchor", "b": "devin:cross-agent", "kind": "same_project", "weight": 0.8},
                ],
                "clusters": [
                    {"id": "idea:1", "label": "Auth Core", "role": "Active Build", "count": 3},
                    {"id": "idea:2", "label": "Gateway Proxy", "role": "Core Thesis", "count": 1},
                    {"id": "idea:3", "label": "Boundary Specs", "role": "Core Thesis", "count": 1, "bridges": [{"target": "idea:1", "weight": 0.5}]},
                    {"id": "idea:9", "label": "Kitchen", "role": "Exploration", "count": 1},
                ],
            }
            graph_path.write_text(json.dumps(graph), encoding="utf-8")

            service = WisdomService(
                graph=LocalGraphIndex(graph_path),
                personas=PersonaPool(roots=[tmp_root / "personas"]),
                reader=FixtureTranscriptReader(),
                shelf=LibraryShelf(tmp_root / "shelf"),
                lens=LensRotator(complete_fn=deterministic_completion),
                favorite_problems_path=tmp_root / "favorite-problems.json",
            )
            server = WisdomServer(port=0, service=service, web_root=REPO_ROOT / "web")
            thread = threading.Thread(target=server.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
            thread.start()
            try:
                status, payload = self._req(
                    server.port,
                    "GET",
                    "/api/thought-rhymes?session_id=hermes%3Aanchor&limit=3",
                )
                self.assertEqual(status, 200)
                self.assertEqual(payload["session_id"], "hermes:anchor")
                self.assertEqual(payload["limit"], 3)
                rhyme_ids = [r["id"] for r in payload["rhymes"]]
                self.assertEqual(len(rhyme_ids), 3)
                self.assertNotIn("hermes:recent-same-agent", rhyme_ids)
                self.assertNotIn("hermes:cron-watchdog", rhyme_ids)
                self.assertNotIn("aside:unrelated", rhyme_ids)
                self.assertEqual(
                    set(rhyme_ids),
                    {"devin:cross-agent", "hermes:old-rhyme", "claude:deep-rhyme"},
                )
                for r in payload["rhymes"]:
                    self.assertTrue(r["cross_agent"] or r["gap_days"] > 7.0)
                    self.assertTrue(r["time_gap_label"])

                # Custom limit=2
                status, limited = self._req(
                    server.port,
                    "GET",
                    "/api/thought-rhymes?session_id=hermes%3Aanchor&limit=2",
                )
                self.assertEqual(status, 200)
                self.assertEqual(len(limited["rhymes"]), 2)

                # Missing / empty / unknown session_id -> 400
                for bad_path in (
                    "/api/thought-rhymes",
                    "/api/thought-rhymes?session_id=",
                    "/api/thought-rhymes?session_id=does-not-exist",
                    "/api/thought-rhymes?session_id=hermes%3Aanchor&limit=abc",
                    "/api/thought-rhymes?session_id=hermes%3Aanchor&limit=0",
                    "/api/thought-rhymes?session_id=hermes%3Aanchor&limit=99",
                ):
                    with self.subTest(path=bad_path):
                        err_status, err_body = self._req(server.port, "GET", bad_path)
                        self.assertEqual(err_status, 400)
                        self.assertIn("error", err_body)

                # Boundary 403 checks
                for bad_headers in (
                    {"Origin": "https://evil.example"},
                    {"Host": "evil.example:8814"},
                ):
                    with self.subTest(headers=bad_headers):
                        forb_status, _ = self._req(
                            server.port,
                            "GET",
                            "/api/thought-rhymes?session_id=hermes%3Aanchor",
                            headers=bad_headers,
                        )
                        self.assertEqual(forb_status, 403)
            finally:
                server.httpd.shutdown()
                server.close()
                thread.join(timeout=5)
        finally:
            tmp.cleanup()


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
