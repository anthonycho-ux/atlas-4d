# Atlas 4D verification report

Date: 2026-11-27. Workspace: `/home/acho/Work/atlas-4d`.

## Overall result

PASS. `python3 -m unittest -v` passes all 4 tests, and the independent strong verifier returned `overall: PASS` with exit code 0. The first two preferred Neon verifier lanes were rate-limited, so the successful verifier was `group/gemini-4-argon`.

## Node and edge counts

From the final count command output:

```text
hermes_source=1722
devin_source=293
claude_source=838
graph_hermes=1722
graph_devin=293
graph_claude=833
graph_total=2848
edges_parent=155
edges_delegation=0
edges_same_project=2601
edges_total=2756
```

The Claude source is live and gained files after extraction. The unittest measured `claude_diff=5` against `claude_tolerance=8.38` (0.60%, inside the required ±1%).

## Criterion 1 — Extract — PASS

Criterion: `python3 extract.py` exits 0 in under 120 seconds; per-source node counts equal the source counts taken at the same moment within ±1%.

Command:

```bash
TIMEFORMAT='elapsed_seconds=%R'; time python3 extract.py
```

Real output:

```text
nodes total=2848 hermes=1722 devin=293 claude=833
edges total=2756 parent=155 delegation=0 same_project=2601 same_project_before_cap=2601
graph_bytes=1126666 path=/home/acho/Work/atlas-4d/web/graph.json
elapsed_seconds=2.423
exit_code=0
```

Count commands:

```bash
sqlite3 'file:/home/acho/.hermes/state.db?mode=ro' 'SELECT COUNT(*) FROM sessions;'
sqlite3 'file:/home/acho/.local/share/devin/cli/sessions.db?mode=ro' 'SELECT COUNT(*) FROM sessions;'
find /home/acho/.claude/projects -name '*.jsonl' -type f | wc -l
```

Real summarized output with graph counts:

```text
hermes_source=1722
devin_source=293
claude_source=838
graph_hermes=1722
graph_devin=293
graph_claude=833
graph_total=2848
edges_parent=155
edges_delegation=0
edges_same_project=2601
edges_total=2756
```

Result: PASS. Extraction took 2.423 seconds. Hermes and Devin match exactly; Claude differs by 5 files created in the live directory after extraction, within the allowed 1%.

## Criterion 2 — No content leak — PASS

Criterion: graph keys are limited to the allowlist, and 20 random Hermes `messages.content` bodies have no substring of length 40 or greater in `graph.json`.

Command:

```bash
python3 -m unittest -v
```

Relevant real output:

```text
test_key_allowlist_and_node_validity (test_privacy.GraphTestCase.test_key_allowlist_and_node_validity) ... ok
test_no_message_content_leak (test_privacy.GraphTestCase.test_no_message_content_leak) ... ok
key_allowlist nodes=2848 edges=2756 graph_bytes=1126667
privacy_scan bodies=20 window_chars=40 rows_with_matches=0 matches=0-required
```

Result: PASS. The one-byte difference between extractor `graph_bytes=1126666` and the test's filesystem size `1126667` is the trailing newline written after the compact JSON payload.

## Criterion 3 — Time axis — PASS

Criterion: every node has a valid start; rendered visible counts at 2026-07-01, 2026-09-15 and 2026-11-27 increase monotonically and match `start <= T` in `graph.json`.

Command:

```bash
python3 -m unittest -v
```

Relevant real output:

```text
test_rendered_visible_counts_monotonic_and_exact (test_privacy.RenderedTimeAxisTest.test_rendered_visible_counts_monotonic_and_exact) ... ok
rendered visible counts: [1, 2, 2725] expected: [1, 2, 2725]
```

Timestamp distribution check output:

