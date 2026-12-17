// Atlas 4D · Inside Out MemoryField
// Owns 3 InstancedMeshes (Glass Marble, Insight Crystal, Shipped Cube) with
// deterministic Value Classification, view-aligned glass refraction shader,
// 2-tone marbling LOD, and unified picking/filtering API.
import * as THREE from 'three';

export const VALUE_COLORS = {
  joy: '#ffd56b',          // Joy Gold: Core Memories (size >= 200, live, or Shelf-cited)
  architecture: '#5cc8ff', // Architecture Blue-Teal: Systems, code, debugging, specs, devin
  creative: '#c68bff',     // Creative Violet: Storytelling, UI/design, persona, visual work
  friction: '#ff8a5b',     // Friction Coral-Amber: Errors, blockers, lockouts, watchdogs, alerts
  smoked: '#7c675e'        // Warm sepia-lavender: routine pings & untouched old sessions
};

const RE_FRICTION = /\b(error|fail(?:ed|ure)?|block(?:ed|er)?|lockout|watchdog|alert|crash|panic|broken|bug|timeout|refused|denied|401|403|500|exception|fatal)\b/i;
const RE_CREATIVE = /\b(story|narrative|ui|ux|design|persona|visual|shader|studio|css|canvas|render|color|theme|art|video|film|inside out|voice|essay|post|thread|copy|prose)\b/i;
const RE_ARCH = /\b(system|arch(?:itecture)?|code|debug|spec|build|repo|fix|test|implement|api|server|worker|schema|db|sql|cli|refactor|deploy|pipeline|infra|git|pr|commit)\b/i;
const RE_SHIPPED = /\b(build|repo|fix|test|implement|spec|ship(?:ped)?|merge|pr|commit|deploy|refactor|feature)\b/i;
const ROUTINE_KEYWORDS = [
  'routine ledger',
  'fleet health',
  'watchdog',
  'daily pulse',
  'daily tidy',
  'self-review',
  'crumpet-unlock-watch',
  'marketplace deal scan',
  'fleet-consolidation-scout',
  'dispatcher',
  'market desk',
  'routine ping'
];
const SIGNAL_ROLES = new Set(['core thesis', 'active build', 'unresolved knot']);

