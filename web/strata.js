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
import { SessionHighlight } from './session-highlight.js';
import { MemoryField } from './memory-field.js';
import { QuestionMatcher } from './question-gravity.js';

CameraControls.install({ THREE });

// ---- inline addon equivalents -------------------------------------------
// The repo serves web/ as its own root and web/vendor/addons does not ship
// objects/Reflector.js or environments/RoomEnvironment.js. These inline
// equivalents mirror those three/addons APIs so the museum pass stays self-
// contained and the module loads without 404s.
class RoomEnvironment extends THREE.Scene {
  constructor() {
    super();
    this.name = 'RoomEnvironment';
    this.position.y = -3.5;
    const geometry = new THREE.BoxGeometry();
    geometry.deleteAttribute('uv');
    const roomMaterial = new THREE.MeshStandardMaterial({ side: THREE.BackSide });
    const boxMaterial = new THREE.MeshStandardMaterial();
    const mainLight = new THREE.PointLight(0xffffff, 900, 28, 2);
    mainLight.position.set(0.418, 16.199, 0.3);
    this.add(mainLight);
    const room = new THREE.Mesh(geometry, roomMaterial);
    room.position.set(-0.757, 13.219, 0.717);
    room.scale.set(31.713, 28.305, 28.591);
    this.add(room);

    const boxTransforms = [
      [-10.906, 2.009, 1.846, 0, -0.195, 0, 2.328, 7.905, 4.651],
      [-5.607, -0.754, -0.758, 0, 0.994, 0, 1.97, 1.534, 3.955],
      [6.167, 0.857, 7.803, 0, 0.561, 0, 3.927, 6.285, 3.687],
      [-2.017, 0.018, 6.124, 0, 0.333, 0, 2.002, 4.566, 2.064],
      [2.291, -0.756, -2.621, 0, -0.286, 0, 1.546, 1.552, 1.496],
      [-2.193, -0.369, -5.547, 0, 0.516, 0, 3.875, 3.487, 2.986]
    ];
    const boxes = new THREE.InstancedMesh(geometry, boxMaterial, boxTransforms.length);
    const transform = new THREE.Object3D();
    boxTransforms.forEach((t, i) => {
      transform.position.set(t[0], t[1], t[2]);
      transform.rotation.set(t[3], t[4], t[5]);
      transform.scale.set(t[6], t[7], t[8]);
      transform.updateMatrix();
      boxes.setMatrixAt(i, transform.matrix);
    });
    this.add(boxes);

    const areaMaterial = (intensity) => new THREE.MeshLambertMaterial({
      color: 0x000000, emissive: 0xffffff, emissiveIntensity: intensity
    });
    const areaLights = [
      [-16.116, 14.37, 8.208, 0.1, 2.428, 2.739, 50],
      [-16.109, 18.021, -8.207, 0.1, 2.425, 2.751, 50],
      [14.904, 12.198, -1.832, 0.15, 4.265, 6.331, 17],
      [-0.462, 8.89, 14.52, 4.38, 5.441, 0.088, 43],
      [3.235, 11.486, -12.541, 2.5, 2.0, 0.1, 20],
      [0.0, 20.0, 0.0, 1.0, 0.1, 1.0, 100]
    ];
    for (const l of areaLights) {
      const mesh = new THREE.Mesh(geometry, areaMaterial(l[6]));
      mesh.position.set(l[0], l[1], l[2]);
      mesh.scale.set(l[3], l[4], l[5]);
      this.add(mesh);
    }
  }

  dispose() {
    const resources = new Set();
    this.traverse((object) => {
      if (object.isMesh) {
        resources.add(object.geometry);
        resources.add(object.material);
      }
    });
    for (const resource of resources) resource.dispose();
  }
}

class Reflector extends THREE.Mesh {
  constructor(geometry, options = {}) {
    super(geometry);
    this.isReflector = true;
    this.type = 'Reflector';
    this.forceUpdate = false;
    this._reflectionCameras = new WeakMap();

    const scope = this;
    const color = options.color !== undefined ? new THREE.Color(options.color) : new THREE.Color(0x7f7f7f);
    const textureWidth = options.textureWidth || 512;
    const textureHeight = options.textureHeight || 512;
    const clipBias = options.clipBias || 0;
    const shader = options.shader || Reflector.ReflectorShader;
    const multisample = options.multisample !== undefined ? options.multisample : 4;

    const reflectorPlane = new THREE.Plane();
    const normal = new THREE.Vector3();
    const reflectorWorldPosition = new THREE.Vector3();
    const cameraWorldPosition = new THREE.Vector3();
    const rotationMatrix = new THREE.Matrix4();
    const lookAtPosition = new THREE.Vector3(0, 0, -1);
    const clipPlane = new THREE.Vector4();
    const view = new THREE.Vector3();
    const target = new THREE.Vector3();
    const q = new THREE.Vector4();
    const textureMatrix = new THREE.Matrix4();
    const renderTarget = new THREE.WebGLRenderTarget(textureWidth, textureHeight, {
      samples: multisample,
      type: THREE.HalfFloatType
    });

    const material = new THREE.ShaderMaterial({
      name: shader.name !== undefined ? shader.name : 'unspecified',
      uniforms: THREE.UniformsUtils.clone(shader.uniforms),
      fragmentShader: shader.fragmentShader,
      vertexShader: shader.vertexShader
    });
    material.uniforms.tDiffuse.value = renderTarget.texture;
    material.uniforms.color.value = color;
    material.uniforms.textureMatrix.value = textureMatrix;
    this.material = material;

    this.onBeforeRender = function (renderer, scene, camera) {
      const reflectionCamera = scope.getReflectionCamera(camera);
      reflectorWorldPosition.setFromMatrixPosition(scope.matrixWorld);
      cameraWorldPosition.setFromMatrixPosition(camera.matrixWorld);
      rotationMatrix.extractRotation(scope.matrixWorld);
      normal.set(0, 0, 1);
      normal.applyMatrix4(rotationMatrix);
      view.subVectors(reflectorWorldPosition, cameraWorldPosition);
      if (view.dot(normal) > 0 && scope.forceUpdate === false) return;
      view.reflect(normal).negate();
      view.add(reflectorWorldPosition);
      rotationMatrix.extractRotation(camera.matrixWorld);
      lookAtPosition.set(0, 0, -1);
      lookAtPosition.applyMatrix4(rotationMatrix);
      lookAtPosition.add(cameraWorldPosition);
      target.subVectors(reflectorWorldPosition, lookAtPosition);
      target.reflect(normal).negate();
      target.add(reflectorWorldPosition);
      reflectionCamera.position.copy(view);
      reflectionCamera.up.set(0, 1, 0);
      reflectionCamera.up.applyMatrix4(rotationMatrix);
      reflectionCamera.up.reflect(normal);
      reflectionCamera.lookAt(target);
      reflectionCamera.far = camera.far;
      reflectionCamera.updateMatrixWorld();
      reflectionCamera.projectionMatrix.copy(camera.projectionMatrix);
      reflectionCamera.projectionMatrix.elements[8] *= -1;
      reflectionCamera.projectionMatrix.elements[12] *= -1;
      textureMatrix.set(
        0.5, 0.0, 0.0, 0.5,
        0.0, 0.5, 0.0, 0.5,
        0.0, 0.0, 0.5, 0.5,
        0.0, 0.0, 0.0, 1.0
      );
      textureMatrix.multiply(reflectionCamera.projectionMatrix);
      textureMatrix.multiply(reflectionCamera.matrixWorldInverse);
      textureMatrix.multiply(scope.matrixWorld);
      reflectorPlane.setFromNormalAndCoplanarPoint(normal, reflectorWorldPosition);
      reflectorPlane.applyMatrix4(reflectionCamera.matrixWorldInverse);
      clipPlane.set(reflectorPlane.normal.x, reflectorPlane.normal.y, reflectorPlane.normal.z, reflectorPlane.constant);
      const projectionMatrix = reflectionCamera.projectionMatrix;
      if (reflectionCamera.isOrthographicCamera) {
        q.x = (Math.sign(clipPlane.x) + projectionMatrix.elements[8]) / projectionMatrix.elements[0];
        q.y = (Math.sign(clipPlane.y) + projectionMatrix.elements[9]) / projectionMatrix.elements[5];
        q.z = -camera.far;
        q.w = 1.0;
      } else {
        q.x = (Math.sign(clipPlane.x) + projectionMatrix.elements[8]) / projectionMatrix.elements[0];
        q.y = (Math.sign(clipPlane.y) + projectionMatrix.elements[9]) / projectionMatrix.elements[5];
        q.z = -1.0;
        q.w = (1.0 + projectionMatrix.elements[10]) / projectionMatrix.elements[14];
      }
      clipPlane.multiplyScalar(2.0 / clipPlane.dot(q));
      projectionMatrix.elements[2] = clipPlane.x;
      projectionMatrix.elements[6] = clipPlane.y;
      if (reflectionCamera.isOrthographicCamera) {
        projectionMatrix.elements[10] = clipPlane.z - clipBias;
        projectionMatrix.elements[14] = clipPlane.w - 1.0;
      } else {
        projectionMatrix.elements[10] = clipPlane.z + 1.0 - clipBias;
        projectionMatrix.elements[14] = clipPlane.w;
      }
      scope.visible = false;
      const currentRenderTarget = renderer.getRenderTarget();
      const currentXrEnabled = renderer.xr.enabled;
      const currentShadowAutoUpdate = renderer.shadowMap.autoUpdate;
      renderer.xr.enabled = false;
      renderer.shadowMap.autoUpdate = false;
      renderer.setRenderTarget(renderTarget);
      renderer.state.buffers.depth.setMask(true);
      if (renderer.autoClear === false) renderer.clear();
      renderer.render(scene, reflectionCamera);
      renderer.xr.enabled = currentXrEnabled;
      renderer.shadowMap.autoUpdate = currentShadowAutoUpdate;
      renderer.setRenderTarget(currentRenderTarget);
      const viewport = camera.viewport;
      if (viewport !== undefined) renderer.state.viewport(viewport);
      scope.visible = true;
      scope.forceUpdate = false;
    };

    this.getRenderTarget = () => renderTarget;
    this.dispose = () => {
      renderTarget.dispose();
      material.dispose();
    };
    this.getReflectionCamera = (camera) => {
      let reflectionCamera = this._reflectionCameras.get(camera);
      if (reflectionCamera === undefined) {
        reflectionCamera = camera.clone();
        // Dense memory marbles live on layer 1 and are deliberately absent
        // from the floor reflection pass; only structural museum geometry reflects.
        reflectionCamera.layers.disable(1);
        this._reflectionCameras.set(camera, reflectionCamera);
      }
      return reflectionCamera;
    };
  }
}

Reflector.ReflectorShader = {
  name: 'ReflectorShader',
  uniforms: {
    color: { value: null },
    tDiffuse: { value: null },
    textureMatrix: { value: null }
  },
  vertexShader: /* glsl */`
    uniform mat4 textureMatrix;
    varying vec4 vUv;
    void main() {
      vUv = textureMatrix * vec4(position, 1.0);
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }`,
  fragmentShader: /* glsl */`
    uniform vec3 color;
    uniform sampler2D tDiffuse;
    varying vec4 vUv;
    float blendOverlay(float base, float blend) {
      return (base < 0.5 ? (2.0 * base * blend) : (1.0 - 2.0 * (1.0 - base) * (1.0 - blend)));
    }
    vec3 blendOverlay(vec3 base, vec3 blend) {
      return vec3(blendOverlay(base.r, blend.r), blendOverlay(base.g, blend.g), blendOverlay(base.b, blend.b));
    }
    void main() {
      vec4 base = texture2DProj(tDiffuse, vUv);
      gl_FragColor = vec4(blendOverlay(base.rgb, color), 1.0);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
    }`
};

const OBSIDIAN_REFLECTOR_SHADER = {
  name: 'ObsidianReflectorShader',
  uniforms: {
    color: { value: null },
    tDiffuse: { value: null },
    textureMatrix: { value: null },
    uOpacity: { value: 0.5 },
    uRadius: { value: 47 }
  },
  vertexShader: /* glsl */`
    uniform mat4 textureMatrix;
    varying vec4 vUv;
    varying vec2 vLocal;
    void main() {
      vLocal = position.xy;
      vUv = textureMatrix * vec4(position, 1.0);
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }`,
  fragmentShader: /* glsl */`
    uniform vec3 color;
    uniform sampler2D tDiffuse;
    uniform float uOpacity;
    uniform float uRadius;
    varying vec4 vUv;
    varying vec2 vLocal;
    void main() {
      vec4 base = texture2DProj(tDiffuse, vUv);
      // Dark obsidian tint, normalized so the reflection stays legible but restrained.
      vec3 tint = color / max(max(color.r, color.g), max(color.b, 1e-4));
      vec3 refl = base.rgb * (0.18 + 0.42 * tint);
      float r = length(vLocal) / max(uRadius, 1e-4);
      float radial = 1.0 - smoothstep(0.12, 0.96, r);
      float alpha = clamp(uOpacity * radial, 0.0, 1.0);
      gl_FragColor = vec4(refl, alpha);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
    }`
};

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

// ---- analytic shader sources (zero raymarch loops, zero shadow maps) -----
const PEDESTAL_POOL_MAX = 16;
const AWAY_HALO_MAX = 5;

const SHADER_NOISE = `
  float hash21(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
  }
  float vnoise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
      mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
      u.y
    );
  }
  float fbm(vec2 p) {
    float v = 0.0, a = 0.5;
    for (int i = 0; i < 4; i++) {
      v += a * vnoise(p);
      p = p * 2.03 + vec2(1.7, 9.2);
      a *= 0.5;
    }
    return v;
  }
`;