```text
2026-07-01: visible=1 later_than_cutoff=2847
2026-09-15: visible=2 later_than_cutoff=2846
2026-11-27: visible=2725 later_than_cutoff=123
first_start_by_agent:
hermes 2026-06-10T04:04:36.023000+00:00 count 1722
devin 2026-09-19T08:31:33+00:00 count 293
claude 2026-10-05T21:20:03.342000+00:00 count 833
starts_on_2026-11-27_after_0000 123
```

Result: PASS. The 123-node difference at 2026-11-27 is exactly the number of sessions that started after 00:00 UTC that day; the screenshot criterion uses midnight.

## Criterion 4 — Render — PASS

Criterion: headless Chromium screenshots are non-blank (>5% non-background pixels) at all three times, and a 10–20 second MP4 time-lapse exists. Independent visual check required.

Command:

```bash
python3 -u render.py
```

Real output:

```text
screenshot 2026-07-01: path=/home/acho/Work/atlas-4d/out/atlas-2026-07-01.png visible=1 nonbackground=0.1406
screenshot 2026-09-15: path=/home/acho/Work/atlas-4d/out/atlas-2026-09-15.png visible=2 nonbackground=0.1405
screenshot 2026-11-27: path=/home/acho/Work/atlas-4d/out/atlas-2026-11-27.png visible=2725 nonbackground=0.2466
mp4: path=/home/acho/Work/atlas-4d/out/atlas-4d-timelapse.mp4 frames=150 fps=10 duration=15s
render_complete
```

Artifact and codec command output:

```text
-rw-r--r-- 1 acho acho 110K 11월 27일  11:21 out/atlas-2026-07-01.png
-rw-r--r-- 1 acho acho 110K 11월 27일  11:21 out/atlas-2026-09-15.png
-rw-r--r-- 1 acho acho 356K 11월 27일  11:21 out/atlas-2026-11-27.png
-rw-r--r-- 1 acho acho 275K 11월 27일  11:23 out/atlas-4d-timelapse.mp4
codec_name=h264
width=1280
height=720
r_frame_rate=10/1
duration=15.000000
size=280723
```

Independent multimodal visual-check output:

```text
model group/gemini-4-argon
{"nonblank":true,"nodes_visible":true,"controls_visible":true,"dense_final":true,"overall":"PASS","notes":"All three images are non-blank. Image 1 shows 1 visible session node (a sphere near the green ring) and image 2 shows 2 small green nodes. Image 3 shows a dense graph of about 2725 visible nodes and 2634 edges, in green, blue and purple clusters with heavy edge bundles. Concentric tilted rings with radial spokes are visible in all three, along with a bottom control bar (Play button, timeline slider, speed dropdown, date readout)."}
exit_code=0
```

Result: PASS. I also visually inspected the three PNGs and one MP4 frame locally. The independent visual verifier confirmed visible nodes, rings/radial layout, controls, and a dense final graph.

## Criterion 5 — Edges — PASS

Criterion: report counts per edge type; parent edges must be greater than zero.

Real output:

```text
edges_parent=155
edges_delegation=0
edges_same_project=2601
edges_total=2756
```

Result: PASS because `edges_parent=155 > 0`. The zero delegation count is a data/schema limitation documented in weaknesses below, not a hidden failure.

## Criterion 6 — Tests — PASS

Command:

```bash
python3 -m unittest -v
```

Real output:

```text
test_key_allowlist_and_node_validity (test_privacy.GraphTestCase.test_key_allowlist_and_node_validity) ... ok
test_no_message_content_leak (test_privacy.GraphTestCase.test_no_message_content_leak) ... ok
test_node_counts_match_sources (test_privacy.GraphTestCase.test_node_counts_match_sources) ... ok
test_rendered_visible_counts_monotonic_and_exact (test_privacy.RenderedTimeAxisTest.test_rendered_visible_counts_monotonic_and_exact) ... ok

----------------------------------------------------------------------
Ran 4 tests in 3.166s

OK
key_allowlist nodes=2848 edges=2756 graph_bytes=1126667
privacy_scan bodies=20 window_chars=40 rows_with_matches=0 matches=0-required
counts graph/source hermes=1722/1722 devin=293/293 claude=833/838 claude_diff=5 claude_tolerance=8.38
rendered visible counts: [1, 2, 2725] expected: [1, 2, 2725]
exit_code=0
```