function smoothstep01(edge0, edge1, x) {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

// Procedural 256x256 Studio MatCap LUT: obsidian ceiling, warm amber rim light,
// subtle cyan fill. Generated once per MemoryField; sampled with one lookup.
function createStudioMatCapLut() {
  const size = 256;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const u = (x + 0.5) / size;
      const v = (y + 0.5) / size;
      const px = u * 2 - 1;
      const py = v * 2 - 1;
      const topLight = smoothstep01(0.95, 0.15, Math.hypot(px - 0.28, py - 0.58));
      const warmRim = smoothstep01(1.05, 0.35, Math.hypot(px + 0.55, py + 0.35));
      const cyanFill = smoothstep01(0.85, 0.1, Math.hypot(px + 0.62, py - 0.45));
      let r = 0.025;
      let g = 0.025;
      let b = 0.032;
      const top = Math.pow(topLight, 2.2) * 1.15;
      r += 1.0 * top; g += 0.84 * top; b += 0.54 * top;
      const warm = Math.pow(warmRim, 2.0) * 0.55;
      r += 0.95 * warm; g += 0.45 * warm; b += 0.18 * warm;
      const cyan = Math.pow(cyanFill, 2.4) * 0.28;
      r += 0.32 * cyan; g += 0.72 * cyan; b += 0.95 * cyan;
      const idx = (y * size + x) * 4;
      data[idx] = Math.min(255, Math.max(0, Math.round(r * 255)));
      data[idx + 1] = Math.min(255, Math.max(0, Math.round(g * 255)));
      data[idx + 2] = Math.min(255, Math.max(0, Math.round(b * 255)));
      data[idx + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

const ORB_VERTEX = /* glsl */`
  attribute float aLive;
  attribute float aSeed;
  attribute float aDepth;
  attribute float aEmphasis;
  attribute float aHover;
  attribute float aFocus;
  attribute vec3 aColorA;
  attribute vec3 aColorB;
  varying vec3 vColorA;
  varying vec3 vColorB;
  varying vec3 vNormalW;
  varying vec3 vViewW;
  varying vec3 vPosLocal;
  varying float vLive;
  varying float vSeed;
  varying float vDepth;
  varying float vEmphasis;
  varying float vHover;
  varying float vFocus;
  void main() {
    vColorA = aColorA;
    vColorB = aColorB;
    vLive = aLive;
    vSeed = aSeed;
    vDepth = aDepth;
    vEmphasis = aEmphasis;
    vHover = aHover;
    vFocus = aFocus;
    vPosLocal = position;
    vec4 worldPos = modelMatrix * instanceMatrix * vec4(position, 1.0);
    vec4 mvPosition = viewMatrix * worldPos;
    vNormalW = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * normal);
    vViewW = cameraPosition - worldPos.xyz;
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const ORB_FRAGMENT = /* glsl */`
  precision highp float;
  uniform float uTime;
  uniform float uFocusDim;
  uniform sampler2D uMatCap;
  varying vec3 vColorA;
  varying vec3 vColorB;
  varying vec3 vNormalW;
  varying vec3 vViewW;
  varying vec3 vPosLocal;
  varying float vLive;
  varying float vSeed;
  varying float vDepth;
  varying float vEmphasis;
  varying float vHover;
  varying float vFocus;

  float hash(vec3 p) {
    p = fract(p * 0.3183099 + 0.1);
    p *= 17.0;
    return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
  }

  float noise(vec3 x) {
    vec3 i = floor(x);
    vec3 f = fract(x);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(mix(hash(i), hash(i + vec3(1, 0, 0)), f.x), mix(hash(i + vec3(0, 1, 0)), hash(i + vec3(1, 1, 0)), f.x), f.y),
      mix(mix(hash(i + vec3(0, 0, 1)), hash(i + vec3(1, 0, 1)), f.x), mix(hash(i + vec3(0, 1, 1)), hash(i + vec3(1, 1, 1)), f.x), f.y),
      f.z
    );
  }

  float fbmLod(vec3 p, float octaves) {
    float v = 0.0;
    float a = 0.5;
    for (int i = 0; i < 3; i++) {
      if (float(i) >= octaves) break;
      v += a * noise(p);
      p *= 2.1;
      a *= 0.5;
    }
    return v;
  }

  void main() {
    vec3 N = normalize(vNormalW);
    vec3 V = normalize(vViewW);
    float ndv = abs(dot(N, V));
    float fresnel = pow(1.0 - ndv, 2.4);
    float dist = length(vViewW);
    // Beer-Lambert depth absorption: deeper strata shift gold -> smoked coral-ember.
    vec3 depthAbsorb = exp(-vDepth * vec3(0.18, 0.55, 1.25));

    // View-aligned interior core (fixes the legacy length(vPosLocal) core=0 bug)
    float core = smoothstep(0.05, 0.88, ndv);

    // Crisp specular glint from upper-right key light
    vec3 L = normalize(vec3(0.45, 0.82, 0.35));
    vec3 H = normalize(V + L);
    // Soft candle-glint rather than chrome: broad, warm, and low-energy.
    float spec = pow(max(dot(N, H), 0.0), 18.0) * 0.55;

    float emphasis = clamp(vEmphasis, 0.0, 1.0);
    float highlight = clamp(vEmphasis - 1.0, 0.0, 1.0);
    float hover = clamp(vHover, 0.0, 1.0);
    float focus = clamp(vFocus, 0.0, 1.0);
    float focusMul = 1.0 - uFocusDim * (1.0 - focus);
    vec3 rimWarm = vec3(1.0, 0.72, 0.38);
    vec3 rimCyan = vec3(0.38, 0.72, 0.95);
    float rimDir = smoothstep(-0.2, 0.8, dot(N, L));

    if (dist > 28.0) {
      // FAR LOD (Survey): velvety radial subsurface cloud + a very slow breathing glow.
      float breathe = 1.0 + 0.045 * sin(uTime * 0.55 + vSeed * 17.0);
      float velvetCore = smoothstep(0.10, 0.58, ndv);
      float glow = velvetCore * 0.60 * breathe + fresnel * 0.24;
      vec3 col = mix(vColorA, vColorB, 0.22 * fresnel) * glow + vec3(1.0, 0.88, 0.64) * spec * 0.14;
      col *= mix(0.50, 1.0, emphasis);
      col += mix(rimCyan, rimWarm, rimDir) * fresnel * (1.0 - emphasis) * 0.30;
      col += rimWarm * (0.12 + 0.20 * velvetCore) * emphasis * breathe;
      col *= 1.0 + 0.25 * emphasis + 0.20 * highlight;
      col += rimWarm * (0.16 + 0.24 * velvetCore) * hover;
      col *= 1.0 + 0.30 * hover;
      col *= depthAbsorb;
      col *= focusMul;
      float a = clamp(velvetCore * 0.46 + fresnel * 0.30 + spec * 0.10, 0.06, 0.66);
      a *= smoothstep(0.7, 2.2, dist);
      a *= mix(1.0, 0.72, uFocusDim * (1.0 - focus));
      gl_FragColor = vec4(col, a);
      return;
    }

    // NEAR / MID LOD (<= 28, Step inside): Inside Out glass refraction + 2-tone marbling
    float detail = 1.0 - smoothstep(3.5, 28.0, dist);
    float octaves = mix(1.0, 3.0, detail);
    float swirlScale = mix(2.0, 3.2, detail);

    vec3 refractedPos = vPosLocal - refract(-V, N, 0.72) * 0.35;
    float swirlSpeed = mix(0.12, 0.9, vLive);
    float ang = uTime * swirlSpeed * (0.6 + vSeed * 0.8) + vSeed * 40.0;
    float ca = cos(ang);
    float sa = sin(ang);
    vec3 lp = refractedPos;
    lp.xz = mat2(ca, -sa, sa, ca) * lp.xz;

    vec3 warp = vec3(
      fbmLod(lp * 2.0 + vSeed * 7.0, octaves),
      fbmLod(lp * 2.0 + 3.7, octaves),
      fbmLod(lp * 2.0 + 9.1, octaves)
    );
    float mem = fbmLod(lp * swirlScale + warp * mix(0.6, 1.6, detail) + vec3(0.0, uTime * swirlSpeed * 0.35, 0.0), octaves);
    float ribbon = smoothstep(0.38, 0.72, mem);
    vec3 baseTint = mix(vColorA, vColorB, ribbon);

    float breathe = 1.0 + (0.045 + 0.025 * emphasis) * sin(uTime * 0.55 + vSeed * 23.0);
    float velvetCore = smoothstep(0.10, 0.52, ndv);
    float memCore = velvetCore * mix(0.58, 0.96, detail);
    float pulse = mix(1.0, 1.0 + 0.10 * sin(uTime * 1.1 + vSeed * 30.0), vLive) * breathe;
    vec3 memoryGlow = baseTint * (smoothstep(0.20, 0.82, mem) * mix(0.58, 0.95, detail) + memCore) * pulse;
    vec3 shell = vColorA * fresnel * mix(0.28, 0.55, detail)
      + vec3(1.0, 0.90, 0.68) * (pow(fresnel, 2.2) * mix(0.10, 0.22, detail) + spec * mix(0.16, 0.30, detail));

    // Single-lookup optical glass refraction from the procedural studio MatCap.
    vec3 refr = refract(-V, N, 1.0 / 1.52);
    vec2 swirlUv = vec2(mem - 0.5) * 0.055 + vec2(sin(ang * 0.7), cos(ang * 0.7)) * 0.018;
    vec2 lutUv = refr.xy * 0.44 + 0.5 + swirlUv;
    vec3 glass = texture2D(uMatCap, clamp(lutUv, 0.002, 0.998)).rgb;
    vec3 glassRefr = glass * (0.30 + 0.95 * vColorA) * (0.45 + 0.55 * core);

    vec3 col = memoryGlow + shell + glassRefr * mix(0.30, 0.52, detail);
    // Routine marbles: darker smoked obsidian glass with subtle warm/cyan rim.
    // Core / Shipped / Insight items carry the warm gold glow.
    col *= mix(0.50, 1.0, emphasis);
    vec3 obsidianRim = mix(rimCyan, rimWarm, rimDir) * fresnel * mix(0.35, 0.65, detail);
    col += obsidianRim * (1.0 - emphasis) * 0.55;
    col += rimWarm * (0.28 + 0.28 * core) * emphasis * pulse;
    col *= 1.0 + 0.45 * emphasis + 0.35 * highlight;
    col += rimWarm * (0.32 + 0.30 * core) * hover;
    col *= 1.0 + 0.25 * hover;
    col *= depthAbsorb;
    col *= focusMul;
    float alpha = clamp(mem * 0.62 + memCore * 0.58 + fresnel * mix(0.24, 0.38, detail) + spec * 0.12, 0.14, 0.92);
    alpha *= smoothstep(0.7, 2.2, dist);
    alpha *= mix(1.0, 0.72, uFocusDim * (1.0 - focus));
    gl_FragColor = vec4(col, alpha);
  }
`;

export class MemoryField {
  constructor(scene, nodes, options = {}) {
    this.scene = scene;
    this.nodes = Array.isArray(nodes) ? nodes : [];
    this.now = options.now || Math.max(...this.nodes.map((n) => n.end || n.start || 0), 0);
    this.bands = options.bands || [];
    this.surfaceY = this.bands.length && Number.isFinite(this.bands[0].top) ? this.bands[0].top : 30;
    this.floorY = this.bands.length && Number.isFinite(this.bands[this.bands.length - 1].bottom)
      ? this.bands[this.bands.length - 1].bottom
      : -6.8;
    this.depthRange = Math.max(1, this.surfaceY - this.floorY);
    this.bandIndex = options.bandIndex;
    this.yForTime = options.yForTime;
    this.ageFactor = options.ageFactor;
    this.agentHex = options.agentHex || {};
    this.radius = options.radius || 46;
    this.hash01 = options.hash01;

    this.colorMode = options.colorMode === 'agent' ? 'agent' : 'value';
    this.clustersById = new Map();
    if (Array.isArray(options.clusters)) {
      for (const c of options.clusters) {
        if (!c || c.id === undefined || c.id === null) continue;
        const key = String(c.id);
        this.clustersById.set(key, c);
        this.clustersById.set(key.replace(/^idea:/, ''), c);
        if (!key.startsWith('idea:')) this.clustersById.set(`idea:${key}`, c);
      }
    }
    this.agentFilter = null;
    this.shelfCitedIds = new Set();
    this.synthesizedParentIds = new Set();
    this.collisionIds = new Set();
    this.highlightIds = new Set();
    this.awayIds = new Set();
    this.highlightAccent = new THREE.Color('#ffd66b');
    this.liveOverrides = new Set();
    this.sedimentCount = 0;

    // Pass 2 tactile state: hover/focus hold-up spring, neighbor nudge, focus dim.
    this.hoveredId = null;
    this.focusedId = null;
    this._hoverActiveIndex = -1;
    this._hoverNeighbors = [];
    this._hoverRecords = [];
    this._springValue = 0;
    this._springVel = 0;
    this._hoverApplied = false;
    this._camera = null;
    this._lastCameraPosition = new THREE.Vector3();
    this._springSettled = false;
    this._lastUpdateTime = null;
    this.hoverSpring = { lift: 0, scaleBoost: 0, vel: 0 };
    this.focusSelection = null;
    this.focusDim = 0;
    this._focusedIds = new Set();
    this._focusedClusterKeys = new Set();
    this._focusCenter = new THREE.Vector3();

    this.positions = new Float32Array(this.nodes.length * 3);
    this.records = new Array(this.nodes.length);
    this.byId = new Map();

    this.matCapLut = createStudioMatCapLut();
    this.material = new THREE.ShaderMaterial({
      vertexShader: ORB_VERTEX,
      fragmentShader: ORB_FRAGMENT,
      uniforms: {
        uTime: { value: 0 },
        uFocusDim: { value: 0 },
        uMatCap: { value: this.matCapLut }
      },
      transparent: true,
      depthWrite: true,
      blending: THREE.NormalBlending
    });

    const capacity = Math.max(1, this.nodes.length);
    this.buckets = [
      this._createBucket('marble', new THREE.SphereGeometry(1, 14, 10), capacity),
      this._createBucket('crystal', new THREE.OctahedronGeometry(1.12, 0), capacity),
      this._createBucket('cube', new THREE.BoxGeometry(1.25, 1.25, 1.25), capacity)
    ];

    this._tmpMat = new THREE.Matrix4();
    this._tmpPos = new THREE.Vector3();
    this._tmpScale = new THREE.Vector3();
    this._tmpColA = new THREE.Color();
    this._tmpColB = new THREE.Color();
    this._tmpPos2 = new THREE.Vector3();
    this._tmpLift = new THREE.Vector3();
    this._isoQuat = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(Math.atan(1 / Math.SQRT2), Math.PI / 4, 0)
    );
    this._crystalQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.15, Math.PI / 6, 0.08));
    this._identQuat = new THREE.Quaternion();

    this._initNodes();
    this._rebuildInstances();

    for (const bucket of this.buckets) {
      this.scene.add(bucket.mesh);
    }
  }

  _createBucket(kind, geometry, capacity) {
    const aLive = new Float32Array(capacity);
    const aSeed = new Float32Array(capacity);
    const aDepth = new Float32Array(capacity);
    const aEmphasis = new Float32Array(capacity);
    const aHover = new Float32Array(capacity);
    const aFocus = new Float32Array(capacity);
    const aColorA = new Float32Array(capacity * 3);
    const aColorB = new Float32Array(capacity * 3);

    geometry.setAttribute('aLive', new THREE.InstancedBufferAttribute(aLive, 1));
    geometry.setAttribute('aSeed', new THREE.InstancedBufferAttribute(aSeed, 1));
    geometry.setAttribute('aDepth', new THREE.InstancedBufferAttribute(aDepth, 1));
    geometry.setAttribute('aEmphasis', new THREE.InstancedBufferAttribute(aEmphasis, 1));
    geometry.setAttribute('aHover', new THREE.InstancedBufferAttribute(aHover, 1));
    geometry.setAttribute('aFocus', new THREE.InstancedBufferAttribute(aFocus, 1));
    geometry.setAttribute('aColorA', new THREE.InstancedBufferAttribute(aColorA, 3));
    geometry.setAttribute('aColorB', new THREE.InstancedBufferAttribute(aColorB, 3));

    const mesh = new THREE.InstancedMesh(geometry, this.material, capacity);
    mesh.name = `memory-field-${kind}`;
    mesh.frustumCulled = false;
    mesh.count = 0;

    return {
      kind,
      geometry,
      mesh,
      aLive,
      aSeed,
      aDepth,
      aEmphasis,
      aHover,
      aFocus,
      aColorA,
      aColorB,
      slotToNode: new Int32Array(capacity)
    };
  }

  _clusterForNode(node) {
    if (!node || node.cluster_id === undefined || node.cluster_id === null) return null;
    const key = String(node.cluster_id);
    return this.clustersById.get(key)
      || this.clustersById.get(key.replace(/^idea:/, ''))
      || this.clustersById.get(`idea:${key}`)
      || null;
  }

  _clusterRole(node, cluster) {
    const raw = (cluster && cluster.role) || (node && node.cluster_role) || '';
    return String(raw).trim();
  }

  _isSedimentNode(node, cluster, isLive, isShelfCited, isSynthParent) {
    if (isLive || isShelfCited || isSynthParent) return false;
    const roleLower = this._clusterRole(node, cluster).toLowerCase();
    if (roleLower === 'routine') return true;
    if (String((node && node.source) || '').trim().toLowerCase() === 'cron') return true;
    const size = Number((node && node.size) || 0);
    if (size <= 1) return true;
    const title = String((node && node.title) || '');
    const hay = `${title} ${(node && node.project) || ''}`.toLowerCase();
    if (ROUTINE_KEYWORDS.some((kw) => hay.includes(kw))) return true;
    if (size <= 4 && /\bping\b/i.test(title)) return true;
    return false;
  }

  _classifyValue(node, textBlob, ageDays, isShelfCited, clusterRole = '', isSediment = false) {
    if (isSediment) return 'smoked';
    const size = Number(node.size) || 0;
    const isLive = Boolean(node.live) || this.liveOverrides.has(String(node.id));
    if (isLive || isShelfCited || size >= 200) {
      return 'joy';
    }
    if (size < 15 || (ageDays > 60 && size < 40)) {
      return clusterRole.toLowerCase() === 'unresolved knot' ? 'friction' : 'smoked';
    }
    if (RE_FRICTION.test(textBlob) || clusterRole.toLowerCase() === 'unresolved knot') {
      return 'friction';
    }
    if (RE_CREATIVE.test(textBlob)) {
      return 'creative';
    }
    if (node.agent === 'devin' || RE_ARCH.test(textBlob)) {
      return 'architecture';
    }
    return node.agent === 'claude' ? 'creative' : 'architecture';
  }

  _classifyShape(record) {
    if (record.isSediment) {
      return 0; // Sediment rests as small low-contrast floor pebbles
    }
    if (record.isShelfCited || record.isSynthParent || record.isLive || record.size >= 200) {
      return 1; // Insight Crystal
    }
    if (record.size >= 50 && (record.agent === 'devin' || record.hasShippedSignal)) {
      return 2; // Shipped Cube
    }
    return 0; // Glass Marble
  }

  _initNodes() {
    const maxR = this.radius - 2.5;
    let sedimentCount = 0;
    for (let i = 0; i < this.nodes.length; i += 1) {
      const n = this.nodes[i];
      const id = String(n.id);
      const cluster = this._clusterForNode(n);
      const clusterRole = this._clusterRole(n, cluster);
      const isSignalRole = SIGNAL_ROLES.has(clusterRole.toLowerCase());
      const isLive = Boolean(n.live);
      const isSediment = this._isSedimentNode(n, cluster, isLive, false, false);
      if (isSediment) sedimentCount += 1;

      let x = (Number.isFinite(n.sx) ? n.sx : 0) * 1.2;
      let z = (Number.isFinite(n.sz) ? n.sz : 0) * 1.2;
      x += (this.hash01(id, 3) - 0.5) * 2.6;
      z += (this.hash01(id, 5) - 0.5) * 2.6;
      const r = Math.hypot(x, z);
      if (r > maxR) {
        x *= maxR / r;
        z *= maxR / r;
      }

      const bi = this.bandIndex(n.start);
      if (this.bands[bi]) this.bands[bi].count += 1;
      let y = this.yForTime(n.start) - this.hash01(id, 7) * 0.25;

      // Munger Entropy vs. Signal: sink quarantined Routine & 1-turn noise
      // into warm outer-rim floor sediment, keeping Signal threads elevated.
      if (isSediment) {
        const ang = r > 0.05 ? Math.atan2(z, x) : (this.hash01(id, 11) * Math.PI * 2);
        const rimMin = this.radius * 0.72;
        const rimMax = this.radius - 1.35;
        const rimR = rimMin + this.hash01(id, 9) * (rimMax - rimMin);
        x = Math.cos(ang) * rimR;
        z = Math.sin(ang) * rimR;
        y = this.floorY + 0.35 + this.hash01(id, 7) * 1.85;
      } else if (isSignalRole) {
        y += 0.24;
      }

      const depthNorm = Math.min(1, Math.max(0, (this.surfaceY - y) / this.depthRange));

      this.positions[i * 3] = x;
      this.positions[i * 3 + 1] = y;
      this.positions[i * 3 + 2] = z;

      const sizeVal = Math.max(0, Number(n.size) || 0);
      const radiusScale = isSediment
        ? (0.30 + Math.log1p(sizeVal) * 0.06)
        : (0.52 + Math.log1p(sizeVal) * 0.135);
      const glow = this.ageFactor(bi);
      const ageDays = Math.max(0, (this.now - (n.end || n.start || this.now)) / 86400);
      const tags = Array.isArray(n.tags) ? n.tags.join(' ') : '';
      const textBlob = `${n.title || ''} ${n.summary || ''} ${n.project || ''} ${tags}`;
      const valueKey = this._classifyValue(n, textBlob, ageDays, false, clusterRole, isSediment);

      const rec = {
        index: i,
        id,
        node: n,
        agent: n.agent || 'hermes',
        clusterRole,
        isSignalRole,
        isSediment,
        basePosition: new THREE.Vector3(
          Number.isFinite(n.sx) ? n.sx * 1.2 : x,
          this.yForTime(n.start) - this.hash01(id, 7) * 0.25,
          Number.isFinite(n.sz) ? n.sz * 1.2 : z
        ),
        size: sizeVal,
        radiusScale,
        position: new THREE.Vector3(x, y, z),
        bandIdx: bi,
        glow,
        ageDays,
        depthNorm,
        seed: this.hash01(id, 13),
        churn: isSediment ? 0.015 : (isLive ? 1.0 : (bi === 0 ? 0.45 : Math.max(0.04, glow * 0.3))),
        isLive,
        isShelfCited: false,
        isSynthParent: false,
        hasShippedSignal: RE_SHIPPED.test(textBlob),
        textBlob,
        valueKey
      };
      this.records[i] = rec;
      this.byId.set(id, {
        id,
        node: n,
        position: rec.position,
        size: radiusScale,
        index: i,
        record: rec
      });
    }
    this.sedimentCount = sedimentCount;
  }

  _agentEnabled(agent) {
    return !this.agentFilter || this.agentFilter.has(agent);
  }

  _computeColors(rec, citedVisible) {
    const colA = this._tmpColA;
    const colB = this._tmpColB;
    const isShipped = !rec.isSediment && rec.size >= 50 && (rec.agent === 'devin' || rec.hasShippedSignal);
    const isCore = !rec.isSediment && (rec.valueKey === 'joy' || rec.isShelfCited || rec.isSynthParent || rec.isLive || rec.size >= 200);
    const isLuminous = isCore || isShipped || (!rec.isSediment && rec.isSignalRole);
    const obsidian = this._obsidianColor || (this._obsidianColor = new THREE.Color('#261d22'));
    const cyanRim = this._cyanRimColor || (this._cyanRimColor = new THREE.Color('#5a4f62'));
    const warmGold = this._warmGoldColor || (this._warmGoldColor = new THREE.Color('#ffd56b'));
    const collisionCyan = this._collisionCyan || (this._collisionCyan = new THREE.Color('#7ceeff'));

    if (rec.isSediment) {
      colA.set('#5c463c').lerp(obsidian, 0.64).multiplyScalar(0.30);
      colB.set('#44342d').multiplyScalar(0.24);
    } else if (this.colorMode === 'agent') {
      const bandHex = (this.bands[rec.bandIdx] && this.bands[rec.bandIdx].hex) || '#ffb44f';
      colA.set(this.agentHex[rec.agent] || '#ffffff').lerp(new THREE.Color(bandHex), 0.35);
      if (isLuminous) {
        colA.multiplyScalar(rec.bandIdx === 0 ? 1.35 : 0.48 + rec.glow * 0.65);
        colB.copy(colA).lerp(warmGold, rec.isLive || rec.isShelfCited || rec.isSynthParent ? 0.5 : 0.28);
      } else {
        colA.lerp(obsidian, 0.56).multiplyScalar(rec.bandIdx === 0 ? 0.78 : 0.42 + rec.glow * 0.16);
        colB.copy(colA).lerp(cyanRim, 0.28);
      }
    } else {
      const valueHex = VALUE_COLORS[rec.valueKey] || VALUE_COLORS.architecture;
      colA.set(valueHex);
      if (!isLuminous) {
        colA.lerp(obsidian, 0.56);
        const routineScale = rec.valueKey === 'smoked'
          ? 0.38 + rec.glow * 0.14
          : (rec.bandIdx === 0 ? 0.78 : 0.42 + rec.glow * 0.16);
        colA.multiplyScalar(routineScale);
        colB.copy(colA).lerp(cyanRim, 0.28);
      } else if (rec.valueKey === 'joy') {
        colA.multiplyScalar(rec.isLive || rec.isShelfCited || rec.isSynthParent ? 1.45 : 1.05 + rec.glow * 0.3);
        colB.set('#fff4cc').multiplyScalar(1.2);
      } else if (isShipped) {
        colA.multiplyScalar(rec.bandIdx === 0 ? 1.25 : 0.55 + rec.glow * 0.65);
        colA.lerp(warmGold, 0.38);
        colB.set('#fff0c2').multiplyScalar(1.15);
      } else {
        colA.multiplyScalar(rec.bandIdx === 0 ? 1.32 : 0.52 + rec.glow * 0.70);
        const ribbonTint = rec.isShelfCited || rec.isSynthParent || rec.size >= 120 ? '#ffd56b' : '#ffffff';
        colB.copy(colA).lerp(new THREE.Color(ribbonTint), rec.size >= 120 ? 0.42 : 0.24);
      }
    }

    if (this._agentEnabled(rec.agent) && this.collisionIds.has(rec.id)) {
      colA.lerp(collisionCyan, 0.42).multiplyScalar(1.38);
      colB.copy(warmGold).multiplyScalar(1.32);
    } else if (citedVisible) {
      if (this._agentEnabled(rec.agent) && this.highlightIds.has(rec.id)) {
        colA.lerp(this.highlightAccent, 0.55).multiplyScalar(1.35);
        colB.lerp(new THREE.Color('#ffffff'), 0.45).multiplyScalar(1.35);
      } else {
        colA.multiplyScalar(0.58);
        colB.multiplyScalar(0.58);
      }
    } else if (this.awayIds.has(rec.id) && this._agentEnabled(rec.agent)) {
      colA.lerp(warmGold, 0.48).multiplyScalar(1.32);
      colB.set('#fff4cc').multiplyScalar(1.22);
    } else if (this.synthesizedParentIds.has(rec.id) && this._agentEnabled(rec.agent)) {
      colA.lerp(warmGold, 0.34).multiplyScalar(1.24);
      colB.lerp(collisionCyan, 0.35).multiplyScalar(1.18);
    }
  }

  _rebuildInstances() {
    let citedVisible = false;
    if (this.highlightIds.size) {
      for (const id of this.highlightIds) {
        const target = this.byId.get(id);
        if (target && this._agentEnabled(target.node.agent)) {
          citedVisible = true;
          break;
        }
      }
    }

    const counts = [0, 0, 0];
    for (let i = 0; i < this.records.length; i += 1) {
      const rec = this.records[i];
      const enabled = this._agentEnabled(rec.agent);
      const bucketIdx = this._classifyShape(rec);
      const bucket = this.buckets[bucketIdx];
      const slot = counts[bucketIdx]++;

      bucket.slotToNode[slot] = i;
      rec.bucketIdx = bucketIdx;
      rec.slot = slot;

      const scale = enabled ? rec.radiusScale : 0;
      this._tmpScale.setScalar(scale);
      const quat = bucketIdx === 2
        ? this._isoQuat
        : (bucketIdx === 1 ? this._crystalQuat : this._identQuat);
      this._tmpMat.compose(rec.position, quat, this._tmpScale);
      bucket.mesh.setMatrixAt(slot, this._tmpMat);

      bucket.aLive[slot] = rec.isLive ? 1.0 : rec.churn;
      bucket.aSeed[slot] = rec.seed;
      bucket.aDepth[slot] = rec.depthNorm;
      bucket.aHover[slot] = 0;
      bucket.aFocus[slot] = this._isRecordFocused(rec) ? 1.0 : 0.0;
      const isCollision = enabled && this.collisionIds.has(rec.id);
      const isHighlighted = citedVisible && enabled && this.highlightIds.has(rec.id);
      const isAway = !citedVisible && enabled && this.awayIds.has(rec.id);
      const isSynthParent = enabled && this.synthesizedParentIds.has(rec.id);
      const isLuminous = !rec.isSediment
        && (rec.valueKey === 'joy' || rec.isShelfCited || isSynthParent || rec.isLive || rec.size >= 200 || bucketIdx === 2 || rec.isSignalRole);
      bucket.aEmphasis[slot] = isCollision
        ? 1.95
        : (isHighlighted
          ? 2.0
          : (citedVisible
            ? 0.25
            : (isAway
              ? 1.85
              : (rec.isSediment ? 0.0 : (isLuminous ? 1.0 : 0.22)))));

      this._computeColors(rec, citedVisible);
      bucket.aColorA[slot * 3] = this._tmpColA.r;
      bucket.aColorA[slot * 3 + 1] = this._tmpColA.g;
      bucket.aColorA[slot * 3 + 2] = this._tmpColA.b;
      bucket.aColorB[slot * 3] = this._tmpColB.r;
      bucket.aColorB[slot * 3 + 1] = this._tmpColB.g;
      bucket.aColorB[slot * 3 + 2] = this._tmpColB.b;
    }

    for (let b = 0; b < this.buckets.length; b += 1) {
      const bucket = this.buckets[b];
      bucket.mesh.count = counts[b];
      bucket.mesh.instanceMatrix.needsUpdate = true;
      bucket.geometry.attributes.aLive.needsUpdate = true;
      bucket.geometry.attributes.aSeed.needsUpdate = true;
      bucket.geometry.attributes.aDepth.needsUpdate = true;
      bucket.geometry.attributes.aEmphasis.needsUpdate = true;
      bucket.geometry.attributes.aHover.needsUpdate = true;
      bucket.geometry.attributes.aFocus.needsUpdate = true;
      bucket.geometry.attributes.aColorA.needsUpdate = true;
      bucket.geometry.attributes.aColorB.needsUpdate = true;
    }
    if (this._hoverActiveIndex >= 0 && this._springValue > 0) {
      this._applyHoverToInstances();
    }
  }

  _isRecordFocused(rec) {
    if (!this.focusSelection) {
      return this.awayIds.size ? this.awayIds.has(rec.id) : true;
    }
    if (this._focusedIds.has(rec.id)) return true;
    if (this._focusedClusterKeys.size) {
      const cid = rec.node && rec.node.cluster_id;
      if (cid !== undefined && cid !== null) {
        const cs = String(cid);
        if (this._focusedClusterKeys.has(cs) || this._focusedClusterKeys.has(`idea:${cs}`)) return true;
      }
    }
    return false;
  }

  setFocusSelection(selection) {
    if (!selection) {
      this.focusSelection = null;
      this._focusedIds.clear();
      this._focusedClusterKeys.clear();
      this._rebuildInstances();
      return;
    }
    const sel = typeof selection === 'string' ? { id: selection, kind: 'session' } : selection;
    this.focusSelection = sel;
    this._focusedIds = new Set();
    this._focusedClusterKeys = new Set();
    const id = sel.id !== undefined && sel.id !== null ? String(sel.id) : null;
    if (id) this._focusedIds.add(id);
    if (Array.isArray(sel.ids)) {
      for (const mid of sel.ids) {
        if (mid !== undefined && mid !== null) this._focusedIds.add(String(mid));
      }
    }
    let center = null;
    const target = id ? this.byId.get(id) : null;
    if (target) {
      center = target.position;
    } else if (sel.position && Number.isFinite(sel.position.x)) {
      this._focusCenter.set(sel.position.x, sel.position.y, sel.position.z);
      center = this._focusCenter;
    }
    const clusterRaw = sel.clusterId !== undefined && sel.clusterId !== null
      ? String(sel.clusterId)
      : (sel.kind === 'cluster' && id ? id : null);
    if (clusterRaw) {
      const numeric = clusterRaw.replace(/^idea:/, '');
      this._focusedClusterKeys.add(clusterRaw);
      this._focusedClusterKeys.add(numeric);
      this._focusedClusterKeys.add(`idea:${numeric}`);
      for (const rec of this.records) {
        if (this._isRecordFocused(rec)) this._focusedIds.add(rec.id);
      }
    }
    if (center) {
      const radius = Number.isFinite(sel.radius) ? sel.radius : 2.4;
      const r2 = radius * radius;
      for (const rec of this.records) {
        if (rec.position.distanceToSquared(center) <= r2) this._focusedIds.add(rec.id);
      }
    }
    this._rebuildInstances();
  }

  setHovered(nodeId) {
    const id = nodeId === null || nodeId === undefined ? null : String(nodeId);
    if (this.hoveredId === id) return;
    this.hoveredId = id;
    this._syncHoverTarget();
  }

  setFocused(nodeId) {
    const id = nodeId === null || nodeId === undefined ? null : String(nodeId);
    if (this.focusedId === id) return;
    this.focusedId = id;
    this._syncHoverTarget();
  }

  _syncHoverTarget() {
    const activeId = this.hoveredId || this.focusedId;
    const target = activeId ? this.byId.get(activeId) : null;
    const idx = target && target.index !== undefined ? target.index : -1;
    if (idx === this._hoverActiveIndex) return;
    this._restoreHoverRecords();
    this._hoverActiveIndex = idx;
    this._hoverNeighbors = [];
    if (idx >= 0) {
      const active = this.records[idx];
      if (active) {
        const maxDist = 2.2;
        const maxNeighbors = 48;
        const near = [];
        for (let i = 0; i < this.records.length; i += 1) {
          if (i === idx) continue;
          const rec = this.records[i];
          const d2 = rec.position.distanceToSquared(active.position);
          if (d2 > 0.0001 && d2 < maxDist * maxDist) {
            near.push({ rec, d: Math.sqrt(d2) });
          }
        }
        near.sort((a, b) => a.d - b.d);
        const count = Math.min(maxNeighbors, near.length);
        for (let i = 0; i < count; i += 1) {
          const n = near[i];
          const dir = new THREE.Vector3().subVectors(n.rec.position, active.position).normalize();
          this._hoverNeighbors.push({ rec: n.rec, dir, weight: Math.max(0, 1 - n.d / maxDist) });
        }
      }
    }
    this._rebuildHoverRecords();
    // A target change invalidates any settled hover matrices; apply once after
    // a full rebuild even if the spring has already reached its endpoint.
    this._springSettled = false;
    if (this._springValue > 0) this._applyHoverToInstances();
  }

  _rebuildHoverRecords() {
    this._hoverRecords = [];
    if (this._hoverActiveIndex < 0) return;
    const active = this.records[this._hoverActiveIndex];
    if (active) this._hoverRecords.push({ rec: active, active: true });
    for (const n of this._hoverNeighbors) {
      this._hoverRecords.push({ rec: n.rec, active: false, dir: n.dir, weight: n.weight });
    }
  }

  _baseScale(rec) {
    return this._agentEnabled(rec.agent) ? rec.radiusScale : 0;
  }

  _writeRecord(rec, px, py, pz, scale, hover) {
    const bucket = this.buckets[rec.bucketIdx];
    if (!bucket || rec.slot === undefined || rec.slot < 0) return;
    const quat = rec.bucketIdx === 2
      ? this._isoQuat
      : (rec.bucketIdx === 1 ? this._crystalQuat : this._identQuat);
    this._tmpPos2.set(px, py, pz);
    this._tmpScale.setScalar(scale);
    this._tmpMat.compose(this._tmpPos2, quat, this._tmpScale);
    bucket.mesh.setMatrixAt(rec.slot, this._tmpMat);
    bucket.aHover[rec.slot] = hover;
    // Upload only this instance's matrix row and hover scalar, not all 4575.
    bucket.mesh.instanceMatrix.addUpdateRange(rec.slot * 16, 16);
    bucket.geometry.attributes.aHover.addUpdateRange(rec.slot, 1);
    bucket.mesh.instanceMatrix.needsUpdate = true;
    bucket.geometry.attributes.aHover.needsUpdate = true;
  }

  _restoreHoverRecords() {
    if (!this._hoverRecords || !this._hoverRecords.length) return;
    for (const entry of this._hoverRecords) {
      const rec = entry.rec;
      if (!rec) continue;
      this._writeRecord(rec, rec.position.x, rec.position.y, rec.position.z, this._baseScale(rec), 0);
    }
    this._hoverRecords = [];
  }

  _applyHoverToInstances() {
    if (!this._hoverRecords || !this._hoverRecords.length) {
      this._hoverApplied = false;
      return;
    }
    const value = Math.max(0, this._springValue);
    if (value <= 0.0001) {
      for (const entry of this._hoverRecords) {
        const rec = entry.rec;
        if (!rec) continue;
        this._writeRecord(rec, rec.position.x, rec.position.y, rec.position.z, this._baseScale(rec), 0);
      }
      this._hoverApplied = false;
      return;
    }
    const activeEntry = this._hoverRecords[0];
    if (activeEntry && activeEntry.active) {
      const active = activeEntry.rec;
      const enabled = this._agentEnabled(active.agent);
      if (enabled) {
        const liftDir = this._tmpLift;
        if (this._camera) {
          liftDir.copy(this._camera.position).sub(active.position);
          if (liftDir.lengthSq() < 1e-6) liftDir.set(0, 1, 0);
          else liftDir.normalize();
          liftDir.y = Math.max(liftDir.y, 0.45);
          liftDir.normalize();
        } else {
          liftDir.set(0, 1, 0);
        }
        const lift = 0.35 * value;
        const scale = active.radiusScale * (1 + 0.28 * value);
        this._writeRecord(
          active,
          active.position.x + liftDir.x * lift,
          active.position.y + liftDir.y * lift,
          active.position.z + liftDir.z * lift,
          scale,
          value
        );
      } else {
        this._writeRecord(active, active.position.x, active.position.y, active.position.z, 0, 0);
      }
    }
    for (let i = 1; i < this._hoverRecords.length; i += 1) {
      const entry = this._hoverRecords[i];
      const rec = entry.rec;
      if (!rec) continue;
      if (!this._agentEnabled(rec.agent)) {
        this._writeRecord(rec, rec.position.x, rec.position.y, rec.position.z, 0, 0);
        continue;
      }
      const amount = 0.12 * value * entry.weight;
      this._writeRecord(
        rec,
        rec.position.x + entry.dir.x * amount,
        rec.position.y + entry.dir.y * amount,
        rec.position.z + entry.dir.z * amount,
        rec.radiusScale,
        0
      );
    }
    this._hoverApplied = true;
  }

  raycast(raycaster) {
    let best = null;
    for (const bucket of this.buckets) {
      if (!bucket.mesh.count) continue;
      const hits = raycaster.intersectObject(bucket.mesh, false);
      for (const hit of hits) {
        const nodeIdx = bucket.slotToNode[hit.instanceId];
        const rec = this.records[nodeIdx];
        if (!rec || !this._agentEnabled(rec.agent)) continue;
        if (!best || hit.distance < best.distance) {
          best = {
            distance: hit.distance,
            point: hit.point,
            object: hit.object,
            instanceId: hit.instanceId,
            node: rec.node,
            nodeId: rec.id
          };
        }
        break; // hits are sorted by distance per mesh
      }
    }
    return best;
  }

  getNodePosition(nodeId) {
    const target = this.byId.get(String(nodeId));
    return target ? target.position : null;
  }

  isSediment(nodeId) {
    const target = this.byId.get(String(nodeId));
    return Boolean(target && target.record && target.record.isSediment);
  }

  getNodeTarget(nodeId) {
    return this.byId.get(String(nodeId)) || null;
  }

  setFilter(agentSet, colorMode) {
    this.agentFilter = agentSet ? new Set(agentSet) : null;
    if (colorMode === 'value' || colorMode === 'agent') {
      this.colorMode = colorMode;
    }
    this._rebuildInstances();
  }

  setColorMode(colorMode) {
    if (colorMode !== 'value' && colorMode !== 'agent') return;
    if (this.colorMode === colorMode) return;
    this.colorMode = colorMode;
    this._rebuildInstances();
  }

  setHighlights(ids, accentHex) {
    this.highlightIds = new Set((ids || []).map(String));
    if (accentHex) this.highlightAccent.set(accentHex);
    this._rebuildInstances();
  }

  setCollisionIds(ids) {
    this.collisionIds = new Set((ids || []).map(String));
    this._rebuildInstances();
  }

  setSynthesizedParentIds(ids) {
    this.synthesizedParentIds = new Set((ids || []).map(String));
    for (const rec of this.records) {
      rec.isSynthParent = this.synthesizedParentIds.has(rec.id);
      if (rec.isSynthParent) {
        rec.isSediment = false;
      }
      rec.valueKey = this._classifyValue(
        rec.node,
        rec.textBlob,
        rec.ageDays,
        rec.isShelfCited || rec.isSynthParent,
        rec.clusterRole,
        rec.isSediment
      );
    }
    this._rebuildInstances();
  }

  setAwayIds(ids) {
    this.awayIds = new Set((ids || []).map(String));
    this._rebuildInstances();
  }

  setLiveSessions(sessions) {
    this.liveOverrides.clear();
    const list = Array.isArray(sessions) ? sessions : [];
    for (const s of list) {
      if (s && s.id !== undefined && s.id !== null && s.live) {
        this.liveOverrides.add(String(s.id));
      }
    }
    for (const rec of this.records) {
      const nextLive = Boolean(rec.node.live) || this.liveOverrides.has(rec.id);
      rec.isLive = nextLive;
      if (nextLive) rec.isSediment = false;
      rec.valueKey = this._classifyValue(
        rec.node,
        rec.textBlob,
        rec.ageDays,
        rec.isShelfCited || rec.isSynthParent,
        rec.clusterRole,
        rec.isSediment
      );
    }
    this._rebuildInstances();
  }

  setShelfCitedIds(ids) {
    this.shelfCitedIds = new Set((ids || []).map(String));
    for (const rec of this.records) {
      rec.isShelfCited = this.shelfCitedIds.has(rec.id);
      rec.valueKey = this._classifyValue(
        rec.node,
        rec.textBlob,
        rec.ageDays,
        rec.isShelfCited || rec.isSynthParent,
        rec.clusterRole,
        rec.isSediment
      );
    }
    this._rebuildInstances();
  }

  update(time, dt, camera) {
    this.material.uniforms.uTime.value = time;
    if (camera) this._camera = camera;
    let delta = dt;
    if (delta === undefined || delta === null) {
      if (this._lastUpdateTime === null) {
        delta = 0;
      } else {
        delta = Math.min(0.05, Math.max(0, time - this._lastUpdateTime));
      }
    }
    this._lastUpdateTime = time;
    let springMoving = false;
    let cameraMoved = false;
    let target = 0;
    let hasActive = false;
    if (delta > 0) {
      const activeRec = this._hoverActiveIndex >= 0 ? this.records[this._hoverActiveIndex] : null;
      hasActive = Boolean(activeRec && this._agentEnabled(activeRec.agent));
      target = hasActive ? 1 : 0;
      // Early-out integration: idle means no spring writes, and a spring resting
      // at an endpoint does not keep re-uploading matrices every frame. A moving
      // camera still invalidates a settled hover because the lift is view-facing.
      const springNeedsIntegration = !this._springSettled
        || Math.abs(this._springValue - target) > 0.0005
        || Math.abs(this._springVel) > 0.0005;
      if (springNeedsIntegration) {
        const omega = 18;
        const x = this._springValue - target;
        const exp = Math.exp(-omega * delta);
        const temp = (this._springVel + omega * x) * delta;
        this._springVel = (this._springVel - omega * temp) * exp;
        this._springValue = target + (x + temp) * exp;
        if (target === 0 && Math.abs(this._springValue) < 0.0005) {
          this._springValue = 0;
          this._springVel = 0;
        } else if (target === 1 && this._springValue > 0.9995) {
          this._springValue = 1;
          this._springVel = 0;
        }
      }
      springMoving = Math.abs(this._springValue - target) > 0.0005 || Math.abs(this._springVel) > 0.0005;
      if (!springMoving && this._springValue !== target) {
        this._springValue = target;
        this._springVel = 0;
      }
      if (camera) {
        cameraMoved = this._lastCameraPosition.distanceToSquared(camera.position) > 0.0004;
        this._lastCameraPosition.copy(camera.position);
      }
      this.hoverSpring.lift = this._springValue * 0.35;
      this.hoverSpring.scaleBoost = this._springValue * 0.28;
      this.hoverSpring.vel = this._springVel;

      const focusTarget = this.focusSelection ? 0.55 : (this.awayIds.size ? 0.45 : 0);
      const focusRate = 1 - Math.exp(-10 * delta);
      this.focusDim += (focusTarget - this.focusDim) * focusRate;
      if (Math.abs(this.focusDim - focusTarget) < 0.001) this.focusDim = focusTarget;
    }
    this.material.uniforms.uFocusDim.value = this.focusDim;
    const springActive = hasActive || this._springValue > 0.0001 || this._hoverApplied;
    const needsWrite = springActive && (springMoving || !this._springSettled || cameraMoved);
    if (needsWrite) {
      this._applyHoverToInstances();
      this._springSettled = !springMoving && !cameraMoved;
    } else if (!springActive) {
      this._springSettled = true;
    }
  }

  dispose() {
    for (const bucket of this.buckets) {
      this.scene.remove(bucket.mesh);
      bucket.geometry.dispose();
    }
    this.material.dispose();
    this.matCapLut.dispose();
  }
}
