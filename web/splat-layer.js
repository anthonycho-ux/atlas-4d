import * as THREE from 'three';
import { SPZLoader } from 'three/addons/loaders/SPZLoader.js';

// WebGL2 Gaussian splat layer for the Atlas 4D skin.
//
// Correctness-critical pieces carried over from the verified proof of concept
// (web/compare-webgl.js): the covariance/projection vertex shader math, the
// texture packing layout, texelFetch sampling, and the counting-sort depth
// ordering. Production corrections from the Opus review applied here:
//   - Mesh + InstancedBufferGeometry (never InstancedMesh), frustumCulled=false,
//     raycast no-op.
//   - texelFetch + NearestFilter float textures; CPU-side texture bytes are
//     released in texture.onUpdate after the forced upload.
//   - Focal length derived from the drawing-buffer size and refreshed in the
//     frame hook, covering resize, pixel-ratio, and projection/fov changes.
//   - Sort worker protocol: one sort in flight, latest-wins, ping-pong
//     ownership of two index buffers, monotonically increasing sortId.
//   - Interactive sort skipping uses exact coefficient equality, never
//     approximate thresholds.
//   - Indices are floats, exact for count < 2^24 (asserted); the worker is a
//     classic script so it needs no import map.

const TEXTURE_WIDTH_CANDIDATE = 2048;
const MAX_SCREEN_SPACE_SPLAT_SIZE = 1024;
const MAX_FLOAT_INDEX_COUNT = 16777216; // 2^24
const SPLAT_FETCH_TIMEOUT_MS = 30000;
const SORT_WORKER_TIMEOUT_MS = 15000;

