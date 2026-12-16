// Atlas 4D · Mindmap Explainer.
// A cinematic 5-chapter walkthrough of how the Atlas 4D mindmap works,
// rendered with the real local-graph.json data and the same vendored
// three.js + camera-controls + UnrealBloom stack the studio uses.
// All DOM is built with createElement/textContent — no innerHTML.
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
// Same compressed sediment bands as the studio strata view.
const BANDS = [
  { label: 'this week', fromDays: 0, toDays: 7, h: 9.0, hex: '#ffd27a' },
  { label: 'last week', fromDays: 7, toDays: 14, h: 7.0, hex: '#ffb44f' },
  { label: '2–4 weeks', fromDays: 14, toDays: 30, h: 6.0, hex: '#ef943a' },
  { label: '1–2 months', fromDays: 30, toDays: 60, h: 5.0, hex: '#c47530' },
  { label: '2–3 months', fromDays: 60, toDays: 90, h: 4.0, hex: '#93592d' },
  { label: '3–4 months', fromDays: 90, toDays: 120, h: 3.2, hex: '#664634' },
  { label: 'older', fromDays: 120, toDays: Infinity, h: 2.6, hex: '#3c3840' }
];
const R = 46;
const SURFACE_Y = 30;
const CAM_THETA = Math.PI / 4;
const WEDGE = THREE.MathUtils.degToRad(105);

function hash01(text, salt = 0) {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < text.length; i += 1) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0) / 4294967296;
}
const clamp01 = (x) => Math.max(0, Math.min(1, x));
const easeInOut = (x) => x * x * (3 - 2 * x);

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

// ---------------------------------------------------------------------------
// OrbField: every session as one instanced glowing marble. Owns the scatter →
// strata morph and the per-instance highlight tinting.
// ---------------------------------------------------------------------------
class OrbField {
  constructor(scene, nodes, yForTime, bandIndex, ageFactor) {
    this.nodes = nodes;
    this.count = nodes.length;
    this.morph = 0; // 0 = scattered in space, 1 = settled into strata
    this.craterOpacity = 0;

    const geo = new THREE.SphereGeometry(1, 12, 9);
    this.mesh = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial({
      transparent: true,
      opacity: 0.92,
      toneMapped: false,
      depthWrite: true
    }), this.count);
    this.mesh.frustumCulled = false;

    this.scatter = new Float32Array(this.count * 3);
    this.strata = new Float32Array(this.count * 3);
    this.sizes = new Float32Array(this.count);
    this.baseColors = new Float32Array(this.count * 3);
    this.agents = new Array(this.count);

    const col = new THREE.Color();
    nodes.forEach((n, i) => {
      // Strata target: same spread logic as the studio view.
      let x = (Number.isFinite(n.sx) ? n.sx : 0) * 1.2;
      let z = (Number.isFinite(n.sz) ? n.sz : 0) * 1.2;
      x += (hash01(n.id, 3) - 0.5) * 2.6;
      z += (hash01(n.id, 5) - 0.5) * 2.6;
      const r = Math.hypot(x, z);
      const maxR = R - 2.5;
      if (r > maxR) { x *= maxR / r; z *= maxR / r; }
      const y = yForTime(n.start) - hash01(n.id, 7) * 0.25;
      this.strata[i * 3] = x; this.strata[i * 3 + 1] = y; this.strata[i * 3 + 2] = z;

      // Scatter start: a loose shell of space high above where the crater forms.
      const th = hash01(n.id, 11) * Math.PI * 2;
      const ph = Math.acos(2 * hash01(n.id, 13) - 1);
      const rr = 34 + hash01(n.id, 17) * 42;
      this.scatter[i * 3] = Math.sin(ph) * Math.sin(th) * rr;
      this.scatter[i * 3 + 1] = 46 + Math.cos(ph) * rr * 0.55 + hash01(n.id, 19) * 14;
      this.scatter[i * 3 + 2] = Math.sin(ph) * Math.cos(th) * rr;

      this.sizes[i] = 0.42 + Math.log1p(Math.max(0, n.size)) * 0.13;
      this.agents[i] = n.agent;
      const bi = bandIndex(n.start);
      col.set(AGENT_HEX[n.agent] || '#ffffff').lerp(new THREE.Color(BANDS[bi].hex), 0.25);
      col.multiplyScalar(1.15);
      this.baseColors[i * 3] = col.r;
      this.baseColors[i * 3 + 1] = col.g;
      this.baseColors[i * 3 + 2] = col.b;
      this.mesh.setColorAt(i, col);
    });
    this.mesh.instanceColor.needsUpdate = true;

