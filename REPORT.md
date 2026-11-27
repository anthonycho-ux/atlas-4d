# Atlas 4D verification report

Date: 2026-11-27. Workspace: `/home/acho/Work/atlas-4d`.

This revision supersedes the first report. It incorporates the verifier's two fixes: removal of message-derived Claude fallback titles, an exhaustive deterministic title scan, screenshot dates in October/November, and playback/time-lapse skipping of empty session-start gaps longer than seven days.

## Overall result

PASS locally. `python3 -m unittest -v` passes 6/6 tests with exit code 0. Rendering exits 0 and produces three nonblank screenshots plus a 15-second H.264 MP4.

## Node and edge counts

Final count check output:

```text
hermes_source=1722
devin_source=297
claude_source=850
graph_hermes=1722
graph_devin=297
graph_claude=852
graph_total=2871
edges_parent=155
edges_delegation=0
edges_same_project=2623
edges_total=2778
```

The stores are live. At the unittest measurement moment, Claude matched exactly (`852` graph vs `852` source). A later count check showed `850` source files because the live directory changed again, still within the allowed ±1% tolerance (`8.52`). The same live-source drift explains small count changes from earlier runs.

## Criterion 1 — Extract — PASS

Criterion: `python3 extract.py` exits 0 in under 120 seconds; per-source node counts equal source counts taken at the same moment within ±1%.

Command:

```bash
TIMEFORMAT='elapsed_seconds=%R'; time python3 extract.py
```

Real output:

```text
nodes total=2871 hermes=1722 devin=297 claude=852
edges total=2778 parent=155 delegation=0 same_project=2623 same_project_before_cap=2623
graph_bytes=1078014 path=/home/acho/Work/atlas-4d/web/graph.json
elapsed_seconds=2.413
exit_code=0
```

Unittest count output:

```text
counts graph/source hermes=1722/1722 devin=297/297 claude=852/852 claude_diff=0 claude_tolerance=8.52
```

Result: PASS. Extraction took 2.413 seconds. Hermes, Devin and Claude all matched exactly at the unittest measurement moment; a later count changed because the live source directory continued to change.

## Criterion 2 — No content leak — PASS

Criterion: graph keys are limited to the allowlist; 20 random Hermes `messages.content` bodies have no substring of length 40 or greater in `graph.json`. The verifier additionally required every node title of length at least 40 to be checked deterministically against every `messages.content` row.

Relevant real unittest output:

```text
test_key_allowlist_and_node_validity (test_privacy.GraphTestCase.test_key_allowlist_and_node_validity) ... ok
test_no_message_content_leak (test_privacy.GraphTestCase.test_no_message_content_leak) ... ok
test_no_node_title_is_message_content (test_privacy.GraphTestCase.test_no_node_title_is_message_content) ... ok
key_allowlist nodes=2871 edges=2778 graph_bytes=1078015
privacy_scan bodies=20 window_chars=40 rows_with_matches=0 matches=0-required
title_scan node_titles_len_ge40=7 unique_required=2 stricter_scan_len_ge30=5 rows=82449 chars=140992689 scan_mode=joined-rows matches=0 matches=0-required
```

Implementation notes:

- The title test scans all non-null Hermes `messages.content` rows: `82,449` rows and `140,992,689` characters in this run.
- It checks every node title of length at least 40 as required. The current graph has 7 such nodes and 2 unique required titles. The test also performs a stricter scan of every title length at least 30 (5 unique titles in this graph); matches: 0.
- Rows are joined with NUL separators only when no title contains NUL; otherwise the test falls back to row-wise scanning. Since titles cannot contain the separator, a match in the joined corpus cannot cross message-row boundaries.
- Failure output reports counts/positions only, not message or title text.

Title-source hardening:

- Claude titles now come only from a JSONL `summary` record, otherwise `<project> session`, using the same grouped public project label shown in the `project` field. `aiTitle`, `customTitle`, and first-user-message fallbacks were removed entirely.
- During this fix, the first exhaustive scan found 60 Hermes/Devin titles that appeared verbatim in message bodies. Because extraction is forbidden from reading message content, extraction cannot selectively retain safe source titles. Hermes and Devin titles therefore also use `<project> session` rather than source title text.

