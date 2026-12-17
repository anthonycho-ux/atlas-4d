#!/usr/bin/env python3
"""Record a sanitized 12-second Atlas 4D demo video & looping WebP from web/graph.json.

Serves web/ on a temporary loopback port (default 8819), intercepts /local-graph.json
with an in-memory sanitized spatial projection derived strictly from web/graph.json
(never reading local-graph.json), drives headless Chromium over CDP in static=1 mode
across 4 choreographed beats, and encodes MP4 + WebP via ffmpeg.
"""

from __future__ import annotations

import argparse
import base64
import functools
import hashlib
import http.server
import json
import math
import os
import queue
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
from pathlib import Path


ROOT = Path(__file__).resolve().parent
WEB_DIR = ROOT / "web"
PUBLIC_GRAPH_PATH = WEB_DIR / "graph.json"
OUT_IMAGES_DIR = ROOT / "docs" / "images"
DEFAULT_PORT = 8819
WIDTH = 1280
HEIGHT = 720
FPS = 12
TOTAL_FRAMES = 144  # 12.0s at 12 fps
MAX_ANIM_BYTES = 4_450_000

DEMO_TOPICS = [
    {
        "slug": "spatial-memory-field",
        "label": "Spatial Memory Field",
        "role": "Core Thesis",
        "tags": ["visual", "shader", "design", "memory"],
        "summary": "Sculpted amber strata and refracted glass marbles arranged by time depth.",
        "goal": "Map multi-agent session history into navigable 3D time strata.",
        "tension": "Flat chronological logs hide cross-week momentum.",
        "cliffhanger": "Balanced frosted rack opacity against Value-coded glass cores.",
        "next_move": "Tune near-field marbling swirl for close-up inspection.",
    },
    {
        "slug": "shader-refraction-lab",
        "label": "Refracted Glass Shader",
        "role": "Active Build",
        "tags": ["shader", "build", "render", "fix"],
        "summary": "View-aligned core refraction with studio MatCap LUT and 2-tone marbling.",
        "goal": "Ship zero-raymarch glass refraction at 60fps on integrated GPUs.",
        "tension": "Full transmission passes stalled frame pacing in survey view.",
        "cliffhanger": "Replaced multi-pass transmission with single-lookup MatCap refraction.",
        "next_move": "Verify Value vs Agent palette transitions under bloom.",
    },
    {
        "slug": "semantic-gps-layout",
        "label": "Semantic GPS Layout",
        "role": "Core Thesis",
        "tags": ["system", "architecture", "spec", "implement"],
        "summary": "Cluster coordinates and semantic neighbor tethers across agent lineages.",
        "goal": "Align session neighborhoods with smooth Semantic GPS camera flight.",
        "tension": "Cross-agent links spanned weeks without visual anchors.",
        "cliffhanger": "Anchored Core Memory pedestals along golden-angle cluster basins.",
        "next_move": "Test fly-to framing across upper and lower strata bands.",
    },
    {
        "slug": "session-story-arc",
        "label": "Session Story Arc",
        "role": "Active Build",
        "tags": ["ui", "story", "design", "build"],
        "summary": "Four-beat SVG Story Arc card with micro-chips and expandable technical metadata.",
        "goal": "Compress session recall into an instant visual-first memory card.",
        "tension": "Raw transcript dumps obscured why a past session mattered.",
        "cliffhanger": "Wired deterministic fast recap with Origin, Tension, Ending, and Next beats.",
        "next_move": "Inspect card contrast alongside the translucent right dock.",
    },
    {
        "slug": "wisdom-lens-rotation",
        "label": "Wisdom Lens Rotation",
        "role": "Exploration",
        "tags": ["persona", "narrative", "story", "visual"],
        "summary": "Curate thought blocks and rotate Breakthrough, Story, and Critical lenses.",
        "goal": "Illuminate cited 3D memory nodes directly from grounded synthesis text.",
        "tension": "Syntheses drifted when disconnected from verbatim source quotes.",
        "cliffhanger": "Added inline citation tokens linking Words directly to World nodes.",
        "next_move": "Compare Critical Distance output across multi-agent slices.",
    },
    {
        "slug": "multi-agent-telemetry",
        "label": "Multi-Agent Telemetry",
        "role": "Active Build",
        "tags": ["pipeline", "server", "api", "deploy"],
        "summary": "Read-only session indexing across Hermes, Devin, and Claude workspaces.",
        "goal": "Unify disparate local session stores behind a strict loopback boundary.",
        "tension": "Different agent logs encoded timestamps and parent edges inconsistently.",
        "cliffhanger": "Normalized read-only ingestion with deterministic edge linking.",
        "next_move": "Confirm live delta overlay stays lightweight during orbit.",
    },
    {
        "slug": "time-strata-indexing",
        "label": "Time Strata Indexing",
        "role": "Exploration",
        "tags": ["db", "sql", "schema", "refactor"],
        "summary": "Seven compressed temporal bands from this week down to older archive strata.",
        "goal": "Separate active signal threads from routine outer-rim floor sediment.",
        "tension": "Routine health checks crowded recent strata near the surface.",
        "cliffhanger": "Settled low-signal pings onto the warm rim sediment ring.",
        "next_move": "Audit band distribution across three months of activity.",
    },
    {
        "slug": "core-pedestal-physics",
        "label": "Core Pedestal Dynamics",
        "role": "Unresolved Knot",
        "tags": ["debug", "error", "timeout", "fix"],
        "summary": "Tapered amber-glass spires tracking Emerging, Peaking, and Cooling clusters.",
        "goal": "Surface cluster lifecycle state from member activity spans.",
        "tension": "Sharp cylinder seams caused harsh specular glare near the floor.",
        "cliffhanger": "Added closed-form SDF floor contact pools beneath major pedestals.",
        "next_move": "Verify pedestal glow attenuation when stepping inside.",
    },
    {
        "slug": "thought-rhyme-retrieval",
        "label": "Thought Rhyme Retrieval",
        "role": "Exploration",
        "tags": ["cli", "test", "implement", "system"],
        "summary": "Cross-month and cross-agent semantic matches surfacing prior breakthroughs.",
        "goal": "Connect current debugging knots with parallel solutions from earlier weeks.",
        "tension": "Same-day neighbors hid deeper cross-agent structural rhymes.",
        "cliffhanger": "Ranked candidates by cross-agent bridge bonus and temporal distance.",
        "next_move": "Preview top rhymes inside the Details dock.",
    },
    {
        "slug": "context-delta-stream",
        "label": "Context Delta Stream",
        "role": "Active Build",
        "tags": ["worker", "api", "build", "test"],
        "summary": "Two-speed loopback delta stream keeping spatial maps current without full rebuilds.",
        "goal": "Reflect fresh session turns in seconds via read-only delta polling.",
        "tension": "Full graph re-embedding blocked rapid context switches.",
        "cliffhanger": "Split fast delta updates from full background cluster synthesis.",
        "next_move": "Validate steady-state memory footprint over long studio runs.",
    },
]