    this._m = new THREE.Matrix4();
    this._q = new THREE.Quaternion();
    this._v = new THREE.Vector3();
    this._s = new THREE.Vector3();
    this._c = new THREE.Color();
    this.dirty = true;
    scene.add(this.mesh);
    this.updateMatrices();
  }

  setMorph(m) {
    if (Math.abs(m - this.morph) > 1e-4) {
      this.morph = m;
      this.dirty = true;
    }
  }

  updateMatrices() {
    if (!this.dirty) return;
    this.dirty = false;
    const m = easeInOut(clamp01(this.morph));
    for (let i = 0; i < this.count; i += 1) {
      const x = this.scatter[i * 3] + (this.strata[i * 3] - this.scatter[i * 3]) * m;
      const y = this.scatter[i * 3 + 1] + (this.strata[i * 3 + 1] - this.scatter[i * 3 + 1]) * m;
      const z = this.scatter[i * 3 + 2] + (this.strata[i * 3 + 2] - this.scatter[i * 3 + 2]) * m;
      this._v.set(x, y, z);
      this._s.setScalar(this.sizes[i]);
      this._m.compose(this._v, this._q, this._s);
      this.mesh.setMatrixAt(i, this._m);
    }
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  positionAt(i, target, morphValue = null) {
    const m = easeInOut(clamp01(morphValue === null ? this.morph : morphValue));
    target.set(
      this.scatter[i * 3] + (this.strata[i * 3] - this.scatter[i * 3]) * m,
      this.scatter[i * 3 + 1] + (this.strata[i * 3 + 1] - this.scatter[i * 3 + 1]) * m,
      this.scatter[i * 3 + 2] + (this.strata[i * 3 + 2] - this.scatter[i * 3 + 2]) * m
    );
    return target;
  }

  // highlight: null → base colors; otherwise { ids:Set, accent:Color, dimOthers }
  applyHighlight(highlight) {
    for (let i = 0; i < this.count; i += 1) {
      this._c.setRGB(this.baseColors[i * 3], this.baseColors[i * 3 + 1], this.baseColors[i * 3 + 2]);
      if (highlight) {
        if (highlight.ids.has(String(this.nodes[i].id))) {
          this._c.lerp(highlight.accent, 0.62).multiplyScalar(1.5);
        } else {
          this._c.multiplyScalar(highlight.dimOthers);
        }
      }
      this.mesh.setColorAt(i, this._c);
    }
    this.mesh.instanceColor.needsUpdate = true;
  }
}

// ---------------------------------------------------------------------------
// StrataCavern: the sediment crater — band walls, seams, labels, floor, scars,
// river-of-now torus. Everything fades in through one opacity scalar.
// ---------------------------------------------------------------------------
class StrataCavern {
  constructor(scene, nodes, bands, yForTime) {
    this.group = new THREE.Group();
    this.fadeables = [];
    const thetaStart = CAM_THETA + WEDGE / 2;
    const thetaLength = Math.PI * 2 - WEDGE;
    this.thetaStart = thetaStart;
    this.thetaLength = thetaLength;

    bands.forEach((b, i) => {
      const glow = 1 - (i / (bands.length - 1)) * 0.72;
      const color = new THREE.Color(b.hex);
      const wallMat = new THREE.MeshStandardMaterial({
        map: rockTexture(b.hex, i),
        color: '#ffffff',
        emissive: color,
        emissiveIntensity: 0.14 + glow * glow * 0.34,
        roughness: 0.95,
        metalness: 0.0,
        side: THREE.DoubleSide,
        transparent: true
      });
      const wall = new THREE.Mesh(
        new THREE.CylinderGeometry(R, R * 1.015, b.h - 0.08, 128, 1, true, thetaStart, thetaLength),
        wallMat
      );
      wall.position.y = b.top - b.h / 2;
      this.group.add(wall);
      this.fadeables.push({ mat: wallMat, base: 1 });

      const pts = [];
      for (let k = 0; k <= 128; k += 1) {
        const th = thetaStart + (k / 128) * thetaLength;
        pts.push(new THREE.Vector3(Math.sin(th) * (R - 0.05), b.top, Math.cos(th) * (R - 0.05)));
      }
      const seamMat = new THREE.LineBasicMaterial({
        color: color.clone().multiplyScalar(0.6 + glow * 1.6),
        transparent: true, opacity: 0.85, toneMapped: false
      });
      this.group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), seamMat));
      this.fadeables.push({ mat: seamMat, base: 0.85 });

      const lab = textSprite(b.label, `#${color.clone().lerp(new THREE.Color('#ffffff'), 0.35).getHexString()}`, 0.52 + glow * 0.2);
      const th = thetaStart - 0.05;
      lab.position.set(Math.sin(th) * (R - 3), b.top - b.h / 2, Math.cos(th) * (R - 3));
      this.group.add(lab);
      this.fadeables.push({ mat: lab.material, base: 1 });
    });

    let top = SURFACE_Y;
    for (const b of bands) top = b.bottom;
    const floorMat = new THREE.MeshStandardMaterial({ color: '#141218', roughness: 1, transparent: true });
    const floor = new THREE.Mesh(new THREE.CircleGeometry(R * 1.02, 96), floorMat);
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = top;
    this.group.add(floor);
    this.fadeables.push({ mat: floorMat, base: 1 });
    this.floorY = top;

    // quiet-stretch scars
    const starts = [...new Set(nodes.map((n) => n.start))].sort((a, b) => a - b);
    for (let i = 0; i + 1 < starts.length; i += 1) {
      if (starts[i + 1] - starts[i] <= 7 * 86400) continue;
      const yTop = yForTime(starts[i + 1]);
      const yBot = yForTime(starts[i]);
      const h = Math.max(0.35, Math.abs(yTop - yBot));
      const scarMat = new THREE.MeshStandardMaterial({
        color: '#07060a', roughness: 0.25, metalness: 0.6, side: THREE.DoubleSide, transparent: true
      });
      const scar = new THREE.Mesh(
        new THREE.CylinderGeometry(R + 0.12, R * 1.015 + 0.12, h, 128, 1, true, thetaStart, thetaLength),
        scarMat
      );
      scar.position.y = (yTop + yBot) / 2;
      this.group.add(scar);
      this.fadeables.push({ mat: scarMat, base: 1 });
    }

    // the river of now
    const riverMat = new THREE.MeshBasicMaterial({ color: new THREE.Color('#ffc65c'), toneMapped: false, transparent: true });
    riverMat.color.setRGB(0.79, 0.40, 0.09);
    this.river = new THREE.Mesh(new THREE.TorusGeometry(R - 1.2, 0.55, 12, 220), riverMat);
    this.river.rotation.x = Math.PI / 2;
    this.river.position.y = SURFACE_Y + 0.4;
    this.group.add(this.river);
    this.fadeables.push({ mat: riverMat, base: 1 });

    scene.add(this.group);
    this.setOpacity(0);
  }

  setOpacity(a) {
    this.opacity = a;
    this.group.visible = a > 0.004;
    for (const f of this.fadeables) {
      f.mat.transparent = true;
      f.mat.opacity = f.base * a;
    }
  }
}

