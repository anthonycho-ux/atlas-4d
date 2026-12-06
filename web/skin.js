// Atlas 4D skin orchestrator.
//
// This module is loaded exclusively through dynamic import() from app.js, and
// only when the skin is explicitly enabled via `?skin=1` or an allowlisted
// skin id. When the skin is off (the default), zero bytes of this module, the
// splat layer, the worker, or the .spz asset are ever fetched.
//
// Hard guarantees:
//   - The skin never blocks graph rendering: everything here runs after the
//     graph is already interactive, and any failure resolves to a clean
//     disabled/failed state with all resources disposed.
//   - Assets are self-hosted local files only. `?skin=` never accepts URLs,
//     paths, or arbitrary ids; it is a lookup key into SKIN_ALLOWLIST.
//   - The manifest is validated against a strict versioned schema with
//     unknown keys rejected at every level. The heavy splat layer itself is
//     dynamically imported only after the id and manifest validate.

const DEFAULT_SKIN_ID = 'chisel-4d-mindmap';

// The complete set of loadable skins. Values are local manifest paths,
// resolved relative to the page. Anything not in this map is not a skin.
const SKIN_ALLOWLIST = new Map([
  ['chisel-4d-mindmap', './skin/manifest.json']
]);

// Owned by app.js (set on context loss, cleared after a sustained clean
// run); skin.js only reads it.
const CRASH_FLAG_KEY = 'atlas4d.glCrash';

// Conservative mobile policy for this milestone: no decimation and no
// covariance hacks, only a DPR cap while the skin is active.
const MOBILE_DPR_CAP = 1.5;
const MOBILE_RE = /Mobi|Android|iPhone|iPad|iPod/i;
const MANIFEST_FETCH_TIMEOUT_MS = 15000;

export function resolveSkinId(param) {
  if (param === '1' || param === 'true' || param === 'worldlabs') return DEFAULT_SKIN_ID;
  if (SKIN_ALLOWLIST.has(param)) return param;
  return null;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function validateLocalUrl(value, key) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
    throw new Error(`skin manifest: ${key} must be a non-empty short string`);
  }
  // Self-hosted local files only: relative paths inside the site, no scheme,
  // no host, no absolute paths, no traversal.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) || value.startsWith('//') ||
      value.startsWith('/') || value.includes('..') || value.startsWith('\\')) {
    throw new Error(`skin manifest: ${key} must be a local relative path`);
  }
  if (!/^[./a-zA-Z0-9_-]+$/.test(value)) {
    throw new Error(`skin manifest: ${key} contains disallowed characters`);
  }
  return value;
}

function validateVector3(value, key) {
  if (!Array.isArray(value) || value.length !== 3 || !value.every(isFiniteNumber)) {
    throw new Error(`skin manifest: ${key} must be an array of 3 finite numbers`);
  }
  return value;
}

function validateQuaternion(value, key) {
  if (!Array.isArray(value) || value.length !== 4 || !value.every(isFiniteNumber)) {
    throw new Error(`skin manifest: ${key} must be an array of 4 finite numbers`);
  }
  const length = Math.hypot(value[0], value[1], value[2], value[3]);
  if (length < 0.5 || length > 2.0) {
    throw new Error(`skin manifest: ${key} must be approximately unit length`);
  }
  return value;
}

const MANIFEST_TOP_KEYS = new Set(['version', 'assetId', 'splatUrl', 'splatRoot']);
const SPLAT_ROOT_KEYS = new Set(['position', 'quaternion', 'uniformScale']);

// Strict tiny manifest schema. Unknown keys are rejected at every level.
export function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('skin manifest: not an object');
  }
  for (const key of Object.keys(manifest)) {
    if (!MANIFEST_TOP_KEYS.has(key)) {
      throw new Error(`skin manifest: unknown key "${key}"`);
    }
  }
  if (manifest.version !== 1) {
    throw new Error('skin manifest: version must be 1');
  }
  if (typeof manifest.assetId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(manifest.assetId)) {
    throw new Error('skin manifest: assetId must be a lowercase slug');
  }
  validateLocalUrl(manifest.splatUrl, 'splatUrl');

  const root = manifest.splatRoot;
  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    throw new Error('skin manifest: splatRoot must be an object');
  }
  for (const key of Object.keys(root)) {
    if (!SPLAT_ROOT_KEYS.has(key)) {
      throw new Error(`skin manifest: unknown splatRoot key "${key}"`);
    }
  }
  validateVector3(root.position, 'splatRoot.position');
  validateQuaternion(root.quaternion, 'splatRoot.quaternion');
  if (!isFiniteNumber(root.uniformScale) || root.uniformScale <= 0 || root.uniformScale > 1000) {
    throw new Error('skin manifest: splatRoot.uniformScale must be a positive finite number');
  }
  // The schema enforces uniformScale rather than a full matrix so the shader
  // covariance transform stays exact (see splat-layer.js).
  return manifest;
}

