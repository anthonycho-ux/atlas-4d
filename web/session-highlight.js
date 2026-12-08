// Atlas 4D Studio · shared citation highlight helper.
// One SessionHighlight per engine: a translucent tether line through the cited
// session positions plus a soft halo point on each. Engines own when it
// updates (their own filter/refresh paths feed positions in citation order).

import * as THREE from 'three';

function makeHaloTexture() {
  const c = document.createElement('canvas');
  c.width = 64; c.height = 64;
  const ctx = c.getContext('2d');
  const grad = ctx.createRadialGradient(32, 32, 0, 32, 32, 30);
  grad.addColorStop(0.0, 'rgba(255,255,255,0.0)');
  grad.addColorStop(0.55, 'rgba(255,255,255,0.10)');
  grad.addColorStop(0.78, 'rgba(255,255,255,0.85)');
  grad.addColorStop(1.0, 'rgba(255,255,255,0.0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export class SessionHighlight {
  constructor(scene, { maxPoints = 256 } = {}) {
    this.ids = new Set();
    this.accent = new THREE.Color('#ffd66b');
    this.white = new THREE.Color('#ffffff');
    this.capacity = maxPoints;

    this.geometry = new THREE.BufferGeometry();
    this.positionAttr = new THREE.BufferAttribute(new Float32Array(this.capacity * 3), 3);
    this.positionAttr.setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('position', this.positionAttr);
    this.geometry.setDrawRange(0, 0);

    // Authored references should stay legible behind dense sediment/orbs:
    // the guides render as subtle depth-independent overlays on top of the
    // scene rather than being occluded by it.
    this.line = new THREE.Line(this.geometry, new THREE.LineBasicMaterial({
      color: this.accent.clone().lerp(this.white, 0.18),
      transparent: true,
      opacity: 0.76,
      depthTest: false,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      toneMapped: false
    }));
    this.line.name = 'citation-tether';
    this.line.frustumCulled = false;
    this.line.visible = false;
    this.line.renderOrder = 100;

    this.points = new THREE.Points(this.geometry, new THREE.PointsMaterial({
      color: this.accent.clone().multiplyScalar(1.45),
      map: makeHaloTexture(),
      size: 2.8,
      sizeAttenuation: true,
      transparent: true,
      opacity: 0.9,
      depthTest: false,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      toneMapped: false
    }));
    this.points.name = 'citation-halos';
    this.points.frustumCulled = false;
    this.points.visible = false;
    this.points.renderOrder = 101;

    scene.add(this.line, this.points);
  }

  set(ids, accentHex) {
    this.ids = new Set((ids || []).map(String));
    if (accentHex) this.accent.set(accentHex);
    this.line.material.color.lerpColors(this.accent, this.white, 0.18);
    this.points.material.color.copy(this.accent).multiplyScalar(1.45);
  }

  clear() {
    this.ids.clear();
    this.update([]);
  }

  // positions: ordered array of THREE.Vector3 (or {x,y,z}) in citation order.
  update(positions) {
    const list = positions || [];
    if (list.length > this.capacity) {
      this.capacity = Math.max(list.length, this.capacity * 2);
      this.positionAttr = new THREE.BufferAttribute(new Float32Array(this.capacity * 3), 3);
      this.positionAttr.setUsage(THREE.DynamicDrawUsage);
      this.geometry.setAttribute('position', this.positionAttr);
    }
    const arr = this.positionAttr.array;
    for (let i = 0; i < list.length; i += 1) {
      arr[i * 3] = list[i].x;
      arr[i * 3 + 1] = list[i].y;
      arr[i * 3 + 2] = list[i].z;
    }
    this.geometry.setDrawRange(0, list.length);
    this.positionAttr.needsUpdate = true;
    this.line.visible = list.length > 1;
    this.points.visible = list.length > 0;
  }
}