// ---------------------------------------------------------------------------
// SpireField: crystal cluster spires + their tethers to member orbs, with a
// reveal scalar that grows them out of the sediment.
// ---------------------------------------------------------------------------
class SpireField {
  constructor(scene, clusters, nodes, yForTime, orbField) {
    this.group = new THREE.Group();
    this.reveal = 0;
    this.spires = [];
    this.crystalMat = new THREE.MeshStandardMaterial({
      color: '#ffdf8a', emissive: '#c08a2a', emissiveIntensity: 0.85,
      roughness: 0.18, metalness: 0.35, transparent: true, opacity: 0.62, flatShading: true
    });
    this.coreMat = new THREE.MeshBasicMaterial({ color: new THREE.Color('#ffe9b0').multiplyScalar(1.6), toneMapped: false, transparent: true });

    const byCluster = new Map();
    const nodeIndex = new Map();
    nodes.forEach((n, i) => nodeIndex.set(String(n.id), i));
    nodes.forEach((n) => {
      if (n.cluster_id === undefined) return;
      if (!byCluster.has(n.cluster_id)) byCluster.set(n.cluster_id, []);
      byCluster.get(n.cluster_id).push(n.start);
    });

    clusters.forEach((c) => {
      const key = String(c.id);
      const numId = Number(key.replace(/^idea:/, ''));
      const ts = (byCluster.get(numId) || []).sort((a, b) => a - b);
      if (ts.length < 3) return;
      let x = (Number.isFinite(c.x) ? c.x : 0) * 0.95;
      let z = (Number.isFinite(c.z) ? c.z : 0) * 0.95;
      const r = Math.hypot(x, z);
      const maxR = R - 6;
      if (r > maxR) { x *= maxR / r; z *= maxR / r; }
      const p10 = ts[Math.floor(ts.length * 0.1)];
      const p95 = ts[Math.min(ts.length - 1, Math.floor(ts.length * 0.95))];
      const yTop = yForTime(p95) + 2.2;
      const yBot = yForTime(p10);
      const h = Math.max(2.5, yTop - yBot);
      const rad = 0.5 + Math.sqrt(ts.length) * 0.045;

      const holder = new THREE.Group();
      const shaft = new THREE.Mesh(new THREE.CylinderGeometry(rad * 0.82, rad, h, 6), this.crystalMat);
      shaft.position.y = h / 2;
      const tip = new THREE.Mesh(new THREE.ConeGeometry(rad * 0.82, rad * 2.6, 6), this.crystalMat);
      tip.position.y = h + rad * 1.3;
      const core = new THREE.Mesh(new THREE.CylinderGeometry(rad * 0.18, rad * 0.18, h, 6), this.coreMat);
      core.position.y = h / 2;
      holder.add(shaft, tip, core);
      holder.position.set(x, yBot, z);
      holder.scale.y = 0.001;
      this.group.add(holder);

      const lab = textSprite(c.label, '#ffe6b0', 0.72);
      lab.position.set(x, yBot + h + rad * 2.6 + 1.4, z);
      lab.material.opacity = 0;
      this.group.add(lab);

      // tethers: spire tip → a capped sample of member orb strata positions
      const memberIdx = [];
      for (const mid of c.members || []) {
        const idx = nodeIndex.get(String(mid));
        if (idx !== undefined) memberIdx.push(idx);
      }
      const cap = Math.min(memberIdx.length, 90);
      const step = Math.max(1, Math.floor(memberIdx.length / Math.max(1, cap)));
      const tetherPts = [];
      const tipPos = new THREE.Vector3(x, yBot + h + rad * 1.3, z);
      for (let k = 0; k < memberIdx.length && tetherPts.length / 6 < cap; k += step) {
        const i = memberIdx[k];
        tetherPts.push(
          tipPos.x, tipPos.y, tipPos.z,
          orbField.strata[i * 3], orbField.strata[i * 3 + 1], orbField.strata[i * 3 + 2]
        );
      }
      const tetherGeo = new THREE.BufferGeometry();
      tetherGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(tetherPts), 3));
      const tetherMat = new THREE.LineBasicMaterial({
        color: new THREE.Color('#ffd88a'), transparent: true, opacity: 0,
        blending: THREE.AdditiveBlending, depthWrite: false
      });
      this.group.add(new THREE.LineSegments(tetherGeo, tetherMat));

      this.spires.push({
        cluster: c, holder, label: lab, tetherMat, tip: tipPos,
        height: h + rad * 2.6, count: ts.length, memberIdx
      });
    });
    scene.add(this.group);
    this.setReveal(0);
  }

  setReveal(v) {
    this.reveal = clamp01(v);
    const rv = easeInOut(this.reveal);
    this.group.visible = rv > 0.004;
    for (const s of this.spires) {
      s.holder.scale.y = Math.max(0.001, rv);
      s.label.material.opacity = rv;
      s.tetherMat.opacity = rv * 0.16;
    }
  }
}

