// Atlas 4D Studio · Wisdom Library UI module.
// Owns the Wisdom pane: curated memory blocks, persona lenses, lens rotation,
// shelf save + shelf read-back. All rendering is DOM-constructed (no innerHTML).

const AGENT_HEX = { hermes: '#39d98a', devin: '#67a8ff', claude: '#c783ff', aside: '#ff9e5e' };
const MODE_LABELS = { breakthrough: 'Breakthrough', story: 'Story', critique: 'Critical' };

// Lens accent: deterministic per persona slug, from a curated bright palette.
const LENS_ACCENTS = ['#ffc85c', '#5fd7c4', '#c9a6ff', '#ff9e6e', '#7ec8ff'];
function accentForSlug(slug) {
  let h = 0;
  for (const ch of String(slug || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return LENS_ACCENTS[h % LENS_ACCENTS.length];
}

const SESSION_ID_SOURCE = String.raw`(?:hermes|claude|devin|aside):[\w./~%-]+`;
const SESSION_ID_RE = new RegExp(`\\b${SESSION_ID_SOURCE}`, 'g');
const SESSION_ID_FULL_RE = new RegExp(`^${SESSION_ID_SOURCE}$`);
const CITE_SOURCE = String.raw`\[cite:\s*[^\s\]]+\s*::\s*"(?:\\.|[^"\\])*"\s*\]`;
const CITE_PARSE_RE = /\[cite:\s*([^\s\]]+)\s*::\s*"((?:\\.|[^"\\])*)"\s*\]/;
const CITE_PARSE_G = /\[cite:\s*([^\s\]]+)\s*::\s*"((?:\\.|[^"\\])*)"\s*\]/g;
const INLINE_SOURCE = `\\*\\*[^*]+\\*\\*|\`[^\`\n]+\`|${CITE_SOURCE}|\\[[^\\]\\n]+\\]|\\b${SESSION_ID_SOURCE}`;

