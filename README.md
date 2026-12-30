# SynthRemover — free personal version

A browser-only SynthID / C2PA cleaner. Drop in a PNG, JPG or WebP, and it
strips C2PA/EXIF/XMP metadata and applies a subtle, texture-matched pixel
perturbation aimed at frequency-domain watermark signals — entirely in the
tab. **No uploads, no account, no credits, no server, no build step.**

## Run it

Open `index.html` in a browser. That's it — all three files
(`index.html`, `styles.css`, `app.js`) are plain static files.

## Host it without your PC

Push this repo to any static host; no backend is needed:

- **Cloudflare Pages:** connect the repo, framework preset “None”,
  build command empty, output directory `/`.
- **Netlify:** drag the folder onto the Netlify drop zone, or connect the repo.
- **GitHub Pages:** Settings → Pages → deploy from the `main` branch root.

Any of these serves the files from a global CDN. Nothing runs on your PC
after you push, and no visitor's image ever reaches a server — there isn't one.

## Modes

- **Metadata + pixel clean** (default): strips metadata (re-encoding drops
  every ancillary chunk/segment) and applies adaptive, sensor-like noise
  whose amplitude follows local texture. Gentle / Standard / Strong.
  Reports mean/max pixel change and PSNR so you can see the cost.
- **Metadata only**: byte-level rewrite that drops metadata chunks/segments
  while keeping the compressed image data untouched — pixel-perfect, but
  the SynthID signal (which lives in the pixels) stays.

Output format can stay the same as the original, or be PNG (lossless),
JPEG or WebP at quality 1.0.

## Honest limits

- Google's real SynthID detector is server-side, so this tool cannot
  verify a detector pass. It byte-verifies that metadata is gone and
  reports pixel-change statistics — it does not claim “0% detected”.
- Pixel-perfect and watermark-disrupted are opposites: weakening a signal
  baked into pixels requires changing pixels slightly. Stronger = more change.
- Video and audio are not included in this personal version (images only).

For your own images only. Removing provenance signals to pass AI content
off as human-made can breach platform terms.