// ---------------------------------------------------------------------------
// WisdomFocus: chapter 4 dressing — cyan halos on member orbs, luminous
// tethers, orbiting persona lens cards and thought blocks.
// ---------------------------------------------------------------------------
class WisdomFocus {
  constructor(scene) {
    this.group = new THREE.Group();
    this.group.visible = false;
    scene.add(this.group);
    this.progress = 0;
    this.cards = [];
    this.blocks = [];
    this.tetherMat = null;
    this.ringMat = null;
  }

  build(spire, nodes, nodeIndexById, orbField, personas) {
    this.spire = spire;
    const tip = spire.tip;
    // pick up to 26 members nearest the spire's time-span for the highlight
    const memberIds = [];
    for (const mid of spire.cluster.members || []) {
      if (nodeIndexById.has(String(mid))) memberIds.push(String(mid));
      if (memberIds.length >= 26) break;
    }
    this.memberIds = new Set(memberIds);

    // luminous tethers: tip → each highlighted member (strata positions)
    const pts = [];
    for (const id of memberIds) {
      const i = nodeIndexById.get(id);
      pts.push(
        tip.x, tip.y, tip.z,
        orbField.strata[i * 3], orbField.strata[i * 3 + 1], orbField.strata[i * 3 + 2]
      );
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pts), 3));
    this.tetherMat = new THREE.LineBasicMaterial({
      color: new THREE.Color('#7fe8ff').multiplyScalar(1.3), transparent: true, opacity: 0,
      blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
    });
    this.group.add(new THREE.LineSegments(geo, this.tetherMat));

    // halo ring floating over the cluster
    this.ringMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color('#7fe8ff').multiplyScalar(1.2), transparent: true, opacity: 0, toneMapped: false
    });
    this.ring = new THREE.Mesh(new THREE.TorusGeometry(5.4, 0.12, 8, 96), this.ringMat);
    this.ring.position.copy(tip).add(new THREE.Vector3(0, 2.6, 0));
    this.ring.rotation.x = Math.PI / 2.4;
    this.group.add(this.ring);

    // persona lens cards orbiting the spire
    const chosen = personas.slice(0, 3);
    const lensColors = ['#ffd27a', '#8fd8ff', '#c783ff'];
    chosen.forEach((p, k) => {
      const card = new THREE.Group();
      const frameMat = new THREE.MeshBasicMaterial({
        color: new THREE.Color(lensColors[k]).multiplyScalar(1.1), transparent: true, opacity: 0.85, toneMapped: false
      });
      const frame = new THREE.Mesh(new THREE.TorusGeometry(1.5, 0.07, 8, 48), frameMat);
      const disc = new THREE.Mesh(
        new THREE.CircleGeometry(1.38, 40),
        new THREE.MeshBasicMaterial({ color: '#0a1626', transparent: true, opacity: 0.82, depthWrite: false })
      );
      const label = textSprite(p.name || p.slug || 'lens', lensColors[k], 0.34, 700);
      label.position.y = -0.2;
      card.add(frame, disc, label);
      card.userData = { angle: (k / chosen.length) * Math.PI * 2, frameMat };
      this.group.add(card);
      this.cards.push(card);
    });

    // curated thought blocks: key terms of the cluster, as floating panels
    const words = String(spire.cluster.label || 'ideas').split(/[&,/\s]+/).filter((w) => w.length > 2).slice(0, 3);
    const fallback = ['memory', 'time', 'meaning'];
    const terms = words.length ? words : fallback;
    terms.forEach((term, k) => {
      const block = new THREE.Group();
      const pane = new THREE.Mesh(
        new THREE.PlaneGeometry(5.4, 1.5),
        new THREE.MeshBasicMaterial({
          color: new THREE.Color('#123043'), transparent: true, opacity: 0.78,
          side: THREE.DoubleSide, depthWrite: false
        })
      );
      const edge = new THREE.Mesh(
        new THREE.PlaneGeometry(5.7, 1.76),
        new THREE.MeshBasicMaterial({
          color: new THREE.Color('#7fe8ff').multiplyScalar(0.9), transparent: true, opacity: 0.4,
          side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false
        })
      );
      edge.position.z = -0.02;
      const label = textSprite(term, '#bfefff', 0.42, 650);
      label.position.z = 0.03;
      block.add(edge, pane, label);
      block.userData = { angle: (k / terms.length) * Math.PI * 2 + Math.PI / 3 };
      this.group.add(block);
      this.blocks.push(block);
    });
  }

  setProgress(p, time) {
    this.progress = clamp01(p);
    const pv = easeInOut(this.progress);
    this.group.visible = pv > 0.004;
    if (!this.group.visible) return;
    if (this.tetherMat) this.tetherMat.opacity = pv * 0.55;
    if (this.ringMat) this.ringMat.opacity = pv * 0.9;
    if (this.ring) this.ring.rotation.z = time * 0.25;
    const tip = this.spire ? this.spire.tip : new THREE.Vector3();
    for (const card of this.cards) {
      const a = card.userData.angle + time * 0.16;
      card.position.set(
        tip.x + Math.sin(a) * 7.4,
        tip.y + 3.4 + Math.sin(time * 0.7 + card.userData.angle * 3) * 0.5,
        tip.z + Math.cos(a) * 7.4
      );
      card.lookAt(0, card.position.y + 4, 0);
      card.userData.frameMat.opacity = pv * 0.85;
      card.scale.setScalar(0.4 + pv * 0.6);
    }
    for (const block of this.blocks) {
      const a = block.userData.angle - time * 0.1;
      block.position.set(
        tip.x + Math.sin(a) * 11,
        tip.y + 6.4 + Math.sin(time * 0.5 + block.userData.angle * 5) * 0.6,
        tip.z + Math.cos(a) * 11
      );
      block.lookAt(0, block.position.y + 3, 0);
      block.scale.setScalar(0.4 + pv * 0.6);
    }
  }
}