const vertexShader = /* glsl */`
precision highp float;
precision highp int;

uniform mat4 modelViewMatrix;
uniform mat4 projectionMatrix;
uniform sampler2D uCenters;
uniform sampler2D uCovarianceA;
uniform sampler2D uCovarianceB;
uniform sampler2D uColors;
uniform vec2 uViewport;
uniform vec2 uFocal;
uniform int uTextureWidth;

in vec3 position;
in float splatIndex;

out vec2 vSplatUv;
out vec4 vSplatColor;

const float KERNEL_2D_SIZE = 0.3;
const float EPSILON = 1e-8;
const float MAX_SCREEN_SPACE_SPLAT_SIZE = ${MAX_SCREEN_SPACE_SPLAT_SIZE}.0;

vec4 fetchVec4(sampler2D textureSource, int index) {
  ivec2 texel = ivec2(index - (index / uTextureWidth) * uTextureWidth, index / uTextureWidth);
  return texelFetch(textureSource, texel, 0);
}

void main() {
  // splatIndex values are integers exactly representable in float32. Do not
  // add 0.5 here: at the upper end of the ulp=1 range that addition can
  // round an odd index to the neighboring even integer before truncation.
  int index = int(splatIndex);

  vec4 centerTexel = fetchVec4(uCenters, index);
  vec4 covA = fetchVec4(uCovarianceA, index);
  vec4 covB = fetchVec4(uCovarianceB, index);
  vec4 color = fetchVec4(uColors, index);

  vec3 center = centerTexel.xyz;
  vSplatUv = position.xy;

  vec4 viewCenter4 = modelViewMatrix * vec4(center, 1.0);
  vec3 viewCenter = viewCenter4.xyz;
  vec4 centerClip = projectionMatrix * viewCenter4;

  // Rows of the upper 3x3 of the model-view matrix. splatRoot uses uniform
  // scale only (enforced by the manifest schema), so the scale factor applies
  // quadratically to the covariance, which is exactly correct for a uniformly
  // scaled splat model. The covariance attribute is the upper triangle of the
  // symmetric matrix [c00 c01 c02; c01 c11 c12; c02 c12 c22].
  vec3 r0 = vec3(modelViewMatrix[0].x, modelViewMatrix[1].x, modelViewMatrix[2].x);
  vec3 r1 = vec3(modelViewMatrix[0].y, modelViewMatrix[1].y, modelViewMatrix[2].y);
  vec3 r2 = vec3(modelViewMatrix[0].z, modelViewMatrix[1].z, modelViewMatrix[2].z);

  vec3 cov0 = vec3(covA.x, covA.y, covA.z);
  vec3 cov1 = vec3(covA.y, covA.w, covB.x);
  vec3 cov2 = vec3(covA.z, covB.x, covB.y);

  vec3 vc0 = vec3(dot(r0, cov0), dot(r0, cov1), dot(r0, cov2));
  vec3 vc1 = vec3(dot(r1, cov0), dot(r1, cov1), dot(r1, cov2));
  vec3 vc2 = vec3(dot(r2, cov0), dot(r2, cov1), dot(r2, cov2));

  float c00 = dot(vc0, r0);
  float c01 = dot(vc0, r1);
  float c02 = dot(vc0, r2);
  float c11 = dot(vc1, r1);
  float c12 = dot(vc1, r2);
  float c22 = dot(vc2, r2);

  float z = min(viewCenter.z, -0.01);
  float invZ = 1.0 / z;
  float invZ2 = invZ * invZ;

  float j00 = -uFocal.x * invZ;
  float j11 = -uFocal.y * invZ;
  float j02 = uFocal.x * viewCenter.x * invZ2;
  float j12 = uFocal.y * viewCenter.y * invZ2;

  float aBase = j00 * j00 * c00 + j00 * j02 * c02 * 2.0 + j02 * j02 * c22;
  float b = j00 * j11 * c01 + j00 * j12 * c02 + j02 * j11 * c12 + j02 * j12 * c22;
  float cBase = j11 * j11 * c11 + j11 * j12 * c12 * 2.0 + j12 * j12 * c22;
  float a = aBase + KERNEL_2D_SIZE;
  float c = cBase + KERNEL_2D_SIZE;
  float detBase = aBase * cBase - b * b;
  float det = a * c - b * b;
  float alphaScale = sqrt(max(detBase / max(det, EPSILON), 0.0));

  vSplatColor = vec4(clamp(color.rgb, 0.0, 1.0), color.a * alphaScale);

  float halfTrace = (a + c) * 0.5;
  float radius = sqrt(max((a - c) * 0.5 * (a - c) * 0.5 + b * b, EPSILON));
  float lambda1 = max(halfTrace + radius, EPSILON);
  float lambda2 = max(halfTrace - radius, EPSILON);
  vec2 axis1 = vec2(1.0, 0.0);

  if (radius > 0.00001) {
    float angle = atan(b * 2.0, a - c) * 0.5;
    axis1 = vec2(cos(angle), sin(angle));
  }

  vec2 axis2 = vec2(-axis1.y, axis1.x);
  float scale1 = min(sqrt(lambda1), MAX_SCREEN_SPACE_SPLAT_SIZE);
  float scale2 = min(sqrt(lambda2), MAX_SCREEN_SPACE_SPLAT_SIZE);

  // Cull only when the entire finite quad is outside the viewport. position.x/y
  // span ±2, so the maximum conservative one-sided pixel extents are twice the
  // projected eigen-axis contributions. A fixed center-only NDC threshold is
  // not conservative for close/large splats and causes edge pop-in.
  vec2 maxOffsetPixels = 2.0 * vec2(
    abs(axis1.x) * scale1 + abs(axis2.x) * scale2,
    abs(axis1.y) * scale1 + abs(axis2.y) * scale2
  );
  vec2 maxOffsetNdc = maxOffsetPixels * 2.0 / uViewport;
  vec2 centerNdc = centerClip.xy / centerClip.w;

  vec2 offsetPixels = axis1 * position.x * scale1 + axis2 * position.y * scale2;
  vec2 offsetNdc = offsetPixels * 2.0 / uViewport;
  vec4 clip = centerClip + vec4(offsetNdc * centerClip.w, 0.0, 0.0);

  if (viewCenter.z >= -0.01 ||
      centerClip.z < -centerClip.w ||
      centerClip.z > centerClip.w ||
      abs(centerNdc.x) > 1.0 + maxOffsetNdc.x ||
      abs(centerNdc.y) > 1.0 + maxOffsetNdc.y) {
    clip = vec4(2.0, 2.0, 2.0, 1.0);
  }

  gl_Position = clip;
}
`;

