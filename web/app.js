import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';


const AGENTS = {
  hermes: { color: new THREE.Color('#39d98a'), radius: 23 },
  devin: { color: new THREE.Color('#67a8ff'), radius: 34 },
  claude: { color: new THREE.Color('#c783ff'), radius: 45 }
};
const EDGE_COLORS = {
  parent: new THREE.Color('#ffe082'),
  delegation: new THREE.Color('#ff7aa8'),
  same_project: new THREE.Color('#4b739e')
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

async function boot() {
  const response = await fetch('./graph.json', { cache: 'no-store' });
  if (!response.ok) throw new Error(`graph.json HTTP ${response.status}`);
  const graph = await response.json();
  const nodes = graph.nodes;
  const edges = graph.edges;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#050711');
  scene.fog = new THREE.FogExp2('#050711', 0.006);

  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  container.appendChild(renderer.domElement);

  const camera = new THREE.PerspectiveCamera(55, window.innerWidth / window.innerHeight, 0.1, 600);
  camera.position.set(54, 43, 54);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 9, 0);
  camera.lookAt(controls.target);
  controls.enableDamping = true;
  controls.dampingFactor = 0.07;
  controls.maxDistance = 180;
  controls.minDistance = 18;
  controls.update();

  scene.add(new THREE.AmbientLight('#c9d8ff', 1.6));
  const keyLight = new THREE.DirectionalLight('#ffffff', 2.2);
  keyLight.position.set(35, 70, 20);
  scene.add(keyLight);

  // Reference rings: radius encodes agent. They also give sparse early-time
  // views enough structure to orient the map.
  for (const [agent, cfg] of Object.entries(AGENTS)) {
    const points = [];
    for (let i = 0; i <= 160; i += 1) {
      const a = (i / 160) * Math.PI * 2;
      points.push(new THREE.Vector3(Math.cos(a) * cfg.radius, 0, Math.sin(a) * cfg.radius));
    }
    const geometry = new THREE.BufferGeometry().setFromPoints(points);
    const material = new THREE.LineBasicMaterial({ color: cfg.color, transparent: true, opacity: 0.72 });
    scene.add(new THREE.Line(geometry, material));

    const label = makeTextSprite(agent, `#${cfg.color.getHexString()}`);
    label.position.set(cfg.radius, 0.25, 0);
    scene.add(label);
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
  const spokePositions = [];
  for (const project of projects) {
    const angle = projectIndex.get(project) * projectStep;
    spokePositions.push(Math.cos(angle) * 15, -0.03, Math.sin(angle) * 15);
    spokePositions.push(Math.cos(angle) * 52, -0.03, Math.sin(angle) * 52);
  }
  const spokeGeometry = new THREE.BufferGeometry();
  spokeGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(spokePositions), 3));
  scene.add(new THREE.LineSegments(
    spokeGeometry,
    new THREE.LineBasicMaterial({ color: '#243a67', transparent: true, opacity: 0.42 })
  ));

  projects.slice(0, 14).forEach((project) => {
    const angle = projectIndex.get(project) * projectStep;
    const label = makeTextSprite(project);
    label.position.set(Math.cos(angle) * 55, 1.2, Math.sin(angle) * 55);
    scene.add(label);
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

  const positions = new Float32Array(nodes.length * 3);
  const baseColors = [];
  const nodeIndex = new Map();
  nodes.forEach((node, index) => {
    nodeIndex.set(node.id, index);
    const cfg = AGENTS[node.agent] || AGENTS.hermes;
    const pIndex = projectIndex.get(node.project) || 0;
    const wedge = projectStep * 0.58;
    const angle = pIndex * projectStep + (hash01(`${node.id}:angle`, 11) - 0.5) * wedge;
    const radius = cfg.radius + (hash01(`${node.id}:radius`, 23) - 0.5) * 4.2;
    const height = Math.log1p(Math.max(0, node.size)) * 3;
    positions[index * 3] = Math.cos(angle) * radius;
    positions[index * 3 + 1] = height;
    positions[index * 3 + 2] = Math.sin(angle) * radius;
    baseColors.push((AGENTS[node.agent] || AGENTS.hermes).color.clone());
  });

  const sphere = new THREE.SphereGeometry(0.46, 10, 8);
  const nodeMaterial = new THREE.MeshStandardMaterial({
    color: '#ffffff',
    roughness: 0.42,
    metalness: 0.08,
    transparent: true,
    opacity: 0.96
  });
  const nodeMesh = new THREE.InstancedMesh(sphere, nodeMaterial, nodes.length);
  nodeMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  nodeMesh.frustumCulled = false;
  scene.add(nodeMesh);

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

  const minT = Math.min(...nodes.map((node) => node.start));
  const maxT = Math.max(...nodes.map((node) => node.start));
  const startTimes = [...new Set(nodes.map((node) => node.start))].sort((a, b) => a - b);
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
  const params = new URLSearchParams(window.location.search);
  let currentTime = parseQueryTime(params.get('t'), maxT);
  currentTime = Math.min(maxT, Math.max(minT, currentTime));
  let playing = params.get('play') === '1';
  const staticMode = params.get('static') === '1';
  let visibleCount = 0;
  let activeCount = 0;
  let visibleEdgeCount = 0;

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

  function updateTime(nextTime) {
    currentTime = Math.min(maxT, Math.max(minT, nextTime));
    visibleCount = 0;
    activeCount = 0;
    const visible = new Uint8Array(nodes.length);

    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      const isVisible = node.start <= currentTime;
      const isActive = isVisible && node.end >= currentTime;
      visible[i] = isVisible ? 1 : 0;
      if (isVisible) visibleCount += 1;
      if (isActive) activeCount += 1;

      position.set(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]);
      const nodeScale = isVisible ? (isActive ? 1.65 : 0.78) : 0.0001;
      scale.setScalar(nodeScale);
      matrix.compose(position, quaternion, scale);
      nodeMesh.setMatrixAt(i, matrix);

      color.copy(baseColors[i]);
      if (isActive) {
        color.lerp(white, 0.52);
      } else {
        color.multiplyScalar(isVisible ? 0.62 : 0.0);
      }
      nodeMesh.setColorAt(i, color);
    }
    nodeMesh.instanceMatrix.needsUpdate = true;
    if (nodeMesh.instanceColor) nodeMesh.instanceColor.needsUpdate = true;

    let vertex = 0;
    visibleEdgeCount = 0;
    for (const edge of edges) {
      const ai = nodeIndex.get(edge.a);
      const bi = nodeIndex.get(edge.b);
      if (ai === undefined || bi === undefined || !visible[ai] || !visible[bi]) continue;
      edgePositions[vertex * 3] = positions[ai * 3];
      edgePositions[vertex * 3 + 1] = positions[ai * 3 + 1];
      edgePositions[vertex * 3 + 2] = positions[ai * 3 + 2];
      edgeColors[vertex * 3] = (EDGE_COLORS[edge.kind] || EDGE_COLORS.same_project).r;
      edgeColors[vertex * 3 + 1] = (EDGE_COLORS[edge.kind] || EDGE_COLORS.same_project).g;
      edgeColors[vertex * 3 + 2] = (EDGE_COLORS[edge.kind] || EDGE_COLORS.same_project).b;
      vertex += 1;
      edgePositions[vertex * 3] = positions[bi * 3];
      edgePositions[vertex * 3 + 1] = positions[bi * 3 + 1];
      edgePositions[vertex * 3 + 2] = positions[bi * 3 + 2];
      edgeColors[vertex * 3] = (EDGE_COLORS[edge.kind] || EDGE_COLORS.same_project).r;
      edgeColors[vertex * 3 + 1] = (EDGE_COLORS[edge.kind] || EDGE_COLORS.same_project).g;
      edgeColors[vertex * 3 + 2] = (EDGE_COLORS[edge.kind] || EDGE_COLORS.same_project).b;
      vertex += 1;
      visibleEdgeCount += 1;
    }
    edgeGeometry.setDrawRange(0, vertex);
    edgeGeometry.attributes.position.needsUpdate = true;
    edgeGeometry.attributes.color.needsUpdate = true;

    if (Math.abs(Number(scrub.value) - currentTime) > 1800) scrub.value = String(Math.round(currentTime));
    const jumpSuffix = jumpNotice && performance.now() < jumpNoticeUntil ? ` · ${jumpNotice}` : '';
    dateLabel.textContent = `${shortDate(currentTime)}${jumpSuffix}`;
    statsEl.textContent = `${visibleCount} visible · ${activeCount} active · ${visibleEdgeCount} edges · ${nodes.length} sessions`;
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

  playButton.addEventListener('click', () => {
    if (!playing && currentTime >= maxT) updateTime(minT);
    setPlaying(!playing);
  });
  scrub.addEventListener('input', () => {
    setPlaying(false);
    updateTime(Number(scrub.value));
  });
  speedSelect.addEventListener('change', () => speedSelect.blur());
  closeDetails.addEventListener('click', () => { details.hidden = true; });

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
    const hit = raycaster.intersectObject(nodeMesh, false)[0];
    if (!hit || hit.instanceId === undefined) {
      details.hidden = true;
      return;
    }
    const node = nodes[hit.instanceId];
    document.getElementById('detail-title').textContent = node.title;
    document.getElementById('detail-agent').textContent = node.agent;
    document.getElementById('detail-project').textContent = node.project;
    document.getElementById('detail-start').textContent = isoDateTime(node.start);
    document.getElementById('detail-end').textContent = isoDateTime(node.end);
    document.getElementById('detail-size').textContent = String(node.size);
    document.getElementById('detail-source').textContent = node.source;
    details.hidden = false;
  });

  window.atlasSkipEmptyForward = (seconds) => skipEmptyForward(Number(seconds));
  window.atlasEmptyGaps = emptyGaps.map((gap) => ({
    start: isoDateTime(gap.start),
    end: isoDateTime(gap.end),
    skippedDays: gap.skippedDays
  }));

  window.atlasSetTime = (seconds) => {
    setPlaying(false);
    updateTime(Number(seconds));
    controls.update();
    renderer.render(scene, camera);
    return window.atlasStats;
  };

  window.atlasSetTimeWithJump = (seconds, jumpFrom, jumpTo) => {
    noteJump(Number(jumpFrom), Number(jumpTo), (Number(jumpTo) - Number(jumpFrom)) / 86400);
    return window.atlasSetTime(seconds);
  };

  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  updateTime(currentTime);
  setPlaying(playing);
  controls.update();
  renderer.render(scene, camera);
  loading.hidden = true;
  document.body.dataset.ready = '1';

  let lastFrame = performance.now();
  let firstFrame = true;
  function animate(now) {
    if (!staticMode) requestAnimationFrame(animate);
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
    controls.update();
    renderer.render(scene, camera);
    if (firstFrame) {
      firstFrame = false;
      loading.hidden = true;
      document.body.dataset.ready = '1';
    }
  }
  requestAnimationFrame(animate);
}

boot().catch((error) => {
  loading.textContent = `Atlas 4D failed to load: ${error.message}`;
  document.body.dataset.error = error.message;
  console.error(error);
});