// ---------------------------------------------------------------------------
// RimArrivals: chapter 5 — newest sessions materialize on the golden rim of
// the "now" surface, then settle into place.
// ---------------------------------------------------------------------------
class RimArrivals {
  constructor(scene) {
    this.group = new THREE.Group();
    this.group.visible = false;
    scene.add(this.group);
    this.entries = [];
    this.progress = 0;
  }

  build(recentNodes) {
    const geo = new THREE.SphereGeometry(1, 16, 12);
    const haloGeo = new THREE.TorusGeometry(1.5, 0.1, 8, 36);
    const list = recentNodes.slice(0, 12);
    list.forEach((n, k) => {
      const th = hash01(n.id, 11) * Math.PI * 2;
      const rr = (R - 1.2) + (hash01(n.id, 17) - 0.5) * 1.2;
      const x = Math.sin(th) * rr;
      const z = Math.cos(th) * rr;
      const y = SURFACE_Y + 0.7 + hash01(n.id, 19) * 0.5;
      const hex = AGENT_HEX[n.agent] || '#f5b85c';
      const holder = new THREE.Group();
      const core = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
        color: new THREE.Color(hex).lerp(new THREE.Color('#ffe7a8'), 0.3).multiplyScalar(1.6),
        toneMapped: false, transparent: true
      }));
      core.scale.setScalar(0.62);
      const halo = new THREE.Mesh(haloGeo, new THREE.MeshBasicMaterial({
        color: new THREE.Color('#ffd27a').multiplyScalar(1.4), transparent: true, opacity: 0.7, toneMapped: false
      }));
      halo.rotation.x = Math.PI / 2;
      holder.add(core, halo);
      holder.position.set(x, y + 26, z);
      this.group.add(holder);
      this.entries.push({ holder, halo, x, y, z, delay: k / list.length, seed: hash01(n.id, 23) });
    });
  }

  setProgress(p, time) {
    this.progress = clamp01(p);
    this.group.visible = this.progress > 0.004;
    if (!this.group.visible) return;
    for (const e of this.entries) {
      // staggered arrival: each orb drops from the sky onto the rim
      const local = easeInOut(clamp01((this.progress - e.delay * 0.55) / 0.45));
      e.holder.position.set(e.x, e.y + (1 - local) * 26, e.z);
      e.holder.scale.setScalar(Math.max(0.001, local));
      const bob = Math.sin(time * 1.8 + e.seed * 20) * 0.16 * local;
      e.holder.position.y += bob;
      e.halo.rotation.z = time * 0.8 + e.seed * 6;
    }
  }
}

// ---------------------------------------------------------------------------
// Chapter definitions.
// ---------------------------------------------------------------------------
const CHAPTERS = [
  {
    key: 'scattered',
    title: 'Chapter 1 · Scattered Agent Memory',
    caption: 'Every orb is a real session from your fleet — Hermes, Devin, Claude and Aside — adrift in the dark. Thousands of hours of work, glowing in agent colors, but with no shape yet.',
    duration: 15,
    camera: { pos: [4, 58, 128], target: [0, 42, 0] }
  },
  {
    key: 'sediment',
    title: 'Chapter 2 · Time as Physical Sediment',
    caption: 'Time becomes geology. Sessions sink into compressed strata: this week gets the glowing gold surface and the most room; older work settles into thinner, darker bands below.',
    duration: 16,
    camera: { pos: [76, 40, 76], target: [0, 16, 0] }
  },
  {
    key: 'constellations',
    title: 'Chapter 3 · Semantic Idea Constellations',
    caption: 'Meaning rises through the sediment. Sessions about the same idea — across different agents — crystallize into spires, tethered to every member orb. Height spans the years the idea lived.',
    duration: 16,
    camera: { pos: [-56, 44, 84], target: [0, 22, 0] }
  },
  {
    key: 'wisdom',
    title: 'Chapter 4 · The Wisdom Library',
    caption: 'Pick one constellation and the library opens. Source sessions light up cyan; curated thought blocks and rotating expert persona lenses re-read them — words in one world, synthesizing stories in another.',
    duration: 17,
    camera: null // computed per-cluster at runtime
  },
  {
    key: 'live',
    title: 'Chapter 5 · The Two-Speed Live Feed',
    caption: 'The map never sleeps. New sessions rain down onto the golden rim of "now" while the deep geology of everything you have ever built stays anchored underneath.',
    duration: 15,
    camera: { pos: [30, 58, 96], target: [0, 26, 0] }
  }
];

