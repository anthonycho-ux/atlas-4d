// Atlas 4D Studio — unified Marble spatial workspace.
// Owns: one active engine (Strata | Semantic GPS), shared graph, normalized
// selection, search query/index, agent filters, and dock state. All live
// content is built with createElement/textContent; chrome ships inert in
// #studio-template.

import { fetchJson, renderMarkdown, WisdomDrawer } from './wisdom-ui.js';
import { bootStrata } from './strata.js';
import { bootGps } from './app.js';
import { LiveFeedController } from './live-feed.js';
import { SessionRefresherPanel } from './refresher-ui.js';
import { QuestionMatcher } from './question-gravity.js';

const AGENT_HEX = { hermes: '#39d98a', devin: '#67a8ff', claude: '#c783ff', aside: '#ff9e5e' };
const ALL_AGENTS = ['hermes', 'devin', 'claude', 'aside'];
const HOVER_REVEAL_DELAY_MS = 120;
const RHYME_MIN_GAP_DAYS = 7;
const RHYME_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'about',
  'session', 'untitled', 'unknown', 'hermes', 'devin', 'claude', 'aside',
  'work', 'task', 'test', 'fix', 'check', 'update', 'using', 'when',
  'what', 'how', 'why', 'where', 'your', 'have', 'will', 'just', 'make',
  'need', 'some', 'more', 'than', 'then', 'also', 'been', 'were', 'are'
]);

function truncateCardText(text, maxLen = 110) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function isSafePreviewUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return null;
}

function formatRelativeAge(node, graphGeneratedAt) {
  if (node && node.live) return '● live';
  const rawTs = Number((node && (node.end || node.start)) || 0);
  if (!Number.isFinite(rawTs) || rawTs <= 0) return 'session';
  const tsSec = rawTs > 1e12 ? rawTs / 1000 : rawTs;
  const nowSec = Math.max(Date.now() / 1000, Number(graphGeneratedAt || 0));
  const diffSec = Math.max(0, nowSec - tsSec);
  const hours = diffSec / 3600;
  if (hours < 1) return 'just now';
  if (hours < 24) return `${Math.round(hours)}h ago`;
  const days = diffSec / 86400;
  if (days < 14) return `${Math.round(days)}d ago`;
  if (days < 60) return `${Math.round(days / 7)}w ago`;
  return `${Math.round(days / 30)}mo ago`;
}

function formatRhymeGapLabel(anchorTs, candTs) {
  if (!Number.isFinite(anchorTs) || anchorTs <= 0 || !Number.isFinite(candTs) || candTs <= 0) {
    return 'cross-session';
  }
  const diffSec = anchorTs - candTs;
  const dir = diffSec >= 0 ? 'earlier' : 'later';
  const absSec = Math.abs(diffSec);
  const absDays = absSec / 86400;
  if (absDays >= 60) return `${Math.round(absDays / 30)}mo ${dir}`;
  if (absDays >= 14) return `${Math.round(absDays / 7)}w ${dir}`;
  if (absDays >= 1) return `${Math.round(absDays)}d ${dir}`;
  if (absSec >= 3600) return `${Math.round(absSec / 3600)}h ${dir}`;
  return 'same day';
}

function tokenizeRhymeNode(node) {
  if (!node) return new Set();
  const tags = Array.isArray(node.tags) ? node.tags.join(' ') : String(node.tags || '');
  const raw = [node.title, node.summary, node.project, tags].map((x) => String(x || '')).join(' ').toLowerCase();
  const matches = raw.match(/[0-9a-z\uac00-\ud7a3]{2,32}/g) || [];
  const tokens = new Set();
  for (const tok of matches) {
    if (!RHYME_STOPWORDS.has(tok) && !/^\d+$/.test(tok)) {
      tokens.add(tok);
    }
  }
  return tokens;
}

// Synchronous local index over the shared graph (was Strata's LocalGraphSearch;
// still the fallback when /api/search is unavailable).
class LocalGraphSearch {
  constructor(nodes, clusters) {
    this.nodes = nodes || [];
    this.clusters = clusters || [];
  }

  setNodes(nodes, clusters) {
    if (Array.isArray(nodes)) this.nodes = nodes;
    if (Array.isArray(clusters)) this.clusters = clusters;
  }

  search(query, limit = 10) {
    const q = String(query || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (q.length < 2) return { query, clusters: [], sessions: [] };
    const terms = q.split(' ').filter(Boolean);
    const scoreText = (text) => {
      const lowered = String(text || '').toLowerCase();
      let score = 0;
      if (lowered.includes(q)) score += 12;
      for (const term of terms) if (lowered.includes(term)) score += 3;
      return score;
    };

    const clusterHits = [];
    for (const cluster of this.clusters) {
      const agents = Object.keys(cluster.agents || {}).join(' ');
      const score = scoreText(`${cluster.label || ''} ${agents} ${cluster.id || ''}`);
      if (score) {
        clusterHits.push({
          score,
          count: Number(cluster.count || 0),
          item: {
            id: cluster.id,
            label: cluster.label || String(cluster.id || 'cluster'),
            count: cluster.count,
            agents: cluster.agents,
            kind: 'cluster'
          }
        });
      }
    }
    clusterHits.sort((a, b) => b.score - a.score || b.count - a.count || String(a.item.id).localeCompare(String(b.item.id)));

    const sessionHits = [];
    for (const node of this.nodes) {
      const haystack = [node.id, node.title, node.project, node.summary, node.agent].map((x) => x || '').join(' ');
      const score = scoreText(haystack);
      if (score) {
        sessionHits.push({
          score,
          end: Number(node.end || 0),
          item: {
            id: node.id,
            title: node.title,
            project: node.project,
            agent: node.agent,
            start: node.start,
            end: node.end,
            cluster_id: node.cluster_id,
            kind: 'session'
          }
        });
      }
    }
    sessionHits.sort((a, b) => b.score - a.score || b.end - a.end || String(a.item.id).localeCompare(String(b.item.id)));
    return {
      query,
      clusters: clusterHits.slice(0, limit).map((hit) => hit.item),
      sessions: sessionHits.slice(0, limit).map((hit) => hit.item)
    };
  }
}

// Accessible combobox/listbox search: `/` focuses outside form controls,
// arrows wrap, Enter selects + flies the active engine, Escape dismisses.
class StudioSearch {
  constructor({ input, results, index, onSelect }) {
    this.input = input;
    this.results = results;
    this.index = index;
    this.onSelect = onSelect;
    this.items = [];
    this.activeIndex = -1;

    // LocalGraphSearch is synchronous — results render on every keystroke,
    // no debounce and no request sequencing.
    this.input.addEventListener('input', () => {
      const query = this.input.value.trim();
      if (query.length < 2) this.hide();
      else this.render(this.index.search(query));
    });
    this.input.addEventListener('keydown', (event) => this.handleKeydown(event));
    document.addEventListener('pointerdown', (event) => {
      if (!event.target.closest('#studio-command')) this.hide();
    });
  }

  render(data) {
    const clusters = (data.clusters || []).slice(0, 5).map((item) => ({
      ...item, kind: 'cluster', label: item.label || String(item.id)
    }));
    const sessions = (data.sessions || []).slice(0, 7).map((item) => ({
      ...item, kind: 'session', label: item.title || String(item.id)
    }));
    this.items = [...clusters, ...sessions];
    this.results.replaceChildren();
    if (!this.items.length) {
      const empty = document.createElement('div');
      empty.className = 'search-empty';
      empty.textContent = 'no matches';
      this.results.appendChild(empty);
      this.activeIndex = -1;
      this.input.removeAttribute('aria-activedescendant');
    } else {
      this.items.forEach((item, index) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'studio-search-item';
        button.setAttribute('role', 'option');
        button.id = `studio-result-${index}`;
        const kind = document.createElement('span');
        kind.className = 'kind';
        kind.textContent = item.kind;
        const label = document.createElement('span');
        label.className = 'label';
        label.textContent = item.label;
        const meta = document.createElement('span');
        meta.className = 'meta';
        meta.textContent = item.kind === 'cluster'
          ? `${item.count || 0} sessions`
          : `${item.agent || 'agent'} · ${item.project || 'project'}`;
        button.append(kind, label, meta);
        button.addEventListener('click', () => this.select(index));
        this.results.appendChild(button);
      });
      this.setActive(0);
    }
    this.results.hidden = false;
    this.input.setAttribute('aria-expanded', 'true');
  }

  setActive(index) {
    this.activeIndex = index;
    [...this.results.querySelectorAll('.studio-search-item')].forEach((el, i) => {
      el.classList.toggle('active', i === index);
      el.setAttribute('aria-selected', i === index ? 'true' : 'false');
    });
    const active = this.items[index];
    if (active) this.input.setAttribute('aria-activedescendant', `studio-result-${index}`);
    else this.input.removeAttribute('aria-activedescendant');
  }

  handleKeydown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      this.hide();
      this.input.blur();
      return;
    }
    if (this.results.hidden || !this.items.length) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      // wrap-around navigation
      this.setActive((this.activeIndex + 1) % this.items.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.setActive((this.activeIndex - 1 + this.items.length) % this.items.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      this.select(this.activeIndex >= 0 ? this.activeIndex : 0);
    }
  }

  select(index) {
    const item = this.items[index];
    if (!item) return;
    // Keep the user's query in the field — the selection drives Details, not
    // a rewritten input.
    this.hide();
    this.onSelect(item);
  }

  hide() {
    this.results.hidden = true;
    this.input.setAttribute('aria-expanded', 'false');
    this.input.removeAttribute('aria-activedescendant');
    this.activeIndex = -1;
  }
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function copyText(text) {
  if (!text) return false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_error) { /* fall through */ }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (_error) { ok = false; }
  document.body.removeChild(ta);
  return ok;
}

class StudioShell {
  constructor() {
    const template = document.getElementById('studio-template');
    this.root = template.content.firstElementChild.cloneNode(true);
    document.body.appendChild(this.root);
    const $ = (id) => this.root.querySelector(`#${id}`) || document.getElementById(id);

    this.host = { strata: $('engine-strata'), gps: $('engine-gps') };
    this.contextEl = $('studio-context');
    this.railEl = $('studio-rail');
    this.railToggle = $('rail-toggle');
    this.railLayers = $('rail-layers');
    this.railLayersControls = $('rail-layers-controls') || this.railLayers;
    this.questionsCountEl = $('rail-questions-count');
    this.questionFormEl = $('question-form');
    this.questionInputEl = $('question-input');
    this.questionAddBtn = $('question-add');
    this.questionErrorEl = $('question-error');
    this.questionListEl = $('question-list');
    this.railShelves = $('rail-shelves');
    this.commandEl = $('studio-command');
    this.timelineBox = $('studio-timeline');
    this.timelineBtn = $('cmd-timeline');
    this.dockEl = $('studio-dock');
    this.awayToggleBtn = $('away-toggle');
    this.awayDockEl = $('dock-away');
    this.detailsEl = $('dock-details');
    this.wisdomPaneEl = $('dock-wisdom');
    this.perspectiveBtn = $('cmd-perspective');
    this.holdupEl = $('marble-holdup');

    this.hoverPendingId = null;
    this.hoverVisibleId = null;
    this.hoverTimer = null;
    this.hoverScreen = { x: 0, y: 0 };
    this.hoverNode = null;
    this.thoughtRhymesCache = new Map();
    this.thoughtRhymesToken = 0;

    this.graph = null;
    this.snapshotNodes = [];
    this.snapshotNodeIds = new Set();
    this.liveNodesById = new Map();
    this.liveSessions = [];
    this.liveFeed = null;
    this.nodesById = new Map();
    this.clustersById = new Map();
    this.neighbors = new Map();
    this.selection = null;
    this.enabledAgents = new Set(ALL_AGENTS);
    this.engines = { strata: null, gps: null };
    this.bootPromises = { strata: null, gps: null };
    this.activeView = null;
    this.activeEngine = null;
    this.transitionToken = 0;
    this.pendingView = null;
    this.shelvesLoaded = false;
    this.strataDepth = null;
    this.colorMode = 'value';
    this.gpsContext = { layout: 'semantic', skin: 'disabled' };
    this.perspective = 'survey';
    this.insideBand = 0;      // user-picked stratum for Step inside (default: this week)
    this.citationFocus = null; // {ids, accentHex} — survives view switches
    this.awayBrief = null;
    this.awayThreads = [];
    this.awayActive = false;
    this.favoriteProblems = [];
    this.favoriteProblemsConfig = { minRecommended: 5, maxCount: 12 };
    this.favoriteProblemsAvailable = true;
    this.questionMatcher = new QuestionMatcher();
    this.questionMatches = { byQuestion: new Map(), byNode: new Map() };
    this.collisionItems = [];
    this.syntheses = [];
    this.synthesesById = new Map();
    this.synthesesByParent = new Map();
    this.activeDockTab = 'details';

    this.wisdom = new WisdomDrawer(this.root.querySelector('#wisdom-drawer'), {
      onSaved: (_filename, minted) => this.onWisdomSaved(minted),
      resolveSession: (id) => this.nodesById.get(String(id))
        || this.nodesById.get(String(id).replace(/^idea:/, ''))
        || null,
      onHighlight: (ids, accent) => this.highlightSessions(ids, accent),
      onFlyTo: (id) => this.flyToSession(id),
      onCollisionRemove: (id) => this.removeCollisionNode(id),
      onCollisionClear: () => this.clearCollisionTray(),
      onSurpriseCollision: () => this.triggerSurpriseCollision()
    });
    this.wisdom.setSelection(null); // show instructions before any selection
    this.refresher = new SessionRefresherPanel({ fetchJson, copyText });

    this.bindChrome();
    this.start();
  }

