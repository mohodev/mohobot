import { describe, expect, it } from 'vitest';

import {
  escapeXmlText,
  extractTemplateStyle,
  renderT2iSvg,
  sanitizeTemplateHtml,
  substituteTemplate,
  T2I_BASE_TEMPLATE,
  T2I_CAPABILITIES,
} from './t2i-render.js';

const BASE = T2I_BASE_TEMPLATE;

describe('t2i SVG renderer', () => {
  it('renders real SVG with template style hints and wrapped CJK text', () => {
    const long = '这是一个用于验证自动换行的长句子，'.repeat(6);
    const result = renderT2iSvg({ template: BASE, text: `# 标题\n\n${long}` });
    expect(result.svg.startsWith('<svg ')).toBe(true);
    expect(result.width).toBe(800);
    expect(result.height).toBeGreaterThan(200);
    expect(result.style).toMatchObject({ background: '#ffffff', color: '#1f2328', fontSize: 28 });
    expect(result.svg).toContain('fill="#ffffff"');
    expect(result.svg).toContain('font-weight="bold"');
    expect(result.svg).toContain('标题');
    // Long CJK line wraps into multiple <text> rows.
    expect(result.svg.match(/<text /g)!.length).toBeGreaterThan(3);
  });

  it('escapes text so markup in the payload cannot break out of the SVG', () => {
    const result = renderT2iSvg({
      template: BASE,
      text: '</text><script>alert(1)</script> & "quotes"',
    });
    expect(result.svg).not.toContain('<script>');
    expect(result.svg).toContain('&lt;script&gt;');
    expect(result.svg).toContain('&amp;');
  });

  it('never embeds template markup: scripts/external refs cannot reach the SVG', () => {
    const evil = '<html><head><style>body{background:#112233;color:#ffffff}'
      + '@import url(https://evil.example/x.css);</style>'
      + '<script src="https://evil.example/x.js"></script></head>'
      + '<body onload="alert(1)"><img src="https://evil.example/p.png">'
      + '<div class="t2i">{{ text | safe }}</div></body></html>';
    const result = renderT2iSvg({ template: evil, text: 'hello' });
    expect(result.svg).not.toContain('evil.example');
    expect(result.svg).not.toContain('<script');
    expect(result.svg).not.toContain('onload');
    expect(result.svg).not.toContain('<img');
    // …but the legitimate style hints are honored.
    expect(result.style.background).toBe('#112233');
    expect(result.style.color).toBe('#ffffff');
  });

  it('rejects non-whitelisted style values and clamps geometry', () => {
    const style = extractTemplateStyle(
      '<style>body{background:url(javascript:alert(1));color:expression(x);'
      + 'font-size:999px;font-family:Evil";}body{display:none}</style>',
    );
    expect(style.background).toBe('#ffffff');
    expect(style.color).toBe('#1f2328');
    expect(style.fontSize).toBe(48);
    expect(style.fontFamily).not.toContain('"');
    const narrow = renderT2iSvg({ template: BASE, text: 'hi', width: 10 });
    expect(narrow.width).toBe(320);
    const wide = renderT2iSvg({ template: BASE, text: 'hi', width: 99999 });
    expect(wide.width).toBe(1600);
  });

  it('markdown-lite: headings, bold, links and code fences typeset as text', () => {
    const result = renderT2iSvg({
      template: BASE,
      text: '## 小节\n**粗体** 与 [链接](https://example.com)\n```\nconst a = 1 < 2;\n```',
    });
    expect(result.svg).toContain('小节');
    expect(result.svg).toContain('粗体 与 链接');
    expect(result.svg).not.toContain('https://example.com');
    expect(result.svg).toContain('const a = 1 &lt; 2;');
    expect(result.svg).toContain('monospace');
  });
});

describe('t2i template sanitize + substitute (html format)', () => {
  it('strips scripts, handlers, external resources and dangerous URLs', () => {
    const html = sanitizeTemplateHtml(
      '<div onclick="x()"><script>alert(1)</script>'
      + '<img src="https://evil.example/a.png" onerror="x()">'
      + '<a href="javascript:alert(1)">x</a>'
      + '<iframe src="//evil.example"></iframe>'
      + '<style>@import "https://evil.example/x.css"; body{color:red}</style>'
      + '<p style="background:url(https://evil.example/b.png)">hi</p></div>',
    );
    expect(html).not.toContain('<script');
    expect(html).not.toContain('onclick');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('evil.example');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('<iframe');
    expect(html).toContain('color:red');
    expect(html).toContain('>hi</p>');
  });

  it('substitutes variables with escaping; shiki_runtime resolves empty', () => {
    const out = substituteTemplate(
      '<div>{{ text | safe }}</div><span>{{ version }}</span>'
      + '<script>{{ shiki_runtime | safe }}</script><em>{{ unknown }}</em>',
      { text: '<b>hi</b> & bye', version: 'v1.0.0' },
    );
    expect(out).toContain('&lt;b&gt;hi&lt;/b&gt; &amp; bye');
    expect(out).not.toContain('<b>hi</b>');
    expect(out).toContain('v1.0.0');
    expect(out).not.toContain('shiki');
    expect(out).toContain('<em></em>');
  });

  it('text_base64 and content aliases substitute', () => {
    const out = substituteTemplate('{{ content }}|{{ text_base64 }}', { text: '你好', version: '1' });
    expect(out).toBe(`你好|${Buffer.from('你好', 'utf8').toString('base64')}`);
  });

  it('escapeXmlText strips XML-invalid control characters', () => {
    expect(escapeXmlText('a\u0000b\u0007c<d>')).toBe('abc&lt;d&gt;');
  });
});

describe('t2i capabilities (SVG-only honesty)', () => {
  it('declares svg/html supported and PNG unavailable with reason + hint', () => {
    expect(T2I_CAPABILITIES.supported_formats).toEqual(['svg', 'html']);
    expect(T2I_CAPABILITIES.png.available).toBe(false);
    expect(T2I_CAPABILITIES.png.reason).toContain('no server-side rasterizer');
    expect(T2I_CAPABILITIES.png.hint).toContain('format=svg');
    expect(T2I_CAPABILITIES.png.hint).toContain('browser');
  });

  it('base template renders through the same path as stored templates', () => {
    const result = renderT2iSvg({ template: T2I_BASE_TEMPLATE, text: '你好世界' });
    expect(result.svg).toContain('你好世界');
    expect(result.width).toBe(800);
  });
});