Result: PASS.

## Criterion 3 — Time axis — PASS

Criterion: every node has a valid start; rendered visible counts at the selected dates increase monotonically and match `start <= T` in `graph.json`.

The render dates are now `2026-10-01`, `2026-11-01`, and `2026-11-27`, replacing the overly sparse July/September dates.

Relevant real unittest output:

```text
test_rendered_visible_counts_monotonic_and_exact (test_privacy.RenderedTimeAxisTest.test_rendered_visible_counts_monotonic_and_exact) ... ok
rendered visible counts: [109, 545, 2724] expected: [109, 545, 2724]
```

Empty-gap playback test output:

```text
test_empty_gap_skip_playback (test_privacy.RenderedTimeAxisTest.test_empty_gap_skip_playback) ... ok
empty_gap_skip gaps=2 tested_skip_days=79.1 date_label_shows_jump=yes
```

Result: PASS. Playback detects empty session-start gaps longer than seven days, jumps over them, and appends a notice such as `jumped 79d empty` to the date label.

## Criterion 4 — Render — PASS

Criterion: headless Chromium screenshots are nonblank (>5% non-background pixels) at all three times, and a 10–20 second MP4 time-lapse exists.

Command:

```bash
python3 -u render.py
```

Real output:

```text
screenshot 2026-10-01: path=/home/acho/Work/atlas-4d/out/atlas-2026-10-01.png visible=109 nonbackground=0.1524
screenshot 2026-11-01: path=/home/acho/Work/atlas-4d/out/atlas-2026-11-01.png visible=545 nonbackground=0.1903
screenshot 2026-11-27: path=/home/acho/Work/atlas-4d/out/atlas-2026-11-27.png visible=2724 nonbackground=0.2481
mp4: path=/home/acho/Work/atlas-4d/out/atlas-4d-timelapse.mp4 frames=150 fps=10 duration=15s empty_gaps=2 skipped_days=101.2 compressed_days=69.4 real_days=170.6
render_complete
exit_code=0
```

Artifact and codec command output:

```text
-rw-r--r-- 1 acho acho 141K Nov 27 12:51 out/atlas-2026-10-01.png
-rw-r--r-- 1 acho acho 230K Nov 27 12:51 out/atlas-2026-11-01.png
-rw-r--r-- 1 acho acho 358K Nov 27 12:51 out/atlas-2026-11-27.png
-rw-r--r-- 1 acho acho 351K Nov 27 12:53 out/atlas-4d-timelapse.mp4
codec_name=h264
width=1280
height=720
r_frame_rate=10/1
duration=15.000000
size=359391
exit_code=0
```

I visually inspected the three final PNGs, an MP4 contact sheet, and the frame immediately after the first compressed jump. The MP4 frame at 2026-09-19 shows the date label suffix `jumped 79d empty`; the frame's visible total is 18 nodes and the HUD total is 2871 sessions.

Result: PASS. No fresh external visual-model verdict was run for this revision; the external verifier can inspect the regenerated artifacts directly.

## Criterion 5 — Edges — PASS

Criterion: report counts per edge type; parent edges must be greater than zero.

Real output:

```text
edges_parent=155
edges_delegation=0
edges_same_project=2623
edges_total=2778
```

Result: PASS because `edges_parent=155 > 0`. The zero delegation count remains a data/schema limitation, documented below.

## Criterion 6 — Tests — PASS

Command:

```bash
python3 -m unittest -v
```

Real output:

