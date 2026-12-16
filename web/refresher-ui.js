// Atlas 4D Studio · Session Memory Refresher UI module.
// Renders the Visual-First "Where you left off" card inside the Details pane
// when a session is selected (DOM-only, no HTML string injection).

const SVG_NS = 'http://www.w3.org/2000/svg';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function svgEl(tag, attrs = {}, text) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, val] of Object.entries(attrs)) {
    if (val !== undefined && val !== null) {
      node.setAttribute(key, String(val));
    }
  }
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function isSafeMediaUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return null;
}

function truncateText(text, maxLen = 48) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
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

function resolveArcBeats(data, node) {
  const raw = data && data.arc_beats && typeof data.arc_beats === 'object'
    ? data.arc_beats
    : null;
  const narrativeState = String(
    (raw && raw.narrative_state) || (data && data.narrative_state) || ''
  ).trim();
  const stateLower = narrativeState.toLowerCase();

  let tensionCount = 0;
  if (raw && typeof raw.tension_count === 'number' && Number.isFinite(raw.tension_count)) {
    tensionCount = Math.max(0, Math.round(raw.tension_count));
  } else if (data && typeof data.tension === 'string' && data.tension.trim()) {
    tensionCount = 1;
  }

  let ending = raw && typeof raw.ending === 'string' ? raw.ending.trim().toLowerCase() : '';
  if (ending !== 'resolved' && ending !== 'cliffhanger' && ending !== 'cooling') {
    const ageDays = data && typeof data.age_days === 'number' && Number.isFinite(data.age_days)
      ? data.age_days
      : null;
    const hasCliffhanger = Boolean(data && typeof data.cliffhanger === 'string' && data.cliffhanger.trim());
    const openCount = data ? normalizeList(data.open_or_blocked).length : 0;
    if (stateLower === 'cooling' || stateLower === 'dormant' || (ageDays !== null && ageDays >= 7)) {
      ending = 'cooling';
    } else if (hasCliffhanger || openCount > 0) {
      ending = 'cliffhanger';
    } else {
      ending = 'resolved';
    }
  }

  let aftermathCount = 0;
  if (raw && typeof raw.aftermath_count === 'number' && Number.isFinite(raw.aftermath_count)) {
    aftermathCount = Math.max(0, Math.round(raw.aftermath_count));
  } else if (data) {
    const openCount = normalizeList(data.open_or_blocked).length;
    const hasNext = Boolean(typeof data.next_move === 'string' && data.next_move.trim());
    aftermathCount = openCount + (hasNext ? 1 : 0);
  }

  const turns = raw && typeof raw.turns === 'number' && Number.isFinite(raw.turns)
    ? Math.max(0, Math.round(raw.turns))
    : (node && typeof node.turns === 'number' ? Math.max(0, Math.round(node.turns)) : 0);

  return {
    turns,
    tension_count: tensionCount,
    ending,
    aftermath_count: aftermathCount,
    narrative_state: narrativeState
  };
}

