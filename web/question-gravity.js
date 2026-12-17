// Atlas 4D · Feynman "Twelve Favorite Problems" token/semantic matcher.
// Maps non-routine archive & live sessions to their single closest Standing Question Spire.

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'are', 'was',
  'were', 'have', 'has', 'had', 'not', 'but', 'you', 'your', 'can', 'will',
  'use', 'using', 'used', 'how', 'what', 'when', 'where', 'why', 'which', 'who',
  'then', 'than', 'also', 'just', 'more', 'some', 'only', 'about', 'there',
  'their', 'they', 'them', 'been', 'being', 'does', 'did', 'doing', 'out',
  'over', 'after', 'before', 'between', 'through', 'other', 'all', 'new',
  'one', 'two', 'too', 'very', 'would', 'could', 'should', 'make', 'get',
  'our', 'keep', 'keeps', 'half', 'today', 'todays', 'without', 'separate',
  'across', 'inside', 'outside', 'each', 'many', 'most', 'much', 'such',
  'do', 'is', 'am', 'be', 'to', 'of', 'in', 'on', 'at', 'by', 'or', 'an', 'as', 'it', 'we'
]);

const ROUTINE_KEYWORDS = [
  'routine ledger', 'fleet health', 'watchdog', 'daily pulse',
  'daily tidy', 'self-review', 'crumpet-unlock-watch',
  'marketplace deal scan', 'fleet-consolidation-scout', 'dispatcher', 'market desk'
];

// Lightweight bidirectional semantic concept clusters for Feynman problem-finding.
const CONCEPT_GROUPS = [
  ['amnesia', 'memory', 'remember', 'recall', 'forget', 'context', 'persistence', 'continuity', 'state', 'amnesiac'],
  ['agent', 'multi-agent', 'subagent', 'swarm', 'fleet', 'hermes', 'devin', 'claude', 'aside', 'orchestration'],
  ['log', 'coding', 'transcript', 'history', 'journal', 'audit', 'trace', 'note', 'notes', 'vault', 'obsidian'],
  ['missing', 'blind', 'gap', 'gaps', 'unseen', 'neglect', 'overlook', 'shadow', 'external'],
  ['knot', 'friction', 'bug', 'error', 'fail', 'failure', 'lockout', 'timeout', 'blocked', 'retry', 'crash', 'debug'],
  ['abstraction', 'pattern', 'architecture', 'module', 'interface', 'shared', 'helper', 'refactor', 'primitive'],
  ['converge', 'converging', 'merge', 'unify', 'duplicate', 'overlap', 'bridge', 'synthesis', 'collide'],
  ['tool', 'habit', 'leverage', 'workflow', 'automation', 'automate', 'velocity', 'speed', 'streamline']
];

const CONCEPT_BRIDGES = new Map();
for (const group of CONCEPT_GROUPS) {
  for (const term of group) {
    let set = CONCEPT_BRIDGES.get(term);
    if (!set) {
      set = new Set();
      CONCEPT_BRIDGES.set(term, set);
    }
    for (const peer of group) {
      if (peer !== term) set.add(peer);
    }
  }
}

const TOKEN_RE = /[a-z0-9][a-z0-9_-]{1,30}/g;

export class QuestionMatcher {
  /**
   * Match non-routine sessions against Standing Questions via direct + bridged token overlap.
   */
  constructor({ minScore = 3.0 } = {}) {
    this.minScore = minScore;
  }

  normalizeToken(raw) {
    let tok = String(raw || '').toLowerCase();
    if (!tok || STOPWORDS.has(tok) || /^\d+$/.test(tok)) return '';
    if (tok.length > 5 && tok.endsWith('ies')) {
      tok = `${tok.slice(0, -3)}y`;
    } else if (tok.length > 5 && tok.endsWith('ing')) {
      tok = tok.slice(0, -3);
    } else if (tok.length > 4 && tok.endsWith('s') && !tok.endsWith('ss')) {
      tok = tok.slice(0, -1);
    }
    if (tok.length < 2 || STOPWORDS.has(tok)) return '';
    return tok;
  }

