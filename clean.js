"use strict";

/* Multi-stage pixel cleaning core. Runs identically on the main thread
   (fallback) and inside clean-worker.js. No DOM, no network.
   Pipeline per preset: 8x8 DCT mid-frequency perturbation + adaptive
   sensor-like noise, repeated for `passes` rounds. The sub-pixel
   resampling stage lives in app.js (it needs a canvas). */

function hashString(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function makeGaussian(rng) {
  let spare = null;
  return () => {
    if (spare !== null) { const v = spare; spare = null; return v; }
    let u = 0, v = 0;
    do { u = rng() * 2 - 1; v = rng() * 2 - 1; } while (u * u + v * v >= 1 || u * u + v * v === 0);
    const mag = Math.sqrt(-2 * Math.log(u * u + v * v) / (u * u + v * v));
    spare = v * mag; return u * mag;
  };
}

const PRESETS = {
  subtle:     { passes: 1, dctDelta: 2, noiseBase: 0.8, noiseFlat: 0.40, quality: 1.00, resample: 1.002 },
  standard:   { passes: 2, dctDelta: 4, noiseBase: 1.8, noiseFlat: 0.45, quality: 1.00, resample: 1.008 },
  strong:     { passes: 3, dctDelta: 6, noiseBase: 3.0, noiseFlat: 0.50, quality: 1.00, resample: 1.015 },
  aggressive: { passes: 3, dctDelta: 8, noiseBase: 4.0, noiseFlat: 0.55, quality: 0.90, resample: 1.020 },
};

/* ---- orthonormal 8x8 DCT, separable ---- */
const DCT_COS = new Float32Array(64); // [u][x]
const DCT_CU = new Float32Array(8);
for (let u = 0; u < 8; u++) {
  DCT_CU[u] = u === 0 ? 1 / Math.sqrt(8) : Math.sqrt(2 / 8);
  for (let x = 0; x < 8; x++) DCT_COS[u * 8 + x] = Math.cos(((2 * x + 1) * u * Math.PI) / 16);
}
function dct8x8(src, dst) {
  const tmp = new Float32Array(64);
  for (let y = 0; y < 8; y++) {
    for (let u = 0; u < 8; u++) {
      let s = 0;
      for (let x = 0; x < 8; x++) s += src[y * 8 + x] * DCT_COS[u * 8 + x];
      tmp[y * 8 + u] = s * DCT_CU[u];
    }
  }
  for (let v = 0; v < 8; v++) {
    for (let u = 0; u < 8; u++) {
      let s = 0;
      for (let y = 0; y < 8; y++) s += tmp[y * 8 + u] * DCT_COS[v * 8 + y];
      dst[v * 8 + u] = s * DCT_CU[v];
    }
  }
}
/* Inverse: the DCT basis matrix is orthogonal but NOT symmetric, so the
   inverse must apply the transposed basis (Phi^T), not Phi again. */
function idct8x8(src, dst) {
  const tmp = new Float32Array(64);
  for (let v = 0; v < 8; v++) {
    for (let x = 0; x < 8; x++) {
      let s = 0;
      for (let u = 0; u < 8; u++) s += src[v * 8 + u] * DCT_COS[u * 8 + x] * DCT_CU[u];
      tmp[v * 8 + x] = s;
    }
  }
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      let s = 0;
      for (let v = 0; v < 8; v++) s += tmp[v * 8 + x] * DCT_COS[v * 8 + y] * DCT_CU[v];
      dst[y * 8 + x] = s;
    }
  }
}
function freqWeight(u, v) {
  const f = u + v;
  if (f <= 1) return 0;          // DC + lowest frequencies: keep brightness/colour
  if (f <= 3) return 0.5;
  if (f <= 7) return 1.0;        // mid frequencies: where fixed-phase signals hide
  return 0.6;                    // high frequencies: moderate
}