DEMO_PERSONAS = [
    {
        "slug": "ben-hunt",
        "name": "Ben Hunt",
        "tagline": "Narrative structure, common knowledge, and critical distance",
        "description": "Narrative-Based Intelligence & common-knowledge framing",
    },
    {
        "slug": "vannevar-bush",
        "name": "Vannevar Bush",
        "tagline": "Associative trails across personal memory vaults",
        "description": "Memex associative trails and walkable cross-links",
    },
    {
        "slug": "edward-tufte",
        "name": "Edward Tufte",
        "tagline": "High-density visual clarity without decorative clutter",
        "description": "Information density, micro-plots, and visual restraint",
    },
]


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def chromium_binary() -> str:
    local = Path.home() / ".local" / "bin" / "chromium"
    if local.is_file() and os.access(local, os.X_OK):
        return str(local)
    found = shutil.which("chromium") or shutil.which("google-chrome")
    if found:
        return found
    raise FileNotFoundError("chromium binary not found")


def wait_json(url: str, timeout: float = 15.0):
    deadline = time.time() + timeout
    last_error = None
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    while time.time() < deadline:
        try:
            with opener.open(url, timeout=1.5) as response:
                return json.loads(response.read().decode("utf-8"))
        except Exception as exc:
            last_error = exc
            time.sleep(0.15)
    raise TimeoutError(f"timed out waiting for {url}: {last_error}")


def ease_in_out_cubic(t: float) -> float:
    t = max(0.0, min(1.0, t))
    if t < 0.5:
        return 4.0 * t * t * t
    return 1.0 - ((-2.0 * t + 2.0) ** 3) / 2.0


def lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def lerp_pose(p0: tuple[float, ...], p1: tuple[float, ...], t: float) -> tuple[float, ...]:
    e = ease_in_out_cubic(t)
    return tuple(lerp(a, b, e) for a, b in zip(p0, p1))


def recv_exact(sock: socket.socket, count: int) -> bytes:
    chunks = []
    remaining = count
    while remaining:
        chunk = sock.recv(remaining)
        if not chunk:
            raise ConnectionError("websocket closed")
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


