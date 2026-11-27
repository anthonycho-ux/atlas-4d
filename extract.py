#!/usr/bin/env python3
"""Extract privacy-reduced session metadata from local agent stores into web/graph.json."""

import json
import math
import os
import re
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent
OUT = ROOT / "web" / "graph.json"
HERMES_DB = "/home/acho/.hermes/state.db"
DEVIN_DB = "/home/acho/.local/share/devin/cli/sessions.db"
CLAUDE_ROOT = Path("/home/acho/.claude/projects")
MAX_EDGE_FILE_BYTES = 5 * 1024 * 1024
MAX_EDGES = 12000

EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
URL_RE = re.compile(r"\b(?:https?|ftp)://[^\s<>'\"]+", re.IGNORECASE)
ASSIGNMENT_SECRET_RE = re.compile(
    r"(?i)\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd|authorization)\b\s*[:=]\s*[^\s,;]+"
)
BEARER_RE = re.compile(r"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{8,}")
KNOWN_TOKEN_RE = re.compile(
    r"\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|xox[a-z]-[A-Za-z0-9-]{8,}|ghp_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{20,})"
)
LONG_SECRETISH_RE = re.compile(r"\b[A-Za-z0-9+/=_-]{40,}\b")
CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
WHITESPACE_RE = re.compile(r"\s+")


def redact_text(value, fallback="untitled session"):
    if value is None:
        return fallback
    text = str(value)
    text = URL_RE.sub("[url]", text)
    text = EMAIL_RE.sub("[email]", text)
    text = BEARER_RE.sub("[token]", text)
    text = ASSIGNMENT_SECRET_RE.sub("[redacted-secret]", text)
    text = KNOWN_TOKEN_RE.sub("[token]", text)
    text = LONG_SECRETISH_RE.sub("[redacted]", text)
    text = CONTROL_RE.sub(" ", text)
    text = WHITESPACE_RE.sub(" ", text).strip()
    if len(text) > 80:
        text = text[:77].rstrip() + "..."
    return text or fallback


def finite_time(value):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(number) or number <= 0:
        return None
    return number


def basename_project(path_value):
    if not path_value:
        return "unknown"
    text = str(path_value).strip()
    if not text:
        return "unknown"
    base = os.path.basename(text.rstrip(os.sep))
    return base or "unknown"


def connect_readonly(path):
    return sqlite3.connect(f"file:{path}?mode=ro", uri=True)


def load_hermes():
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
        ids = {row[0] for row in rows}
        key_to_id = {
            session_key: session_id
            for session_key, session_id in con.execute(
                "SELECT session_key, id FROM sessions WHERE session_key IS NOT NULL"
            )
        }
        for (
            session_id,
            source,
            parent_id,
            started_at,
            ended_at,
            message_count,
            tool_call_count,
            title,
            cwd,
            git_repo_root,
            last_activity_at,
        ) in rows:
            start = finite_time(started_at)
            if start is None:
                continue
            end = finite_time(ended_at) or finite_time(last_activity_at) or start
            if end < start:
                end = start
            size = int(message_count or 0) + int(tool_call_count or 0)
            nodes.append(
                {
                    "id": f"hermes:{session_id}",
                    "agent": "hermes",
                    "title": redact_text(title, "untitled hermes session"),
                    "project": basename_project(git_repo_root or cwd),
                    "start": round(start, 3),
                    "end": round(end, 3),
                    "size": size,
                    "source": source or "unknown",
                    "_raw_project": basename_project(git_repo_root or cwd),
                    "_raw_id": session_id,
                }
            )
            if parent_id in ids and parent_id != session_id:
                parent_links.append((session_id, parent_id))

        # Hermes async delegations record the delegating session in two historical
        # forms. Current rows usually make origin_session a session_key and
        # parent_session_id the same concrete session; older rows may use a raw id.
        # A delegation edge is emitted only when two distinct concrete sessions can
        # be resolved without reading delegation payloads or message content.
        for origin_session, origin_session_id, parent_session_id in con.execute(
            "SELECT origin_session, origin_session_id, parent_session_id FROM async_delegations"
        ):
            origin_id = None
            if origin_session_id in ids:
                origin_id = origin_session_id
            elif origin_session in ids:
                origin_id = origin_session
            elif origin_session in key_to_id:
                origin_id = key_to_id[origin_session]
            child_id = parent_session_id if parent_session_id in ids else None
            if origin_id and child_id and origin_id != child_id:
                delegation_links.append((child_id, origin_id))
    finally:
        con.close()
    return nodes, parent_links, delegation_links