const fragmentShader = /* glsl */`
precision highp float;

uniform float uDim;

in vec2 vSplatUv;
in vec4 vSplatColor;
out vec4 outColor;

// SPZ SH0 decoding is named sh0ToLinear because it is the linear algebraic
// mapping 0.5 + SH_C0 * coefficient, not because the result is linear-light.
// World Labs/3DGS colors are trained in display-referred sRGB. The raw shader
// bypasses three's color-space pipeline, so the correct canvas output is the
// decoded byte color unchanged; alpha blending then also occurs in the same
// display-referred space as the source reconstruction.
void main() {
  float r2 = dot(vSplatUv, vSplatUv);
  if (r2 > 4.0) discard;

  float alpha = exp(-0.5 * r2) * vSplatColor.a;
  if (alpha < 0.0039215686) discard;

  vec3 rgb = clamp(vSplatColor.rgb, 0.0, 1.0) * uDim;
  outColor = vec4(rgb, alpha);
}
`;

function createDataTexture(data, width, height, type) {
  const texture = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, type);
  texture.minFilter = THREE.NearestFilter;
  texture.magFilter = THREE.NearestFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  // Release the CPU copy once the GPU upload completes. These textures are
  // static for the lifetime of the layer and are never re-uploaded.
  texture.onUpdate = () => {
    texture.image.data = null;
  };
  return texture;
}

function validateSplatGeometry(geometry) {
  const position = geometry.getAttribute('position');
  const covariance = geometry.getAttribute('covariance');
  const color = geometry.getAttribute('color');

  if (!position || !(position.array instanceof Float32Array) || position.itemSize !== 3) {
    throw new Error('skin: SPZ position attribute missing or not Float32 x3');
  }
  if (!covariance || !(covariance.array instanceof Float32Array) || covariance.itemSize !== 6) {
    throw new Error('skin: SPZ covariance attribute missing or not Float32 x6');
  }
  if (!color || color.itemSize !== 4 ||
      !(color.array instanceof Uint8Array || color.array instanceof Uint8ClampedArray)) {
    throw new Error('skin: SPZ color attribute missing or not byte x4');
  }
  const count = position.count;
  if (!Number.isInteger(count) || count <= 0 || count >= MAX_FLOAT_INDEX_COUNT) {
    throw new Error(`skin: unsupported splat count ${count}`);
  }
  if (covariance.count !== count || color.count !== count) {
    throw new Error('skin: SPZ attribute count mismatch');
  }
  return { position, covariance, color, count };
}

function createSplatTextures(attributes, count, textureWidth) {
  const textureHeight = Math.ceil(count / textureWidth);
  const texelCount = textureWidth * textureHeight;
  const centers = new Float32Array(texelCount * 4);
  const covarianceA = new Float32Array(texelCount * 4);
  const covarianceB = new Float32Array(texelCount * 4);
  const colors = new Uint8Array(texelCount * 4);

  const sourceCenters = attributes.position.array;
  const sourceCovariances = attributes.covariance.array;
  const sourceColors = attributes.color.array;

  for (let i = 0; i < count; i += 1) {
    const i3 = i * 3;
    const i4 = i * 4;
    const i6 = i * 6;

    centers[i4] = sourceCenters[i3];
    centers[i4 + 1] = sourceCenters[i3 + 1];
    centers[i4 + 2] = sourceCenters[i3 + 2];
    centers[i4 + 3] = 1;

    covarianceA[i4] = sourceCovariances[i6];
    covarianceA[i4 + 1] = sourceCovariances[i6 + 1];
    covarianceA[i4 + 2] = sourceCovariances[i6 + 2];
    covarianceA[i4 + 3] = sourceCovariances[i6 + 3];

    covarianceB[i4] = sourceCovariances[i6 + 4];
    covarianceB[i4 + 1] = sourceCovariances[i6 + 5];
  }

  colors.set(sourceColors.subarray(0, count * 4));

  return {
    textureHeight,
    centers: createDataTexture(centers, textureWidth, textureHeight, THREE.FloatType),
    covarianceA: createDataTexture(covarianceA, textureWidth, textureHeight, THREE.FloatType),
    covarianceB: createDataTexture(covarianceB, textureWidth, textureHeight, THREE.FloatType),
    colors: createDataTexture(colors, textureWidth, textureHeight, THREE.UnsignedByteType)
  };
}