const WALL_VERT = `
  varying vec2 vUv;
  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  void main() {
    vUv = uv;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    vWorldNormal = normalize(mat3(modelMatrix) * normal);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const WALL_FRAG = `
  uniform vec3 uColor;
  uniform float uGlow;
  uniform float uOpacity;
  uniform float uSeed;
  uniform float uTime;
  uniform float uSurfaceY;
  uniform float uFloorY;
  varying vec2 vUv;
  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  ${SHADER_NOISE}
  void main() {
    // Domain-warped FBM geological bands: fbm(p + fbm(p)).
    vec2 p = vec2(vUv.x * 14.0 + uSeed, vUv.y * 3.2 + uSeed * 0.7);
    float warp = fbm(p * 0.65 + vec2(uTime * 0.02, 0.0));
    float bands = fbm(p + vec2(warp * 1.8, warp * 0.9));
    float strata = sin(vUv.y * 14.0 + warp * 5.0) * 0.5 + 0.5;
    float geological = mix(bands, strata, 0.45);
    // Smooth twilight depth darkening from surface to floor.
    float depth = clamp((uSurfaceY - vWorldPos.y) / max(1.0, uSurfaceY - uFloorY), 0.0, 1.0);
    vec3 twilight = mix(vec3(1.0), vec3(0.44, 0.40, 0.46), smoothstep(0.0, 1.0, depth));
    // Smoked dark bronze-obsidian: mute wall/rim brightness ~60%.
    vec3 smoked = mix(uColor, vec3(0.12, 0.09, 0.07), 0.55) * 0.40;
    vec3 base = smoked * (0.42 + 0.58 * geological) * twilight;
    vec3 N = normalize(vWorldNormal);
    float up = clamp(N.y * 0.5 + 0.5, 0.0, 1.0);
    base += smoked * up * 0.08 * (1.0 - depth * 0.5);
    vec3 glow = smoked * (0.18 + 0.55 * uGlow) * (0.35 + 0.65 * geological) * twilight;
    vec3 col = base + glow;
    float alpha = uOpacity * (0.78 + 0.22 * geological) * 0.85;
    gl_FragColor = vec4(col, alpha);
  }
`;

const FLOOR_VERT = `
  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    vWorldNormal = normalize(mat3(modelMatrix) * normal);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const FLOOR_FRAG = `
  uniform vec3 uBaseColor;
  uniform float uF0;
  uniform vec4 uPedestals[${PEDESTAL_POOL_MAX}];
  uniform vec3 uHoverPos;
  uniform float uHoverActive;
  uniform vec4 uAwayPoints[${AWAY_HALO_MAX}];
  uniform float uAwayActive;
  uniform float uPoolBoost;
  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  void main() {
    vec3 N = normalize(vWorldNormal);
    vec3 V = normalize(cameraPosition - vWorldPos);
    float NdotV = clamp(dot(N, V), 0.0, 1.0);
    // Grazing Schlick Fresnel sheen.
    float fresnel = uF0 + (1.0 - uF0) * pow(1.0 - NdotV, 5.0);
    float r = length(vWorldPos.xz);
    vec3 base = uBaseColor * (0.85 + 0.15 * smoothstep(0.0, 46.0, r));
    // Closed-form SDF contact AO + warm emissive bounce pools around Core Memory pedestals.
    float ao = 1.0;
    vec3 bounce = vec3(0.0);
    for (int i = 0; i < ${PEDESTAL_POOL_MAX}; i++) {
      vec4 ped = uPedestals[i];
      float hd = max(length(vWorldPos.xz - ped.xz) - ped.w, 0.0);
      float vy = (vWorldPos.y - ped.y) * 0.045;
      float d = length(vec2(hd, vy));
      ao *= smoothstep(0.0, 0.95, d);
      bounce += vec3(1.0, 0.80, 0.42) * exp(-d * 1.15) * 0.48 * uPoolBoost;
    }
    vec3 col = base * mix(0.42, 1.0, ao);
    col += bounce;
    // Morning Focus Ring: warm golden SDF floor halos under "Since away" threads.
    if (uAwayActive > 0.001) {
      vec3 awayGlow = vec3(0.0);
      for (int i = 0; i < ${AWAY_HALO_MAX}; i++) {
        vec4 apt = uAwayPoints[i];
        if (apt.w < 0.5) continue;
        float ad = length(vWorldPos.xz - apt.xz);
        float pool = exp(-ad * 0.45) * 0.52;
        float haloRing = exp(-pow(ad - 2.6, 2.0) * 1.1) * 0.42;
        awayGlow += vec3(1.0, 0.80, 0.36) * (pool + haloRing);
      }
      col += awayGlow * uAwayActive;
    }
    // Dynamic warm amber SDF hover pool beneath the hovered marble/spire.
    float hoverDist = length(vWorldPos.xz - uHoverPos.xz);
    float hoverPool = exp(-hoverDist * 1.05) * 0.62 + smoothstep(3.6, 0.0, hoverDist) * 0.30;
    col += vec3(1.0, 0.72, 0.34) * hoverPool * uHoverActive;
    vec3 sheenColor = mix(vec3(0.45, 0.55, 0.78), vec3(1.0, 0.78, 0.45), 0.55);
    col += sheenColor * fresnel * (0.18 + 0.12 * smoothstep(0.0, 30.0, r));
    float ring = smoothstep(0.985, 1.0, sin(r * 2.2) * 0.5 + 0.5);
    col += vec3(0.05, 0.045, 0.04) * ring * 0.25;
    gl_FragColor = vec4(col, 1.0);
  }
`;

const SKY_VERT = `
  varying vec3 vDir;
  void main() {
    vDir = normalize(position);
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const SKY_FRAG = `
  varying vec3 vDir;
  void main() {
    float h = normalize(vDir).y * 0.5 + 0.5;
    // Values are linear because OutputPass applies the sRGB transform.
    vec3 horizon = vec3(0.022, 0.009, 0.007); // warm umber #291714
    vec3 zenith = vec3(0.007, 0.005, 0.014);  // deep plum-indigo #140f20
    float dusk = smoothstep(0.08, 0.62, h);
    vec3 col = mix(horizon, zenith, dusk);
    col += vec3(0.030, 0.010, 0.004) * pow(1.0 - abs(normalize(vDir).y), 5.0);
    gl_FragColor = vec4(col, 1.0);
  }
