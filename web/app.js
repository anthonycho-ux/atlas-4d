import * as THREE from 'three';
import CameraControls from './vendor/camera-controls.module.js';
import { SessionHighlight } from './session-highlight.js';

CameraControls.install({ THREE });

// Verification-facing lifecycle globals are defined before boot starts so an
// early probe never observes them as missing. atlasSkinReady is one stable
// deferred promise, so even a reference captured during graph loading resolves
// to the final skin decision. atlasRenderReady is specifically a capture
// promise: null means no explicit atlasSetTime capture has completed since
// this page booted.
let resolveAtlasSkinReady;
let atlasSkinReadySettled = false;
window.atlasSkinReady = new Promise((resolve) => {
  resolveAtlasSkinReady = resolve;
});
window.atlasRenderReady = Promise.resolve(null);
let skinLifecycleStatus = { state: 'disabled', reason: 'not-requested' };
let skinLayerStatusProvider = null;

function settleAtlasSkinReady(result) {
  if (atlasSkinReadySettled) return;
  atlasSkinReadySettled = true;
  resolveAtlasSkinReady(result);
}

function publishSkinLifecycle(state, details = {}) {
  skinLifecycleStatus = { state, ...details };
  if (!document.body) return;
  document.body.dataset.skinState = state;
  if (details.reason) document.body.dataset.skinReason = details.reason;
  else delete document.body.dataset.skinReason;
  if (details.error) document.body.dataset.skinError = details.error;
  else delete document.body.dataset.skinError;
}

window.atlasSkinStatus = () => {
  const status = { ...skinLifecycleStatus };
  if (skinLayerStatusProvider) {
    try {
      Object.assign(status, skinLayerStatusProvider());
    } catch (error) {
      status.layerStatusError = error && error.message ? error.message : String(error);
    }
  }
  return status;
};
publishSkinLifecycle('disabled', { reason: 'not-requested' });

const AGENTS = {
  hermes: { color: new THREE.Color('#39d98a'), radius: 23 },
  devin: { color: new THREE.Color('#67a8ff'), radius: 34 },
  claude: { color: new THREE.Color('#c783ff'), radius: 45 },
  aside: { color: new THREE.Color('#ff9e5e'), radius: 56 }
};
const AGENT_HEX = {
  hermes: '#39d98a',
  devin: '#67a8ff',
  claude: '#c783ff',
  aside: '#ff9e5e'
};
const EDGE_COLORS = {
  parent: new THREE.Color('#ffe082'),
  delegation: new THREE.Color('#ff7aa8'),
  same_project: new THREE.Color('#4b739e'),
  semantic: new THREE.Color('#47c8ff')
};
const EDGE_KIND_NAMES = ['parent', 'delegation', 'same_project', 'semantic'];
const EDGE_KIND_TO_CODE = {
  parent: 0,
  delegation: 1,
  same_project: 2,
  semantic: 3
};

const container = document.getElementById('scene');
const loading = document.getElementById('loading');
const statsEl = document.getElementById('stats');
const playButton = document.getElementById('play');
const scrub = document.getElementById('scrub');
const speedSelect = document.getElementById('speed');
const dateLabel = document.getElementById('date-label');
const details = document.getElementById('details');
const closeDetails = document.getElementById('close-details');

const localBadge = document.getElementById('local-badge');
const skinToggleBtn = document.getElementById('skin-toggle');
const layoutTabsEl = document.getElementById('layout-tabs');
const layoutTabBtns = [...document.querySelectorAll('.layout-tab')];
const searchWrapEl = document.getElementById('search-wrap');
const searchInputEl = document.getElementById('search-input');
const searchCountEl = document.getElementById('search-count');
const searchClearEl = document.getElementById('search-clear');
const searchResultsEl = document.getElementById('search-results');
const tourBtn = document.getElementById('tour-btn');

const detailBadgesEl = document.getElementById('detail-badges');
const detailKindBadgeEl = document.getElementById('detail-kind-badge');
const detailLiveBadgeEl = document.getElementById('detail-live-badge');
const detailSummaryEl = document.getElementById('detail-summary');
const detailClusterRowEl = document.getElementById('detail-cluster-row');
const detailClusterPillEl = document.getElementById('detail-cluster-pill');
const detailRelatedSectionEl = document.getElementById('detail-related-section');
const detailRelatedListEl = document.getElementById('detail-related-list');
const detailMembersSectionEl = document.getElementById('detail-members-section');
const detailMembersListEl = document.getElementById('detail-members-list');
const detailResumePreviewEl = document.getElementById('detail-resume-preview');
const detailActionsEl = document.getElementById('detail-actions');
const copyResumeBtn = document.getElementById('copy-resume-btn');
const flySelectedBtn = document.getElementById('fly-selected-btn');
const isolateClusterBtn = document.getElementById('isolate-cluster-btn');

function hash01(text, salt = 0) {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}

function parseQueryTime(value, fallback) {
  if (!value) return fallback;
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms / 1000 : fallback;
}

function isoDateTime(seconds) {
  return new Date(seconds * 1000).toISOString().replace('.000Z', 'Z');
}

