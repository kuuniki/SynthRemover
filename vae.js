/* ---------------- deep re-render (Stable Diffusion VAE) ----------------
   A watermark baked into pixel/frequency patterns survives noise and
   DCT tweaks because those leave the signal's structure intact. Passing
   the image through a generative VAE (encode to latent, decode back)
   regenerates the pixels through a learned image manifold instead —
   the original signal does not survive the round-trip. The image is
   never uploaded; only the ~161 MB of model weights are downloaded
   once and cached in the browser. Verified convention for this export
   (endman100/stable-diffusion-v1-5-onnx): input [-1,1], raw mu, no
   0.18215 scaling, output [-1,1]. */
// Deterministic seeded RNG (same helpers as app.js, kept local so this
// module runs standalone, including in tests).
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

const VAE_MODEL_BASE = "https://huggingface.co/endman100/stable-diffusion-v1-5-onnx/resolve/main/";
const VAE_LEVELS = {
  light:    { passes: 1, noise: 0.25 },
  standard: { passes: 1, noise: 0.45 },
  heavy:    { passes: 2, noise: 0.60 },
};
const VAE_TILE = 256, VAE_OVERLAP = 32; // small tiles keep fp32 activations phone-sized
let vaeSessionPromise = null;

async function fetchModelBuffer(name, onProgress) {
  const url = VAE_MODEL_BASE + name;
  try {
    const cache = await caches.open("vae-models-v1");
    const hit = await cache.match(url);
    if (hit) return await hit.arrayBuffer();
  } catch { /* Cache Storage unavailable (e.g. file://) — download every time */ }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Model download failed (${res.status}) for ${name}.`);
  const total = Number(res.headers.get("content-length")) || 0;
  const reader = res.body.getReader();
  const chunks = []; let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); received += value.length;
    if (onProgress) onProgress(total ? received / total : 0);
  }
  const buf = new Uint8Array(received);
  let at = 0; for (const c of chunks) { buf.set(c, at); at += c.length; }
  try {
    const cache = await caches.open("vae-models-v1");
    await cache.put(url, new Response(buf.slice()));
  } catch { /* caching is best-effort */ }
  return buf.buffer;
}
async function vaeSessions(ORT, onProgress) {
  if (!vaeSessionPromise) {
    vaeSessionPromise = (async () => {
      const make = async (buf) => {
        try { return await ORT.InferenceSession.create(buf, { executionProviders: ["webgpu", "wasm"] }); }
        catch { return await ORT.InferenceSession.create(buf, { executionProviders: ["wasm"] }); }
      };
      // One model at a time: peak memory stays at one weights buffer plus
      // one session, not both (phones reload the tab when they run out).
      let encBuf = await fetchModelBuffer("vae_encoder.onnx", (p) => onProgress && onProgress(p * 0.5, "Downloading VAE encoder (once, then cached)…"));
      const encoder = await make(encBuf);
      encBuf = null;
      let decBuf = await fetchModelBuffer("vae_decoder.onnx", (p) => onProgress && onProgress(0.5 + p * 0.5, "Downloading VAE decoder (once, then cached)…"));
      const decoder = await make(decBuf);
      decBuf = null;
      return { encoder, decoder };
    })().catch((err) => { vaeSessionPromise = null; throw err; });
  }
  return vaeSessionPromise;
}

function extractTile(src, x0, y0, w, h) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const sRow = ((y0 + y) * src.width + x0) * 4, dRow = y * w * 4;
    data.set(src.data.subarray(sRow, sRow + w * 4), dRow);
  }
  return { data, width: w, height: h };
}
// VAE needs multiples of 8; replicate edge pixels to pad.
function padTo8(tile) {
  const w = Math.max(8, Math.ceil(tile.width / 8) * 8), h = Math.max(8, Math.ceil(tile.height / 8) * 8);
  if (w === tile.width && h === tile.height) return tile;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(tile.height - 1, y);
    for (let x = 0; x < w; x++) {
      const sx = Math.min(tile.width - 1, x);
      const s = (sy * tile.width + sx) * 4, d = (y * w + x) * 4;
      data[d] = tile.data[s]; data[d + 1] = tile.data[s + 1]; data[d + 2] = tile.data[s + 2]; data[d + 3] = 255;
    }
  }
  return { data, width: w, height: h };
}
function toNCHWMinusOne(tile) {
  const { width: w, height: h, data } = tile;
  const arr = new Float32Array(3 * w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4, a = data[i + 3] / 255;
    // Composite on white so transparency does not become black smears.
    for (let c = 0; c < 3; c++) arr[c * w * h + y * w + x] = (data[i + c] * a + 255 * (1 - a)) / 127.5 - 1;
  }
  return arr;
}
function fromNCHWMinusOne(arr, w, h) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const d = (y * w + x) * 4;
    for (let c = 0; c < 3; c++) data[d + c] = Math.round(Math.min(1, Math.max(-1, arr[c * w * h + y * w + x])) * 127.5 + 127.5);
    data[d + 3] = 255;
  }
  return { data, width: w, height: h };
}
async function runVaeTile(ORT, sessions, tile, noise, gauss) {
  const padded = padTo8(tile);
  const encOut = await sessions.encoder.run({ sample: new ORT.Tensor("float32", toNCHWMinusOne(padded), [1, 3, padded.height, padded.width]) });
  const lp = encOut[Object.keys(encOut)[0]]; // latent_parameters [1,8,lh,lw]
  const lh = lp.dims[2], lw = lp.dims[3];
  const latent = new Float32Array(4 * lh * lw);
  for (let c = 0; c < 4; c++) {
    const srcOff = c * lh * lw, dstOff = c * lh * lw;
    for (let i = 0; i < lh * lw; i++) latent[dstOff + i] = lp.data[srcOff + i] + noise * gauss();
  }
  const decOut = await sessions.decoder.run({ latent_sample: new ORT.Tensor("float32", latent, [1, 4, lh, lw]) });
  const sample = decOut[Object.keys(decOut)[0]];
  const decoded = fromNCHWMinusOne(sample.data, sample.dims[3], sample.dims[2]); // (width, height)
  return extractTile(decoded, 0, 0, tile.width, tile.height); // un-pad
}
async function vaePass(ORT, sessions, src, levelName, pass, onProgress) {
  const { noise } = VAE_LEVELS[levelName];
  const gauss = makeGaussian(mulberry32(hashString(`${src.width}x${src.height}:${levelName}:pass${pass}`)));
  const sum = new Float32Array(src.width * src.height * 3), wsum = new Float32Array(src.width * src.height);
  const stepX = Math.max(1, VAE_TILE - VAE_OVERLAP), stepY = stepX;
  const originsX = [], originsY = [];
  for (let x = 0; x < src.width; x += stepX) originsX.push(x);
  for (let y = 0; y < src.height; y += stepY) originsY.push(y);
  const totalTiles = originsX.length * originsY.length;
  let done = 0;
  for (const y0 of originsY) {
    for (const x0 of originsX) {
      const tw = Math.min(VAE_TILE, src.width - x0), th = Math.min(VAE_TILE, src.height - y0);
      const tile = extractTile(src, x0, y0, tw, th);
      const out = await runVaeTile(ORT, sessions, tile, noise, gauss);
      const ramp = VAE_OVERLAP / 2;
      for (let y = 0; y < th; y++) {
        const wy = Math.min(1, Math.min(y, th - 1 - y, ramp) / ramp);
        for (let x = 0; x < tw; x++) {
          const wx = Math.min(1, Math.min(x, tw - 1 - x, ramp) / ramp);
          const wgt = Math.max(0.001, wx * wy);
          const gi = ((y0 + y) * src.width + (x0 + x)) * 3, ti = (y * tw + x) * 4;
          sum[gi] += out.data[ti] * wgt; sum[gi + 1] += out.data[ti + 1] * wgt; sum[gi + 2] += out.data[ti + 2] * wgt;
          wsum[(y0 + y) * src.width + (x0 + x)] += wgt;
        }
      }
      done++;
      if (onProgress) onProgress(done / totalTiles);
    }
  }
  const data = new Uint8ClampedArray(src.width * src.height * 4);
  for (let i = 0; i < src.width * src.height; i++) {
    const w = Math.max(wsum[i], 1e-6), d = i * 4;
    data[d] = Math.round(sum[i * 3] / w); data[d + 1] = Math.round(sum[i * 3 + 1] / w); data[d + 2] = Math.round(sum[i * 3 + 2] / w);
    data[d + 3] = src.data[d + 3]; // original alpha kept
  }
  return { data, width: src.width, height: src.height };
}
async function vaeRender(input, levelName, onProgress, ORT) {
  const level = VAE_LEVELS[levelName] || VAE_LEVELS.standard;
  const sessions = await vaeSessions(ORT, (p, label) => onProgress && onProgress(p * 0.15, label));
  let current = input;
  for (let pass = 1; pass <= level.passes; pass++) {
    current = await vaePass(ORT, sessions, current, levelName, pass, (p) =>
      onProgress && onProgress(0.15 + ((pass - 1) + p) / level.passes * 0.85, `VAE re-render pass ${pass}/${level.passes} (latent noise σ=${level.noise})`));
  }
  return current;
}

globalThis.Vae = { VAE_LEVELS, vaeRender };