`;

const GROUND_VERT = `
  varying vec3 vWorldPos;
  varying vec2 vUv;
  void main() {
    vUv = uv;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const GROUND_FRAG = `
  varying vec3 vWorldPos;
  varying vec2 vUv;
  ${SHADER_NOISE}
  void main() {
    vec2 xz = vWorldPos.xz;
    float r = length(xz);
    // Plush umber-plum matte-satin earth with fine procedural grain.
    float grain = fbm(xz * 0.16) * 0.65 + fbm(xz * 0.72) * 0.35;
    // Linear-space earth tones (OutputPass converts to sRGB).
    vec3 center = vec3(0.024, 0.010, 0.006);   // #2b1912
    vec3 outer = vec3(0.017, 0.008, 0.012);    // #24161e
    vec3 col = mix(center, outer, smoothstep(18.0, 155.0, r));
    col *= 0.82 + grain * 0.30;
    // Candlelit golden spill spreading out from the chamber island.
    float spill = exp(-r * 0.035);
    col += vec3(1.0, 0.32, 0.07) * spill * 0.10;
    // Faint radial pathway lines, warm and broken like Headquarters island paths.
    float theta = atan(xz.y, xz.x);
    float path = pow(max(cos(theta * 7.0), 0.0), 24.0);
    path *= smoothstep(210.0, 54.0, r) * smoothstep(36.0, 52.0, r);
    col += vec3(0.45, 0.10, 0.018) * path * (0.10 + grain * 0.10);
    // Settle into plum dusk instead of a hard circular edge, then melt into
    // the same exponential twilight haze used by the rest of the scene.
    col = mix(col, vec3(0.010, 0.006, 0.014), smoothstep(145.0, 220.0, r) * 0.75);
    float fogDepth = length(cameraPosition - vWorldPos);
    float fogFactor = 1.0 - exp(-0.0085 * 0.0085 * fogDepth * fogDepth);
    col = mix(col, vec3(0.014, 0.007, 0.008), clamp(fogFactor, 0.0, 1.0));
    gl_FragColor = vec4(col, 1.0);
  }
`;

const MOTE_VERT = `
  attribute float aPhase;
  attribute float aSpeed;
  uniform float uTime;
  uniform float uPixelRatio;
  varying float vAlpha;
  void main() {
    vec3 p = position;
    float floorBase = ${'FLOOR_BASE_SENTINEL'};
    float rise = mod(p.y - floorBase + uTime * aSpeed + aPhase * 57.0, 58.0);
    p.y = floorBase + rise;
    vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mvPosition;
    gl_PointSize = uPixelRatio * (7.0 + aPhase * 5.0) * clamp(90.0 / max(1.0, -mvPosition.z), 0.35, 2.0);
    vAlpha = smoothstep(0.0, 7.0, rise) * smoothstep(58.0, 42.0, rise);
  }
`;

const MOTE_FRAG = `
  uniform vec3 uColor;
  uniform float uOpacity;
  varying float vAlpha;
  void main() {
    vec2 q = gl_PointCoord - 0.5;
    float d2 = dot(q, q) * 4.0;
    float radial = exp(-d2 * 5.5) * (1.0 - smoothstep(0.72, 1.0, sqrt(d2)));
    gl_FragColor = vec4(uColor, radial * uOpacity * vAlpha);
  }
`;

const SHAFT_VERT = `
  varying vec2 vUv;
  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  void main() {
    vUv = uv;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    vWorldNormal = normalize(mat3(modelMatrix) * normal);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const SHAFT_FRAG = `
  uniform vec3 uColor;
  uniform float uIntensity;
  uniform float uTime;
  varying vec2 vUv;
  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  void main() {
    vec3 N = normalize(vWorldNormal);
    vec3 V = normalize(cameraPosition - vWorldPos);
    float ndv = abs(dot(N, V));
    // Feathered beam: pow(ndv,4) edge fade + top/bottom UV fade, alpha <= 0.14.
    float edgeFade = pow(ndv, 4.0);
    float ends = smoothstep(0.0, 0.25, vUv.y) * smoothstep(1.0, 0.45, vUv.y);
    float dust = 0.86 + 0.14 * sin(vWorldPos.x * 0.45 + uTime * 0.25) * cos(vWorldPos.z * 0.40 - uTime * 0.20);
    float alpha = clamp(edgeFade * ends * dust * uIntensity, 0.0, 0.14);
    gl_FragColor = vec4(uColor, alpha);
  }
`;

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

// Engine seam: the unified studio boots Strata against a shared graph and a
// caller-owned container, and drives it through the returned handle.
//   { setActive, focus, reset, setAgents, bands, focusBand }
export async function bootStrata({ graph: providedGraph, container: providedContainer, active = true, onSelect = null, onDepth = null, onCollisionToggle = null, onHover = null } = {}) {
  let graph = providedGraph;
  if (!graph) {
    const res = await fetch('./local-graph.json', { cache: 'no-store' });
    if (!res.ok) throw new Error('local-graph.json not found — run: python3 extract_local.py');
    graph = await res.json();
  }
  const nodes = graph.nodes;
  const clusters = graph.clusters || [];
  const now = graph.generated_at || Math.max(...nodes.map((n) => n.end));

  // ---- time → depth -------------------------------------------------------
  let top = SURFACE_Y;
  for (const b of BANDS) { b.top = top; b.bottom = top - b.h; top = b.bottom; b.count = 0; }
  const FLOOR_Y = top;
  const FLOOR_CLEARANCE = FLOOR_Y + 1.5;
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
  const container = providedContainer || document.getElementById('scene');
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  // Vega iGPU budget: cap HiDPI fragments before bloom/postprocessing multiplies them.
  const maxPixelRatio = Math.min(devicePixelRatio || 1, 1.35);
  renderer.setPixelRatio(maxPixelRatio);
  renderer.setSize(innerWidth, innerHeight);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.95;
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#140f20');
  scene.fog = new THREE.FogExp2(0x1f1416, 0.0085);
  const shaderTime = { value: 0 };

  // Subtle image-based specular rim from a low-intensity PMREM room.
  const pmremGenerator = new THREE.PMREMGenerator(renderer);
  const roomEnvironment = new RoomEnvironment();
  const environmentRT = pmremGenerator.fromScene(roomEnvironment, 0.04);
  scene.environment = environmentRT.texture;
  scene.environmentIntensity = 0.25;
  roomEnvironment.dispose();
  pmremGenerator.dispose();

  const camera = new THREE.PerspectiveCamera(48, innerWidth / innerHeight, 0.1, 800);
  // Main camera renders memory marbles (layer 1); the reflector's virtual camera does not.
  camera.layers.enable(1);
  camera.position.set(Math.sin(CAM_THETA) * 92, 66, Math.cos(CAM_THETA) * 92);

  // Deep twilight sky dome: plum-indigo overhead melting to warm umber.
  const skySphere = new THREE.Mesh(
    new THREE.SphereGeometry(500, 32, 16),
    new THREE.ShaderMaterial({
      vertexShader: SKY_VERT,
      fragmentShader: SKY_FRAG,
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: false,
      fog: false
    })
  );
  skySphere.renderOrder = -10;
  scene.add(skySphere);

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
  controls.smoothTime = 0.35;               // heavier museum-like inertia
  controls.draggingSmoothTime = 0.18;       // weighted drag without lag
  controls.dampingFactor = 0.06;
  controls.minDistance = 1.2;
  controls.maxDistance = 260;
  controls.azimuthRotateSpeed = 0.5;
  controls.polarRotateSpeed = 0.5;
  controls.minPolarAngle = 0;
  controls.maxPolarAngle = Math.PI * 0.485; // never orbit beneath the floor plane

  // time-depth: vertical position ↔ time. The camera's altitude within the
  // crater is the dominant navigation axis. We expose a helper and keep the
  // boundary tight to the vault.
  controls.boundaryEnclosesCamera = true;
  // X/Z reaches past the survey orbit (r=92) so the survey framing is the
  // designed one instead of a boundary-clamped fallback.
  controls.setBoundary(new THREE.Box3(
    new THREE.Vector3(-96, FLOOR_CLEARANCE, -96),
    new THREE.Vector3(96, SURFACE_Y + DOME_H + 4, 96)
  ));

  // starting survey view: orbiting the whole crater from above-surface
  controls.setLookAt(
    Math.sin(CAM_THETA) * 92, 62, Math.cos(CAM_THETA) * 92,
    0, 18, 0,
    false
  );

  const _floorTarget = new THREE.Vector3();
  function enforceFloorClearance() {
    controls.getTarget(_floorTarget, false);
    const targetBelow = _floorTarget.y < FLOOR_CLEARANCE;
    const cameraBelow = camera.position.y < FLOOR_CLEARANCE;
    if (!targetBelow && !cameraBelow) return;
    controls.setLookAt(
      camera.position.x,
      Math.max(camera.position.y, FLOOR_CLEARANCE),
      camera.position.z,
      _floorTarget.x,
      Math.max(_floorTarget.y, FLOOR_CLEARANCE),
      _floorTarget.z,
      false
    );
  }

  // The studio reports depth through the onDepth callback; the legacy
  // crosshair/fps-hint/depth-readout DOM no longer exists (strata.html is a
  // redirect shim).

  function depthBandIndex(y) {
    for (let i = 0; i < BANDS.length; i += 1) if (y <= BANDS[i].top && y > BANDS[i].bottom) return i;
    if (y > SURFACE_Y) return -1;
    return BANDS.length - 1;
  }
  let lastDepthIndex = -2;
  function updateDepthReadout() {
    const y = camera.position.y;
    const i = y > SURFACE_Y + 0.5 ? -1 : depthBandIndex(y);
    if (i !== lastDepthIndex) {
      lastDepthIndex = i;
      if (onDepth) {
        onDepth({ index: i, label: i === -1 ? 'the present' : BANDS[i].label });
      }
    }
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
  const riverLight = new THREE.PointLight('#ffb84d', 1050, 140, 1.6);
  riverLight.position.set(0, SURFACE_Y + 8, 0);
  scene.add(riverLight);
  const rim = new THREE.DirectionalLight('#7f9cff', 0.5);
  rim.position.set(-60, 80, -40);
  scene.add(rim);

  // ---- the strata walls: curved frosted memory racks (cutaway facing camera) ----
  const thetaStart = CAM_THETA + WEDGE / 2;
  const thetaLength = Math.PI * 2 - WEDGE;
  BANDS.forEach((b, i) => {
    const glow = ageFactor(i);
    const color = new THREE.Color(b.hex);
    const wall = new THREE.Mesh(
      new THREE.CylinderGeometry(R, R * 1.008, b.h - 0.16, 128, 6, true, thetaStart, thetaLength),
      new THREE.ShaderMaterial({
        uniforms: {
          uColor: { value: color.clone() },
          uGlow: { value: glow },
          uOpacity: { value: 0.20 + glow * 0.14 },
          uSeed: { value: i * 13.7 },
          uTime: shaderTime,
          uSurfaceY: { value: SURFACE_Y },
          uFloorY: { value: FLOOR_Y }
        },
        vertexShader: WALL_VERT,
        fragmentShader: WALL_FRAG,
        transparent: true,
        side: THREE.DoubleSide,
        depthWrite: false
      })
    );
    wall.position.y = b.top - b.h / 2;
    scene.add(wall);

    // Subtle recessed ledge at the top of each rack tier.
    const ledge = new THREE.Mesh(
      new THREE.RingGeometry(R - 0.55, R + 0.15, 128, 1, thetaStart, thetaLength),
      new THREE.MeshStandardMaterial({
        color: '#18130f',
        emissive: color.clone().multiplyScalar(0.45),
        emissiveIntensity: 0.025 + glow * 0.035,
        roughness: 0.62,
        metalness: 0.2,
        transparent: true,
        opacity: 0.46,
        side: THREE.DoubleSide
      })
    );
    ledge.rotation.x = -Math.PI / 2;
    ledge.position.y = b.top - 0.05;
    scene.add(ledge);

    // Warm shadow seam between weeks (zero blown-out white glare).
    const shadowSeam = new THREE.Mesh(
      new THREE.CylinderGeometry(R + 0.04, R + 0.04, 0.14, 128, 1, true, thetaStart, thetaLength),
      new THREE.MeshStandardMaterial({
        color: '#0d0906',
        emissive: '#1a0e06',
        emissiveIntensity: 0.06,
        roughness: 0.72,
        transparent: true,
        opacity: 0.64,
        side: THREE.DoubleSide
      })
    );
    shadowSeam.position.y = b.top;
    scene.add(shadowSeam);

    // Soft amber rim line along the bedding plane.
    const pts = [];
    for (let k = 0; k <= 128; k += 1) {
      const th = thetaStart + (k / 128) * thetaLength;
      pts.push(new THREE.Vector3(Math.sin(th) * (R - 0.52), b.top - 0.04, Math.cos(th) * (R - 0.52)));
    }
    const seam = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(pts),
      new THREE.LineBasicMaterial({ color: color.clone().multiplyScalar((0.45 + glow * 0.45) * 0.42), transparent: true, opacity: 0.22 })
    );
    scene.add(seam);

    // Faint horizontal sediment plane through the interior.
    const plane = new THREE.Mesh(
      new THREE.CircleGeometry(R - 0.6, 96, thetaStart, thetaLength),
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.007 + glow * 0.010, side: THREE.DoubleSide, depthWrite: false })
    );
    plane.rotation.x = -Math.PI / 2;
    plane.rotation.z = 0;
    plane.position.y = b.top - 0.02;
    scene.add(plane);

    // Layer label on the cut face.
    const lab = textSprite(b.label, `#${color.clone().lerp(new THREE.Color('#ffffff'), 0.35).getHexString()}`, 0.52 + glow * 0.2);
    lab.material.opacity = 0.55;
    const th = thetaStart - 0.05;
    lab.position.set(Math.sin(th) * (R - 3), b.top - b.h / 2, Math.cos(th) * (R - 3));
    scene.add(lab);
  });

  const pedestalPools = [];
  const hoverFloorPos = new THREE.Vector3(0, FLOOR_Y, 0);
  let hoverFloorTarget = 0;
  let hoverFloorActive = 0;
  let awayFloorTarget = 0;
  let awayFloorActive = 0;
  let poolBoostActive = 0.85;
  let perspectiveMode = 'survey';
  let awayFocusIds = [];
  const floor = new THREE.Mesh(
    new THREE.CircleGeometry(R * 1.02, 96),
    new THREE.ShaderMaterial({
      uniforms: {
        uBaseColor: { value: new THREE.Color('#24161e') },
        uF0: { value: 0.035 },
        uPedestals: {
          value: Array.from({ length: PEDESTAL_POOL_MAX }, () => new THREE.Vector4(9999, 0, 9999, 0.001))
        },
        uHoverPos: { value: new THREE.Vector3(0, FLOOR_Y, 0) },
        uHoverActive: { value: 0 },
        uAwayPoints: {
          value: Array.from({ length: AWAY_HALO_MAX }, () => new THREE.Vector4(0, 0, 0, 0))
        },
        uAwayActive: { value: 0 },
        uPoolBoost: { value: 0.85 }
      },
      vertexShader: FLOOR_VERT,
      fragmentShader: FLOOR_FRAG
    })
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = FLOOR_Y;
  scene.add(floor);

  // Subtle Morning Focus Ring floor halos + gossamer drop-filaments (layer 1
  // so the planar reflector stays free of clutter).
  const awayHaloGroup = new THREE.Group();
  awayHaloGroup.name = 'morning-focus-ring';
  awayHaloGroup.visible = false;
  awayHaloGroup.layers.set(1);
  scene.add(awayHaloGroup);
  const awayRingGeo = new THREE.RingGeometry(1.15, 2.55, 48);
  const awayRingEntries = [];
  for (let i = 0; i < AWAY_HALO_MAX; i += 1) {
    const ringMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color('#ffd66b'),
      transparent: true,
      opacity: 0,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false
    });
    const ring = new THREE.Mesh(awayRingGeo, ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = FLOOR_Y + 0.06;
    ring.layers.set(1);
    ring.visible = false;

    const lineGeo = new THREE.BufferGeometry();
    const linePos = new Float32Array(6);
    lineGeo.setAttribute('position', new THREE.BufferAttribute(linePos, 3));
    const lineMat = new THREE.LineBasicMaterial({
      color: new THREE.Color('#ffd66b'),
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false
    });
    const line = new THREE.Line(lineGeo, lineMat);
    line.layers.set(1);
    line.visible = false;

    awayHaloGroup.add(ring, line);
    awayRingEntries.push({ ring, ringMat, line, lineGeo, linePos, lineMat, active: false });
  }

  function updateHoverFloor(dt) {
    const rate = 1 - Math.exp(-Math.max(0, dt) * 12);
    hoverFloorActive += (hoverFloorTarget - hoverFloorActive) * rate;
    if (hoverFloorTarget === 0 && hoverFloorActive < 0.001) hoverFloorActive = 0;
    floor.material.uniforms.uHoverPos.value.copy(hoverFloorPos);
    floor.material.uniforms.uHoverActive.value = hoverFloorActive;
  }

  function updateAwayFloor(dt, t = 0) {
    const rate = 1 - Math.exp(-Math.max(0, dt) * 8);
    awayFloorActive += (awayFloorTarget - awayFloorActive) * rate;
    if (awayFloorTarget === 0 && awayFloorActive < 0.001) awayFloorActive = 0;
    const midTarget = (perspectiveMode === 'inside' || camera.position.y < SURFACE_Y + 6) ? 1.35 : 0.85;
    poolBoostActive += (midTarget - poolBoostActive) * rate;
    floor.material.uniforms.uAwayActive.value = awayFloorActive;
    floor.material.uniforms.uPoolBoost.value = poolBoostActive;

    const visible = awayFloorActive > 0.002;
    awayHaloGroup.visible = visible;
    if (!visible) return;
    for (let i = 0; i < awayRingEntries.length; i += 1) {
      const entry = awayRingEntries[i];
      entry.ring.visible = entry.active;
      entry.line.visible = entry.active;
      if (!entry.active) continue;
      const breathe = 1 + 0.06 * Math.sin(t * 1.4 + i * 1.1);
      entry.ring.scale.setScalar(breathe);
      entry.ringMat.opacity = (0.28 + 0.06 * Math.sin(t * 1.4 + i * 1.1)) * awayFloorActive;
      entry.lineMat.opacity = 0.16 * awayFloorActive;
    }
  }

  // 0.25x-resolution planar reflector disk over the honey-plum floor, with a
  // subtle radial opacity fade so reflections dissolve into the warm ground.
  const reflector = new Reflector(new THREE.CircleGeometry(R * 1.02, 96), {
    clipBias: 0.003,
    textureWidth: Math.max(1, Math.floor(innerWidth * 0.25)),
    textureHeight: Math.max(1, Math.floor(innerHeight * 0.25)),
    color: 0x28181b,
    multisample: 0,
    shader: OBSIDIAN_REFLECTOR_SHADER
  });
  reflector.material.uniforms.uOpacity.value = 0.34;
  reflector.material.uniforms.uRadius.value = R * 1.02;
  reflector.material.transparent = true;
  reflector.material.depthWrite = false;
  reflector.rotation.x = -Math.PI / 2;
  reflector.position.y = FLOOR_Y + 0.02;
  reflector.renderOrder = 1;
  scene.add(reflector);

  // ---- warm earth island + distant horizon silhouettes --------------------
  const ground = new THREE.Mesh(
    new THREE.CircleGeometry(220, 128),
    new THREE.ShaderMaterial({
      vertexShader: GROUND_VERT,
      fragmentShader: GROUND_FRAG,
      depthWrite: true
    })
  );
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = FLOOR_Y - 0.16;
  scene.add(ground);

  // Low, fog-softened curved shelf/ridge silhouettes seated on the far ground.
  const ridgeSpecs = [
    { theta: 2.15, radius: 78, height: 5.2, length: 1.45, color: '#2c1a22', opacity: 0.25 },
    { theta: 3.05, radius: 96, height: 7.5, length: 1.25, color: '#251826', opacity: 0.22 },
    { theta: 4.15, radius: 118, height: 6.3, length: 1.55, color: '#30202a', opacity: 0.20 },
    { theta: 5.35, radius: 138, height: 8.4, length: 1.65, color: '#211722', opacity: 0.18 }
  ];
  for (const spec of ridgeSpecs) {
    const ridge = new THREE.Mesh(
      new THREE.CylinderGeometry(spec.radius, spec.radius * 1.012, spec.height, 96, 1, true, spec.theta, spec.length),
      new THREE.MeshBasicMaterial({
        color: spec.color,
        transparent: true,
        opacity: spec.opacity,
        side: THREE.DoubleSide,
        depthWrite: false,
        fog: true
      })
    );
    ridge.position.y = FLOOR_Y - 0.15 + spec.height * 0.5;
    scene.add(ridge);
  }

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

  // ---- sessions: MemoryField (3 InstancedMeshes: Marble, Crystal, Cube) ----
  const k = 0.95;
  let colorMode = 'value';
  const memoryField = new MemoryField(scene, nodes, {
    now,
    bands: BANDS,
    bandIndex,
    yForTime,
    ageFactor,
    agentHex: AGENT_HEX,
    radius: R,
    hash01,
    colorMode,
    clusters
  });
  // Keep the dense instanced marble field out of the planar reflection pass.
  // Main camera has layer 1 enabled; the reflector virtual camera leaves it disabled.
  for (const bucket of memoryField.buckets) bucket.mesh.layers.set(1);
  const pos = memoryField.positions;
  const sessionHighlight = new SessionHighlight(scene);
  const collisionHighlight = new SessionHighlight(scene, { maxPoints: 64 });
  collisionHighlight.set([], '#7ceeff');
  let collisionIds = [];

  // ---- the river of now ---------------------------------------------------
  const river = new THREE.Mesh(
    new THREE.TorusGeometry(R - 1.2, 0.55, 12, 220),
    new THREE.MeshBasicMaterial({ color: new THREE.Color('#ffc65c'), toneMapped: false })
  );
  river.material.color.setRGB(0.18, 0.09, 0.02);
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
    color: new THREE.Color('#ffe7a8').multiplyScalar(0.95), size: 0.45, transparent: true, opacity: 0.55,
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

  // ---- idea spires: tapered translucent Core Memory Pedestals ----------
  const byCluster = new Map();
  const clusterEndTimes = new Map();
  nodes.forEach((n) => {
    if (n.cluster_id === undefined) return;
    if (!byCluster.has(n.cluster_id)) {
      byCluster.set(n.cluster_id, []);
      clusterEndTimes.set(n.cluster_id, []);
    }
    byCluster.get(n.cluster_id).push(n.start);
    clusterEndTimes.get(n.cluster_id).push(n.end || n.start);
  });
  function computeLifecycle(starts, ends, fallbackStart, fallbackEnd) {
    const minStart = starts && starts.length ? Math.min(...starts) : Number(fallbackStart || now);
    const maxEnd = ends && ends.length ? Math.max(...ends) : Number(fallbackEnd || minStart);
    const activeDays = Math.max(0, (now - maxEnd) / 86400);
    const spanDays = Math.max(0, (maxEnd - minStart) / 86400);
    if (activeDays <= 7) return spanDays < 21 ? 'Emerging' : 'Peaking';
    if (activeDays <= 30) return 'Cooling';
    return 'Dormant';
  }
  const spireMeshes = [];
  const pedestalMat = new THREE.MeshStandardMaterial({
    color: '#f0bd68', emissive: '#d98f2e', emissiveIntensity: 0.95,
    roughness: 0.24, metalness: 0.18, transparent: true, opacity: 0.44,
    depthWrite: false, flatShading: true
  });
  const innerCoreMat = new THREE.MeshStandardMaterial({
    color: '#ffd98a', emissive: '#ffb347', emissiveIntensity: 1.35,
    roughness: 0.3, transparent: true, opacity: 0.56, depthWrite: false
  });
  const baseRingMat = new THREE.MeshStandardMaterial({
    color: '#3a2814', emissive: '#8f5d22', emissiveIntensity: 0.26,
    roughness: 0.5, metalness: 0.3, transparent: true, opacity: 0.55
  });
  const clusterTargets = new Map();
  const clusterLabels = [];
  clusters.forEach((c) => {
    const clusterKey = String(c.id);
    const id = Number(clusterKey.replace(/^idea:/, ''));
    const ts = (byCluster.get(id) || []).sort((a, b) => a - b);
    const ends = clusterEndTimes.get(id) || [];
    const lifecycle = computeLifecycle(ts, ends, c.start, c.end);
    let x = (Number.isFinite(c.x) ? c.x : 0) * k;
    let z = (Number.isFinite(c.z) ? c.z : 0) * k;
    const r = Math.hypot(x, z); const maxR = R - 6;
    if (r > maxR) { x *= maxR / r; z *= maxR / r; }
    if (ts.length < 3) {
      const y = yForTime(Number(c.end || c.start || now));
      clusterTargets.set(clusterKey, {
        cluster: c,
        target: new THREE.Vector3(x, y, z),
        height: 2.5,
        count: Number(c.count || 0),
        lifecycle,
        userData: null
      });
      return;
    }
    const p10 = ts[Math.floor(ts.length * 0.1)];
    const p95 = ts[Math.min(ts.length - 1, Math.floor(ts.length * 0.95))];
    const yTop = yForTime(p95) + 2.2;
    const yBot = yForTime(p10);
    const h = Math.max(2.5, yTop - yBot);
    const rad = 0.5 + Math.sqrt(ts.length) * 0.045;
    const target = new THREE.Vector3(x, yBot + h + rad * 1.1, z);
    const targetInfo = {
      cluster: c,
      target,
      height: h + rad * 2.0,
      count: ts.length,
      lifecycle,
      userData: null
    };
    clusterTargets.set(clusterKey, targetInfo);
    const g = new THREE.Group();
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(rad * 0.55, rad * 1.15, h, 8), pedestalMat);
    shaft.position.y = yBot + h / 2;
    const tip = new THREE.Mesh(new THREE.ConeGeometry(rad * 0.55, rad * 2.0, 8), pedestalMat);
    tip.position.y = yBot + h + rad;
    const core = new THREE.Mesh(
      new THREE.CylinderGeometry(rad * 0.12, rad * 0.28, h * 0.92, 8),
      innerCoreMat
    );
    core.position.y = yBot + h * 0.48;
    const baseRing = new THREE.Mesh(
      new THREE.CylinderGeometry(rad * 1.35, rad * 1.5, 0.28, 8),
      baseRingMat
    );
    baseRing.position.y = yBot + 0.14;
    g.add(shaft, tip, core, baseRing);
    g.position.set(x, 0, z);
    g.userData = { cluster: c, count: ts.length, from: p10, to: p95, target, lifecycle };
    targetInfo.userData = g.userData;
    scene.add(g);
    pedestalPools.push({ x, y: yBot, z, rad: rad * 1.5, count: ts.length });
    spireMeshes.push(shaft, tip);
    shaft.userData = tip.userData = g.userData;
    const lab = textSprite(c.label, '#ffe6b0', 0.72);
    lab.position.set(x, yBot + h + rad * 2.0 + 1.4, z);
    lab.visible = false;
    scene.add(lab);
    clusterLabels.push({ sprite: lab, target, key: clusterKey });
  });

  // Feed the largest Core Memory pedestals into the floor's closed-form SDF pools.
  pedestalPools.sort((a, b) => b.count - a.count);
  const pedUniform = floor.material.uniforms.uPedestals.value;
  const pedCount = Math.min(PEDESTAL_POOL_MAX, pedestalPools.length);
  for (let i = 0; i < pedCount; i += 1) {
    const p = pedestalPools[i];
    pedUniform[i].set(p.x, p.y, p.z, p.rad);
  }

  // ---- Feynman "Twelve Favorite Problems": center/inner-ring Question Spires ----
  const questionMatcher = new QuestionMatcher();
  const questionClusterMap = new Map();
  for (const c of clusters) {
    if (!c || c.id === undefined || c.id === null) continue;
    const key = String(c.id);
    questionClusterMap.set(key, c);
    questionClusterMap.set(key.replace(/^idea:/, ''), c);
    if (!key.startsWith('idea:')) questionClusterMap.set(`idea:${key}`, c);
  }

  function makeQuestionHaloTexture() {
    const c = document.createElement('canvas');
    c.width = 128;
    c.height = 128;
    const ctx = c.getContext('2d');
    const grad = ctx.createRadialGradient(64, 64, 0, 64, 64, 62);
    grad.addColorStop(0.0, 'rgba(255, 248, 224, 0.95)');
    grad.addColorStop(0.28, 'rgba(255, 222, 138, 0.58)');
    grad.addColorStop(0.62, 'rgba(245, 184, 92, 0.18)');
    grad.addColorStop(1.0, 'rgba(245, 184, 92, 0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 128, 128);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  const questionSpireGroup = new THREE.Group();
  questionSpireGroup.name = 'standing-question-spires';
  scene.add(questionSpireGroup);

  const questionHaloTex = makeQuestionHaloTexture();
  const questionShaftMat = new THREE.MeshStandardMaterial({
    color: '#f9e3b2',
    emissive: '#e5a443',
    emissiveIntensity: 0.72,
    roughness: 0.2,
    metalness: 0.22,
    transparent: true,
    opacity: 0.50,
    depthWrite: false,
    flatShading: true
  });
  const questionCoreMat = new THREE.MeshStandardMaterial({
    color: '#fff4d4',
    emissive: '#ffd573',
    emissiveIntensity: 1.25,
    roughness: 0.25,
    transparent: true,
    opacity: 0.74,
    depthWrite: false
  });
  const questionBaseMat = new THREE.MeshStandardMaterial({
    color: '#3c3022',
    emissive: '#a67b3a',
    emissiveIntensity: 0.34,
    roughness: 0.44,
    metalness: 0.35,
    transparent: true,
    opacity: 0.72
  });
  const questionBaseGeo = new THREE.CylinderGeometry(0.88, 1.08, 0.28, 8);
  const questionCrownGeo = new THREE.OctahedronGeometry(0.68, 0);

  const MAX_QUESTION_THREADS = 128;
  const MAX_THREADS_PER_SPIRE = 9;
  const questionThreadPos = new Float32Array(MAX_QUESTION_THREADS * 6);
  const questionThreadCol = new Float32Array(MAX_QUESTION_THREADS * 6);
  const questionThreadGeo = new THREE.BufferGeometry();
  const questionThreadPosAttr = new THREE.BufferAttribute(questionThreadPos, 3);
  const questionThreadColAttr = new THREE.BufferAttribute(questionThreadCol, 3);
  questionThreadPosAttr.setUsage(THREE.DynamicDrawUsage);
  questionThreadColAttr.setUsage(THREE.DynamicDrawUsage);
  questionThreadGeo.setAttribute('position', questionThreadPosAttr);
  questionThreadGeo.setAttribute('color', questionThreadColAttr);
  questionThreadGeo.setDrawRange(0, 0);
  const questionThreadMat = new THREE.LineBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity: 0.52,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    toneMapped: false
  });
  const questionThreads = new THREE.LineSegments(questionThreadGeo, questionThreadMat);
  questionThreads.name = 'standing-question-threads';
  questionThreads.layers.set(1);
  questionThreads.frustumCulled = false;
  questionThreads.renderOrder = 48;
  scene.add(questionThreads);

  let standingQuestions = [];
  const questionSpireEntries = [];
  const questionSpireTargets = new Map();
  const questionPickMeshes = [];
  const questionLabels = [];
  const knownLiveQuestionPairs = new Set();
  let lastQuestionMatches = { byQuestion: new Map(), byNode: new Map() };
  let activeQuestionThreadCount = 0;

  function clearQuestionSpires() {
    for (const entry of questionSpireEntries) {
      entry.shaftGeo.dispose();
      entry.coreGeo.dispose();
      entry.crownMat.dispose();
      entry.haloMat.dispose();
      entry.label.material.map.dispose();
      entry.label.material.dispose();
      questionSpireGroup.remove(entry.group, entry.label);
    }
    questionSpireEntries.length = 0;
    questionSpireTargets.clear();
    questionPickMeshes.length = 0;
    questionLabels.length = 0;
  }

  function animateQuestionSpires(t, dt) {
    for (const entry of questionSpireEntries) {
      if (entry.pulse > 0) {
        entry.pulse = Math.max(0, entry.pulse - Math.max(0, dt) * 0.55);
      }
      const p = entry.pulse;
      const idle = 1 + 0.045 * Math.sin(t * 1.7 + entry.index * 0.9);
      const isSelected = selectedKind === 'question' && selectedId === entry.id;
      const selectBoost = isSelected ? 0.25 : 0;
      entry.crown.rotation.y = t * 0.28 + entry.index * 0.6;
      entry.crown.position.y = entry.crownBaseY + Math.sin(t * 1.6 + entry.index) * 0.14;
      entry.crown.scale.setScalar(1 + p * 0.45 + selectBoost * 0.6);
      entry.crownMat.emissiveIntensity = 1.15 + p * 2.25 + selectBoost * 1.4;
      entry.halo.position.y = entry.crown.position.y;
      entry.halo.scale.setScalar(3.6 * idle * (1 + p * 0.95 + selectBoost));
      entry.haloMat.opacity = Math.min(0.95, 0.42 + p * 0.48 + selectBoost * 0.6);
    }
  }

  function rebuildQuestionThreads({ triggerPulse = true } = {}) {
    const combined = [];
    const seen = new Set();
    for (const raw of latestDeltaSessions) {
      if (!raw || raw.id === undefined || raw.id === null) continue;
      const sid = String(raw.id);
      if (seen.has(sid) || !agentEnabled(raw.agent)) continue;
      seen.add(sid);
      combined.push(raw);
    }
    for (const node of nodes) {
      if (!node || node.id === undefined || node.id === null) continue;
      const sid = String(node.id);
      if (seen.has(sid) || !agentEnabled(node.agent)) continue;
      seen.add(sid);
      combined.push(node);
    }

    lastQuestionMatches = questionMatcher.match(standingQuestions, combined, questionClusterMap);

    const activeLivePairs = new Set();
    const deltaMap = new Map();
    for (const item of latestDeltaSessions) {
      if (item && item.id !== undefined && item.id !== null) deltaMap.set(String(item.id), item);
    }

    let seg = 0;
    const focusQ = selectedKind === 'question' ? selectedId : null;
    const cLiveStart = new THREE.Color('#8affc9');
    const cLiveEnd = new THREE.Color('#fff0a8');
    const cArcStart = new THREE.Color('#e39c3e');
    const cArcEnd = new THREE.Color('#ffe49c');

    for (const entry of questionSpireEntries) {
      const matches = lastQuestionMatches.byQuestion.get(entry.id) || [];
      const dim = focusQ && focusQ !== entry.id ? 0.22 : 1.0;

      // Track live/delta collisions for crown pulse
      for (const m of matches) {
        const deltaRec = deltaMap.get(m.id);
        const isDelta = Boolean(deltaRec && (deltaRec.live || !memoryField.getNodeTarget(m.id)));
        if (!isDelta) continue;
        const pairKey = `${m.id}=>${entry.id}`;
        activeLivePairs.add(pairKey);
        if (triggerPulse && !knownLiveQuestionPairs.has(pairKey)) {
          entry.pulse = 1.0;
        }
      }

      const picked = [];
      let archiveCount = 0;
      for (const m of matches) {
        if (m.isLive || deltaMap.has(m.id)) {
          picked.push(m);
        } else if (archiveCount < MAX_THREADS_PER_SPIRE) {
          picked.push(m);
          archiveCount += 1;
        }
      }

      for (const m of picked) {
        if (seg >= MAX_QUESTION_THREADS) break;
        const hit = resolveSessionTarget(m.id);
        if (!hit || !hit.position) continue;
        const p = hit.position;
        const qPos = entry.target;
        const base = seg * 6;
        questionThreadPos[base] = p.x;
        questionThreadPos[base + 1] = p.y;
        questionThreadPos[base + 2] = p.z;
        questionThreadPos[base + 3] = qPos.x;
        questionThreadPos[base + 4] = qPos.y;
        questionThreadPos[base + 5] = qPos.z;

        const isDelta = Boolean(m.isLive || deltaMap.has(m.id));
        const colA = isDelta ? cLiveStart : cArcStart;
        const colB = isDelta ? cLiveEnd : cArcEnd;
        const boost = isDelta ? 1.15 : (focusQ === entry.id ? 1.1 : 0.72 * dim);
        questionThreadCol[base] = colA.r * boost;
        questionThreadCol[base + 1] = colA.g * boost;
        questionThreadCol[base + 2] = colA.b * boost;
        questionThreadCol[base + 3] = colB.r * boost;
        questionThreadCol[base + 4] = colB.g * boost;
        questionThreadCol[base + 5] = colB.b * boost;
        seg += 1;
      }
    }

    knownLiveQuestionPairs.clear();
    for (const pairKey of activeLivePairs) knownLiveQuestionPairs.add(pairKey);

    activeThreadCountUpdate(seg);
  }

  function activeThreadCountUpdate(seg) {
    activeQuestionThreadCount = seg;
    questionThreadGeo.setDrawRange(0, seg * 2);
    questionThreadPosAttr.needsUpdate = true;
    questionThreadColAttr.needsUpdate = true;
    questionThreads.visible = seg > 0;
    if (window.atlasStrata) {
      window.atlasStrata.questionSpires = questionSpireEntries.length;
      window.atlasStrata.questionThreads = activeQuestionThreadCount;
    }
  }

  function buildQuestionSpires(questions) {
    clearQuestionSpires();
    standingQuestions = Array.isArray(questions) ? questions.slice(0, 12) : [];
    const count = standingQuestions.length;
    if (!count) {
      rebuildQuestionThreads({ triggerPulse: false });
      return;
    }

    const ringRadius = count === 1 ? 0 : Math.min(9.0, 5.2 + count * 0.28);
    const angle0 = CAM_THETA + 0.25;

    standingQuestions.forEach((q, idx) => {
      if (!q || !q.id || !q.question) return;
      const qid = String(q.id);
      const angle = angle0 + (idx / Math.max(1, count)) * Math.PI * 2;
      const x = count === 1 ? 0 : Math.sin(angle) * ringRadius;
      const z = count === 1 ? 0 : Math.cos(angle) * ringRadius;
      const h = 20.5 + (idx % 3) * 1.8;
      const yBot = FLOOR_Y;
      const crownBaseY = yBot + h + 0.95;
      const target = new THREE.Vector3(x, crownBaseY, z);

      const group = new THREE.Group();
      group.position.set(x, 0, z);

      const baseRing = new THREE.Mesh(questionBaseGeo, questionBaseMat);
      baseRing.position.y = yBot + 0.14;

      const shaftGeo = new THREE.CylinderGeometry(0.26, 0.64, h, 8);
      const shaft = new THREE.Mesh(shaftGeo, questionShaftMat);
      shaft.position.y = yBot + h / 2;

      const coreGeo = new THREE.CylinderGeometry(0.07, 0.16, h * 0.94, 8);
      const core = new THREE.Mesh(coreGeo, questionCoreMat);
      core.position.y = yBot + h * 0.48;

      const crownMat = new THREE.MeshStandardMaterial({
        color: '#fff4d6',
        emissive: '#ffcf6e',
        emissiveIntensity: 1.15,
        roughness: 0.18,
        metalness: 0.2,
        toneMapped: false
      });
      const crown = new THREE.Mesh(questionCrownGeo, crownMat);
      crown.position.y = crownBaseY;

      const haloMat = new THREE.SpriteMaterial({
        map: questionHaloTex,
        color: new THREE.Color('#ffe299'),
        transparent: true,
        opacity: 0.42,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false
      });
      const halo = new THREE.Sprite(haloMat);
      halo.position.set(0, crownBaseY, 0);
      halo.scale.set(3.6, 3.6, 1);
      halo.layers.set(1);

      group.add(baseRing, shaft, core, crown, halo);
      questionSpireGroup.add(group);

      const label = textSprite(String(q.question), '#fff0c8', 0.68, 600);
      label.position.set(x, crownBaseY + 1.85, z);
      label.visible = false;
      scene.add(label);

      const userData = {
        kind: 'question',
        question: q,
        target,
        height: h + 1.8
      };
      group.userData = userData;
      shaft.userData = crown.userData = userData;
      questionPickMeshes.push(shaft, crown);

      const entry = {
        id: qid,
        index: idx,
        question: q,
        group,
        shaft,
        shaftGeo,
        coreGeo,
        crown,
        crownMat,
        crownBaseY,
        halo,
        haloMat,
        label,
        target,
        height: h + 1.8,
        pulse: 0,
        userData
      };
      questionSpireEntries.push(entry);
      questionSpireTargets.set(qid, entry);
      questionLabels.push({ sprite: label, target, key: qid });
    });

    rebuildQuestionThreads({ triggerPulse: true });
    updateClusterLabels();
  }

  // ---- agent spheres, threaded to this week's work -----------------------
  const agentCentroid = {};
  nodes.forEach((n, i) => {
    const a = agentCentroid[n.agent] || (agentCentroid[n.agent] = { x: 0, z: 0, c: 0 });
    a.x += pos[i * 3]; a.z += pos[i * 3 + 2]; a.c += 1;
  });
  const threadPts = [];
  const agentVisuals = new Map();
  Object.entries(agentCentroid).forEach(([agent, a], idx) => {
    const ang = Math.atan2(a.x / a.c, a.z / a.c) + idx * 0.35;
    const ax = Math.sin(ang) * 22; const az = Math.cos(ang) * 22;
    const ay = SURFACE_Y + 15 + idx * 3.2;
    const hex = AGENT_HEX[agent] || '#ffffff';
    const dimHex = new THREE.Color(hex).multiplyScalar(0.5);
    const shell = new THREE.Mesh(
      new THREE.SphereGeometry(3.2, 32, 24),
      new THREE.MeshStandardMaterial({ color: dimHex, emissive: dimHex, emissiveIntensity: 0.16, transparent: true, opacity: 0.22, roughness: 0.1, side: THREE.DoubleSide, depthWrite: false })
    );
    shell.position.set(ax, ay, az);
    const coreBall = new THREE.Mesh(
      new THREE.SphereGeometry(0.9, 16, 12),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(hex).multiplyScalar(0.85), toneMapped: false })
    );
    coreBall.position.copy(shell.position);
    const halo = new THREE.Mesh(
      new THREE.TorusGeometry(4.1, 0.08, 8, 96),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(hex).multiplyScalar(0.55), transparent: true, opacity: 0.28, toneMapped: false })
    );
    halo.position.copy(shell.position);
    halo.rotation.x = Math.PI / 2.3;
    scene.add(shell, coreBall, halo);
    const lab = textSprite(agent, hex, 0.7, 700);
    lab.material.opacity = 0.5;
    lab.position.set(ax, ay + 5, az);
    scene.add(lab);
    agentVisuals.set(agent, [shell, coreBall, halo, lab]);
    let added = 0;
    nodes.forEach((n, i) => {
      if (n.agent !== agent || added >= 70 || bandIndex(n.start) !== 0 || memoryField.isSediment(n.id)) return;
      threadPts.push(ax, ay, az, pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
      added += 1;
    });
  });
  const threadGeo = new THREE.BufferGeometry();
  threadGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(threadPts), 3));
  scene.add(new THREE.LineSegments(threadGeo, new THREE.LineBasicMaterial({
    color: '#9a8a68', transparent: true, opacity: 0.22, blending: THREE.AdditiveBlending, depthWrite: false
  })));

  // ---- atrium beam, dome ribs, oculus, dust -------------------------------
  // One soft diagonal (~35 deg) feathered beam; no hard vertical cone edges.
  const shaftSpec = {
    apex: [2, SURFACE_Y + DOME_H - 1.5, -2],
    height: 68,
    radius: 7.5,
    rot: [0.12, 0, 0.61],
    color: '#ffd9a0',
    intensity: 0.10
  };
  const shaftGeo = new THREE.ConeGeometry(shaftSpec.radius, shaftSpec.height, 48, 10, true);
  shaftGeo.translate(0, -shaftSpec.height / 2, 0);
  const shaftMesh = new THREE.Mesh(
    shaftGeo,
    new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: new THREE.Color(shaftSpec.color) },
        uIntensity: { value: shaftSpec.intensity },
        uTime: shaderTime
      },
      vertexShader: SHAFT_VERT,
      fragmentShader: SHAFT_FRAG,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false
    })
  );
  shaftMesh.position.set(shaftSpec.apex[0], shaftSpec.apex[1], shaftSpec.apex[2]);
  shaftMesh.rotation.set(shaftSpec.rot[0], shaftSpec.rot[1], shaftSpec.rot[2]);
  shaftMesh.renderOrder = 2;
  scene.add(shaftMesh);

  const ribMat = new THREE.LineBasicMaterial({ color: '#3a3026', transparent: true, opacity: 0.22 });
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
    new THREE.MeshBasicMaterial({ color: new THREE.Color('#ffcf7a').multiplyScalar(0.55), toneMapped: false })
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
    color: '#a08a60', size: 0.18, transparent: true, opacity: 0.28, blending: THREE.AdditiveBlending, depthWrite: false
  }));
  scene.add(dustPts);

  // ~180 warm golden motes inside the diagonal candle shaft. Shader-only radial
  // Gaussian sprites: no texture, no per-frame CPU writes.
  const MOTE_COUNT = 180;
  const motePositions = new Float32Array(MOTE_COUNT * 3);
  const motePhase = new Float32Array(MOTE_COUNT);
  const moteSpeed = new Float32Array(MOTE_COUNT);
  for (let i = 0; i < MOTE_COUNT; i += 1) {
    const t = hash01(`mote-t${i}`);
    const a = hash01(`mote-a${i}`) * Math.PI * 2;
    const rr = Math.sqrt(hash01(`mote-r${i}`)) * (4.5 + t * 4.0);
    // Approximate the beam's diagonal volume: upper apex near the oculus,
    // lower end reaching the inner floor.
    const cx = 28 - t * 28;
    const cy = FLOOR_Y + 3 + t * 58;
    const cz = -3 + t * 2;
    motePositions[i * 3] = cx + Math.sin(a) * rr;
    motePositions[i * 3 + 1] = cy;
    motePositions[i * 3 + 2] = cz + Math.cos(a) * rr;
    motePhase[i] = hash01(`mote-p${i}`);
    moteSpeed[i] = 0.16 + hash01(`mote-s${i}`) * 0.32;
  }
  const moteGeo = new THREE.BufferGeometry();
  moteGeo.setAttribute('position', new THREE.BufferAttribute(motePositions, 3));
  moteGeo.setAttribute('aPhase', new THREE.BufferAttribute(motePhase, 1));
  moteGeo.setAttribute('aSpeed', new THREE.BufferAttribute(moteSpeed, 1));
  const moteMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: shaderTime,
      uPixelRatio: { value: maxPixelRatio },
      uColor: { value: new THREE.Color('#ffd08a') },
      uOpacity: { value: 0.34 }
    },
    vertexShader: MOTE_VERT.replace('FLOOR_BASE_SENTINEL', FLOOR_Y.toFixed(2)),
    fragmentShader: MOTE_FRAG,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    toneMapped: false
  });
  const motes = new THREE.Points(moteGeo, moteMat);
  motes.renderOrder = 3;
  scene.add(motes);

  // ---- bloom --------------------------------------------------------------
  const composer = new EffectComposer(renderer);
  composer.setPixelRatio(maxPixelRatio);
  composer.addPass(new RenderPass(scene, camera));
  // Selective soft bloom: only Core pedestals, Shipped Cubes, and highlighted
  // marbles are pushed over the threshold; walls/rims/routines stay below it.
  const bloom = new UnrealBloomPass(new THREE.Vector2(Math.floor(innerWidth / 2), Math.floor(innerHeight / 2)), 0.42, 0.65, 0.78);
  composer.addPass(bloom);
  composer.addPass(new OutputPass());

  // ---- Alexander Living Trails: Minted Synthesis Marbles & Thought Trails ---
  const synthesisGroup = new THREE.Group();
  synthesisGroup.name = 'minted-synthesis-marbles';
  synthesisGroup.layers.set(1);
  scene.add(synthesisGroup);
  const thoughtTrailGroup = new THREE.Group();
  thoughtTrailGroup.name = 'walkable-thought-trails';
  thoughtTrailGroup.layers.set(1);
  scene.add(thoughtTrailGroup);
  const synthCrystalGeo = new THREE.OctahedronGeometry(0.92, 1);
  const synthCoreGeo = new THREE.SphereGeometry(0.42, 12, 10);
  const synthHaloGeo = new THREE.TorusGeometry(1.38, 0.055, 8, 40);
  const synthesisEntries = [];
  const synthesisTargets = new Map();
  const synthesisPickMeshes = [];
  const synthesisLabels = [];
  let synthesesList = [];

  // ---- picking ------------------------------------------------------------
  // Selection flows through the onSelect callback; the unified studio renders
  // all panel chrome. No standalone Strata HUD remains (strata.html redirects).
  let hoveredClusterKey = null;
  let hoveredQuestionId = null;
  let hoveredSynthesisId = null;
  let hoveredObjectKey = null;
  let selectedClusterKey = null;
  let selectedId = null;
  let selectedKind = null;
  function resolveClusterLabelKey(raw) {
    const key = String(raw);
    if (clusterLabels.some((entry) => entry.key === key)) return key;
    const alt = key.startsWith('idea:') ? key.slice(5) : `idea:${key}`;
    return clusterLabels.some((entry) => entry.key === alt) ? alt : key;
  }
  function updateClusterLabels() {
    // Rams Attention LOD: Survey distance keeps cluster text walls hidden
    // unless hovered or selected; Mid ("Step inside") reveals nearby labels.
    const surveyFar = perspectiveMode === 'survey' && camera.position.y > SURFACE_Y + 12 && camera.position.length() > 58;
    for (const entry of clusterLabels) {
      const near = !surveyFar && camera.position.distanceTo(entry.target) < 40;
      entry.sprite.visible = near || entry.key === hoveredClusterKey || entry.key === selectedClusterKey;
    }
    const selectedQuestion = selectedKind === 'question' ? selectedId : null;
    for (const entry of questionLabels) {
      const near = !surveyFar && camera.position.distanceTo(entry.target) < 34;
      entry.sprite.visible = near || entry.key === hoveredQuestionId || entry.key === selectedQuestion;
    }
    const selectedSynth = selectedKind === 'synthesis' ? selectedId : null;
    for (const entry of synthesisLabels) {
      const near = !surveyFar && camera.position.distanceTo(entry.target) < 36;
      entry.sprite.visible = near || entry.key === hoveredSynthesisId || entry.key === selectedSynth;
    }
  }
  updateClusterLabels();

  function applyFocusSelection(kind, id, position, matchedIds = null) {
    if (id === null || id === undefined) {
      selectedId = null;
      selectedKind = null;
      memoryField.setFocusSelection(null);
      memoryField.setFocused(null);
      return;
    }
    selectedId = String(id);
    selectedKind = kind;
    const pos = position && Number.isFinite(position.x)
      ? new THREE.Vector3(position.x, position.y, position.z)
      : null;
    memoryField.setFocusSelection({
      id: selectedId,
      kind,
      clusterId: kind === 'cluster' ? selectedId : null,
      position: pos,
      ids: Array.isArray(matchedIds) ? matchedIds : null
    });
    if (kind === 'session' && memoryField.getNodeTarget(selectedId)) {
      memoryField.setFocused(selectedId);
    } else {
      memoryField.setFocused(null);
    }
  }

  function showClusterInfo(d) {
    selectedClusterKey = resolveClusterLabelKey(d.cluster.id);
    const target = d.target || (lookupClusterTarget(d.cluster.id) || {}).target || null;
    applyFocusSelection('cluster', d.cluster.id, target);
    rebuildQuestionThreads({ triggerPulse: false });
    updateClusterLabels();
    if (onSelect) {
      onSelect({
        kind: 'cluster',
        id: String(d.cluster.id),
        label: String(d.cluster.label || d.cluster.id)
      });
    }
  }

  function showQuestionInfo(d) {
    const q = d && d.question ? d.question : d;
    if (!q || !q.id) return;
    const qid = String(q.id);
    selectedClusterKey = null;
    const entry = questionSpireTargets.get(qid);
    const matches = lastQuestionMatches.byQuestion.get(qid) || [];
    const matchedIds = matches.map((m) => m.id);
    applyFocusSelection('question', qid, entry ? entry.target : d.target, matchedIds);
    rebuildQuestionThreads({ triggerPulse: false });
    updateClusterLabels();
    if (onSelect) {
      onSelect({
        kind: 'question',
        id: qid,
        label: String(q.question || qid)
      });
    }
  }

  function showSessionInfo(n) {
    selectedClusterKey = n && n.cluster_id !== undefined && n.cluster_id !== null
      ? resolveClusterLabelKey(n.cluster_id)
      : null;
    const target = resolveSessionTarget(n.id);
    applyFocusSelection('session', n.id, target ? target.position : null);
    rebuildQuestionThreads({ triggerPulse: false });
    updateClusterLabels();
    if (onSelect) {
      onSelect({
        kind: 'session',
        id: String(n.id),
        label: String(n.title || n.id)
      });
    }
  }

  function showSynthesisInfo(d) {
    const s = d && d.synthesis ? d.synthesis : d;
    if (!s || !s.id) return;
    const sid = String(s.id);
    selectedClusterKey = null;
    const entry = synthesisTargets.get(sid);
    const parentIds = Array.isArray(s.parent_session_ids) ? s.parent_session_ids.map(String) : [];
    applyFocusSelection('synthesis', sid, entry ? entry.target : d.target, parentIds);
    rebuildQuestionThreads({ triggerPulse: false });
    updateClusterLabels();
    if (onSelect) {
      onSelect({
        kind: 'synthesis',
        id: sid,
        filename: String(s.filename || ''),
        label: String(s.title || sid),
        synthesis: s
      });
    }
  }

  function flyCameraTo(target, distance = 10) {
    const aim = target.clone();
    aim.y = Math.max(aim.y, FLOOR_CLEARANCE);
    const dir = new THREE.Vector3().subVectors(camera.position, aim);
    if (dir.lengthSq() < 0.0001) dir.set(1, 0.45, 1);
    dir.normalize();
    const dest = aim.clone().addScaledVector(dir, distance);
    dest.y = Math.max(dest.y, FLOOR_CLEARANCE);
    controls.setLookAt(dest.x, dest.y, dest.z, aim.x, aim.y, aim.z, !staticMode);
    if (staticMode && engineActive) drawOnce();
  }

  function lookupClusterTarget(id) {
    const key = String(id);
    return clusterTargets.get(key)
      || clusterTargets.get(key.startsWith('idea:') ? key.slice(5) : `idea:${key}`)
      || null;
  }

  const ray = new THREE.Raycaster();
  const ptr = new THREE.Vector2();
  let latestDeltaSessions = [];
  const liveOrbGroup = new THREE.Group();
  liveOrbGroup.name = 'live-river-orbs';
  scene.add(liveOrbGroup);
  const liveOrbGeo = new THREE.SphereGeometry(1, 14, 10);
  const liveHaloGeo = new THREE.TorusGeometry(1.45, 0.12, 8, 28);
  const liveSessionTargets = new Map();
  const liveOrbEntries = [];
  const liveOrbPickMeshes = [];

  function resolveSessionTarget(id) {
    const sid = String(id);
    return liveSessionTargets.get(sid) || memoryField.getNodeTarget(sid) || null;
  }

  function clearLiveOrbs() {
    for (const entry of liveOrbEntries) {
      entry.group.traverse((child) => {
        if (child.material) child.material.dispose();
      });
      liveOrbGroup.remove(entry.group);
    }
    liveOrbEntries.length = 0;
    liveOrbPickMeshes.length = 0;
    liveSessionTargets.clear();
  }

  function updateLiveOrbs(deltaSessions) {
    clearLiveOrbs();
    const list = Array.isArray(deltaSessions) ? deltaSessions : [];
    latestDeltaSessions = list;
    for (const raw of list) {
      if (!raw || raw.id === undefined || raw.id === null) continue;
      const sid = String(raw.id);
      const isNew = !memoryField.getNodeTarget(sid);
      const isLive = Boolean(raw.live);
      if (!isNew && !isLive) continue;

      const agent = String(raw.agent || 'hermes');
      const hex = AGENT_HEX[agent] || '#f5b85c';
      const th = hash01(sid, 11) * Math.PI * 2;
      const rr = (R - 1.2) + (hash01(sid, 17) - 0.5) * 1.4;
      const x = Math.sin(th) * rr;
      const z = Math.cos(th) * rr;
      const baseY = SURFACE_Y + 0.68 + hash01(sid, 19) * 0.65;
      const orbSize = Math.min(1.05, 0.54 + Math.log1p(Math.max(1, Number(raw.size) || 1)) * 0.11);

      const group = new THREE.Group();
      group.position.set(x, baseY, z);

      const coreColor = new THREE.Color(hex).lerp(new THREE.Color('#ffe7a8'), 0.28).multiplyScalar(1.0);
      const core = new THREE.Mesh(
        liveOrbGeo,
        new THREE.MeshBasicMaterial({ color: coreColor, toneMapped: false })
      );
      core.scale.setScalar(orbSize * 0.68);

      const shell = new THREE.Mesh(
        liveOrbGeo,
        new THREE.MeshStandardMaterial({
          color: hex,
          emissive: hex,
          emissiveIntensity: isLive ? 0.65 : 0.45,
          transparent: true,
          opacity: 0.34,
          roughness: 0.14,
          metalness: 0.1
        })
      );
      shell.scale.setScalar(orbSize);
      shell.userData = { session: raw };

      const haloColor = new THREE.Color(isLive ? '#6df0b0' : hex).multiplyScalar(0.85);
      const halo = new THREE.Mesh(
        liveHaloGeo,
        new THREE.MeshBasicMaterial({
          color: haloColor,
          transparent: true,
          opacity: isLive ? 0.55 : 0.35,
          toneMapped: false
        })
      );
      halo.rotation.x = Math.PI / 2;
      halo.scale.setScalar(orbSize);

      group.add(core, shell, halo);
      liveOrbGroup.add(group);
      liveOrbPickMeshes.push(shell);
      liveSessionTargets.set(sid, {
        id: sid,
        node: raw,
        position: new THREE.Vector3(x, baseY, z),
        size: orbSize
      });
      liveOrbEntries.push({
        group,
        halo,
        baseY,
        baseScale: orbSize,
        seed: hash01(sid, 23),
        agent,
        isLive
      });
    }
    if (window.atlasStrata) {
      window.atlasStrata.live = liveSessionTargets.size;
    }
    memoryField.setLiveSessions(list);
    applyAgentFilter();
    rebuildQuestionThreads({ triggerPulse: true });
    if (staticMode && engineActive) drawOnce();
  }

  function animateLiveOrbs(t) {
    for (const entry of liveOrbEntries) {
      if (!entry.group.visible) continue;
      const phase = t * (entry.isLive ? 2.4 : 1.3) + entry.seed * 20;
      entry.group.position.y = entry.baseY + Math.sin(phase) * (entry.isLive ? 0.18 : 0.08);
      const haloPulse = 1 + Math.sin(phase * 1.2) * (entry.isLive ? 0.14 : 0.06);
      entry.halo.scale.setScalar(entry.baseScale * haloPulse);
    }
  }

  // Disabled-agent orbs are zero-scaled but can still produce hits; keep only
  // the first instance whose agent is enabled.
  function firstEnabledOrbHit() {
    return memoryField.raycast(ray);
  }
  function firstEnabledLiveHit() {
    if (!liveOrbPickMeshes.length) return null;
    return ray.intersectObjects(liveOrbPickMeshes, false).find(
      (hit) => hit.object && hit.object.userData && hit.object.userData.session
        && agentEnabled(hit.object.userData.session.agent)
    ) || null;
  }
  function clearSyntheses() {
    for (const entry of synthesisEntries) {
      entry.group.traverse((child) => {
        if (child.material) child.material.dispose();
      });
      synthesisGroup.remove(entry.group);
      entry.label.material.map.dispose();
      entry.label.material.dispose();
      scene.remove(entry.label);
      for (const trail of entry.trails) {
        trail.line.geometry.dispose();
        trail.line.material.dispose();
        thoughtTrailGroup.remove(trail.line);
      }
    }
    synthesisEntries.length = 0;
    synthesisTargets.clear();
    synthesisPickMeshes.length = 0;
    synthesisLabels.length = 0;
  }

  function buildSyntheses(items) {
    clearSyntheses();
    synthesesList = Array.isArray(items) ? items : [];
    const allParentIds = new Set();

    synthesesList.forEach((s, idx) => {
      if (!s || !s.id) return;
      const sid = String(s.id);
      const parentIds = Array.isArray(s.parent_session_ids)
        ? s.parent_session_ids.map(String).filter(Boolean)
        : [];
      for (const pid of parentIds) allParentIds.add(pid);

      const resolvedParents = [];
      for (const pid of parentIds) {
        const target = resolveSessionTarget(pid);
        if (target && target.position) {
          resolvedParents.push({ id: pid, position: target.position, node: target.node || {} });
        }
      }

      let x = 0;
      let y = SURFACE_Y - 1.2;
      let z = 0;
      if (resolvedParents.length) {
        let sx = 0;
        let sy = 0;
        let sz = 0;
        for (const p of resolvedParents) {
          sx += p.position.x;
          sy += p.position.y;
          sz += p.position.z;
        }
        const n = resolvedParents.length;
        const jx = (hash01(sid, 31) - 0.5) * 2.2;
        const jz = (hash01(sid, 37) - 0.5) * 2.2;
        x = sx / n + jx;
        z = sz / n + jz;
        y = THREE.MathUtils.clamp(sy / n + 2.8, FLOOR_Y + 2.8, SURFACE_Y + 2.2);
      } else {
        const ang = CAM_THETA + 0.5 + idx * 0.7;
        x = Math.sin(ang) * 14;
        z = Math.cos(ang) * 14;
        y = SURFACE_Y - 1.5 - (idx % 3) * 1.4;
      }
      const rad = Math.hypot(x, z);
      const maxR = R - 4.2;
      if (rad > maxR) {
        x *= maxR / rad;
        z *= maxR / rad;
      }
      const posVec = new THREE.Vector3(x, y, z);

      const group = new THREE.Group();
      group.position.copy(posVec);
      group.layers.set(1);

      const coreMat = new THREE.MeshBasicMaterial({
        color: new THREE.Color('#fff7db').multiplyScalar(1.35),
        toneMapped: false
      });
      const core = new THREE.Mesh(synthCoreGeo, coreMat);
      core.layers.set(1);

      const crystalMat = new THREE.MeshStandardMaterial({
        color: '#8cf0ff',
        emissive: '#ffd56b',
        emissiveIntensity: 0.95,
        roughness: 0.12,
        metalness: 0.25,
        transparent: true,
        opacity: 0.84,
        toneMapped: false
      });
      const crystal = new THREE.Mesh(synthCrystalGeo, crystalMat);
      crystal.layers.set(1);

      const haloMat = new THREE.MeshBasicMaterial({
        color: new THREE.Color('#ffd66b').multiplyScalar(1.1),
        transparent: true,
        opacity: 0.58,
        toneMapped: false
      });
      const halo = new THREE.Mesh(synthHaloGeo, haloMat);
      halo.rotation.x = Math.PI / 2.6;
      halo.layers.set(1);

      const glowMat = new THREE.SpriteMaterial({
        map: questionHaloTex,
        color: new THREE.Color('#a4f4ff'),
        transparent: true,
        opacity: 0.50,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false
      });
      const glowSprite = new THREE.Sprite(glowMat);
      glowSprite.scale.set(4.0, 4.0, 1);
      glowSprite.layers.set(1);

      const userData = {
        kind: 'synthesis',
        synthesis: s,
        target: posVec,
        parentIds
      };
      group.userData = userData;
      crystal.userData = userData;

      group.add(core, crystal, halo, glowSprite);
      synthesisGroup.add(group);
      synthesisPickMeshes.push(crystal);

      const label = textSprite(`✦ ${s.title || sid}`, '#d8f9ff', 0.66, 600);
      label.position.set(x, y + 1.85, z);
      label.visible = false;
      scene.add(label);

      const trails = [];
      const synthEndCol = new THREE.Color('#9ef4ff');
      const synthGoldCol = new THREE.Color('#ffd66b');
      for (const p of resolvedParents) {
        const mid = p.position.clone().lerp(posVec, 0.5);
        mid.y += Math.min(8.5, 2.2 + p.position.distanceTo(posVec) * 0.16);
        const curve = new THREE.QuadraticBezierCurve3(p.position.clone(), mid, posVec.clone());
        const pts = curve.getPoints(28);
        const geo = new THREE.BufferGeometry().setFromPoints(pts);
        const parentAgent = String((p.node && p.node.agent) || 'hermes');
        const startCol = new THREE.Color(AGENT_HEX[parentAgent] || '#ffd66b').lerp(synthGoldCol, 0.35);
        const colors = new Float32Array(pts.length * 3);
        const tmpCol = new THREE.Color();
        for (let kIdx = 0; kIdx < pts.length; kIdx += 1) {
          const tFrac = kIdx / Math.max(1, pts.length - 1);
          tmpCol.lerpColors(startCol, synthEndCol, tFrac).multiplyScalar(1.25);
          colors[kIdx * 3] = tmpCol.r;
          colors[kIdx * 3 + 1] = tmpCol.g;
          colors[kIdx * 3 + 2] = tmpCol.b;
        }
        geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
        const mat = new THREE.LineBasicMaterial({
          vertexColors: true,
          transparent: true,
          opacity: 0.44,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
          toneMapped: false
        });
        const line = new THREE.Line(geo, mat);
        line.layers.set(1);
        line.frustumCulled = false;
        line.renderOrder = 52;
        thoughtTrailGroup.add(line);
        trails.push({ line, mat, parentId: p.id, parentAgent });
      }

      const entry = {
        id: sid,
        index: idx,
        synthesis: s,
        parentIds,
        target: posVec,
        baseY: y,
        group,
        crystal,
        crystalMat,
        halo,
        haloMat,
        glowSprite,
        glowMat,
        label,
        trails
      };
      synthesisEntries.push(entry);
      synthesisTargets.set(sid, entry);
      synthesisLabels.push({ sprite: label, target: posVec, key: sid });
    });

    memoryField.setSynthesizedParentIds([...allParentIds]);
    if (window.atlasStrata) {
      window.atlasStrata.syntheses = synthesisEntries.length;
    }
    updateSynthesisTrailVisibility();
    updateClusterLabels();
  }

  function updateSynthesisTrailVisibility() {
    const selectedSynth = selectedKind === 'synthesis' ? selectedId : null;
    const selectedSession = selectedKind === 'session' ? selectedId : null;
    for (const entry of synthesisEntries) {
      const hasVisibleParent = entry.trails.length === 0
        || entry.trails.some((tr) => agentEnabled(tr.parentAgent));
      entry.group.visible = hasVisibleParent;
      const isFocusedSynth = selectedSynth === entry.id || hoveredSynthesisId === entry.id;
      const touchesSelectedSession = Boolean(selectedSession && entry.parentIds.includes(selectedSession));
      const anyFocus = Boolean(selectedSynth || hoveredSynthesisId);
      for (const tr of entry.trails) {
        const visible = agentEnabled(tr.parentAgent);
        tr.line.visible = visible;
        if (!visible) continue;
        if (isFocusedSynth || (touchesSelectedSession && tr.parentId === selectedSession)) {
          tr.mat.opacity = 0.92;
        } else if (touchesSelectedSession) {
          tr.mat.opacity = 0.68;
        } else if (anyFocus) {
          tr.mat.opacity = 0.16;
        } else {
          tr.mat.opacity = 0.44;
        }
      }
    }
  }

  function animateSyntheses(t) {
    for (const entry of synthesisEntries) {
      if (!entry.group.visible) continue;
      const isActive = (selectedKind === 'synthesis' && selectedId === entry.id) || hoveredSynthesisId === entry.id;
      const bob = Math.sin(t * 1.3 + entry.index * 1.7) * 0.15;
      entry.group.position.y = entry.baseY + bob;
      entry.crystal.rotation.y = t * 0.55 + entry.index;
      entry.crystal.rotation.z = Math.sin(t * 0.7 + entry.index) * 0.12;
      entry.halo.rotation.z = -t * 0.4 + entry.index;
      const boost = isActive ? 1.3 : 1.0;
      entry.crystal.scale.setScalar(boost);
      entry.halo.scale.setScalar(boost * (1 + 0.05 * Math.sin(t * 1.8 + entry.index)));
      entry.crystalMat.emissiveIntensity = isActive ? 1.55 : 0.95;
      entry.glowMat.opacity = isActive ? 0.78 : 0.48;
    }
  }

  function syncCollisionHighlight() {
    const pts = [];
    for (const sid of collisionIds) {
      const target = resolveSessionTarget(sid);
      if (target && target.position && (!target.node || agentEnabled(target.node.agent))) {
        pts.push(target.position);
      }
    }
    collisionHighlight.update(pts);
  }

  function pickBestHit(clientX, clientY) {
    ptr.set((clientX / innerWidth) * 2 - 1, -(clientY / innerHeight) * 2 + 1);
    ray.setFromCamera(ptr, camera);
    const synHit = synthesisPickMeshes.length ? ray.intersectObjects(synthesisPickMeshes, false)[0] : null;
    const lHit = firstEnabledLiveHit();
    const qHit = questionPickMeshes.length ? ray.intersectObjects(questionPickMeshes, false)[0] : null;
    const sHit = ray.intersectObjects(spireMeshes, false)[0];
    const eHit = firstEnabledOrbHit();
    const candidates = [];
    if (synHit && synHit.object && synHit.object.parent && synHit.object.parent.visible) {
      candidates.push({ kind: 'synthesis', hit: synHit });
    }
    if (lHit) candidates.push({ kind: 'live', hit: lHit });
    if (qHit) candidates.push({ kind: 'question', hit: qHit });
    if (sHit) candidates.push({ kind: 'spire', hit: sHit });
    if (eHit) candidates.push({ kind: 'ember', hit: eHit });
    candidates.sort((a, b) => a.hit.distance - b.hit.distance);
    return candidates[0] || null;
  }

  let down = null;
  let lastHoverPickTime = 0;
  let lastHoverPickX = -1e9;
  let lastHoverPickY = -1e9;
  let hoveredSessionId = null;
  let hoveredSessionNode = null;
  let lastHoverScreenX = -1e9;
  let lastHoverScreenY = -1e9;
  const hoverProjVec = new THREE.Vector3();

  function emitHoverState(force = false) {
    if (!onHover) return;
    if (!hoveredSessionId) {
      if (force || lastHoverScreenX !== -1e9) {
        lastHoverScreenX = -1e9;
        lastHoverScreenY = -1e9;
        onHover(null);
      }
      return;
    }
    const target = resolveSessionTarget(hoveredSessionId);
    const node = hoveredSessionNode || (target && target.node) || null;
    if (!target || !target.position || (node && !agentEnabled(node.agent))) {
      hoveredSessionId = null;
      hoveredSessionNode = null;
      lastHoverScreenX = -1e9;
      lastHoverScreenY = -1e9;
      onHover(null);
      return;
    }
    hoverProjVec.copy(target.position);
    if (memoryField.hoverSpring && memoryField.hoveredId === hoveredSessionId) {
      hoverProjVec.y += Number(memoryField.hoverSpring.lift || 0);
    }
    hoverProjVec.project(camera);
    if (hoverProjVec.z < -1 || hoverProjVec.z > 1) {
      if (force || lastHoverScreenX !== -1e9) {
        lastHoverScreenX = -1e9;
        lastHoverScreenY = -1e9;
        onHover(null);
      }
      return;
    }
    const sx = (hoverProjVec.x * 0.5 + 0.5) * innerWidth;
    const sy = (-hoverProjVec.y * 0.5 + 0.5) * innerHeight;
    if (!force && Math.abs(sx - lastHoverScreenX) < 0.75 && Math.abs(sy - lastHoverScreenY) < 0.75) {
      return;
    }
    lastHoverScreenX = sx;
    lastHoverScreenY = sy;
    onHover({ kind: 'session', id: hoveredSessionId, node, x: sx, y: sy });
  }

  function clearHoveredSession() {
    if (!hoveredSessionId && lastHoverScreenX === -1e9) return;
    hoveredSessionId = null;
    hoveredSessionNode = null;
    emitHoverState(true);
  }

  renderer.domElement.addEventListener('pointerdown', (e) => { down = [e.clientX, e.clientY]; });
  renderer.domElement.addEventListener('pointermove', (e) => {
    // Hover picking is presentation-only; cap it near 30 Hz and ignore sub-2px
    // jitter so mouse movement cannot stall the render frame on the iGPU.
    const nowMs = performance.now();
    const movedPx = Math.hypot(e.clientX - lastHoverPickX, e.clientY - lastHoverPickY);
    if (nowMs - lastHoverPickTime < 28 || movedPx < 2) return;
    lastHoverPickTime = nowMs;
    lastHoverPickX = e.clientX;
    lastHoverPickY = e.clientY;
    const best = pickBestHit(e.clientX, e.clientY);
    const key = best && best.kind === 'spire' && best.hit.object.userData && best.hit.object.userData.cluster
      ? String(best.hit.object.userData.cluster.id)
      : null;
    const qKey = best && best.kind === 'question' && best.hit.object.userData && best.hit.object.userData.question
      ? String(best.hit.object.userData.question.id)
      : null;
    const synKey = best && best.kind === 'synthesis' && best.hit.object.userData && best.hit.object.userData.synthesis
      ? String(best.hit.object.userData.synthesis.id)
      : null;
    let pickKey = null;
    if (best) {
      if (best.kind === 'synthesis') pickKey = `synthesis:${synKey}`;
      else if (best.kind === 'question') pickKey = `question:${qKey}`;
      else if (best.kind === 'spire') pickKey = `spire:${String(best.hit.object.userData.cluster.id)}`;
      else if (best.kind === 'live') pickKey = `live:${String(best.hit.object.userData.session.id)}`;
      else pickKey = `ember:${String(best.hit.nodeId)}`;
    }
    const pickChanged = pickKey !== hoveredObjectKey;
    hoveredObjectKey = pickKey;
    if (best) {
      hoverFloorPos.copy(best.hit.point);
      hoverFloorTarget = 1;
    } else {
      hoverFloorTarget = 0;
    }
    memoryField.setHovered(best && best.kind === 'ember' ? best.hit.nodeId : null);
    if (best && (best.kind === 'ember' || best.kind === 'live')) {
      const nextNode = best.kind === 'live' ? best.hit.object.userData.session : best.hit.node;
      const nextId = nextNode && nextNode.id !== undefined ? String(nextNode.id) : null;
      if (nextId !== hoveredSessionId) {
        hoveredSessionId = nextId;
        hoveredSessionNode = nextNode;
        emitHoverState(true);
      }
    } else {
      clearHoveredSession();
    }
    if (key !== hoveredClusterKey || qKey !== hoveredQuestionId || synKey !== hoveredSynthesisId) {
      hoveredClusterKey = key;
      hoveredQuestionId = qKey;
      hoveredSynthesisId = synKey;
      updateSynthesisTrailVisibility();
      updateClusterLabels();
    }
    if (staticMode && engineActive && pickChanged) drawOnce();
  });
  renderer.domElement.addEventListener('pointerleave', () => {
    hoveredClusterKey = null;
    hoveredQuestionId = null;
    hoveredSynthesisId = null;
    hoveredObjectKey = null;
    hoverFloorTarget = 0;
    memoryField.setHovered(null);
    clearHoveredSession();
    updateSynthesisTrailVisibility();
    updateClusterLabels();
    if (staticMode && engineActive) drawOnce();
  });
  renderer.domElement.addEventListener('pointerup', (e) => {
    if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 6) return;
    down = null;
    const best = pickBestHit(e.clientX, e.clientY);
    if (!best) return;
    if (e.shiftKey && onCollisionToggle && (best.kind === 'ember' || best.kind === 'live')) {
      const node = best.kind === 'live' ? best.hit.object.userData.session : best.hit.node;
      onCollisionToggle(node);
      return;
    }
    if (best.kind === 'synthesis') {
      showSynthesisInfo(best.hit.object.userData);
    } else if (best.kind === 'live') {
      showSessionInfo(best.hit.object.userData.session);
    } else if (best.kind === 'question') {
      showQuestionInfo(best.hit.object.userData);
    } else if (best.kind === 'spire') {
      showClusterInfo(best.hit.object.userData);
    } else {
      showSessionInfo(best.hit.node);
    }
    updateSynthesisTrailVisibility();
  });

  // double-click fly-to (google earth): zoom cinematically to what you clicked
  renderer.domElement.addEventListener('dblclick', (e) => {
    const best = pickBestHit(e.clientX, e.clientY);
    const target = best ? best.hit.point.clone() : null;
    if (target) {
      // pull camera to ~10 units from the target along current view direction
      target.y = Math.max(target.y, FLOOR_CLEARANCE);
      const dir = new THREE.Vector3().subVectors(camera.position, target).normalize();
      const dest = target.clone().addScaledVector(dir, 10);
      dest.y = Math.max(dest.y, FLOOR_CLEARANCE);
      controls.setLookAt(dest.x, dest.y, dest.z, target.x, target.y, target.z, !staticMode);
      if (staticMode && engineActive) drawOnce();
    }
  });

  const handleResize = () => {
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight);
    composer.setSize(innerWidth, innerHeight);
    moteMat.uniforms.uPixelRatio.value = maxPixelRatio;
    reflector.getRenderTarget().setSize(
      Math.max(1, Math.floor(innerWidth * 0.25)),
      Math.max(1, Math.floor(innerHeight * 0.25))
    );
  };
  addEventListener('resize', handleResize);

  window.atlasStrata = { bands: BANDS.map((b) => ({ label: b.label, count: b.count, h: b.h })), scars: scars.length, spires: spireMeshes.length / 2, questionSpires: 0, questionThreads: 0, syntheses: 0, sediment: memoryField.sedimentCount, total: nodes.length, live: 0 };
  // test/capture hook: position the camera and look at a target.
  window.__strataCam = camera;
  window.__strataLook = (px, py, pz, tx, ty, tz) => {
    controls.setLookAt(px, py, pz, tx, ty, tz, false);
    controls.update(0.5);
    enforceFloorClearance();
    shaderTime.value = 3.0;
    memoryField.update(3.0, 0.5, camera);
    updateHoverFloor(0.5);
    updateAwayFloor(0.5, 3.0);
    animateQuestionSpires(3.0, 0.05);
    animateSyntheses(3.0);
    updateClusterLabels();
    composer.render();
    return true;
  };
  function syncAwayFloorPoints() {
    const awayUniforms = floor.material.uniforms.uAwayPoints.value;
    let slot = 0;
    for (const id of awayFocusIds) {
      if (slot >= AWAY_HALO_MAX) break;
      const target = resolveSessionTarget(id);
      if (!target || !target.position || (target.node && !agentEnabled(target.node.agent))) continue;
      const p = target.position;
      awayUniforms[slot].set(p.x, p.y, p.z, 1.0);
      const entry = awayRingEntries[slot];
      entry.active = true;
      entry.ring.position.set(p.x, FLOOR_Y + 0.06, p.z);
      entry.linePos[0] = p.x;
      entry.linePos[1] = FLOOR_Y + 0.08;
      entry.linePos[2] = p.z;
      entry.linePos[3] = p.x;
      entry.linePos[4] = p.y;
      entry.linePos[5] = p.z;
      entry.lineGeo.attributes.position.needsUpdate = true;
      slot += 1;
    }
    for (let i = slot; i < AWAY_HALO_MAX; i += 1) {
      awayUniforms[i].set(0, 0, 0, 0);
      awayRingEntries[i].active = false;
    }
    awayFloorTarget = slot > 0 ? 1 : 0;
  }

  // ---- agent filter -------------------------------------------------------
  // Hides disabled-agent orbs by zero-scaling their instance matrices, and
  // hides the floating agent shell/label visuals. Raycast hits are screened
  // through agentEnabled() in the pointer handlers.
  let agentFilter = null; // null = all agents enabled
  function agentEnabled(agent) {
    return !agentFilter || agentFilter.has(agent);
  }
  function applyAgentFilter() {
    memoryField.setFilter(agentFilter, colorMode);
    for (const [agent, visuals] of agentVisuals) {
      for (const obj of visuals) obj.visible = agentEnabled(agent);
    }
    for (const entry of liveOrbEntries) {
      entry.group.visible = agentEnabled(entry.agent);
    }
    // Tether points follow session order given by the citation set so the
    // luminous thread reads in the same sequence as the cited sources.
    const tether = [];
    for (const id of sessionHighlight.ids) {
      const target = resolveSessionTarget(id);
      if (target && agentEnabled(target.node.agent)) tether.push(target.position);
    }
    sessionHighlight.update(tether);
    syncCollisionHighlight();
    syncAwayFloorPoints();
    rebuildQuestionThreads({ triggerPulse: false });
    updateSynthesisTrailVisibility();
    if (hoveredSessionId) emitHoverState(true);
  }

  const clock = new THREE.Clock();
  let rafId = 0;
  let engineActive = false;
  function frame() {
    rafId = 0;
    if (!engineActive) return;
    const dt = Math.min(0.05, clock.getDelta());
    const t = clock.getElapsedTime();
    shaderTime.value = t;
    memoryField.update(t, dt, camera);
    updateHoverFloor(dt);
    updateAwayFloor(dt, t);
    updateSparks(t);
    animateLiveOrbs(t);
    animateQuestionSpires(t, dt);
    animateSyntheses(t);
    river.material.color.setRGB(0.18 + Math.sin(t * 1.4) * 0.015, 0.09 + Math.sin(t * 1.4) * 0.01, 0.02);
    dustPts.rotation.y = t * 0.01;
    updateClusterLabels();
    updateDepthReadout();
    rafId = requestAnimationFrame(frame);
    controls.update(dt);   // camera-controls needs delta for inertia/transitions
    enforceFloorClearance();
    composer.render();
    if (hoveredSessionId) emitHoverState(false);
  }
  // One deterministic pose + immediate redraws for static captures.
  function drawOnce() {
    shaderTime.value = 3.0; // fixed shader phase for deterministic capture
    memoryField.update(3.0, 0.5, camera); // settle swirl/hover/focus for capture
    updateHoverFloor(0.5);
    updateAwayFloor(0.5, 3.0);
    animateQuestionSpires(3.0, 0.05);
    animateSyntheses(3.0);
    controls.update(0.05);
    enforceFloorClearance();
    updateClusterLabels();
    updateDepthReadout();
    composer.render();
    if (hoveredSessionId) emitHoverState(false);
  }
  function setActive(next) {
    const value = Boolean(next);
    if (value === engineActive) return;
    engineActive = value;
    controls.enabled = value;
    if (value) {
      clock.getDelta();          // drop the paused interval so nothing jumps
      lastDepthIndex = -2;       // re-report depth on resume
      if (staticMode && engineActive) drawOnce();
      else if (!staticMode && !rafId) rafId = requestAnimationFrame(frame);
    } else {
      clearHoveredSession();
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    }
  }

  class StrataViewport {
    constructor() {
      this.bands = BANDS.map((b) => ({ label: b.label, count: b.count }));
    }

    setActive(next) {
      setActive(next);
    }

    focus(selection) {
      if (!selection) return;
      if (selection.kind === 'session') {
        const hit = resolveSessionTarget(selection.id);
        applyFocusSelection('session', selection.id, hit ? hit.position : null);
        rebuildQuestionThreads({ triggerPulse: false });
        updateSynthesisTrailVisibility();
        if (hit) flyCameraTo(hit.position, 10);
        return;
      }
      if (selection.kind === 'synthesis') {
        selectedClusterKey = null;
        const entry = synthesisTargets.get(String(selection.id));
        const parentIds = entry ? entry.parentIds : (Array.isArray(selection.parentIds) ? selection.parentIds : []);
        applyFocusSelection('synthesis', selection.id, entry ? entry.target : null, parentIds);
        rebuildQuestionThreads({ triggerPulse: false });
        updateSynthesisTrailVisibility();
        updateClusterLabels();
        if (entry) flyCameraTo(entry.target, 12);
        return;
      }
      if (selection.kind === 'question') {
        selectedClusterKey = null;
        const entry = questionSpireTargets.get(String(selection.id));
        const matches = lastQuestionMatches.byQuestion.get(String(selection.id)) || [];
        applyFocusSelection('question', selection.id, entry ? entry.target : null, matches.map((m) => m.id));
        rebuildQuestionThreads({ triggerPulse: false });
        updateSynthesisTrailVisibility();
        updateClusterLabels();
        if (entry) flyCameraTo(entry.target, 17);
        return;
      }
      selectedClusterKey = resolveClusterLabelKey(selection.id);
      updateClusterLabels();
      const hit = lookupClusterTarget(selection.id);
      applyFocusSelection('cluster', selection.id, hit ? hit.target : null);
      rebuildQuestionThreads({ triggerPulse: false });
      updateSynthesisTrailVisibility();
      if (hit) flyCameraTo(hit.target, Math.min(30, Math.max(12, hit.height * 0.35 + 7)));
    }

    reset() {
      perspectiveMode = 'survey';
      selectedClusterKey = null;
      hoveredClusterKey = null;
      hoveredQuestionId = null;
      hoveredSynthesisId = null;
      hoveredObjectKey = null;
      hoverFloorTarget = 0;
      hoverFloorActive = 0;
      floor.material.uniforms.uHoverActive.value = 0;
      memoryField.setHovered(null);
      clearHoveredSession();
      applyFocusSelection(null);
      rebuildQuestionThreads({ triggerPulse: false });
      updateSynthesisTrailVisibility();
      controls.setLookAt(
        Math.sin(CAM_THETA) * 92, 62, Math.cos(CAM_THETA) * 92,
        0, 18, 0,
        !staticMode
      );
      updateClusterLabels();
      if (staticMode && engineActive) drawOnce();
    }

    setAgents(enabledAgents) {
      agentFilter = enabledAgents ? new Set(enabledAgents) : null;
      applyAgentFilter();
      if (staticMode && engineActive) drawOnce();
    }

    setColorMode(mode) {
      if (mode !== 'value' && mode !== 'agent') return;
      colorMode = mode;
      memoryField.setColorMode(mode);
      if (staticMode && engineActive) drawOnce();
    }

    setShelfCitedIds(ids) {
      memoryField.setShelfCitedIds(ids);
      if (staticMode && engineActive) drawOnce();
    }

    focusBand(index) {
      const b = BANDS[index];
      if (!b) return;
      const y = b.top - b.h / 2;
      const t = controls.getTarget(new THREE.Vector3(), false);
      controls.setLookAt(
        camera.position.x, y, camera.position.z,
        t.x, y - 1, t.z,
        !staticMode
      );
      if (staticMode && engineActive) drawOnce();
    }

    highlightSessions(ids, accentHex) {
      sessionHighlight.set(ids, accentHex);
      memoryField.setShelfCitedIds(ids);
      memoryField.setHighlights(ids, accentHex);
      applyAgentFilter();
      if (staticMode && engineActive) drawOnce();
    }

    clearHighlights() {
      if (!sessionHighlight.ids.size) return;
      sessionHighlight.clear();
      memoryField.setShelfCitedIds([]);
      memoryField.setHighlights([]);
      applyAgentFilter();
      if (staticMode && engineActive) drawOnce();
    }

    flyToSession(id) {
      const hit = resolveSessionTarget(id);
      if (hit) flyCameraTo(hit.position, 9);
    }

    setLiveSessions(deltaSessions) {
      updateLiveOrbs(deltaSessions);
      if (synthesesList.length) buildSyntheses(synthesesList);
    }

    setCollisionIds(ids) {
      collisionIds = Array.isArray(ids) ? ids.map(String).filter(Boolean) : [];
      memoryField.setCollisionIds(collisionIds);
      syncCollisionHighlight();
      if (staticMode && engineActive) drawOnce();
    }

    setSyntheses(syntheses) {
      buildSyntheses(syntheses);
      if (staticMode && engineActive) drawOnce();
    }

    setAwayFocus(ids) {
      awayFocusIds = Array.isArray(ids) ? ids.map(String).filter(Boolean) : [];
      memoryField.setAwayIds(awayFocusIds);
      syncAwayFloorPoints();
      if (staticMode && engineActive) drawOnce();
    }

    setFavoriteProblems(questions) {
      buildQuestionSpires(questions);
      if (staticMode && engineActive) drawOnce();
    }

    getQuestionMatches(questionId) {
      return lastQuestionMatches.byQuestion.get(String(questionId)) || [];
    }

    dispose() {
      setActive(false);
      removeEventListener('resize', handleResize);
      clearLiveOrbs();
      clearQuestionSpires();
      clearSyntheses();
      synthCrystalGeo.dispose();
      synthCoreGeo.dispose();
      synthHaloGeo.dispose();
      collisionHighlight.geometry.dispose();
      collisionHighlight.line.material.dispose();
      if (collisionHighlight.points.material.map) collisionHighlight.points.material.map.dispose();
      collisionHighlight.points.material.dispose();
      questionBaseGeo.dispose();
      questionCrownGeo.dispose();
      questionShaftMat.dispose();
      questionCoreMat.dispose();
      questionBaseMat.dispose();
      questionHaloTex.dispose();
      questionThreadGeo.dispose();
      questionThreadMat.dispose();
      awayRingGeo.dispose();
      for (const entry of awayRingEntries) {
        entry.ringMat.dispose();
        entry.lineGeo.dispose();
        entry.lineMat.dispose();
      }
      memoryField.dispose();
      liveOrbGeo.dispose();
      liveHaloGeo.dispose();
      reflector.dispose();
      reflector.geometry.dispose();
      environmentRT.dispose();
      controls.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode) {
        renderer.domElement.parentNode.removeChild(renderer.domElement);
      }
    }

    setPerspective(mode, selection, bandIndex = 0) {
      if (mode !== 'inside') {
        this.reset();
        return;
      }
      perspectiveMode = 'inside';
      let anchor = null;
      if (selection) {
        if (selection.kind === 'session') {
          const hit = resolveSessionTarget(selection.id);
          if (hit) anchor = hit.position;
        } else if (selection.kind === 'synthesis') {
          const hit = synthesisTargets.get(String(selection.id));
          if (hit) anchor = hit.target;
        } else if (selection.kind === 'question') {
          const hit = questionSpireTargets.get(String(selection.id));
          if (hit) anchor = hit.target;
        } else {
          const hit = lookupClusterTarget(selection.id);
          if (hit) anchor = hit.target;
        }
      }
      if (!anchor) {
        const band = BANDS[bandIndex] || BANDS[0];
        anchor = new THREE.Vector3(0, band.top - 1.7, 0);
      }
      const eyeY = THREE.MathUtils.clamp(anchor.y, FLOOR_Y + 2, SURFACE_Y - 0.7);
      // Step in from the cutaway side so the camera sits inside the crater,
      // looking horizontally inward across the center/spires.
      const out = new THREE.Vector3(Math.sin(CAM_THETA), 0, Math.cos(CAM_THETA));
      const eye = new THREE.Vector3(anchor.x, eyeY, anchor.z).addScaledVector(out, 13);
      const radial = Math.hypot(eye.x, eye.z);
      const maxR = R - 7;
      if (radial > maxR) { eye.x *= maxR / radial; eye.z *= maxR / radial; }
      const gaze = new THREE.Vector3(
        anchor.x - out.x * 14,
        eyeY + 0.8,
        anchor.z - out.z * 14
      );
      controls.setLookAt(eye.x, eye.y, eye.z, gaze.x, gaze.y, gaze.z, !staticMode);
      if (staticMode && engineActive) drawOnce();
    }
  }

  const engine = new StrataViewport();

  engineActive = false;
  controls.enabled = false;
  setActive(active);
  const loadingEl = document.getElementById('loading');
  if (loadingEl) loadingEl.hidden = true;
  document.body.dataset.ready = '1';
  return engine;
}
