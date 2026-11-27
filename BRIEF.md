# Brief for Devin: build Atlas 4D

Read /home/acho/.hermes/plans/atlas-4d.md first. Its 6 success criteria are your acceptance tests. Work only inside /home/acho/Work/atlas-4d (run `git init` first; it must be its own git root). Do not edit ~/Work/atlas, ~/.config/magpie, ~/kni or any data store.

## Data sources (open READ-ONLY, sqlite URI `file:<path>?mode=ro`)
- Hermes: /home/acho/.hermes/state.db (665 MB, live; never write, never VACUUM). Table `sessions`: id, source, model, parent_session_id, started_at, ended_at (unix seconds), message_count, tool_call_count, title, cwd, git_repo_root, last_activity_at, archived, hidden. Table `async_delegations` may link parent and child sessions: inspect its columns. Do not read `messages.content` except in the privacy test.
- Devin: /home/acho/.local/share/devin/cli/sessions.db. Table `sessions`: id, working_directory, model, created_at, last_activity_at, title. `message_nodes(session_id, ...)` for counts only (COUNT GROUP BY session_id).
- Claude Code: /home/acho/.claude/projects/<project-dir>/<session>.jsonl (826 files). Use file mtime and the first/last `timestamp` field for start/end, line count for size, the project dir name (decode `-home-acho-foo` back to a path) for project. Title: the `summary` record if present, else first user message truncated to 60 chars run through the redaction below.

## Build
1. `extract.py` -> `web/graph.json`. Node: {id, agent: hermes|devin|claude, title<=80, project, start, end, size, source}. Edge: {a, b, kind: parent|delegation|same_project}. same_project = consecutive sessions in one project within 24h (cap edges so the file stays < 5 MB). Project label = basename of git_repo_root or cwd; group long-tail projects (< 3 sessions) as "other". Redact titles: drop emails, URLs with tokens, anything matching key/token patterns.
2. `web/index.html` + `web/app.js`: three.js vendored under web/vendor (npm install three inside the repo, copy the module build; no CDN). Layout per the plan: angle = project group, radius = agent ring, height = log(size). Time scrubber + play/pause + speed, date label, OrbitControls, click a node to show title/agent/project/dates. Nodes appear at start, glow while active, dim after. Must work on iPhone Safari (touch orbit, responsive).
3. `render.py`: headless screenshots at 2026-07-01, 2026-09-15, 2026-11-27 via chromium (`/home/acho/.local/bin/chromium` or playwright if installed) with a `?t=<iso>` URL parameter, plus a 15s MP4 time-lapse (frames + ffmpeg). Output to out/.
4. `serve.sh`: python http.server on 127.0.0.1:8814 serving web/.
5. Tests (unittest): counts vs sources, key allowlist, the leak scan (20 random message bodies, no >=40-char substring in graph.json), monotonic visible counts at the 3 dates.

## Constraints
- No network calls with session data. npm install of three is the only allowed fetch.
- Python stdlib only for extract/tests.
- Commit when tests pass.

## Done means
Write REPORT.md with: each criterion, the exact command, its real output, PASS/FAIL; node counts per agent; edge counts per kind; screenshot and MP4 paths; known weaknesses. Never invent numbers.
