import assert from "node:assert/strict";
import test from "node:test";

import { svgToPngBlob, downloadBlob } from "../src/utils/t2iPng.mjs";

function fakeEnv({ failLoad = false } = {}) {
  const calls = { revoked: [], drawn: null, canvasSize: null, downloads: [] };
  class FakeImage {
    set src(value) {
      this._src = value;
      queueMicrotask(() => (failLoad ? this.onerror?.() : this.onload?.()));
    }
    get src() { return this._src; }
  }
  const env = {
    Blob,
    Image: FakeImage,
    URL: {
      createObjectURL: () => "blob:fake",
      revokeObjectURL: (url) => calls.revoked.push(url),
    },
    document: {
      createElement: (tag) => {
        if (tag === "canvas") {
          return {
            width: 0, height: 0,
            getContext: () => ({
              drawImage: (img, x, y, w, h) => { calls.drawn = { x, y, w, h }; },
            }),
            toBlob: (cb, type) => cb(new Blob(["png-bytes"], { type })),
          };
        }
        return {
          href: "", download: "",
          click() { calls.downloads.push({ href: this.href, download: this.download }); },
          remove() {},
        };
      },
      body: { appendChild() {} },
    },
  };
  // canvas.toBlob needs the canvas dimensions; capture via closure instead
  const origCreate = env.document.createElement;
  env.document.createElement = (tag) => {
    const el = origCreate(tag);
    if (tag === "canvas") {
      const toBlob = el.toBlob;
      el.toBlob = (cb, type) => { calls.canvasSize = { width: el.width, height: el.height }; toBlob(cb, type); };
    }
    return el;
  };
  return { env, calls };
}

test("svgToPngBlob rasterizes at scale and returns a PNG blob", async () => {
  const { env, calls } = fakeEnv();
  const blob = await svgToPngBlob("<svg width='800' height='200'></svg>", 800, 200, { env });
  assert.equal(blob.type, "image/png");
  assert.deepEqual(calls.canvasSize, { width: 1600, height: 400 });
  assert.deepEqual(calls.drawn, { x: 0, y: 0, w: 1600, h: 400 });
  assert.deepEqual(calls.revoked, ["blob:fake"]);
});

test("svgToPngBlob rejects invalid input and load failures", async () => {
  const { env } = fakeEnv();
  await assert.rejects(() => svgToPngBlob("", 800, 200, { env }), /positive dimensions/);
  await assert.rejects(() => svgToPngBlob("<svg/>", 0, 200, { env }), /positive dimensions/);
  const bad = fakeEnv({ failLoad: true });
  await assert.rejects(
    () => svgToPngBlob("<svg/>", 800, 200, { env: bad.env }),
    /failed to load SVG/,
  );
  assert.deepEqual(bad.calls.revoked, ["blob:fake"]);
});

test("downloadBlob clicks a temporary anchor with the filename", () => {
  const { env, calls } = fakeEnv();
  downloadBlob(new Blob(["x"]), "t2i.png", env);
  assert.deepEqual(calls.downloads, [{ href: "blob:fake", download: "t2i.png" }]);
  assert.deepEqual(calls.revoked, ["blob:fake"]);
});