export async function fetchJson(url, options = {}) {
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

// Split the shelf front-matter block (---\n{json}\n---\n) from display text.
// The raw markdown — front matter included — is what the API returns; only the
// human-facing render drops it (and harvests its session_ids for provenance).
function splitFrontMatter(text) {
  const value = String(text || '');
  if (!value.startsWith('---')) return { meta: null, body: value };
  const end = value.indexOf('\n---', 3);
  if (end === -1) return { meta: null, body: value };
  const after = value.indexOf('\n', end + 4);
  const body = after === -1 ? '' : value.slice(after + 1).replace(/^\n+/, '');
  let meta = null;
  try { meta = JSON.parse(value.slice(3, end).trim()); } catch (_err) { meta = null; }
  return { meta, body };
}

// Trailing characters the session-id regex can legally consume but that are
// prose punctuation in context — shared by inline emit and provenance count.
const TRAILING_ID_JUNK = /[.,;:!?)\]`'"+]+$/;
function trimSessionId(raw) {
  return String(raw).replace(TRAILING_ID_JUNK, '');
}

// Detach a `## Provenance` (any heading level) section for collapsed display:
// returns the narrative without that section plus the section body itself.
// The section runs until the next heading at the same or a higher level.
function splitProvenance(body) {
  const match = body.match(/^#{1,6}\s+Provenance\s*$/im);
  if (!match) return { narrative: body, provenance: '' };
  const level = match[0].match(/^#+/)[0].length;
  const rest = body.slice(match.index + match[0].length);
  const next = new RegExp(`^#{1,${level}}\\s`, 'm').exec(rest);
  const provEnd = next ? match.index + match[0].length + next.index : body.length;
  return {
    narrative: body.slice(0, match.index) + body.slice(provEnd),
    provenance: body.slice(match.index + match[0].length, provEnd)
  };
}

// Inline renderer shared by markdown bodies and curated block fields.
// Handles **bold** (recursively, so `code` works inside), `code`, explicit
// [cite: id :: "quote"] citations (id → session chip, quote preserved as
// text), generic [bracket] spans, and bare session ids → session chips.
export function renderInline(parent, text, ctx = {}) {
  const { makeSessionChip = null } = ctx;
  const line = String(text || '');
  const emitSessionId = (raw) => {
    const trimmed = trimSessionId(raw);
    const tail = raw.slice(trimmed.length);
    if (makeSessionChip) {
      parent.appendChild(makeSessionChip(trimmed));
    } else {
      const code = document.createElement('code');
      code.textContent = trimmed;
      parent.appendChild(code);
    }
    if (tail) parent.appendChild(document.createTextNode(tail));
  };

  // Fresh regex per call: bold recursion re-enters renderInline and would
  // otherwise corrupt a shared lastIndex mid-loop.
  const re = new RegExp(`(${INLINE_SOURCE})`, 'g');
  let last = 0;
  let match;
  while ((match = re.exec(line)) !== null) {
    if (match.index > last) parent.appendChild(document.createTextNode(line.slice(last, match.index)));
    const token = match[0];
    if (token.startsWith('**')) {
      const strong = document.createElement('strong');
      renderInline(strong, token.slice(2, -2), ctx);
      parent.appendChild(strong);
    } else if (token.startsWith('`')) {
      const inner = token.slice(1, -1);
      if (makeSessionChip && SESSION_ID_FULL_RE.test(inner)) {
        parent.appendChild(makeSessionChip(inner));
      } else {
        const code = document.createElement('code');
        code.textContent = inner;
        parent.appendChild(code);
      }
    } else if (token.startsWith('[cite:')) {
      const parsed = CITE_PARSE_RE.exec(token);
      if (parsed) {
        if (makeSessionChip) parent.appendChild(makeSessionChip(parsed[1]));
        const quote = document.createElement('q');
        quote.className = 'md-cite-quote';
        quote.textContent = parsed[2].replace(/\\"/g, '"');
        parent.appendChild(quote);
      } else {
        const cite = document.createElement('span');
        cite.className = 'md-cite';
        cite.textContent = token;
        parent.appendChild(cite);
      }
    } else if (token.startsWith('[')) {
      // Generic bracket span: keep the delimiters literal but render the
      // inner text through the same inline path, so `[hermes:abc]` still
      // becomes a chip instead of raw bracketed id text.
      const cite = document.createElement('span');
      cite.className = 'md-cite';
      cite.appendChild(document.createTextNode('['));
      renderInline(cite, token.slice(1, -1), ctx);
      cite.appendChild(document.createTextNode(']'));
      parent.appendChild(cite);
    } else {
      emitSessionId(token);
    }
    last = match.index + token.length;
  }
  if (last < line.length) parent.appendChild(document.createTextNode(line.slice(last)));
}

function renderLines(container, body, ctx) {
  let list = null;
  const flushList = () => { list = null; };
  for (const rawLine of body.split('\n')) {
    const line = rawLine.trimEnd();
    const trimmed = line.trim();
    if (!trimmed) {
      flushList();
      continue;
    }
    const heading = trimmed.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      flushList();
      const el = document.createElement(`h${Math.min(4, heading[1].length + 2)}`);
      el.className = 'md-heading';
      renderInline(el, heading[2], ctx);
      container.appendChild(el);
      continue;
    }
    const bullet = trimmed.match(/^[-*•]\s+(.*)$/);
    if (bullet) {
      if (!list) {
        list = document.createElement('ul');
        list.className = 'md-list';
        container.appendChild(list);
      }
      const li = document.createElement('li');
      renderInline(li, bullet[1], ctx);
      list.appendChild(li);
      continue;
    }
    flushList();
    const p = document.createElement('p');
    p.className = 'md-para';
    renderInline(p, trimmed, ctx);
    container.appendChild(p);
  }
}

// Collapsed technical-provenance disclosure. The narrative always leads; API
// lane details and raw session ids live under <details> only. `sourceIds` is
// the deduped set gathered from narrative prose, the section body, and shelf
// front matter — session ids only (cluster/idea ids are not moments).
function renderProvenance(container, provBody, sourceIds) {
  const ids = sourceIds || new Set();
  if (!provBody.trim() && !ids.size) return;

  const details = document.createElement('details');
  details.className = 'wisdom-provenance';
  const summary = document.createElement('summary');
  summary.textContent = ids.size
    ? `Provenance · ${ids.size} source ${ids.size === 1 ? 'moment' : 'moments'}`
    : 'Provenance';
  details.appendChild(summary);

  if (provBody.trim()) {
    const bodyEl = document.createElement('div');
    bodyEl.className = 'wisdom-provenance-body';
    // Technical surface: render with an empty context so ids stay raw text
    // (<code>) — the only place raw ids are inspectable.
    renderLines(bodyEl, provBody, {});
    details.appendChild(bodyEl);
  } else {
    // Saved generations carry sources only in front matter: collapse them
    // into a source list of chips instead of a machine-log wall.
    const ul = document.createElement('ul');
    ul.className = 'wisdom-provenance-sources';
    for (const sid of ids) {
      const li = document.createElement('li');
      li.textContent = sid;
      ul.appendChild(li);
    }
    details.appendChild(ul);
  }
  container.appendChild(details);
}

// Render a small markdown subset into `container` using only
// createElement/textContent. Optional ctx:
//   makeSessionChip(id) → element for a session citation
//   provenance: true   → detach the Provenance section into <details>
export function renderMarkdown(container, text, ctx = {}) {
  container.replaceChildren();
  const { meta, body: fullBody } = splitFrontMatter(text);
  let body = fullBody;
  let provBody = '';
  if (ctx.provenance) {
    const split = splitProvenance(fullBody);
    body = split.narrative;
    provBody = split.provenance;
  }
  // Deduped source-moment ids across narrative, provenance prose, and front
  // matter session_ids — same trailing-punctuation trim as the inline path.
  const sourceIds = new Set();
  if (ctx.provenance) {
    for (const m of fullBody.matchAll(SESSION_ID_RE)) sourceIds.add(trimSessionId(m[0]));
    const metaIds = meta && Array.isArray(meta.session_ids) ? meta.session_ids : [];
    for (const sid of metaIds) if (sid) sourceIds.add(String(sid));
  }
  const hasProvenance = ctx.provenance && (provBody.trim() || sourceIds.size > 0);
  if (!body.trim() && !hasProvenance) {
    const empty = document.createElement('p');
    empty.className = 'md-empty';
    empty.textContent = 'Nothing to show.';
    container.appendChild(empty);
    return;
  }
  renderLines(container, body, ctx);
  if (ctx.provenance) renderProvenance(container, provBody, sourceIds);
}

function emptyNote(text) {
  const el = document.createElement('div');
  el.className = 'search-empty';
  el.textContent = text;
  return el;
}

export class WisdomDrawer {
  // root: the #wisdom-drawer element inside the studio dock.
  // options.onSaved: called after a successful shelf save so the rail can refresh.
  // options.resolveSession(id) → graph node (for human-readable chips)
  // options.onHighlight(ids, accentHex) → studio citation coupling
  // options.onFlyTo(id) → glide the active engine to a cited session
  constructor(root, options = {}) {
    this.root = root;
    this.onSaved = typeof options.onSaved === 'function' ? options.onSaved : null;
    this.resolveSession = typeof options.resolveSession === 'function' ? options.resolveSession : null;
    this.onHighlight = typeof options.onHighlight === 'function' ? options.onHighlight : null;
    this.onFlyTo = typeof options.onFlyTo === 'function' ? options.onFlyTo : null;
    this.onCollisionRemove = typeof options.onCollisionRemove === 'function' ? options.onCollisionRemove : null;
    this.onCollisionClear = typeof options.onCollisionClear === 'function' ? options.onCollisionClear : null;
    this.onSurpriseCollision = typeof options.onSurpriseCollision === 'function' ? options.onSurpriseCollision : null;
    this.selectionEl = root.querySelector('#wisdom-selection');
    this.statusEl = root.querySelector('#wisdom-status');
    this.errorEl = root.querySelector('#wisdom-error');
    this.blocksEl = root.querySelector('#wisdom-blocks');
    this.activeCountEl = root.querySelector('#wisdom-active-count');
    this.autoPersonasEl = root.querySelector('#wisdom-auto-personas');
    this.personaSelect = root.querySelector('#wisdom-persona');
    this.outputEl = root.querySelector('#wisdom-output');
    this.saveStatusEl = root.querySelector('#wisdom-save-status');
    this.curateButton = root.querySelector('#wisdom-curate');
    this.reframeButton = root.querySelector('#wisdom-reframe');
    this.saveButton = root.querySelector('#wisdom-save');
    this.collisionCountEl = root.querySelector('#collision-count');
    this.collisionSparkButton = root.querySelector('#collision-spark');
    this.collisionClearButton = root.querySelector('#collision-clear');
    this.collisionListEl = root.querySelector('#collision-tray-list');
    this.collisionContradictionEl = root.querySelector('#collision-contradiction');
    this.collisionSynthesizeButton = root.querySelector('#collision-synthesize');
    this.collisionItems = [];
    if (!root.querySelector('[data-mode="critique"]')) {
      const modeToggle = root.querySelector('.mode-toggle')
        || (root.querySelector('[data-mode]') && root.querySelector('[data-mode]').parentElement);
      if (modeToggle) {
        const critBtn = document.createElement('button');
        critBtn.id = 'wisdom-mode-critique';
        critBtn.type = 'button';
        critBtn.dataset.mode = 'critique';
        critBtn.setAttribute('aria-pressed', 'false');
        critBtn.textContent = 'Critical';
        modeToggle.appendChild(critBtn);
      }
    }
    this.modeButtons = [...root.querySelectorAll('[data-mode]')];
    this.mainEl = root.querySelector('#wisdom-main');
    this.shelfViewEl = root.querySelector('#wisdom-shelf-view');
    this.shelfTitleEl = root.querySelector('#wisdom-shelf-title');
    this.shelfContentEl = root.querySelector('#wisdom-shelf-content');
    this.shelfBackButton = root.querySelector('#wisdom-shelf-back');

    this.selection = null;
    this.blocks = [];
    this.sessionIds = [];
    this.excluded = new Set();   // block indexes the human excluded from synthesis
    this.output = '';
    this.generation = null; // {persona_slug, mode, sessionIds} pinned at generation time
    this.mode = 'breakthrough';
    this.personaPromise = null;
    this.curateSeq = 0;
    this.selectionToken = 0;
    this.shelfSeq = 0;
    this.operations = 0;
    this.busy = false;
    // Focus layers: transient hover/focus preview > explicit pin > generation.
    this.hoverIds = null;
    this.pinnedIds = null;
    this.generationIds = null;
    this.accentHex = '#ffd66b';

    this.curateButton.addEventListener('click', () => this.curate(true));
    this.reframeButton.addEventListener('click', () => this.reframe());
    this.saveButton.addEventListener('click', () => this.save());
    if (this.collisionSparkButton) {
      this.collisionSparkButton.addEventListener('click', () => {
        if (this.onSurpriseCollision) this.onSurpriseCollision();
      });
    }
    if (this.collisionClearButton) {
      this.collisionClearButton.addEventListener('click', () => {
        if (this.onCollisionClear) this.onCollisionClear();
      });
    }
    if (this.collisionSynthesizeButton) {
      this.collisionSynthesizeButton.addEventListener('click', () => this.synthesizeCollision());
    }
    this.personaSelect.addEventListener('change', () => this.updateActionState());
    for (const button of this.modeButtons) {
      button.addEventListener('click', () => this.setMode(button.dataset.mode));
    }
    this.shelfBackButton.addEventListener('click', () => this.showMain());
    this.loadPersonas();
    this.renderCollisionTray();
    this.updateActionState();
  }

  // Idempotent selection setter: same kind+id keeps the curated state intact.
  setSelection(selection) {
    const next = selection
      ? {
        kind: selection.kind,
        id: String(selection.id),
        label: selection.label || String(selection.id),
        sessionIds: Array.isArray(selection.sessionIds) ? selection.sessionIds.map(String) : null
      }
      : null;
    if (next && this.selection && next.kind === this.selection.kind && next.id === this.selection.id) {
      return;
    }
    this.selection = next;
    this.selectionToken += 1;
    this.blocks = [];
    this.sessionIds = [];
    this.excluded = new Set();
    this.output = '';
    this.generation = null;
    this.generationIds = null;
    this.accentHex = '#ffd66b';
    this.hoverIds = null;
    this.pinnedIds = null;
    this.syncHighlight();
    renderMarkdown(this.outputEl, '');
    this.saveStatusEl.textContent = '';
    this.statusEl.textContent = '';
    this.clearError();
    this.selectionEl.textContent = next
      ? `${next.kind}: ${next.label}`
      : 'select a session or idea spire';
    this.autoPersonasEl.replaceChildren(
      emptyNote('Auto-matched personas appear after curation.')
    );
    this.renderBlocks(next ? 'Not curated yet.' : 'Select a session or idea spire, then curate a slice.');
    this.showMain();
    this.updateActionState();
  }

  showMain() {
    this.shelfSeq += 1;
    if (!this.shelfViewEl.hidden) {
      // Returning from the shelf reader drops only its transient context.
      this.hoverIds = null;
      this.pinnedIds = null;
      this.syncHighlight();
    }
    this.shelfViewEl.hidden = true;
    this.mainEl.hidden = false;
  }

  async openShelf(filename, title = null) {
    const seq = ++this.shelfSeq;
    this.mainEl.hidden = true;
    this.shelfViewEl.hidden = false;
    this.shelfTitleEl.textContent = title || filename;
    this.shelfContentEl.replaceChildren(emptyNote('Loading shelf artifact…'));
    this.clearError();
    // Shelf reading is a fresh context: drop any pinned/hover constellation.
    this.hoverIds = null;
    this.pinnedIds = null;
    this.syncHighlight();
    try {
      const data = await fetchJson(`/api/shelves/${encodeURIComponent(filename)}`);
      if (seq !== this.shelfSeq) return;
      // Prefer the human shelf title passed by the list row; fall back to the
      // filesystem slug only when no title is available.
      this.shelfTitleEl.textContent = title || data.filename || filename;
      renderMarkdown(this.shelfContentEl, data.content || '', {
        ...this.markdownContext(),
        provenance: true
      });
    } catch (error) {
      if (seq !== this.shelfSeq) return;
      this.shelfContentEl.replaceChildren(emptyNote('Shelf artifact unavailable.'));
      this.showError('Shelf read failed', error);
    }
  }

  // ---- words ↔ world coupling --------------------------------------------

  markdownContext() {
    return { makeSessionChip: (id) => this.createSessionChip(id) };
  }

  createSessionChip(id) {
    const sid = String(id);
    const node = this.resolveSession ? this.resolveSession(sid) : null;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'wisdom-session-chip';
    if (!node) {
      chip.disabled = true;
      chip.textContent = 'Unavailable session';
      chip.title = 'Referenced session is not in the local graph';
      return chip;
    }
    chip.dataset.sessionId = sid;
    const hex = AGENT_HEX[node.agent] || '#f2f3f7';
    const dot = document.createElement('i');
    dot.className = 'chip-dot';
    dot.style.color = hex;
    dot.style.background = hex;
    const date = Number.isFinite(Number(node.start))
      ? new Date(Number(node.start) * 1000).toISOString().slice(0, 10)
      : '';
    const label = document.createElement('span');
    label.className = 'chip-label';
    label.textContent = node.title || 'session';
    chip.append(dot, label);
    if (date) {
      const dateEl = document.createElement('span');
      dateEl.className = 'chip-date';
      dateEl.textContent = date;
      chip.appendChild(dateEl);
    }
    const title = `${node.agent || 'agent'} · ${node.title || sid}`;
    chip.title = title;
    chip.setAttribute('aria-label', `Fly to session: ${title}`);
    chip.addEventListener('click', (event) => {
      event.stopPropagation();
      this.focusCitation(sid);
    });
    return chip;
  }

  focusCitation(id) {
    const sid = String(id);
    // An explicit chip click wins over any transient preview.
    this.hoverIds = null;
    this.pinnedIds = [sid];
    this.syncHighlight();
    if (this.onFlyTo) this.onFlyTo(sid);
  }

  // Precedence: transient hover/focus preview > explicit pin > generation.
  // While the shelf reader is open, the generation constellation does not
  // leak back into the scene — only deliberate pin/preview does.
  syncHighlight() {
    if (this.blocksEl) {
      const titles = this.blocksEl.querySelectorAll('.wisdom-block-title');
      titles.forEach((el, i) => {
        el.setAttribute('aria-pressed', this.isBlockPinned(i) ? 'true' : 'false');
      });
    }
    if (!this.onHighlight) return;
    const ids = this.hoverIds || this.pinnedIds
      || (this.shelfViewEl.hidden ? this.generationIds : null) || [];
    this.onHighlight(ids, this.accentHex);
  }

  // ---- editorial control ---------------------------------------------------

  activeBlocks() {
    return this.blocks.filter((_, i) => !this.excluded.has(i));
  }

  activeCount() {
    return this.blocks.length - this.excluded.size;
  }

  updateActiveCount() {
    if (!this.activeCountEl) return;
    const total = this.blocks.length;
    if (!total) {
      this.activeCountEl.hidden = true;
      this.activeCountEl.textContent = '';
      return;
    }
    const active = this.activeCount();
    this.activeCountEl.hidden = false;
    this.activeCountEl.textContent = active === 0
      ? 'Select at least one thought to rotate the lens.'
      : `${active} of ${total} thoughts active`;
  }

  setMode(mode) {
    if (!Object.prototype.hasOwnProperty.call(MODE_LABELS, mode)) return;
    this.mode = mode;
    for (const button of this.modeButtons) {
      const active = button.dataset.mode === mode;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  setStatus(text) {
    this.statusEl.textContent = text;
  }

  clearError() {
    this.errorEl.hidden = true;
    this.errorEl.textContent = '';
  }

  showError(prefix, error) {
    const message = error instanceof Error ? error.message : String(error);
    this.errorEl.textContent = `${prefix}: ${message}. If this page is statically served, the Wisdom API is unavailable.`;
    this.errorEl.hidden = false;
  }

  beginOperation() {
    this.operations += 1;
    this.busy = true;
    this.updateActionState();
  }

  endOperation() {
    this.operations = Math.max(0, this.operations - 1);
    this.busy = this.operations > 0;
    this.updateActionState();
  }

  setCollisionItems(items) {
    this.collisionItems = Array.isArray(items) ? items.slice(0, 5) : [];
    this.renderCollisionTray();
    this.updateActionState();
  }

  renderCollisionTray() {
    if (!this.collisionListEl) return;
    const count = this.collisionItems.length;
    if (this.collisionCountEl) {
      this.collisionCountEl.textContent = `${count}/5`;
      this.collisionCountEl.classList.toggle('is-ready', count >= 2);
    }
    if (this.collisionClearButton) {
      this.collisionClearButton.hidden = count === 0;
    }
    this.collisionListEl.replaceChildren();
    if (!count) {
      this.collisionListEl.appendChild(
        emptyNote('Pin 2–5 marbles with Shift+Click, or trigger Surprise collision.')
      );
      return;
    }
    for (const item of this.collisionItems) {
      const sid = String(item.id);
      const row = document.createElement('div');
      row.className = 'collision-item';

      const main = document.createElement('button');
      main.type = 'button';
      main.className = 'collision-item-main';
      main.title = `${item.agent || 'agent'} · ${item.title || sid}`;
      const dot = document.createElement('i');
      dot.className = 'collision-item-dot';
      const hex = AGENT_HEX[item.agent] || '#f2f3f7';
      dot.style.color = hex;
      dot.style.background = hex;

      const title = document.createElement('span');
      title.className = 'collision-item-title';
      title.textContent = item.title || sid;

      const meta = document.createElement('span');
      meta.className = 'collision-item-meta';
      const dateStr = Number.isFinite(Number(item.end || item.start)) && Number(item.end || item.start) > 0
        ? new Date(Number(item.end || item.start) * 1000).toISOString().slice(0, 10)
        : '';
      meta.textContent = [item.agent || 'agent', dateStr].filter(Boolean).join(' · ');

      main.append(dot, title, meta);
      main.addEventListener('click', () => {
        if (this.onFlyTo) this.onFlyTo(sid);
      });

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'collision-item-remove';
      remove.textContent = '×';
      remove.title = 'Unpin from collision tray';
      remove.setAttribute('aria-label', `Unpin ${item.title || sid}`);
      remove.addEventListener('click', (event) => {
        event.stopPropagation();
        if (this.onCollisionRemove) this.onCollisionRemove(sid);
      });

      row.append(main, remove);
      this.collisionListEl.appendChild(row);
    }
  }

  updateActionState() {
    const activeCount = this.activeCount();
    this.curateButton.disabled = this.busy || !this.selection;
    this.reframeButton.disabled = this.busy || !this.selection || !activeCount || !this.personaSelect.value;
    this.saveButton.disabled = this.busy || !this.output;
    this.personaSelect.disabled = this.busy;
    if (this.collisionSynthesizeButton) {
      this.collisionSynthesizeButton.disabled = this.busy || this.collisionItems.length < 2 || this.collisionItems.length > 5;
    }
    if (this.collisionSparkButton) this.collisionSparkButton.disabled = this.busy;
    if (this.collisionClearButton) this.collisionClearButton.disabled = this.busy;
    if (this.collisionContradictionEl) this.collisionContradictionEl.disabled = this.busy;
    for (const button of this.modeButtons) button.disabled = this.busy;
    for (const toggle of this.blocksEl.querySelectorAll('.wisdom-block-toggle')) {
      toggle.disabled = this.busy;
    }
  }

  async post(path, payload) {
    return fetchJson(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  }

  loadPersonas() {
    if (!this.personaPromise) {
      this.personaPromise = fetchJson('/api/personas')
        .then((data) => {
          this.populatePersonas(data.personas || []);
          return data.personas || [];
        })
        .catch((error) => {
          this.populatePersonas([]);
          this.showError('Persona registry unavailable', error);
          return [];
        });
    }
    return this.personaPromise;
  }

  populatePersonas(personas) {
    const current = this.personaSelect.value;
    this.personaSelect.replaceChildren();
    if (!personas.length) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = 'persona registry unavailable';
      this.personaSelect.appendChild(option);
      this.updateActionState();
      return;
    }
    for (const persona of personas) this.addPersonaOption(persona);
    if ([...this.personaSelect.options].some((option) => option.value === current)) this.personaSelect.value = current;
    this.updateActionState();
  }

  addPersonaOption(persona) {
    if (!persona || !persona.slug) return;
    if ([...this.personaSelect.options].some((option) => option.value === persona.slug)) return;
    const option = document.createElement('option');
    option.value = persona.slug;
    const domain = persona.domain || (persona.tags || []).join(', ');
    option.textContent = `${persona.name || persona.slug}${domain ? ` — ${String(domain).slice(0, 54)}` : ''}`;
    this.personaSelect.appendChild(option);
  }

  renderAutoPersonas(personas) {
    this.autoPersonasEl.replaceChildren();
    if (!personas.length) {
      this.autoPersonasEl.appendChild(emptyNote('No auto-matched personas returned.'));
      return;
    }
    personas.forEach((persona, index) => {
      this.addPersonaOption(persona);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'persona-hit';
      const name = document.createElement('b');
      name.textContent = `${index + 1}. ${persona.name || persona.slug}`;
      const desc = document.createElement('span');
      desc.textContent = persona.description || persona.domain || '';
      button.append(name, desc);
      button.addEventListener('click', () => {
        this.addPersonaOption(persona);
        this.personaSelect.value = persona.slug;
        this.updateActionState();
      });
      this.autoPersonasEl.appendChild(button);
    });
    if (!this.personaSelect.value && personas[0].slug) this.personaSelect.value = personas[0].slug;
    this.updateActionState();
  }

  blockCitationIds(block) {
    return [block.source_session_id].filter(Boolean).map(String);
  }

  isBlockPinned(index) {
    const ids = this.blockCitationIds(this.blocks[index]);
    return Boolean(ids.length && this.pinnedIds && ids.every((id) => this.pinnedIds.includes(id)));
  }

  renderBlocks(emptyText = '') {
    this.blocksEl.replaceChildren();
    if (!this.blocks.length) {
      this.blocksEl.appendChild(emptyNote(emptyText || 'No curated blocks.'));
      this.updateActiveCount();
      return;
    }
    this.blocks.forEach((block, index) => {
      const article = document.createElement('article');
      article.className = 'wisdom-block';
      if (this.excluded.has(index)) article.classList.add('is-excluded');
      const blockIds = this.blockCitationIds(block);

      const head = document.createElement('div');
      head.className = 'wisdom-block-head';
      const title = document.createElement('button');
      title.type = 'button';
      title.className = 'wisdom-block-title';
      title.textContent = block.title || 'untitled block';
      title.setAttribute('aria-pressed', this.isBlockPinned(index) ? 'true' : 'false');
      title.title = 'Pin this thought in the 3D scene';
      title.disabled = !blockIds.length;
      title.addEventListener('click', () => {
        this.pinnedIds = this.isBlockPinned(index) ? null : blockIds.slice();
        this.syncHighlight();
      });
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'wisdom-block-toggle';
      const included = !this.excluded.has(index);
      toggle.setAttribute('aria-pressed', included ? 'true' : 'false');
      toggle.setAttribute('aria-label', `Include block ${index + 1} in synthesis`);
      toggle.textContent = included ? 'included' : 'excluded';
      toggle.disabled = this.busy;
      toggle.addEventListener('click', () => {
        if (this.excluded.has(index)) this.excluded.delete(index);
        else this.excluded.add(index);
        const on = !this.excluded.has(index);
        article.classList.toggle('is-excluded', !on);
        toggle.setAttribute('aria-pressed', on ? 'true' : 'false');
        toggle.textContent = on ? 'included' : 'excluded';
        this.updateActiveCount();
        this.updateActionState();
      });
      head.append(title, toggle);
      article.appendChild(head);

      const ctx = this.markdownContext();
      const thought = document.createElement('p');
      thought.className = 'wisdom-block-thought';
      renderInline(thought, block.thought || '', ctx);
      const feeling = document.createElement('p');
      feeling.className = 'wisdom-block-feeling';
      const em = document.createElement('em');
      em.textContent = 'feeling: ';
      feeling.appendChild(em);
      renderInline(feeling, block.feeling || '', ctx);
      const quote = document.createElement('q');
      quote.className = 'wisdom-block-quote';
      renderInline(quote, block.quote || '', ctx);
      article.append(thought, feeling, quote);

      if (blockIds.length || block.source_title) {
        const cite = document.createElement('p');
        cite.className = 'wisdom-block-src';
        cite.appendChild(document.createTextNode('source: '));
        if (blockIds.length) {
          cite.appendChild(this.createSessionChip(blockIds[0]));
        } else {
          cite.appendChild(document.createTextNode(block.source_title || 'session'));
        }
        article.appendChild(cite);
      }

      // Hover/focus previews the block's constellation without pinning it.
      if (blockIds.length) {
        article.addEventListener('pointerenter', () => {
          this.hoverIds = blockIds.slice();
          this.syncHighlight();
        });
        article.addEventListener('pointerleave', () => {
          this.hoverIds = null;
          this.syncHighlight();
        });
        article.addEventListener('focusin', () => {
          this.hoverIds = blockIds.slice();
          this.syncHighlight();
        });
        article.addEventListener('focusout', (event) => {
          if (!article.contains(event.relatedTarget)) {
            this.hoverIds = null;
            this.syncHighlight();
          }
        });
      }
      this.blocksEl.appendChild(article);
    });
    this.updateActiveCount();
  }

  async curate(force = false, { strictSlice = false } = {}) {
    if (!this.selection || (this.busy && !force)) return false;
    const seq = ++this.curateSeq;
    const token = this.selectionToken;
    this.beginOperation();
    this.clearError();
    this.output = '';
    this.generation = null;
    this.generationIds = null;
    this.hoverIds = null;
    this.pinnedIds = null;
    this.accentHex = '#ffd66b';
    this.syncHighlight();
    renderMarkdown(this.outputEl, '');
    this.saveStatusEl.textContent = '';
    this.renderBlocks('Curating bounded transcript slice…');
    this.setStatus('Curating bounded transcript slice…');
    const isCollision = this.selection.kind === 'collision' || strictSlice;
    const payload = this.selection.kind === 'session'
      ? { session_ids: [this.selection.id], limit: 10 }
      : (Array.isArray(this.selection.sessionIds) && this.selection.sessionIds.length
        ? {
          session_ids: this.selection.sessionIds.slice(0, 10),
          limit: Math.max(5, Math.min(10, this.selection.sessionIds.length)),
          ...(isCollision ? { strict_slice: true } : {})
        }
        : { cluster_id: this.selection.id, limit: 10 });
    try {
      const data = await this.post('/api/curate', payload);
      // Stale if a newer curate ran OR the selection changed mid-flight.
      if (seq !== this.curateSeq || token !== this.selectionToken) return false;
      this.blocks = Array.isArray(data.blocks) ? data.blocks : [];
      this.sessionIds = Array.isArray(data.session_ids) ? data.session_ids : [];
      this.excluded = new Set();
      this.renderBlocks();
      this.renderAutoPersonas(Array.isArray(data.personas) ? data.personas : []);
      const lane = data.lane && data.lane.name ? ` · ${data.lane.name}${data.lane.model ? `/${data.lane.model}` : ''}` : '';
      const missing = Array.isArray(data.missing) && data.missing.length ? ` · ${data.missing.length} missing` : '';
      this.setStatus(`Curated ${this.blocks.length} blocks from ${this.sessionIds.length} sessions${lane}${missing}.`);
      return true;
    } catch (error) {
      if (seq !== this.curateSeq || token !== this.selectionToken) return false;
      this.blocks = [];
      this.sessionIds = [];
      this.excluded = new Set();
      this.renderBlocks('Curation unavailable.');
      this.setStatus('Curation unavailable.');
      this.showError('Curation failed', error);
      return false;
    } finally {
      this.endOperation();
    }
  }

  async synthesizeCollision() {
    if (this.busy) return;
    if (this.collisionItems.length < 2 || this.collisionItems.length > 5) {
      this.showError('Collision unavailable', new Error('Pin 2 to 5 marbles before synthesizing a collision.'));
      return;
    }
    const ids = this.collisionItems.map((item) => String(item.id));
    const names = this.collisionItems.map((item) => item.title || item.id).slice(0, 2).join(' × ');
    const label = ids.length > 2 ? `${names} (+${ids.length - 2})` : names;
    this.setSelection({
      kind: 'collision',
      id: ids.join('+'),
      label: `Collision: ${label}`,
      sessionIds: ids
    });
    const curated = await this.curate(true, { strictSlice: true });
    if (!curated || !this.activeCount()) return;
    await this.loadPersonas();
    if (!this.personaSelect.value && this.personaSelect.options.length) {
      this.personaSelect.value = this.personaSelect.options[0].value;
      this.updateActionState();
    }
    if (!this.personaSelect.value) {
      this.showError('Collision synthesis unavailable', new Error('no persona lens available'));
      return;
    }
    const promptStyle = this.collisionContradictionEl && this.collisionContradictionEl.checked
      ? 'contradiction_resolution'
      : 'standard';
    await this.reframe({ promptStyle });
  }

  async reframe({ promptStyle = null } = {}) {
    if (!this.selection || this.busy) return;
    const submitted = this.activeBlocks();
    if (!submitted.length) {
      this.updateActiveCount();
      this.showError('Lens rotation unavailable', new Error('Select at least one thought to rotate the lens.'));
      return;
    }
    const personaSlug = this.personaSelect.value;
    if (!personaSlug) {
      this.showError('Lens rotation unavailable', new Error('choose a persona lens'));
      return;
    }
    const token = this.selectionToken;
    const mode = this.mode;
    const effectiveStyle = promptStyle
      || (this.collisionContradictionEl && this.collisionContradictionEl.checked ? 'contradiction_resolution' : 'standard');
    this.beginOperation();
    this.clearError();
    this.setStatus(effectiveStyle === 'contradiction_resolution'
      ? `Colliding contradictions via ${mode} lens…`
      : `Rotating ${mode} lens…`);
    try {
      const data = await this.post('/api/reframe', {
        blocks: submitted,
        persona_slug: personaSlug,
        mode,
        prompt_style: effectiveStyle
      });
      if (token !== this.selectionToken) return;
      const output = data[mode] || data.output || '';
      if (!output) throw new Error('server returned no reframed output');
      this.output = String(output);
      // The submitted subset (not the full curation) is what this artifact
      // cites: pin its session ids onto the generation for save metadata.
      const submittedIds = [...new Set(
        submitted.map((b) => String(b.source_session_id || '')).filter(Boolean)
      )];
      const submittedSet = new Set(submittedIds);
      const cited = [];
      for (const m of this.output.matchAll(CITE_PARSE_G)) {
        if (submittedSet.has(m[1]) && !cited.includes(m[1])) cited.push(m[1]);
      }
      // Legacy responses without explicit citation tokens fall back to the
      // submitted ids so the constellation still reflects the lens input.
      this.generationIds = cited.length ? cited : submittedIds;
      this.accentHex = accentForSlug(personaSlug);
      if (this.shelfViewEl.hidden) {
        this.hoverIds = null;
        this.pinnedIds = null;
      }
      const parentSessionIds = this.selection.kind === 'collision' && Array.isArray(this.selection.sessionIds)
        ? [...new Set([...this.selection.sessionIds.map(String), ...submittedIds])]
        : submittedIds;
      this.generation = {
        persona_slug: personaSlug,
        mode,
        prompt_style: effectiveStyle,
        sessionIds: submittedIds,
        parentSessionIds
      };
      renderMarkdown(this.outputEl, this.output, this.markdownContext());
      this.syncHighlight();
      this.saveStatusEl.textContent = '';
      this.setStatus(`${MODE_LABELS[mode] || 'Breakthrough'} output ready. Citations are inline.`);
    } catch (error) {
      if (token !== this.selectionToken) return;
      this.output = '';
      this.generation = null;
      this.generationIds = null;
      this.syncHighlight();
      renderMarkdown(this.outputEl, '');
      this.setStatus('Lens rotation unavailable.');
      this.showError('Lens rotation failed', error);
    } finally {
      this.endOperation();
    }
  }

  async save() {
    if (!this.output || this.busy) return;
    const generation = this.generation
      || {
        persona_slug: this.personaSelect.value,
        mode: this.mode,
        prompt_style: (this.collisionContradictionEl && this.collisionContradictionEl.checked) ? 'contradiction_resolution' : 'standard',
        sessionIds: this.sessionIds,
        parentSessionIds: (this.selection && Array.isArray(this.selection.sessionIds) && this.selection.sessionIds.length)
          ? this.selection.sessionIds
          : this.sessionIds
      };
    // Label the artifact with the persona that generated it, not whatever the
    // dropdown happens to show now.
    const genOption = [...this.personaSelect.options].find((o) => o.value === generation.persona_slug);
    const personaName = (genOption && genOption.textContent) || generation.persona_slug || 'persona';
    const title = `${this.selection.label} · ${generation.mode} · ${personaName}`.slice(0, 140);
    const parentSessionIds = [...new Set(
      (generation.parentSessionIds || generation.sessionIds || this.sessionIds || []).map(String).filter(Boolean)
    )];
    const metadata = {
      selection_kind: this.selection.kind,
      selection_id: this.selection.id,
      selection_label: this.selection.label,
      mode: generation.mode,
      prompt_style: generation.prompt_style || 'standard',
      persona_slug: generation.persona_slug,
      session_ids: generation.sessionIds || this.sessionIds,
      parent_session_ids: parentSessionIds
    };
    if (this.selection.kind === 'cluster') metadata.cluster_id = this.selection.id;
    const token = this.selectionToken;
    const content = this.output;
    this.beginOperation();
    this.clearError();
    this.saveStatusEl.textContent = 'saving…';
    try {
      const data = await this.post('/api/save', { title, content, metadata });
      if (token !== this.selectionToken) return;
      this.saveStatusEl.textContent = `saved: ${data.filename || data.path || 'shelf artifact'}`;
      this.setStatus(data.synthesis
        ? 'Minted Synthesis Marble & saved to local Wisdom Library shelf.'
        : 'Saved to the local Wisdom Library shelf.');
      if (this.onSaved) this.onSaved(data.filename || '', data.synthesis || null);
    } catch (error) {
      if (token !== this.selectionToken) return;
      this.saveStatusEl.textContent = '';
      this.showError('Save failed', error);
    } finally {
      this.endOperation();
    }
  }
}
