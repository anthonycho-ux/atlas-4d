// Atlas 4D Studio — Two-speed real-time live feed controller.
// Fast lane: SSE /api/live-stream (fallback: 10s polling /api/live-delta).
// Slow lane: explicit Refresh map -> POST /api/refresh-graph + /api/refresh-status.
// All DOM rendering uses createElement/textContent only (zero innerHTML).

const AGENT_HEX = {
  hermes: '#39d98a',
  devin: '#67a8ff',
  claude: '#c783ff',
  aside: '#ff9e5e'
};

const POLL_INTERVAL_MS = 10000;
const SSE_RECONNECT_MS = 60000;
const REFRESH_POLL_MS = 1200;
const REFRESH_TIMEOUT_MS = 300000;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function formatRelativeTime(unixSec, nowSec) {
  const ts = Number(unixSec);
  const now = Number(nowSec || Date.now() / 1000);
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const diff = Math.max(0, Math.round(now - ts));
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function normalizeSession(raw) {
  const id = String(raw && raw.id !== undefined ? raw.id : '');
  const start = Number(raw && raw.start);
  const end = Number(raw && raw.end);
  const size = Number(raw && raw.size);
  return {
    id,
    agent: String((raw && raw.agent) || 'hermes'),
    title: String((raw && raw.title) || id || 'Untitled session'),
    project: String((raw && raw.project) || ''),
    start: Number.isFinite(start) ? start : 0,
    end: Number.isFinite(end) ? end : (Number.isFinite(start) ? start : 0),
    live: Boolean(raw && raw.live),
    size: Number.isFinite(size) && size > 0 ? size : 1,
    source: String((raw && raw.source) || 'live-delta'),
    isLiveDelta: true
  };
}

export class LiveFeedController {
  constructor({
    brandEl,
    rootEl,
    getGraphGeneratedAt = () => 0,
    isSnapshotNode = () => false,
    onDelta = null,
    onSelectSession = null,
    onGraphRefreshed = null,
    onPopoverToggle = null
  }) {
    this.brandEl = brandEl;
    this.rootEl = rootEl || document.body;
    this.getGraphGeneratedAt = getGraphGeneratedAt;
    this.isSnapshotNode = isSnapshotNode;
    this.onDelta = onDelta;
    this.onSelectSession = onSelectSession;
    this.onGraphRefreshed = onGraphRefreshed;
    this.onPopoverToggle = onPopoverToggle;

    this.sessions = [];
    this.sessionsById = new Map();
    this.counts = {};
    this.newCount = 0;
    this.activeCount = 0;
    this.liveCount = 0;
    this.serverTime = null;
    this.elapsedMs = null;
    this.transportMode = 'connecting'; // 'connecting' | 'sse' | 'poll' | 'offline'
    this.refreshState = 'idle';        // 'idle' | 'running' | 'error'
    this.popoverOpen = false;
    this.destroyed = false;

    this.eventSource = null;
    this.pollTimer = null;
    this.reconnectTimer = null;
    this.refreshTimer = null;
    this.refreshFeedbackTimer = null;

    this.statusBtn = null;
    this.statusDot = null;
    this.statusLabel = null;
    this.refreshBtn = null;
    this.popoverEl = null;
    this.popoverListEl = null;
    this.popoverMetaEl = null;

    this._onDocPointerDown = (event) => {
      if (!this.popoverOpen) return;
      const target = event.target;
      if (target && (this.popoverEl.contains(target) || this.statusBtn.contains(target))) return;
      this.closePopover();
    };
    this._onDocKeyDown = (event) => {
      if (event.key === 'Escape' && this.popoverOpen) {
        this.closePopover();
        if (this.statusBtn) this.statusBtn.focus();
      }
    };
  }

  start() {
    if (this.destroyed) return;
    this.mountControls();
    document.addEventListener('pointerdown', this._onDocPointerDown);
    document.addEventListener('keydown', this._onDocKeyDown);
    this.connectStream();
  }

  destroy() {
    this.destroyed = true;
    this.closeStream();
    this.stopPolling();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.refreshFeedbackTimer) {
      clearTimeout(this.refreshFeedbackTimer);
      this.refreshFeedbackTimer = null;
    }
    document.removeEventListener('pointerdown', this._onDocPointerDown);
    document.removeEventListener('keydown', this._onDocKeyDown);
    if (this.statusBtn && this.statusBtn.parentNode) this.statusBtn.remove();
    if (this.refreshBtn && this.refreshBtn.parentNode) this.refreshBtn.remove();
    if (this.popoverEl && this.popoverEl.parentNode) this.popoverEl.remove();
  }

  mountControls() {
    if (!this.brandEl || this.statusBtn) return;

    this.statusBtn = el('button', 'live-pill');
    this.statusBtn.id = 'live-status-btn';
    this.statusBtn.type = 'button';
    this.statusBtn.setAttribute('aria-expanded', 'false');
    this.statusBtn.setAttribute('aria-controls', 'live-feed-popover');
    this.statusBtn.title = 'View recent live sessions';

    this.statusDot = el('span', 'live-dot');
    this.statusDot.setAttribute('aria-hidden', 'true');
    this.statusLabel = el('span', 'live-label', 'Live');
    this.statusBtn.append(this.statusDot, this.statusLabel);
    this.statusBtn.addEventListener('click', () => this.togglePopover());

    this.refreshBtn = el('button', 'live-refresh-btn', 'Refresh map');
    this.refreshBtn.id = 'live-refresh-btn';
    this.refreshBtn.type = 'button';
    this.refreshBtn.title = 'Re-index local sessions into local-graph.json';
    this.refreshBtn.addEventListener('click', () => this.triggerGraphRefresh());

    this.brandEl.append(this.statusBtn, this.refreshBtn);

    this.popoverEl = el('section', 'studio-glass live-popover');
    this.popoverEl.id = 'live-feed-popover';
    this.popoverEl.hidden = true;
    this.popoverEl.setAttribute('aria-label', 'Live delta sessions');

    const head = el('div', 'live-popover-head');
    const titleWrap = el('div', 'live-popover-title-wrap');
    titleWrap.appendChild(el('span', 'live-popover-title', 'Live feed'));
    this.popoverMetaEl = el('span', 'live-popover-meta', 'connecting…');
    titleWrap.appendChild(this.popoverMetaEl);

    const closeBtn = el('button', 'live-popover-close', '×');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close live feed');
    closeBtn.addEventListener('click', () => this.closePopover());

    head.append(titleWrap, closeBtn);
    this.popoverListEl = el('div', 'live-popover-list');
    this.popoverEl.append(head, this.popoverListEl);
    this.rootEl.appendChild(this.popoverEl);

    this.renderStatusPill();
    this.renderPopover();
  }

  connectStream() {
    if (this.destroyed) return;
    if (typeof EventSource !== 'function') {
      this.startPolling();
      return;
    }
    this.closeStream();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    try {
      const es = new EventSource('/api/live-stream');
      this.eventSource = es;

      es.addEventListener('open', () => {
        if (this.destroyed || this.eventSource !== es) return;
        this.transportMode = 'sse';
        this.stopPolling();
        this.renderStatusPill();
        this.renderPopoverMeta();
      });

      const handleDeltaEvent = (event) => {
        if (this.destroyed || this.eventSource !== es) return;
        if (!event || !event.data) return;
        try {
          const payload = JSON.parse(event.data);
          this.transportMode = 'sse';
          this.stopPolling();
          this.applyDeltaPayload(payload);
        } catch (_err) {
          // Ignore malformed SSE payload rather than crashing UI loop.
        }
      };

      es.addEventListener('delta', handleDeltaEvent);
      es.onmessage = handleDeltaEvent;

      es.onerror = () => {
        if (this.destroyed || this.eventSource !== es) return;
        this.closeStream();
        this.startPolling();
        if (!this.reconnectTimer) {
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (!this.destroyed) this.connectStream();
          }, SSE_RECONNECT_MS);
        }
      };
    } catch (_err) {
      this.startPolling();
    }
  }

  closeStream() {
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
  }

  startPolling() {
    if (this.destroyed || this.pollTimer) return;
    this.transportMode = 'poll';
    this.renderStatusPill();
    this.fetchDelta();
    this.pollTimer = setInterval(() => {
      if (!this.destroyed) this.fetchDelta();
    }, POLL_INTERVAL_MS);
  }

  stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async fetchDelta() {
    if (this.destroyed) return;
    const since = Number(this.getGraphGeneratedAt() || 0);
    const qs = Number.isFinite(since) && since > 0 ? `?since=${encodeURIComponent(since)}` : '';
    try {
      const res = await fetch(`/api/live-delta${qs}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = await res.json();
      if (this.destroyed) return;
      if (this.transportMode !== 'sse') this.transportMode = 'poll';
      this.applyDeltaPayload(payload);
    } catch (_err) {
      if (this.destroyed) return;
      this.transportMode = 'offline';
      this.renderStatusPill();
      this.renderPopoverMeta();
    }
  }

  applyDeltaPayload(payload) {
    if (!payload || typeof payload !== 'object') return;
    const rawList = Array.isArray(payload.sessions) ? payload.sessions : [];
    const normalized = rawList
      .map(normalizeSession)
      .filter((s) => s.id)
      .sort((a, b) => (b.live ? 1 : 0) - (a.live ? 1 : 0) || b.end - a.end || b.start - a.start);

    this.sessions = normalized;
    this.sessionsById = new Map(normalized.map((s) => [s.id, s]));
    this.counts = payload.counts && typeof payload.counts === 'object' ? payload.counts : {};
    this.serverTime = Number.isFinite(Number(payload.server_time)) ? Number(payload.server_time) : (Date.now() / 1000);
    this.elapsedMs = Number.isFinite(Number(payload.elapsed_ms)) ? Number(payload.elapsed_ms) : null;

    const snapshotAt = Number(this.getGraphGeneratedAt() || 0);
    let beyondSnapshot = 0;
    let updatedSinceSnapshot = 0;
    let liveTotal = 0;
    for (const s of normalized) {
      if (s.live) liveTotal += 1;
      if (!this.isSnapshotNode(s.id)) {
        beyondSnapshot += 1;
      } else if (snapshotAt > 0 && s.end > snapshotAt) {
        updatedSinceSnapshot += 1;
      }
    }
    this.newCount = beyondSnapshot;
    this.activeCount = liveTotal || updatedSinceSnapshot;
    this.liveCount = liveTotal;

    this.renderStatusPill();
    if (this.popoverOpen) {
      this.renderPopover();
    } else {
      this.renderPopoverMeta();
    }

    if (typeof this.onDelta === 'function') {
      this.onDelta({
        ...payload,
        sessions: normalized,
        newCount: this.newCount,
        liveCount: this.liveCount
      });
    }
  }

  renderStatusPill() {
    if (!this.statusBtn) return;
    this.statusBtn.dataset.transport = this.transportMode;
    this.statusBtn.classList.toggle('is-active', this.newCount > 0 || this.activeCount > 0);
    this.statusBtn.classList.toggle('is-offline', this.transportMode === 'offline');

    let text = 'Live';
    if (this.transportMode === 'offline') {
      text = 'Static';
    } else if (this.newCount > 0) {
      text = `Live · ${this.newCount} new`;
    } else if (this.activeCount > 0) {
      text = `Live · ${this.activeCount} active`;
    }
    this.statusLabel.textContent = text;
  }

  renderPopoverMeta() {
    if (!this.popoverMetaEl) return;
    if (this.transportMode === 'offline') {
      this.popoverMetaEl.textContent = 'live API unavailable';
      return;
    }
    const modeLabel = this.transportMode === 'sse' ? 'SSE' : (this.transportMode === 'poll' ? '10s poll' : 'connecting');
    const latency = this.elapsedMs !== null ? ` · ${Math.round(this.elapsedMs)}ms` : '';
    const countText = this.sessions.length ? ` · ${this.sessions.length} recent` : '';
    this.popoverMetaEl.textContent = `${modeLabel}${latency}${countText}`;
  }

  renderPopover() {
    if (!this.popoverListEl) return;
    this.renderPopoverMeta();
    this.popoverListEl.replaceChildren();

    if (!this.sessions.length) {
      const msg = this.transportMode === 'offline'
        ? 'Live delta API unavailable in static mode.'
        : 'No new sessions beyond the current snapshot.';
      this.popoverListEl.appendChild(el('div', 'search-empty', msg));
      return;
    }

    const nowSec = this.serverTime || (Date.now() / 1000);
    for (const s of this.sessions) {
      const row = el('button', 'live-item');
      row.type = 'button';

      const dot = el('i', 'live-item-dot');
      const hex = AGENT_HEX[s.agent] || '#f2f3f7';
      dot.style.color = hex;
      dot.style.background = hex;

      const main = el('span', 'live-item-main');
      const title = el('span', 'live-item-title', s.title || s.id);
      const subParts = [s.agent];
      if (s.project) subParts.push(s.project);
      const rel = formatRelativeTime(s.end || s.start, nowSec);
      if (rel) subParts.push(rel);
      const sub = el('span', 'live-item-sub', subParts.join(' · '));
      main.append(title, sub);

      row.append(dot, main);
      if (s.live) {
        row.appendChild(el('span', 'live-item-badge', '● live'));
      } else if (!this.isSnapshotNode(s.id)) {
        row.appendChild(el('span', 'live-item-badge is-new', 'new'));
      }

      row.addEventListener('click', () => {
        this.closePopover();
        if (typeof this.onSelectSession === 'function') {
          this.onSelectSession(s);
        }
      });
      this.popoverListEl.appendChild(row);
    }
  }

  togglePopover() {
    if (this.popoverOpen) this.closePopover();
    else this.openPopover();
  }

  openPopover() {
    if (!this.popoverEl || this.popoverOpen) return;
    this.popoverOpen = true;
    this.renderPopover();
    this.popoverEl.hidden = false;
    if (this.statusBtn) this.statusBtn.setAttribute('aria-expanded', 'true');
    if (typeof this.onPopoverToggle === 'function') this.onPopoverToggle(true);
  }

  closePopover() {
    if (!this.popoverEl || !this.popoverOpen) return;
    this.popoverOpen = false;
    this.popoverEl.hidden = true;
    if (this.statusBtn) this.statusBtn.setAttribute('aria-expanded', 'false');
    if (typeof this.onPopoverToggle === 'function') this.onPopoverToggle(false);
  }

  setRefreshButtonState(state, label, title) {
    this.refreshState = state;
    if (!this.refreshBtn) return;
    this.refreshBtn.textContent = label;
    this.refreshBtn.disabled = state === 'running';
    this.refreshBtn.setAttribute('aria-busy', state === 'running' ? 'true' : 'false');
    this.refreshBtn.classList.toggle('is-running', state === 'running');
    this.refreshBtn.classList.toggle('is-error', state === 'error');
    if (title) this.refreshBtn.title = title;
  }

  async triggerGraphRefresh() {
    if (this.destroyed || this.refreshState === 'running') return;
    if (this.refreshFeedbackTimer) {
      clearTimeout(this.refreshFeedbackTimer);
      this.refreshFeedbackTimer = null;
    }
    this.setRefreshButtonState('running', 'Refreshing…', 'Re-extracting local sessions…');

    try {
      const res = await fetch('/api/refresh-graph', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        cache: 'no-store'
      });
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try {
          const errBody = await res.json();
          if (errBody && errBody.error) msg = errBody.error;
        } catch (_err) { /* ignore */ }
        throw new Error(msg);
      }
      const statusPayload = await res.json();
      await this.pollRefreshUntilDone(statusPayload);
    } catch (err) {
      if (this.destroyed) return;
      this.setRefreshButtonState('error', 'Refresh failed', err.message || 'Graph refresh failed');
      this.refreshFeedbackTimer = setTimeout(() => {
        if (!this.destroyed) {
          this.setRefreshButtonState('idle', 'Refresh map', 'Re-index local sessions into local-graph.json');
        }
      }, 2600);
    }
  }

  async pollRefreshUntilDone(initialStatus) {
    const startedAt = Date.now();
    let current = initialStatus;

    while (!this.destroyed) {
      if (current && current.status === 'error') {
        throw new Error(current.error || 'extract_local.py failed');
      }
      if (current && current.status === 'idle') {
        break;
      }
      if (Date.now() - startedAt > REFRESH_TIMEOUT_MS) {
        throw new Error('Refresh timed out');
      }
      await new Promise((resolve) => {
        this.refreshTimer = setTimeout(resolve, REFRESH_POLL_MS);
      });
      this.refreshTimer = null;
      if (this.destroyed) return;
      const res = await fetch('/api/refresh-status', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      current = await res.json();
    }

    if (this.destroyed) return;
    const graphRes = await fetch('./local-graph.json', { cache: 'no-store' });
    if (!graphRes.ok) throw new Error(`local-graph.json HTTP ${graphRes.status}`);
    const newGraph = await graphRes.json();

    if (typeof this.onGraphRefreshed === 'function') {
      await this.onGraphRefreshed(newGraph, current);
    }

    await this.fetchDelta();
    if (typeof EventSource === 'function' && this.transportMode !== 'offline') {
      this.connectStream();
    }
    if (this.destroyed) return;
    this.setRefreshButtonState('idle', 'Refreshed ✓', 'Local map updated');
    this.refreshFeedbackTimer = setTimeout(() => {
      if (!this.destroyed) {
        this.setRefreshButtonState('idle', 'Refresh map', 'Re-index local sessions into local-graph.json');
      }
    }, 2000);
  }

  getState() {
    return {
      transportMode: this.transportMode,
      refreshState: this.refreshState,
      newCount: this.newCount,
      liveCount: this.liveCount,
      totalDelta: this.sessions.length,
      elapsedMs: this.elapsedMs,
      serverTime: this.serverTime
    };
  }
}
