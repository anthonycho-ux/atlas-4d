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
  smoked: '#6b7285'        // Smoked Grey: Routine 1-turn pings & untouched old sessions
};

const RE_FRICTION = /\b(error|fail(?:ed|ure)?|block(?:ed|er)?|lockout|watchdog|alert|crash|panic|broken|bug|timeout|refused|denied|401|403|500|exception|fatal)\b/i;
const RE_CREATIVE = /\b(story|narrative|ui|ux|design|persona|visual|shader|studio|css|canvas|render|color|theme|art|video|film|inside out|voice|essay|post|thread|copy|prose)\b/i;
const RE_ARCH = /\b(system|arch(?:itecture)?|code|debug|spec|build|repo|fix|test|implement|api|server|worker|schema|db|sql|cli|refactor|deploy|pipeline|infra|git|pr|commit)\b/i;
const RE_SHIPPED = /\b(build|repo|fix|test|implement|spec|ship(?:ped)?|merge|pr|commit|deploy|refactor|feature)\b/i;

const ORB_VERTEX = /* glsl */`
  attribute float aLive;
  attribute float aSeed;
  attribute vec3 aColorA;
  attribute vec3 aColorB;
  varying vec3 vColorA;
  varying vec3 vColorB;
  varying vec3 vNormalW;
  varying vec3 vViewW;
  varying vec3 vPosLocal;
  varying float vLive;
  varying float vSeed;
  void main() {
    vColorA = aColorA;
    vColorB = aColorB;
    vLive = aLive;
    vSeed = aSeed;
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
  varying vec3 vColorA;
  varying vec3 vColorB;
  varying vec3 vNormalW;
  varying vec3 vViewW;
  varying vec3 vPosLocal;
  varying float vLive;
  varying float vSeed;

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

    // View-aligned interior core (fixes the legacy length(vPosLocal) core=0 bug)
    float core = smoothstep(0.05, 0.88, ndv);

    // Crisp specular glint from upper-right key light
    vec3 L = normalize(vec3(0.45, 0.82, 0.35));
    vec3 H = normalize(V + L);
    float spec = pow(max(dot(N, H), 0.0), 56.0);

    if (dist > 16.0) {
      // FAR LOD (0 noise octaves): cheap glowing core + Fresnel rim + subtle glint
      float glow = core * 0.58 + fresnel * 0.34;
      vec3 col = mix(vColorA, vColorB, 0.25 * fresnel) * glow + vec3(1.0, 0.97, 0.9) * spec * 0.35;
      float a = clamp(core * 0.52 + fresnel * 0.42 + spec * 0.25, 0.06, 0.72);
      a *= smoothstep(0.7, 2.2, dist);
      gl_FragColor = vec4(col, a);
      return;
    }

    // NEAR LOD (<= 16): Inside Out glass refraction + 2-tone marbling
    float detail = 1.0 - smoothstep(2.5, 16.0, dist);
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

    float memCore = core * mix(0.55, 0.92, detail);
    float pulse = mix(1.0, 1.0 + 0.22 * sin(uTime * 2.2 + vSeed * 30.0), vLive);
    vec3 memoryGlow = baseTint * (smoothstep(0.24, 0.86, mem) * mix(0.75, 1.2, detail) + memCore) * pulse;
    vec3 shell = vColorA * fresnel * mix(0.45, 0.85, detail)
      + vec3(1.0, 0.97, 0.92) * (pow(fresnel, 3.5) * mix(0.2, 0.5, detail) + spec * mix(0.55, 0.95, detail));

    vec3 col = memoryGlow + shell;
    float alpha = clamp(mem * 0.78 + memCore * 0.65 + fresnel * mix(0.35, 0.55, detail) + spec * 0.3, 0.14, 1.0);
    alpha *= smoothstep(0.7, 2.2, dist);
    gl_FragColor = vec4(col, alpha);
  }
`;

