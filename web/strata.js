// Atlas 4D · Amber Strata prototype.
// Design principle: time made physical, layered and navigable.
//   now is the surface · old things fade and settle · time comes in seasons
//   old layers compress · alive things move · quiet stretches leave scars
import * as THREE from 'three';
import CameraControls from './vendor/camera-controls.module.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

CameraControls.install({ THREE });

const params = new URLSearchParams(location.search);
const staticMode = params.get('static') === '1';

const AGENT_HEX = { hermes: '#39d98a', devin: '#67a8ff', claude: '#c783ff', aside: '#ff9e5e' };
// Seven seasons, compressed with depth: recent time gets the most room.
const BANDS = [
  { label: 'this week', fromDays: 0, toDays: 7, h: 9.0, hex: '#ffd27a' },
  { label: 'last week', fromDays: 7, toDays: 14, h: 7.0, hex: '#ffb44f' },
  { label: '2–4 weeks', fromDays: 14, toDays: 30, h: 6.0, hex: '#ef943a' },
  { label: '1–2 months', fromDays: 30, toDays: 60, h: 5.0, hex: '#c47530' },
  { label: '2–3 months', fromDays: 60, toDays: 90, h: 4.0, hex: '#93592d' },
  { label: '3–4 months', fromDays: 90, toDays: 120, h: 3.2, hex: '#664634' },
  { label: 'older', fromDays: 120, toDays: Infinity, h: 2.6, hex: '#3c3840' }
];
const R = 46;           // crater radius
const SURFACE_Y = 30;   // "now"
const DOME_H = 52;      // vault height above the surface
const CAM_THETA = Math.PI / 4;           // camera sits at +x,+z
const WEDGE = THREE.MathUtils.degToRad(105); // cutaway facing the camera

function hash01(text, salt = 0) {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < text.length; i += 1) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0) / 4294967296;
}

function textSprite(text, color, scale = 1, weight = 600) {
  const c = document.createElement('canvas');
  c.width = 512; c.height = 96;
  const ctx = c.getContext('2d');
  ctx.font = `${weight} 40px system-ui, -apple-system, Segoe UI, sans-serif`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.shadowColor = 'rgba(0,0,0,0.9)'; ctx.shadowBlur = 10;
  ctx.fillStyle = color;
  const label = text.length > 26 ? `${text.slice(0, 24)}…` : text;
  ctx.fillText(label, 256, 48);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, toneMapped: false }));
  s.scale.set(12 * scale, 2.25 * scale, 1);
  return s;
}

