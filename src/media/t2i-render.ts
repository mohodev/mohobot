/**
 * t2i（文本转图片）最小真渲染路径：纯 Node、无新依赖。
 *
 * 背景与选型：
 * - AstrBot 的 t2i 是把 HTML 模板 + 文本用无头浏览器截图成 PNG。
 *   MohoBot 是本地常驻 Node 应用，仓库依赖里没有 sharp/canvas/resvg
 *   等光栅化库，也没有浏览器渲染子系统；为此引入 headless Chrome
 *   与本地常驻/磁盘紧张的定位冲突。
 * - 因此这里做诚实的最小真路径：从模板中提取可验证的呈现提示
 *   （背景色/字色/字号/字体/宽度/内边距），把文本真实排版
 *   （换行、CJK 宽度估算、markdown-lite）成 SVG。SVG 是真图片格式，
 *   聊天端可直接发送/预览；服务端 PNG 光栅化明确不支持（调用方
 *   返回结构化 422，见 T2I_CAPABILITIES），绝不造假图片冒充 PNG。
 *   评估结论（2026-12-13）：声明依赖里无光栅化库；传递依赖 pngjs
 *   只是 PNG 编解码、无字形渲染且未声明不可依赖；手写光栅化缺
 *   CJK 字体（仓库无字体、系统字体各 OS 格式不一，macOS PingFang
 *   为 CFF/TTC），中文必然豆腐块；resvg/sharp/canvas 为原生大包
 *   且仍需自备 CJK 字体，puppeteer 更甚，与本地常驻/磁盘紧张冲突。
 *   真 PNG 由 dashboard 浏览器 canvas 本地光栅化 SVG 导出。
 * - 模板 HTML 永不被原样嵌入 SVG：只有经白名单校验的颜色/数值/
 *   字体名进入输出，文本一律 XML 转义，因此模板里的 script、
 *   事件属性、外部资源（SSRF/XSS 面）结构性地进不了渲染结果。
 * - `format: 'html'` 路径返回消毒 + 变量替换后的 HTML（供浏览器
 *   预览）：剥离 script/iframe/object/embed/form/svg/math/link/meta/
 *   base、on* 事件属性、javascript:/vbscript:/data:text/html URL、
 *   外部 http(s) 资源引用与 CSS @import/url(外部)。
 *   变量替换中文本始终转义，即使模板写 `{{ text | safe }}`——
 *   服务端不把调用方文本当 HTML 信任；`{{ shiki_runtime | safe }}`
 *   替换为空（MohoBot 不提供该运行时，不引用仓库外脚本）。
 */

/** Built-in base template (AstrBot `{{ text | safe }}` contract). */
export const T2I_BASE_TEMPLATE = '<!DOCTYPE html>\n<html><head><meta charset="utf-8"><style>'
  + 'body{background:#ffffff;color:#1f2328;font-family:sans-serif;font-size:28px}'
  + '.t2i{max-width:800px;padding:32px;white-space:pre-wrap}</style></head>'
  + '<body><div class="t2i">{{ text | safe }}</div></body></html>\n';

/**
 * Machine-readable format capability, surfaced verbatim by the render
 * API (success + 422 bodies) and mirrored in the dashboard editor so
 * SVG-only is explicit everywhere instead of a surprise 422.
 */
export const T2I_CAPABILITIES = {
  supported_formats: ['svg', 'html'],
  renderer: 'mohobot-svg-text',
  png: {
    available: false,
    reason: 'no server-side rasterizer/font in the dependency tree '
      + '(sharp/canvas/resvg/headless browser are native heavyweights and '
      + 'still need a CJK font); the server renders SVG only',
    hint: 'use format=svg; the dashboard editor can export a real PNG by '
      + 'rasterizing the SVG in the browser (canvas)',
  },
} as const;

export interface T2iStyle {
  background: string;
  color: string;
  fontSize: number;
  fontFamily: string;
  width?: number;
  padding?: number;
}

export interface T2iSvgResult {
  svg: string;
  width: number;
  height: number;
  style: T2iStyle;
}

const DEFAULT_STYLE: T2iStyle = {
  background: '#ffffff',
  color: '#1f2328',
  fontSize: 28,
  fontFamily: 'sans-serif',
};

/* ------------------------------------------------------------- escaping */

/** Strip characters that are invalid in XML 1.0 (keeps \n and \t). */
function stripInvalidXml(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFE\uFFFF]/g, '');
}