// ---------------------------------------------------------------------------
// ExplainerHUD: brand bar, caption card, transport controls, chapter pills.
// ---------------------------------------------------------------------------
class ExplainerHUD {
  constructor(onAction) {
    this.onAction = onAction;
    const el = (tag, cls, text) => {
      const node = document.createElement(tag);
      if (cls) node.className = cls;
      if (text !== undefined) node.textContent = text;
      return node;
    };
    this.el = el;

    const brand = el('header', 'xp-glass');
    brand.id = 'xp-brand';
    brand.appendChild(el('span', 'brand-name', 'Atlas 4D'));
    brand.appendChild(el('span', 'brand-sub', '· how the mindmap works'));
    const back = el('a', 'back-link', '← Back to Studio');
    back.href = './?mode=local';
    brand.appendChild(back);
    document.body.appendChild(brand);

    this.captionCard = el('section', 'xp-glass');
    this.captionCard.id = 'xp-caption';
    this.titleEl = el('h2');
    this.textEl = el('p');
    this.readoutEl = el('div');
    this.readoutEl.id = 'xp-readout';
    this.captionCard.appendChild(this.titleEl);
    this.captionCard.appendChild(this.textEl);
    this.captionCard.appendChild(this.readoutEl);
    document.body.appendChild(this.captionCard);

    const controls = el('div', 'xp-glass');
    controls.id = 'xp-controls';
    const row1 = el('div', 'xp-row');
    this.prevBtn = el('button', 'xp-btn', '‹ Prev');
    this.prevBtn.type = 'button';
    this.playBtn = el('button', 'xp-btn primary', 'Pause');
    this.playBtn.type = 'button';
    this.nextBtn = el('button', 'xp-btn', 'Next ›');
    this.nextBtn.type = 'button';
    this.prevBtn.addEventListener('click', () => onAction('prev'));
    this.nextBtn.addEventListener('click', () => onAction('next'));
    this.playBtn.addEventListener('click', () => onAction('toggle'));
    row1.appendChild(this.prevBtn);
    row1.appendChild(this.playBtn);
    row1.appendChild(this.nextBtn);

    const row2 = el('div', 'xp-row');
    this.pills = CHAPTERS.map((c, i) => {
      const pill = el('button', 'xp-pill', `${i + 1} · ${c.title.split('· ')[1]}`);
      pill.type = 'button';
      pill.addEventListener('click', () => onAction('goto', i));
      row2.appendChild(pill);
      return pill;
    });

    this.progressTrack = el('div');
    this.progressTrack.id = 'xp-progress';
    this.progressBar = el('div');
    this.progressTrack.appendChild(this.progressBar);

    controls.appendChild(this.progressTrack);
    controls.appendChild(row1);
    controls.appendChild(row2);
    document.body.appendChild(controls);

    const hint = el('div', 'xp-glass', 'drag to orbit · scroll to zoom — the story pauses for you');
    hint.id = 'xp-hint';
    document.body.appendChild(hint);
  }

  setChapter(index, chapter) {
    this.titleEl.textContent = chapter.title;
    this.textEl.textContent = chapter.caption;
    this.pills.forEach((pill, i) => pill.classList.toggle('active', i === index));
    this.progressBar.style.width = '0%';
  }

  setReadout(items) {
    this.readoutEl.replaceChildren();
    for (const item of items) {
      const span = this.el('span', null, item);
      this.readoutEl.appendChild(span);
    }
  }

  setPlaying(playing) {
    this.playBtn.textContent = playing ? 'Pause' : 'Play';
  }

  setProgress(frac) {
    this.progressBar.style.width = `${Math.round(clamp01(frac) * 100)}%`;
  }
}

// ---------------------------------------------------------------------------
// AtlasExplainerApp: owns the renderer, the data, the chapter state machine
// and the camera choreography.
// ---------------------------------------------------------------------------
class AtlasExplainerApp {
  constructor(container) {
    this.container = container;
    this.chapterIndex = 0;
    this.chapterTime = 0;
    this.playing = true;
    this.time = 0;
  }

  async loadGraph() {
    for (const path of ['./local-graph.json', './graph.json']) {
      try {
        const res = await fetch(path, { cache: 'no-store' });
        if (res.ok) {
          const graph = await res.json();
          this.graphSource = path;
          return graph;
        }
      } catch (err) {
        // fall through to the next candidate
      }
    }
    throw new Error('no graph data available');
  }

  async loadPersonas() {
    try {
      const res = await fetch('/api/personas', { cache: 'no-store' });
      if (!res.ok) throw new Error('personas unavailable');
      const data = await res.json();
      const list = (data && data.personas) || [];
      if (list.length) return list;
    } catch (err) {
      // static hosting or no wisdom server — fall through to the fallback set
    }
    return [
      { slug: 'the-cartographer', name: 'The Cartographer' },
      { slug: 'the-archivist', name: 'The Archivist' },
      { slug: 'the-contrarian', name: 'The Contrarian' }
    ];
  }

  async boot() {
    const [graph, personas] = await Promise.all([this.loadGraph(), this.loadPersonas()]);
    this.graph = graph;
    this.nodes = graph.nodes;
    this.clusters = graph.clusters || [];
    this.personas = personas;
    const now = graph.generated_at || Math.max(...this.nodes.map((n) => n.end));
    this.now = now;

    // time-depth model, same compression as the studio
    let top = SURFACE_Y;
    for (const b of BANDS) { b.top = top; b.bottom = top - b.h; top = b.bottom; b.count = 0; }
    const maxAge = Math.max(...this.nodes.map((n) => (now - n.start) / 86400)) + 1;
    BANDS[BANDS.length - 1].toDays = maxAge;
    this.bandIndex = (t) => {
      const age = Math.max(0, (now - t) / 86400);
      for (let i = 0; i < BANDS.length; i += 1) if (age < BANDS[i].toDays) return i;
      return BANDS.length - 1;
    };
    this.yForTime = (t) => {
      const i = this.bandIndex(t);
      const b = BANDS[i];
      const age = Math.max(0, (now - t) / 86400);
      const frac = Math.min(1, (age - b.fromDays) / (b.toDays - b.fromDays));
      return b.top - frac * b.h;
    };
    this.ageFactor = (i) => 1 - (i / (BANDS.length - 1)) * 0.72;
    this.nodes.forEach((n) => { BANDS[this.bandIndex(n.start)].count += 1; });

    this.setupScene();
    this.buildWorld();
    this.hud = new ExplainerHUD((action, arg) => this.onAction(action, arg));

    const loading = document.getElementById('xp-loading');
    if (loading) loading.hidden = true;

    // wisdom focus target: the richest cluster that has a spire
    const richest = this.spireField.spires.slice().sort((a, b) => b.count - a.count)[0];
    this.focusSpire = richest;
    if (richest) {
      const nodeIndexById = new Map();
      this.nodes.forEach((n, i) => nodeIndexById.set(String(n.id), i));
      this.nodeIndexById = nodeIndexById;
      this.wisdom.build(richest, this.nodes, nodeIndexById, this.orbField, this.personas);
      const tip = richest.tip;
      CHAPTERS[3].camera = {
        pos: [tip.x + 20, tip.y + 10, tip.z + 22],
        target: [tip.x, tip.y + 2, tip.z]
      };
    }

    // chapter 5 arrivals: newest sessions in the data
    const recent = this.nodes.slice().sort((a, b) => b.end - a.end).slice(0, 12);
    this.rim.build(recent);

    const startChapter = Number.parseInt(params.get('chapter') || '1', 10);
    this.gotoChapter(Number.isFinite(startChapter) ? clamp01((startChapter - 1) / 4) * 4 : 0, true);
    if (params.get('paused') === '1') this.playing = false;
    this.hud.setPlaying(this.playing);

    document.body.dataset.ready = '1';
    window.explainerReady = true;

    if (staticMode) {
      this.stepStatic();
    } else {
      this.clock = new THREE.Clock();
      this.animate();
    }
  }

