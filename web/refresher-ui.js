// Atlas 4D Studio · Session Memory Refresher UI module.
// Renders the "Where you left off" card inside the Details pane when a session
// is selected. All DOM rendering uses createElement/textContent (zero innerHTML).

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

async function defaultFetchJson(url, options = {}) {
  const res = await fetch(url, { cache: 'no-store', ...options });
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch (_err) { data = null; }
  }
  if (!res.ok) {
    throw new Error((data && data.error) || `HTTP ${res.status}`);
  }
  if (data === null) throw new Error('endpoint did not return JSON');
  return data;
}

async function defaultCopyText(text) {
  if (!text) return false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_err) { /* fall through */ }
  }
  return false;
}

function normalizeList(value) {
  if (Array.isArray(value)) {
    return value
      .map((item) => String(item ?? '').trim())
      .filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(/\r?\n/)
      .map((line) => line.replace(/^[\s•\-*]+/, '').trim())
      .filter(Boolean);
  }
  return [];
}

function formatAgeBadge(data, node) {
  if (node && node.live) return { text: 'live', live: true };
  const ageDays = data && typeof data.age_days === 'number' && Number.isFinite(data.age_days)
    ? data.age_days
    : null;
  if (ageDays !== null) {
    if (ageDays < 1) return { text: 'today', live: false };
    return { text: `${Math.round(ageDays)}d ago`, live: false };
  }
  if (node && typeof node.end === 'number' && Number.isFinite(node.end)) {
    const ms = node.end < 1e12 ? node.end * 1000 : node.end;
    const days = Math.max(0, (Date.now() - ms) / 86400000);
    if (days < 1) return { text: 'today', live: false };
    return { text: `${Math.round(days)}d ago`, live: false };
  }
  return null;
}

export class SessionRefresherPanel {
  constructor({ fetchJson, copyText } = {}) {
    this.fetchJson = fetchJson || defaultFetchJson;
    this.copyText = copyText || defaultCopyText;
    this.cache = new Map();
    this.activeSessionId = null;
    this.container = null;
    this.node = null;
    this.requestToken = 0;
    this.abortController = null;
    this.loadingMode = null;
    this.errorMessage = null;
    this.copyTimer = null;
  }

  clear() {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    if (this.copyTimer) {
      clearTimeout(this.copyTimer);
      this.copyTimer = null;
    }
    this.requestToken += 1;
    this.activeSessionId = null;
    this.container = null;
    this.node = null;
    this.loadingMode = null;
    this.errorMessage = null;
  }

  mount(container, node) {
    if (!container || !node || node.id === undefined || node.id === null) {
      this.clear();
      return;
    }
    const sessionId = String(node.id);
    const isNewSession = sessionId !== this.activeSessionId;

    if (isNewSession) {
      if (this.abortController) {
        this.abortController.abort();
        this.abortController = null;
      }
      if (this.copyTimer) {
        clearTimeout(this.copyTimer);
        this.copyTimer = null;
      }
      this.requestToken += 1;
      this.activeSessionId = sessionId;
      this.loadingMode = null;
      this.errorMessage = null;
    }

    this.container = container;
    this.node = node;
    this.render();

    if (!this.cache.has(sessionId) && this.loadingMode !== 'fast') {
      this.fetchRecap(sessionId, 'fast');
    }
  }