function resolveChips(data) {
  if (!data) return null;
  if (data.chips && typeof data.chips === 'object') {
    const outcome = String(data.chips.outcome ?? '').trim();
    const friction = String(data.chips.friction ?? '').trim();
    const nextAction = String(data.chips.next_action ?? '').trim();
    if (outcome || friction || nextAction) {
      return { outcome, friction, next_action: nextAction };
    }
  }
  const outcome = truncateText(data.cliffhanger || data.where_stopped || '', 40);
  const friction = truncateText(data.tension || '', 36);
  const nextAction = truncateText(data.next_move || '', 40);
  if (!outcome && !friction && !nextAction) return null;
  return { outcome, friction, next_action: nextAction };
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
    const plot = (data && (data.plot || data.goal)) || (this.node && this.node.summary) || '';
    if (plot) parts.push(`The Plot: ${String(plot).trim()}`);
    if (data && data.tension) parts.push(`The Tension: ${String(data.tension).trim()}`);
    const cliffhanger = data && (data.cliffhanger || data.where_stopped);
    if (cliffhanger) parts.push(`The Cliffhanger: ${String(cliffhanger).trim()}`);
    if (data && data.next_move) parts.push(`Next move: ${String(data.next_move).trim()}`);
    return parts.join('\n');
  }

  buildMediaStrip(mediaUrls) {
    if (!Array.isArray(mediaUrls) || !mediaUrls.length) return null;
    const safeUrls = mediaUrls.map(isSafeMediaUrl).filter(Boolean);
    if (!safeUrls.length) return null;

    const strip = el('div', 'refresher-media-strip');
    for (const url of safeUrls) {
      const link = el('a', 'refresher-media-link');
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.title = 'Open full screenshot';

      const img = el('img', 'refresher-media-img');
      img.src = url;
      img.alt = 'Session screenshot';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.addEventListener('error', () => {
        link.remove();
        if (!strip.children.length) strip.remove();
      });

      link.appendChild(img);
      strip.appendChild(link);
    }
    return strip;
  }

  buildStoryArc(beats) {
    const endingLabel = beats.ending === 'resolved'
      ? 'Done'
      : (beats.ending === 'cliffhanger' ? 'Cliffhanger' : 'Cooling');
    const tensionLabel = beats.tension_count > 0 ? `Tension ×${beats.tension_count}` : 'Steady';
    const aftermathLabel = `+${beats.aftermath_count} next`;

    const wrap = el('div', 'refresher-arc-wrap');
    const svg = svgEl('svg', {
      class: 'refresher-arc-svg',
      viewBox: '0 0 260 44',
      role: 'img',
      'aria-label': `Story arc: Origin, ${tensionLabel}, ${endingLabel}, ${aftermathLabel}`
    });

    // Beat 1 -> 2 -> 3 momentum track
    if (beats.tension_count > 0) {
      svg.appendChild(svgEl('path', {
        class: 'refresher-arc-line',
        d: 'M 22 16 L 72 16'
      }));
      svg.appendChild(svgEl('path', {
        class: 'refresher-arc-spike',
        d: 'M 72 16 L 80 8 L 88 23 L 96 7 L 104 21 L 112 16'
      }));
      svg.appendChild(svgEl('path', {
        class: 'refresher-arc-line',
        d: 'M 112 16 L 155 16'
      }));
    } else {
      svg.appendChild(svgEl('path', {
        class: 'refresher-arc-line',
        d: 'M 22 16 L 155 16'
      }));
    }

    // Beat 1: Origin node
    svg.appendChild(svgEl('circle', {
      class: 'refresher-arc-origin',
      cx: 22,
      cy: 16,
      r: 3.5
    }));

    // Beat 3: Ending node
    svg.appendChild(svgEl('circle', {
      class: `refresher-arc-end is-${beats.ending}`,
      cx: 160,
      cy: 16,
      r: beats.ending === 'cooling' ? 4 : 4.5
    }));

    // Beat 4: Aftermath trailing dots (up to 5)
    const dotCount = Math.min(5, Math.max(0, beats.aftermath_count));
    if (dotCount > 0) {
      const endX = 182 + (dotCount - 1) * 11;
      svg.appendChild(svgEl('path', {
        class: 'refresher-arc-aftermath-line',
        d: `M 166 16 L ${endX} 16`
      }));
      for (let i = 0; i < dotCount; i += 1) {
        svg.appendChild(svgEl('circle', {
          class: 'refresher-arc-aftermath-dot',
          cx: 182 + i * 11,
          cy: 16,
          r: 2.2
        }));
      }
    }

    // Terse micro-labels
    svg.appendChild(svgEl('text', {
      class: 'refresher-arc-label',
      x: 22,
      y: 36,
      'text-anchor': 'middle'
    }, 'Origin'));

    svg.appendChild(svgEl('text', {
      class: `refresher-arc-label${beats.tension_count > 0 ? ' is-tension' : ''}`,
      x: 92,
      y: 36,
      'text-anchor': 'middle'
    }, tensionLabel));

    svg.appendChild(svgEl('text', {
      class: `refresher-arc-label is-${beats.ending}`,
      x: 160,
      y: 36,
      'text-anchor': 'middle'
    }, endingLabel));

    svg.appendChild(svgEl('text', {
      class: 'refresher-arc-label',
      x: 226,
      y: 36,
      'text-anchor': 'middle'
    }, aftermathLabel));

    wrap.appendChild(svg);
    return wrap;
  }

  buildChipsRow(chips) {
    if (!chips) return null;
    const row = el('div', 'refresher-chips');
    if (chips.outcome) {
      const chip = el('span', 'refresher-chip is-outcome', chips.outcome);
      chip.title = chips.outcome;
      row.appendChild(chip);
    }
    if (chips.friction) {
      const chip = el('span', 'refresher-chip is-friction', chips.friction);
      chip.title = chips.friction;
      row.appendChild(chip);
    }
    if (chips.next_action) {
      const chip = el('span', 'refresher-chip is-next', chips.next_action);
      chip.title = chips.next_action;
      row.appendChild(chip);
    }
    return row.children.length ? row : null;
  }

  appendWhyNow(parent, whyNow) {
    const text = typeof whyNow === 'string' ? whyNow.trim() : String(whyNow ?? '').trim();
    if (!text) return;
    const banner = el('div', 'refresher-why-now');
    banner.appendChild(el('div', 'refresher-why-now-label', 'Why now'));
    banner.appendChild(el('div', 'refresher-why-now-text', text));
    parent.appendChild(banner);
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

  buildStoryDisclosure(data) {
    const details = el('details', 'refresher-story-disclosure');
    details.appendChild(el('summary', 'refresher-story-summary', 'Read full story'));

    const content = el('div', 'refresher-story-content');
    this.appendWhyNow(content, data.why_now);
    const plot = data.plot || data.goal || (this.node && this.node.summary) || '—';
    this.appendField(content, 'The Plot', plot);
    if (data.tension && String(data.tension).trim()) {
      this.appendField(content, 'The Tension', String(data.tension).trim());
    }
    const cliffhanger = data.cliffhanger || data.where_stopped || '—';
    this.appendField(content, 'The Cliffhanger', cliffhanger);
    const decisions = normalizeList(data.decisions_locked);
    const openItems = normalizeList(data.open_or_blocked);
    this.appendDecisionsOpen(content, decisions, openItems);
    this.appendField(content, 'Next move', data.next_move || '—');

    details.appendChild(content);
    return details;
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
    const narrativeState = data && typeof data.narrative_state === 'string'
      ? data.narrative_state.trim()
      : '';
    if (narrativeState) {
      const stateSlug = narrativeState.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      pills.appendChild(
        el('span', `refresher-pill refresher-narrative-pill is-${stateSlug}`, narrativeState)
      );
    }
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
      const mediaStrip = this.buildMediaStrip(data.media_urls);
      if (mediaStrip) body.appendChild(mediaStrip);

      const beats = resolveArcBeats(data, this.node);
      body.appendChild(this.buildStoryArc(beats));

      const hookText = String(data.value_hook || data.plot || data.goal || '').trim();
      if (hookText) {
        body.appendChild(el('div', 'refresher-value-hook', hookText));
      }

      const chipsRow = this.buildChipsRow(resolveChips(data));
      if (chipsRow) body.appendChild(chipsRow);

      body.appendChild(this.buildStoryDisclosure(data));
    } else if (this.loadingMode === 'fast') {
      body.appendChild(el('div', 'refresher-loading', 'Recapping where this session left off…'));
    } else if (this.node && this.node.summary) {
      body.appendChild(el('div', 'refresher-value-hook', String(this.node.summary).trim()));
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