  setupScene() {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
    this.renderer.setSize(innerWidth, innerHeight);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#050711');
    this.scene.fog = new THREE.FogExp2('#050711', 0.0048);

    this.camera = new THREE.PerspectiveCamera(48, innerWidth / innerHeight, 0.1, 900);
    this.camera.position.set(4, 58, 128);

    this.controls = new CameraControls(this.camera, this.renderer.domElement);
    this.controls.zoomToCursor = true;
    this.controls.smoothTime = 0.32;
    this.controls.draggingSmoothTime = 0.08;
    this.controls.dampingFactor = 0.06;
    this.controls.minDistance = 2;
    this.controls.maxDistance = 320;
    // user input pauses auto-play briefly, then the story resumes
    this.controls.addEventListener('controlstart', () => {
      this.userHoldUntil = this.time + 5;
    });

    this.scene.add(new THREE.AmbientLight('#8a7a66', 0.55));
    const key = new THREE.PointLight('#ffb84d', 1050, 160, 1.6);
    key.position.set(0, SURFACE_Y + 8, 0);
    this.scene.add(key);
    const rimLight = new THREE.DirectionalLight('#7f9cff', 0.5);
    rimLight.position.set(-60, 80, -40);
    this.scene.add(rimLight);

    // starfield dust for the scattered chapter
    const STARS = 1600;
    const starPos = new Float32Array(STARS * 3);
    for (let i = 0; i < STARS; i += 1) {
      const th = hash01(`st${i}`, 1) * Math.PI * 2;
      const ph = Math.acos(2 * hash01(`st${i}`, 2) - 1);
      const rr = 120 + hash01(`st${i}`, 3) * 240;
      starPos[i * 3] = Math.sin(ph) * Math.sin(th) * rr;
      starPos[i * 3 + 1] = Math.cos(ph) * rr * 0.7 + 40;
      starPos[i * 3 + 2] = Math.sin(ph) * Math.cos(th) * rr;
    }
    const starGeo = new THREE.BufferGeometry();
    starGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
    this.stars = new THREE.Points(starGeo, new THREE.PointsMaterial({
      color: '#9fb8dd', size: 0.5, transparent: true, opacity: 0.55, depthWrite: false
    }));
    this.scene.add(this.stars);

    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    const bloom = new UnrealBloomPass(new THREE.Vector2(Math.floor(innerWidth / 2), Math.floor(innerHeight / 2)), 0.34, 0.28, 0.86);
    this.composer.addPass(bloom);
    this.composer.addPass(new OutputPass());

    addEventListener('resize', () => {
      this.camera.aspect = innerWidth / innerHeight;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(innerWidth, innerHeight);
      this.composer.setSize(innerWidth, innerHeight);
    });
  }

  buildWorld() {
    this.orbField = new OrbField(this.scene, this.nodes, this.yForTime, this.bandIndex, this.ageFactor);
    this.cavern = new StrataCavern(this.scene, this.nodes, BANDS, this.yForTime);
    this.spireField = new SpireField(this.scene, this.clusters, this.nodes, this.yForTime, this.orbField);
    this.wisdom = new WisdomFocus(this.scene);
    this.rim = new RimArrivals(this.scene);

    // verification / debugging hooks
    window.explainer = {
      app: this,
      gotoChapter: (i) => this.gotoChapter(i, true),
      state: () => ({
        chapter: this.chapterIndex,
        morph: this.orbField.morph,
        crater: this.cavern.opacity,
        spires: this.spireField.reveal,
        nodes: this.nodes.length,
        clusters: this.clusters.length,
        source: this.graphSource
      })
    };
  }

  onAction(action, arg) {
    if (action === 'toggle') {
      this.playing = !this.playing;
      this.hud.setPlaying(this.playing);
    } else if (action === 'next') {
      this.gotoChapter((this.chapterIndex + 1) % CHAPTERS.length);
    } else if (action === 'prev') {
      this.gotoChapter((this.chapterIndex + CHAPTERS.length - 1) % CHAPTERS.length);
    } else if (action === 'goto') {
      this.gotoChapter(arg);
    }
  }