  bindChrome() {
    for (const btn of this.root.querySelectorAll('.seg-btn')) {
      btn.addEventListener('click', () => this.switchView(btn.dataset.view));
    }
    this.railToggle.addEventListener('click', () => this.toggleRail());
    for (const btn of this.root.querySelectorAll('.rail-tab')) {
      btn.addEventListener('click', () => this.showRailTab(btn.dataset.rail));
    }
    for (const btn of this.root.querySelectorAll('.dock-tab')) {
      btn.addEventListener('click', () => this.openDock(btn.dataset.dock));
    }
    this.root.querySelector('#dock-close').addEventListener('click', () => {
      this.dockEl.hidden = true;
      this.syncHighlights();
    });
    this.root.querySelector('#cmd-wisdom').addEventListener('click', () => this.openDock('wisdom', { wisdomMain: true }));
    this.root.querySelector('#cmd-reset').addEventListener('click', () => this.setPerspective('survey'));
    if (this.awayToggleBtn) {
      this.awayToggleBtn.addEventListener('click', () => this.setAwayActive(!this.awayActive));
    }
    this.perspectiveBtn.addEventListener('click', () => {
      this.setPerspective(this.perspective === 'inside' ? 'survey' : 'inside');
    });
    this.timelineBtn.addEventListener('click', () => this.toggleTimeline());
    if (this.questionFormEl) {
      this.questionFormEl.addEventListener('submit', (event) => {
        event.preventDefault();
        this.addFavoriteProblem();
      });
    }

    window.addEventListener('keydown', (event) => {
      const tag = document.activeElement ? document.activeElement.tagName : '';
      const inField = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      if (event.key === '/' && !inField) {
        event.preventDefault();
        this.root.querySelector('#studio-search').focus();
      }
    });

    // On compact widths rail and dock are overlays: never leave both open.
    window.addEventListener('resize', () => {
      if (window.innerWidth <= 720 && !this.dockEl.hidden && !this.railEl.hidden) {
        this.railEl.hidden = true;
        this.railToggle.setAttribute('aria-expanded', 'false');
      }
    });
  }

  loadGraphData(graph) {
    this.graph = graph;
    const nodes = (graph && graph.nodes) || [];
    const clusters = (graph && graph.clusters) || [];
    this.snapshotNodes = nodes;
    this.snapshotNodeIds = new Set(nodes.map((n) => String(n.id)));
    this.nodesById.clear();
    this.clustersById.clear();
    this.neighbors.clear();
    for (const node of nodes) this.nodesById.set(String(node.id), node);
    for (const cluster of clusters) {
      this.clustersById.set(String(cluster.id), cluster);
      const key = String(cluster.id);
      const num = key.replace(/^idea:/, '');
      if (!this.clustersById.has(num)) this.clustersById.set(num, cluster);
      if (!key.startsWith('idea:')) this.clustersById.set(`idea:${key}`, cluster);
    }
    for (const edge of (graph && graph.edges) || []) {
      const a = String(edge.a); const b = String(edge.b);
      if (!this.neighbors.has(a)) this.neighbors.set(a, []);
      if (!this.neighbors.has(b)) this.neighbors.set(b, []);
      this.neighbors.get(a).push({ id: b, kind: edge.kind, weight: edge.weight });
      this.neighbors.get(b).push({ id: a, kind: edge.kind, weight: edge.weight });
    }
    this.rebuildSearchAndNodeIndex();
  }

  rebuildSearchAndNodeIndex() {
    const combinedNodes = [];
    for (const node of this.snapshotNodes) {
      const sid = String(node.id);
      const liveOverride = this.liveNodesById.get(sid);
      const merged = liveOverride
        ? { ...node, live: Boolean(liveOverride.live), end: Math.max(Number(node.end || 0), Number(liveOverride.end || 0)) }
        : node;
      this.nodesById.set(sid, merged);
      combinedNodes.push(merged);
    }
    for (const [sid, liveNode] of this.liveNodesById) {
      if (this.snapshotNodeIds.has(sid)) continue;
      this.nodesById.set(sid, liveNode);
      combinedNodes.push(liveNode);
    }
    if (this.searchIndex) {
      this.searchIndex.setNodes(combinedNodes, (this.graph && this.graph.clusters) || []);
    }
    this.recomputeQuestionMatches();
  }

  applyLiveDelta(payload) {
    const sessions = Array.isArray(payload && payload.sessions) ? payload.sessions : [];
    this.liveSessions = sessions;
    this.liveNodesById.clear();
    for (const s of sessions) {
      if (s && s.id) this.liveNodesById.set(String(s.id), s);
    }
    this.rebuildSearchAndNodeIndex();
    if (this.engines.strata && typeof this.engines.strata.setLiveSessions === 'function') {
      this.engines.strata.setLiveSessions(this.liveSessions);
    }
    this.renderRailQuestions();
    if (this.selection
        && ((this.selection.kind === 'session' && this.liveNodesById.has(this.selection.id))
          || this.selection.kind === 'question')
        && !this.dockEl.hidden && !this.detailsEl.hidden) {
      this.renderDetails();
    }
  }

  onLiveSessionSelect(session) {
    if (!session || !session.id) return;
    const sid = String(session.id);
    if (!this.nodesById.has(sid)) this.nodesById.set(sid, session);
    if (session.agent && !this.enabledAgents.has(session.agent)) {
      this.enabledAgents.add(session.agent);
      for (const engine of Object.values(this.engines)) {
        if (engine) engine.setAgents([...this.enabledAgents]);
      }
      this.renderRailLayers();
    }
    this.setSelection({ kind: 'session', id: sid, label: session.title || sid });
    this.openDock('details');
    if (this.activeEngine) this.activeEngine.focus(this.selection);
  }

  async reloadGraphInPlace(newGraph) {
    if (!newGraph || !Array.isArray(newGraph.nodes)) return;
    const targetView = this.activeView || 'strata';
    if (this.activeEngine) this.activeEngine.setActive(false);
    if (this.engines.strata && typeof this.engines.strata.dispose === 'function') {
      this.engines.strata.dispose();
    }
    this.host.strata.replaceChildren();
    this.host.gps.replaceChildren();
    this.engines = { strata: null, gps: null };
    this.bootPromises = { strata: null, gps: null };
    this.activeEngine = null;
    this.activeView = null;
    this.liveNodesById.clear();
    this.liveSessions = [];

    this.loadGraphData(newGraph);
    this.clearHoldUp();
    this.thoughtRhymesCache.clear();
    this.thoughtRhymesToken += 1;
    await this.switchView(targetView, { replace: false });
    await Promise.all([this.loadAwayBrief({ preserveToggle: true }), this.loadSyntheses()]);
    this.syncCollisionEngine();
    if (this.selection) this.setSelection(this.selection);
    this.renderRailLayers();
  }

  async start() {
    let initialGraph;
    try {
      initialGraph = await fetchJson('./local-graph.json');
    } catch (error) {
      const loading = document.getElementById('loading');
      if (loading) loading.textContent = `studio failed: ${error.message}`;
      document.body.dataset.error = error.message;
      return;
    }

    // Move the shared timeline controls into the studio box (re-parented, not
    // recreated — app.js binds the same nodes).
    const controls = document.getElementById('controls');
    if (controls) this.timelineBox.appendChild(controls);

    this.searchIndex = new LocalGraphSearch([], []);
    this.loadGraphData(initialGraph);
    this.search = new StudioSearch({
      input: this.root.querySelector('#studio-search'),
      results: this.root.querySelector('#studio-results'),
      index: this.searchIndex,
      onSelect: (item) => this.onSearchSelect(item)
    });

    const requested = new URLSearchParams(location.search).get('view');
    await this.switchView(requested === 'gps' ? 'gps' : 'strata', { replace: false });
    await Promise.all([this.loadAwayBrief(), this.loadFavoriteProblems(), this.loadSyntheses()]);

    this.liveFeed = new LiveFeedController({
      brandEl: this.root.querySelector('#studio-brand'),
      rootEl: this.root,
      getGraphGeneratedAt: () => Number((this.graph && this.graph.generated_at) || 0),
      isSnapshotNode: (id) => this.snapshotNodeIds.has(String(id)),
      onDelta: (payload) => this.applyLiveDelta(payload),
      onSelectSession: (session) => this.onLiveSessionSelect(session),
      onGraphRefreshed: (newGraph) => this.reloadGraphInPlace(newGraph),
      onPopoverToggle: (open) => {
        if (open && !this.railEl.hidden) {
          this.railEl.hidden = true;
          this.railToggle.setAttribute('aria-expanded', 'false');
        }
      }
    });
    this.liveFeed.start();

    if (this.activeEngine) document.body.dataset.studioReady = '1';
    window.atlasStudio = {
      view: () => this.activeView,
      selection: () => (this.selection ? { ...this.selection } : null),
      engines: () => ({
        strata: Boolean(this.engines.strata),
        gps: Boolean(this.engines.gps)
      }),
      live: () => (this.liveFeed ? this.liveFeed.getState() : null),
      away: () => ({
        active: this.awayActive,
        gapHours: this.awayBrief ? Number(this.awayBrief.gap_hours || 0) : 0,
        threads: this.awayThreads.map((t) => String(t.id))
      }),
      setAwayActive: (next) => this.setAwayActive(next),
      questions: () => this.favoriteProblems.map((q) => ({ ...q })),
      collision: () => this.collisionItems.map((c) => ({ ...c })),
      syntheses: () => this.syntheses.map((s) => ({ ...s })),
      triggerSurpriseCollision: () => this.triggerSurpriseCollision()
    };
  }