class WebSocket:
    """Minimal stdlib RFC-6455 client for CDP."""

    def __init__(self, url: str, timeout: float = 20.0):
        parsed = urllib.parse.urlparse(url)
        self.host = parsed.hostname or "127.0.0.1"
        self.port = parsed.port or 80
        self.path = parsed.path + (("?" + parsed.query) if parsed.query else "")
        self.sock = socket.create_connection((self.host, self.port), timeout=timeout)
        self.sock.settimeout(timeout)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        request = (
            f"GET {self.path} HTTP/1.1\r\n"
            f"Host: {self.host}:{self.port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self.sock.sendall(request.encode("ascii"))
        response = b""
        while b"\r\n\r\n" not in response:
            response += self.sock.recv(4096)
        if b" 101" not in response.split(b"\r\n", 1)[0]:
            raise ConnectionError(response.decode("latin1", errors="replace"))

    def send_frame(self, opcode: int, payload: bytes):
        first = 0x80 | opcode
        length = len(payload)
        if length < 126:
            header = struct.pack("!BB", first, 0x80 | length)
        elif length < 65536:
            header = struct.pack("!BBH", first, 0x80 | 126, length)
        else:
            header = struct.pack("!BBQ", first, 0x80 | 127, length)
        mask = os.urandom(4)
        masked = bytes(byte ^ mask[i % 4] for i, byte in enumerate(payload))
        self.sock.sendall(header + mask + masked)

    def send_text(self, text: str):
        self.send_frame(1, text.encode("utf-8"))

    def recv_message(self) -> str:
        fragments = []
        while True:
            header = recv_exact(self.sock, 2)
            first, second = header
            final = bool(first & 0x80)
            opcode = first & 0x0F
            masked = bool(second & 0x80)
            length = second & 0x7F
            if length == 126:
                length = struct.unpack("!H", recv_exact(self.sock, 2))[0]
            elif length == 127:
                length = struct.unpack("!Q", recv_exact(self.sock, 8))[0]
            mask = recv_exact(self.sock, 4) if masked else None
            payload = recv_exact(self.sock, length) if length else b""
            if mask:
                payload = bytes(byte ^ mask[i % 4] for i, byte in enumerate(payload))
            if opcode == 9:
                self.send_frame(10, payload)
                continue
            if opcode == 8:
                raise ConnectionError("websocket close frame")
            if opcode in (0, 1):
                fragments.append(payload)
                if final:
                    return b"".join(fragments).decode("utf-8")

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


class PumpedCDP:
    """Thread-pumped CDP client that tracks runtime/console errors."""

    def __init__(self, websocket_url: str):
        self.ws = WebSocket(websocket_url, timeout=120.0)
        self.ws.sock.settimeout(None)
        self.next_id = 0
        self.pending: dict[int, dict] = {}
        self.events: queue.Queue = queue.Queue()
        self.lock = threading.Lock()
        self.alive = True
        self.reader = threading.Thread(target=self._pump, daemon=True)
        self.reader.start()

    def _pump(self):
        while self.alive:
            try:
                message = json.loads(self.ws.recv_message())
            except Exception:
                return
            if "id" in message:
                with self.lock:
                    self.pending[message["id"]] = message
            elif "method" in message:
                self.events.put(message)

    def command(self, method: str, params: dict | None = None, timeout: float = 30.0) -> dict:
        self.next_id += 1
        command_id = self.next_id
        self.ws.send_text(json.dumps({"id": command_id, "method": method, "params": params or {}}))
        deadline = time.time() + timeout
        while time.time() < deadline:
            with self.lock:
                if command_id in self.pending:
                    message = self.pending.pop(command_id)
                    if "error" in message:
                        raise RuntimeError(f"{method}: {message['error']}")
                    return message.get("result", {})
            time.sleep(0.01)
        raise TimeoutError(f"cdp command timed out: {method}")

    def evaluate(self, expression: str):
        result = self.command(
            "Runtime.evaluate",
            {"expression": expression, "returnByValue": True, "awaitPromise": True},
        )
        if "exceptionDetails" in result:
            raise RuntimeError(str(result["exceptionDetails"])[:400])
        return result.get("result", {}).get("value")

    def capture_png(self, path: Path):
        shot = self.command("Page.captureScreenshot", {"format": "png", "fromSurface": True})
        path.write_bytes(base64.b64decode(shot["data"]))

    def collect_errors(self) -> list[str]:
        errors = []
        while True:
            try:
                event = self.events.get_nowait()
            except queue.Empty:
                break
            method = event.get("method")
            if method == "Log.entryAdded":
                entry = event["params"]["entry"]
                if entry.get("level") == "error":
                    errors.append(f"log:{entry.get('text', '')[:200]}")
            elif method == "Runtime.exceptionThrown":
                detail = event["params"]["exceptionDetails"]
                errors.append(f"exception:{(detail.get('text') or '')[:200]}")
            elif method == "Runtime.consoleAPICalled" and event["params"]["type"] == "error":
                args = " ".join(
                    str(a.get("value", a.get("description", "")))[:120]
                    for a in event["params"]["args"]
                )
                errors.append(f"console.error:{args}")
        return errors

    def close(self):
        self.alive = False
        self.ws.close()


class DemoGraphBuilder:
    """Builds a strictly sanitized, spatially laid-out demo graph from web/graph.json."""

    def __init__(self, public_graph_path: Path):
        self.public_graph_path = public_graph_path
        self.graph: dict = {}
        self.nodes_by_id: dict[str, dict] = {}
        self.topic_by_cluster: dict[int, dict] = {}
        self.featured_node_id: str = ""
        self.citation_node_ids: list[str] = []

    @staticmethod
    def _unit_hash(text: str, salt: int = 0) -> float:
        digest = hashlib.sha256(f"{salt}:{text}".encode("utf-8")).digest()
        return int.from_bytes(digest[:8], "big") / float(1 << 64)

    def build(self) -> dict:
        raw = json.loads(self.public_graph_path.read_text(encoding="utf-8"))
        raw_nodes = raw.get("nodes", [])
        raw_edges = raw.get("edges", [])
        if not raw_nodes:
            raise RuntimeError("web/graph.json contains no nodes")

        max_end = max(float(n.get("end") or n.get("start") or 0.0) for n in raw_nodes)
        topic_count = len(DEMO_TOPICS)

        # Lay out cluster basins cleanly across the circular amphitheater (sx*1.2 within R=46).
        cluster_centers = []
        for idx in range(topic_count):
            ring_angle = idx * 2.399963229728653 + 0.55  # golden angle
            ring_radius = 11.0 + 17.5 * math.sqrt((idx + 0.7) / topic_count)
            cx = math.cos(ring_angle) * ring_radius
            cz = math.sin(ring_angle) * ring_radius
            cluster_centers.append((cx, cz))

        generic_projects = {"unknown", "other", "tmp", "scratch", "scratchpad", "work", "projects"}
        id_map: dict[str, str] = {}
        sanitized_nodes: list[dict] = []
        cluster_members: dict[int, list[dict]] = {i: [] for i in range(topic_count)}

        for idx, orig in enumerate(raw_nodes):
            orig_id = str(orig.get("id", idx))
            demo_id = f"demo-node-{idx:04d}"
            id_map[orig_id] = demo_id

            proj_raw = str(orig.get("project") or "").strip()
            if not proj_raw or proj_raw.lower() in generic_projects or len(proj_raw) <= 5:
                topic_key = orig_id
            else:
                # Split huge catch-all buckets evenly while preserving sub-group locality.
                bucket_sub = int(self._unit_hash(orig_id, 9) * 4)
                topic_key = f"{proj_raw}:{bucket_sub}"
            topic_idx = int(self._unit_hash(topic_key, 1) * topic_count) % topic_count
            topic = DEMO_TOPICS[topic_idx]
            cx, cz = cluster_centers[topic_idx]

            # Spiral around the cluster basin so marbles wrap pedestals organically.
            local_ang = self._unit_hash(orig_id, 2) * math.tau
            local_rad = 1.4 + math.pow(self._unit_hash(orig_id, 3), 0.72) * 6.4
            sx = cx + math.cos(local_ang) * local_rad
            sz = cz + math.sin(local_ang) * local_rad

            agent = str(orig.get("agent") or "hermes")
            if agent not in ("hermes", "devin", "claude"):
                agent = "hermes"

            start_ts = float(orig.get("start") or max_end)
            end_ts = float(orig.get("end") or start_ts)
            size_val = int(orig.get("size") or 12)
            source = str(orig.get("source") or "cli")
            if source not in ("discord", "devin-cli", "claude-code", "cli", "studio"):
                source = "cli"

            title = f"{topic['label']} · {agent} #{(idx % 97) + 1}"
            node = {
                "id": demo_id,
                "agent": agent,
                "title": title,
                "summary": topic["summary"],
                "project": topic["slug"],
                "start": start_ts,
                "end": end_ts,
                "size": size_val,
                "source": source,
                "live": False,
                "tags": list(topic["tags"]),
                "cluster_id": topic_idx,
                "sx": round(sx, 3),
                "sy": 0.0,
                "sz": round(sz, 3),
            }
            sanitized_nodes.append(node)
            self.nodes_by_id[demo_id] = node
            cluster_members[topic_idx].append(node)

        sanitized_edges: list[dict] = []
        seen_edges: set[tuple[str, str, str]] = set()
        for edge in raw_edges:
            a = id_map.get(str(edge.get("a")))
            b = id_map.get(str(edge.get("b")))
            if not a or not b or a == b:
                continue
            kind = str(edge.get("kind") or "same_project")
            if kind not in ("parent", "same_project", "semantic"):
                kind = "same_project"
            key = (a, b, kind)
            if key in seen_edges:
                continue
            seen_edges.add(key)
            sanitized_edges.append({"a": a, "b": b, "kind": kind, "weight": 0.78})

        clusters: list[dict] = []
        for idx, topic in enumerate(DEMO_TOPICS):
            members = cluster_members[idx]
            if not members:
                continue
            self.topic_by_cluster[idx] = topic
            agents_count: dict[str, int] = {}
            for m in members:
                agents_count[m["agent"]] = agents_count.get(m["agent"], 0) + 1
            starts = [m["start"] for m in members]
            ends = [m["end"] for m in members]
            cx, cz = cluster_centers[idx]
            sorted_members = sorted(members, key=lambda m: (m["size"], m["end"]), reverse=True)
            clusters.append({
                "id": f"idea:{idx}",
                "label": topic["label"],
                "role": topic["role"],
                "count": len(members),
                "agents": agents_count,
                "start": min(starts),
                "end": max(ends),
                "x": round(cx * 1.2, 3),
                "y": 0.0,
                "z": round(cz * 1.2, 3),
                "members": [m["id"] for m in sorted_members[:48]],
                "tether_members": [m["id"] for m in sorted_members[:12]],
                "bridges": [],
            })

        # Pick a prominent recent Joy Gold node on the cutaway-facing side (+x, +z) for Beat 2.
        cutaway_candidates = [
            n for n in sanitized_nodes
            if n["size"] >= 160
            and (max_end - n["start"]) / 86400.0 <= 21.0
            and (n["sx"] + n["sz"]) > 4.0
        ]
        if not cutaway_candidates:
            cutaway_candidates = sorted(sanitized_nodes, key=lambda n: (n["size"], n["end"]), reverse=True)
        cutaway_candidates.sort(key=lambda n: (n["sx"] + n["sz"], n["size"]), reverse=True)
        featured = cutaway_candidates[0]
        self.featured_node_id = featured["id"]

        # Pick 3 distinct citation nodes in the same/adjacent clusters for Words <-> World.
        nearby = [
            n for n in sanitized_nodes
            if n["id"] != self.featured_node_id and n["size"] >= 60 and (max_end - n["start"]) / 86400.0 <= 30.0
        ]
        nearby.sort(key=lambda n: (n["cluster_id"] == featured["cluster_id"], n["size"]), reverse=True)
        self.citation_node_ids = [self.featured_node_id] + [n["id"] for n in nearby[:3]]

        self.graph = {
            "generated_at": max_end,
            "stats": {
                "total": len(sanitized_nodes),
                "clusters": len(clusters),
                "edges": len(sanitized_edges),
            },
            "nodes": sanitized_nodes,
            "edges": sanitized_edges,
            "clusters": clusters,
        }
        return self.graph

    def recap_for(self, session_id: str) -> dict:
        node = self.nodes_by_id.get(session_id)
        topic = self.topic_by_cluster.get(int(node["cluster_id"])) if node else DEMO_TOPICS[0]
        if not topic:
            topic = DEMO_TOPICS[0]
        size_val = int(node["size"]) if node else 120
        return {
            "session_id": session_id,
            "mode": "fast",
            "title": node["title"] if node else topic["label"],
            "agent": node["agent"] if node else "claude",
            "age_days": 3,
            "turns": size_val,
            "narrative_state": "Peaking",
            "goal": topic["goal"],
            "plot": topic["goal"],
            "tension": topic["tension"],
            "cliffhanger": topic["cliffhanger"],
            "where_stopped": topic["cliffhanger"],
            "next_move": topic["next_move"],
            "value_hook": f"{topic['label']} — {topic['goal']}",
            "chips": {
                "outcome": topic["cliffhanger"][:38],
                "friction": "Shader budget",
                "next_action": topic["next_move"][:38],
            },
            "arc_beats": {
                "turns": size_val,
                "tension_count": 2,
                "ending": "resolved",
                "aftermath_count": 3,
                "narrative_state": "Peaking",
            },
            "open_or_blocked": [topic["next_move"]],
        }

    def thought_rhymes_for(self, session_id: str) -> dict:
        anchor = self.nodes_by_id.get(session_id)
        if not anchor:
            return {"rhymes": []}
        rhymes = []
        for cand in self.graph.get("nodes", []):
            if cand["id"] == session_id:
                continue
            if cand["agent"] == anchor["agent"]:
                continue
            gap_days = abs(anchor["end"] - cand["end"]) / 86400.0
            if gap_days < 7.0 or cand["size"] < 60:
                continue
            rhymes.append({
                "id": cand["id"],
                "title": cand["title"],
                "agent": cand["agent"],
                "project": cand["project"],
                "score": 0.89,
                "gap_days": int(round(gap_days)),
                "reason": "cross-agent structural rhyme",
            })
            if len(rhymes) >= 3:
                break
        return {"rhymes": rhymes}

    def curate_blocks(self, session_ids: list[str] | None = None) -> dict:
        picks = [sid for sid in (session_ids or self.citation_node_ids) if sid in self.nodes_by_id]
        for sid in self.citation_node_ids:
            if sid not in picks:
                picks.append(sid)
        picks = picks[:3]
        blocks = []
        for sid in picks:
            node = self.nodes_by_id[sid]
            topic = self.topic_by_cluster.get(int(node["cluster_id"]), DEMO_TOPICS[0])
            blocks.append({
                "title": topic["label"],
                "thought": topic["goal"],
                "feeling": "Focused momentum",
                "quote": topic["cliffhanger"],
                "source_session_id": sid,
                "source_title": node["title"],
            })
        return {
            "blocks": blocks,
            "session_ids": picks,
            "personas": DEMO_PERSONAS,
            "lane": {"name": "demo", "model": "sanitized-fixture"},
        }

    def reframe_output(self, mode: str, blocks: list[dict]) -> dict:
        cited_blocks = blocks[:3] if blocks else self.curate_blocks()["blocks"]
        cites = [
            f'[cite: {b["source_session_id"]} :: "{b["quote"]}"]'
            for b in cited_blocks
            if b.get("source_session_id")
        ]
        cite_str = " ".join(cites)
        text = (
            f"### Spatial Memory Synthesis ({mode.title()})\n\n"
            f"Grouping sessions by time depth and value separates durable breakthroughs from routine outer-rim sediment {cite_str}.\n\n"
            "- **Shared structure:** View-aligned glass refraction preserves depth cues without GPU raymarch stalls.\n"
            "- **Next question:** Which older cluster still carries unresolved structural tension?"
        )
        return {mode: text, "output": text}


class SanitizedDemoHandler(http.server.SimpleHTTPRequestHandler):
    """Serves web/ assets while intercepting /local-graph.json and /api/* strictly in memory."""

    def __init__(self, *args, directory=None, builder: DemoGraphBuilder, stop_event: threading.Event, **kwargs):
        self.builder = builder
        self.stop_event = stop_event
        super().__init__(*args, directory=directory, **kwargs)

    def log_message(self, _format, *_args):
        return

    def _send_json(self, payload: dict, status: int = 200):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            return {}

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        if path == "/favicon.ico":
            self.send_response(204)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if path == "/local-graph.json":
            self._send_json(self.builder.graph)
            return
        if path == "/api/away-brief":
            self._send_json({"gap_hours": 0, "gap_detected": False, "auto_active": False, "threads": []})
            return
        if path == "/api/favorite-problems":
            self._send_json({"questions": [], "min_recommended": 5, "max_count": 12})
            return
        if path == "/api/syntheses":
            self._send_json({"syntheses": []})
            return
        if path == "/api/shelves":
            self._send_json({"shelves": []})
            return
        if path == "/api/personas":
            self._send_json({"personas": DEMO_PERSONAS})
            return
        if path == "/api/thought-rhymes":
            qs = urllib.parse.parse_qs(parsed.query)
            sid = (qs.get("session_id") or [""])[0]
            self._send_json(self.builder.thought_rhymes_for(sid))
            return
        if path == "/api/live-delta":
            self._send_json({"sessions": [], "generated_at": self.builder.graph.get("generated_at", 0)})
            return
        if path == "/api/live-stream":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            try:
                self.wfile.write(b"retry: 60000\nevent: ping\ndata: {}\n\n")
                self.wfile.flush()
                self.stop_event.wait(timeout=600.0)
            except OSError:
                pass
            return
        super().do_GET()

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        body = self._read_json_body()
        if path == "/api/refresh-session":
            sid = str(body.get("session_id") or "")
            self._send_json(self.builder.recap_for(sid))
            return
        if path == "/api/curate":
            sids = body.get("session_ids") if isinstance(body.get("session_ids"), list) else None
            self._send_json(self.builder.curate_blocks(sids))
            return
        if path == "/api/reframe":
            mode = str(body.get("mode") or "breakthrough")
            blocks = body.get("blocks") if isinstance(body.get("blocks"), list) else []
            self._send_json(self.builder.reframe_output(mode, blocks))
            return
        self._send_json({"error": "unsupported demo endpoint"}, status=404)


class SanitizedDemoServer:
    """Lifecycle wrapper around the loopback HTTP server."""

    def __init__(self, web_dir: Path, builder: DemoGraphBuilder, port: int = DEFAULT_PORT):
        self.web_dir = web_dir
        self.builder = builder
        self.port = port
        self.stop_event = threading.Event()
        self.server: http.server.ThreadingHTTPServer | None = None
        self.thread: threading.Thread | None = None

    def start(self) -> int:
        handler = functools.partial(
            SanitizedDemoHandler,
            directory=str(self.web_dir),
            builder=self.builder,
            stop_event=self.stop_event,
        )
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", self.port), handler)
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        return self.server.server_address[1]

    def stop(self):
        self.stop_event.set()
        if self.server:
            self.server.shutdown()
            self.server.server_close()


class DemoRecorder:
    """Drives headless Chromium over CDP across 4 beats and encodes MP4 + WebP."""

    def __init__(self, port: int, out_dir: Path, keep_frames: bool = False):
        self.port = port
        self.out_dir = out_dir
        self.keep_frames = keep_frames
        self.builder = DemoGraphBuilder(PUBLIC_GRAPH_PATH)

    def _launch_browser(self, url: str, log_path: Path):
        chromium = chromium_binary()
        debug_port = free_port()
        profile = tempfile.TemporaryDirectory(prefix="atlas-demo-chrome-", ignore_cleanup_errors=True)
        log_path.parent.mkdir(parents=True, exist_ok=True)
        log_file = open(log_path, "wb")
        cmd = [
            chromium,
            "--headless",
            "--no-sandbox",
            "--disable-dev-shm-usage",
            "--enable-webgl",
            "--enable-unsafe-swiftshader",
            f"--remote-debugging-port={debug_port}",
            f"--user-data-dir={profile.name}",
            f"--window-size={WIDTH},{HEIGHT}",
            "--hide-scrollbars",
            url,
        ]
        proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=log_file)
        try:
            targets = wait_json(f"http://127.0.0.1:{debug_port}/json/list", timeout=15.0)
        except Exception:
            proc.terminate()
            profile.cleanup()
            log_file.close()
            raise
        page = next((t for t in targets if t.get("type") == "page"), targets[0])
        return proc, profile, log_file, page["webSocketDebuggerUrl"]

    @staticmethod
    def _wait_ready(cdp: PumpedCDP, timeout: float = 30.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            ready = cdp.evaluate(
                "Boolean(window.atlasStrata && window.atlasStrata.total > 0 "
                "&& document.body && document.body.dataset.studioReady === '1' "
                "&& window.__strataCam && window.__strataControls && window.__strataLook)"
            )
            if ready:
                return
            time.sleep(0.2)
        raise TimeoutError("strata page did not become ready with populated graph")

    @staticmethod
    def _get_pose(cdp: PumpedCDP) -> tuple[float, ...]:
        pose = cdp.evaluate(
            "(() => {"
            "const p = window.__strataCam.position;"
            "const t = window.__strataControls.getTarget(new p.constructor(), false);"
            "return [p.x, p.y, p.z, t.x, t.y, t.z];"
            "})()"
        )
        return tuple(float(v) for v in pose)

    @staticmethod
    def _set_pose(cdp: PumpedCDP, pose: tuple[float, ...]):
        px, py, pz, tx, ty, tz = pose
        cdp.evaluate(f"window.__strataLook({px:.4f}, {py:.4f}, {pz:.4f}, {tx:.4f}, {ty:.4f}, {tz:.4f})")
        time.sleep(0.025)

    @staticmethod
    def _survey_pose(theta: float, y: float = 62.0, radius: float = 92.0, target_y: float = 18.0) -> tuple[float, ...]:
        return (
            math.sin(theta) * radius,
            y,
            math.cos(theta) * radius,
            0.0,
            target_y,
            0.0,
        )

    def _encode_ffmpeg(self, frames_dir: Path) -> tuple[Path, Path]:
        self.out_dir.mkdir(parents=True, exist_ok=True)
        mp4_path = self.out_dir / "atlas-4d-demo.mp4"
        webp_path = self.out_dir / "atlas-4d-demo.webp"
        pattern = str(frames_dir / "frame_%04d.png")

        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-framerate",
                str(FPS),
                "-i",
                pattern,
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-preset",
                "slow",
                "-crf",
                "22",
                "-movflags",
                "+faststart",
                "-vf",
                f"scale={WIDTH}:{HEIGHT}",
                str(mp4_path),
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )

        # Encode animated WebP strictly under 4.5 MB for GitHub README playback.
        for w, h, quality in (
            (WIDTH, HEIGHT, 55),
            (WIDTH, HEIGHT, 40),
            (1024, 576, 42),
            (960, 540, 45),
            (960, 540, 35),
        ):
            subprocess.run(
                [
                    "ffmpeg",
                    "-y",
                    "-framerate",
                    str(FPS),
                    "-i",
                    pattern,
                    "-c:v",
                    "libwebp",
                    "-loop",
                    "0",
                    "-q:v",
                    str(quality),
                    "-compression_level",
                    "6",
                    "-vf",
                    f"scale={w}:{h}",
                    str(webp_path),
                ],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            if webp_path.stat().st_size <= MAX_ANIM_BYTES:
                return mp4_path, webp_path
        return mp4_path, webp_path

    def _run_session(self, url: str, log_path: Path, callback) -> list[str]:
        browser = None
        profile = None
        log_file = None
        cdp = None
        try:
            browser, profile, log_file, ws_url = self._launch_browser(url, log_path)
            cdp = PumpedCDP(ws_url)
            cdp.command("Runtime.enable")
            cdp.command("Log.enable")
            cdp.command("Page.enable")
            self._wait_ready(cdp)
            time.sleep(0.5)
            callback(cdp)
            return cdp.collect_errors()
        finally:
            if cdp:
                cdp.close()
            if browser and browser.poll() is None:
                browser.terminate()
                try:
                    browser.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    browser.kill()
            if profile:
                try:
                    profile.cleanup()
                except OSError:
                    pass
            if log_file:
                log_file.close()

    def run(self) -> dict:
        self.builder.build()
        server = SanitizedDemoServer(WEB_DIR, self.builder, port=self.port)
        actual_port = server.start()

        frames_parent = Path(tempfile.mkdtemp(prefix="atlas-demo-frames-"))
        log_path = ROOT / "out" / ".tmp" / "demo-chromium.log"
        url = f"http://127.0.0.1:{actual_port}/strata.html?static=1"
        all_errors: list[str] = []

        try:
            frame_idx = 0

            def snap(cdp: PumpedCDP, pose: tuple[float, ...]):
                nonlocal frame_idx
                self._set_pose(cdp, pose)
                cdp.capture_png(frames_parent / f"frame_{frame_idx:04d}.png")
                frame_idx += 1
                if frame_idx % 12 == 0:
                    print(f"captured {frame_idx}/{TOTAL_FRAMES} frames", flush=True)

            base_theta = math.pi / 4.0
            start_pose = self._survey_pose(base_theta - 0.14, y=62.0, radius=92.0, target_y=18.0)
            orbit_end_pose = self._survey_pose(base_theta + 0.34, y=50.0, radius=84.0, target_y=17.0)
            featured_title = self.builder.nodes_by_id[self.builder.featured_node_id]["title"]

            def select_and_step_inside(cdp: PumpedCDP):
                cdp.evaluate(
                    f"""(() => {{
                        const input = document.getElementById('studio-search');
                        input.value = {json.dumps(featured_title)};
                        input.dispatchEvent(new Event('input', {{ bubbles: true }}));
                        const items = [...document.querySelectorAll('#studio-results .studio-search-item')];
                        const targetItem = items.find((el) => el.querySelector('.kind')?.textContent === 'session') || items[0];
                        if (targetItem) targetItem.click();
                        input.value = '';
                        const stepBtn = document.getElementById('cmd-perspective');
                        if (stepBtn && !stepBtn.disabled) stepBtn.click();
                    }})()"""
                )
                time.sleep(0.6)

            state: dict[str, tuple[float, ...]] = {}

            def run_wisdom_setup(cdp: PumpedCDP):
                cdp.evaluate(
                    "(() => {"
                    "document.getElementById('cmd-wisdom').click();"
                    "const curate = document.getElementById('wisdom-curate');"
                    "if (curate) curate.click();"
                    "})()"
                )
                time.sleep(0.45)
                cdp.evaluate(
                    "(() => {"
                    "const reframe = document.getElementById('wisdom-reframe');"
                    "if (reframe && !reframe.disabled) reframe.click();"
                    "})()"
                )
                time.sleep(0.45)

            # Beat 1a (0..20, 21 frames): Survey orbit first half.
            def beat_1a(cdp: PumpedCDP):
                for i in range(21):
                    t = ease_in_out_cubic(i / 41.0)
                    th = lerp(base_theta - 0.14, base_theta + 0.34, t)
                    rad = lerp(92.0, 84.0, t)
                    pose = self._survey_pose(th, y=lerp(62.0, 50.0, t), radius=rad, target_y=lerp(18.0, 17.0, t))
                    snap(cdp, pose)

            # Beat 1b (21..41, 21 frames): Survey orbit second half.
            def beat_1b(cdp: PumpedCDP):
                for i in range(21, 42):
                    t = ease_in_out_cubic(i / 41.0)
                    th = lerp(base_theta - 0.14, base_theta + 0.34, t)
                    rad = lerp(92.0, 84.0, t)
                    pose = self._survey_pose(th, y=lerp(62.0, 50.0, t), radius=rad, target_y=lerp(18.0, 17.0, t))
                    snap(cdp, pose)

            # Beat 2a (42..63, 22 frames): Focus featured node (Details + Story Arc) and fly inside.
            def beat_2a(cdp: PumpedCDP):
                select_and_step_inside(cdp)
                inside_pose = self._get_pose(cdp)
                inside_pan_pose = (
                    inside_pose[0] + 3.5,
                    max(inside_pose[1] - 0.8, 6.0),
                    inside_pose[2] - 3.0,
                    inside_pose[3] - 2.0,
                    inside_pose[4] + 0.4,
                    inside_pose[5] + 1.5,
                )
                state["inside_pose"] = inside_pose
                state["inside_pan_pose"] = inside_pan_pose
                for i in range(22):
                    snap(cdp, lerp_pose(orbit_end_pose, inside_pose, i / 21.0))

            # Beat 2b (64..83, 20 frames): Pan smoothly inside the amber strata chamber.
            def beat_2b(cdp: PumpedCDP):
                select_and_step_inside(cdp)
                inside_pose = state["inside_pose"]
                inside_pan_pose = state["inside_pan_pose"]
                for i in range(20):
                    snap(cdp, lerp_pose(inside_pose, inside_pan_pose, i / 19.0))

            # Beat 3a (84..103, 20 frames): Open Layers rail, toggle Value -> Agent.
            def beat_3a(cdp: PumpedCDP):
                select_and_step_inside(cdp)
                inside_pan_pose = state["inside_pan_pose"]
                cdp.evaluate("document.getElementById('rail-toggle').click()")
                time.sleep(0.45)
                layers_pan_end = (
                    inside_pan_pose[0] + 1.5,
                    inside_pan_pose[1],
                    inside_pan_pose[2] - 1.5,
                    inside_pan_pose[3],
                    inside_pan_pose[4],
                    inside_pan_pose[5],
                )
                state["layers_pan_end"] = layers_pan_end
                for i in range(8):
                    snap(cdp, lerp_pose(inside_pan_pose, layers_pan_end, i / 7.0))

                cdp.evaluate(
                    "(() => {"
                    "const btn = [...document.querySelectorAll('.color-seg-btn')].find((b) => b.textContent.trim() === 'Agent');"
                    "if (btn) btn.click();"
                    "})()"
                )
                time.sleep(0.2)
                agent_pose_end = (
                    layers_pan_end[0] + 2.2,
                    layers_pan_end[1] + 0.8,
                    layers_pan_end[2] - 2.2,
                    layers_pan_end[3],
                    layers_pan_end[4],
                    layers_pan_end[5],
                )
                state["agent_pose_end"] = agent_pose_end
                for i in range(12):
                    snap(cdp, lerp_pose(layers_pan_end, agent_pose_end, i / 11.0))

            # Beat 3b (104..115, 12 frames): Value restored, open Wisdom dock, curate & rotate lens.
            def beat_3b(cdp: PumpedCDP):
                select_and_step_inside(cdp)
                cdp.evaluate("document.getElementById('rail-toggle').click()")
                time.sleep(0.3)
                run_wisdom_setup(cdp)
                agent_pose_end = state["agent_pose_end"]
                wisdom_pose_end = (
                    agent_pose_end[0] + 2.0,
                    agent_pose_end[1] + 1.5,
                    agent_pose_end[2] - 1.0,
                    agent_pose_end[3],
                    agent_pose_end[4],
                    agent_pose_end[5],
                )
                state["wisdom_pose_end"] = wisdom_pose_end
                for i in range(12):
                    snap(cdp, lerp_pose(agent_pose_end, wisdom_pose_end, i / 11.0))

            # Beat 4a (116..129, 14 frames): Pull back toward Survey pose (first half).
            def beat_4a(cdp: PumpedCDP):
                wisdom_pose_end = state["wisdom_pose_end"]
                for i in range(14):
                    snap(cdp, lerp_pose(wisdom_pose_end, start_pose, i / 23.0))

            # Beat 4b (130..143, 14 frames): Finish pull-back to start_pose + 4-frame loop hold.
            def beat_4b(cdp: PumpedCDP):
                wisdom_pose_end = state["wisdom_pose_end"]
                for i in range(14, 24):
                    snap(cdp, lerp_pose(wisdom_pose_end, start_pose, i / 23.0))
                for _ in range(4):
                    snap(cdp, start_pose)

            for beat_fn in (beat_1a, beat_1b, beat_2a, beat_2b, beat_3a, beat_3b, beat_4a, beat_4b):
                all_errors.extend(self._run_session(url, log_path, beat_fn))

            mp4_path, webp_path = self._encode_ffmpeg(frames_parent)

            return {
                "frames": frame_idx,
                "fps": FPS,
                "duration_seconds": round(frame_idx / FPS, 2),
                "mp4": str(mp4_path),
                "mp4_bytes": mp4_path.stat().st_size,
                "webp": str(webp_path),
                "webp_bytes": webp_path.stat().st_size,
                "frames_dir": str(frames_parent) if self.keep_frames else None,
                "errors": all_errors,
                "total_nodes": len(self.builder.graph.get("nodes", [])),
            }
        finally:
            server.stop()
            if not self.keep_frames:
                shutil.rmtree(frames_parent, ignore_errors=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="Record sanitized Atlas 4D demo video & WebP.")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="Loopback HTTP port (default: 8819)")
    parser.add_argument("--keep-frames", action="store_true", help="Keep captured PNG frames for inspection")
    args = parser.parse_args()

    if args.port == 8814:
        raise ValueError("Refusing to bind reserved live studio port 8814")

    recorder = DemoRecorder(port=args.port, out_dir=OUT_IMAGES_DIR, keep_frames=args.keep_frames)
    result = recorder.run()
    print(json.dumps(result, indent=2))
    return 0 if not result["errors"] else 1


if __name__ == "__main__":
    sys.exit(main())