  tokenize(text) {
    const out = new Set();
    const matches = String(text || '').toLowerCase().match(TOKEN_RE);
    if (!matches) return out;
    for (const raw of matches) {
      const norm = this.normalizeToken(raw);
      if (norm) out.add(norm);
      if (raw.includes('-')) {
        for (const part of raw.split('-')) {
          const sub = this.normalizeToken(part);
          if (sub) out.add(sub);
        }
      }
    }
    return out;
  }

  buildQuestionIndex(questions) {
    const list = Array.isArray(questions) ? questions : [];
    return list.map((q) => {
      const direct = this.tokenize(q.question || '');
      const bridged = new Set();
      for (const tok of direct) {
        const peers = CONCEPT_BRIDGES.get(tok);
        if (!peers) continue;
        for (const peer of peers) {
          const norm = this.normalizeToken(peer) || peer;
          if (!direct.has(norm)) bridged.add(norm);
        }
      }
      return {
        id: String(q.id),
        question: String(q.question || ''),
        direct,
        bridged
      };
    });
  }

  isRoutineSession(node, cluster) {
    const role = String((cluster && cluster.role) || '').trim().toLowerCase();
    if (role === 'routine') return true;
    if (String((node && node.source) || '').trim().toLowerCase() === 'cron') return true;
    const hay = `${(node && node.title) || ''} ${(node && node.project) || ''}`.toLowerCase();
    return ROUTINE_KEYWORDS.some((kw) => hay.includes(kw));
  }

  nodeTokens(node, cluster) {
    const titleToks = this.tokenize(`${node.title || ''} ${(node.tags || []).join(' ')}`);
    const bodyToks = this.tokenize(`${node.project || ''} ${node.summary || ''} ${(cluster && cluster.label) || ''}`);
    return { titleToks, bodyToks };
  }

  scoreMatch(qIndex, titleToks, bodyToks) {
    let score = 0;
    let directHits = 0;
    let bridgedHits = 0;

    for (const tok of qIndex.direct) {
      if (titleToks.has(tok)) {
        score += 3.5;
        directHits += 1;
      } else if (bodyToks.has(tok)) {
        score += 2.2;
        directHits += 1;
      }
    }
    for (const tok of qIndex.bridged) {
      if (titleToks.has(tok)) {
        score += 1.6;
        bridgedHits += 1;
      } else if (bodyToks.has(tok)) {
        score += 1.0;
        bridgedHits += 1;
      }
    }

    if (directHits === 0 && bridgedHits < 2) return 0;
    return score;
  }

  match(questions, nodes, clustersById = null) {
    const qIndices = this.buildQuestionIndex(questions);
    const byQuestion = new Map();
    const byNode = new Map();
    for (const q of qIndices) byQuestion.set(q.id, []);
    if (!qIndices.length || !Array.isArray(nodes)) {
      return { byQuestion, byNode };
    }

    const resolveCluster = (node) => {
      if (!clustersById || node.cluster_id === undefined || node.cluster_id === null) return null;
      const raw = String(node.cluster_id);
      return clustersById.get(raw) || clustersById.get(`idea:${raw}`) || clustersById.get(raw.replace(/^idea:/, '')) || null;
    };

    for (const node of nodes) {
      if (!node || node.id === undefined || node.id === null) continue;
      const sid = String(node.id);
      const cluster = resolveCluster(node);
      if (this.isRoutineSession(node, cluster)) continue;
      const { titleToks, bodyToks } = this.nodeTokens(node, cluster);
      if (!titleToks.size && !bodyToks.size) continue;

      let best = null;
      for (const qIndex of qIndices) {
        const score = this.scoreMatch(qIndex, titleToks, bodyToks);
        if (score < this.minScore) continue;
        if (!best || score > best.score) {
          best = { questionId: qIndex.id, score };
        }
      }
      if (!best) continue;

      const isLive = Boolean(node.live);
      const record = {
        id: sid,
        node,
        questionId: best.questionId,
        score: best.score,
        isLive,
        end: Number(node.end || node.start || 0)
      };
      byQuestion.get(best.questionId).push(record);
      byNode.set(sid, record);
    }

    for (const list of byQuestion.values()) {
      list.sort((a, b) => (Number(b.isLive) - Number(a.isLive)) || (b.score - a.score) || (b.end - a.end) || a.id.localeCompare(b.id));
    }

    return { byQuestion, byNode };
  }
}