export function escapeXmlText(value: string): string {
  return stripInvalidXml(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeXmlAttr(value: string): string {
  return escapeXmlText(value).replace(/"/g, '&quot;');
}

/* ---------------------------------------------------------- sanitizing */

const DANGEROUS_ELEMENTS = [
  'script', 'iframe', 'object', 'embed', 'form', 'svg', 'math',
  'link', 'meta', 'base', 'frame', 'frameset', 'applet', 'noscript',
];

/** Remove external/dangerous CSS constructs from a style body. */
function scrubCss(css: string): string {
  return css
    .replace(/@import[^;}]*(;|$)/gi, '')
    .replace(/url\(\s*(['"]?)(?:https?:)?\/\/[^)]*\)/gi, 'none')
    .replace(/url\(\s*(['"]?)\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^)]*\)/gi, 'none')
    .replace(/expression\s*\([^)]*\)/gi, '')
    .replace(/behavior\s*:[^;}]*/gi, '')
    .replace(/-moz-binding\s*:[^;}]*/gi, '');
}

/**
 * Sanitize a t2i HTML template for browser preview: no scripts, no
 * event handlers, no external resources, no dangerous URL schemes.
 * Template placeholders (`{{ ... }}`) are preserved for substitution.
 */
export function sanitizeTemplateHtml(html: string): string {
  let out = html.replace(/<!--[\s\S]*?-->/g, '');
  for (const tag of DANGEROUS_ELEMENTS) {
    out = out.replace(new RegExp(`<${tag}\\b[\\s\\S]*?</${tag}\\s*>`, 'gi'), '');
    out = out.replace(new RegExp(`<${tag}\\b[^>]*/?>`, 'gi'), '');
  }
  // Scrub <style> bodies (keep the element: preview needs the styling).
  out = out.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi,
    (_m, open: string, css: string, close: string) => `${open}${scrubCss(css)}${close}`);
  // Attribute-level scrub inside remaining tags.
  out = out.replace(/<([A-Za-z][A-Za-z0-9-]*)((?:\s+[^<>]*?)?)(\/?)>/g,
    (_m, tag: string, attrs: string, selfClose: string) => {
      const kept: string[] = [];
      const attrPattern = /([A-Za-z_:][A-Za-z0-9_.:-]*)(\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`=<>]+)))?/g;
      let match: RegExpExecArray | null;
      while ((match = attrPattern.exec(attrs)) !== null) {
        const name = match[1]!.toLowerCase();
        const value = match[3] ?? match[4] ?? match[5] ?? '';
        if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction' || name === 'action') continue;
        if (name === 'href' || name === 'src' || name === 'xlink:href' || name === 'poster' || name === 'background') {
          const v = value.trim().toLowerCase();
          const external = /^(?:https?:)?\/\//.test(v);
          const dangerous = /^(?:javascript|vbscript):/.test(v)
            || /^data\s*:\s*text\/html/.test(v);
          const dataImage = /^data\s*:\s*image\/(?:png|jpeg|gif|webp);base64,/.test(v);
          if (external || dangerous || (v.startsWith('data:') && !dataImage)) continue;
        }
        if (name === 'style') {
          kept.push(`style="${escapeXmlAttr(scrubCss(value))}"`);
          continue;
        }
        kept.push(match[0].trim());
      }
      return `<${tag}${kept.length ? ` ${kept.join(' ')}` : ''}${selfClose}>`;
    });
  return out;
}

/**
 * Sanitize then substitute AstrBot t2i variables. Text is always
 * escaped (even for `| safe`); shiki_runtime resolves to empty.
 */
export function substituteTemplate(
  template: string,
  vars: { text: string; version: string },
): string {
  const sanitized = sanitizeTemplateHtml(template);
  return sanitized.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\|\s*safe\s*)?\}\}/g,
    (_m, name: string) => {
      switch (name) {
        case 'text':
        case 'content':
          return escapeXmlText(vars.text);
        case 'text_base64':
          return Buffer.from(vars.text, 'utf8').toString('base64');
        case 'version':
          return escapeXmlText(vars.version);
        case 'shiki_runtime':
          return '';
        default:
          return '';
      }
    });
}

/* ------------------------------------------------------- style extract */

const NAMED_COLORS = new Set([
  'black', 'white', 'red', 'green', 'blue', 'yellow', 'orange', 'purple',
  'pink', 'brown', 'gray', 'grey', 'silver', 'gold', 'cyan', 'magenta',
  'lime', 'navy', 'teal', 'maroon', 'olive', 'aqua', 'fuchsia',
  'transparent', 'rebeccapurple',
]);

function validColor(raw: string): string | undefined {
  const v = raw.trim().toLowerCase();
  if (/^#[0-9a-f]{3,8}$/.test(v) && [4, 5, 7, 9].includes(v.length)) return v;
  if (/^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(?:,\s*(?:0|1|0?\.\d+)\s*)?\)$/.test(v)) return v;
  if (/^hsla?\(\s*\d{1,3}\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%\s*(?:,\s*(?:0|1|0?\.\d+)\s*)?\)$/.test(v)) return v;
  if (NAMED_COLORS.has(v)) return v;
  return undefined;
}

function pxValue(raw: string): number | undefined {
  const m = raw.trim().match(/^(-?\d+(?:\.\d+)?)(px|rem|em)?$/);
  if (!m) return undefined;
  const n = Number(m[1]);
  return m[2] === 'rem' || m[2] === 'em' ? n * 16 : n;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

interface Decl { prop: string; value: string }

function declarations(css: string): Decl[] {
  const out: Decl[] = [];
  for (const part of css.split(';')) {
    const idx = part.indexOf(':');
    if (idx <= 0) continue;
    out.push({ prop: part.slice(0, idx).trim().toLowerCase(), value: part.slice(idx + 1).trim() });
  }
  return out;
}

const PREFERRED_SELECTOR = /(?:^|[\s,>+~])(?:body|html|main|\.t2i|\.container|\.content|#app|#content)(?:$|[\s,>+~:.#[])/;

/**
 * Extract presentation hints from a template. Only whitelisted values
 * survive; anything unparseable falls back to defaults. Preferred
 * selectors (body/.t2i/.container/...) win over arbitrary rules.
 */
export function extractTemplateStyle(template: string): T2iStyle {
  const style: T2iStyle = { ...DEFAULT_STYLE };
  const cssBlocks: string[] = [];
  for (const m of template.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
    cssBlocks.push(scrubCss(m[1]!));
  }
  const preferred: Decl[] = [];
  const rest: Decl[] = [];
  for (const css of cssBlocks) {
    for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selector = rule[1]!.trim();
      (PREFERRED_SELECTOR.test(selector) ? preferred : rest).push(...declarations(rule[2]!));
    }
  }
  // Inline styles on body / .t2i containers count as preferred.
  for (const m of template.matchAll(/<(?:body|main|div|article|section)\b[^>]*\bstyle\s*=\s*"([^"]*)"[^>]*>/gi)) {
    preferred.push(...declarations(scrubCss(m[1]!)));
  }
  const seen = new Set<string>();
  const apply = (decls: Decl[], onlyMissing: boolean) => {
    for (const { prop, value } of decls) {
      if (onlyMissing && seen.has(prop)) continue;
      switch (prop) {
        case 'background':
        case 'background-color': {
          // Only a plain color token; gradients/images are not reproduced.
          const token = value.split(/\s+/).map(validColor).find(Boolean);
          if (token) { style.background = token; seen.add('background'); seen.add('background-color'); }
          break;
        }
        case 'color': {
          const c = validColor(value);
          if (c) { style.color = c; seen.add(prop); }
          break;
        }
        case 'font-size': {
          const n = pxValue(value);
          if (n !== undefined) { style.fontSize = clamp(Math.round(n), 12, 48); seen.add(prop); }
          break;
        }
        case 'font-family': {
          const family = value.replace(/["']/g, '').replace(/[^A-Za-z0-9 ,_-]/g, '').trim().slice(0, 80);
          if (family) { style.fontFamily = family; seen.add(prop); }
          break;
        }
        case 'width':
        case 'max-width': {
          const n = pxValue(value);
          if (n !== undefined && n >= 200) { style.width = clamp(Math.round(n), 320, 1600); seen.add(prop); }
          break;
        }
        case 'padding': {
          const first = value.split(/\s+/)[0]!;
          const n = pxValue(first);
          if (n !== undefined) { style.padding = clamp(Math.round(n), 0, 96); seen.add(prop); }
          break;
        }
        default:
          break;
      }
    }
  };
  apply(preferred, false);
  apply(rest, true);
  return style;
}

/* ------------------------------------------------------------ SVG type */

interface Line {
  text: string;
  scale: number;
  bold: boolean;
  mono: boolean;
  blank: boolean;
}

/** Markdown-lite: strip inline markers, keep the readable text. */
function stripInline(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1$2');
}

function parseLines(text: string): Line[] {
  const lines: Line[] = [];
  let inFence = false;
  for (const raw of stripInvalidXml(text).replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n')) {
    if (/^\s*```/.test(raw)) { inFence = !inFence; continue; }
    if (inFence) {
      lines.push({ text: raw, scale: 0.85, bold: false, mono: true, blank: raw.trim() === '' });
      continue;
    }
    const heading = raw.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const level = heading[1]!.length;
      lines.push({
        text: stripInline(heading[2]!),
        scale: level === 1 ? 1.6 : level === 2 ? 1.4 : 1.25,
        bold: true, mono: false, blank: false,
      });
      continue;
    }
    const quote = raw.match(/^>\s?(.*)$/);
    const body = quote ? quote[1]! : raw;
    lines.push({
      text: stripInline(body),
      scale: 1, bold: false, mono: false, blank: body.trim() === '',
    });
  }
  return lines;
}

function charWidthEm(ch: string, mono: boolean): number {
  const cp = ch.codePointAt(0)!;
  if (cp === 0x20) return mono ? 0.6 : 0.3;
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0x200b && cp <= 0x200f) || cp === 0xfeff) return 0;
  const wide = (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf)
    || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60)
    || (cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd);
  if (wide) return mono ? 1.2 : 1.0;
  return mono ? 0.6 : 0.55;
}

function wrapLine(line: Line, maxWidthPx: number, fontSize: number): string[] {
  if (line.blank) return [''];
  const size = fontSize * line.scale;
  const factor = line.bold ? 1.03 : 1;
  const widthOf = (s: string) => [...s].reduce((sum, ch) => sum + charWidthEm(ch, line.mono), 0) * size * factor;
  if (widthOf(line.text) <= maxWidthPx) return [line.text];
  const out: string[] = [];
  let current = '';
  // Prefer breaking at spaces; fall back to per-character (CJK has none).
  const tokens = line.mono ? [...line.text] : line.text.split(/(?<=\s)|(?=\s)/).filter(Boolean);
  for (const token of tokens) {
    if (widthOf(current + token) <= maxWidthPx) { current += token; continue; }
    if (current.trim()) out.push(current.replace(/\s+$/, ''));
    if (widthOf(token) <= maxWidthPx) { current = token.replace(/^\s+/, ''); continue; }
    let chunk = '';
    for (const ch of token) {
      if (chunk && widthOf(chunk + ch) > maxWidthPx) { out.push(chunk); chunk = ch; }
      else chunk += ch;
    }
    current = chunk;
  }
  if (current.trim() || out.length === 0) out.push(current.replace(/\s+$/, ''));
  return out;
}

/**
 * Render text with a template's presentation hints into a real SVG
 * image. Template markup itself is never embedded (see header).
 */
export function renderT2iSvg(opts: {
  template: string;
  text: string;
  width?: number;
}): T2iSvgResult {
  const style = extractTemplateStyle(opts.template);
  const width = clamp(Math.round(opts.width ?? style.width ?? 800), 320, 1600);
  const padding = clamp(style.padding ?? 32, 8, Math.floor(width / 4));
  const fontSize = style.fontSize;
  const maxTextWidth = width - padding * 2;

  const rendered: Array<{ text: string; scale: number; bold: boolean; mono: boolean; blank: boolean }> = [];
  for (const line of parseLines(opts.text)) {
    for (const segment of wrapLine(line, maxTextWidth, fontSize)) {
      rendered.push({ ...line, text: segment, blank: segment === '' });
      if (rendered.length >= 1000) break;
    }
    if (rendered.length >= 1000) break;
  }
  if (rendered.length === 0) rendered.push({ text: '', scale: 1, bold: false, mono: false, blank: true });

  let y = padding;
  const textEls: string[] = [];
  for (const line of rendered) {
    const size = Math.round(fontSize * line.scale * 10) / 10;
    const lineHeight = line.blank ? fontSize * 0.75 : size * 1.5;
    if (!line.blank) {
      const family = line.mono ? 'ui-monospace, Menlo, Consolas, monospace' : style.fontFamily;
      textEls.push(
        `<text x="${padding}" y="${Math.round((y + size) * 10) / 10}" font-family="${escapeXmlAttr(family)}"`
        + ` font-size="${size}"${line.bold ? ' font-weight="bold"' : ''}`
        + ` fill="${escapeXmlAttr(style.color)}" xml:space="preserve">${escapeXmlText(line.text)}</text>`,
      );
    }
    y += lineHeight;
  }
  const height = Math.ceil(y + padding);
  const title = escapeXmlText(opts.text.trim().split('\n')[0]!.slice(0, 80));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img">`
    + `<title>${title}</title>`
    + `<rect width="${width}" height="${height}" fill="${escapeXmlAttr(style.background)}"/>`
    + textEls.join('')
    + '</svg>\n';
  return { svg, width, height, style };
}