def load_devin():
    nodes = []
    con = connect_readonly(DEVIN_DB)
    try:
        counts = dict(
            con.execute("SELECT session_id, COUNT(*) FROM message_nodes GROUP BY session_id")
        )
        rows = list(
            con.execute(
                "SELECT id, working_directory, created_at, last_activity_at, title FROM sessions"
            )
        )
        for session_id, working_directory, created_at, last_activity_at, title in rows:
            start = finite_time(created_at)
            if start is None:
                continue
            end = finite_time(last_activity_at) or start
            if end < start:
                end = start
            nodes.append(
                {
                    "id": f"devin:{session_id}",
                    "agent": "devin",
                    "title": redact_text(title, "untitled devin session"),
                    "project": basename_project(working_directory),
                    "start": round(start, 3),
                    "end": round(end, 3),
                    "size": int(counts.get(session_id, 0)),
                    "source": "devin-cli",
                    "_raw_project": basename_project(working_directory),
                    "_raw_id": session_id,
                }
            )
    finally:
        con.close()
    return nodes


def parse_iso_timestamp(value):
    if not isinstance(value, str) or not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def user_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict) and item.get("type") == "text" and isinstance(item.get("text"), str):
                parts.append(item["text"])
        return "\n".join(parts)
    return ""


def normalize_project_tokens(encoded):
    raw_tokens = encoded.lstrip("-").split("-")
    tokens = []
    index = 0
    while index < len(raw_tokens):
        token = raw_tokens[index]
        if token:
            tokens.append(token)
        elif index + 1 < len(raw_tokens) and raw_tokens[index + 1]:
            # Claude path encoding commonly uses a doubled dash where a hidden
            # path component began with a dot.
            tokens.append("." + raw_tokens[index + 1])
            index += 1
        index += 1
    return tokens


def decode_claude_project_path(dirname):
    if dirname == "-":
        return "/"
    tokens = normalize_project_tokens(dirname)
    if not tokens:
        return "unknown"

    resolved = []
    current = os.sep
    index = 0
    while index < len(tokens):
        found = None
        found_end = index
        for end in range(len(tokens), index, -1):
            candidate = "-".join(tokens[index:end])
            if candidate and os.path.isdir(os.path.join(current, candidate)):
                found = candidate
                found_end = end
                break
        if found is None:
            break
        resolved.append(found)
        current = os.path.join(current, found)
        index = found_end

    if index == len(tokens) and resolved:
        return os.sep + os.path.join(*resolved)

    # Deleted/worktree paths cannot be resolved against the live filesystem.
    # Claude's encoding is intrinsically ambiguous (both '/' and '-' become '-'),
    # so retain the final token as a stable approximate basename.
    return os.sep + os.path.join(*(resolved + tokens[index:])) if resolved else "/" + "/".join(tokens)


def load_claude():
    nodes = []
    if not CLAUDE_ROOT.is_dir():
        return nodes
    for dirpath, _dirnames, filenames in os.walk(CLAUDE_ROOT):
        for filename in filenames:
            if not filename.endswith(".jsonl"):
                continue
            path = Path(dirpath) / filename
            rel = path.relative_to(CLAUDE_ROOT).as_posix()
            project_dir = rel.split("/", 1)[0]
            try:
                stat = path.stat()
                mtime = float(stat.st_mtime)
            except OSError:
                continue

            line_count = 0
            first_ts = None
            last_ts = None
            summary_title = None
            generated_title = None
            first_user = None
            try:
                with path.open("r", encoding="utf-8", errors="replace") as handle:
                    for line in handle:
                        line_count += 1
                        try:
                            obj = json.loads(line)
                        except json.JSONDecodeError:
                            continue
                        ts = parse_iso_timestamp(obj.get("timestamp"))
                        if ts is not None:
                            if first_ts is None:
                                first_ts = ts
                            last_ts = ts
                        if summary_title is None and obj.get("type") == "summary" and obj.get("summary"):
                            summary_title = str(obj.get("summary"))
                        if generated_title is None:
                            if obj.get("aiTitle"):
                                generated_title = str(obj.get("aiTitle"))
                            elif obj.get("customTitle"):
                                generated_title = str(obj.get("customTitle"))
                        if first_user is None and obj.get("type") == "user":
                            message = obj.get("message")
                            if isinstance(message, dict):
                                text = user_text(message.get("content"))
                                if text.strip():
                                    first_user = text
            except OSError:
                continue

            start = first_ts if first_ts is not None else mtime
            end = last_ts if last_ts is not None else mtime
            if end < start:
                end = start
            decoded_path = decode_claude_project_path(project_dir)
            title = summary_title or generated_title or first_user
            nodes.append(
                {
                    "id": f"claude:{rel}",
                    "agent": "claude",
                    "title": redact_text(title, "untitled claude session"),
                    "project": basename_project(decoded_path),
                    "start": round(start, 3),
                    "end": round(end, 3),
                    "size": line_count,
                    "source": "claude-jsonl",
                    "_raw_project": basename_project(decoded_path),
                    "_raw_id": rel,
                }
            )
    return nodes