async function fetchSplatBuffer(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), SPLAT_FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, { cache: 'no-store', signal: controller.signal });
    if (!response.ok) throw new Error(`skin: SPZ HTTP ${response.status}`);
    return await response.arrayBuffer();
  } catch (error) {
    if (controller.signal.aborted) throw new Error('skin: SPZ load timed out');
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function coefficientsEqual(a, b) {
  return Boolean(a && b) &&
    a[0] === b[0] &&
    a[1] === b[1] &&
    a[2] === b[2] &&
    a[3] === b[3];
}

function copyCoefficients(coefficients) {
  return [coefficients[0], coefficients[1], coefficients[2], coefficients[3]];
}

// One-in-flight, latest-wins sort controller with ping-pong index-buffer
// ownership. Exactly one buffer is inside the worker at any time; the other
// backs the instanced attribute. A buffer is never transferred while the
// geometry attribute references it, so detached-array crashes cannot occur.
//
// `desiredCoefficients` is the newest camera request and is the source of
// truth for latest-wins behavior. A completed worker sort is normally applied
// even if the camera has already moved on: it is newer information than the
// displayed order and keeps interaction responsive while the newest request
// is queued. The one exception is cancellation back to the exact displayed
// coefficients; in that case the stale completion would strictly regress the
// correct display, so its buffer is recycled without being displayed.
// `lastRequestedCoefficientsApplied` in getStatus() is the exactness signal:
// it remains false until a completion matches the newest camera exactly.
class SplatSortController {
  constructor(worker, count, orderAttribute) {
    this.worker = worker;
    this.count = count;
    this.orderAttribute = orderAttribute;
    // orderAttribute.array starts as the displayed identity order; this is
    // the spare buffer that the first sort transfer takes into the worker.
    this.spare = new Float32Array(count);
    this.inFlight = false;
    this.sortId = 0;
    this.dispatchedSortId = 0;
    this.dispatchedCoefficients = null;
    this.pendingCoefficients = null;
    this.desiredCoefficients = null;
    this.appliedCoefficients = null;
    this.ready = false;
    this.failed = false;
    this.disposed = false;
    this.failureMessage = null;
    this.sortsCompleted = 0;
    this.sortsApplied = 0;
    this.sortsDiscarded = 0;
    this.lastSortTimeMs = 0;
    this.waiter = null;
    this.watchdogTimer = null;

    worker.onmessage = (event) => this.handleMessage(event);
    worker.onmessageerror = () => {
      this.fail('worker message deserialization error');
    };
    worker.onerror = (event) => {
      this.fail(event.message || 'worker load or runtime error');
    };

    // Worker failure normally arrives as error/messageerror, but a silently
    // hung worker must not leave deterministic capture promises pending
    // forever. Bound both initial readiness and each accepted sort request.
    this.armWatchdog('initialization');
  }

  clearWatchdog() {
    if (this.watchdogTimer !== null) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  armWatchdog(reason) {
    this.clearWatchdog();
    this.watchdogTimer = setTimeout(() => {
      this.watchdogTimer = null;
      this.fail(`sort worker timeout during ${reason}`);
    }, SORT_WORKER_TIMEOUT_MS);
  }

  settleWaiter() {
    if (!this.waiter) return;
    const waiter = this.waiter;
    this.waiter = null;
    waiter.resolve();
  }

  settleWaiterIfApplied() {
    if (this.waiter && coefficientsEqual(this.waiter.coefficients, this.appliedCoefficients)) {
      this.settleWaiter();
    }
  }

  ensureWaiter(coefficients) {
    if (this.waiter && coefficientsEqual(this.waiter.coefficients, coefficients)) {
      return this.waiter.promise;
    }

    // A newer distinct camera supersedes the older wait. Resolving the older
    // promise here keeps latest-wins cancellation from leaking or hanging
    // promises for camera states that are no longer required.
    this.settleWaiter();

    let resolve;
    const promise = new Promise((resolvePromise) => {
      resolve = resolvePromise;
    });
    this.waiter = {
      coefficients: copyCoefficients(coefficients),
      promise,
      resolve
    };
    return promise;
  }

  updatePendingSnapshot() {
    if (!this.desiredCoefficients || coefficientsEqual(this.desiredCoefficients, this.appliedCoefficients)) {
      this.pendingCoefficients = null;
      return;
    }

    if (!this.ready && !this.inFlight) {
      // A first-frame request can arrive before the worker has finished
      // initializing. It is genuinely pending even though nothing is in flight.
      this.pendingCoefficients = copyCoefficients(this.desiredCoefficients);
      return;
    }

    this.pendingCoefficients =
      this.inFlight && !coefficientsEqual(this.desiredCoefficients, this.dispatchedCoefficients) ?
        copyCoefficients(this.desiredCoefficients) :
        null;
  }

  fail(message) {
    if (this.failed || this.disposed) return;
    this.clearWatchdog();
    this.failed = true;
    this.ready = false;
    this.inFlight = false;
    this.pendingCoefficients = null;
    this.failureMessage = String(message || 'unknown sort worker error');
    console.error('skin sort worker error:', this.failureMessage);
    this.settleWaiter();
    try {
      this.worker.terminate();
    } catch (_error) {
      // Termination is best-effort; the controller is already disabled.
    }
  }

  handleMessage(event) {
    const data = event.data;

    if (this.failed || this.disposed) return;

    if (data.type === 'ready') {
      this.clearWatchdog();
      this.ready = true;
      this.dispatchDesiredIfNeeded();
      return;
    }

    if (data.type === 'error') {
      this.fail(data.message || 'worker reported an error');
      return;
    }

    if (data.type !== 'sorted') return;

    if (!this.inFlight || data.sortId !== this.dispatchedSortId) {
      // The protocol is serialized, so a mismatched id means buffer ownership
      // can no longer be proved. Disable sorting rather than risking use of a
      // stale or aliased buffer.
      this.fail(`sort protocol error: unexpected sortId ${data.sortId}`);
      return;
    }

    let sorted;
    try {
      sorted = new Float32Array(data.orderBuffer);
    } catch (error) {
      this.fail(error && error.message ? error.message : error);
      return;
    }
    if (sorted.length !== this.count) {
      this.fail(`sort protocol error: expected ${this.count} indices, got ${sorted.length}`);
      return;
    }

    const completedCoefficients = this.dispatchedCoefficients;
    this.clearWatchdog();
    this.inFlight = false;
    this.dispatchedCoefficients = null;
    this.pendingCoefficients = null;
    this.sortsCompleted += 1;
    this.lastSortTimeMs = Number.isFinite(data.sortTimeMs) ? data.sortTimeMs : 0;

    const exactMatch = coefficientsEqual(this.desiredCoefficients, completedCoefficients);
    const displayAlreadyMatchesDesired = coefficientsEqual(this.desiredCoefficients, this.appliedCoefficients);
    if (exactMatch || !displayAlreadyMatchesDesired) {
      // Swap the sorted buffer into the attribute; the previously displayed
      // buffer becomes the spare. The attribute array object is replaced, so
      // bump the version for a full re-upload on the next render. When this
      // is not an exact match it is only an interactive intermediate; the
      // newest desired coefficients are still dispatched below.
      this.spare = this.orderAttribute.array;
      this.orderAttribute.array = sorted;
      this.orderAttribute.needsUpdate = true;
      this.appliedCoefficients = completedCoefficients;
      this.sortsApplied += 1;
    } else {
      // The camera returned to the exact order already on screen while this
      // sort was running. Applying the stale completion would strictly make
      // the display worse, so only recycle its buffer as the spare.
      this.spare = sorted;
      this.sortsDiscarded += 1;
    }

    this.settleWaiterIfApplied();
    this.dispatchDesiredIfNeeded();
  }

  dispatch(coefficients) {
    if (!this.spare || this.spare.length !== this.count) {
      this.fail('sort protocol error: no spare index buffer available');
      return false;
    }

    const buffer = this.spare.buffer;
    this.spare = null; // ownership transfers to the worker with the buffer
    this.sortId += 1;
    this.dispatchedSortId = this.sortId;
    this.dispatchedCoefficients = copyCoefficients(coefficients);
    this.inFlight = true;

    try {
      this.worker.postMessage({
        type: 'sort',
        sortId: this.sortId,
        coefficients: this.dispatchedCoefficients,
        orderBuffer: buffer
      }, [buffer]);
    } catch (error) {
      this.fail(error && error.message ? error.message : error);
      return false;
    }

    this.armWatchdog(`sort ${this.dispatchedSortId}`);
    this.updatePendingSnapshot();
    return true;
  }

  dispatchDesiredIfNeeded() {
    this.updatePendingSnapshot();
    if (!this.ready || this.failed || this.disposed || this.inFlight) return false;
    if (!this.desiredCoefficients || coefficientsEqual(this.desiredCoefficients, this.appliedCoefficients)) {
      return false;
    }
    return this.dispatch(this.desiredCoefficients);
  }

  // Called once per frame with the third row of the splat model-view matrix.
  // Exact equality skip: sorting is a pure function of these coefficients,
  // so identical input means identical output and the sort can be skipped.
  // Returns undefined when no sort is needed/available; otherwise returns a
  // Promise that resolves when these coefficients are applied, when they are
  // superseded by a newer camera, or when the worker fails. It never rejects.
  requestSort(inputCoefficients) {
    if (this.failed || this.disposed) return undefined;

    const coefficients = copyCoefficients(inputCoefficients);
    this.desiredCoefficients = coefficients;

    if (this.waiter && !coefficientsEqual(this.waiter.coefficients, coefficients)) {
      this.settleWaiter();
    }

    // The currently displayed order already exactly matches this camera. An
    // unrelated older sort may still be in flight, but it will be discarded
    // on completion because it no longer matches desiredCoefficients.
    if (coefficientsEqual(this.appliedCoefficients, coefficients)) {
      this.updatePendingSnapshot();
      return undefined;
    }

    if (!this.ready) {
      // First-sort-before-ready is a queued latest request, not a dropped
      // request. The ready message dispatches it even if no further frame
      // callback ever arrives.
      this.updatePendingSnapshot();
      return this.ensureWaiter(coefficients);
    }

    if (this.inFlight) {
      this.updatePendingSnapshot();
      return this.ensureWaiter(coefficients);
    }

    if (!this.dispatchDesiredIfNeeded()) {
      return undefined;
    }
    return this.ensureWaiter(coefficients);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.clearWatchdog();
    this.settleWaiter();
    this.worker.terminate();
  }
}

export async function createSplatLayer({ renderer, manifest }) {
  const splatUrl = new URL(manifest.splatUrl, window.location.href).href;

  const splatBuffer = await fetchSplatBuffer(splatUrl);
  const parsed = new SPZLoader().parse(splatBuffer);
  const geometry = parsed && typeof parsed.then === 'function' ? await parsed : parsed;
  if (!geometry || typeof geometry.getAttribute !== 'function') {
    throw new Error('skin: SPZ parser did not return BufferGeometry');
  }
  let attributes;
  try {
    attributes = validateSplatGeometry(geometry);
  } catch (error) {
    geometry.dispose();
    throw error;
  }
  const { count } = attributes;

  const maxTextureSize = renderer.capabilities.maxTextureSize;
  const textureWidth = Math.min(TEXTURE_WIDTH_CANDIDATE, maxTextureSize);
  const textureHeight = Math.ceil(count / textureWidth);
  if (textureWidth < 1024 || textureHeight > maxTextureSize) {
    geometry.dispose();
    throw new Error(`skin: WebGL2 texture size limit ${maxTextureSize} cannot hold ${count} splats`);
  }

  const textures = createSplatTextures(attributes, count, textureWidth);

  // The positions copy for the worker is transferred, not cloned twice: the
  // slice is the single worker-side copy used for depth computation.
  const workerPositions = attributes.position.array.slice(0, count * 3);

  // Drop all references to the parsed SPZ geometry so the CPU-side attribute
  // arrays (positions/covariance/color, ~40 MB) can be garbage collected.
  // Nothing was ever uploaded from these buffers; textures were packed above.
  geometry.dispose();
  for (const key of Object.keys(geometry.attributes)) {
    geometry.deleteAttribute(key);
  }

  const instancedGeometry = new THREE.InstancedBufferGeometry();
  instancedGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
    -2, -2, 0,
    2, -2, 0,
    2, 2, 0,
    -2, 2, 0
  ]), 3));
  instancedGeometry.setIndex([0, 1, 2, 0, 2, 3]);
  instancedGeometry.instanceCount = count;

  const initialOrder = new Float32Array(count);
  for (let i = 0; i < count; i += 1) initialOrder[i] = i;
  const orderAttribute = new THREE.InstancedBufferAttribute(initialOrder, 1);
  orderAttribute.setUsage(THREE.DynamicDrawUsage);
  instancedGeometry.setAttribute('splatIndex', orderAttribute);

  const uniforms = {
    uCenters: { value: textures.centers },
    uCovarianceA: { value: textures.covarianceA },
    uCovarianceB: { value: textures.covarianceB },
    uColors: { value: textures.colors },
    uViewport: { value: new THREE.Vector2(1, 1) },
    uFocal: { value: new THREE.Vector2(1, 1) },
    uTextureWidth: { value: textureWidth },
    uDim: { value: 1.0 }
  };

  const material = new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms,
    vertexShader,
    fragmentShader,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.NormalBlending
  });

  const mesh = new THREE.Mesh(instancedGeometry, material);
  mesh.frustumCulled = false;
  mesh.raycast = () => {};
  // Splats form the environment backdrop: they must composite before the
  // graph's transparent nodes and edges within three's transparent pass.
  mesh.renderOrder = -1;

  const root = new THREE.Group();
  root.name = 'splatRoot';
  root.position.fromArray(manifest.splatRoot.position);
  root.quaternion.fromArray(manifest.splatRoot.quaternion).normalize();
  root.scale.setScalar(manifest.splatRoot.uniformScale);
  root.add(mesh);

  // Force the texture uploads now (one-time hitch, background of an already
  // interactive graph) so texture.onUpdate releases the CPU copies before
  // the first frame ever renders.
  const uploadTextures = [textures.centers, textures.covarianceA, textures.covarianceB, textures.colors];
  try {
    for (const texture of uploadTextures) {
      renderer.initTexture(texture);
    }
  } catch (error) {
    for (const texture of uploadTextures) texture.dispose();
    material.dispose();
    instancedGeometry.dispose();
    throw error;
  }

  // --- sort worker -------------------------------------------------------
  let sortController = null;
  let workerSetupFailed = false;
  if (window.Worker) {
    try {
      const worker = new Worker(new URL('./splat-sort.worker.js', import.meta.url));
      sortController = new SplatSortController(worker, count, orderAttribute);
      worker.postMessage({
        type: 'init',
        count,
        positionsBuffer: workerPositions.buffer
      }, [workerPositions.buffer]);
    } catch (error) {
      workerSetupFailed = true;
      if (sortController) {
        sortController.dispose();
        sortController = null;
      }
      console.error('skin: sort worker creation failed, rendering unsorted', error);
    }
  } else {
    workerSetupFailed = true;
  }

  // --- per-frame hook ------------------------------------------------------
  const modelView = new THREE.Matrix4();
  const drawingBufferSize = new THREE.Vector2();
  let lastRequestedCoefficients = null;

  function updateViewportUniforms(camera) {
    renderer.getDrawingBufferSize(drawingBufferSize);
    uniforms.uViewport.value.copy(drawingBufferSize);
    uniforms.uFocal.value.set(
      drawingBufferSize.x * 0.5 * camera.projectionMatrix.elements[0],
      drawingBufferSize.y * 0.5 * camera.projectionMatrix.elements[5]
    );
  }

  // Returns undefined when sorting is unavailable or the displayed order
  // already exactly matches this camera. Otherwise returns a Promise<void>
  // that fulfills after the matching sort is applied, after that camera is
  // superseded by a newer request, or after worker failure/disposal. The
  // promise has no rejection path, so fire-and-forget use is safe.
  function frame(camera) {
    // Projection/fov and drawing-buffer pixel ratio can change without a
    // window resize event (notably deterministic capture and cinematic
    // cameras). Refreshing here costs two vector writes and guarantees the
    // render immediately after this hook uses the current focal length.
    updateViewportUniforms(camera);
    camera.updateMatrixWorld();
    root.updateMatrixWorld();
    // Third row of the splat model-view matrix: view-space z as a linear
    // function of splat-local position. This is the exact input the counting
    // sort consumes, so exact equality is a correct skip test.
    modelView.multiplyMatrices(camera.matrixWorldInverse, mesh.matrixWorld);
    const e = modelView.elements;
    const coefficients = [e[2], e[6], e[10], e[14]];
    lastRequestedCoefficients = coefficients;
    if (!sortController) return undefined;
    return sortController.requestSort(coefficients);
  }

  function dispose() {
    if (sortController) sortController.dispose();
    for (const texture of [textures.centers, textures.covarianceA, textures.covarianceB, textures.colors]) {
      texture.dispose();
    }
    material.dispose();
    instancedGeometry.dispose();
    if (root.parent) root.parent.remove(root);
  }

  function setAppearance(opts) {
    if (!opts || typeof opts !== 'object') return;
    if (Number.isFinite(opts.dim)) {
      uniforms.uDim.value = opts.dim;
    }
    if (Array.isArray(opts.position) && opts.position.length === 3) {
      root.position.fromArray(opts.position);
    }
    if (Array.isArray(opts.quaternion) && opts.quaternion.length === 4) {
      root.quaternion.fromArray(opts.quaternion).normalize();
    }
    if (Number.isFinite(opts.uniformScale) && opts.uniformScale > 0) {
      root.scale.setScalar(opts.uniformScale);
    }
    root.updateMatrixWorld();
  }

  return {
    root,
    frame,
    updateViewportUniforms,
    setAppearance,
    dispose,
    getStatus() {
      const controller = sortController;
      let sortMode = 'unsorted-no-worker';
      if (controller) {
        if (controller.failed) {
          sortMode = 'worker-error';
        } else if (!controller.ready) {
          sortMode = 'worker-initializing';
        } else if (controller.inFlight) {
          sortMode = controller.pendingCoefficients ? 'worker-sorting+pending' : 'worker-sorting';
        } else if (controller.pendingCoefficients) {
          sortMode = 'worker-pending';
        } else {
          sortMode = 'worker-ready';
        }
      }

      return {
        splatCount: count,
        sorted: controller ? controller.sortsApplied > 0 : false,
        workerReady: controller ? controller.ready : false,
        inFlight: controller ? controller.inFlight : false,
        pendingSort: Boolean(controller && controller.pendingCoefficients),
        sortsCompleted: controller ? controller.sortsCompleted : 0,
        sortsApplied: controller ? controller.sortsApplied : 0,
        sortsDiscarded: controller ? controller.sortsDiscarded : 0,
        lastSortTimeMs: controller ? controller.lastSortTimeMs : 0,
        sortMode,
        workerFailed: workerSetupFailed || Boolean(controller && controller.failed),
        workerFailureMessage: controller ? controller.failureMessage : null,
        lastRequestedCoefficientsApplied: Boolean(
          controller && coefficientsEqual(controller.appliedCoefficients, lastRequestedCoefficients)
        )
      };
    }
  };
}