async function fetchManifest(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), MANIFEST_FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, { cache: 'no-store', signal: controller.signal });
    if (!response.ok) throw new Error(`skin manifest HTTP ${response.status}`);
    let parsed;
    try {
      parsed = await response.json();
    } catch (_error) {
      throw new Error('skin manifest: invalid JSON');
    }
    return validateManifest(parsed);
  } catch (error) {
    if (controller.signal.aborted) throw new Error('skin manifest: load timed out');
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

// Entry point called by app.js via dynamic import. Resolves to a handle:
//   { status: 'ready', frame, updateViewportUniforms, dispose, getStatus }
//   { status: 'disabled', reason }
// Throws only for unexpected internal errors; expected asset/validation
// failures also produce a thrown error so the caller can resolve 'failed',
// but never after partially mutating the scene without cleanup.
export async function initSkin({ renderer, scene, camera, skinParam, appearance = null }) {
  const skinId = resolveSkinId(skinParam);
  if (!skinId) {
    console.warn(`skin: "${skinParam}" is not an allowlisted skin id; skin disabled`);
    return { status: 'disabled', reason: 'not-allowlisted' };
  }

  // Crash-loop guard: while app.js's session flag is present, even an
  // explicitly requested skin stays off. app.js clears that flag only after a
  // sustained clean run, so a later reload may retry the skin.
  try {
    if (sessionStorage.getItem(CRASH_FLAG_KEY)) {
      console.warn('skin: disabled for this tab session after a WebGL context loss');
      return { status: 'disabled', reason: 'context-loss-crash-flag' };
    }
  } catch (_error) {
    // sessionStorage can be unavailable (private modes); treat as no flag.
  }

  const manifestUrl = SKIN_ALLOWLIST.get(skinId);
  const manifest = await fetchManifest(manifestUrl);
  if (manifest.assetId !== skinId) {
    throw new Error(`skin: manifest assetId "${manifest.assetId}" does not match requested id "${skinId}"`);
  }

  // Import the heavy layer only after the id and manifest have both validated.
  // In particular, an invalid `?skin=` id fetches this small orchestrator but
  // never fetches splat-layer.js, the worker, the manifest, or the SPZ asset.
  const { createSplatLayer } = await import('./splat-layer.js');

  // Conservative mobile DPR policy while the skin is active.
  let previousPixelRatio = null;
  const restorePixelRatio = () => {
    if (previousPixelRatio !== null) {
      renderer.setPixelRatio(previousPixelRatio);
      renderer.setSize(window.innerWidth, window.innerHeight);
      previousPixelRatio = null;
    }
  };
  if (MOBILE_RE.test(navigator.userAgent || '')) {
    previousPixelRatio = renderer.getPixelRatio();
    if (previousPixelRatio > MOBILE_DPR_CAP) {
      renderer.setPixelRatio(MOBILE_DPR_CAP);
      renderer.setSize(window.innerWidth, window.innerHeight);
    } else {
      previousPixelRatio = null;
    }
  }

  let layer = null;
  try {
    layer = await createSplatLayer({ renderer, manifest });
    scene.add(layer.root);
    if (appearance && typeof layer.setAppearance === 'function') {
      layer.setAppearance(appearance);
    }
    layer.updateViewportUniforms(camera);
  } catch (error) {
    if (layer) {
      try { layer.dispose(); } catch (_disposeError) { /* best effort */ }
    }
    restorePixelRatio();
    throw error;
  }

  // Focal length derives from the drawing-buffer size and the projection
  // matrix. app.js owns the single resize listener and calls the exposed
  // updateViewportUniforms hook directly after resizing the renderer, so there
  // is no listener-ordering assumption and no second resize dispatch here.

  // The frame hook must never throw into the app's render loop: a skin fault
  // disables future skin work but leaves graph rendering untouched. The layer
  // contract is undefined or a never-rejecting Promise<void>; preserve that
  // return value so deterministic capture can await ordering while ordinary
  // animation ignores it. The catch is defensive isolation for older/broken
  // layer implementations, not part of the expected contract.
  let frameFailed = false;
  const safeFrame = (frameCamera = camera) => {
    if (frameFailed) return undefined;
    try {
      const result = layer.frame(frameCamera);
      if (result && typeof result.then === 'function') {
        return result.catch((error) => {
          frameFailed = true;
          console.error('skin: frame hook disabled after asynchronous error', error);
        });
      }
      return result;
    } catch (error) {
      frameFailed = true;
      console.error('skin: frame hook disabled after error', error);
      return undefined;
    }
  };

  const handle = {
    status: 'ready',
    skinId,
    frame: safeFrame,
    updateViewportUniforms: () => layer.updateViewportUniforms(camera),
    getStatus: () => ({ ...layer.getStatus(), frameFailed }),
    dispose: () => {
      layer.dispose();
      restorePixelRatio();
    }
  };
  return handle;
}