export class MemoryField {
  constructor(scene, nodes, options = {}) {
    this.scene = scene;
    this.nodes = Array.isArray(nodes) ? nodes : [];
    this.now = options.now || Math.max(...this.nodes.map((n) => n.end || n.start || 0), 0);
    this.bands = options.bands || [];
    this.bandIndex = options.bandIndex;
    this.yForTime = options.yForTime;
    this.ageFactor = options.ageFactor;
    this.agentHex = options.agentHex || {};
    this.radius = options.radius || 46;
    this.hash01 = options.hash01;

    this.colorMode = options.colorMode === 'agent' ? 'agent' : 'value';
    this.agentFilter = null;
    this.shelfCitedIds = new Set();
    this.highlightIds = new Set();
    this.highlightAccent = new THREE.Color('#ffd66b');
    this.liveOverrides = new Set();

    this.positions = new Float32Array(this.nodes.length * 3);
    this.records = new Array(this.nodes.length);
    this.byId = new Map();

    this.material = new THREE.ShaderMaterial({
      vertexShader: ORB_VERTEX,
      fragmentShader: ORB_FRAGMENT,
      uniforms: { uTime: { value: 0 } },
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
    const aColorA = new Float32Array(capacity * 3);
    const aColorB = new Float32Array(capacity * 3);

    geometry.setAttribute('aLive', new THREE.InstancedBufferAttribute(aLive, 1));
    geometry.setAttribute('aSeed', new THREE.InstancedBufferAttribute(aSeed, 1));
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
      aColorA,
      aColorB,
      slotToNode: new Int32Array(capacity)
    };
  }

  _classifyValue(node, textBlob, ageDays, isShelfCited) {
    const size = Number(node.size) || 0;
    const isLive = Boolean(node.live) || this.liveOverrides.has(String(node.id));
    if (isLive || isShelfCited || size >= 200) {
      return 'joy';
    }
    if (size < 15 || (ageDays > 60 && size < 40)) {
      return 'smoked';
    }
    if (RE_FRICTION.test(textBlob)) {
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
    if (record.isShelfCited || record.isLive || record.size >= 200) {
      return 1; // Insight Crystal
    }
    if (record.size >= 50 && (record.agent === 'devin' || record.hasShippedSignal)) {
      return 2; // Shipped Cube
    }
    return 0; // Glass Marble
  }

  _initNodes() {
    const maxR = this.radius - 2.5;
    for (let i = 0; i < this.nodes.length; i += 1) {
      const n = this.nodes[i];
      const id = String(n.id);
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
      const y = this.yForTime(n.start) - this.hash01(id, 7) * 0.25;

      this.positions[i * 3] = x;
      this.positions[i * 3 + 1] = y;
      this.positions[i * 3 + 2] = z;

      const sizeVal = Math.max(0, Number(n.size) || 0);
      const radiusScale = 0.5 + Math.log1p(sizeVal) * 0.13;
      const glow = this.ageFactor(bi);
      const isLive = Boolean(n.live);
      const ageDays = Math.max(0, (this.now - (n.end || n.start || this.now)) / 86400);
      const tags = Array.isArray(n.tags) ? n.tags.join(' ') : '';
      const textBlob = `${n.title || ''} ${n.summary || ''} ${n.project || ''} ${tags}`;
      const valueKey = this._classifyValue(n, textBlob, ageDays, false);

      const rec = {
        index: i,
        id,
        node: n,
        agent: n.agent || 'hermes',
        size: sizeVal,
        radiusScale,
        position: new THREE.Vector3(x, y, z),
        bandIdx: bi,
        glow,
        ageDays,
        seed: this.hash01(id, 13),
        churn: isLive ? 1.0 : (bi === 0 ? 0.45 : Math.max(0.04, glow * 0.3)),
        isLive,
        isShelfCited: false,
        hasShippedSignal: RE_SHIPPED.test(textBlob),
        textBlob,
        valueKey
      };
      this.records[i] = rec;
      this.byId.set(id, {
        id,
        node: n,
        position: rec.position,
        size: radiusScale
      });
    }
  }

  _agentEnabled(agent) {
    return !this.agentFilter || this.agentFilter.has(agent);
  }

  _computeColors(rec, citedVisible) {
    const colA = this._tmpColA;
    const colB = this._tmpColB;

    if (this.colorMode === 'agent') {
      const bandHex = (this.bands[rec.bandIdx] && this.bands[rec.bandIdx].hex) || '#ffb44f';
      colA.set(this.agentHex[rec.agent] || '#ffffff').lerp(new THREE.Color(bandHex), 0.35);
      colA.multiplyScalar(rec.bandIdx === 0 ? 1.5 : 0.28 + rec.glow * 0.72);
      colB.copy(colA).lerp(new THREE.Color('#ffe9b8'), rec.isLive || rec.isShelfCited ? 0.48 : 0.18);
    } else {
      const valueHex = VALUE_COLORS[rec.valueKey] || VALUE_COLORS.architecture;
      colA.set(valueHex);
      if (rec.valueKey === 'smoked') {
        colA.multiplyScalar(0.32 + rec.glow * 0.22);
        colB.copy(colA).multiplyScalar(1.15);
      } else if (rec.valueKey === 'joy') {
        colA.multiplyScalar(rec.isLive || rec.isShelfCited ? 1.45 : 1.05 + rec.glow * 0.3);
        colB.set('#fff4cc').multiplyScalar(1.2);
      } else {
        colA.multiplyScalar(rec.bandIdx === 0 ? 1.32 : 0.42 + rec.glow * 0.72);
        const ribbonTint = rec.isShelfCited || rec.size >= 120 ? '#ffd56b' : '#ffffff';
        colB.copy(colA).lerp(new THREE.Color(ribbonTint), rec.size >= 120 ? 0.42 : 0.2);
      }
    }

    if (citedVisible) {
      if (this._agentEnabled(rec.agent) && this.highlightIds.has(rec.id)) {
        colA.lerp(this.highlightAccent, 0.55).multiplyScalar(1.35);
        colB.lerp(new THREE.Color('#ffffff'), 0.45).multiplyScalar(1.35);
      } else {
        colA.multiplyScalar(0.58);
        colB.multiplyScalar(0.58);
      }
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

      const scale = enabled ? rec.radiusScale : 0;
      this._tmpScale.setScalar(scale);
      const quat = bucketIdx === 2
        ? this._isoQuat
        : (bucketIdx === 1 ? this._crystalQuat : this._identQuat);
      this._tmpMat.compose(rec.position, quat, this._tmpScale);
      bucket.mesh.setMatrixAt(slot, this._tmpMat);

      bucket.aLive[slot] = rec.isLive ? 1.0 : rec.churn;
      bucket.aSeed[slot] = rec.seed;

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
      bucket.geometry.attributes.aColorA.needsUpdate = true;
      bucket.geometry.attributes.aColorB.needsUpdate = true;
    }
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
      rec.valueKey = this._classifyValue(rec.node, rec.textBlob, rec.ageDays, rec.isShelfCited);
    }
    this._rebuildInstances();
  }

  setShelfCitedIds(ids) {
    this.shelfCitedIds = new Set((ids || []).map(String));
    for (const rec of this.records) {
      rec.isShelfCited = this.shelfCitedIds.has(rec.id);
      rec.valueKey = this._classifyValue(rec.node, rec.textBlob, rec.ageDays, rec.isShelfCited);
    }
    this._rebuildInstances();
  }

  update(time) {
    this.material.uniforms.uTime.value = time;
  }

  dispose() {
    for (const bucket of this.buckets) {
      this.scene.remove(bucket.mesh);
      bucket.geometry.dispose();
    }
    this.material.dispose();
  }
}