// Rock texture: fine horizontal striations so each band reads as sediment.
function rockTexture(hex, seed) {
  const c = document.createElement('canvas');
  c.width = 1024; c.height = 64;
  const ctx = c.getContext('2d');
  const base = new THREE.Color(hex);
  ctx.fillStyle = `#${base.getHexString()}`;
  ctx.fillRect(0, 0, c.width, c.height);
  for (let i = 0; i < 260; i += 1) {
    const y = hash01(`y${seed}-${i}`) * c.height;
    const shade = 0.55 + hash01(`s${seed}-${i}`) * 0.7;
    const col = base.clone().multiplyScalar(shade);
    ctx.strokeStyle = `rgba(${col.r * 255 | 0},${col.g * 255 | 0},${col.b * 255 | 0},${0.25 + hash01(`a${seed}-${i}`) * 0.5})`;
    ctx.lineWidth = 0.5 + hash01(`w${seed}-${i}`) * 2;
    ctx.beginPath();
    const x0 = hash01(`x${seed}-${i}`) * c.width;
    ctx.moveTo(x0, y);
    ctx.lineTo(x0 + 80 + hash01(`l${seed}-${i}`) * 500, y + (hash01(`d${seed}-${i}`) - 0.5) * 3);
    ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.repeat.set(3, 1);
  return tex;
}

async function boot() {
  const res = await fetch('./local-graph.json', { cache: 'no-store' });
  if (!res.ok) throw new Error('local-graph.json not found — run: python3 extract_local.py');
  const graph = await res.json();
  const nodes = graph.nodes;
  const clusters = graph.clusters || [];
  const now = graph.generated_at || Math.max(...nodes.map((n) => n.end));

  // ---- time → depth -------------------------------------------------------
  let top = SURFACE_Y;
  for (const b of BANDS) { b.top = top; b.bottom = top - b.h; top = b.bottom; b.count = 0; }
  const FLOOR_Y = top;
  const maxAge = Math.max(...nodes.map((n) => (now - n.start) / 86400)) + 1;
  BANDS[BANDS.length - 1].toDays = maxAge;
  function bandIndex(t) {
    const age = Math.max(0, (now - t) / 86400);
    for (let i = 0; i < BANDS.length; i += 1) if (age < BANDS[i].toDays) return i;
    return BANDS.length - 1;
  }
  function yForTime(t) {
    const i = bandIndex(t);
    const b = BANDS[i];
    const age = Math.max(0, (now - t) / 86400);
    const frac = Math.min(1, (age - b.fromDays) / (b.toDays - b.fromDays));
    return b.top - frac * b.h;
  }
  function ageFactor(i) { return 1 - (i / (BANDS.length - 1)) * 0.72; }

  // ---- renderer / scene ---------------------------------------------------
  const container = document.getElementById('scene');
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
  renderer.setSize(innerWidth, innerHeight);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#05060c');
  scene.fog = new THREE.FogExp2('#05060c', 0.0055);

  const camera = new THREE.PerspectiveCamera(48, innerWidth / innerHeight, 0.1, 800);
  camera.position.set(Math.sin(CAM_THETA) * 92, 66, Math.cos(CAM_THETA) * 92);

  // ---- navigation: camera-controls (Google Earth model) ------------------
  // Don't reinvent the wheel. camera-controls gives us, natively:
  //   zoomToCursor  — zoom toward the point under the cursor (the Earth killer
  //                   gesture: traversal and targeting are one motion)
  //   setLookAt(...,true) — cinematic fly-to transitions (Earth's double-click)
  //   smoothTime/damping  — the inertia/mass feel, tuned per gesture
  //   boundary + colliderMeshes — correct collision instead of clamp hacks
  // Atlas navigation is thin config on top of this engine:
  //   scroll = descend/ascend through time-strata (altitude ↔ time-depth)
  //   drag   = orbit the crater high, pan low
  //   double-click orb/spire/layer = fly to it
  const controls = new CameraControls(camera, renderer.domElement);
  controls.zoomToCursor = true;             // THE google earth gesture
  controls.smoothTime = 0.32;               // cinematic inertia on release
  controls.draggingSmoothTime = 0.08;       // responsive while dragging
  controls.dampingFactor = 0.06;
  controls.minDistance = 1.2;
  controls.maxDistance = 260;
  controls.azimuthRotateSpeed = 0.5;
  controls.polarRotateSpeed = 0.5;

  // time-depth: vertical position ↔ time. The camera's altitude within the
  // crater is the dominant navigation axis. We expose a helper and keep the
  // boundary tight to the vault.
  controls.boundaryEnclosesCamera = true;
  controls.setBoundary(new THREE.Box3(
    new THREE.Vector3(-R - 4, FLOOR_Y + 1.5, -R - 4),
    new THREE.Vector3(R + 4, SURFACE_Y + DOME_H + 4, R + 4)
  ));

  // starting survey view: orbiting the whole crater from above-surface
  controls.setLookAt(
    Math.sin(CAM_THETA) * 92, 62, Math.cos(CAM_THETA) * 92,
    0, 18, 0,
    false
  );

  const crosshair = document.getElementById('crosshair');
  const fpsHint = document.getElementById('fps-hint');
  const depthReadout = document.getElementById('depth-readout');
  if (crosshair) crosshair.style.display = 'none';
  if (fpsHint) fpsHint.textContent = 'scroll dive/climb · drag orbit · double-click fly-to';
  if (fpsHint) fpsHint.style.display = '';

  function depthBandIndex(y) {
    for (let i = 0; i < BANDS.length; i += 1) if (y <= BANDS[i].top && y > BANDS[i].bottom) return i;
    if (y > SURFACE_Y) return -1;
    return BANDS.length - 1;
  }
  function updateDepthReadout() {
    if (!depthReadout) return;
    const y = camera.position.y;
    if (y > SURFACE_Y + 0.5) {
      depthReadout.innerHTML = `<b>THE PRESENT</b> <span class="spd">survey</span>`;
      depthReadout.style.borderColor = 'rgba(255,210,122,0.95)';
      depthReadout.style.color = '#ffe9b0';
      return;
    }
    const i = depthBandIndex(y);
    const b = BANDS[i];
    depthReadout.innerHTML = `<b style="color:${b.hex}">${b.label}</b> · T−${(SURFACE_Y - y).toFixed(1)}`;
    depthReadout.style.borderColor = b.hex;
    depthReadout.style.color = '#f0e4c8';
  }

  // fly-to helper: smooth cinematic transition to look at a point
  function flyTo(px, py, pz, tx, ty, tz, dist = 14) {
    // position camera at `dist` back from target along current view dir
    controls.setLookAt(px, py, pz, tx, ty, tz, true);
  }
  window.__strataFly = flyTo;
  window.__strataControls = controls;

  // time-depth navigation note: the camera's altitude IS time. Scrolling dives
  // into the past, ascending returns toward the present. updateDepthReadout
  // reports which stratum the camera currently occupies.

  // ---- memory orbs: each session as an Inside Out memory sphere ----------
  // A glassy shell + swirling internal memory. Hue = agent/topic (like the
  // film's core-emotion colors). Internal motion + brightness encode aliveness;
  // both dim with age. Built as one instanced shader mesh for all sessions.

  scene.add(new THREE.AmbientLight('#8a7a66', 0.55));
  const riverLight = new THREE.PointLight('#ffb84d', 2400, 140, 1.6);
  riverLight.position.set(0, SURFACE_Y + 8, 0);
  scene.add(riverLight);
  const rim = new THREE.DirectionalLight('#7f9cff', 0.5);
  rim.position.set(-60, 80, -40);
  scene.add(rim);

  // ---- the strata walls (cutaway facing the camera) -----------------------
  const thetaStart = CAM_THETA + WEDGE / 2;
  const thetaLength = Math.PI * 2 - WEDGE;
  BANDS.forEach((b, i) => {
    const glow = ageFactor(i);
    const color = new THREE.Color(b.hex);
    const wall = new THREE.Mesh(
      new THREE.CylinderGeometry(R, R * 1.015, b.h - 0.08, 128, 1, true, thetaStart, thetaLength),
      new THREE.MeshStandardMaterial({
        map: rockTexture(b.hex, i),
        color: '#ffffff',
        emissive: color,
        emissiveIntensity: 0.18 + glow * glow * 0.55,
        roughness: 0.95,
        metalness: 0.0,
        side: THREE.DoubleSide
      })
    );
    wall.position.y = b.top - b.h / 2;
    scene.add(wall);

    // Bright seam along the top of each layer, like a lit bedding plane.
    const pts = [];
    for (let k = 0; k <= 128; k += 1) {
      const th = thetaStart + (k / 128) * thetaLength;
      pts.push(new THREE.Vector3(Math.sin(th) * (R - 0.05), b.top, Math.cos(th) * (R - 0.05)));
    }
    const seam = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(pts),
      new THREE.LineBasicMaterial({ color: color.clone().multiplyScalar(0.6 + glow * 1.6), transparent: true, opacity: 0.85, toneMapped: false })
    );
    scene.add(seam);

    // Faint horizontal sediment plane through the interior.
    const plane = new THREE.Mesh(
      new THREE.CircleGeometry(R - 0.3, 96, thetaStart, thetaLength),
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.025 + glow * 0.035, side: THREE.DoubleSide, depthWrite: false })
    );
    plane.rotation.x = -Math.PI / 2;
    plane.rotation.z = 0;
    plane.position.y = b.top - 0.02;
    scene.add(plane);

    // Layer label on the cut face.
    const lab = textSprite(b.label, `#${color.clone().lerp(new THREE.Color('#ffffff'), 0.35).getHexString()}`, 0.62 + glow * 0.25);
    const th = thetaStart - 0.03;
    lab.position.set(Math.sin(th) * (R + 6.5), b.top - b.h / 2, Math.cos(th) * (R + 6.5));
    scene.add(lab);
  });

  const floor = new THREE.Mesh(
    new THREE.CircleGeometry(R * 1.02, 96),
    new THREE.MeshStandardMaterial({ color: '#141218', roughness: 1 })
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = FLOOR_Y;
  scene.add(floor);

  // ---- scars: quiet stretches longer than 7 days --------------------------
  const starts = [...new Set(nodes.map((n) => n.start))].sort((a, b) => a - b);
  const scars = [];
  for (let i = 0; i + 1 < starts.length; i += 1) {
    if (starts[i + 1] - starts[i] > 7 * 86400) scars.push({ from: starts[i], to: starts[i + 1] });
  }
  for (const s of scars) {
    const yTop = yForTime(s.to);
    const yBot = yForTime(s.from);
    const h = Math.max(0.35, Math.abs(yTop - yBot));
    const scar = new THREE.Mesh(
      new THREE.CylinderGeometry(R + 0.12, R * 1.015 + 0.12, h, 128, 1, true, thetaStart, thetaLength),
      new THREE.MeshStandardMaterial({ color: '#07060a', roughness: 0.25, metalness: 0.6, side: THREE.DoubleSide })
    );
    scar.position.y = (yTop + yBot) / 2;
    scene.add(scar);
  }

  // ---- sessions: memory orbs (Inside Out primitive) -----------------------
  // Each session is a glassy orb with the memory swirling inside. Hue encodes
  // agent/topic (core-emotion color); swirl speed + luminance encode aliveness;
  // both dim with age. One InstancedMesh with a custom shader for all sessions.
  const k = 0.95;
  const pos = new Float32Array(nodes.length * 3);

  const orbVertex = /* glsl */`
    attribute vec3 instanceColor;
    attribute float aLive;      // 1 = swirling live, 0 = dormant
    attribute float aSeed;
    varying vec3 vColor;
    varying vec3 vNormalW;
    varying vec3 vViewW;
    varying vec3 vPosLocal;
    varying float vLive;
    varying float vSeed;
    void main() {
      vColor = instanceColor;
      vLive = aLive;
      vSeed = aSeed;
      vPosLocal = position;
      vec4 worldPos = instanceMatrix * vec4(position, 1.0);
      vec4 mvPosition = modelViewMatrix * worldPos;
      vNormalW = normalize(mat3(instanceMatrix) * normal);
      vViewW = -mvPosition.xyz;
      gl_Position = projectionMatrix * mvPosition;
    }
  `;
  const orbFragment = /* glsl */`
    precision highp float;
    uniform float uTime;
    varying vec3 vColor;
    varying vec3 vNormalW;
    varying vec3 vViewW;
    varying vec3 vPosLocal;
    varying float vLive;
    varying float vSeed;

    // Cheap value noise for the internal memory swirl.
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
        mix(mix(hash(i), hash(i + vec3(1,0,0)), f.x), mix(hash(i + vec3(0,1,0)), hash(i + vec3(1,1,0)), f.x), f.y),
        mix(mix(hash(i + vec3(0,0,1)), hash(i + vec3(1,0,1)), f.x), mix(hash(i + vec3(0,1,1)), hash(i + vec3(1,1,1)), f.x), f.y),
        f.z);
    }
    // detail-scaled fbm: near orbs get full octaves, far orbs fewer.
    float fbmLod(vec3 p, float octaves) {
      float v = 0.0, a = 0.5;
      for (int i = 0; i < 3; i++) {
        if (float(i) >= octaves) break;
        v += a * noise(p); p *= 2.1; a *= 0.5;
      }
      return v;
    }

    void main() {
      vec3 N = normalize(vNormalW);
      vec3 V = normalize(vViewW);
      float ndv = abs(dot(N, V));
      float fresnel = pow(1.0 - ndv, 2.4);
      float dist = length(vViewW);

      // ---- hard dynamic-detail branch --------------------------------------
      // Only orbs within NEAR_DIST pay for the noise-based memory swirl. All
      // farther orbs render as a cheap radial glow — zero noise evaluation.
      // This is the main frame-rate lever: at any moment most orbs are far.
      float core = smoothstep(0.65, 0.0, length(vPosLocal));

      if (dist > 14.0) {
        // FAR: soft glowing marble. Cheap radial falloff + faint fresnel rim.
        // dim distant orbs more so dense regions don't white-out from overdraw.
        float glow = core * 0.55 + fresnel * 0.3;
        vec3 col = vColor * glow;
        float a = clamp(glow, 0.04, 0.62);
        a *= smoothstep(0.7, 2.2, dist); // dissolve when you fly right up to it
        gl_FragColor = vec4(col, a);
        return;
      }

      // NEAR: full Inside Out memory orb. detail 1 (touching) → 0 (at 14).
      float detail = 1.0 - smoothstep(2.5, 14.0, dist);
      float octaves = mix(1.0, 3.0, detail);
      float swirlScale = mix(2.0, 3.4, detail);

      float swirlSpeed = mix(0.12, 0.9, vLive);
      float ang = uTime * swirlSpeed * (0.6 + vSeed * 0.8) + vSeed * 40.0;
      float ca = cos(ang), sa = sin(ang);
      vec3 lp = vPosLocal;
      lp.xz = mat2(ca, -sa, sa, ca) * lp.xz;
      vec3 warp = vec3(fbmLod(lp * 2.0 + vSeed * 7.0, octaves), fbmLod(lp * 2.0 + 3.7, octaves), fbmLod(lp * 2.0 + 9.1, octaves));
      float mem = fbmLod(lp * swirlScale + warp * mix(0.6, 1.7, detail) + vec3(0.0, uTime * swirlSpeed * 0.35, 0.0), octaves);
      mem = smoothstep(mix(0.42, 0.26, detail), 0.85, mem);
      float memCore = core * mix(0.55, 0.95, detail);

      float pulse = mix(1.0, 1.0 + 0.25 * sin(uTime * 2.2 + vSeed * 30.0), vLive);
      vec3 memoryGlow = vColor * (mem * mix(0.8, 1.3, detail) + memCore) * pulse;
      vec3 shell = vColor * fresnel * mix(0.5, 0.95, detail) + vec3(1.0) * pow(fresnel, 3.5) * mix(0.2, 0.55, detail);

      vec3 col = memoryGlow + shell;
      float alpha = clamp(mem * 0.9 + memCore * 0.7 + fresnel * mix(0.35, 0.55, detail), 0.12, 1.0);
      // very-near fade: orbs you are about to touch dissolve instead of
      // engulfing the camera, so you can fly up to / through them without
      // the screen whiting out.
      alpha *= smoothstep(0.7, 2.2, dist);
      gl_FragColor = vec4(col, alpha);
    }
  `;

  // low tessellation is fine — fresnel reads as a sphere even at low poly,
  // and lower poly = less vertex cost × 5151 instances
  const orbGeo = new THREE.SphereGeometry(1, 12, 9);
  const orbCount = nodes.length;
  // per-instance attributes: live flag + random seed (color comes via instanceColor)
  const aLive = new Float32Array(orbCount);
  const aSeed = new Float32Array(orbCount);

  const orbMat = new THREE.ShaderMaterial({
    vertexShader: orbVertex,
    fragmentShader: orbFragment,
    uniforms: { uTime: { value: 0 } },
    transparent: true,
    depthWrite: true,
    blending: THREE.NormalBlending
  });
  const emberMesh = new THREE.InstancedMesh(orbGeo, orbMat, orbCount);

  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const sc = new THREE.Vector3();
  const v = new THREE.Vector3();
  const col = new THREE.Color();
  const liveFlags = new Uint8Array(nodes.length);
  nodes.forEach((n, i) => {
    // spread wider than the raw semantic coords so neighboring orbs stay
    // individually resolvable (recognizability over density).
    let x = (Number.isFinite(n.sx) ? n.sx : 0) * 1.2;
    let z = (Number.isFinite(n.sz) ? n.sz : 0) * 1.2;
    x += (hash01(n.id, 3) - 0.5) * 2.6;
    z += (hash01(n.id, 5) - 0.5) * 2.6;
    const r = Math.hypot(x, z);
    const maxR = R - 2.5;
    if (r > maxR) { x *= maxR / r; z *= maxR / r; }
    const bi = bandIndex(n.start);
    BANDS[bi].count += 1;
    const y = yForTime(n.start) - (hash01(n.id, 7) * 0.25);
    pos[i * 3] = x; pos[i * 3 + 1] = y; pos[i * 3 + 2] = z;
    const size = 0.5 + Math.log1p(Math.max(0, n.size)) * 0.13;
    v.set(x, y, z); sc.setScalar(size); m.compose(v, q, sc);
    emberMesh.setMatrixAt(i, m);

    // aliveness: live sessions swirl fully; age dims both hue & motion
    const isLive = n.live ? 1 : 0;
    liveFlags[i] = isLive;
    const glow = ageFactor(bi);
    // recency-weighted aliveness: this week still churns a little
    const churn = isLive ? 1.0 : (bi === 0 ? 0.45 : Math.max(0.04, glow * 0.3));
    aLive[i] = churn;
    aSeed[i] = hash01(n.id, 13);

    col.set(AGENT_HEX[n.agent] || '#ffffff').lerp(new THREE.Color(BANDS[bi].hex), 0.35);
    col.multiplyScalar(bi === 0 ? 1.5 : 0.28 + glow * 0.72);
    emberMesh.setColorAt(i, col);
  });
  orbGeo.setAttribute('aLive', new THREE.InstancedBufferAttribute(aLive, 1));
  orbGeo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(aSeed, 1));
  emberMesh.instanceMatrix.needsUpdate = true;
  emberMesh.instanceColor.needsUpdate = true;
  emberMesh.frustumCulled = false;
  scene.add(emberMesh);

  // ---- the river of now ---------------------------------------------------
  const river = new THREE.Mesh(
    new THREE.TorusGeometry(R - 1.2, 0.55, 12, 220),
    new THREE.MeshBasicMaterial({ color: new THREE.Color('#ffc65c').multiplyScalar(1.9), toneMapped: false })
  );
  river.rotation.x = Math.PI / 2;
  river.position.y = SURFACE_Y + 0.4;
  scene.add(river);

  const recent = nodes.filter((n) => n.live || now - n.end < 2 * 86400);
  const SPARKS = Math.max(260, recent.length * 3);
  const sparkPos = new Float32Array(SPARKS * 3);
  const sparkSeed = new Float32Array(SPARKS);
  for (let i = 0; i < SPARKS; i += 1) sparkSeed[i] = hash01(`spark${i}`);
  const sparkGeo = new THREE.BufferGeometry();
  sparkGeo.setAttribute('position', new THREE.BufferAttribute(sparkPos, 3));
  const sparks = new THREE.Points(sparkGeo, new THREE.PointsMaterial({
    color: new THREE.Color('#ffe7a8').multiplyScalar(2.2), size: 0.55, transparent: true, opacity: 0.95,
    blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
  }));
  scene.add(sparks);
  function updateSparks(t) {
    for (let i = 0; i < SPARKS; i += 1) {
      const s = sparkSeed[i];
      const th = s * Math.PI * 2 + t * (0.05 + s * 0.06);
      const rr = R - 1.2 + Math.sin(t * 1.3 + s * 40) * 0.9;
      sparkPos[i * 3] = Math.sin(th) * rr;
      sparkPos[i * 3 + 1] = SURFACE_Y + 0.9 + Math.sin(t * 2 + s * 90) * 0.6 + s * 1.2;
      sparkPos[i * 3 + 2] = Math.cos(th) * rr;
    }
    sparkGeo.attributes.position.needsUpdate = true;
  }
  updateSparks(1.7);

  // ---- idea spires: crystals rising through the years they span ----------
  const byCluster = new Map();
  nodes.forEach((n) => {
    if (n.cluster_id === undefined) return;
    if (!byCluster.has(n.cluster_id)) byCluster.set(n.cluster_id, []);
    byCluster.get(n.cluster_id).push(n.start);
  });
  const spireMeshes = [];
  const crystalMat = new THREE.MeshStandardMaterial({
    color: '#ffdf8a', emissive: '#c08a2a', emissiveIntensity: 0.85,
    roughness: 0.18, metalness: 0.35, transparent: true, opacity: 0.62, flatShading: true
  });
  clusters.forEach((c) => {
    const id = Number(String(c.id).replace(/^idea:/, ''));
    const ts = (byCluster.get(id) || []).sort((a, b) => a - b);
    if (ts.length < 3) return;
    const p10 = ts[Math.floor(ts.length * 0.1)];
    const p95 = ts[Math.min(ts.length - 1, Math.floor(ts.length * 0.95))];
    const yTop = yForTime(p95) + 2.2;
    const yBot = yForTime(p10);
    const h = Math.max(2.5, yTop - yBot);
    let x = c.x * k; let z = c.z * k;
    const r = Math.hypot(x, z); const maxR = R - 6;
    if (r > maxR) { x *= maxR / r; z *= maxR / r; }
    const rad = 0.5 + Math.sqrt(ts.length) * 0.045;
    const g = new THREE.Group();
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(rad * 0.82, rad, h, 6), crystalMat);
    shaft.position.y = yBot + h / 2;
    const tip = new THREE.Mesh(new THREE.ConeGeometry(rad * 0.82, rad * 2.6, 6), crystalMat);
    tip.position.y = yBot + h + rad * 1.3;
    const core = new THREE.Mesh(
      new THREE.CylinderGeometry(rad * 0.18, rad * 0.18, h, 6),
      new THREE.MeshBasicMaterial({ color: new THREE.Color('#ffe9b0').multiplyScalar(1.6), toneMapped: false })
    );
    core.position.y = yBot + h / 2;
    g.add(shaft, tip, core);
    g.position.set(x, 0, z);
    g.userData = { cluster: c, count: ts.length, from: p10, to: p95 };
    scene.add(g);
    spireMeshes.push(shaft, tip);
    shaft.userData = tip.userData = g.userData;
    const lab = textSprite(c.label, '#ffe6b0', 0.72);
    lab.position.set(x, yBot + h + rad * 2.6 + 1.4, z);
    scene.add(lab);
  });

  // ---- agent spheres, threaded to this week's work -----------------------
  const agentCentroid = {};
  nodes.forEach((n, i) => {
    const a = agentCentroid[n.agent] || (agentCentroid[n.agent] = { x: 0, z: 0, c: 0 });
    a.x += pos[i * 3]; a.z += pos[i * 3 + 2]; a.c += 1;
  });
  const threadPts = [];
  Object.entries(agentCentroid).forEach(([agent, a], idx) => {
    const ang = Math.atan2(a.x / a.c, a.z / a.c) + idx * 0.35;
    const ax = Math.sin(ang) * 22; const az = Math.cos(ang) * 22;
    const ay = SURFACE_Y + 15 + idx * 3.2;
    const hex = AGENT_HEX[agent] || '#ffffff';
    const shell = new THREE.Mesh(
      new THREE.SphereGeometry(3.2, 32, 24),
      new THREE.MeshStandardMaterial({ color: hex, emissive: hex, emissiveIntensity: 0.35, transparent: true, opacity: 0.22, roughness: 0.1, side: THREE.DoubleSide, depthWrite: false })
    );
    shell.position.set(ax, ay, az);
    const coreBall = new THREE.Mesh(
      new THREE.SphereGeometry(0.9, 16, 12),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(hex).multiplyScalar(2.2), toneMapped: false })
    );
    coreBall.position.copy(shell.position);
    const halo = new THREE.Mesh(
      new THREE.TorusGeometry(4.1, 0.08, 8, 96),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(hex).multiplyScalar(1.5), toneMapped: false })
    );
    halo.position.copy(shell.position);
    halo.rotation.x = Math.PI / 2.3;
    scene.add(shell, coreBall, halo);
    const lab = textSprite(agent, hex, 0.7, 700);
    lab.position.set(ax, ay + 5, az);
    scene.add(lab);
    let added = 0;
    nodes.forEach((n, i) => {
      if (n.agent !== agent || added >= 70 || bandIndex(n.start) !== 0) return;
      threadPts.push(ax, ay, az, pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
      added += 1;
    });
  });
  const threadGeo = new THREE.BufferGeometry();
  threadGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(threadPts), 3));
  scene.add(new THREE.LineSegments(threadGeo, new THREE.LineBasicMaterial({
    color: '#ffe0a0', transparent: true, opacity: 0.12, blending: THREE.AdditiveBlending, depthWrite: false
  })));

  // ---- atrium beam, dome ribs, oculus, dust -------------------------------
  const beam = new THREE.Mesh(
    new THREE.CylinderGeometry(0.45, 0.9, 120, 16, 1, true),
    new THREE.MeshBasicMaterial({ color: new THREE.Color('#ffd98a').multiplyScalar(1.4), transparent: true, opacity: 0.32, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false })
  );
  beam.position.y = FLOOR_Y + 60;
  scene.add(beam);

  const ribMat = new THREE.LineBasicMaterial({ color: '#5a4a34', transparent: true, opacity: 0.45 });
  for (let r = 0; r < 16; r += 1) {
    const th = (r / 16) * Math.PI * 2;
    const pts = [];
    for (let s = 0; s <= 40; s += 1) {
      const u = s / 40;
      const rr = (R + 3) * Math.cos(u * Math.PI / 2) + 9 * Math.sin(u * Math.PI / 2) * u;
      pts.push(new THREE.Vector3(Math.sin(th) * rr, SURFACE_Y + DOME_H * Math.sin(u * Math.PI / 2), Math.cos(th) * rr));
    }
    scene.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), ribMat));
  }
  const oculus = new THREE.Mesh(
    new THREE.TorusGeometry(9, 0.45, 10, 96),
    new THREE.MeshBasicMaterial({ color: new THREE.Color('#ffcf7a').multiplyScalar(1.3), toneMapped: false })
  );
  oculus.rotation.x = Math.PI / 2;
  oculus.position.y = SURFACE_Y + DOME_H;
  scene.add(oculus);

  const DUST = 1800;
  const dust = new Float32Array(DUST * 3);
  for (let i = 0; i < DUST; i += 1) {
    const a = hash01(`da${i}`) * Math.PI * 2; const rr = Math.sqrt(hash01(`dr${i}`)) * (R + 10);
    dust[i * 3] = Math.sin(a) * rr; dust[i * 3 + 1] = FLOOR_Y + hash01(`dy${i}`) * (DOME_H + 40); dust[i * 3 + 2] = Math.cos(a) * rr;
  }
  const dustGeo = new THREE.BufferGeometry();
  dustGeo.setAttribute('position', new THREE.BufferAttribute(dust, 3));
  const dustPts = new THREE.Points(dustGeo, new THREE.PointsMaterial({
    color: '#c9a46a', size: 0.18, transparent: true, opacity: 0.4, blending: THREE.AdditiveBlending, depthWrite: false
  }));
  scene.add(dustPts);

  // ---- bloom --------------------------------------------------------------
  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  // half-resolution bloom: visually near-identical for glow, ~4x cheaper blur
  const bloom = new UnrealBloomPass(new THREE.Vector2(Math.floor(innerWidth / 2), Math.floor(innerHeight / 2)), 0.85, 0.55, 0.62);
  composer.addPass(bloom);
  composer.addPass(new OutputPass());

  // ---- HUD + picking ------------------------------------------------------
  document.getElementById('total').textContent = nodes.length.toLocaleString();
  const bandsEl = document.getElementById('bands');
  BANDS.forEach((b) => {
    const row = document.createElement('div');
    row.className = 'band';
    row.innerHTML = `<i style="color:${b.hex};background:${b.hex}"></i><span>${b.label}</span><span>${b.count}</span>`;
    bandsEl.appendChild(row);
  });
  const info = document.getElementById('info');
  document.getElementById('info-close').onclick = () => { info.hidden = true; };
  const ray = new THREE.Raycaster();
  const ptr = new THREE.Vector2();
  let down = null;
  renderer.domElement.addEventListener('pointerdown', (e) => { down = [e.clientX, e.clientY]; });
  renderer.domElement.addEventListener('pointerup', (e) => {
    if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 6) return;
    down = null;
    ptr.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
    ray.setFromCamera(ptr, camera);
    const sHit = ray.intersectObjects(spireMeshes, false)[0];
    const eHit = ray.intersectObject(emberMesh, false)[0];
    const fmt = (t) => new Date(t * 1000).toISOString().slice(0, 10);
    if (sHit && (!eHit || sHit.distance < eHit.distance)) {
      const d = sHit.object.userData;
      document.getElementById('info-title').textContent = `◆ ${d.cluster.label}`;
      document.getElementById('info-band').textContent = `${BANDS[bandIndex(d.from)].label} → ${BANDS[bandIndex(d.to)].label}`;
      document.getElementById('info-agent').textContent = Object.entries(d.cluster.agents || {}).map(([a, c]) => `${a} ${c}`).join(' · ');
      document.getElementById('info-project').textContent = `${d.count} sessions`;
      document.getElementById('info-start').textContent = `${fmt(d.from)} → ${fmt(d.to)}`;
      info.hidden = false;
    } else if (eHit) {
      const n = nodes[eHit.instanceId];
      document.getElementById('info-title').textContent = n.title;
      document.getElementById('info-band').textContent = BANDS[bandIndex(n.start)].label;
      document.getElementById('info-agent').textContent = n.agent;
      document.getElementById('info-project').textContent = n.project;
      document.getElementById('info-start').textContent = fmt(n.start);
      info.hidden = false;
    } else {
      info.hidden = true;
    }
  });

  // double-click fly-to (google earth): zoom cinematically to what you clicked
  renderer.domElement.addEventListener('dblclick', (e) => {
    ptr.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
    ray.setFromCamera(ptr, camera);
    const sHit = ray.intersectObjects(spireMeshes, false)[0];
    const eHit = ray.intersectObject(emberMesh, false)[0];
    let target = null;
    if (sHit && (!eHit || sHit.distance < eHit.distance)) {
      target = sHit.object.getWorldPosition ? sHit.point.clone() : sHit.point.clone();
    } else if (eHit) {
      target = eHit.point.clone();
    }
    if (target) {
      // pull camera to ~10 units from the target along current view direction
      const dir = new THREE.Vector3().subVectors(camera.position, target).normalize();
      const dest = target.clone().addScaledVector(dir, 10);
      controls.setLookAt(dest.x, dest.y, dest.z, target.x, target.y, target.z, true);
    }
  });

  addEventListener('resize', () => {
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight);
    composer.setSize(innerWidth, innerHeight);
  });

  window.atlasStrata = { bands: BANDS.map((b) => ({ label: b.label, count: b.count, h: b.h })), scars: scars.length, spires: spireMeshes.length / 2, total: nodes.length };
  // test/capture hook: position the camera and look at a target.
  window.__strataCam = camera;
  window.__strataLook = (px, py, pz, tx, ty, tz) => {
    controls.setLookAt(px, py, pz, tx, ty, tz, false);
    controls.update(0.5);
    composer.render();
    return true;
  };
  const clock = new THREE.Clock();
  function frame() {
    const dt = Math.min(0.05, clock.getDelta());
    const t = clock.getElapsedTime();
    orbMat.uniforms.uTime.value = t;
    if (!staticMode) {
      updateSparks(t);
      river.material.color.setRGB(1.9 + Math.sin(t * 1.4) * 0.25, 1.45 + Math.sin(t * 1.4) * 0.2, 0.7);
      dustPts.rotation.y = t * 0.01;
      updateDepthReadout();
      requestAnimationFrame(frame);
    } else {
      orbMat.uniforms.uTime.value = 3.0; // fixed swirl phase for deterministic capture
    }
    controls.update(dt);   // camera-controls needs delta for inertia/transitions
    composer.render();
  }
  frame();
  document.getElementById('loading').hidden = true;
  document.body.dataset.ready = '1';
}

boot().catch((err) => {
  document.getElementById('loading').textContent = `Amber Strata failed: ${err.message}`;
  document.body.dataset.error = err.message;
  console.error(err);
});