function shortDate(seconds) {
  return `${new Date(seconds * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function makeTextSprite(text, color = '#cfe8ff') {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.font = '600 42px system-ui, -apple-system, Segoe UI, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.shadowColor = 'rgba(70, 180, 255, 0.75)';
  ctx.shadowBlur = 14;
  ctx.fillStyle = color;
  const label = text.length > 24 ? `${text.slice(0, 21)}…` : text;
  ctx.fillText(label, canvas.width / 2, canvas.height / 2);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const material = new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false });
  const sprite = new THREE.Sprite(material);
  sprite.scale.set(13, 3.25, 1);
  return sprite;
}

function makeClusterLabelSprite(text) {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 96;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.font = '700 32px Inter, system-ui, -apple-system, Segoe UI, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.shadowColor = 'rgba(4, 8, 22, 0.95)';
  ctx.shadowBlur = 12;
  ctx.fillStyle = '#f4f8ff';
  const label = text.length > 34 ? `${text.slice(0, 31)}…` : text;
  ctx.fillText(label, canvas.width / 2, canvas.height / 2);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const material = new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false });
  const sprite = new THREE.Sprite(material);
  sprite.scale.set(10.0, 1.85, 1);
  return sprite;
}

function makeRadialGlowTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  const grad = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0.0, 'rgba(255, 255, 255, 1.0)');
  grad.addColorStop(0.25, 'rgba(255, 255, 255, 0.55)');
  grad.addColorStop(0.6, 'rgba(255, 255, 255, 0.12)');
  grad.addColorStop(1.0, 'rgba(255, 255, 255, 0.0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 64, 64);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

async function copyText(text) {
  if (!text) return false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_error) {
      // Fallback below when clipboard API is denied in headless/http context.
    }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch (_error) {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}

// Engine seam: the unified studio boots GPS against a shared graph and drives
// it through the returned handle — { setActive, focus, reset, setAgents,
// setLayout, toggleSkin }. With `deferred` the scene is built but nothing
// renders or schedules frames until setActive(true).
export async function bootGps({ graph: providedGraph, container: providedContainer = null, onSelect = null, onContext = null, deferred = false } = {}) {
  const params = new URLSearchParams(window.location.search);
  const localMode = params.get('mode') === 'local';
  let graph = providedGraph;
  if (!graph) {
    const graphUrl = localMode ? './local-graph.json' : './graph.json';
    const response = await fetch(graphUrl, { cache: 'no-store' });
    if (!response.ok) {
      if (localMode && response.status === 404) {
        throw new Error('local-graph.json not found — run: python3 extract_local.py');
      }
      throw new Error(`${localMode ? 'local-graph.json' : 'graph.json'} HTTP ${response.status}`);
    }
    graph = await response.json();
  }
  const nodes = graph.nodes;
  const edges = graph.edges;
  const clusters = localMode && Array.isArray(graph.clusters) ? graph.clusters : [];

  const skinParam = params.get('skin');
  const skinCaptureRequested = Boolean(skinParam && skinParam !== '0');
  const staticMode = params.get('static') === '1';

  if (localMode) {
    document.body.classList.add('local-mode');
    localBadge.hidden = false;
    skinToggleBtn.hidden = false;
    layoutTabsEl.hidden = false;
    searchWrapEl.hidden = false;
    tourBtn.hidden = false;
    for (const el of document.querySelectorAll('.local-legend')) {
      el.hidden = false;
    }
  }

  const scene = new THREE.Scene();
  const bgHex = localMode ? '#07080d' : '#050711';
  scene.background = new THREE.Color(bgHex);
  scene.fog = new THREE.FogExp2(bgHex, localMode ? 0.0035 : 0.006);

  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  const mount = providedContainer || container;
  mount.appendChild(renderer.domElement);

  const CRASH_FLAG_KEY = 'atlas4d.glCrash';
  let contextLossGuardInstalled = false;
  function ensureContextLossGuard() {
    if (contextLossGuardInstalled) return;
    contextLossGuardInstalled = true;
    let crashGuardActive = false;
    try {
      crashGuardActive = Boolean(sessionStorage.getItem(CRASH_FLAG_KEY));
    } catch (_error) {
      crashGuardActive = false;
    }
    let contextLost = false;
    let contextReloadScheduled = false;
    renderer.domElement.addEventListener('webglcontextlost', (event) => {
      contextLost = true;
      event.preventDefault();
      document.body.dataset.glContextLost = '1';
      try { sessionStorage.setItem(CRASH_FLAG_KEY, '1'); } catch (_error) { /* ignore */ }
    });
    renderer.domElement.addEventListener('webglcontextrestored', () => {
      if (contextReloadScheduled) return;
      if (crashGuardActive) {
        document.body.dataset.glContextLoopGuard = '1';
        console.error('WebGL context lost again while the crash guard is active; not reloading');
        return;
      }
      contextReloadScheduled = true;
      window.location.reload();
    });
    window.setTimeout(() => {
      if (contextLost) return;
      try { sessionStorage.removeItem(CRASH_FLAG_KEY); } catch (_error) { /* ignore */ }
      crashGuardActive = false;
    }, 30000);
  }
  if (skinCaptureRequested) ensureContextLossGuard();

  const camera = new THREE.PerspectiveCamera(localMode ? 50 : 55, window.innerWidth / window.innerHeight, 0.1, 600);
  if (localMode) {
    camera.position.set(0, 28, 66);
  } else {
    camera.position.set(54, 43, 54);
  }
  const navControls = new CameraControls(camera, renderer.domElement);
  // camera-controls engine: zoomToCursor (google earth gesture), smooth
  // inertia, boundary collision. We keep a `.target` Vector3 as the app's
  // source of truth for the gaze point (the existing flyTo/tour logic depends
  // on it) and sync it into the controls.
  navControls.zoomToCursor = true;
  navControls.smoothTime = 0.3;
  navControls.draggingSmoothTime = 0.08;
  navControls.maxDistance = 180;
  navControls.minDistance = 8;
  const navTarget = new THREE.Vector3(0, localMode ? 13 : 9, 0);
  navControls.setTarget(navTarget.x, navTarget.y, navTarget.z, false);
  navControls.setPosition(camera.position.x, camera.position.y, camera.position.z, false);

  // OrbitControls-compatible surface used by the rest of the app. The engine
  // owns the gaze target during user input; the app only redirects it when it
  // explicitly writes `.target` (flyTo/tour). We detect app writes by comparing
  // against the last value we pushed.
  const navClock = { last: null };
  const _pushedTarget = new THREE.Vector3().copy(navTarget);
  const _readTmp = new THREE.Vector3();
  const controls = {
    target: navTarget,
    enabled: true,
    _cc: navControls,
    update() {
      // if the app wrote a new target since last push, redirect the engine
      if (!navTarget.equals(_pushedTarget)) {
        navControls.setTarget(navTarget.x, navTarget.y, navTarget.z, true);
        _pushedTarget.copy(navTarget);
      } else {
        // otherwise adopt wherever the engine/user has taken the target, so
        // orbiting/zooming isn't stomped each frame
        navControls.getTarget(_readTmp, false);
        navTarget.copy(_readTmp);
        _pushedTarget.copy(_readTmp);
      }
      const nowT = performance.now() / 1000;
      const dt = navClock.last === null ? 0.016 : Math.min(0.1, nowT - navClock.last);
      navClock.last = nowT;
      return navControls.update(dt);
    },
    addEventListener(...a) { return navControls.addEventListener(...a); },
    removeEventListener(...a) { return navControls.removeEventListener(...a); }
  };
  camera.lookAt(navTarget);
  controls.update();

  scene.add(new THREE.AmbientLight('#c9d8ff', 1.6));
  const keyLight = new THREE.DirectionalLight('#ffffff', 2.2);
  keyLight.position.set(35, 70, 20);
  scene.add(keyLight);

  // Citation tether/halos exist only inside the studio (local + deferred);
  // the public boot path keeps zero extra objects in the scene.
  const sessionHighlight = (localMode && deferred) ? new SessionHighlight(scene) : null;

  // Reference rings & radial project guides grouped so Semantic/Ideas modes can hide them.
  const ringGuidesGroup = new THREE.Group();
  ringGuidesGroup.name = 'ringGuides';
  scene.add(ringGuidesGroup);

  const presentAgents = new Set(nodes.map((node) => node.agent));
  const ringAgents = localMode
    ? Object.entries(AGENTS).filter(([agent]) => presentAgents.has(agent))
    : Object.entries(AGENTS).filter(([agent]) => agent !== 'aside');

  for (const [agent, cfg] of ringAgents) {
    const points = [];
    for (let i = 0; i <= 160; i += 1) {
      const a = (i / 160) * Math.PI * 2;
      points.push(new THREE.Vector3(Math.cos(a) * cfg.radius, 0, Math.sin(a) * cfg.radius));
    }
    const geometry = new THREE.BufferGeometry().setFromPoints(points);
    const material = new THREE.LineBasicMaterial({ color: cfg.color, transparent: true, opacity: 0.72 });
    ringGuidesGroup.add(new THREE.Line(geometry, material));

    const label = makeTextSprite(agent, `#${cfg.color.getHexString()}`);
    label.position.set(cfg.radius, 0.25, 0);
    ringGuidesGroup.add(label);
  }

  const projectCounts = new Map();
  for (const node of nodes) projectCounts.set(node.project, (projectCounts.get(node.project) || 0) + 1);
  const projects = [...projectCounts.keys()].sort((a, b) => {
    const diff = projectCounts.get(b) - projectCounts.get(a);
    return diff || a.localeCompare(b);
  });
  const projectIndex = new Map(projects.map((project, index) => [project, index]));
  const projectStep = (Math.PI * 2) / Math.max(1, projects.length);

  // Radial project spokes and labels for the largest project groups.
  const spokeOuter = localMode ? 62 : 52;
  const spokePositions = [];
  for (const project of projects) {
    const angle = projectIndex.get(project) * projectStep;
    spokePositions.push(Math.cos(angle) * 15, -0.03, Math.sin(angle) * 15);
    spokePositions.push(Math.cos(angle) * spokeOuter, -0.03, Math.sin(angle) * spokeOuter);
  }
  const spokeGeometry = new THREE.BufferGeometry();
  spokeGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(spokePositions), 3));
  ringGuidesGroup.add(new THREE.LineSegments(
    spokeGeometry,
    new THREE.LineBasicMaterial({ color: '#243a67', transparent: true, opacity: 0.42 })
  ));

  projects.slice(0, 14).forEach((project) => {
    const angle = projectIndex.get(project) * projectStep;
    const label = makeTextSprite(project);
    label.position.set(Math.cos(angle) * (spokeOuter + 3), 1.2, Math.sin(angle) * (spokeOuter + 3));
    ringGuidesGroup.add(label);
  });

  // A restrained fixed starfield gives depth without representing data.
  const starPositions = new Float32Array(650 * 3);
  for (let i = 0; i < 650; i += 1) {
    const a = hash01(`star-a-${i}`) * Math.PI * 2;
    const r = 85 + hash01(`star-r-${i}`) * 95;
    const y = -18 + hash01(`star-y-${i}`) * 105;
    starPositions[i * 3] = Math.cos(a) * r;
    starPositions[i * 3 + 1] = y;
    starPositions[i * 3 + 2] = Math.sin(a) * r;
  }
  const starGeometry = new THREE.BufferGeometry();
  starGeometry.setAttribute('position', new THREE.BufferAttribute(starPositions, 3));
  scene.add(new THREE.Points(
    starGeometry,
    new THREE.PointsMaterial({ color: '#5f789d', size: 0.42, transparent: true, opacity: 0.55, sizeAttenuation: true })
  ));

  const ringPositions = new Float32Array(nodes.length * 3);
  const semanticPositions = localMode ? new Float32Array(nodes.length * 3) : null;
  const positions = new Float32Array(nodes.length * 3);
  const baseColors = [];
  const nodeIndex = new Map();

  const requestedLayout = params.get('layout');
  let layoutMode = localMode
    ? (['ring', 'semantic', 'ideas'].includes(requestedLayout) ? requestedLayout : 'semantic')
    : 'ring';

  nodes.forEach((node, index) => {
    nodeIndex.set(node.id, index);
    const cfg = AGENTS[node.agent] || AGENTS.hermes;
    const pIndex = projectIndex.get(node.project) || 0;
    const wedge = projectStep * 0.58;
    const angle = pIndex * projectStep + (hash01(`${node.id}:angle`, 11) - 0.5) * wedge;
    const radius = cfg.radius + (hash01(`${node.id}:radius`, 23) - 0.5) * 4.2;
    const height = Math.log1p(Math.max(0, node.size)) * 3;
    const rx = Math.cos(angle) * radius;
    const ry = height;
    const rz = Math.sin(angle) * radius;
    ringPositions[index * 3] = rx;
    ringPositions[index * 3 + 1] = ry;
    ringPositions[index * 3 + 2] = rz;

    if (semanticPositions) {
      const hasSem = Number.isFinite(node.sx) && Number.isFinite(node.sy) && Number.isFinite(node.sz);
      semanticPositions[index * 3] = hasSem ? node.sx : rx;
      semanticPositions[index * 3 + 1] = hasSem ? node.sy : ry;
      semanticPositions[index * 3 + 2] = hasSem ? node.sz : rz;
    }
    baseColors.push((AGENTS[node.agent] || AGENTS.hermes).color.clone());
  });

  positions.set(layoutMode === 'semantic' && semanticPositions ? semanticPositions : ringPositions);

  // Pre-index edges as typed arrays and adjacency lists for fast rendering & inspection.
  const edgeA = new Int32Array(edges.length);
  const edgeB = new Int32Array(edges.length);
  const edgeKindCode = new Uint8Array(edges.length);
  const edgeWeight = new Float32Array(edges.length);
  const nodeNeighbors = localMode ? new Map() : null;

  for (let i = 0; i < edges.length; i += 1) {
    const edge = edges[i];
    const ai = nodeIndex.get(edge.a);
    const bi = nodeIndex.get(edge.b);
    edgeA[i] = ai === undefined ? -1 : ai;
    edgeB[i] = bi === undefined ? -1 : bi;
    const kindCode = EDGE_KIND_TO_CODE[edge.kind] !== undefined ? EDGE_KIND_TO_CODE[edge.kind] : 2;
    edgeKindCode[i] = kindCode;
    const w = Number.isFinite(edge.weight) ? edge.weight : 1.0;
    edgeWeight[i] = w;
    if (nodeNeighbors && ai !== undefined && bi !== undefined) {
      const kindName = EDGE_KIND_NAMES[kindCode];
      if (!nodeNeighbors.has(ai)) nodeNeighbors.set(ai, []);
      if (!nodeNeighbors.has(bi)) nodeNeighbors.set(bi, []);
      nodeNeighbors.get(ai).push({ idx: bi, kind: kindName, weight: w });
      nodeNeighbors.get(bi).push({ idx: ai, kind: kindName, weight: w });
    }
  }

  const sphere = new THREE.SphereGeometry(0.46, 10, 8);
  const nodeMaterial = new THREE.MeshStandardMaterial({
    color: '#ffffff',
    emissive: localMode ? '#1e2840' : '#000000',
    emissiveIntensity: localMode ? 0.45 : 0.0,
    roughness: localMode ? 0.28 : 0.42,
    metalness: 0.08,
    transparent: true,
    opacity: 0.96
  });
  const nodeMesh = new THREE.InstancedMesh(sphere, nodeMaterial, Math.max(1, nodes.length));
  nodeMesh.count = nodes.length;
  nodeMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  nodeMesh.frustumCulled = false;
  scene.add(nodeMesh);

  let glowTex = null;
  let nodeGlowPoints = null;
  let nodeGlowPositions = null;
  let nodeGlowColors = null;
  let nodeGlowGeometry = null;
  if (localMode) {
    glowTex = makeRadialGlowTexture();
    nodeGlowPositions = new Float32Array(nodes.length * 3);
    nodeGlowColors = new Float32Array(nodes.length * 3);
    nodeGlowGeometry = new THREE.BufferGeometry();
    nodeGlowGeometry.setAttribute('position', new THREE.BufferAttribute(nodeGlowPositions, 3).setUsage(THREE.DynamicDrawUsage));
    nodeGlowGeometry.setAttribute('color', new THREE.BufferAttribute(nodeGlowColors, 3).setUsage(THREE.DynamicDrawUsage));
    nodeGlowPoints = new THREE.Points(
      nodeGlowGeometry,
      new THREE.PointsMaterial({
        map: glowTex,
        size: 2.3,
        transparent: true,
        opacity: 0.55,
        vertexColors: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        sizeAttenuation: true
      })
    );
    nodeGlowPoints.frustumCulled = false;
    scene.add(nodeGlowPoints);
  }

  const edgePositions = new Float32Array(edges.length * 6);
  const edgeColors = new Float32Array(edges.length * 6);
  const edgeGeometry = new THREE.BufferGeometry();
  edgeGeometry.setAttribute('position', new THREE.BufferAttribute(edgePositions, 3).setUsage(THREE.DynamicDrawUsage));
  edgeGeometry.setAttribute('color', new THREE.BufferAttribute(edgeColors, 3).setUsage(THREE.DynamicDrawUsage));
  const edgeLines = new THREE.LineSegments(
    edgeGeometry,
    new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.42, blending: THREE.AdditiveBlending })
  );
  edgeLines.frustumCulled = false;
  scene.add(edgeLines);

  // --- Local-mode Emergent Idea Clusters, Tethers, Bridges & LIVE Rings ----
  let clusterMesh = null;
  let clusterGlowPoints = null;
  let clusterGlowPositions = null;
  let clusterGlowColors = null;
  let clusterGlowGeometry = null;
  let clusterLabelsGroup = null;
  let clusterLabelSprites = [];
  let clusterTetherLines = null;
  let clusterTetherGeometry = null;
  let clusterTetherPositions = null;
  let clusterBridgeLines = null;
  let clusterBridgeGeometry = null;
  let clusterBridgePositions = null;
  let clusterBridgePairs = [];
  let selectedPodHalo = null;
  const clusterByNumId = new Map();
  const clusterById = new Map();
  const clusterMemberIndices = [];
  const clusterTetherIndices = [];
  let liveRingsGroup = null;
  const liveRingEntries = [];

  if (localMode && clusters.length > 0) {
    const diamondGeo = new THREE.OctahedronGeometry(1.05, 0);
    const diamondMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      emissive: '#c98f1c',
      emissiveIntensity: 0.85,
      roughness: 0.22,
      metalness: 0.25,
      transparent: true,
      opacity: 0.96
    });
    clusterMesh = new THREE.InstancedMesh(diamondGeo, diamondMat, clusters.length);
    clusterMesh.count = clusters.length;
    clusterMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    clusterMesh.frustumCulled = false;
    scene.add(clusterMesh);

    clusterGlowPositions = new Float32Array(clusters.length * 3);
    clusterGlowColors = new Float32Array(clusters.length * 3);
    clusterGlowGeometry = new THREE.BufferGeometry();
    clusterGlowGeometry.setAttribute('position', new THREE.BufferAttribute(clusterGlowPositions, 3).setUsage(THREE.DynamicDrawUsage));
    clusterGlowGeometry.setAttribute('color', new THREE.BufferAttribute(clusterGlowColors, 3).setUsage(THREE.DynamicDrawUsage));
    clusterGlowPoints = new THREE.Points(
      clusterGlowGeometry,
      new THREE.PointsMaterial({
        map: glowTex,
        size: 5.5,
        transparent: true,
        opacity: 0.5,
        vertexColors: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        sizeAttenuation: true
      })
    );
    clusterGlowPoints.frustumCulled = false;
    scene.add(clusterGlowPoints);

    clusterLabelsGroup = new THREE.Group();
    clusterLabelsGroup.name = 'clusterLabels';
    scene.add(clusterLabelsGroup);

    let totalTethers = 0;
    clusters.forEach((cluster, cIdx) => {
      clusterById.set(cluster.id, cIdx);
      const numId = Number(String(cluster.id).replace(/^idea:/, ''));
      if (Number.isFinite(numId)) clusterByNumId.set(numId, cIdx);

      const memberSet = new Set();
      for (const id of (cluster.members || [])) {
        const nIdx = nodeIndex.get(id);
        if (nIdx !== undefined) memberSet.add(nIdx);
      }
      if (memberSet.size === 0 && Number.isFinite(numId)) {
        for (let i = 0; i < nodes.length; i += 1) {
          if (nodes[i].cluster_id === numId) memberSet.add(i);
        }
      }
      const members = [...memberSet];
      clusterMemberIndices.push(members);

      const tetherList = [];
      for (const id of (cluster.tether_members || cluster.members || [])) {
        const nIdx = nodeIndex.get(id);
        if (nIdx !== undefined) tetherList.push(nIdx);
        if (tetherList.length >= 12) break;
      }
      clusterTetherIndices.push(tetherList);
      totalTethers += tetherList.length;

      const sprite = makeClusterLabelSprite(cluster.label);
      sprite.position.set(cluster.x, cluster.y + 2.35, cluster.z);
      clusterLabelsGroup.add(sprite);
      clusterLabelSprites.push(sprite);
    });

    clusterTetherPositions = new Float32Array(Math.max(1, totalTethers) * 6);
    clusterTetherGeometry = new THREE.BufferGeometry();
    clusterTetherGeometry.setAttribute(
      'position',
      new THREE.BufferAttribute(clusterTetherPositions, 3).setUsage(THREE.DynamicDrawUsage)
    );
    clusterTetherLines = new THREE.LineSegments(
      clusterTetherGeometry,
      new THREE.LineBasicMaterial({ color: '#ffe184', transparent: true, opacity: 0.38, blending: THREE.AdditiveBlending })
    );
    clusterTetherLines.frustumCulled = false;
    scene.add(clusterTetherLines);

    // Connect clusters via curated semantic bridges (fallback to nearest 2 if missing).
    const seenBridges = new Set();
    for (let i = 0; i < clusters.length; i += 1) {
      const ci = clusters[i];
      if (Array.isArray(ci.bridges) && ci.bridges.length > 0) {
        for (const br of ci.bridges) {
          const j = clusterById.get(br.target);
          if (j === undefined || j === i) continue;
          const a = Math.min(i, j);
          const b = Math.max(i, j);
          const key = `${a}:${b}`;
          if (!seenBridges.has(key)) {
            seenBridges.add(key);
            clusterBridgePairs.push([a, b]);
          }
        }
      } else {
        const dists = [];
        for (let j = 0; j < clusters.length; j += 1) {
          if (i === j) continue;
          const cj = clusters[j];
          const d2 = (ci.x - cj.x) ** 2 + (ci.y - cj.y) ** 2 + (ci.z - cj.z) ** 2;
          dists.push({ j, d2 });
        }
        dists.sort((a, b) => a.d2 - b.d2);
        for (const item of dists.slice(0, 2)) {
          const a = Math.min(i, item.j);
          const b = Math.max(i, item.j);
          const key = `${a}:${b}`;
          if (!seenBridges.has(key)) {
            seenBridges.add(key);
            clusterBridgePairs.push([a, b]);
          }
        }
      }
    }
    clusterBridgePositions = new Float32Array(Math.max(1, clusterBridgePairs.length) * 6);
    clusterBridgeGeometry = new THREE.BufferGeometry();
    clusterBridgeGeometry.setAttribute(
      'position',
      new THREE.BufferAttribute(clusterBridgePositions, 3).setUsage(THREE.DynamicDrawUsage)
    );
    clusterBridgeLines = new THREE.LineSegments(
      clusterBridgeGeometry,
      new THREE.LineDashedMaterial({
        color: '#78caff',
        dashSize: 1.1,
        gapSize: 0.9,
        transparent: true,
        opacity: 0.46
      })
    );
    clusterBridgeLines.frustumCulled = false;
    scene.add(clusterBridgeLines);

    // Dashed cyan selection halo placed beneath an inspected cluster pod.
    const haloPts = [];
    for (let i = 0; i < 64; i += 1) {
      const a = (i / 64) * Math.PI * 2;
      haloPts.push(new THREE.Vector3(Math.cos(a) * 6.8, 0, Math.sin(a) * 6.8));
    }
    const haloGeo = new THREE.BufferGeometry().setFromPoints(haloPts);
    selectedPodHalo = new THREE.LineLoop(
      haloGeo,
      new THREE.LineDashedMaterial({
        color: '#74d6ff',
        dashSize: 0.9,
        gapSize: 0.55,
        transparent: true,
        opacity: 0.82
      })
    );
    selectedPodHalo.computeLineDistances();
    selectedPodHalo.visible = false;
    scene.add(selectedPodHalo);
  }

  if (localMode) {
    liveRingsGroup = new THREE.Group();
    liveRingsGroup.name = 'liveRings';
    scene.add(liveRingsGroup);
    const ringGeo = new THREE.RingGeometry(0.95, 1.45, 24);
    for (let i = 0; i < nodes.length; i += 1) {
      if (!nodes[i].live) continue;
      const ringMat = new THREE.MeshBasicMaterial({
        color: '#39d98a',
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.85
      });
      const ring = new THREE.Mesh(ringGeo, ringMat);
      ring.rotation.x = -Math.PI / 2;
      liveRingsGroup.add(ring);
      liveRingEntries.push({ nodeIdx: i, mesh: ring });
    }
  }

  let minT = Infinity;
  let maxT = -Infinity;
  const startSet = new Set();
  for (const node of nodes) {
    if (node.start < minT) minT = node.start;
    if (node.start > maxT) maxT = node.start;
    startSet.add(node.start);
  }
  if (!Number.isFinite(minT)) {
    minT = 0;
    maxT = 0;
  }
  const startTimes = [...startSet].sort((a, b) => a - b);
  const emptyGapSeconds = 7 * 86400;
  const emptyGaps = [];
  for (let i = 0; i + 1 < startTimes.length; i += 1) {
    const gap = startTimes[i + 1] - startTimes[i];
    if (gap > emptyGapSeconds) {
      const start = startTimes[i];
      const end = startTimes[i + 1];
      emptyGaps.push({ start, end, skippedDays: (end - start) / 86400 });
    }
  }
  let jumpNotice = '';
  let jumpNoticeUntil = 0;
  let lastJump = null;
  function noteJump(from, to, skippedDays) {
    lastJump = {
      from: isoDateTime(from),
      to: isoDateTime(to),
      skippedDays
    };
    jumpNotice = `jumped ${Math.round(skippedDays)}d empty`;
    jumpNoticeUntil = performance.now() + 3000;
  }
  function skipEmptyForward(candidate) {
    for (const gap of emptyGaps) {
      if (candidate > gap.start && candidate < gap.end) {
        noteJump(gap.start, gap.end, gap.skippedDays);
        return gap.end;
      }
    }
    return candidate;
  }

  let currentTime = parseQueryTime(params.get('t'), maxT);
  currentTime = Math.min(maxT, Math.max(minT, currentTime));
  let playing = params.get('play') === '1';
  let visibleCount = 0;
  let activeCount = 0;
  let visibleEdgeCount = 0;
  let visibleClusterCount = 0;
  let liveVisibleCount = 0;

  let searchNodeSet = null;
  let searchClusterSet = null;
  let isolatedClusterIndex = null;
  let inspectedClusterIndex = null;
  let enabledAgentSet = null;   // null = all agents visible (studio agent chips)
  let silentSelect = false;    // programmatic focus must not re-emit selection

  function emitSelect(selection) {
    if (onSelect && !silentSelect) onSelect(selection);
  }
  function agentEnabled(agent) {
    return !enabledAgentSet || enabledAgentSet.has(agent);
  }
  let selectedTarget = null; // { kind: 'node'|'cluster', index }
  let sceneVisualsReady = false;
  let layoutAnim = null;     // { from: Float32Array, to: Float32Array, startMs, durationMs }
  let flyTransition = null;  // { startPos, endPos, startTarget, endTarget, startMs, durationMs }
  let tourCameras = null;
  let tourActive = false;
  let tourStartMs = 0;

  scrub.min = String(Math.floor(minT));
  scrub.max = String(Math.ceil(maxT));
  scrub.step = '3600';
  scrub.value = String(Math.round(currentTime));

  const matrix = new THREE.Matrix4();
  const position = new THREE.Vector3();
  const quaternion = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  const color = new THREE.Color();
  const white = new THREE.Color('#ffffff');
  const goldColor = new THREE.Color('#ffe494');
  const visibleNodesMask = new Uint8Array(nodes.length);
  const visibleClustersMask = new Uint8Array(Math.max(1, clusters.length));

  function updatePodHaloVisibility() {
    if (!selectedPodHalo) return;
    if (localMode && layoutMode !== 'ring' && inspectedClusterIndex !== null && clusters[inspectedClusterIndex] && visibleClustersMask[inspectedClusterIndex]) {
      const c = clusters[inspectedClusterIndex];
      selectedPodHalo.position.set(c.x, c.y - 6.2, c.z);
      selectedPodHalo.visible = true;
    } else {
      selectedPodHalo.visible = false;
    }
  }

  function updateLocalStatsText() {
    if (localMode) {
      const fmt = (v) => v.toLocaleString('en-US');
      const skinSuffix = skinLifecycleStatus.state === 'ready' ? ' · Chisel .spz dimmed 55%' : '';
      statsEl.textContent = `${fmt(visibleCount)} sessions · ${fmt(visibleClusterCount)} idea nodes · ${fmt(liveVisibleCount)} live${skinSuffix}`;
    } else {
      statsEl.textContent = `${visibleCount} visible · ${activeCount} active · ${visibleEdgeCount} edges · ${nodes.length} sessions`;
    }
  }

  function updateVisibilityFlags() {
    ringGuidesGroup.visible = !localMode || layoutMode === 'ring';
    nodeMesh.visible = !localMode || layoutMode !== 'ideas';
    if (nodeGlowPoints) nodeGlowPoints.visible = localMode && layoutMode !== 'ideas';
    edgeLines.visible = !localMode || layoutMode !== 'ideas';
    edgeLines.material.opacity = !localMode ? 0.42 : (layoutMode === 'ring' ? 0.26 : 0.32);
    if (liveRingsGroup) liveRingsGroup.visible = localMode && layoutMode !== 'ideas';
    if (clusterMesh) clusterMesh.visible = localMode && layoutMode !== 'ring';
    if (clusterGlowPoints) clusterGlowPoints.visible = localMode && layoutMode !== 'ring';
    if (clusterLabelsGroup) clusterLabelsGroup.visible = localMode && layoutMode !== 'ring';
    if (clusterTetherLines) clusterTetherLines.visible = localMode && layoutMode === 'semantic';
    if (clusterBridgeLines) clusterBridgeLines.visible = localMode && layoutMode !== 'ring';
    updatePodHaloVisibility();
  }

  function syncLocalState() {
    if (!localMode) return;
    window.atlasLocalState = {
      layout: layoutMode,
      clusterCount: clusters.length,
      visibleClusterCount,
      liveVisibleCount,
      isolatedClusterIndex,
      searchMatchCount: (searchNodeSet ? searchNodeSet.size : 0) + (searchClusterSet ? searchClusterSet.size : 0),
      tourActive,
      tourCamCount: tourCameras ? tourCameras.length : 0,
      skinState: skinLifecycleStatus.state
    };
  }

  function refreshSceneVisuals() {
    const isolatedNumId = isolatedClusterIndex !== null && clusters[isolatedClusterIndex]
      ? Number(String(clusters[isolatedClusterIndex].id).replace(/^idea:/, ''))
      : null;
    const hasFilter = Boolean(searchNodeSet || isolatedClusterIndex !== null);

    // Citation state: only ids that resolve to a visible node participate.
    // The visibility mask/time + agent gate stays authoritative.
    let citedSet = null;
    const citedOrder = [];
    if (sessionHighlight && sessionHighlight.ids.size) {
      const resolved = new Set();
      for (const id of sessionHighlight.ids) {
        const idx = nodeIndex.get(id);
        if (idx === undefined) continue;
        const n = nodes[idx];
        if (n.start <= currentTime && agentEnabled(n.agent)) {
          resolved.add(idx);
          citedOrder.push(idx);
        }
      }
      if (resolved.size) citedSet = resolved;
    }

    visibleCount = 0;
    activeCount = 0;
    liveVisibleCount = 0;

    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      const isVisible = node.start <= currentTime && agentEnabled(node.agent);
      const isActive = isVisible && node.end >= currentTime;
      visibleNodesMask[i] = isVisible ? 1 : 0;
      if (isVisible) {
        visibleCount += 1;
        if (node.live) liveVisibleCount += 1;
      }
      if (isActive) activeCount += 1;

      const matchesFilter = !hasFilter
        || (searchNodeSet && searchNodeSet.has(i))
        || (isolatedNumId !== null && node.cluster_id === isolatedNumId);
      const isCited = citedSet !== null && citedSet.has(i);

      position.set(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]);
      let nodeScale = isVisible ? (isActive ? 1.65 : 0.78) : 0.0001;
      if (isVisible && hasFilter) {
        nodeScale = matchesFilter ? Math.max(nodeScale, 1.35) * 1.15 : nodeScale * 0.55;
      }
      if (isVisible && isCited) nodeScale = Math.max(nodeScale, 1.35) * 1.15;
      scale.setScalar(nodeScale);
      matrix.compose(position, quaternion, scale);
      nodeMesh.setMatrixAt(i, matrix);

      color.copy(baseColors[i]);
      if (!isVisible) {
        color.multiplyScalar(0.0);
      } else if (hasFilter && !matchesFilter) {
        color.multiplyScalar(0.2);
      } else if (isActive || (hasFilter && matchesFilter)) {
        color.lerp(white, isActive ? 0.52 : 0.35);
      } else {
        color.multiplyScalar(0.62);
      }
      // Citation pass runs after the normal filter branch so highlighted
      // nodes reset from base and nothing else can brighten into the set.
      if (isCited) {
        color.copy(baseColors[i]).lerp(sessionHighlight.accent, 0.55).multiplyScalar(1.15);
      } else if (isVisible && citedSet !== null) {
        color.multiplyScalar(0.62);
      }
      nodeMesh.setColorAt(i, color);
      if (nodeGlowPositions && nodeGlowColors) {
        nodeGlowPositions[i * 3] = position.x;
        nodeGlowPositions[i * 3 + 1] = position.y;
        nodeGlowPositions[i * 3 + 2] = position.z;
        const glowBoost = !isVisible ? 0.0 : (hasFilter && !matchesFilter ? 0.15 : (isActive ? 1.1 : 0.85));
        nodeGlowColors[i * 3] = color.r * glowBoost;
        nodeGlowColors[i * 3 + 1] = color.g * glowBoost;
        nodeGlowColors[i * 3 + 2] = color.b * glowBoost;
      }
    }
    nodeMesh.instanceMatrix.needsUpdate = true;
    if (nodeMesh.instanceColor) nodeMesh.instanceColor.needsUpdate = true;
    if (nodeGlowGeometry) {
      nodeGlowGeometry.attributes.position.needsUpdate = true;
      nodeGlowGeometry.attributes.color.needsUpdate = true;
    }

    for (const entry of liveRingEntries) {
      const i = entry.nodeIdx;
      const isVis = visibleNodesMask[i] === 1;
      entry.mesh.visible = isVis;
      if (isVis) {
        entry.mesh.position.set(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]);
      }
    }

    let vertex = 0;
    visibleEdgeCount = 0;
    for (let i = 0; i < edges.length; i += 1) {
      const ai = edgeA[i];
      const bi = edgeB[i];
      if (ai < 0 || bi < 0 || !visibleNodesMask[ai] || !visibleNodesMask[bi]) continue;
      const kindCode = edgeKindCode[i];
      if (localMode && layoutMode === 'ring' && kindCode === 3) continue;
      if (localMode && layoutMode === 'semantic' && kindCode === 2) continue;
      const kindName = EDGE_KIND_NAMES[kindCode] || 'same_project';
      const ec = EDGE_COLORS[kindName] || EDGE_COLORS.same_project;
      const dimEdge = hasFilter
        && !(
          ((searchNodeSet && (searchNodeSet.has(ai) || searchNodeSet.has(bi)))
            || (isolatedNumId !== null && (nodes[ai].cluster_id === isolatedNumId || nodes[bi].cluster_id === isolatedNumId)))
        );
      const mult = dimEdge ? 0.16 : 1.0;

      edgePositions[vertex * 3] = positions[ai * 3];
      edgePositions[vertex * 3 + 1] = positions[ai * 3 + 1];
      edgePositions[vertex * 3 + 2] = positions[ai * 3 + 2];
      edgeColors[vertex * 3] = ec.r * mult;
      edgeColors[vertex * 3 + 1] = ec.g * mult;
      edgeColors[vertex * 3 + 2] = ec.b * mult;
      vertex += 1;
      edgePositions[vertex * 3] = positions[bi * 3];
      edgePositions[vertex * 3 + 1] = positions[bi * 3 + 1];
      edgePositions[vertex * 3 + 2] = positions[bi * 3 + 2];
      edgeColors[vertex * 3] = ec.r * mult;
      edgeColors[vertex * 3 + 1] = ec.g * mult;
      edgeColors[vertex * 3 + 2] = ec.b * mult;
      vertex += 1;
      visibleEdgeCount += 1;
    }
    edgeGeometry.setDrawRange(0, vertex);
    edgeGeometry.attributes.position.needsUpdate = true;
    edgeGeometry.attributes.color.needsUpdate = true;

    // Update clusters, tethers, and bridges in local mode.
    visibleClusterCount = 0;
    if (localMode && clusterMesh) {
      const clusterHasFilter = Boolean(searchClusterSet || isolatedClusterIndex !== null);
      for (let cIdx = 0; cIdx < clusters.length; cIdx += 1) {
        const cluster = clusters[cIdx];
        const cVis = cluster.start <= currentTime
          && (!enabledAgentSet
            || Object.keys(cluster.agents || {}).some((a) => enabledAgentSet.has(a)));
        visibleClustersMask[cIdx] = cVis ? 1 : 0;
        if (cVis) visibleClusterCount += 1;

        const cMatch = !clusterHasFilter
          || (searchClusterSet && searchClusterSet.has(cIdx))
          || (isolatedClusterIndex === cIdx);

        position.set(cluster.x, cluster.y, cluster.z);
        let cScale = cVis ? (0.85 + Math.log1p(cluster.count) * 0.16) : 0.0001;
        if (cVis && clusterHasFilter) {
          cScale = cMatch ? cScale * 1.4 : cScale * 0.65;
        }
        scale.set(0.85 * cScale, 1.35 * cScale, 0.85 * cScale);
        matrix.compose(position, quaternion, scale);
        clusterMesh.setMatrixAt(cIdx, matrix);

        color.copy(goldColor);
        if (!cVis) {
          color.multiplyScalar(0.0);
        } else if (clusterHasFilter && !cMatch) {
          color.multiplyScalar(0.25);
        } else if (clusterHasFilter && cMatch) {
          color.lerp(white, 0.35);
        }
        clusterMesh.setColorAt(cIdx, color);

        if (clusterGlowPositions && clusterGlowColors) {
          clusterGlowPositions[cIdx * 3] = cluster.x;
          clusterGlowPositions[cIdx * 3 + 1] = cluster.y;
          clusterGlowPositions[cIdx * 3 + 2] = cluster.z;
          const gMult = !cVis ? 0.0 : (clusterHasFilter && !cMatch ? 0.15 : 0.9);
          clusterGlowColors[cIdx * 3] = color.r * gMult;
          clusterGlowColors[cIdx * 3 + 1] = color.g * gMult;
          clusterGlowColors[cIdx * 3 + 2] = color.b * gMult;
        }

        const sprite = clusterLabelSprites[cIdx];
        if (sprite) {
          sprite.visible = cVis;
          sprite.material.opacity = !cVis ? 0 : (clusterHasFilter && !cMatch ? 0.18 : 0.95);
        }
      }
      clusterMesh.instanceMatrix.needsUpdate = true;
      if (clusterMesh.instanceColor) clusterMesh.instanceColor.needsUpdate = true;
      if (clusterGlowGeometry) {
        clusterGlowGeometry.attributes.position.needsUpdate = true;
        clusterGlowGeometry.attributes.color.needsUpdate = true;
      }

      if (clusterTetherGeometry && clusterTetherPositions) {
        let tv = 0;
        for (let cIdx = 0; cIdx < clusters.length; cIdx += 1) {
          if (!visibleClustersMask[cIdx]) continue;
          if (clusterHasFilter
              && !(searchClusterSet && searchClusterSet.has(cIdx))
              && isolatedClusterIndex !== cIdx) {
            continue;
          }
          const cluster = clusters[cIdx];
          for (const nIdx of clusterTetherIndices[cIdx]) {
            if (!visibleNodesMask[nIdx]) continue;
            clusterTetherPositions[tv * 3] = cluster.x;
            clusterTetherPositions[tv * 3 + 1] = cluster.y;
            clusterTetherPositions[tv * 3 + 2] = cluster.z;
            tv += 1;
            clusterTetherPositions[tv * 3] = positions[nIdx * 3];
            clusterTetherPositions[tv * 3 + 1] = positions[nIdx * 3 + 1];
            clusterTetherPositions[tv * 3 + 2] = positions[nIdx * 3 + 2];
            tv += 1;
          }
        }
        clusterTetherGeometry.setDrawRange(0, tv);
        clusterTetherGeometry.attributes.position.needsUpdate = true;
      }

      if (clusterBridgeGeometry && clusterBridgePositions) {
        let bv = 0;
        for (const [a, b] of clusterBridgePairs) {
          if (!visibleClustersMask[a] || !visibleClustersMask[b]) continue;
          const ca = clusters[a];
          const cb = clusters[b];
          clusterBridgePositions[bv * 3] = ca.x;
          clusterBridgePositions[bv * 3 + 1] = ca.y;
          clusterBridgePositions[bv * 3 + 2] = ca.z;
          bv += 1;
          clusterBridgePositions[bv * 3] = cb.x;
          clusterBridgePositions[bv * 3 + 1] = cb.y;
          clusterBridgePositions[bv * 3 + 2] = cb.z;
          bv += 1;
        }
        clusterBridgeGeometry.setDrawRange(0, bv);
        clusterBridgeGeometry.attributes.position.needsUpdate = true;
        clusterBridgeLines.computeLineDistances();
      }
    }

    // Tether endpoints track the live `positions` buffer every refresh so
    // layout morphs keep the cited constellation stitched correctly.
    if (sessionHighlight) {
      const tether = [];
      for (const idx of citedOrder) {
        tether.push(new THREE.Vector3(positions[idx * 3], positions[idx * 3 + 1], positions[idx * 3 + 2]));
      }
      sessionHighlight.update(tether);
    }

    updatePodHaloVisibility();
    updateLocalStatsText();
    sceneVisualsReady = true;
    syncLocalState();
  }

  function updateTime(nextTime) {
    currentTime = Math.min(maxT, Math.max(minT, nextTime));
    refreshSceneVisuals();

    if (Math.abs(Number(scrub.value) - currentTime) > 1800) scrub.value = String(Math.round(currentTime));
    const jumpSuffix = jumpNotice && performance.now() < jumpNoticeUntil ? ` · ${jumpNotice}` : '';
    dateLabel.textContent = `${shortDate(currentTime)}${jumpSuffix}`;
    document.body.dataset.visibleCount = String(visibleCount);
    document.body.dataset.activeCount = String(activeCount);
    document.body.dataset.time = isoDateTime(currentTime);
    window.atlasStats = {
      ready: true,
      time: isoDateTime(currentTime),
      visibleCount,
      activeCount,
      visibleEdgeCount,
      totalCount: nodes.length,
      emptyGapCount: emptyGaps.length,
      lastJump
    };
  }

  function setPlaying(value) {
    playing = value;
    playButton.textContent = playing ? 'Pause' : 'Play';
  }

  function setTourActive(next) {
    tourActive = Boolean(next && tourCameras && tourCameras.length > 0);
    if (tourActive) {
      tourStartMs = performance.now();
      flyTransition = null;
      tourBtn.textContent = 'Stop Tour';
      tourBtn.classList.add('active');
    } else {
      tourBtn.textContent = tourCameras ? `Tour (${tourCameras.length} cams)` : 'Tour (192 cams)';
      tourBtn.classList.remove('active');
    }
    if (sceneVisualsReady) updateLocalStatsText();
    syncLocalState();
  }

  function flyTo(targetVec, distance = 24) {
    if (!localMode) return;
    setTourActive(false);
    const offset = camera.position.clone().sub(controls.target);
    if (offset.lengthSq() < 1) offset.set(1, 0.7, 1);
    offset.normalize().multiplyScalar(distance);
    const endPos = targetVec.clone().add(offset);
    if (endPos.y < targetVec.y + 4) endPos.y = targetVec.y + 8;

    // Studio/deferred engine: camera-controls owns the camera. Drive it
    // through setLookAt so update() cannot overwrite a manual position write.
    if (deferred) {
      navControls.setLookAt(endPos.x, endPos.y, endPos.z, targetVec.x, targetVec.y, targetVec.z, !staticMode);
      if (staticMode && engineActive) {
        controls.update();
        renderer.render(scene, camera);
      }
      return;
    }

    if (staticMode) {
      controls.target.copy(targetVec);
      camera.position.copy(endPos);
      camera.lookAt(controls.target);
      controls.update();
      renderer.render(scene, camera);
      return;
    }

    flyTransition = {
      startPos: camera.position.clone(),
      endPos,
      startTarget: controls.target.clone(),
      endTarget: targetVec.clone(),
      startMs: performance.now(),
      durationMs: 750
    };
  }

  function flyToNode(nodeIdx) {
    if (nodeIdx < 0 || nodeIdx >= nodes.length) return;
    if (layoutMode === 'ideas') setLayoutMode('semantic');
    // When a flight changes layout, aim at the *final* (semantic) position —
    // `positions` still holds stale ring coords while the layout anim eases.
    const src = (localMode && layoutMode === 'semantic' && semanticPositions)
      ? semanticPositions
      : positions;
    const target = new THREE.Vector3(
      src[nodeIdx * 3],
      src[nodeIdx * 3 + 1],
      src[nodeIdx * 3 + 2]
    );
    flyTo(target, 20);
  }

  function flyToCluster(clusterIdx) {
    const cluster = clusters[clusterIdx];
    if (!cluster) return;
    if (layoutMode === 'ring') setLayoutMode('semantic');
    flyTo(new THREE.Vector3(cluster.x, cluster.y, cluster.z), 26);
  }

  function setLayoutMode(nextMode) {
    if (!localMode) return;
    if (!['ring', 'semantic', 'ideas'].includes(nextMode)) return;
    layoutMode = nextMode;
    for (const btn of layoutTabBtns) {
      btn.classList.toggle('active', btn.dataset.layout === layoutMode);
    }
    updateVisibilityFlags();

    const targetPos = layoutMode === 'ring' ? ringPositions : (semanticPositions || ringPositions);
    if (staticMode) {
      positions.set(targetPos);
      layoutAnim = null;
      refreshSceneVisuals();
      renderer.render(scene, camera);
    } else {
      layoutAnim = {
        from: new Float32Array(positions),
        to: targetPos,
        startMs: performance.now(),
        durationMs: 600
      };
      refreshSceneVisuals();
    }
    if (onContext) onContext({ layout: layoutMode, skin: skinLifecycleStatus.state });
  }

  function createSessionRowCard(nodeIdx, badgeText = '', allowCopy = false) {
    const node = nodes[nodeIdx];
    const row = document.createElement('div');
    row.className = 'detail-row-card';

    const mainBtn = document.createElement('button');
    mainBtn.type = 'button';
    mainBtn.className = 'detail-row-main';

    const dot = document.createElement('i');
    dot.className = 'swatch';
    const hex = AGENT_HEX[node.agent] || '#39d98a';
    dot.style.color = hex;
    dot.style.background = hex;
    dot.style.flexShrink = '0';

    const titleSpan = document.createElement('span');
    titleSpan.className = 'detail-row-title';
    titleSpan.textContent = node.title;

    mainBtn.appendChild(dot);
    mainBtn.appendChild(titleSpan);
    if (badgeText) {
      const tag = document.createElement('span');
      tag.className = 'detail-row-tag';
      tag.textContent = badgeText;
      mainBtn.appendChild(tag);
    }
    mainBtn.addEventListener('click', () => {
      inspectNode(nodeIdx);
      flyToNode(nodeIdx);
    });
    row.appendChild(mainBtn);

    if (allowCopy && node.resume_cmd) {
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'detail-mini-btn';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', async (event) => {
        event.stopPropagation();
        await copyText(node.resume_cmd);
        copyBtn.textContent = 'Copied';
        setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1200);
      });
      row.appendChild(copyBtn);
    }
    return row;
  }

  function inspectCluster(clusterIdx) {
    const cluster = clusters[clusterIdx];
    if (!cluster) return;
    selectedTarget = { kind: 'cluster', index: clusterIdx };
    inspectedClusterIndex = clusterIdx;
    updatePodHaloVisibility();
    if (staticMode) renderer.render(scene, camera);

    detailBadgesEl.hidden = false;
    detailKindBadgeEl.textContent = 'IDEA CLUSTER';
    detailKindBadgeEl.className = 'pill-badge cluster';
    detailLiveBadgeEl.hidden = true;

    const agentSummary = Object.entries(cluster.agents || {})
      .sort((a, b) => b[1] - a[1])
      .map(([agent, count]) => `${agent} (${count})`)
      .join(', ');

    const members = [...(clusterMemberIndices[clusterIdx] || [])]
      .sort((a, b) => nodes[b].end - nodes[a].end);
    const projCounts = new Map();
    for (const idx of members) {
      const p = nodes[idx].project;
      projCounts.set(p, (projCounts.get(p) || 0) + 1);
    }
    const topProjects = [...projCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([p]) => p)
      .join(', ');

    document.getElementById('detail-title').textContent = cluster.label;
    detailSummaryEl.textContent = `${cluster.count} sessions spanning ${agentSummary || 'local agents'}.`;
    detailSummaryEl.hidden = false;

    document.getElementById('detail-agent').textContent = agentSummary || '—';
    document.getElementById('detail-project').textContent = topProjects || 'mixed';
    document.getElementById('detail-start').textContent = isoDateTime(cluster.start);
    document.getElementById('detail-end').textContent = isoDateTime(cluster.end);
    document.getElementById('detail-size').textContent = `${cluster.count} sessions`;
    document.getElementById('detail-source').textContent = 'emergent cluster';

    detailClusterRowEl.hidden = true;
    detailRelatedSectionEl.hidden = true;
    detailResumePreviewEl.hidden = true;
    copyResumeBtn.hidden = true;

    detailMembersListEl.innerHTML = '';
    for (const mIdx of members.slice(0, 15)) {
      const tag = nodes[mIdx].live ? 'LIVE' : nodes[mIdx].agent;
      detailMembersListEl.appendChild(createSessionRowCard(mIdx, tag, true));
    }
    detailMembersSectionEl.hidden = members.length === 0;

    detailActionsEl.hidden = false;
    isolateClusterBtn.hidden = false;
    const isIso = isolatedClusterIndex === clusterIdx;
    isolateClusterBtn.textContent = isIso ? 'Show All' : 'Isolate Cluster';
    isolateClusterBtn.classList.toggle('active', isIso);

    details.hidden = false;
    emitSelect({ kind: 'cluster', id: String(cluster.id) });
  }

  function inspectNode(nodeIdx) {
    const node = nodes[nodeIdx];
    if (!node) return;
    selectedTarget = { kind: 'node', index: nodeIdx };
    if (inspectedClusterIndex !== null) {
      inspectedClusterIndex = null;
      updatePodHaloVisibility();
      if (staticMode) renderer.render(scene, camera);
    }

    document.getElementById('detail-title').textContent = node.title;
    document.getElementById('detail-agent').textContent = node.agent;
    document.getElementById('detail-project').textContent = node.project;
    document.getElementById('detail-start').textContent = isoDateTime(node.start);
    document.getElementById('detail-end').textContent = isoDateTime(node.end);
    document.getElementById('detail-size').textContent = String(node.size);
    document.getElementById('detail-source').textContent = node.source;

    if (!localMode) {
      detailBadgesEl.hidden = true;
      detailSummaryEl.hidden = true;
      detailClusterRowEl.hidden = true;
      detailRelatedSectionEl.hidden = true;
      detailMembersSectionEl.hidden = true;
      detailResumePreviewEl.hidden = true;
      detailActionsEl.hidden = true;
      details.hidden = false;
      return;
    }

    detailBadgesEl.hidden = false;
    detailKindBadgeEl.textContent = node.agent.toUpperCase();
    detailKindBadgeEl.className = 'pill-badge';
    detailKindBadgeEl.style.borderColor = AGENT_HEX[node.agent] || '';
    detailKindBadgeEl.style.color = AGENT_HEX[node.agent] || '';
    detailLiveBadgeEl.hidden = !node.live;

    if (node.summary && node.summary !== node.title) {
      detailSummaryEl.textContent = node.summary;
      detailSummaryEl.hidden = false;
    } else {
      detailSummaryEl.hidden = true;
    }

    const cIdx = node.cluster_id !== undefined ? clusterByNumId.get(node.cluster_id) : undefined;
    if (cIdx !== undefined && clusters[cIdx]) {
      detailClusterPillEl.textContent = `◆ ${clusters[cIdx].label}`;
      detailClusterPillEl.onclick = () => {
        inspectCluster(cIdx);
        flyToCluster(cIdx);
      };
      detailClusterRowEl.hidden = false;
    } else {
      detailClusterRowEl.hidden = true;
    }

    detailMembersSectionEl.hidden = true;
    const rawNeighbors = (nodeNeighbors && nodeNeighbors.get(nodeIdx)) || [];
    const bestByNeighbor = new Map();
    const priority = { parent: 3, delegation: 3, semantic: 2, same_project: 1 };
    for (const rel of rawNeighbors) {
      const prev = bestByNeighbor.get(rel.idx);
      const score = (priority[rel.kind] || 0) * 10 + (rel.weight || 0);
      if (!prev || score > prev.score) {
        bestByNeighbor.set(rel.idx, { ...rel, score });
      }
    }
    const sortedRelated = [...bestByNeighbor.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, 6);

    detailRelatedListEl.innerHTML = '';
    for (const rel of sortedRelated) {
      const badge = rel.kind === 'semantic' ? `${Math.round(rel.weight * 100)}%` : rel.kind;
      detailRelatedListEl.appendChild(createSessionRowCard(rel.idx, badge, false));
    }
    detailRelatedSectionEl.hidden = sortedRelated.length === 0;

    if (node.resume_cmd) {
      detailResumePreviewEl.textContent = node.resume_cmd;
      detailResumePreviewEl.hidden = false;
      copyResumeBtn.hidden = false;
      copyResumeBtn.textContent = 'Copy Resume Cmd';
    } else {
      detailResumePreviewEl.hidden = true;
      copyResumeBtn.hidden = true;
    }
    isolateClusterBtn.hidden = true;
    detailActionsEl.hidden = false;
    details.hidden = false;
    emitSelect({ kind: 'session', id: String(node.id) });
  }

  function runSearch(query) {
    if (!localMode) return;
    const trimmed = String(query || '').trim().toLowerCase();
    if (!trimmed) {
      searchNodeSet = null;
      searchClusterSet = null;
      searchResultsEl.hidden = true;
      searchResultsEl.innerHTML = '';
      searchCountEl.hidden = true;
      searchClearEl.hidden = true;
      refreshSceneVisuals();
      if (staticMode) renderer.render(scene, camera);
      return [];
    }

    const tokens = trimmed.split(/\s+/).filter(Boolean);
    const matchedClusters = [];
    const matchedNodes = [];
    searchClusterSet = new Set();
    searchNodeSet = new Set();

    clusters.forEach((cluster, cIdx) => {
      const hay = cluster.label.toLowerCase();
      if (tokens.every((tok) => hay.includes(tok))) {
        searchClusterSet.add(cIdx);
        matchedClusters.push(cIdx);
      }
    });

    for (let i = 0; i < nodes.length; i += 1) {
      const n = nodes[i];
      const hay = `${n.title} ${n.summary || ''} ${n.project} ${n.agent} ${(n.tags || []).join(' ')} ${n.cwd || ''}`.toLowerCase();
      if (tokens.every((tok) => hay.includes(tok))) {
        searchNodeSet.add(i);
        matchedNodes.push(i);
      }
    }
    matchedNodes.sort((a, b) => nodes[b].end - nodes[a].end);

    const totalMatches = matchedClusters.length + matchedNodes.length;
    searchCountEl.textContent = `${totalMatches} ${totalMatches === 1 ? 'match' : 'matches'}`;
    searchCountEl.hidden = false;
    searchClearEl.hidden = false;

    const results = [];
    for (const cIdx of matchedClusters.slice(0, 4)) {
      results.push({ kind: 'cluster', index: cIdx });
    }
    for (const nIdx of matchedNodes.slice(0, 12 - results.length)) {
      results.push({ kind: 'node', index: nIdx });
    }

    searchResultsEl.innerHTML = '';
    for (const item of results) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'search-item';
      if (item.kind === 'cluster') {
        const c = clusters[item.index];
        const mark = document.createElement('i');
        mark.className = 'swatch-diamond';
        mark.style.color = '#ffd66b';
        mark.style.background = '#ffd66b';
        mark.style.flexShrink = '0';
        const title = document.createElement('span');
        title.className = 'search-item-title';
        title.textContent = c.label;
        const meta = document.createElement('span');
        meta.className = 'search-item-meta';
        meta.textContent = `${c.count} ideas`;
        btn.append(mark, title, meta);
        btn.addEventListener('click', () => {
          inspectCluster(item.index);
          flyToCluster(item.index);
          searchResultsEl.hidden = true;
        });
      } else {
        const n = nodes[item.index];
        const dot = document.createElement('i');
        dot.className = 'swatch';
        const hex = AGENT_HEX[n.agent] || '#39d98a';
        dot.style.color = hex;
        dot.style.background = hex;
        dot.style.flexShrink = '0';
        const title = document.createElement('span');
        title.className = 'search-item-title';
        title.textContent = n.title;
        const meta = document.createElement('span');
        meta.className = 'search-item-meta';
        meta.textContent = `${n.agent} · ${n.project}`;
        btn.append(dot, title, meta);
        btn.addEventListener('click', () => {
          inspectNode(item.index);
          flyToNode(item.index);
          searchResultsEl.hidden = true;
        });
      }
      searchResultsEl.appendChild(btn);
    }
    searchResultsEl.hidden = results.length === 0;
    refreshSceneVisuals();
    if (staticMode) renderer.render(scene, camera);
    return results;
  }

  playButton.addEventListener('click', () => {
    if (!playing && currentTime >= maxT) updateTime(minT);
    setPlaying(!playing);
  });
  scrub.addEventListener('input', () => {
    setPlaying(false);
    updateTime(Number(scrub.value));
  });
  speedSelect.addEventListener('change', () => speedSelect.blur());
  closeDetails.addEventListener('click', () => {
    details.hidden = true;
    if (inspectedClusterIndex !== null) {
      inspectedClusterIndex = null;
      updatePodHaloVisibility();
      if (staticMode) renderer.render(scene, camera);
    }
  });

  if (localMode) {
    controls.addEventListener('start', () => {
      flyTransition = null;
      if (tourActive) setTourActive(false);
    });

    for (const btn of layoutTabBtns) {
      btn.addEventListener('click', () => setLayoutMode(btn.dataset.layout));
    }

    if (!deferred) {
    searchInputEl.addEventListener('input', () => runSearch(searchInputEl.value));
    searchInputEl.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        const results = runSearch(searchInputEl.value);
        if (results.length > 0) {
          const top = results[0];
          if (top.kind === 'cluster') {
            inspectCluster(top.index);
            flyToCluster(top.index);
          } else {
            inspectNode(top.index);
            flyToNode(top.index);
          }
          searchResultsEl.hidden = true;
        }
      } else if (event.key === 'Escape') {
        searchInputEl.value = '';
        runSearch('');
        searchInputEl.blur();
      }
    });
    searchClearEl.addEventListener('click', () => {
      searchInputEl.value = '';
      runSearch('');
      searchInputEl.focus();
    });

    window.addEventListener('keydown', (event) => {
      const tag = document.activeElement ? document.activeElement.tagName : '';
      const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      if (event.key === '/' && !inInput) {
        event.preventDefault();
        searchInputEl.focus();
      } else if (event.key === 'Escape' && !inInput) {
        if (!details.hidden) {
          details.hidden = true;
          if (inspectedClusterIndex !== null) {
            inspectedClusterIndex = null;
            updatePodHaloVisibility();
            if (staticMode) renderer.render(scene, camera);
          }
        } else if (searchInputEl.value) {
          searchInputEl.value = '';
          runSearch('');
        }
      }
    });
    } // !deferred — studio owns '/' + search chrome

    copyResumeBtn.addEventListener('click', async () => {
      if (!selectedTarget || selectedTarget.kind !== 'node') return;
      const cmd = nodes[selectedTarget.index].resume_cmd;
      if (!cmd) return;
      await copyText(cmd);
      copyResumeBtn.textContent = 'Copied ✓';
      setTimeout(() => { copyResumeBtn.textContent = 'Copy Resume Cmd'; }, 1400);
    });

    flySelectedBtn.addEventListener('click', () => {
      if (!selectedTarget) return;
      if (selectedTarget.kind === 'cluster') flyToCluster(selectedTarget.index);
      else flyToNode(selectedTarget.index);
    });

    isolateClusterBtn.addEventListener('click', () => {
      if (!selectedTarget || selectedTarget.kind !== 'cluster') return;
      isolatedClusterIndex = isolatedClusterIndex === selectedTarget.index ? null : selectedTarget.index;
      const isIso = isolatedClusterIndex === selectedTarget.index;
      isolateClusterBtn.textContent = isIso ? 'Show All' : 'Isolate Cluster';
      isolateClusterBtn.classList.toggle('active', isIso);
      refreshSceneVisuals();
      if (staticMode) renderer.render(scene, camera);
    });

    tourBtn.addEventListener('click', () => toggleTour());
  }

  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let pointerDown = null;
  renderer.domElement.addEventListener('pointerdown', (event) => {
    pointerDown = { x: event.clientX, y: event.clientY };
  });
  renderer.domElement.addEventListener('pointerup', (event) => {
    if (!pointerDown) return;
    const moved = Math.hypot(event.clientX - pointerDown.x, event.clientY - pointerDown.y);
    pointerDown = null;
    if (moved > 8) return;
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);

    if (localMode && clusterMesh && clusterMesh.visible) {
      const clusterHit = raycaster.intersectObject(clusterMesh, false)[0];
      if (clusterHit && clusterHit.instanceId !== undefined && visibleClustersMask[clusterHit.instanceId]) {
        inspectCluster(clusterHit.instanceId);
        return;
      }
    }

    if (nodeMesh.visible) {
      const hit = raycaster.intersectObject(nodeMesh, false)[0];
      if (hit && hit.instanceId !== undefined) {
        if (!localMode || visibleNodesMask[hit.instanceId]) {
          inspectNode(hit.instanceId);
          return;
        }
      }
    }
    details.hidden = true;
    if (inspectedClusterIndex !== null) {
      inspectedClusterIndex = null;
      updatePodHaloVisibility();
      if (staticMode) renderer.render(scene, camera);
    }
  });

  window.atlasSkipEmptyForward = (seconds) => skipEmptyForward(Number(seconds));
  window.atlasEmptyGaps = emptyGaps.map((gap) => ({
    start: isoDateTime(gap.start),
    end: isoDateTime(gap.end),
    skippedDays: gap.skippedDays
  }));

  // --- optional splat skin -------------------------------------------------
  // Default OFF. Enabled only by an explicit `?skin=1`, an allowlisted local
  // skin id, or the local-mode `#skin-toggle` button. When off, zero extra
  // skin bytes are fetched.
  let skinHandle = null;
  let skinFrameHook = null;
  let skinResizeHook = null;
  let skinGeneration = 0;
  let skinCaptureChain = Promise.resolve();
  let skinCaptureInFlight = false;

  function syncSkinToggleUI() {
    if (!localMode) return;
    const state = skinLifecycleStatus.state;
    if (state === 'loading') {
      skinToggleBtn.textContent = 'World Skin: Loading…';
      skinToggleBtn.classList.remove('active');
    } else if (state === 'ready') {
      skinToggleBtn.textContent = 'World Skin: ON';
      skinToggleBtn.classList.add('active');
    } else if (state === 'failed') {
      skinToggleBtn.textContent = 'World Skin: Failed';
      skinToggleBtn.classList.remove('active');
    } else {
      skinToggleBtn.textContent = 'World Skin: OFF';
      skinToggleBtn.classList.remove('active');
    }
    if (sceneVisualsReady) updateLocalStatsText();
    syncLocalState();
    if (onContext) onContext({ layout: layoutMode, skin: skinLifecycleStatus.state });
  }

  function disableSkin(reason = 'user-toggled-off') {
    skinGeneration += 1;
    if (skinHandle && typeof skinHandle.dispose === 'function') {
      try {
        skinHandle.dispose();
      } catch (error) {
        console.error('skin: dispose error', error);
      }
    }
    skinHandle = null;
    skinFrameHook = null;
    skinResizeHook = null;
    skinLayerStatusProvider = null;
    publishSkinLifecycle('disabled', { reason });
    syncSkinToggleUI();
    if (staticMode) renderer.render(scene, camera);
    return 'disabled';
  }

  async function enableSkin(requestedParam = 'worldlabs', { isInitialBoot = false } = {}) {
    ensureContextLossGuard();
    const myGen = ++skinGeneration;
    publishSkinLifecycle('loading', { reason: 'initializing' });
    syncSkinToggleUI();
    try {
      const module = await import('./skin.js');
      if (myGen !== skinGeneration) {
        return 'disabled';
      }
      const handle = await module.initSkin({
        renderer,
        scene,
        camera,
        skinParam: requestedParam,
        appearance: localMode ? { dim: 0.45, position: [0, -38.5, 0], uniformScale: 4.0 } : null
      });
      if (myGen !== skinGeneration) {
        if (handle && typeof handle.dispose === 'function') handle.dispose();
        return 'disabled';
      }
      if (handle && handle.status === 'ready' && typeof handle.frame === 'function') {
        skinHandle = handle;
        skinFrameHook = handle.frame;
        if (typeof handle.updateViewportUniforms === 'function') {
          skinResizeHook = handle.updateViewportUniforms;
        }
        if (typeof handle.getStatus === 'function') {
          skinLayerStatusProvider = handle.getStatus;
        }
        const markReady = () => {
          publishSkinLifecycle('ready', handle.skinId ? { skinId: handle.skinId } : {});
          syncSkinToggleUI();
          if (isInitialBoot) settleAtlasSkinReady('ready');
          return 'ready';
        };
        if (staticMode) {
          // In a deferred engine that is not active yet, skip the initial
          // sort+render entirely; setActive runs the frame hook once when the
          // engine first becomes active.
          if (!deferred || engineActive) {
            await Promise.resolve(skinFrameHook(camera));
            if (myGen !== skinGeneration) {
              if (handle && typeof handle.dispose === 'function') handle.dispose();
              return 'disabled';
            }
            renderer.render(scene, camera);
          }
          return markReady();
        }
        return markReady();
      }
      publishSkinLifecycle('disabled', { reason: handle && handle.reason ? handle.reason : 'not-available' });
      syncSkinToggleUI();
      if (isInitialBoot) settleAtlasSkinReady('disabled');
      return 'disabled';
    } catch (error) {
      if (myGen !== skinGeneration) return 'disabled';
      const message = error && error.message ? error.message : String(error);
      console.error('skin disabled after failure:', error);
      publishSkinLifecycle('failed', { error: message });
      syncSkinToggleUI();
      if (isInitialBoot) settleAtlasSkinReady('failed');
      return 'failed';
    }
  }

  async function toggleSkin() {
    if (!localMode) return 'disabled';
    const state = skinLifecycleStatus.state;
    if (state === 'ready' || state === 'loading') {
      return disableSkin('user-toggled-off');
    }
    return enableSkin('worldlabs', { isInitialBoot: false });
  }

  if (localMode) {
    skinToggleBtn.addEventListener('click', () => { toggleSkin(); });
  }

  if (skinCaptureRequested) {
    enableSkin(skinParam, { isInitialBoot: true });
  } else {
    publishSkinLifecycle('disabled', { reason: skinParam === '0' ? 'explicitly-disabled' : 'not-requested' });
    syncSkinToggleUI();
    settleAtlasSkinReady('disabled');
  }

  async function toggleTour() {
    if (!localMode) return false;
    if (tourActive) {
      setTourActive(false);
      return false;
    }
    if (!tourCameras) {
      tourBtn.textContent = 'Loading Tour…';
      try {
        const res = await fetch('./skin/flythrough-cameras.json', { cache: 'no-store' });
        if (!res.ok) throw new Error(`flythrough-cameras.json HTTP ${res.status}`);
        const data = await res.json();
        const rawCams = Array.isArray(data.cameras) ? data.cameras : [];
        tourCameras = rawCams
          .map((cam) => {
            const p = cam && cam.extrinsics && cam.extrinsics.position;
            if (!Array.isArray(p) || p.length !== 3) return null;
            return new THREE.Vector3(p[0] * 1.45, Math.max(10, p[1] * 1.45), p[2] * 1.45);
          })
          .filter(Boolean);
      } catch (error) {
        console.error('tour load failed:', error);
        tourBtn.textContent = 'Tour Failed';
        setTimeout(() => { tourBtn.textContent = 'Tour (192 cams)'; }, 1800);
        return false;
      }
    }
    if (!tourCameras || tourCameras.length === 0) return false;
    setTourActive(true);
    if (staticMode) {
      controls.target.set(0, 10, 0);
      camera.position.copy(tourCameras[0]);
      camera.lookAt(controls.target);
      controls.update();
      renderer.render(scene, camera);
    }
    return true;
  }

  if (localMode) {
    window.atlasLocalAPI = {
      setLayoutMode,
      runSearch,
      inspectNode,
      inspectCluster,
      toggleSkin,
      toggleTour,
      flyToNode,
      flyToCluster
    };
  }

  function applyCaptureState(seconds) {
    setPlaying(false);
    updateTime(Number(seconds));
    controls.update();
  }

  function renderCaptureFrame() {
    renderer.render(scene, camera);
    return window.atlasStats;
  }

  // Capture contract:
  //   * default / ?skin=0: synchronous, returns atlasStats exactly as before;
  //   * any truthy non-zero ?skin: returns Promise<atlasStats>. Captures are
  //     serialized, wait for skin initialization, pause automatic damping and
  //     interactive sort supersession, invoke the frame hook for this exact
  //     camera/state, await it when it returns a Promise, and only then perform
  //     the final render used for capture.
  // `await atlasSetTime(t)` and CDP awaitPromise=true work for both branches.
  function queueSkinCapture(seconds) {
    const runCapture = async () => {
      await window.atlasSkinReady;
      applyCaptureState(seconds);
      skinCaptureInFlight = true;
      try {
        const skinFrameResult = skinFrameHook ? skinFrameHook(camera) : undefined;
        if (skinFrameResult && typeof skinFrameResult.then === 'function') {
          await skinFrameResult;
        }
        return renderCaptureFrame();
      } finally {
        skinCaptureInFlight = false;
      }
    };
    const capturePromise = skinCaptureChain.then(runCapture);
    skinCaptureChain = capturePromise.then(
      () => undefined,
      () => undefined
    );
    window.atlasRenderReady = capturePromise;
    return capturePromise;
  }

  window.atlasSetTime = (seconds) => {
    if (skinCaptureRequested) {
      return queueSkinCapture(seconds);
    }
    applyCaptureState(seconds);
    const stats = renderCaptureFrame();
    window.atlasRenderReady = Promise.resolve(stats);
    return stats;
  };

  window.atlasSetTimeWithJump = (seconds, jumpFrom, jumpTo) => {
    noteJump(Number(jumpFrom), Number(jumpTo), (Number(jumpTo) - Number(jumpFrom)) / 86400);
    return window.atlasSetTime(seconds);
  };

  // One app-owned resize listener is the single place that updates projection,
  // renderer size, and skin viewport uniforms. Calling the skin hook directly
  // here avoids depending on relative ordering of independently registered
  // listeners, and it fires at most once per resize event.
  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
    // Never spend background skin work on frames for an inactive engine.
    if (skinResizeHook && engineActive) {
      try {
        skinResizeHook();
      } catch (error) {
        skinResizeHook = null;
        console.error('skin: viewport update disabled after error', error);
      }
    }
  });

  updateVisibilityFlags();
  updateTime(currentTime);
  setPlaying(playing);
  controls.update();
  let engineActive = false;
  let rafId = 0;
  let lastFrame = performance.now();
  let firstFrame = true;

  if (!deferred) {
    renderer.render(scene, camera);
  }
  loading.hidden = true;
  document.body.dataset.ready = '1';

  function animate(now) {
    rafId = 0;
    if (!engineActive) return;
    if (!staticMode) rafId = requestAnimationFrame(animate);
    const elapsed = Math.min(0.1, Math.max(0, (now - lastFrame) / 1000));
    lastFrame = now;

    if (playing) {
      const daysPerSecond = Number(speedSelect.value) || 7;
      const next = skipEmptyForward(currentTime + elapsed * daysPerSecond * 86400);
      if (next >= maxT) {
        updateTime(maxT);
        setPlaying(false);
      } else {
        updateTime(next);
      }
    }

    if (layoutAnim) {
      const rawT = Math.min(1, (now - layoutAnim.startMs) / layoutAnim.durationMs);
      const eased = 1 - ((1 - rawT) ** 3);
      for (let i = 0; i < positions.length; i += 1) {
        positions[i] = layoutAnim.from[i] + (layoutAnim.to[i] - layoutAnim.from[i]) * eased;
      }
      refreshSceneVisuals();
      if (rawT >= 1) layoutAnim = null;
    }

    if (flyTransition) {
      const rawT = Math.min(1, (now - flyTransition.startMs) / flyTransition.durationMs);
      const eased = 1 - ((1 - rawT) ** 3);
      camera.position.lerpVectors(flyTransition.startPos, flyTransition.endPos, eased);
      controls.target.lerpVectors(flyTransition.startTarget, flyTransition.endTarget, eased);
      if (rawT >= 1) flyTransition = null;
    } else if (tourActive && tourCameras && tourCameras.length > 0) {
      const camFps = 12;
      const floatIdx = (((now - tourStartMs) / 1000) * camFps) % tourCameras.length;
      const idxA = Math.floor(floatIdx);
      const idxB = (idxA + 1) % tourCameras.length;
      const alpha = floatIdx - idxA;
      camera.position.lerpVectors(tourCameras[idxA], tourCameras[idxB], alpha);
      controls.target.set(0, 10, 0);
    }

    if (localMode && liveRingEntries.length > 0 && liveRingsGroup && liveRingsGroup.visible) {
      const pulse = 1 + 0.25 * Math.sin(now * 0.006);
      const pulseOpacity = 0.55 + 0.35 * Math.sin(now * 0.006);
      for (const entry of liveRingEntries) {
        if (!entry.mesh.visible) continue;
        entry.mesh.scale.setScalar(pulse);
        entry.mesh.material.opacity = pulseOpacity;
      }
    }

    // While a deterministic capture is waiting for its exact sort, do not let
    // damping or the interactive hook move/supersede that camera request. The
    // capture window is short; normal interactive sorting resumes immediately
    // after the final capture render.
    if (!skinCaptureInFlight) controls.update();
    // Interactive frames only request the latest sort. If the worker contract
    // returns a Promise it is deliberately not awaited here, so a slow sort
    // never blocks graph interaction or playback.
    if (skinFrameHook && !skinCaptureInFlight) skinFrameHook(camera);
    renderer.render(scene, camera);
    if (firstFrame) {
      firstFrame = false;
      loading.hidden = true;
      document.body.dataset.ready = '1';
    }
  }

  function setActive(next) {
    const value = Boolean(next);
    if (value === engineActive) return;
    engineActive = value;
    navControls.enabled = value;
    if (value) {
      lastFrame = performance.now();
      navClock.last = null;
      // A skin that was enabled while inactive has never sorted for this
      // camera: run its frame hook once now (deferred static path only).
      if (staticMode && deferred && skinFrameHook && !skinCaptureInFlight) {
        try {
          const frameResult = skinFrameHook(camera);
          if (frameResult && typeof frameResult.then === 'function') {
            frameResult.then(() => {
              if (engineActive) renderer.render(scene, camera);
            }).catch(() => {});
          }
        } catch { /* skin frame failure is non-fatal */ }
      }
      if (staticMode || deferred) {
        renderer.render(scene, camera);
      }
      if (!staticMode && !rafId) rafId = requestAnimationFrame(animate);
    } else if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  function resolveClusterIndex(id) {
    const key = String(id);
    const numId = Number(key.replace(/^idea:/, ''));
    let cIdx = clusterById.get(key);
    if (cIdx === undefined && Number.isFinite(numId)) cIdx = clusterByNumId.get(numId);
    if (cIdx === undefined && !key.startsWith('idea:')) cIdx = clusterById.get(`idea:${key}`);
    return cIdx;
  }

  class GpsViewport {
    setActive(next) {
      setActive(next);
    }

    focus(selection) {
      if (!selection) return;
      silentSelect = true;
      try {
        if (selection.kind === 'session') {
          const nodeIdx = nodeIndex.get(selection.id) ?? nodeIndex.get(String(selection.id));
          if (nodeIdx === undefined) return;
          // Focus moves the timeline when the session starts after current time.
          if (nodes[nodeIdx].start > currentTime) updateTime(nodes[nodeIdx].start);
          inspectNode(nodeIdx);
          flyToNode(nodeIdx);
        } else {
          const cIdx = resolveClusterIndex(selection.id);
          if (cIdx === undefined) return;
          inspectCluster(cIdx);
          flyToCluster(cIdx);
        }
      } finally {
        silentSelect = false;
      }
      if (engineActive && staticMode) renderer.render(scene, camera);
    }

    reset() {
      setTourActive(false);
      flyTransition = null;
      const home = localMode ? new THREE.Vector3(0, 28, 66) : new THREE.Vector3(54, 43, 54);
      controls.target.set(0, localMode ? 13 : 9, 0);
      navControls.setLookAt(home.x, home.y, home.z, 0, localMode ? 13 : 9, 0, !staticMode && engineActive);
      if (staticMode && engineActive) {
        controls.update();
        renderer.render(scene, camera);
      }
    }

    setAgents(enabledAgents) {
      enabledAgentSet = enabledAgents ? new Set(enabledAgents) : null;
      refreshSceneVisuals();
      if (engineActive && staticMode) renderer.render(scene, camera);
    }

    setLayout(mode) {
      setLayoutMode(mode);
    }

    toggleSkin() {
      return toggleSkin();
    }

    highlightSessions(ids, accentHex) {
      if (sessionHighlight) sessionHighlight.set(ids, accentHex);
      refreshSceneVisuals();
      if (engineActive && staticMode) renderer.render(scene, camera);
    }

    clearHighlights() {
      if (!sessionHighlight || !sessionHighlight.ids.size) return;
      sessionHighlight.clear();
      refreshSceneVisuals();
      if (engineActive && staticMode) renderer.render(scene, camera);
    }

    flyToSession(id) {
      const nodeIdx = nodeIndex.get(id) ?? nodeIndex.get(String(id));
      if (nodeIdx === undefined) return;
      // Glide to the cited session without emitting a selection — the shelf
      // reading pane and current generation stay open.
      if (nodes[nodeIdx].start > currentTime) updateTime(nodes[nodeIdx].start);
      flyToNode(nodeIdx);
    }

    setPerspective(mode, selection) {
      if (mode !== 'inside') {
        this.reset();
        return;
      }
      if (tourActive) setTourActive(false);
      flyTransition = null;
      let anchor = null;
      if (selection) {
        if (selection.kind === 'session') {
          const nodeIdx = nodeIndex.get(selection.id) ?? nodeIndex.get(String(selection.id));
          if (nodeIdx !== undefined) {
            const src = (localMode && layoutMode === 'semantic' && semanticPositions)
              ? semanticPositions
              : positions;
            anchor = new THREE.Vector3(src[nodeIdx * 3], src[nodeIdx * 3 + 1], src[nodeIdx * 3 + 2]);
          }
        } else {
          const cIdx = resolveClusterIndex(selection.id);
          if (cIdx !== undefined && clusters[cIdx]) {
            anchor = new THREE.Vector3(clusters[cIdx].x, clusters[cIdx].y, clusters[cIdx].z);
          }
        }
      }
      if (!anchor) anchor = new THREE.Vector3(0, localMode ? 13 : 9, 0);
      // Step inside: eye-level offset ~10 units out from the anchor along the
      // current azimuth, gaze carried through the anchor toward the field.
      const away = new THREE.Vector3().subVectors(camera.position, anchor);
      away.y = 0;
      if (away.lengthSq() < 0.01) away.set(1, 0, 1);
      away.normalize();
      const eye = anchor.clone().addScaledVector(away, 10);
      eye.y = anchor.y + 1.4;
      const gaze = anchor.clone().addScaledVector(away, -6);
      gaze.y = anchor.y + 0.8;
      navControls.setLookAt(eye.x, eye.y, eye.z, gaze.x, gaze.y, gaze.z, !staticMode);
      if (staticMode && engineActive) {
        controls.update();
        renderer.render(scene, camera);
      }
    }
  }

  const engine = new GpsViewport();

  engineActive = false;
  navControls.enabled = false;
  setActive(!deferred);
  return engine;
}

// Public Atlas 4D auto-boot: only outside the unified local studio. In
// `?mode=local` the studio imports bootGps and activates it on demand.
if (new URLSearchParams(location.search).get('mode') !== 'local') {
  bootGps().catch((error) => {
    // If boot dies before the skin decision completes, do not leave the
    // verification promise hanging; the skin never became active in this page.
    settleAtlasSkinReady('disabled');
    loading.textContent = `Atlas 4D failed to load: ${error.message}`;
    document.body.dataset.error = error.message;
    console.error(error);
  });
}
