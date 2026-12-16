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

const AGENT_HEX = { hermes: '#39d98a', devin: '#67a8ff', claude: '#c783ff', aside: '#ff9e5e' };
const ALL_AGENTS = ['hermes', 'devin', 'claude', 'aside'];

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
    this.railShelves = $('rail-shelves');
    this.commandEl = $('studio-command');
    this.timelineBox = $('studio-timeline');
    this.timelineBtn = $('cmd-timeline');
    this.dockEl = $('studio-dock');
    this.detailsEl = $('dock-details');
    this.wisdomPaneEl = $('dock-wisdom');
    this.perspectiveBtn = $('cmd-perspective');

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

    this.wisdom = new WisdomDrawer(this.root.querySelector('#wisdom-drawer'), {
      onSaved: () => this.refreshShelves(),
      resolveSession: (id) => this.nodesById.get(String(id))
        || this.nodesById.get(String(id).replace(/^idea:/, ''))
        || null,
      onHighlight: (ids, accent) => this.highlightSessions(ids, accent),
      onFlyTo: (id) => this.flyToSession(id)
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
    this.perspectiveBtn.addEventListener('click', () => {
      this.setPerspective(this.perspective === 'inside' ? 'survey' : 'inside');
    });
    this.timelineBtn.addEventListener('click', () => this.toggleTimeline());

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
    if (this.selection && this.selection.kind === 'session'
        && this.liveNodesById.has(this.selection.id)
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
    await this.switchView(targetView, { replace: false });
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
      live: () => (this.liveFeed ? this.liveFeed.getState() : null)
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
        onDepth: (d) => this.onDepth(d)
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
      return engine;
    });
    return this.bootPromises[view];
  }

  async switchView(view, { replace = true } = {}) {
    if (view !== 'strata' && view !== 'gps') return;
    if (!this.graph || (view === this.activeView && this.pendingView === null)) return;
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
    const kind = sel.kind === 'cluster' ? 'cluster' : 'session';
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
    const kindBadge = el('span', 'sd-badge', sel.kind === 'cluster' ? 'idea cluster' : 'session');
    badges.appendChild(kindBadge);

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
    const wisdom = el('button', 'studio-btn primary', 'Open in Wisdom Library');
    wisdom.type = 'button';
    wisdom.addEventListener('click', () => this.openDock('wisdom'));
    actions.appendChild(wisdom);
    this.detailsEl.appendChild(actions);
  }

  openDock(tab, { wisdomMain = false } = {}) {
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
    if (tab === 'details') this.renderDetails();
    // Switching to Wisdom does not force the main view — a shelf reading pane
    // stays put across Details↔Wisdom tab changes. Only an explicit command
    // (or a new selection) returns to main.
    if (tab === 'wisdom' && wisdomMain) this.wisdom.showMain();
    this.syncHighlights();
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
    const pane = this.railLayers;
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
}

new StudioShell();
