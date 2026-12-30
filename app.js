"use strict";

/* Free personal edition — everything below runs only in this tab.
   No fetch(), no upload, no analytics. The file is read with the
   browser File API, processed in memory and downloaded as a Blob. */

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

/* ---------------- pixel perturbation ---------------- */
// Broadband, sensor-like noise whose amplitude follows local texture:
// flat regions get a fraction of the noise that detailed regions get.
// Per-pixel: one shared luminance term + a smaller per-channel term,
// so colour stays natural. Alpha is never touched.
const STRENGTHS = {
  gentle:   { base: 0.35, flat: 0.35 },
  standard: { base: 0.80, flat: 0.45 },
  strong:   { base: 1.60, flat: 0.55 },
};
async function perturbImageData(src, strengthName, onProgress) {
  const cfg = STRENGTHS[strengthName] || STRENGTHS.standard;
  const { width, height } = src;
  const out = new ImageData(new Uint8ClampedArray(src.data), width, height);
  const TILE = 16;
  // 1) local texture (grayscale std-dev) per tile
  const tilesX = Math.ceil(width / TILE), tilesY = Math.ceil(height / TILE);
  const sigma = new Float32Array(tilesX * tilesY);
  for (let ty = 0; ty < tilesY; ty++) {
    for (let tx = 0; tx < tilesX; tx++) {
      let sum = 0, sum2 = 0, n = 0;
      for (let y = ty * TILE; y < Math.min(height, (ty + 1) * TILE); y++) {
        for (let x = tx * TILE; x < Math.min(width, (tx + 1) * TILE); x++) {
          const i = (y * width + x) * 4;
          const g = 0.299 * src.data[i] + 0.587 * src.data[i + 1] + 0.114 * src.data[i + 2];
          sum += g; sum2 += g * g; n++;
        }
      }
      const mean = sum / n, variance = Math.max(0, sum2 / n - mean * mean);
      const texture = Math.min(1.5, Math.sqrt(variance) / 18); // 0 = flat, 1.5 = busy
      sigma[ty * tilesX + tx] = cfg.base * (cfg.flat + (1 - cfg.flat) * Math.min(1, texture));
    }
  }
  // 2) apply noise, in row bands so the UI can show progress
  const gauss = makeGaussian(mulberry32(hashString(`${width}x${height}:${strengthName}:${src.data.length}`)));
  const BAND = 128;
  for (let y0 = 0; y0 < height; y0 += BAND) {
    const y1 = Math.min(height, y0 + BAND);
    for (let y = y0; y < y1; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        const s = sigma[Math.floor(y / TILE) * tilesX + Math.floor(x / TILE)];
        const lum = gauss() * s * 0.85;
        out.data[i]     = src.data[i]     + lum + gauss() * s * 0.35;
        out.data[i + 1] = src.data[i + 1] + lum + gauss() * s * 0.35;
        out.data[i + 2] = src.data[i + 2] + lum + gauss() * s * 0.35;
        out.data[i + 3] = src.data[i + 3]; // alpha untouched
      }
    }
    if (onProgress) { onProgress(y1 / height); await new Promise((r) => requestAnimationFrame(r)); }
  }
  return out;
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

async function encodeCanvas(canvas, mime) {
  return new Promise((resolve, reject) => {
    if (mime === "image/png") canvas.toBlob(resolve, mime);
    else canvas.toBlob((b) => resolve(b), mime, 1.0); // maximum quality
  }).then((blob) => {
    if (!blob) throw new Error(`Browser cannot encode ${mime} here — choose PNG instead.`);
    return blob;
  });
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
    } else {
      // Decode into ImageData at native resolution, perturb, re-encode.
      const canvas = document.createElement("canvas");
      canvas.width = state.bitmap.width; canvas.height = state.bitmap.height;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(state.bitmap, 0, 0);
      const original = ctx.getImageData(0, 0, canvas.width, canvas.height);
      setProgress(0.05, "Applying texture-matched perturbation…");
      const cleaned = await perturbImageData(original, strength, (p) => setProgress(0.05 + p * 0.8, `Applying texture-matched perturbation… ${Math.round(p * 100)}%`));
      const s = compareStats(original, cleaned);
      ctx.putImageData(cleaned, 0, 0);
      setProgress(0.92, `Encoding ${outputMime} at maximum quality…`);
      const blob = await encodeCanvas(canvas, outputMime);
      state.cleanedBlob = blob;
      state.cleanedName = outputName(outputMime);
      state.stats = { ...s, size: blob.size };
      // Preview from the in-memory result (same pixels as the file, just displayed).
      $("cleanImg").src = canvas.toDataURL(outputMime, 1.0);
      // Verify what metadata actually made it into the encoded file.
      const buf = await blob.arrayBuffer();
      state.cleanedReport = reportFor(buf, outputMime);
      state.stats.meta = state.cleanedReport.markers.length ? "markers remain" : "none found";
      $("cleanReport").textContent = state.cleanedReport.text + "\nPixel perturbation applied (see stats below).";
    }
    $("statMean").textContent = state.stats.mean.toFixed(2) + " / 255";
    $("statMax").textContent = `${state.stats.max} / 255`;
    $("statPct").textContent = state.stats.pct.toFixed(1) + "%";
    $("statPsnr").textContent = state.stats.psnr === Infinity ? "∞ (pixel-perfect)" : `${state.stats.psnr.toFixed(1)} dB`;
    $("statSize").textContent = fmtBytes(state.stats.size);
    $("statMeta").textContent = state.stats.meta;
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
  $("strengthField").style.opacity = radioValue("mode") === "metadata" ? ".45" : "1";
}));
$("processBtn").addEventListener("click", processFile);
$("downloadBtn").addEventListener("click", downloadCleaned);
$("verifyBtn").addEventListener("click", verifyDownloaded);
$("resetBtn").addEventListener("click", () => {
  if (state.url) URL.revokeObjectURL(state.url);
  state = { file: null, buffer: null, bitmap: null, url: null, cleanedBlob: null, cleanedName: null, outputMime: null, stats: null, cleanedReport: null, busy: false };
  workspace.hidden = true; showError("");
});