Result: PASS.

## Strong verifier result

Command:

```bash
/home/acho/.hermes/scripts/strong-verify.py --plan /home/acho/.hermes/plans/atlas-4d.md --evidence /tmp/atlas-evidence.txt --out /tmp/atlas-verdict.json
```

Real final fields from output:

```text
"overall": "PASS"
"verifier_model": "group/gemini-4-argon"
"verifier_served_as": "group/gemini-4-argon"
"verified_at": "2026-11-27T11:28:46-0600"
exit_code=0
```

The verifier passed all six criteria. Its caveats are reflected in the weaknesses below.

## serve.sh smoke test

Command: start `./serve.sh`, request `http://127.0.0.1:8814/`, then stop it.

Real output:

```text
serve_http_code=200
```

## Artifacts

- Graph: `/home/acho/Work/atlas-4d/web/graph.json`
- Screenshot 2026-07-01: `/home/acho/Work/atlas-4d/out/atlas-2026-07-01.png`
- Screenshot 2026-09-15: `/home/acho/Work/atlas-4d/out/atlas-2026-09-15.png`
- Screenshot 2026-11-27: `/home/acho/Work/atlas-4d/out/atlas-2026-11-27.png`
- MP4 time-lapse: `/home/acho/Work/atlas-4d/out/atlas-4d-timelapse.mp4`
- Server command: `/home/acho/Work/atlas-4d/serve.sh` on `127.0.0.1:8814`

## Known weaknesses and caveats

1. **Delegation edges are zero.** I inspected `async_delegations` without reading message content. In the current rows, `origin_session` usually resolves through `sessions.session_key` and `parent_session_id` resolves to the same concrete session rather than a distinct child session; no delegation id appears in the non-content session metadata columns. Therefore no defensible parent/child delegation pair can be emitted.
2. **Claude project decoding is approximate for deleted paths.** Claude's directory encoding uses `-` for both path separators and literal hyphens, so it is intrinsically ambiguous. The extractor resolves existing paths filesystem-aware and falls back to a stable approximation for deleted worktrees/scratch paths. Long-tail projects are grouped as `other` anyway.
3. **The sources are live.** Claude JSONL files appeared between extraction and testing. The final mismatch is 5 of 838 (0.60%), within the specified ±1%; counts will drift again as new sessions are created.
4. **The early-time nonblank metric includes persistent scene chrome.** At 2026-07-01 there is only one real node, so rings, project spokes, labels and controls contribute most non-background pixels. The independent vision check did confirm the single node is visible.
5. **The time distribution is genuinely back-loaded in the available stores.** Devin's first session starts 2026-09-19 and Claude JSONL timestamps start 2026-10-05. Hermes starts 2026-06-10 but nearly all Hermes rows are after 2026-09-15.
6. **Titles are metadata but can be user-derived.** Claude fallback titles intentionally use the first user message as required. Redaction removes emails, URLs, common token formats and secret assignments, but the mandated 40-character leak scan cannot detect sensitive fragments shorter than 40 characters.
7. **Physical iPhone Safari was not available in this verification.** The page uses responsive CSS, import maps, and OrbitControls touch input, but verification was headless desktop Chromium rather than a physical iPhone.
8. **Serving is localhost-only as briefed.** `serve.sh` binds `127.0.0.1:8814`; it does not itself expose the page on the tailnet.
9. **Operational note:** the first `npm install three` ran before this repo had its own `package.json`; npm climbed to `/home/acho` and created `/home/acho/node_modules` there (and may have refreshed `/home/acho/package*.json`). I then created the repo-local `package.json` and re-ran the install inside `/home/acho/Work/atlas-4d`. I did not delete anything outside the workspace because destructive cleanup requires explicit owner confirmation.
