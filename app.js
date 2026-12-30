"use strict";

/* Free personal edition — the image never leaves this tab.
   No upload, no analytics, no account. The file is read with the
   browser File API, processed in memory and downloaded as a Blob.
   The only network traffic is the one-time VAE model download in
   "Deep re-render" mode (models only, never the image). */

const $ = (id) => document.getElementById(id);
const dropzone = $("dropzone"), fileInput = $("fileInput"), workspace = $("workspace");
const fileError = $("fileError"), progressWrap = $("progressWrap");

let state = {
  file: null, buffer: null, bitmap: null, url: null,
  cleanedBlob: null, cleanedName: null, outputMime: null,
  stats: null, cleanedReport: null, busy: false,
};

const MAX_BYTES = 50 * 1024 * 1024;
const MAX_PIXELS = 40_000_000;
const ACCEPTED = new Set(["image/png", "image/jpeg", "image/webp"]);

/* ---------------- helpers ---------------- */
function showError(msg) {
  fileError.textContent = msg; fileError.hidden = !msg;
}
function setProgress(pct, label) {
  if (pct === null) { progressWrap.hidden = true; return; }
  progressWrap.hidden = false;
  $("progressFill").style.width = `${Math.round(pct * 100)}%`;
  $("progressLabel").textContent = label;
}
const fmtBytes = (n) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`;
const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Deterministic seeded RNG so the same file + settings always give the same clean copy.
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

/* ---------------- metadata scanning ---------------- */
// Byte-scan for known markers. A heuristic report, not a parser guarantee —
// the byte-level strip below removes whole chunks/segments, and the
// re-scan of the output is what we report on.
function scanBytes(buffer) {
  const bytes = new Uint8Array(buffer);
  const ascii = (needle) => {
    const n = [...needle].map((c) => c.charCodeAt(0));
    outer: for (let i = 0; i <= bytes.length - n.length; i++) {
      for (let j = 0; j < n.length; j++) if (bytes[i + j] !== n[j]) continue outer;
      return true;
    }
    return false;
  };
  const found = [];
  if (ascii("C2PA")) found.push("C2PA");
  if (ascii("Exif") || ascii("http://ns.adobe.com/xap/1.0/")) found.push("EXIF / XMP");
  if (ascii("Adobe") && ascii("Photoshop")) found.push("Adobe metadata");
  if (ascii("icc") || ascii("ICC_PROFILE")) found.push("ICC profile");
  if (ascii("XML:") || ascii("<x:xmpmeta")) found.push("XMP packet");
  return found;
}
function listPngChunks(buffer) {
  const b = new Uint8Array(buffer);
  if (b.length < 8 || b[0] !== 0x89 || b[1] !== 0x50) return [];
  const names = []; let p = 8;
  while (p + 12 <= b.length) {
    const len = (b[p] << 24 | b[p + 1] << 16 | b[p + 2] << 8 | b[p + 3]) >>> 0;
    names.push(String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]));
    if (names[names.length - 1] === "IEND") break;
    p += 12 + len;
    if (len > b.length) break;
  }
  return names;
}
function listJpegSegments(buffer) {
  const b = new Uint8Array(buffer);
  if (b.length < 2 || b[0] !== 0xFF || b[1] !== 0xD8) return [];
  const names = []; let p = 2;
  while (p + 1 < b.length) {
    if (b[p] !== 0xFF) break;
    let m = b[p + 1];
    while (m === 0xFF) m = b[++p + 1]; // fill bytes
    if (m === 0xD9) { names.push("EOI"); break; }
    if (m === 0xDA) { names.push("SOS (image data)"); break; } // scan data follows
    const len = (b[p + 2] << 8) | b[p + 3];
    names.push(`0x${m.toString(16).toUpperCase().padStart(2, "0")}`);
    p += 2 + len;
  }
  return names;
}
function reportFor(buffer, mime) {
  const markers = scanBytes(buffer);
  const detail = mime === "image/png" ? `PNG chunks: ${listPngChunks(buffer).join(", ") || "?"}` :
    mime === "image/jpeg" ? `JPEG segments: ${listJpegSegments(buffer).join(", ") || "?"}` :
    "WebP chunks (RIFF container)";
  return {
    markers,
    text: markers.length
      ? `⚠ Found: ${markers.join(" · ")} (metadata present).\n${detail}`
      : `✓ No C2PA / EXIF / XMP / ICC markers found.\n${detail}`,
  };
}

/* ---------------- byte-level metadata strip (pixel-perfect) ---------------- */
function stripPng(buffer) {
  const b = new Uint8Array(buffer);
  if (b.length < 8 || b[0] !== 0x89) throw new Error("Not a PNG file.");
  const KEEP = new Set(["IHDR", "PLTE", "IDAT", "IEND"]);
  const out = [b.slice(0, 8)]; let p = 8;
  while (p + 12 <= b.length) {
    const len = (b[p] << 24 | b[p + 1] << 16 | b[p + 2] << 8 | b[p + 3]) >>> 0;
    const name = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
    if (KEEP.has(name)) out.push(b.slice(p, p + 12 + len));
    if (name === "IEND") break;
    p += 12 + len;
    if (len > b.length) break;
  }
  return new Uint8Array(out.reduce((a, c) => a.concat([...c]), []));
}
function stripJpeg(buffer) {
  const b = new Uint8Array(buffer);
  if (b.length < 2 || b[0] !== 0xFF || b[1] !== 0xD8) throw new Error("Not a JPEG file.");
  // Keep only image-structure segments. Drop APPn (EXIF/XMP/ICC/Adobe/C2PA),
  // COM and any other non-essential segment. SOS + entropy data kept verbatim.
  const out = [b.slice(0, 2)]; let p = 2;
  while (p + 1 < b.length) {
    if (b[p] !== 0xFF) throw new Error("Unexpected JPEG structure; use pixel-clean mode.");
    let m = b[p + 1];
    while (m === 0xFF) m = b[++p + 1];
    if (m === 0xD9) { out.push(b.slice(p, p + 2)); break; }
    if (m === 0xDA) { out.push(b.slice(p)); break; } // SOS: rest is scan data + EOI
    const len = (b[p + 2] << 8) | b[p + 3];
    const keep = m === 0xDB || m === 0xC0 || m === 0xC2 || m === 0xC4 || m === 0xCC ||
      m === 0xDD || m === 0xE0; // DQT, SOF0/2, DHT, DAC, DRI, JFIF APP0
    if (keep) out.push(b.slice(p, p + 2 + len));
    p += 2 + len;
  }
  return new Uint8Array(out.reduce((a, c) => a.concat([...c]), []));
}
function stripWebp(buffer) {
  const b = new Uint8Array(buffer);
  if (b.length < 12 || String.fromCharCode(...b.slice(0, 4)) !== "RIFF" || String.fromCharCode(...b.slice(8, 12)) !== "WEBP") {
    throw new Error("Not a WebP file.");
  }
  const out = [b.slice(0, 12)]; let p = 12;
  while (p + 8 <= b.length) {
    const name = String.fromCharCode(...b.slice(p, p + 4));
    const size = (b[p + 4] | b[p + 5] << 8 | b[p + 6] << 16 | b[p + 7] << 24) >>> 0;
    const chunk = b.slice(p, p + 8 + size);
    if (name === "EXIF" || name === "XMP " || name === "ICCP") {
      // dropped entirely
    } else if (name === "VP8X" && size >= 10) {
      // Clear the ICC (bit 5), EXIF (bit 3) and XMP (bit 2) flags in the
      // 10-byte VP8X payload so the header no longer claims them.
      const fixed = chunk.slice(); fixed[8] &= ~(0x20 | 0x08 | 0x04);
      out.push(fixed);
    } else {
      out.push(chunk);
    }
    p += 8 + size + (size % 2); // chunks are padded to even sizes
  }
  return new Uint8Array(out.reduce((a, c) => a.concat([...c]), []));
}
function stripMetadataBytes(buffer, mime) {
  if (mime === "image/png") return stripPng(buffer);
  if (mime === "image/jpeg") return stripJpeg(buffer);
  if (mime === "image/webp") return stripWebp(buffer);
  throw new Error(`Byte-level stripping is not supported for ${mime}.`);
}

/* ---------------- multi-stage pixel cleaning ---------------- */
// Stage 1 (here): sub-pixel resampling — scaling out and back breaks the
// fixed pixel-grid alignment a fixed-phase signal relies on.
// Stages 2+: CleanCore (clean.js) runs 8x8 DCT mid-frequency perturbation
// plus adaptive noise, repeated for the preset's pass count. It runs in
// a Web Worker when possible, falling back to the main thread.
function resampleToImageData(bitmap, scale) {
  const w = bitmap.width, h = bitmap.height;
  const canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  if (scale > 1.001) {
    const scaled = document.createElement("canvas");
    scaled.width = Math.max(1, Math.round(w * scale));
    scaled.height = Math.max(1, Math.round(h * scale));
    const sctx = scaled.getContext("2d");
    sctx.imageSmoothingEnabled = true;
    sctx.imageSmoothingQuality = "high";
    sctx.drawImage(bitmap, 0, 0, scaled.width, scaled.height);
    ctx.drawImage(scaled, 0, 0, w, h);
  } else {
    ctx.drawImage(bitmap, 0, 0);
  }
  return ctx.getImageData(0, 0, w, h);
}

function runCleanInWorker(input, presetName, seed, onProgress) {
  return new Promise((resolve, reject) => {
    let worker;
    try { worker = new Worker("clean-worker.js"); }
    catch { reject(new Error("worker-unavailable")); return; }
    let settled = false;
    const fail = (err) => { if (!settled) { settled = true; worker.terminate(); reject(err); } };
    worker.onerror = () => fail(new Error("worker-unavailable"));
    worker.onmessage = (event) => {
      const msg = event.data;
      if (msg.type === "progress") onProgress(msg.fraction, msg.label);
      else if (msg.type === "result") {
        if (!settled) { settled = true; worker.terminate(); resolve(new ImageData(new Uint8ClampedArray(msg.buffer), msg.width, msg.height)); }
      } else if (msg.type === "error") fail(new Error(msg.message));
    };
    worker.postMessage(
      { width: input.width, height: input.height, preset: presetName, seed, buffer: input.data.buffer.slice(0) },
      [],
    );
  });
}

async function cleanImageDataAsync(input, presetName, onProgress) {
  if (typeof CleanCore === "undefined") throw new Error("Cleaning engine failed to load (clean.js).");
  const seed = `${input.width}x${input.height}:${presetName}:${input.data.length}`;
  try {
    return await runCleanInWorker(input, presetName, seed, onProgress);
  } catch (err) {
    if (err.message !== "worker-unavailable") throw err;
    // Worker blocked (e.g. file:// in some browsers): same code, main thread.
    return CleanCore.cleanImageData(input, presetName, seed, onProgress);
  }
}


function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src; s.onload = resolve; s.onerror = () => reject(new Error(`Could not load ${src}`));
    document.head.appendChild(s);
  });
}
let vaeRuntimePromise = null;
async function ensureOrt() {
  if (window.ort) return;
  if (!vaeRuntimePromise) {
    vaeRuntimePromise = loadScript("https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.min.js")
      .then(() => {
        if (!window.ort) throw new Error("ONNX Runtime failed to initialise.");
        ort.env.wasm.wasmPaths = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/";
        ort.env.wasm.numThreads = Math.min(4, navigator.hardwareConcurrency || 2);
      });
  }
  await vaeRuntimePromise;
}

function compareStats(a, b) {
  let sumAbs = 0, maxDelta = 0, changed = 0, sumSq = 0;
  const n = a.data.length / 4;
  for (let i = 0; i < a.data.length; i += 4) {
    let d = 0;
    for (let c = 0; c < 3; c++) {
      const delta = Math.abs(a.data[i + c] - b.data[i + c]);
      d = Math.max(d, delta); sumAbs += delta; sumSq += delta * delta;
    }
    maxDelta = Math.max(maxDelta, d);
    if (d > 0) changed++;
  }
  const mse = sumSq / (n * 3);
  return {
    mean: sumAbs / (n * 3), max: maxDelta, pct: (changed / n) * 100,
    psnr: mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse),
  };
}

/* ---------------- file handling ---------------- */
function radioValue(name) { return document.querySelector(`input[name="${name}"]:checked`).value; }

async function loadFile(file) {
  showError("");
  if (!ACCEPTED.has(file.type)) { showError(`Unsupported type “${file.type || "unknown"}”. Use PNG, JPG or WebP.`); return; }
  if (file.size > MAX_BYTES) { showError(`File is ${fmtBytes(file.size)} — over the 50 MB limit.`); return; }
  state.file = file; state.cleanedBlob = null; state.stats = null; state.cleanedReport = null;
  $("downloadBtn").disabled = true; $("verifyBtn").disabled = true;
  $("cleanImg").removeAttribute("src"); $("cleanReport").textContent = "Not processed yet.";
  $("stats").hidden = true;
  $("fileName").textContent = file.name;
  $("fileMeta").textContent = `${file.type} · ${fmtBytes(file.size)}`;
  workspace.hidden = false;
  try {
    state.buffer = await file.arrayBuffer();
    state.bitmap = await createImageBitmap(file);
    if (state.bitmap.width * state.bitmap.height > MAX_PIXELS) {
      showError(`Image is ${state.bitmap.width}×${state.bitmap.height} (${(state.bitmap.width * state.bitmap.height / 1e6).toFixed(1)} MP) — over the 40 MP limit.`);
      return;
    }
    if (state.url) URL.revokeObjectURL(state.url);
    state.url = URL.createObjectURL(file);
    $("origImg").src = state.url;
    $("origDims").textContent = `${state.bitmap.width} × ${state.bitmap.height}`;
    $("cleanDims").textContent = `${state.bitmap.width} × ${state.bitmap.height}`;
    const report = reportFor(state.buffer, file.type);
    $("origReport").textContent = report.text;
    setProgress(null);
  } catch (err) {
    showError(`Could not decode this file in the browser (${err.message}). Try PNG or JPEG.`);
  }
}

function outputName(mime) {
  const ext = mime === "image/png" ? "png" : mime === "image/jpeg" ? "jpg" : "webp";
  return state.file.name.replace(/\.[^.]+$/, "") + `_clean.${ext}`;
}

async function encodeCanvas(canvas, mime, quality = 1.0) {
  return new Promise((resolve) => {
    if (mime === "image/png") canvas.toBlob(resolve, mime);
    else canvas.toBlob((b) => resolve(b), mime, quality);
  }).then((blob) => {
    if (!blob) throw new Error(`Browser cannot encode ${mime} here — choose PNG instead.`);
    return blob;
  });
}

/* Shared finish step for every pixel-changing mode: encode, drop any
   APP/ICC segment the browser encoder adds, re-scan, report. */
async function encodeAndFinish(canvas, outputMime, quality, statsBase, startedAt, extraReport) {
  setProgress(0.94, `Encoding ${outputMime} at quality ${quality}…`);
  let blob = await encodeCanvas(canvas, outputMime, quality);
  if (outputMime === "image/jpeg") {
    // The browser JPEG encoder writes an ICC APP2 segment; drop every
    // APPn except JFIF APP0 so the download is truly metadata-free.
    try {
      const stripped = stripMetadataBytes(await blob.arrayBuffer(), "image/jpeg");
      blob = new Blob([stripped], { type: "image/jpeg" });
    } catch { /* keep the encoded blob if stripping unexpectedly fails */ }
  }
  state.cleanedBlob = blob;
  state.cleanedName = outputName(outputMime);
  state.stats = { ...statsBase, size: blob.size, elapsed: ((performance.now() - startedAt) / 1000).toFixed(1) };
  $("cleanImg").src = canvas.toDataURL(outputMime, quality);
  const buf = await blob.arrayBuffer();
  state.cleanedReport = reportFor(buf, outputMime);
  state.stats.meta = state.cleanedReport.markers.length ? "markers remain" : "none found";
  const psnrWarn = statsBase.psnr !== Infinity && statsBase.psnr < 38
    ? `\n⚠ PSNR ${statsBase.psnr.toFixed(1)} dB is below 38 dB — visible change is likely. Try a gentler setting.`
    : "";
  $("cleanReport").textContent = state.cleanedReport.text + extraReport + psnrWarn;
}

async function processFile() {
  if (!state.file || state.busy) return;
  state.busy = true;
  $("processBtn").disabled = true; $("downloadBtn").disabled = true;
  const mode = radioValue("mode"), strength = radioValue("strength");
  const fmt = radioValue("format");
  const outputMime = fmt === "original" ? state.file.type : fmt;
  state.outputMime = outputMime;
  try {
    if (mode === "metadata") {
      setProgress(0.5, "Stripping metadata bytes (pixels untouched)…");
      const stripped = stripMetadataBytes(state.buffer, state.file.type);
      state.cleanedBlob = new Blob([stripped], { type: state.file.type });
      state.outputMime = state.file.type;
      state.cleanedName = outputName(state.file.type);
      const buf = await state.cleanedBlob.arrayBuffer();
      state.cleanedReport = reportFor(buf, state.file.type);
      $("cleanImg").src = URL.createObjectURL(state.cleanedBlob);
      $("cleanReport").textContent = state.cleanedReport.text;
      state.stats = { mean: 0, max: 0, pct: 0, psnr: Infinity, size: state.cleanedBlob.size, meta: state.cleanedReport.markers.length ? "markers remain" : "none found" };
    } else if (mode === "vae") {
      const levelName = radioValue("vaeLevel");
      const level = VAE_LEVELS[levelName] || VAE_LEVELS.standard;
      const startedAt = performance.now();
      const elapsed = () => ((performance.now() - startedAt) / 1000).toFixed(1);
      const trueOriginal = resampleToImageData(state.bitmap, 1.0);
      if (typeof Vae === "undefined") throw new Error("VAE engine failed to load (vae.js).");
      setProgress(0.02, "Loading ONNX Runtime…");
      await ensureOrt();
      setProgress(0.05, "Preparing VAE models…");
      const cleaned = await Vae.vaeRender(trueOriginal, levelName, (p, label) =>
        setProgress(0.03 + p * 0.89, `${label}… ${elapsed()}s`), window.ort);
      const s = compareStats(trueOriginal, cleaned);
      const canvas = document.createElement("canvas");
      canvas.width = cleaned.width; canvas.height = cleaned.height;
      canvas.getContext("2d").putImageData(cleaned, 0, 0);
      await encodeAndFinish(canvas, outputMime, 1.0, s, startedAt,
        `\nVAE re-render: ${levelName} · ${level.passes} pass(es), latent noise σ=${level.noise}. Model weights run locally; your image never left this tab.`);
    } else {
      const preset = (typeof CleanCore !== "undefined" && CleanCore.PRESETS[strength]) || {};
      const startedAt = performance.now();
      const elapsed = () => ((performance.now() - startedAt) / 1000).toFixed(1);
      // Decode, break pixel-grid alignment, then DCT + noise passes.
      setProgress(0.03, "Resampling (breaking pixel-grid alignment)…");
      const trueOriginal = resampleToImageData(state.bitmap, 1.0);
      const original = resampleToImageData(state.bitmap, preset.resample || 1.008);
      const cleaned = await cleanImageDataAsync(original, strength, (p, label) =>
        setProgress(0.08 + p * 0.84, `${label}… ${elapsed()}s`));
      const s = compareStats(trueOriginal, cleaned); // vs the true original, resampling included
      const canvas = document.createElement("canvas");
      canvas.width = cleaned.width; canvas.height = cleaned.height;
      canvas.getContext("2d").putImageData(cleaned, 0, 0);
      const quality = outputMime === "image/png" ? 1.0 : (preset.quality ?? 1.0);
      await encodeAndFinish(canvas, outputMime, quality, s, startedAt,
        `\nPreset: ${strength} · ${preset.passes ?? "?"} passes · re-encoded at quality ${quality}.`);
    }
    $("statMean").textContent = state.stats.mean.toFixed(2) + " / 255";
    $("statMax").textContent = `${state.stats.max} / 255`;
    $("statPct").textContent = state.stats.pct.toFixed(1) + "%";
    $("statPsnr").textContent = state.stats.psnr === Infinity ? "∞ (pixel-perfect)" : `${state.stats.psnr.toFixed(1)} dB`;
    $("statSize").textContent = fmtBytes(state.stats.size);
    $("statMeta").textContent = state.stats.meta;
    $("statElapsed").textContent = state.stats.elapsed ? `${state.stats.elapsed}s` : "—";
    $("stats").hidden = false;
    $("downloadBtn").disabled = false; $("verifyBtn").disabled = false;
    setProgress(null);
  } catch (err) {
    showError(`Processing failed: ${err.message}`);
    setProgress(null);
  } finally {
    state.busy = false; $("processBtn").disabled = false;
  }
}

function downloadCleaned() {
  if (!state.cleanedBlob) return;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(state.cleanedBlob);
  a.download = state.cleanedName;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

async function verifyDownloaded() {
  if (!state.cleanedBlob) return;
  const buf = await state.cleanedBlob.arrayBuffer();
  const report = reportFor(buf, state.outputMime);
  $("cleanReport").textContent = report.text + "\n(Re-scanned the exact bytes that will be downloaded.)";
  state.stats.meta = report.markers.length ? "markers remain" : "none found";
  $("statMeta").textContent = state.stats.meta;
}

/* ---------------- wiring ---------------- */
dropzone.addEventListener("click", () => fileInput.click());
dropzone.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fileInput.click(); } });
fileInput.addEventListener("change", () => { if (fileInput.files[0]) loadFile(fileInput.files[0]); fileInput.value = ""; });
["dragenter", "dragover"].forEach((ev) => dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.add("dragging"); }));
["dragleave", "drop"].forEach((ev) => dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.remove("dragging"); }));
dropzone.addEventListener("drop", (e) => { const f = e.dataTransfer.files[0]; if (f) loadFile(f); });
document.addEventListener("paste", (e) => {
  const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith("image/"));
  if (item) loadFile(item.getAsFile());
});
document.querySelectorAll('input[name="mode"]').forEach((r) => r.addEventListener("change", () => {
  const mode = radioValue("mode");
  $("strengthField").hidden = mode !== "perturb";
  $("vaeField").hidden = mode !== "vae";
  const dim = mode === "metadata" ? ".45" : "1";
  $("strengthField").style.opacity = dim; $("vaeField").style.opacity = dim;
}));
$("processBtn").addEventListener("click", processFile);
$("downloadBtn").addEventListener("click", downloadCleaned);
$("verifyBtn").addEventListener("click", verifyDownloaded);
$("resetBtn").addEventListener("click", () => {
  if (state.url) URL.revokeObjectURL(state.url);
  state = { file: null, buffer: null, bitmap: null, url: null, cleanedBlob: null, cleanedName: null, outputMime: null, stats: null, cleanedReport: null, busy: false };
  workspace.hidden = true; showError("");
});