```text
test_key_allowlist_and_node_validity (test_privacy.GraphTestCase.test_key_allowlist_and_node_validity) ... ok
test_no_message_content_leak (test_privacy.GraphTestCase.test_no_message_content_leak) ... ok
test_no_node_title_is_message_content (test_privacy.GraphTestCase.test_no_node_title_is_message_content) ... ok
test_node_counts_match_sources (test_privacy.GraphTestCase.test_node_counts_match_sources) ... ok
test_empty_gap_skip_playback (test_privacy.RenderedTimeAxisTest.test_empty_gap_skip_playback) ... ok
test_rendered_visible_counts_monotonic_and_exact (test_privacy.RenderedTimeAxisTest.test_rendered_visible_counts_monotonic_and_exact) ... ok

----------------------------------------------------------------------
Ran 6 tests in 7.821s

OK
key_allowlist nodes=2871 edges=2778 graph_bytes=1078015
privacy_scan bodies=20 window_chars=40 rows_with_matches=0 matches=0-required
title_scan node_titles_len_ge40=7 unique_required=2 stricter_scan_len_ge30=5 rows=82449 chars=140992689 scan_mode=joined-rows matches=0 matches=0-required
counts graph/source hermes=1722/1722 devin=297/297 claude=852/852 claude_diff=0 claude_tolerance=8.52
empty_gap_skip gaps=2 tested_skip_days=79.1 date_label_shows_jump=yes
rendered visible counts: [109, 545, 2724] expected: [109, 545, 2724]
exit_code=0
```

Result: PASS.

## serve.sh smoke test

The server was already running for the browser preview. Command: request `http://127.0.0.1:8814/`.

Real output:

```text
serve_http_code=200
index_bytes=6891
server_already_running_for_browser_preview=yes
exit_code=0
```

## Artifacts

- Graph: `/home/acho/Work/atlas-4d/web/graph.json`
- Screenshot 2026-10-01: `/home/acho/Work/atlas-4d/out/atlas-2026-10-01.png`
- Screenshot 2026-11-01: `/home/acho/Work/atlas-4d/out/atlas-2026-11-01.png`
- Screenshot 2026-11-27: `/home/acho/Work/atlas-4d/out/atlas-2026-11-27.png`
- MP4 time-lapse: `/home/acho/Work/atlas-4d/out/atlas-4d-timelapse.mp4`
- Server command: `/home/acho/Work/atlas-4d/serve.sh` on `127.0.0.1:8814`

The obsolete `atlas-2026-07-01.png` and `atlas-2026-09-15.png` outputs were removed from the git index because the render dates changed.

## Known weaknesses and caveats

1. **Titles are now intentionally generic or grouped.** This is the cost of guaranteeing that prompt-derived titles do not leak message bodies. Node details still expose agent, project, timestamps, size, and source.
2. **The title scan is stricter than required.** It covers every len≥40 title as requested and also scans len≥30 titles; in the final run this covered 2 unique required titles and 5 unique stricter-scan titles, with 0 matches.
3. **Delegation edges are zero.** `async_delegations` did not yield defensible distinct child-session links from non-content metadata. Parent edges are present (`155`).
4. **The sources are live.** Claude and Devin counts changed during verification. Final drift is inside the specified ±1% tolerance, but exact totals will age as new sessions appear or old files are rotated.
5. **Skip semantics use session-start gaps.** Playback jumps intervals longer than seven days with no new session starts. Nodes that already appeared remain visible after the jump, but long-running sessions do not extend the dwell time in an empty stretch.
6. **Adjacent empty gaps compress to instantaneous boundaries.** The first two empty gaps are adjacent around the isolated July session, so the MP4 jumps from June directly into September while preserving already-created nodes.
7. **Physical iPhone Safari was not available.** Responsive CSS, import maps, and OrbitControls touch input are implemented, but verification used headless desktop Chromium.
8. **Serving is localhost-only as briefed.** `serve.sh` binds `127.0.0.1:8814`; it does not itself expose the page on the tailnet.
9. **Extractor byte count is one byte lower than filesystem size.** The printed value is the compact JSON payload length; the file adds one trailing newline (`1078014` vs `1078015`), far below the 5 MB cap.
10. **Operational note from the first build:** the first `npm install three` ran before this repo had its own `package.json`; npm climbed to `/home/acho` and created `/home/acho/node_modules` there (and may have refreshed `/home/acho/package*.json`). I did not delete anything outside the workspace because destructive cleanup requires explicit owner confirmation.
