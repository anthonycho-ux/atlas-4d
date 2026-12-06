'use strict';

// Splat depth-sort worker for the Atlas 4D skin layer.
//
// Classic (non-module) worker so it resolves without import maps, which do not
// apply inside workers in all engines. Self-contained: no imports.
//
// Protocol (ping-pong buffer ownership, one sort in flight, latest-wins):
//   main -> worker  { type: 'init', count, positionsBuffer }   (transferred)
//   worker -> main  { type: 'ready', count }
//   main -> worker  { type: 'sort', sortId, coefficients, orderBuffer }  (transferred)
//   worker -> main  { type: 'sorted', sortId, orderBuffer, minDepth, maxDepth, sortTimeMs }  (transferred back)
//   worker -> main  { type: 'error', message }
//
// `coefficients` is the third row [m20, m21, m22, m23] of the splat model-view
// matrix (camera.matrixWorldInverse * splatRoot.matrixWorld), computed on the
// main thread so the worker never needs to know about scene transforms.
// `orderBuffer` is count * 4 bytes; results are written as Float32 indices
// (exact for count < 2^24, asserted by the main thread) farthest-to-nearest.

const BIN_COUNT = 4096;
const MAX_FLOAT_INDEX_COUNT = 16777216; // 2^24

let count = 0;
let centers = null;
let depths = null;
const bins = new Uint32Array(BIN_COUNT);
const offsets = new Uint32Array(BIN_COUNT);

function validateSortMessage(coefficients, orderBuffer) {
  if (!Array.isArray(coefficients) || coefficients.length !== 4 ||
      !coefficients.every((value) => Number.isFinite(value))) {
    throw new Error('sort message: coefficients must be four finite numbers');
  }
  if (!(orderBuffer instanceof ArrayBuffer) || orderBuffer.byteLength !== count * 4) {
    throw new Error(`sort message: orderBuffer must be exactly ${count * 4} bytes`);
  }
}

function sortSplats(coefficients, sortId, orderBuffer) {
  validateSortMessage(coefficients, orderBuffer);
  const startedAt = performance.now();
  const order = new Float32Array(orderBuffer);
  const [m20, m21, m22, m23] = coefficients;

  let minDepth = Infinity;
  let maxDepth = -Infinity;

  let renderableCount = 0;
  for (let i = 0; i < count; i += 1) {
    const i3 = i * 3;
    // Positive depth is in front of the camera; larger means farther away.
    const depth = -(m20 * centers[i3] + m21 * centers[i3 + 1] + m22 * centers[i3 + 2] + m23);
    depths[i] = depth;
    // The vertex shader culls centers at depth <= 0.01. Keep those splats
    // out of the quantization range so behind-camera geometry cannot compress
    // all visible depths into a few counting bins. Culled splats still emit
    // exactly one index below, preserving the index-permutation protocol.
    if (depth > 0.01) {
      renderableCount += 1;
      if (depth < minDepth) minDepth = depth;
      if (depth > maxDepth) maxDepth = depth;
    }
  }

  if (renderableCount === 0) {
    minDepth = 0;
    maxDepth = 0;
  }
  const range = Math.max(maxDepth - minDepth, 0.0001);
  bins.fill(0);

  // Invert the bin so ascending output order is farthest-to-nearest.
  for (let i = 0; i < count; i += 1) {
    let bin = 0;
    if (depths[i] > 0.01) {
      const normalized = Math.min(1, Math.max(0, (depths[i] - minDepth) / range));
      bin = BIN_COUNT - 1 - Math.floor(normalized * (BIN_COUNT - 1));
    }
    depths[i] = bin;
    bins[bin] += 1;
  }

  let sum = 0;
  for (let i = 0; i < BIN_COUNT; i += 1) {
    offsets[i] = sum;
    sum += bins[i];
  }

  for (let i = 0; i < count; i += 1) {
    const bin = depths[i];
    order[offsets[bin]] = i;
    offsets[bin] += 1;
  }

  self.postMessage({
    type: 'sorted',
    sortId,
    orderBuffer,
    minDepth,
    maxDepth,
    sortTimeMs: performance.now() - startedAt
  }, [orderBuffer]);
}

self.onmessage = (event) => {
  const data = event.data;

  try {
    if (data.type === 'init') {
      if (!Number.isInteger(data.count) || data.count <= 0 || data.count >= MAX_FLOAT_INDEX_COUNT) {
        throw new Error(`init message: unsupported splat count ${data.count}`);
      }
      if (!(data.positionsBuffer instanceof ArrayBuffer) ||
          data.positionsBuffer.byteLength !== data.count * 3 * 4) {
        throw new Error('init message: positionsBuffer byte length does not match count');
      }
      count = data.count;
      centers = new Float32Array(data.positionsBuffer);
      depths = new Float32Array(count);
      self.postMessage({ type: 'ready', count });
      return;
    }

    if (data.type === 'sort' && centers !== null) {
      sortSplats(data.coefficients, data.sortId, data.orderBuffer);
    }
  } catch (error) {
    self.postMessage({
      type: 'error',
      message: error && error.stack ? error.stack : String(error)
    });
  }
};