  bootEngine(view) {
    if (this.bootPromises[view]) return this.bootPromises[view];
    const container = this.host[view];
    // The host stays hidden until the engine wins a switch — WebGL mounts
    // fine into a hidden container and sizing uses the viewport.
    this.bootPromises[view] = view === 'strata'
      ? bootStrata({
        graph: this.graph,
        container,
        active: false,
        onSelect: (sel) => this.onEngineSelect(sel),
        onDepth: (d) => this.onDepth(d),
        onCollisionToggle: (node) => this.toggleCollisionNode(node),
        onHover: (info) => this.handleStrataHover(info)
      })
      : bootGps({
        graph: this.graph,
        container,
        deferred: true,
        onSelect: (sel) => this.onEngineSelect(sel),
        onContext: (ctx) => this.onGpsContext(ctx)
      });
    this.bootPromises[view] = this.bootPromises[view].then((engine) => {
      this.engines[view] = engine;
      engine.setAgents([...this.enabledAgents]);
      if (typeof engine.setColorMode === 'function') {
        engine.setColorMode(this.colorMode);
      }
      if (view === 'strata' && this.liveSessions.length && typeof engine.setLiveSessions === 'function') {
        engine.setLiveSessions(this.liveSessions);
      }
      if (view === 'strata' && typeof engine.setFavoriteProblems === 'function') {
        engine.setFavoriteProblems(this.favoriteProblems);
      }
      if (view === 'strata' && typeof engine.setSyntheses === 'function') {
        engine.setSyntheses(this.syntheses);
      }
      if (view === 'strata' && typeof engine.setCollisionIds === 'function') {
        engine.setCollisionIds(this.collisionItems.map((item) => item.id));
      }
      if (this.awayActive && typeof engine.setAwayFocus === 'function') {
        engine.setAwayFocus(this.awayThreads.map((t) => t.id));
      }
      return engine;
    });
    return this.bootPromises[view];
  }

  async switchView(view, { replace = true } = {}) {
    if (view !== 'strata' && view !== 'gps') return;
    if (!this.graph || (view === this.activeView && this.pendingView === null)) return;
    this.clearHoldUp();
    const token = ++this.transitionToken;
    this.pendingView = view;
    // Pause the outgoing engine immediately so at most one loop renders.
    if (this.activeEngine) this.activeEngine.setActive(false);
    let engine;
    try {
      engine = await this.bootEngine(view);
    } catch (error) {
      if (token !== this.transitionToken) return; // stale: a newer switch owns recovery
      this.pendingView = null;
      this.bootPromises[view] = null; // allow a later retry
      console.error(`studio: ${view} boot failed`, error);
      // Resume the outgoing engine — it is still the active view.
      if (this.activeEngine) this.activeEngine.setActive(true);
      this.contextEl.textContent = `${view} failed: ${error.message}`;
      return;
    }
    if (token !== this.transitionToken) return; // stale: never touch another transition's engine
    this.pendingView = null;
    this.activeView = view;
    this.activeEngine = engine;
    for (const [name, host] of Object.entries(this.host)) {
      host.hidden = name !== view;
    }
    engine.setActive(true);
    // Carry the spatial state across the winning switch: an inside vantage and
    // the active citation constellation belong to the studio, not the engine.
    if (this.perspective === 'inside' && typeof engine.setPerspective === 'function') {
      engine.setPerspective('inside', this.selection, this.insideBand);
    }
    this.syncViewChrome();
    this.syncHighlights();
    this.syncAwayEngine();
    if (replace) {
      const url = new URL(location.href);
      url.searchParams.set('mode', 'local');
      url.searchParams.set('view', view);
      history.replaceState(null, '', url);
    }
  }