def edge_key(a, b, kind):
    return (a, b, kind)


def build_edges(nodes, parent_links, delegation_links):
    by_raw_id = {node["_raw_id"]: node["id"] for node in nodes if node["agent"] == "hermes"}
    edges = []
    seen = set()

    def add(raw_a, raw_b, kind):
        a = by_raw_id.get(raw_a)
        b = by_raw_id.get(raw_b)
        if not a or not b or a == b:
            return
        key = edge_key(a, b, kind)
        if key in seen:
            return
        seen.add(key)
        edges.append({"a": a, "b": b, "kind": kind})

    for child, parent in parent_links:
        add(child, parent, "parent")
    for child, origin in delegation_links:
        add(child, origin, "delegation")

    by_project = {}
    for node in nodes:
        by_project.setdefault(node["_raw_project"], []).append(node)
    same_project = []
    for project_nodes in by_project.values():
        ordered = sorted(project_nodes, key=lambda n: (n["start"], n["id"]))
        for previous, current in zip(ordered, ordered[1:]):
            if 0 <= current["start"] - previous["start"] <= 24 * 60 * 60:
                a, b = previous["id"], current["id"]
                key = edge_key(a, b, "same_project")
                if key not in seen:
                    seen.add(key)
                    same_project.append({"a": a, "b": b, "kind": "same_project"})

    fixed_count = len(edges)
    available = max(0, MAX_EDGES - fixed_count)
    edges.extend(same_project[:available])
    return edges, len(same_project)


def write_graph(nodes, edges):
    # Group long-tail projects after edge construction so unrelated projects that
    # share the display label "other" do not create false same-project edges.
    counts = {}
    for node in nodes:
        counts[node["_raw_project"]] = counts.get(node["_raw_project"], 0) + 1
    public_nodes = []
    for node in sorted(nodes, key=lambda n: (n["start"], n["id"])):
        project = node["_raw_project"]
        if counts.get(project, 0) < 3:
            project = "other"
        public_nodes.append(
            {
                "id": node["id"],
                "agent": node["agent"],
                "title": node["title"],
                "project": project,
                "start": node["start"],
                "end": node["end"],
                "size": node["size"],
                "source": node["source"],
            }
        )

    graph = {"nodes": public_nodes, "edges": edges}
    encoded = json.dumps(graph, ensure_ascii=False, separators=(",", ":"))
    while len(encoded.encode("utf-8")) >= MAX_EDGE_FILE_BYTES and any(
        edge["kind"] == "same_project" for edge in graph["edges"]
    ):
        retained = [edge for edge in graph["edges"] if edge["kind"] != "same_project"]
        same = [edge for edge in graph["edges"] if edge["kind"] == "same_project"]
        graph["edges"] = retained + same[: max(0, len(same) // 2)]
        encoded = json.dumps(graph, ensure_ascii=False, separators=(",", ":"))
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(encoded + "\n", encoding="utf-8")
    return len(encoded.encode("utf-8"))


def main():
    hermes_nodes, parent_links, delegation_links = load_hermes()
    devin_nodes = load_devin()
    claude_nodes = load_claude()
    nodes = hermes_nodes + devin_nodes + claude_nodes
    edges, same_project_total = build_edges(nodes, parent_links, delegation_links)
    byte_count = write_graph(nodes, edges)
    edge_counts = {}
    for edge in edges:
        edge_counts[edge["kind"]] = edge_counts.get(edge["kind"], 0) + 1
    print(f"nodes total={len(nodes)} hermes={len(hermes_nodes)} devin={len(devin_nodes)} claude={len(claude_nodes)}")
    print(
        "edges total={total} parent={parent} delegation={delegation} same_project={same} same_project_before_cap={same_total}".format(
            total=len(edges),
            parent=edge_counts.get("parent", 0),
            delegation=edge_counts.get("delegation", 0),
            same=edge_counts.get("same_project", 0),
            same_total=same_project_total,
        )
    )
    print(f"graph_bytes={byte_count} path={OUT}")
    if byte_count >= MAX_EDGE_FILE_BYTES:
        print("graph.json exceeds 5 MB cap", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