  async fetchRecap(sessionId, mode) {
    if (this.abortController) {
      this.abortController.abort();
    }
    const controller = new AbortController();
    this.abortController = controller;
    const token = ++this.requestToken;
    this.loadingMode = mode;
    this.errorMessage = null;
    this.render();

    try {
      const data = await this.fetchJson('/api/refresh-session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: sessionId, mode }),
        signal: controller.signal
      });
      if (controller.signal.aborted || token !== this.requestToken || this.activeSessionId !== sessionId) {
        return;
      }
      this.abortController = null;
      this.loadingMode = null;
      this.errorMessage = null;
      this.cache.set(sessionId, data);
      this.render();
    } catch (err) {
      if (controller.signal.aborted || (err && err.name === 'AbortError')) {
        return;
      }
      if (token !== this.requestToken || this.activeSessionId !== sessionId) {
        return;
      }
      this.abortController = null;
      this.loadingMode = null;
      this.errorMessage = (err && err.message) ? err.message : 'Recap unavailable';
      this.render();
    }
  }

  buildCopyPayload(data) {
    if (data && typeof data.resume_with_context === 'string' && data.resume_with_context.trim()) {
      return data.resume_with_context.trim();
    }
    const parts = [];
    const cmd = (data && data.resume_cmd) || (this.node && this.node.resume_cmd) || '';
    if (cmd) parts.push(String(cmd).trim());
    const goal = (data && data.goal) || (this.node && this.node.summary) || '';
    if (goal) parts.push(`Goal: ${String(goal).trim()}`);
    if (data && data.where_stopped) parts.push(`Where stopped: ${String(data.where_stopped).trim()}`);
    if (data && data.next_move) parts.push(`Next move: ${String(data.next_move).trim()}`);
    return parts.join('\n');
  }

  appendField(parent, label, value) {
    const field = el('div', 'refresher-field');
    field.appendChild(el('div', 'refresher-label', label));
    field.appendChild(el('div', 'refresher-value', value || '—'));
    parent.appendChild(field);
  }

  appendDecisionsOpen(parent, decisions, openItems) {
    if (!decisions.length && !openItems.length) return;
    const field = el('div', 'refresher-field');
    field.appendChild(el('div', 'refresher-label', 'Decisions / Open'));
    const list = el('ul', 'refresher-list');
    for (const item of decisions) {
      const li = el('li', 'refresher-list-item');
      li.appendChild(el('span', 'refresher-tag is-decision', 'locked'));
      li.appendChild(el('span', null, item));
      list.appendChild(li);
    }
    for (const item of openItems) {
      const li = el('li', 'refresher-list-item');
      li.appendChild(el('span', 'refresher-tag is-open', 'open'));
      li.appendChild(el('span', null, item));
      list.appendChild(li);
    }
    field.appendChild(list);
    parent.appendChild(field);
  }

  render() {
    if (!this.container || !this.activeSessionId) return;
    const sessionId = this.activeSessionId;
    const data = this.cache.get(sessionId) || null;

    const card = el('section', 'refresher-card');
    card.setAttribute('aria-label', 'Where you left off');
    if (this.loadingMode) card.setAttribute('aria-busy', 'true');

    const head = el('div', 'refresher-head');
    head.appendChild(el('h3', 'refresher-title', 'Where you left off'));

    const pills = el('div', 'refresher-pills');
    const age = formatAgeBadge(data, this.node);
    if (age) {
      pills.appendChild(el('span', `refresher-pill${age.live ? ' is-live' : ''}`, age.text));
    }
    const modeLabel = (data && data.mode_used) || (this.loadingMode === 'fast' ? 'fast' : null);
    if (modeLabel) {
      pills.appendChild(el('span', `refresher-pill is-mode${modeLabel === 'deep' ? ' is-deep' : ''}`, modeLabel));
    }
    if (data && data.cached) {
      pills.appendChild(el('span', 'refresher-pill is-cached', 'cached'));
    }
    head.appendChild(pills);
    card.appendChild(head);

    const body = el('div', 'refresher-body');
    if (data) {
      this.appendField(body, 'Goal', data.goal || (this.node && this.node.summary) || '—');
      this.appendField(body, 'Where it stopped', data.where_stopped || '—');
      const decisions = normalizeList(data.decisions_locked);
      const openItems = normalizeList(data.open_or_blocked);
      this.appendDecisionsOpen(body, decisions, openItems);
      this.appendField(body, 'Next move', data.next_move || '—');
    } else if (this.loadingMode === 'fast') {
      body.appendChild(el('div', 'refresher-loading', 'Recapping where this session left off…'));
    } else if (this.node && this.node.summary) {
      this.appendField(body, 'Goal', this.node.summary);
    }

    if (this.errorMessage) {
      const errEl = el(
        'div',
        'refresher-error',
        `Recap unavailable (${this.errorMessage}).`
      );
      errEl.setAttribute('role', 'status');
      body.appendChild(errEl);
    }
    card.appendChild(body);

    const actions = el('div', 'refresher-actions');
    const deepBtn = el(
      'button',
      'studio-btn refresher-btn',
      this.loadingMode === 'deep' ? 'Deepening…' : 'Deep recap'
    );
    deepBtn.type = 'button';
    deepBtn.disabled = Boolean(this.loadingMode);
    deepBtn.addEventListener('click', () => {
      if (this.activeSessionId === sessionId) {
        this.fetchRecap(sessionId, 'deep');
      }
    });
    actions.appendChild(deepBtn);

    const copyPayload = this.buildCopyPayload(data);
    const copyBtn = el('button', 'studio-btn primary refresher-btn', 'Copy resume + context');
    copyBtn.type = 'button';
    copyBtn.disabled = !copyPayload;
    copyBtn.addEventListener('click', async () => {
      const payload = this.buildCopyPayload(this.cache.get(sessionId) || null);
      if (!payload) return;
      const ok = await this.copyText(payload);
      copyBtn.textContent = ok ? 'Copied ✓' : 'Copy failed';
      if (this.copyTimer) clearTimeout(this.copyTimer);
      this.copyTimer = setTimeout(() => {
        copyBtn.textContent = 'Copy resume + context';
        this.copyTimer = null;
      }, 1500);
    });
    actions.appendChild(copyBtn);

    card.appendChild(actions);
    this.container.replaceChildren(card);
  }
}
