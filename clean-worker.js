"use strict";
/* Worker entry point. All heavy work stays off the main thread;
   app.js falls back to clean.js on the main thread if workers are
   unavailable (e.g. some file:// contexts). */
importScripts("clean.js");

self.onmessage = (event) => {
  const { width, height, preset, seed } = event.data;
  try {
    const input = { data: new Uint8ClampedArray(event.data.buffer), width, height };
    const cleaned = CleanCore.cleanImageData(input, preset, seed, (fraction, label) => {
      self.postMessage({ type: "progress", fraction, label });
    });
    self.postMessage(
      { type: "result", width: cleaned.width, height: cleaned.height, buffer: cleaned.data.buffer },
      [cleaned.data.buffer],
    );
  } catch (err) {
    self.postMessage({ type: "error", message: err && err.message ? err.message : String(err) });
  }
};