/* Perturb one 8x8 block in YCbCr. Edge blocks replicate the edge pixel. */
function perturbBlock(data, width, height, bx, by, gauss, deltaScale) {
  const Y = new Float32Array(64), Cb = new Float32Array(64), Cr = new Float32Array(64);
  let ySum = 0, ySum2 = 0;
  for (let dy = 0; dy < 8; dy++) {
    const yy = Math.min(height - 1, by + dy);
    for (let dx = 0; dx < 8; dx++) {
      const xx = Math.min(width - 1, bx + dx);
      const i = (yy * width + xx) * 4;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const yv = 0.299 * r + 0.587 * g + 0.114 * b;
      Y[dy * 8 + dx] = yv - 128;
      Cb[dy * 8 + dx] = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b - 128;
      Cr[dy * 8 + dx] = 0.5 * r - 0.418688 * g - 0.081312 * b; // centred (128 - 128)
      ySum += yv; ySum2 += yv * yv;
    }
  }
  const std = Math.sqrt(Math.max(0, ySum2 / 64 - (ySum / 64) ** 2));
  const texture = Math.min(1, Math.max(0.15, 0.15 + 0.85 * (std / 18)));
  const planes = [
    { arr: Y, scale: deltaScale * texture },
    { arr: Cb, scale: deltaScale * texture * 0.8 },
    { arr: Cr, scale: deltaScale * texture * 0.8 },
  ];
  for (const { arr, scale } of planes) {
    const coeff = new Float32Array(64);
    dct8x8(arr, coeff);
    for (let v = 0; v < 8; v++) {
      for (let u = 0; u < 8; u++) {
        const w = freqWeight(u, v);
        if (w > 0) coeff[v * 8 + u] += gauss() * scale * w;
      }
    }
    idct8x8(coeff, arr);
  }
  for (let dy = 0; dy < 8; dy++) {
    const yy = by + dy;
    if (yy >= height) continue;
    for (let dx = 0; dx < 8; dx++) {
      const xx = bx + dx;
      if (xx >= width) continue;
      const i = (yy * width + xx) * 4;
      const yv = Y[dy * 8 + dx] + 128;
      const cbv = Cb[dy * 8 + dx]; // centred: value - 128
      const crv = Cr[dy * 8 + dx]; // centred: value - 128
      data[i]     = yv + 1.402 * crv;
      data[i + 1] = yv - 0.344136 * cbv - 0.714136 * crv;
      data[i + 2] = yv + 1.772 * cbv;
      // alpha untouched
    }
  }
}

function dctPerturb(data, width, height, preset, seed, onProgress) {
  const gauss = makeGaussian(mulberry32(seed));
  const blocksX = Math.ceil(width / 8), blocksY = Math.ceil(height / 8);
  for (let by = 0; by < blocksY; by++) {
    for (let bx = 0; bx < blocksX; bx++) {
      perturbBlock(data, width, height, bx * 8, by * 8, gauss, preset.dctDelta);
    }
    if (onProgress) onProgress((by + 1) / blocksY);
  }
}

function addAdaptiveNoise(data, width, height, preset, seed, onProgress) {
  const TILE = 16;
  const tilesX = Math.ceil(width / TILE), tilesY = Math.ceil(height / TILE);
  const sigma = new Float32Array(tilesX * tilesY);
  for (let ty = 0; ty < tilesY; ty++) {
    for (let tx = 0; tx < tilesX; tx++) {
      let sum = 0, sum2 = 0, n = 0;
      for (let y = ty * TILE; y < Math.min(height, (ty + 1) * TILE); y++) {
        for (let x = tx * TILE; x < Math.min(width, (tx + 1) * TILE); x++) {
          const i = (y * width + x) * 4;
          const g = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
          sum += g; sum2 += g * g; n++;
        }
      }
      const texture = Math.min(1, Math.sqrt(Math.max(0, sum2 / n - (sum / n) ** 2)) / 18);
      sigma[ty * tilesX + tx] = preset.noiseBase * (preset.noiseFlat + (1 - preset.noiseFlat) * texture);
    }
  }
  const gauss = makeGaussian(mulberry32(seed));
  const BAND = 128;
  for (let y0 = 0; y0 < height; y0 += BAND) {
    const y1 = Math.min(height, y0 + BAND);
    for (let y = y0; y < y1; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        const s = sigma[Math.floor(y / TILE) * tilesX + Math.floor(x / TILE)];
        const lum = gauss() * s * 0.85;
        data[i]     += lum + gauss() * s * 0.45;
        data[i + 1] += lum + gauss() * s * 0.45;
        data[i + 2] += lum + gauss() * s * 0.45;
      }
    }
    if (onProgress) onProgress(Math.min(1, y1 / height));
  }
}

/* Clean an ImageData-like {data, width, height}. The input is not mutated.
   onProgress(fraction 0..1, stageLabel) is called throughout. */
function cleanImageData(input, presetName, seedString, onProgress) {
  const preset = PRESETS[presetName] || PRESETS.standard;
  const out = {
    data: new Uint8ClampedArray(input.data),
    width: input.width, height: input.height,
  };
  const baseSeed = hashString(seedString);
  for (let pass = 1; pass <= preset.passes; pass++) {
    const passSeed = (baseSeed + pass * 0x9E3779B9) >>> 0;
    const span = 1 / preset.passes;
    dctPerturb(out.data, out.width, out.height, preset, passSeed,
      (p) => onProgress && onProgress((pass - 1 + p * 0.5) * span, `Pass ${pass}/${preset.passes} · DCT frequency perturbation`));
    addAdaptiveNoise(out.data, out.width, out.height, preset, (passSeed ^ 0x51ED) >>> 0,
      (p) => onProgress && onProgress((pass - 1 + 0.5 + p * 0.5) * span, `Pass ${pass}/${preset.passes} · texture-matched noise`));
  }
  return out;
}

globalThis.CleanCore = { PRESETS, cleanImageData, hashString };