  syncViewChrome() {
    for (const btn of this.root.querySelectorAll('.seg-btn')) {
      const active = btn.dataset.view === this.activeView;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    this.timelineBtn.hidden = this.activeView !== 'gps';
    if (this.activeView !== 'gps') {
      this.timelineBox.hidden = true;
      this.timelineBtn.setAttribute('aria-expanded', 'false');
    }
    this.perspectiveBtn.disabled = !this.activeEngine;
    this.updateContext();
    this.renderRailLayers();
  }

  setPerspective(mode) {
    this.perspective = mode === 'inside' ? 'inside' : 'survey';
    const inside = this.perspective === 'inside';
    this.perspectiveBtn.textContent = inside ? 'Survey' : 'Step inside';
    this.perspectiveBtn.setAttribute('aria-pressed', inside ? 'true' : 'false');
    if (this.activeEngine && typeof this.activeEngine.setPerspective === 'function') {
      this.activeEngine.setPerspective(this.perspective, this.selection, this.insideBand);
    }
  }

  highlightSessions(ids, accentHex) {
    this.citationFocus = ids && ids.length
      ? { ids: ids.map(String), accentHex: accentHex || '#ffd66b' }
      : null;
    this.syncHighlights();
  }

  syncHighlights() {
    if (!this.activeEngine) return;
    const visible = this.citationFocus && !this.dockEl.hidden && !this.wisdomPaneEl.hidden;
    if (visible && typeof this.activeEngine.highlightSessions === 'function') {
      this.activeEngine.highlightSessions(this.citationFocus.ids, this.citationFocus.accentHex);
    } else if (typeof this.activeEngine.clearHighlights === 'function') {
      this.activeEngine.clearHighlights();
    }
  }

  flyToSession(id) {
    const sid = String(id);
    const node = this.nodesById.get(sid);
    if (!node || !this.activeEngine) return;
    // A chip click wins over the agent filter: re-enable the cited agent so
    // the target orb is actually visible, without touching selection/output.
    if (!this.enabledAgents.has(node.agent)) {
      this.enabledAgents.add(node.agent);
      for (const engine of Object.values(this.engines)) {
        if (engine) engine.setAgents([...this.enabledAgents]);
      }
      this.renderRailLayers();
    }
    if (typeof this.activeEngine.flyToSession === 'function') {
      this.activeEngine.flyToSession(sid);
    } else {
      this.activeEngine.focus({ kind: 'session', id: sid });
    }
  }

  updateContext() {
    this.contextEl.replaceChildren();
    if (this.activeView === 'strata') {
      const label = this.strataDepth ? this.strataDepth.label : 'survey';
      const text = this.strataDepth && this.strataDepth.index >= 0
        ? `${label} · depth`
        : 'the present · survey';
      this.contextEl.appendChild(el('span', 'ctx-pill', `Strata · ${text}`));
      return;
    }
    const layout = this.gpsContext.layout || 'semantic';
    const layoutLabel = { semantic: 'Semantic', ring: 'Ring', ideas: 'Ideas' }[layout] || layout;
    this.contextEl.appendChild(el('span', 'ctx-pill', `GPS · ${layoutLabel}`));
    if (this.gpsContext.skin === 'ready') {
      this.contextEl.appendChild(document.createTextNode(' · '));
      this.contextEl.appendChild(el('span', 'ctx-pill', 'World Skin'));
    }
  }

  onDepth(depth) {
    this.strataDepth = depth;
    if (this.activeView === 'strata') this.updateContext();
  }

  onGpsContext(ctx) {
    this.gpsContext = { ...this.gpsContext, ...ctx };
    if (this.activeView === 'gps') {
      this.updateContext();
      this.renderRailLayers();
    }
  }

  onEngineSelect(sel) {
    this.clearHoldUp();
    this.setSelection(sel);
    this.openDock('details');
  }

  onSearchSelect(item) {
    this.setSelection({ kind: item.kind, id: String(item.id), label: item.label });
    this.openDock('details');
    if (this.activeEngine) this.activeEngine.focus(this.selection);
  }

  setSelection(sel) {
    if (!sel) return;
    const kind = sel.kind === 'cluster'
      ? 'cluster'
      : (sel.kind === 'question' ? 'question' : (sel.kind === 'synthesis' ? 'synthesis' : 'session'));
    if (kind === 'synthesis') {
      const id = String(sel.id);
      const synth = this.synthesesById.get(id) || sel.synthesis || null;
      const parentIds = synth && Array.isArray(synth.parent_session_ids)
        ? synth.parent_session_ids.map(String)
        : [];
      this.selection = {
        kind: 'synthesis',
        id,
        filename: String((synth && synth.filename) || sel.filename || ''),
        label: String((synth && synth.title) || sel.label || id),
        sessionIds: parentIds,
        synthesis: synth
      };
      this.wisdom.setSelection(this.selection);
      this.renderAwayStrip();
      this.renderRailQuestions();
      this.renderDetails();
      return;
    }
    if (kind === 'question') {
      const id = String(sel.id);
      const q = this.favoriteProblems.find((item) => String(item.id) === id);
      const label = q ? String(q.question) : String(sel.label || id);
      const matches = this.questionMatches.byQuestion.get(id) || [];
      this.selection = {
        kind: 'question',
        id,
        label,
        sessionIds: matches.slice(0, 12).map((m) => m.id)
      };
      this.wisdom.setSelection(this.selection);
      this.renderAwayStrip();
      this.renderRailQuestions();
      this.renderDetails();
      return;
    }
    // Normalize to the canonical graph record: engines may report idea:-style
    // or numeric aliases and inconsistent labels.
    const canonical = kind === 'cluster'
      ? this.lookupCluster(sel.id)
      : (this.nodesById.get(String(sel.id))
        || this.nodesById.get(String(sel.id).replace(/^idea:/, '')));
    const id = kind === 'cluster'
      ? String(canonical ? canonical.id : sel.id)
      : String(canonical ? canonical.id : sel.id).replace(/^idea:/, '');
    const label = canonical
      ? String((kind === 'cluster' ? canonical.label : canonical.title) || id)
      : String(sel.label || sel.id);
    this.selection = { kind, id, label };
    this.wisdom.setSelection(this.selection);
    this.renderAwayStrip();
    this.renderRailQuestions();
    this.renderDetails();
  }

  lookupCluster(id) {
    return this.clustersById.get(String(id)) || null;
  }

  clusterKeyFor(node) {
    if (node && node.cluster_id !== undefined && node.cluster_id !== null) {
      return String(node.cluster_id).replace(/^idea:/, '');
    }
    return null;
  }

  fmt(t) {
    if (!Number.isFinite(Number(t))) return '—';
    return new Date(Number(t) * 1000).toISOString().slice(0, 16).replace('T', ' ');
  }

  sessionRow(node, tag) {
    const row = el('button', 'sd-row');
    row.type = 'button';
    const dot = el('i');
    const hex = AGENT_HEX[node.agent] || '#f2f3f7';
    dot.style.color = hex;
    dot.style.background = hex;
    const title = el('span', 'row-title', node.title || String(node.id));
    row.append(dot, title);
    if (tag) row.appendChild(el('span', 'row-tag', tag));
    row.addEventListener('click', () => {
      this.setSelection({ kind: 'session', id: String(node.id), label: node.title || String(node.id) });
      if (this.activeEngine) this.activeEngine.focus(this.selection);
    });
    return row;
  }

  isRoutineOrNoiseNode(node) {
    if (!node) return true;
    const cKey = this.clusterKeyFor(node);
    const cluster = cKey ? this.lookupCluster(cKey) : null;
    const role = String((cluster && cluster.role) || node.cluster_role || '').trim().toLowerCase();
    if (role === 'routine') return true;
    if (String(node.source || '').trim().toLowerCase() === 'cron') return true;
    if (Number(node.size || 0) <= 1 && !node.live) return true;
    const routineKeywords = [
      'routine ledger', 'fleet health', 'watchdog', 'daily pulse',
      'daily tidy', 'self-review', 'crumpet-unlock-watch',
      'marketplace deal scan', 'fleet-consolidation-scout', 'dispatcher', 'market desk', 'routine ping'
    ];
    const hay = `${node.title || ''} ${node.project || ''}`.toLowerCase();
    return routineKeywords.some((kw) => hay.includes(kw));
  }

  syncCollisionEngine() {
    const ids = this.collisionItems.map((item) => String(item.id));
    if (this.engines.strata && typeof this.engines.strata.setCollisionIds === 'function') {
      this.engines.strata.setCollisionIds(ids);
    }
  }

  toggleCollisionNode(node, { openWisdom = true } = {}) {
    if (!node || !node.id) return;
    const sid = String(node.id);
    const existingIdx = this.collisionItems.findIndex((item) => String(item.id) === sid);
    if (existingIdx >= 0) {
      this.collisionItems.splice(existingIdx, 1);
      this.wisdom.setCollisionItems(this.collisionItems);
      this.syncCollisionEngine();
      if (!this.dockEl.hidden && !this.detailsEl.hidden) this.renderDetails();
      this.wisdom.setStatus(`Unpinned ${node.title || sid} from Collision Tray (${this.collisionItems.length}/5).`);
      return;
    }
    if (this.collisionItems.length >= 5) {
      this.wisdom.setStatus('Collision Tray is full (5/5). Unpin a marble or click Synthesize collision.');
      if (openWisdom) this.openDock('wisdom', { wisdomMain: true });
      return;
    }
    const canonical = this.nodesById.get(sid) || node;
    this.collisionItems.push({
      id: sid,
      title: String(canonical.title || sid),
      agent: String(canonical.agent || 'hermes'),
      start: Number(canonical.start || 0),
      end: Number(canonical.end || canonical.start || 0),
      cluster_id: canonical.cluster_id
    });
    this.wisdom.setCollisionItems(this.collisionItems);
    this.syncCollisionEngine();
    if (!this.dockEl.hidden && !this.detailsEl.hidden) this.renderDetails();
    this.wisdom.setStatus(
      this.collisionItems.length >= 2
        ? `Pinned ${this.collisionItems.length}/5 marbles — ready to Synthesize collision.`
        : `Pinned 1/5 (${canonical.title || sid}) — Shift+Click 1–4 more marbles.`
    );
    if (openWisdom) this.openDock('wisdom', { wisdomMain: true });
  }

  removeCollisionNode(id) {
    const sid = String(id || '');
    const before = this.collisionItems.length;
    this.collisionItems = this.collisionItems.filter((item) => String(item.id) !== sid);
    if (this.collisionItems.length !== before) {
      this.wisdom.setCollisionItems(this.collisionItems);
      this.syncCollisionEngine();
      if (!this.dockEl.hidden && !this.detailsEl.hidden) this.renderDetails();
    }
  }

  clearCollisionTray() {
    this.collisionItems = [];
    this.wisdom.setCollisionItems([]);
    this.syncCollisionEngine();
    if (!this.dockEl.hidden && !this.detailsEl.hidden) this.renderDetails();
    this.wisdom.setStatus('Collision Tray cleared.');
  }

  findBisociationPartner(anchor) {
    if (!anchor) return null;
    const pinnedSet = new Set(this.collisionItems.map((item) => String(item.id)));
    const anchorId = String(anchor.id);
    const anchorTime = Number(anchor.end || anchor.start || 0);
    const anchorCluster = this.clusterKeyFor(anchor);
    const anchorX = Number.isFinite(anchor.sx) ? Number(anchor.sx) : 0;
    const anchorZ = Number.isFinite(anchor.sz) ? Number(anchor.sz) : 0;
    const candidates = [];

    for (const node of this.nodesById.values()) {
      if (!node || !node.id) continue;
      const sid = String(node.id);
      if (sid === anchorId || pinnedSet.has(sid)) continue;
      if (this.isRoutineOrNoiseNode(node)) continue;
      const diffAgent = String(node.agent || '') !== String(anchor.agent || '');
      const nodeTime = Number(node.end || node.start || 0);
      const gapDays = (anchorTime > 0 && nodeTime > 0) ? Math.abs(anchorTime - nodeTime) / 86400 : 0;
      const farInTime = gapDays > 7;
      if (!diffAgent && !farInTime) continue;

      const diffCluster = this.clusterKeyFor(node) !== anchorCluster;
      const cKey = this.clusterKeyFor(node);
      const cluster = cKey ? this.lookupCluster(cKey) : null;
      const role = String((cluster && cluster.role) || '').toLowerCase();
      const signalBoost = (role === 'unresolved knot' || role === 'core thesis' || role === 'active build') ? 2.0 : 0.6;
      const dist = Math.hypot((Number(node.sx) || 0) - anchorX, (Number(node.sz) || 0) - anchorZ);
      const enabledBoost = this.enabledAgents.has(node.agent) ? 2.5 : 0;
      const score = enabledBoost
        + (diffAgent ? 4.0 : 0)
        + (farInTime ? 3.5 + Math.min(2.0, gapDays / 30) : 0)
        + (diffCluster ? 3.0 : 0)
        + signalBoost
        + Math.min(2.0, dist / 25)
        + Math.min(1.5, Math.log1p(Number(node.size || 0)) * 0.25);
      candidates.push({ node, score, diffAgent, gapDays });
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => b.score - a.score || String(a.node.id).localeCompare(String(b.node.id)));
    const pool = candidates.slice(0, Math.min(6, candidates.length));
    return pool[Math.floor(Math.random() * pool.length)];
  }

  triggerSurpriseCollision() {
    let anchor = null;
    if (this.selection && this.selection.kind === 'session') {
      anchor = this.nodesById.get(this.selection.id) || null;
    }
    if (!anchor && this.collisionItems.length) {
      const last = this.collisionItems[this.collisionItems.length - 1];
      anchor = this.nodesById.get(String(last.id)) || last;
    }
    if (!anchor) {
      for (const node of this.nodesById.values()) {
        if (!this.isRoutineOrNoiseNode(node) && Number(node.size || 0) >= 15) {
          anchor = node;
          break;
        }
      }
    }
    if (!anchor) {
      this.wisdom.setStatus('No eligible signal marbles available for Bisociation Spark.');
      return;
    }

    const pick = this.findBisociationPartner(anchor);
    if (!pick) {
      this.wisdom.setStatus('No distant high-contrast partner found across agents or >7d gap.');
      return;
    }
    const partner = pick.node;
    if (partner.agent && !this.enabledAgents.has(partner.agent)) {
      this.enabledAgents.add(partner.agent);
      for (const engine of Object.values(this.engines)) {
        if (engine) engine.setAgents([...this.enabledAgents]);
      }
      this.renderRailLayers();
    }

    const anchorId = String(anchor.id);
    if (!this.collisionItems.some((item) => String(item.id) === anchorId)) {
      if (this.collisionItems.length >= 5) this.collisionItems.pop();
      this.collisionItems.push({
        id: anchorId,
        title: String(anchor.title || anchorId),
        agent: String(anchor.agent || 'hermes'),
        start: Number(anchor.start || 0),
        end: Number(anchor.end || anchor.start || 0),
        cluster_id: anchor.cluster_id
      });
    }
    if (this.collisionItems.length >= 5) {
      const replaceIdx = this.collisionItems.findIndex((item) => String(item.id) !== anchorId);
      if (replaceIdx >= 0) this.collisionItems.splice(replaceIdx, 1);
    }
    const partnerId = String(partner.id);
    this.collisionItems.push({
      id: partnerId,
      title: String(partner.title || partnerId),
      agent: String(partner.agent || 'hermes'),
      start: Number(partner.start || 0),
      end: Number(partner.end || partner.start || 0),
      cluster_id: partner.cluster_id
    });

    this.wisdom.setCollisionItems(this.collisionItems);
    this.syncCollisionEngine();
    const sparkBits = [];
    if (pick.diffAgent) sparkBits.push(`${anchor.agent || 'agent'} × ${partner.agent || 'agent'}`);
    if (pick.gapDays > 7) sparkBits.push(`${Math.round(pick.gapDays)}d gap`);
    this.wisdom.setStatus(`Bisociation Spark (${sparkBits.join(' · ') || 'cross-cluster'}): ${partner.title || partnerId}`);
    this.openDock('wisdom', { wisdomMain: true });
    if (this.activeEngine && typeof this.activeEngine.flyToSession === 'function') {
      this.activeEngine.flyToSession(partnerId);
    }
  }

  indexSyntheses(items) {
    this.syntheses = Array.isArray(items) ? items : [];
    this.synthesesById.clear();
    this.synthesesByParent.clear();
    for (const s of this.syntheses) {
      if (!s || !s.id) continue;
      this.synthesesById.set(String(s.id), s);
      const parents = Array.isArray(s.parent_session_ids) ? s.parent_session_ids : [];
      for (const pid of parents) {
        const key = String(pid);
        if (!this.synthesesByParent.has(key)) this.synthesesByParent.set(key, []);
        this.synthesesByParent.get(key).push(s);
      }
    }
  }

  syncSynthesesEngine() {
    if (this.engines.strata && typeof this.engines.strata.setSyntheses === 'function') {
      this.engines.strata.setSyntheses(this.syntheses);
    }
  }

  async loadSyntheses() {
    try {
      const data = await fetchJson('/api/syntheses');
      this.indexSyntheses(Array.isArray(data.syntheses) ? data.syntheses : []);
    } catch (_err) {
      this.indexSyntheses([]);
    }
    this.syncSynthesesEngine();
  }

  async onWisdomSaved(minted) {
    this.refreshShelves();
    if (minted && minted.id) {
      const next = [minted, ...this.syntheses.filter((s) => String(s.id) !== String(minted.id))];
      this.indexSyntheses(next);
      this.syncSynthesesEngine();
    }
    await this.loadSyntheses();
    if (minted && minted.id && this.activeEngine && this.activeView === 'strata') {
      this.activeEngine.focus({ kind: 'synthesis', id: String(minted.id), parentIds: minted.parent_session_ids || [] });
    }
  }

  renderDetails() {
    const sel = this.selection;
    const rootEl = this.detailsEl;
    rootEl.replaceChildren();
    if (!sel) {
      this.refresher.clear();
      rootEl.appendChild(el('div', 'search-empty', 'Select a session orb or idea spire to inspect it.'));
      return;
    }
    const badges = el('div', 'sd-badges');
    const badgeLabel = sel.kind === 'cluster'
      ? 'idea cluster'
      : (sel.kind === 'question'
        ? 'standing question'
        : (sel.kind === 'synthesis' ? 'minted synthesis' : 'session'));
    const kindBadge = el('span', `sd-badge${sel.kind === 'question' ? ' question' : (sel.kind === 'synthesis' ? ' synthesis' : '')}`, badgeLabel);
    badges.appendChild(kindBadge);

    if (sel.kind === 'synthesis') {
      this.refresher.clear();
      const synth = this.synthesesById.get(sel.id) || sel.synthesis;
      if (!synth) {
        rootEl.append(el('div', 'sd-title', sel.label), el('div', 'search-empty', 'minted synthesis not found'));
        return;
      }
      if (synth.mode) badges.appendChild(el('span', 'sd-badge', synth.mode));
      if (synth.prompt_style === 'contradiction_resolution') {
        badges.appendChild(el('span', 'sd-badge question', 'contradiction → resolution'));
      }
      rootEl.appendChild(badges);
      rootEl.appendChild(el('h2', 'sd-title', `✦ ${synth.title || sel.label}`));
      if (synth.summary) {
        rootEl.appendChild(el('p', 'sd-summary', synth.summary));
      }
      const dl = el('dl', 'sd-meta');
      const add = (k, v) => { dl.appendChild(el('dt', null, k)); dl.appendChild(el('dd', null, v ?? '—')); };
      add('persona', synth.persona_slug || '—');
      add('parents', `${(synth.parent_session_ids || []).length} sessions`);
      add('created', synth.created_at ? String(synth.created_at).slice(0, 16).replace('T', ' ') : '—');
      rootEl.appendChild(dl);

      const parentIds = Array.isArray(synth.parent_session_ids) ? synth.parent_session_ids : [];
      if (parentIds.length) {
        const section = el('div', 'sd-section');
        section.appendChild(el('h3', 'sd-section-title', 'Walkable thought trail (parents)'));
        for (const pid of parentIds) {
          const pNode = this.nodesById.get(String(pid));
          if (pNode) {
            section.appendChild(this.sessionRow(pNode, pNode.agent || 'parent'));
          } else {
            section.appendChild(el('div', 'search-empty', String(pid)));
          }
        }
        rootEl.appendChild(section);
      }

      const actions = el('div', 'sd-actions');
      const fly = el('button', 'studio-btn', 'Fly to');
      fly.type = 'button';
      fly.addEventListener('click', () => {
        if (this.activeEngine) this.activeEngine.focus(this.selection);
      });
      actions.appendChild(fly);
      if (synth.filename) {
        const openBtn = el('button', 'studio-btn primary', 'Open synthesis artifact');
        openBtn.type = 'button';
        openBtn.addEventListener('click', () => {
          this.openDock('wisdom');
          this.wisdom.openShelf(synth.filename, synth.title || null);
        });
        actions.appendChild(openBtn);
      }
      rootEl.appendChild(actions);
      return;
    }

    if (sel.kind === 'question') {
      this.refresher.clear();
      const q = this.favoriteProblems.find((item) => String(item.id) === sel.id);
      if (!q) {
        rootEl.append(el('div', 'sd-title', sel.label), el('div', 'search-empty', 'standing question not found'));
        return;
      }
      const matches = (this.questionMatches.byQuestion.get(String(q.id)) || [])
        .filter((m) => this.enabledAgents.has(String((m.node && m.node.agent) || 'hermes')));
      const liveHits = matches.filter((m) => m.isLive).length;
      if (liveHits > 0) {
        badges.appendChild(el('span', 'sd-badge live', `● ${liveHits} live`));
      }
      rootEl.appendChild(badges);
      rootEl.appendChild(el('h2', 'sd-title', `◆ ${q.question}`));
      rootEl.appendChild(el(
        'p',
        'sd-summary',
        `${matches.length} gravitationally matched ${matches.length === 1 ? 'session' : 'sessions'}`
          + (liveHits > 0 ? ` (${liveHits} live collision${liveHits === 1 ? '' : 's'})` : '')
      ));
      if (matches.length) {
        const section = el('div', 'sd-section');
        section.appendChild(el('h3', 'sd-section-title', 'Closest colliding sessions'));
        for (const match of matches.slice(0, 12)) {
          const tag = match.isLive ? 'live' : match.node.agent;
          section.appendChild(this.sessionRow(match.node, tag));
        }
        rootEl.appendChild(section);
      } else {
        rootEl.appendChild(el('div', 'search-empty', 'No matching sessions yet — threads light up as sessions touch this question.'));
      }
      this.renderActions('');
      return;
    }

    if (sel.kind === 'session') {
      const node = this.nodesById.get(sel.id);
      if (!node) {
        this.refresher.clear();
        rootEl.append(el('div', 'sd-title', sel.label), el('div', 'search-empty', 'session not found in graph'));
        return;
      }
      if (node.live) badges.appendChild(el('span', 'sd-badge live', '● live'));
      rootEl.appendChild(badges);
      rootEl.appendChild(el('h2', 'sd-title', node.title || sel.label));
      const refresherSlot = el('div', 'sd-refresher-slot');
      rootEl.appendChild(refresherSlot);
      this.refresher.mount(refresherSlot, node);
      if (node.summary && node.summary !== node.title) {
        rootEl.appendChild(el('p', 'sd-summary', node.summary));
      }

      const cKey = this.clusterKeyFor(node);
      const cluster = cKey ? this.lookupCluster(cKey) : null;
      if (cluster) {
        const section = el('div', 'sd-section');
        section.appendChild(el('h3', 'sd-section-title', 'Idea'));
        const pill = el('button', 'sd-cluster-pill', `◆ ${cluster.label || cluster.id}`);
        pill.type = 'button';
        pill.addEventListener('click', () => {
          this.setSelection({ kind: 'cluster', id: String(cluster.id), label: cluster.label });
          if (this.activeEngine) this.activeEngine.focus(this.selection);
        });
        section.appendChild(pill);
        rootEl.appendChild(section);
      }

      this.renderThoughtRhymesSection(rootEl, node);

      const related = (this.neighbors.get(sel.id) || [])
        .map((rel) => ({ ...rel, node: this.nodesById.get(rel.id) }))
        .filter((rel) => rel.node)
        .sort((a, b) => (b.weight || 0) - (a.weight || 0))
        .slice(0, 8);
      if (related.length) {
        const section = el('div', 'sd-section');
        section.appendChild(el('h3', 'sd-section-title', 'Related sessions'));
        for (const rel of related) {
          const tag = rel.kind === 'semantic' ? `${Math.round((rel.weight || 0) * 100)}%` : rel.kind;
          section.appendChild(this.sessionRow(rel.node, tag));
        }
        rootEl.appendChild(section);
      }

      const mintedList = this.synthesesByParent.get(sel.id) || [];
      if (mintedList.length) {
        const section = el('div', 'sd-section');
        section.appendChild(el('h3', 'sd-section-title', 'Walkable thought trails'));
        for (const synth of mintedList) {
          const row = el('button', 'sd-row');
          row.type = 'button';
          const dot = el('i');
          dot.style.color = '#8cf0ff';
          dot.style.background = '#8cf0ff';
          row.append(dot, el('span', 'row-title', `✦ ${synth.title}`), el('span', 'row-tag', synth.mode || 'synthesis'));
          row.addEventListener('click', () => {
            this.setSelection({ kind: 'synthesis', id: String(synth.id), filename: synth.filename, label: synth.title, synthesis: synth });
            if (this.activeEngine) this.activeEngine.focus(this.selection);
          });
          section.appendChild(row);
        }
        rootEl.appendChild(section);
      }

      const techDetails = el('details', 'sd-tech-details');
      const agentLabel = node.agent || '—';
      const projectLabel = node.project || '—';
      const sizeLabel = node.size ?? '—';
      techDetails.appendChild(
        el('summary', 'sd-tech-summary', `Technical details · ${agentLabel} · ${projectLabel} · ${sizeLabel} turns`)
      );
      const techBody = el('div', 'sd-tech-body');
      const dl = el('dl', 'sd-meta');
      const add = (k, v) => { dl.appendChild(el('dt', null, k)); dl.appendChild(el('dd', null, v ?? '—')); };
      add('agent', node.agent);
      add('project', node.project);
      add('start', this.fmt(node.start));
      add('end', this.fmt(node.end));
      add('size', node.size);
      add('source', node.source);
      techBody.appendChild(dl);
      if (node.resume_cmd) {
        techBody.appendChild(el('div', 'sd-resume', node.resume_cmd));
      }
      techDetails.appendChild(techBody);
      rootEl.appendChild(techDetails);

      this.renderActions(node.resume_cmd || '');
      return;
    }

    this.refresher.clear();
    const cluster = this.lookupCluster(sel.id);
    if (!cluster) {
      rootEl.append(el('div', 'sd-title', sel.label), el('div', 'search-empty', 'cluster not found in graph'));
      return;
    }
    const memberIds = new Set(cluster.members || cluster.tether_members || []);
    const numId = Number(String(cluster.id).replace(/^idea:/, ''));
    const members = [];
    for (const node of this.graph.nodes || []) {
      if (memberIds.has(node.id) || memberIds.has(String(node.id))
        || (Number.isFinite(numId) && node.cluster_id === numId)) {
        members.push(node);
      }
    }
    members.sort((a, b) => (b.end || 0) - (a.end || 0));
    const lifecycle = this.computeClusterLifecycle(cluster, members);
    badges.appendChild(el('span', `sd-badge lifecycle lifecycle-${lifecycle.toLowerCase()}`, lifecycle));
    if (cluster.role) {
      const roleSlug = String(cluster.role).toLowerCase().replace(/[^a-z0-9]+/g, '-');
      badges.appendChild(el('span', `sd-badge role role-${roleSlug}`, cluster.role));
    }
    rootEl.appendChild(badges);
    rootEl.appendChild(el('h2', 'sd-title', `◆ ${cluster.label || sel.label}`));
    const agentSummary = Object.entries(cluster.agents || {})
      .sort((a, b) => b[1] - a[1])
      .map(([agent, count]) => `${agent} (${count})`)
      .join(', ');
    rootEl.appendChild(el('p', 'sd-summary', `${cluster.count || 0} sessions${agentSummary ? ` · ${agentSummary}` : ''}`));
    const dl = el('dl', 'sd-meta');
    const add = (k, v) => { dl.appendChild(el('dt', null, k)); dl.appendChild(el('dd', null, v ?? '—')); };
    add('agents', agentSummary || '—');
    add('start', this.fmt(cluster.start));
    add('end', this.fmt(cluster.end));
    add('sessions', cluster.count);
    rootEl.appendChild(dl);

    if (members.length) {
      const section = el('div', 'sd-section');
      section.appendChild(el('h3', 'sd-section-title', 'Supporting sessions'));
      for (const node of members.slice(0, 12)) {
        section.appendChild(this.sessionRow(node, node.live ? 'live' : node.agent));
      }
      rootEl.appendChild(section);
    }
    this.renderActions('');
  }

  renderActions(resumeCmd) {
    const actions = el('div', 'sd-actions');
    const fly = el('button', 'studio-btn', 'Fly to');
    fly.type = 'button';
    fly.addEventListener('click', () => {
      if (this.activeEngine && this.selection) this.activeEngine.focus(this.selection);
    });
    actions.appendChild(fly);
    if (resumeCmd) {
      const copy = el('button', 'studio-btn', 'Copy resume cmd');
      copy.type = 'button';
      copy.addEventListener('click', async () => {
        const ok = await copyText(resumeCmd);
        copy.textContent = ok ? 'Copied ✓' : 'Copy failed';
        setTimeout(() => { copy.textContent = 'Copy resume cmd'; }, 1400);
      });
      actions.appendChild(copy);
    }
    if (this.selection && this.selection.kind === 'session') {
      const node = this.nodesById.get(this.selection.id);
      const isPinned = this.collisionItems.some((item) => String(item.id) === this.selection.id);
      const pinBtn = el('button', 'studio-btn', isPinned ? 'Pinned in collision ✓' : '+ Collision tray');
      pinBtn.type = 'button';
      pinBtn.addEventListener('click', () => {
        if (node) this.toggleCollisionNode(node, { openWisdom: false });
      });
      actions.appendChild(pinBtn);
    }
    const wisdom = el('button', 'studio-btn primary', 'Open in Wisdom Library');
    wisdom.type = 'button';
    wisdom.addEventListener('click', () => this.openDock('wisdom'));
    actions.appendChild(wisdom);
    this.detailsEl.appendChild(actions);
  }

  openDock(tab, { wisdomMain = false } = {}) {
    this.activeDockTab = tab;
    this.dockEl.hidden = false;
    // Compact widths: the dock is an overlay — close the rail so they never
    // cover each other.
    if (window.innerWidth <= 720 && !this.railEl.hidden) {
      this.railEl.hidden = true;
      this.railToggle.setAttribute('aria-expanded', 'false');
    }
    for (const btn of this.root.querySelectorAll('.dock-tab')) {
      const active = btn.dataset.dock === tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    this.detailsEl.hidden = tab !== 'details';
    this.wisdomPaneEl.hidden = tab !== 'wisdom';
    this.renderAwayStrip();
    if (tab === 'details') this.renderDetails();
    // Switching to Wisdom does not force the main view — a shelf reading pane
    // stays put across Details↔Wisdom tab changes. Only an explicit command
    // (or a new selection) returns to main.
    if (tab === 'wisdom' && wisdomMain) this.wisdom.showMain();
    this.syncHighlights();
  }

  computeFallbackAwayBrief() {
    const routineKeywords = [
      'routine ledger', 'fleet health', 'watchdog', 'daily pulse',
      'daily tidy', 'self-review', 'crumpet-unlock-watch',
      'marketplace deal scan', 'fleet-consolidation-scout', 'dispatcher', 'market desk'
    ];
    const nowSec = Math.max(Date.now() / 1000, Number((this.graph && this.graph.generated_at) || 0));
    const candidates = [];
    for (const node of this.snapshotNodes) {
      if (!node || !node.id) continue;
      const cKey = this.clusterKeyFor(node);
      const cluster = cKey ? this.lookupCluster(cKey) : null;
      const role = String((cluster && cluster.role) || '');
      const src = String(node.source || '').trim().toLowerCase();
      const hay = `${node.title || ''} ${node.project || ''}`.toLowerCase();
      if (role.toLowerCase() === 'routine' || src === 'cron' || routineKeywords.some((kw) => hay.includes(kw))) {
        continue;
      }
      const lastTs = Number(node.end || node.start || 0);
      if (!Number.isFinite(lastTs) || lastTs <= 0) continue;
      candidates.push({ lastTs, node, cluster });
    }
    candidates.sort((a, b) => b.lastTs - a.lastTs || String(a.node.id).localeCompare(String(b.node.id)));
    if (!candidates.length) return { gap_hours: 0, gap_detected: false, auto_active: false, threads: [] };
    let gapHours = Math.max(0, (nowSec - candidates[0].lastTs) / 3600);
    let gapDetected = gapHours >= 6;
    if (!gapDetected) {
      const scanUpto = Math.min(candidates.length - 1, 5);
      for (let i = 0; i < scanUpto; i += 1) {
        const pairGap = (candidates[i].lastTs - candidates[i + 1].lastTs) / 3600;
        if (pairGap > 6) {
          gapHours = pairGap;
          gapDetected = true;
          break;
        }
      }
    }
    const threads = candidates.slice(0, 5).map(({ lastTs, node, cluster }) => ({
      id: String(node.id),
      title: String(node.title || node.id),
      agent: String(node.agent || 'hermes'),
      last_activity_at: lastTs,
      cluster_id: cluster ? cluster.id : null,
      cluster_role: String((cluster && cluster.role) || 'Active Build'),
      life_cycle: cluster ? this.computeClusterLifecycle(cluster, [node]) : 'Emerging',
      gap_hours: Math.round(gapHours * 100) / 100
    }));
    return {
      gap_hours: Math.round(gapHours * 100) / 100,
      gap_detected: gapDetected,
      auto_active: gapDetected,
      threads
    };
  }

  async loadAwayBrief({ preserveToggle = false } = {}) {
    let brief = null;
    try {
      brief = await fetchJson('/api/away-brief');
    } catch (_err) {
      brief = this.computeFallbackAwayBrief();
    }
    this.awayBrief = brief || { gap_hours: 0, threads: [] };
    this.awayThreads = Array.isArray(this.awayBrief.threads) ? this.awayBrief.threads : [];
    const gapHours = Number(this.awayBrief.gap_hours || 0);
    if (this.awayToggleBtn) {
      this.awayToggleBtn.hidden = this.awayThreads.length === 0;
      this.awayToggleBtn.textContent = gapHours >= 6
        ? `Since away · ${Math.round(gapHours)}h`
        : 'Since away';
      this.awayToggleBtn.title = 'Highlight 3–5 recent non-routine threads (click to toggle full archive)';
    }
    const shouldActivate = preserveToggle
      ? (this.awayActive && this.awayThreads.length > 0)
      : (this.awayThreads.length > 0 && (gapHours >= 6 || Boolean(this.awayBrief.auto_active)));
    this.setAwayActive(shouldActivate, { openDock: shouldActivate });
  }

  syncAwayEngine() {
    if (!this.activeEngine || typeof this.activeEngine.setAwayFocus !== 'function') return;
    const ids = this.awayActive ? this.awayThreads.map((t) => String(t.id)) : [];
    this.activeEngine.setAwayFocus(ids);
  }

  setAwayActive(active, { openDock = true } = {}) {
    this.awayActive = Boolean(active) && this.awayThreads.length > 0;
    if (this.awayToggleBtn) {
      this.awayToggleBtn.setAttribute('aria-pressed', this.awayActive ? 'true' : 'false');
      this.awayToggleBtn.classList.toggle('active', this.awayActive);
    }
    this.renderAwayStrip();
    this.syncAwayEngine();
    if (this.awayActive && openDock) {
      this.openDock('details');
    } else if (!this.awayActive && !this.selection && !this.dockEl.hidden && this.activeDockTab === 'details') {
      this.dockEl.hidden = true;
      this.syncHighlights();
    }
  }

  selectAwayThread(thread) {
    if (!thread || !thread.id) return;
    const sid = String(thread.id);
    if (thread.agent && !this.enabledAgents.has(thread.agent)) {
      this.enabledAgents.add(thread.agent);
      for (const engine of Object.values(this.engines)) {
        if (engine) engine.setAgents([...this.enabledAgents]);
      }
      this.renderRailLayers();
    }
    this.setSelection({ kind: 'session', id: sid, label: thread.title || sid });
    this.openDock('details');
    if (this.activeEngine) this.activeEngine.focus(this.selection);
  }

  renderAwayStrip() {
    if (!this.awayDockEl) return;
    if (!this.awayActive || !this.awayThreads.length || this.activeDockTab !== 'details') {
      this.awayDockEl.hidden = true;
      this.awayDockEl.replaceChildren();
      return;
    }

    const head = el('div', 'away-strip-head');
    head.appendChild(el('h3', 'away-strip-title', 'Pick up where you left off'));
    const meta = el('div', 'away-strip-meta');
    const gapHours = Number((this.awayBrief && this.awayBrief.gap_hours) || 0);
    const gapText = gapHours >= 6 ? `${gapHours.toFixed(1)}h gap` : 'recent focus';
    meta.appendChild(el('span', 'away-strip-gap', gapText));
    const fullBtn = el('button', 'away-strip-all', 'Full archive');
    fullBtn.type = 'button';
    fullBtn.addEventListener('click', () => this.setAwayActive(false));
    meta.appendChild(fullBtn);
    head.appendChild(meta);

    const list = el('div', 'away-strip-list');
    for (const thread of this.awayThreads) {
      const sid = String(thread.id);
      const item = el('button', 'away-item');
      item.type = 'button';
      if (this.selection && this.selection.kind === 'session' && this.selection.id === sid) {
        item.classList.add('is-selected');
      }
      const dot = el('i', 'away-item-dot');
      const hex = AGENT_HEX[thread.agent] || '#f2f3f7';
      dot.style.color = hex;
      dot.style.background = hex;
      const title = el('span', 'away-item-title', thread.title || sid);
      const tags = el('span', 'away-item-tags');
      if (thread.cluster_role) {
        tags.appendChild(el('span', 'away-item-tag is-role', thread.cluster_role));
      }
      if (thread.life_cycle) {
        tags.appendChild(el('span', 'away-item-tag', thread.life_cycle));
      }
      item.append(dot, title, tags);
      item.addEventListener('click', () => this.selectAwayThread(thread));
      list.appendChild(item);
    }

    this.awayDockEl.replaceChildren(head, list);
    this.awayDockEl.hidden = false;
  }

  toggleTimeline() {
    const open = this.timelineBox.hidden;
    this.timelineBox.hidden = !open;
    this.timelineBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  toggleRail() {
    const open = this.railEl.hidden;
    this.railEl.hidden = !open;
    this.railToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      if (this.liveFeed) this.liveFeed.closePopover();
      this.renderRailLayers();
      this.refreshShelves();
      // On compact screens the rail is an overlay: close the dock so the two
      // never cover each other.
      if (window.innerWidth <= 720) this.dockEl.hidden = true;
    }
  }

  showRailTab(tab) {
    for (const btn of this.root.querySelectorAll('.rail-tab')) {
      const active = btn.dataset.rail === tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    this.railLayers.hidden = tab !== 'layers';
    this.railShelves.hidden = tab !== 'shelves';
    if (tab === 'shelves') this.refreshShelves();
    if (tab === 'layers') this.renderRailLayers();
  }

  renderRailLayers() {
    const pane = this.railLayersControls;
    pane.replaceChildren();

    if (this.activeView === 'strata' && this.engines.strata) {
      pane.appendChild(el('div', 'pane-label', 'Color by'));
      const colorSeg = el('div', 'color-seg');
      for (const [mode, label] of [['value', 'Value'], ['agent', 'Agent']]) {
        const btn = el('button', 'color-seg-btn', label);
        btn.type = 'button';
        const active = this.colorMode === mode;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        btn.addEventListener('click', () => this.setColorMode(mode));
        colorSeg.appendChild(btn);
      }
      pane.appendChild(colorSeg);

      pane.appendChild(el('div', 'pane-label', 'Time strata'));
      (this.engines.strata.bands || []).forEach((band, i) => {
        const row = el('button', 'band-row');
        row.type = 'button';
        const swatch = el('i');
        const label = el('span', null, band.label);
        const count = el('span', 'band-count', String(band.count));
        row.append(swatch, label, count);
        if (this.strataDepth && this.strataDepth.index === i) row.classList.add('active');
        row.addEventListener('click', () => {
          this.insideBand = i;
          if (this.perspective === 'inside' && this.activeEngine
              && typeof this.activeEngine.setPerspective === 'function') {
            this.activeEngine.setPerspective('inside', null, i);
          } else {
            this.engines.strata.focusBand(i);
          }
        });
        pane.appendChild(row);
      });
    } else if (this.activeView === 'gps' && this.engines.gps) {
      pane.appendChild(el('div', 'pane-label', 'Layout'));
      const layouts = [['semantic', 'Semantic'], ['ring', 'Ring'], ['ideas', 'Ideas']];
      for (const [mode, label] of layouts) {
        const row = el('button', 'band-row', label);
        row.type = 'button';
        if (this.gpsContext.layout === mode) row.classList.add('active');
        row.addEventListener('click', () => this.engines.gps.setLayout(mode));
        pane.appendChild(row);
      }
      const skin = el('button', 'agent-chip',
        `World Skin: ${this.gpsContext.skin === 'ready' ? 'on' : 'off'}`);
      skin.type = 'button';
      skin.style.marginTop = '6px';
      skin.setAttribute('aria-pressed', this.gpsContext.skin === 'ready' ? 'true' : 'false');
      skin.addEventListener('click', async () => {
        await this.engines.gps.toggleSkin();
        this.renderRailLayers();
      });
      pane.appendChild(skin);
    } else {
      pane.appendChild(el('div', 'search-empty', 'Engine loading…'));
    }

    pane.appendChild(el('div', 'pane-label', 'Agents'));
    const chips = el('div', 'agent-chips');
    for (const agent of ALL_AGENTS) {
      const chip = el('button', 'agent-chip');
      chip.type = 'button';
      const dot = el('i');
      const hex = AGENT_HEX[agent];
      dot.style.color = hex;
      dot.style.background = hex;
      chip.append(dot, document.createTextNode(agent));
      const on = this.enabledAgents.has(agent);
      chip.setAttribute('aria-pressed', on ? 'true' : 'false');
      chip.addEventListener('click', () => this.toggleAgent(agent));
      chips.appendChild(chip);
    }
    pane.appendChild(chips);
    this.renderRailQuestions();
  }

  recomputeQuestionMatches() {
    if (!this.questionMatcher) return;
    const combined = [...this.nodesById.values()];
    this.questionMatches = this.questionMatcher.match(
      this.favoriteProblems,
      combined,
      this.clustersById
    );
    if (this.selection && this.selection.kind === 'question') {
      const matches = this.questionMatches.byQuestion.get(this.selection.id) || [];
      this.selection.sessionIds = matches.slice(0, 12).map((m) => m.id);
      this.wisdom.setSelection(this.selection);
    }
  }

  syncFavoriteProblemsEngine() {
    if (this.engines.strata && typeof this.engines.strata.setFavoriteProblems === 'function') {
      this.engines.strata.setFavoriteProblems(this.favoriteProblems);
    }
  }

  setQuestionError(message) {
    if (!this.questionErrorEl) return;
    const text = String(message || '').trim();
    this.questionErrorEl.textContent = text;
    this.questionErrorEl.hidden = !text;
  }

  async loadFavoriteProblems() {
    try {
      const data = await fetchJson('/api/favorite-problems');
      this.favoriteProblemsAvailable = true;
      this.favoriteProblems = Array.isArray(data.questions) ? data.questions : [];
      this.favoriteProblemsConfig = {
        minRecommended: Number(data.min_recommended || 5),
        maxCount: Number(data.max_count || 12)
      };
      this.setQuestionError('');
    } catch (_err) {
      this.favoriteProblemsAvailable = false;
      this.favoriteProblems = [];
    }
    this.recomputeQuestionMatches();
    this.syncFavoriteProblemsEngine();
    this.renderRailQuestions();
  }

  async addFavoriteProblem() {
    if (!this.questionInputEl) return;
    const text = this.questionInputEl.value.trim();
    if (!text) return;
    this.setQuestionError('');
    this.questionInputEl.disabled = true;
    if (this.questionAddBtn) this.questionAddBtn.disabled = true;
    try {
      const data = await fetchJson('/api/favorite-problems', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'add', question: text })
      });
      this.favoriteProblems = Array.isArray(data.questions) ? data.questions : [];
      this.questionInputEl.value = '';
      this.recomputeQuestionMatches();
      this.syncFavoriteProblemsEngine();
      this.renderRailQuestions();
    } catch (error) {
      this.setQuestionError(error instanceof Error ? error.message : String(error));
    } finally {
      this.questionInputEl.disabled = false;
      this.renderRailQuestions();
      this.questionInputEl.focus();
    }
  }