  gotoChapter(index, instant = false) {
    this.chapterIndex = Math.max(0, Math.min(CHAPTERS.length - 1, Math.round(index)));
    this.chapterTime = 0;
    const chapter = CHAPTERS[this.chapterIndex];
    this.hud.setChapter(this.chapterIndex, chapter);
    this.updateReadout();
    if (chapter.camera) {
      const [px, py, pz] = chapter.camera.pos;
      const [tx, ty, tz] = chapter.camera.target;
      this.controls.setLookAt(px, py, pz, tx, ty, tz, !instant && !staticMode);
      if (instant || staticMode) this.controls.update(1.5);
    }
    // jump-cut scene state when going directly to a chapter
    if (instant) this.applyChapterState(this.chapterIndex, 1, true);
    document.body.dataset.chapter = String(this.chapterIndex + 1);
  }

  updateReadout() {
    const stats = this.graph.stats || {};
    const items = [];
    if (this.chapterIndex === 0) {
      for (const agent of ['hermes', 'devin', 'claude', 'aside']) {
        const count = this.nodes.filter((n) => n.agent === agent).length;
        if (count) items.push(`${agent} · ${count}`);
      }
      items.push(`total · ${this.nodes.length}`);
    } else if (this.chapterIndex === 1) {
      for (const b of BANDS.slice(0, 3)) items.push(`${b.label} · ${b.count}`);
      items.push(`${this.nodes.length} sessions in sediment`);
    } else if (this.chapterIndex === 2) {
      items.push(`${this.spireField.spires.length} idea spires`);
      items.push(`${this.clusters.length} constellations`);
      items.push(`${stats.edges_semantic || 0} semantic threads`);
    } else if (this.chapterIndex === 3) {
      if (this.focusSpire) {
        items.push(`${this.focusSpire.cluster.label} · ${this.focusSpire.count} sessions`);
      }
      items.push(`${this.personas.length} expert lenses`);
      items.push(`${this.wisdom.memberIds ? this.wisdom.memberIds.size : 0} sources illuminated`);
    } else {
      items.push(`${this.nodes.filter((n) => this.now - n.end < 7 * 86400).length} sessions this week`);
      items.push(`surface is "now" · depth is time`);
    }
    items.push(`data · ${this.graphSource.replace('./', '')}`);
    this.hud.setReadout(items);
  }

  // chapter state as a function of (chapter, progress 0..1). Everything is
  // driven from here each frame so transitions are continuous.
  applyChapterState(index, progress, snap = false) {
    const targetMorph = index === 0 ? 0 : 1;
    const targetCrater = index === 0 ? 0 : 1;
    const targetSpires = index >= 2 ? 1 : 0;
    const targetWisdom = index === 3 ? 1 : 0;
    const targetRim = index === 4 ? 1 : 0;

    if (snap) {
      this.orbField.setMorph(targetMorph);
      this.cavern.setOpacity(targetCrater);
      this.spireField.setReveal(targetSpires);
    } else {
      const speed = 1 / 4.5; // ~4.5s crossfades inside a chapter
      const mix = (current, target) => {
        const d = target - current;
        if (Math.abs(d) < 0.002) return target;
        return current + Math.sign(d) * Math.min(Math.abs(d), speed * this.dt * (1 + progress));
      };
      this.orbField.setMorph(mix(this.orbField.morph, targetMorph));
      this.cavern.setOpacity(mix(this.cavern.opacity, targetCrater));
      this.spireField.setReveal(mix(this.spireField.reveal, targetSpires));
    }

    if (index === 3 && this.focusSpire) {
      this.orbField.applyHighlight({
        ids: this.wisdom.memberIds || new Set(),
        accent: new THREE.Color('#7fe8ff'),
        dimOthers: 0.4
      });
      this._highlighted = true;
    } else if (this._highlighted) {
      this.orbField.applyHighlight(null);
      this._highlighted = false;
    }

    this.wisdom.setProgress(targetWisdom * (index === 3 ? Math.min(1, progress * 2.2) : 1), this.time);
    this.rim.setProgress(targetRim * (index === 4 ? Math.min(1, progress * 1.6) : targetRim), this.time);
    this.stars.material.opacity = 0.55 * (1 - this.cavern.opacity * 0.6);
  }

  stepStatic() {
    // deterministic single pose for captures: honor the requested chapter,
    // jump the scene to its settled state, render once.
    this.time = 3.0;
    this.dt = 0.05;
    this.applyChapterState(this.chapterIndex, 1, true);
    this.wisdom.setProgress(this.chapterIndex === 3 ? 1 : 0, 3.0);
    this.rim.setProgress(this.chapterIndex === 4 ? 1 : 0, 3.0);
    this.orbField.updateMatrices();
    this.controls.update(0.5);
    this.composer.render();
  }

  animate() {
    requestAnimationFrame(() => this.animate());
    this.dt = Math.min(0.05, this.clock.getDelta());
    this.time += this.dt;

    const chapter = CHAPTERS[this.chapterIndex];
    const userHolding = this.userHoldUntil && this.time < this.userHoldUntil;
    if (this.playing && !userHolding) {
      this.chapterTime += this.dt;
      if (this.chapterTime >= chapter.duration) {
        this.gotoChapter((this.chapterIndex + 1) % CHAPTERS.length);
      }
    }
    const progress = clamp01(this.chapterTime / chapter.duration);
    this.hud.setProgress(progress);

    this.applyChapterState(this.chapterIndex, progress);
    this.orbField.updateMatrices();
    this.stars.rotation.y = this.time * 0.004;

    this.controls.update(this.dt);
    this.composer.render();
  }
}

const app = new AtlasExplainerApp(document.getElementById('scene'));
app.boot().catch((err) => {
  const loading = document.getElementById('xp-loading');
  if (loading) loading.textContent = `explainer failed to load: ${err.message}`;
  console.error(err);
});
