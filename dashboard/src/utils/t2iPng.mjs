/**
 * Browser-side SVG -> PNG rasterization for t2i.
 *
 * The MohoBot server renders SVG only (no rasterizer/CJK font in its
 * dependency tree; POST /api/v1/t2i/render format=png is a structured
 * 422). A real PNG is produced here instead: the browser draws the
 * server SVG onto a canvas with local fonts and encodes PNG.
 * `env` is injectable for tests (Image/URL/document stand-ins).
 */
export async function svgToPngBlob(svg, width, height, { scale = 2, env = globalThis } = {}) {
  if (!svg || !(width > 0) || !(height > 0)) {
    throw new Error('svgToPngBlob requires svg markup and positive dimensions');
  }
  const svgBlob = new env.Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = env.URL.createObjectURL(svgBlob);
  try {
    const img = new env.Image();
    await new Promise((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('failed to load SVG for rasterization'));
      img.src = url;
    });
    const canvas = env.document.createElement('canvas');
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('canvas 2d context unavailable');
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('canvas PNG encoding failed');
    return blob;
  } finally {
    env.URL.revokeObjectURL(url);
  }
}

/** Trigger a browser download for a Blob. */
export function downloadBlob(blob, filename, env = globalThis) {
  const url = env.URL.createObjectURL(blob);
  try {
    const a = env.document.createElement('a');
    a.href = url;
    a.download = filename;
    env.document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    env.URL.revokeObjectURL(url);
  }
}