  async deleteFavoriteProblem(id) {
    const qid = String(id || '');
    if (!qid) return;
    this.setQuestionError('');
    try {
      const data = await fetchJson('/api/favorite-problems', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'delete', id: qid })
      });
      this.favoriteProblems = Array.isArray(data.questions) ? data.questions : [];
      if (this.selection && this.selection.kind === 'question' && this.selection.id === qid) {
        this.selection = null;
        this.wisdom.setSelection(null);
        this.renderDetails();
      }
      this.recomputeQuestionMatches();
      this.syncFavoriteProblemsEngine();
      this.renderRailQuestions();
    } catch (error) {
      this.setQuestionError(error instanceof Error ? error.message : String(error));
    }
  }

  async focusFavoriteProblem(q) {
    if (!q || !q.id) return;
    if (this.activeView !== 'strata') {
      await this.switchView('strata');
    }
    this.setSelection({ kind: 'question', id: String(q.id), label: q.question });
    this.openDock('details');
    if (this.activeEngine) this.activeEngine.focus(this.selection);
    if (window.innerWidth <= 720) {
      this.railEl.hidden = true;
      this.railToggle.setAttribute('aria-expanded', 'false');
    }
  }

  renderRailQuestions() {
    if (!this.questionListEl) return;
    const count = this.favoriteProblems.length;
    const maxCount = this.favoriteProblemsConfig.maxCount || 12;
    if (this.questionsCountEl) {
      this.questionsCountEl.textContent = `${count}/${maxCount}`;
    }
    const atLimit = !this.favoriteProblemsAvailable || count >= maxCount;
    if (this.questionAddBtn) this.questionAddBtn.disabled = atLimit;
    if (this.questionInputEl) {
      this.questionInputEl.disabled = !this.favoriteProblemsAvailable || count >= maxCount;
      this.questionInputEl.placeholder = count >= maxCount
        ? '12 standing questions pinned'
        : 'Pin a standing question…';
    }

    this.questionListEl.replaceChildren();
    if (!this.favoriteProblemsAvailable) {
      this.questionListEl.appendChild(el('div', 'search-empty', 'Standing Questions API unavailable (static mode).'));
      return;
    }
    if (!count) {
      this.questionListEl.appendChild(el('div', 'search-empty', 'Pin 5–12 open questions to form gravity wells.'));
      return;
    }

    for (const q of this.favoriteProblems) {
      const qid = String(q.id);
      const row = el('div', 'question-row');
      if (this.selection && this.selection.kind === 'question' && this.selection.id === qid) {
        row.classList.add('is-selected');
      }

      const main = el('button', 'question-row-main');
      main.type = 'button';
      const title = el('span', 'question-row-title', q.question);
      const matches = (this.questionMatches.byQuestion.get(qid) || [])
        .filter((m) => this.enabledAgents.has(String((m.node && m.node.agent) || 'hermes')));
      const liveHits = matches.filter((m) => m.isLive).length;
      const countText = liveHits > 0 ? `${matches.length} · ${liveHits} live` : String(matches.length);
      const badge = el('span', `question-row-count${liveHits > 0 ? ' has-live' : ''}`, countText);
      main.append(title, badge);
      main.addEventListener('click', () => this.focusFavoriteProblem(q));

      const remove = el('button', 'question-remove-btn', '×');
      remove.type = 'button';
      remove.title = 'Remove standing question';
      remove.setAttribute('aria-label', `Remove standing question: ${q.question}`);
      remove.addEventListener('click', (event) => {
        event.stopPropagation();
        this.deleteFavoriteProblem(qid);
      });

      row.append(main, remove);
      this.questionListEl.appendChild(row);
    }
  }

  setColorMode(mode) {
    if (mode !== 'value' && mode !== 'agent') return;
    this.colorMode = mode;
    if (this.engines.strata && typeof this.engines.strata.setColorMode === 'function') {
      this.engines.strata.setColorMode(mode);
    }
    this.renderRailLayers();
  }

  computeClusterLifecycle(cluster, members) {
    const now = (this.graph && this.graph.generated_at) || Date.now() / 1000;
    let minStart = Number(cluster.start || now);
    let maxEnd = Number(cluster.end || minStart);
    if (members && members.length) {
      minStart = Infinity;
      maxEnd = -Infinity;
      for (const m of members) {
        const s = Number(m.start || m.end || now);
        const e = Number(m.end || m.start || now);
        if (s < minStart) minStart = s;
        if (e > maxEnd) maxEnd = e;
      }
    }
    const activeDays = Math.max(0, (now - maxEnd) / 86400);
    const spanDays = Math.max(0, (maxEnd - minStart) / 86400);
    if (activeDays <= 7) return spanDays < 21 ? 'Emerging' : 'Peaking';
    if (activeDays <= 30) return 'Cooling';
    return 'Dormant';
  }

  toggleAgent(agent) {
    if (this.enabledAgents.has(agent)) this.enabledAgents.delete(agent);
    else this.enabledAgents.add(agent);
    for (const engine of Object.values(this.engines)) {
      if (engine) engine.setAgents([...this.enabledAgents]);
    }
    this.renderRailLayers();
  }

  async refreshShelves() {
    const pane = this.railShelves;
    pane.replaceChildren(el('div', 'search-empty', 'Loading shelves…'));
    let shelves = [];
    try {
      const data = await fetchJson('/api/shelves');
      shelves = Array.isArray(data.shelves) ? data.shelves : [];
    } catch (_err) {
      pane.replaceChildren(el('div', 'search-empty', 'Shelf API unavailable (static mode).'));
      return;
    }
    pane.replaceChildren();
    if (!shelves.length) {
      pane.appendChild(el('div', 'search-empty', 'No saved shelf artifacts yet.'));
      return;
    }
    for (const shelf of shelves) {
      const row = el('button', 'shelf-row');
      row.type = 'button';
      row.appendChild(el('span', null, shelf.title || shelf.filename));
      const meta = el('span', 'shelf-meta',
        `${shelf.filename} · ${Math.round((shelf.bytes || 0) / 1024)}kb`);
      row.appendChild(meta);
      row.addEventListener('click', () => {
        this.openDock('wisdom');
        this.wisdom.openShelf(shelf.filename, shelf.title || null);
        if (window.innerWidth <= 720) {
          this.railEl.hidden = true;
          this.railToggle.setAttribute('aria-expanded', 'false');
        }
      });
      pane.appendChild(row);
    }
  }

  // ---- Single-Marble Hold-Up Reveal ---------------------------------------
  handleStrataHover(info) {
    if (!info || info.id === undefined || info.id === null || this.activeView !== 'strata') {
      this.clearHoldUp();
      return;
    }
    const sid = String(info.id);
    this.hoverScreen = { x: Number(info.x || 0), y: Number(info.y || 0) };
    this.hoverNode = info.node || this.nodesById.get(sid) || null;
    if (sid === this.hoverVisibleId) {
      this.positionHoldUp(this.hoverScreen.x, this.hoverScreen.y);
      return;
    }
    if (sid === this.hoverPendingId) return;
    if (this.hoverTimer) {
      clearTimeout(this.hoverTimer);
      this.hoverTimer = null;
    }
    if (this.holdupEl) {
      this.holdupEl.hidden = true;
      this.holdupEl.setAttribute('aria-hidden', 'true');
    }
    this.hoverVisibleId = null;
    this.hoverPendingId = sid;
    this.hoverTimer = setTimeout(() => {
      this.hoverTimer = null;
      this.showHoldUp(sid);
    }, HOVER_REVEAL_DELAY_MS);
  }

  clearHoldUp() {
    if (this.hoverTimer) {
      clearTimeout(this.hoverTimer);
      this.hoverTimer = null;
    }
    this.hoverPendingId = null;
    this.hoverVisibleId = null;
    this.hoverNode = null;
    if (this.holdupEl) {
      this.holdupEl.hidden = true;
      this.holdupEl.setAttribute('aria-hidden', 'true');
      this.holdupEl.replaceChildren();
    }
  }

  positionHoldUp(x, y) {
    if (!this.holdupEl || this.holdupEl.hidden) return;
    const margin = 12;
    const rect = this.holdupEl.getBoundingClientRect();
    const width = rect.width || 256;
    const height = rect.height || 104;
    let left = x + 18;
    let top = y - height - 16;
    if (left + width > window.innerWidth - margin) {
      left = x - width - 18;
    }
    if (top < margin) {
      top = y + 18;
    }
    left = Math.max(margin, Math.min(window.innerWidth - width - margin, left));
    top = Math.max(margin, Math.min(window.innerHeight - height - margin, top));
    this.holdupEl.style.left = `${Math.round(left)}px`;
    this.holdupEl.style.top = `${Math.round(top)}px`;
  }

  showHoldUp(sessionId) {
    if (!this.holdupEl || this.hoverPendingId !== sessionId || this.activeView !== 'strata') return;
    const node = this.nodesById.get(sessionId) || this.hoverNode;
    if (!node) {
      this.clearHoldUp();
      return;
    }

    // Read ONLY client cache + local node metadata; never fire POST /api/refresh-session on hover.
    const cached = (this.refresher && this.refresher.cache instanceof Map)
      ? (this.refresher.cache.get(sessionId) || null)
      : null;
    const cKey = this.clusterKeyFor(node);
    const cluster = cKey ? this.lookupCluster(cKey) : null;
    const agent = String(node.agent || 'hermes');
    const hex = AGENT_HEX[agent] || '#f5b85c';
    const relTime = formatRelativeAge(node, this.graph && this.graph.generated_at);

    const head = el('div', 'holdup-head');
    const agentWrap = el('span', 'holdup-agent-wrap');
    const dot = el('i', 'holdup-dot');
    dot.style.color = hex;
    dot.style.background = hex;
    agentWrap.append(dot, el('span', 'holdup-agent', agent));
    head.append(agentWrap, el('span', `holdup-time${node.live ? ' is-live' : ''}`, relTime));

    const body = el('div', 'holdup-body');
    const textCol = el('div', 'holdup-text');
    textCol.appendChild(el('div', 'holdup-title', node.title || sessionId));

    const cachedHook = cached && String(cached.value_hook || cached.plot || cached.goal || '').trim();
    const fallbackSummary = node.summary && node.summary !== node.title
      ? truncateCardText(node.summary, 110)
      : '';
    if (cachedHook) {
      textCol.appendChild(el('div', 'holdup-hook is-cached', truncateCardText(cachedHook, 120)));
    } else if (fallbackSummary) {
      textCol.appendChild(el('div', 'holdup-hook', fallbackSummary));
    }

    const metaBits = [];
    if (cluster && cluster.role) metaBits.push(String(cluster.role));
    const lifeCycle = (cached && cached.narrative_state)
      ? String(cached.narrative_state)
      : (cluster ? this.computeClusterLifecycle(cluster, [node]) : '');
    if (lifeCycle) metaBits.push(lifeCycle);
    if (!cachedHook && !fallbackSummary && node.project && node.project !== 'unknown') {
      metaBits.push(String(node.project));
    }
    if (metaBits.length) {
      const metaRow = el('div', 'holdup-meta');
      for (const bit of metaBits.slice(0, 3)) {
        metaRow.appendChild(el('span', 'holdup-pill', bit));
      }
      textCol.appendChild(metaRow);
    }
    body.appendChild(textCol);

    const mediaUrls = cached && Array.isArray(cached.media_urls) ? cached.media_urls : [];
    const firstMediaUrl = mediaUrls.map(isSafePreviewUrl).find(Boolean);
    if (firstMediaUrl) {
      const thumbWrap = el('div', 'holdup-thumb-wrap');
      const img = el('img', 'holdup-thumb');
      img.src = firstMediaUrl;
      img.alt = '';
      img.decoding = 'async';
      img.addEventListener('error', () => thumbWrap.remove());
      thumbWrap.appendChild(img);
      body.appendChild(thumbWrap);
    }

    this.holdupEl.replaceChildren(head, body);
    this.holdupEl.hidden = false;
    this.holdupEl.setAttribute('aria-hidden', 'false');
    this.hoverVisibleId = sessionId;
    this.positionHoldUp(this.hoverScreen.x, this.hoverScreen.y);
  }

  // ---- Cross-Session Thought Rhymes ---------------------------------------
  computeLocalThoughtRhymes(anchorNode, limit = 3) {
    if (!anchorNode || !anchorNode.id) return [];
    const sid = String(anchorNode.id);
    const anchorAgent = String(anchorNode.agent || '').trim().toLowerCase();
    const anchorTs = Number(anchorNode.end || anchorNode.start || 0);
    const anchorCluster = this.clusterKeyFor(anchorNode);
    const anchorClusterObj = anchorCluster ? this.lookupCluster(anchorCluster) : null;
    const anchorProject = String(anchorNode.project || '').trim().toLowerCase();
    const anchorTokens = tokenizeRhymeNode(anchorNode);

    const directEdges = new Map();
    const anchorNeighborIds = new Set();
    for (const rel of this.neighbors.get(sid) || []) {
      const nid = String(rel.id || '');
      if (!nid || nid === sid) continue;
      anchorNeighborIds.add(nid);
      if (!directEdges.has(nid)) directEdges.set(nid, []);
      directEdges.get(nid).push({ kind: String(rel.kind || 'semantic'), weight: Number(rel.weight || 0.5) });
    }

    const bridgeWeights = new Map();
    if (anchorClusterObj && Array.isArray(anchorClusterObj.bridges)) {
      for (const b of anchorClusterObj.bridges) {
        if (!b || !b.target) continue;
        const tKey = String(b.target).replace(/^idea:/, '');
        const w = Number(b.weight || 0.25);
        bridgeWeights.set(tKey, Math.max(bridgeWeights.get(tKey) || 0, Number.isFinite(w) ? w : 0.25));
      }
    }

    const candidates = [];
    for (const cand of this.nodesById.values()) {
      if (!cand || !cand.id) continue;
      const cid = String(cand.id);
      if (cid === sid || this.isRoutineOrNoiseNode(cand)) continue;
      const candAgent = String(cand.agent || '').trim().toLowerCase();
      const diffAgent = Boolean(anchorAgent && candAgent && candAgent !== anchorAgent);
      const candTs = Number(cand.end || cand.start || 0);
      const gapDays = (anchorTs > 0 && candTs > 0) ? Math.abs(anchorTs - candTs) / 86400 : 0;
      const farInTime = gapDays > RHYME_MIN_GAP_DAYS;
      if (!diffAgent && !farInTime) continue;

      let edgeScore = 0;
      const reasons = [];
      const edgesForCand = directEdges.get(cid);
      if (edgesForCand && edgesForCand.length) {
        let bestKind = '';
        for (const e of edgesForCand) {
          if (e.kind === 'semantic') {
            edgeScore += 5.0 * Math.max(0.25, Math.min(1.5, e.weight));
            bestKind = 'semantic edge';
          } else if (e.kind === 'parent') {
            edgeScore += 4.5;
            if (!bestKind) bestKind = 'thought trail';
          } else {
            edgeScore += 2.2 * Math.max(0.3, Math.min(1.2, e.weight));
            if (!bestKind) bestKind = e.kind.replace(/_/g, ' ');
          }
        }
        if (bestKind) reasons.push(bestKind);
      }

      let sharedNeighborCount = 0;
      for (const rel of this.neighbors.get(cid) || []) {
        const nid = String(rel.id || '');
        if (nid && nid !== sid && nid !== cid && anchorNeighborIds.has(nid)) {
          sharedNeighborCount += 1;
        }
      }
      if (sharedNeighborCount > 0) {
        edgeScore += Math.min(2.4, 0.8 * sharedNeighborCount);
        if (!edgesForCand) {
          reasons.push(`${sharedNeighborCount} shared link${sharedNeighborCount === 1 ? '' : 's'}`);
        }
      }

      const candTokens = tokenizeRhymeNode(cand);
      const sharedTokens = [];
      for (const tok of anchorTokens) {
        if (candTokens.has(tok)) sharedTokens.push(tok);
      }
      let tokenScore = 0;
      if (sharedTokens.length) {
        const unionSize = new Set([...anchorTokens, ...candTokens]).size || 1;
        const jaccard = sharedTokens.length / unionSize;
        tokenScore = Math.min(5.5, sharedTokens.length * 1.2 + jaccard * 4.5);
        reasons.push(`${sharedTokens.length} shared term${sharedTokens.length === 1 ? '' : 's'}`);
      }

      const candCluster = this.clusterKeyFor(cand);
      let clusterScore = 0;
      if (anchorCluster && candCluster && anchorCluster === candCluster) {
        clusterScore += 2.4;
        reasons.push('same idea cluster');
      } else if (candCluster && bridgeWeights.has(candCluster)) {
        clusterScore += 1.5 * bridgeWeights.get(candCluster);
        reasons.push('bridged cluster');
      }

      const candProject = String(cand.project || '').trim().toLowerCase();
      let projectScore = 0;
      if (anchorProject && anchorProject !== 'unknown' && candProject === anchorProject) {
        projectScore += 1.8;
        if (!edgesForCand) reasons.push('same project');
      }

      const semanticScore = edgeScore + tokenScore + clusterScore + projectScore;
      if (semanticScore <= 0) continue;

      const totalScore = semanticScore
        + (diffAgent ? 0.85 : 0)
        + (farInTime ? Math.min(1.4, gapDays / 30) : 0);
      if (diffAgent) reasons.push('cross-agent');
      if (farInTime) reasons.push(`${Math.round(gapDays)}d apart`);

      candidates.push({
        score: totalScore,
        gapDays,
        rhyme: {
          id: cid,
          title: String(cand.title || cid),
          agent: String(cand.agent || 'hermes'),
          project: String(cand.project || ''),
          start: cand.start,
          end: cand.end,
          cluster_id: cand.cluster_id,
          score: Math.round(totalScore * 1000) / 1000,
          cross_agent: diffAgent,
          gap_days: Math.round(gapDays * 100) / 100,
          time_gap_label: formatRhymeGapLabel(anchorTs, candTs),
          reasons: reasons.slice(0, 4),
          shared_terms: sharedTokens.sort().slice(0, 5)
        }
      });
    }

    candidates.sort((a, b) => b.score - a.score || b.gapDays - a.gapDays || a.rhyme.id.localeCompare(b.rhyme.id));
    return candidates.slice(0, limit).map((c) => c.rhyme);
  }

  renderThoughtRhymesList(listEl, rhymes) {
    listEl.replaceChildren();
    if (!Array.isArray(rhymes) || !rhymes.length) {
      listEl.appendChild(el('div', 'search-empty', 'No cross-month or cross-agent rhymes found yet.'));
      return;
    }

    for (const rhyme of rhymes.slice(0, 3)) {
      const rid = String(rhyme.id);
      const targetNode = this.nodesById.get(rid) || {
        id: rid,
        title: rhyme.title || rid,
        agent: rhyme.agent || 'hermes',
        start: rhyme.start,
        end: rhyme.end,
        cluster_id: rhyme.cluster_id
      };
      const agent = String(rhyme.agent || targetNode.agent || 'hermes');
      const hex = AGENT_HEX[agent] || '#f2f3f7';

      const card = el('div', 'rhyme-card');

      const top = el('div', 'rhyme-card-top');
      const agentPill = el('span', 'rhyme-agent-pill');
      const dot = el('i', 'rhyme-agent-dot');
      dot.style.color = hex;
      dot.style.background = hex;
      agentPill.append(dot, document.createTextNode(agent));
      top.appendChild(agentPill);

      if (rhyme.time_gap_label) {
        top.appendChild(el('span', 'rhyme-gap-pill', String(rhyme.time_gap_label)));
      }
      card.appendChild(top);

      card.appendChild(el('div', 'rhyme-title', rhyme.title || rid));

      const detailBits = [];
      if (Array.isArray(rhyme.reasons) && rhyme.reasons.length) {
        detailBits.push(rhyme.reasons.slice(0, 2).join(' · '));
      }
      if (Array.isArray(rhyme.shared_terms) && rhyme.shared_terms.length) {
        detailBits.push(rhyme.shared_terms.slice(0, 3).join(', '));
      }
      if (detailBits.length) {
        card.appendChild(el('div', 'rhyme-reasons', detailBits.join(' — ')));
      }

      const actions = el('div', 'rhyme-actions');
      const jumpBtn = el('button', 'rhyme-btn is-jump', 'Jump');
      jumpBtn.type = 'button';
      jumpBtn.addEventListener('click', () => {
        if (agent && !this.enabledAgents.has(agent)) {
          this.enabledAgents.add(agent);
          for (const engine of Object.values(this.engines)) {
            if (engine) engine.setAgents([...this.enabledAgents]);
          }
          this.renderRailLayers();
        }
        this.setSelection({ kind: 'session', id: rid, label: rhyme.title || rid });
        this.flyToSession(rid);
      });

      const isPinned = this.collisionItems.some((item) => String(item.id) === rid);
      const collideBtn = el('button', `rhyme-btn is-collide${isPinned ? ' is-pinned' : ''}`, isPinned ? 'Pinned ✓' : '+ Collide');
      collideBtn.type = 'button';
      collideBtn.addEventListener('click', () => {
        this.toggleCollisionNode(targetNode, { openWisdom: false });
      });

      actions.append(jumpBtn, collideBtn);
      card.appendChild(actions);
      listEl.appendChild(card);
    }
  }

  renderThoughtRhymesSection(rootEl, node) {
    const sid = String(node.id);
    const section = el('div', 'sd-section sd-rhymes-section');
    const head = el('div', 'sd-rhymes-head');
    head.appendChild(el('h3', 'sd-section-title', 'Thought Rhymes'));
    head.appendChild(el('p', 'sd-rhymes-lead', 'You explored a similar thread…'));
    section.appendChild(head);

    const listEl = el('div', 'sd-rhymes-list');
    section.appendChild(listEl);
    rootEl.appendChild(section);

    if (this.thoughtRhymesCache.has(sid)) {
      this.renderThoughtRhymesList(listEl, this.thoughtRhymesCache.get(sid));
      return;
    }

    const fallbackRhymes = this.computeLocalThoughtRhymes(node, 3);
    this.renderThoughtRhymesList(listEl, fallbackRhymes);

    const token = ++this.thoughtRhymesToken;
    fetchJson(`/api/thought-rhymes?session_id=${encodeURIComponent(sid)}&limit=3`)
      .then((data) => {
        const rhymes = Array.isArray(data && data.rhymes) ? data.rhymes : [];
        this.thoughtRhymesCache.set(sid, rhymes);
        if (token !== this.thoughtRhymesToken) return;
        if (!this.selection || this.selection.kind !== 'session' || this.selection.id !== sid) return;
        if (this.dockEl.hidden || this.detailsEl.hidden) return;
        this.renderThoughtRhymesList(listEl, rhymes);
      })
      .catch(() => {
        this.thoughtRhymesCache.set(sid, fallbackRhymes);
      });
  }
}

new StudioShell();
