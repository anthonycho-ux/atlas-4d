# Atlas 4D

**A local-first spatial Memory Vault and Wisdom Library for multi-agent AI sessions.**

Step away from your terminal for three days and you come back to hundreds of dead transcripts, half-finished branches, and forgotten breakthroughs. Atlas 4D turns scattered local agent histories into a navigable 3D memory field, a visual session refresher, and a lens-driven Wisdom Library — running strictly on `127.0.0.1` with zero frontend build step.

![Atlas 4D — Inside Out Memory Field & Amber Strata](docs/images/atlas-4d-survey.png)

---

## Why This Exists

1. **Session Amnesia:** When you run coding and research agents across multiple repos every day, chronological chat lists stop working. Scrolling raw logs to remember *why* a session mattered wastes the exact momentum you came back for.
2. **Buried Wisdom:** Your sharpest ideas now happen *inside* AI sessions, not in a separate notes app — and then die in scrollback. Atlas 4D treats those sessions as raw material you can revisit, slice, and re-read through contrasting expert lenses.

---

## Who It's For

- **Terminal & Multi-Agent Builders (Claude Code, Devin, Hermes, etc.):** Recover context in seconds after stepping away, and jump back in with a copyable resume brief.
- **"Tools for Thought" Thinkers, Researchers & Founders:** Mine thought and feeling fragments from real work sessions and rotate lenses (`Breakthrough`, `Story`, `Critical`) into grounded syntheses.
- **Local-First & Privacy-Stubborn Engineers:** Read-only local indexing (`?mode=ro` SQLite, loopback-only stdlib HTTP server) with no cloud SaaS, no account, and no transcript uploads.
- **Spatial UI & Three.js Tinkerers:** Unbundled Three.js (`three` + `camera-controls`), instanced glass/crystal/cube shaders, tapered Core Memory pedestals, and `Words ↔ World` 3D citation illumination.

*What it is not:* Atlas 4D is not a hosted team Kanban board or a chatbot wrapper.

---

## Core Capabilities

### 1. *Inside Out* Memory Field & Semantic GPS
- **Time as Depth:** Older work settles into deeper amber strata; recent sessions sit near the surface (`web/strata.js`, `web/memory-field.js`).
- **Value & Role Materiality:** Sessions render as **Glass Marbles**, **Insight Crystals**, or **Shipped Cubes** on curved memory shelves, with a **Value / Agent** color toggle and **Semantic GPS** (`camera-controls`) flight.

![Atlas 4D — Strata Interior & Memory Marbles](docs/images/atlas-4d-strata-closeup.png)

### 2. Visual Session Memory Refresher
- **Instant Recall (`web/refresher-ui.js`, `memory_refresher.py`):** Instead of dumping raw logs, each selected session opens with a **4-beat SVG Story Arc**, a concise value hook, micro-chips, and confined local session screenshots — with full narratives and technical details tucked behind expandable sections.
- **Terminal CLI:** Recall any session directly from your shell with `memory_refresher.py` (`--fast` for deterministic offline mode, `--json` for scripts).

### 3. Wisdom Library & Lens Rotation
- **Curate & Reframe (`wisdom_library.py`, `wisdom_server.py`, `web/wisdom-ui.js`):** Pull thought and feeling blocks from a time or topic slice, match personas, and rotate across three modes:
  - **Breakthrough** — synthesize new connections
  - **Story** — shape a narrative arc
  - **Critical** — test assumptions from critical distance
- **Verbatim Grounding + `Words ↔ World`:** Syntheses cite exact session quotes (`[cite: session :: "quote"]`) and illuminate the corresponding 3D nodes and tethers in the viewport.

### 4. Two-Speed Live Feed & Interactive Explainer
- **Live Delta Stream (`live_delta.py`):** Surfaces new session activity rapidly via read-only deltas without blocking on a full re-index.
- **Interactive Explainer (`web/explainer.html`):** Built-in Three.js walkthrough explaining how the spatial memory map works.

---

## Privacy & Local-First Boundary

Atlas 4D separates public structure from private content:

| Pipeline / Server | Reads | Writes / Binds | Purpose |
| :--- | :--- | :--- | :--- |
| `extract.py` | Session metadata & topology only (never message bodies) | `web/graph.json` | Sanitized public demo graph |
| `extract_local.py` | Local agent transcripts & SQLite (`?mode=ro`) | `web/local-graph.json` (gitignored) | Local semantic graph & idea clusters |
| `wisdom_server.py` | `web/` + local session stores on demand | `127.0.0.1:8814` (loopback only) | Local studio UI, refresher & Wisdom APIs |

When LLM synthesis is enabled, Atlas 4D uses your local gateway or `claude -p` CLI. Offline deterministic modes (`python3 extract_local.py --no-llm`, `python3 memory_refresher.py --fast`) require no LLM at all.

---

## Quickstart

### Prerequisites
- Python 3
- Node.js / `npm` (only to install `three` and `camera-controls` locally — no build step)

### 1. Install frontend dependencies
```bash
npm install
```

### 2. Build your local semantic index
```bash
# With local LLM cluster naming (or pass --no-llm for offline c-TF-IDF labels)
python3 extract_local.py --no-llm
```

### 3. Start the local studio
```bash
./serve.sh
```
Open `http://127.0.0.1:8814/` in your browser (or `http://127.0.0.1:8814/explainer.html` for the interactive Three.js explainer).

### 4. Refresh a session from the terminal
```bash
python3 memory_refresher.py "strata" --fast
```

### 5. Run the test suite
```bash
python3 -m unittest
```

---

## Design Lineage

Atlas 4D draws on visual and cognitive ideas from Pixar's *Inside Out*, World Labs Marble, Ben Hunt's narrative intelligence (*Epsilon Theory*), Daniel C. Dennett's *Multiple Drafts* model (*Consciousness Explained*), Bret Victor's explorable explanations, and Edward Tufte's information density. Full references and synthesis notes live in [`docs/references/ATLAS_4D_REFERENCES.md`](docs/references/ATLAS_4D_REFERENCES.md).
