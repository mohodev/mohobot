import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// 全尺寸自适应静态断言：锁定 M3 window size classes 断点 token、
// index.html viewport/theme-color meta 与关键 CSS，防回归。
// 目标规格与出处见 docs/SYSTEMUI_DESIGN.md「全尺寸自适应」章节。
// 本测试只读文件文本，不渲染、不依赖浏览器。

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

const indexHtml = read('../index.html');
const tokensCss = read('../src/design/tokens.css');
const designDoc = read('../../docs/SYSTEMUI_DESIGN.md');

/** 取某个选择器块内第一个 --moa-color-surface 的值。 */
function surfaceOf(blockStart) {
  const at = tokensCss.indexOf(blockStart);
  assert.notEqual(at, -1, `tokens.css 缺少 ${blockStart}`);
  const match = tokensCss
    .slice(at)
    .match(/--moa-color-surface:\s*(#[0-9a-f]{6});/i);
  assert.ok(match, `${blockStart} 内缺少 --moa-color-surface`);
  return match[1].toLowerCase();
}

test('viewport: device-width + viewport-fit=cover, zoom stays enabled', () => {
  const viewport = indexHtml.match(
    /<meta\s+name="viewport"\s+content="([^"]+)"/,
  );
  assert.ok(viewport, 'index.html 缺少 viewport meta');
  const content = viewport[1];
  assert.match(content, /width=device-width/);
  assert.match(content, /initial-scale=1(\.0)?\b/);
  // 刘海/手势条区域靠 viewport-fit=cover + env(safe-area-inset-*) 避让
  assert.match(content, /viewport-fit=cover/);
  // 无障碍：不得禁用双指缩放（WCAG 1.4.4/1.4.10）
  assert.doesNotMatch(content, /user-scalable\s*=\s*no/);
  assert.doesNotMatch(content, /maximum-scale/);
  assert.doesNotMatch(indexHtml, /user-scalable\s*=\s*no/);
});

test('theme-color: light/dark metas match default-seed surface tokens', () => {
  const metas = [
    ...indexHtml.matchAll(
      /<meta\s+name="theme-color"\s+media="\(prefers-color-scheme: (light|dark)\)"\s+content="(#[0-9a-f]{6})"/gi,
    ),
  ].map((m) => [m[1], m[2].toLowerCase()]);
  assert.equal(metas.length, 2, 'theme-color 应有浅/深两条带 media 的 meta');
  const byScheme = Object.fromEntries(metas);
  // 与 tokens.css 静态 surface 一致：首帧/无 JS 时 chrome 不闪色；
  // JS 启动后 palette.ts 按种子色覆写。
  assert.equal(byScheme.light, surfaceOf(':root {'));
  assert.equal(byScheme.dark, surfaceOf(':root[data-moa-theme="dark"]'));
});

test('breakpoint tokens pin M3 window size classes', () => {
  // compact <600 / medium 600-839 / expanded >=840；
  // large/extra-large 只调密度。@media 不能用 var()，token 供
  // JS/文档引用，下方字面值 @media 必须与之同步。
  const expected = {
    '--moa-breakpoint-medium': '600px',
    '--moa-breakpoint-expanded': '840px',
    '--moa-breakpoint-large': '1200px',
    '--moa-breakpoint-xlarge': '1600px',
  };
  for (const [name, value] of Object.entries(expected)) {
    assert.match(
      tokensCss,
      new RegExp(`${name}:\\s*${value};`),
      `${name} 应为 ${value}`,
    );
  }
  for (const width of [600, 840, 1200]) {
    assert.match(
      tokensCss,
      new RegExp(`@media \\(min-width: ${width}px\\)`),
      `tokens.css 缺少 @media (min-width: ${width}px) 密度档`,
    );
  }
});

test('density + touch tokens: margin 16->24, target 48, pane gap 24', () => {
  // compact 页边距 16（space-4），medium 起 24（space-6）
  assert.match(tokensCss, /--moa-page-margin:\s*var\(--moa-space-4\);/);
  const medium = tokensCss.match(
    /@media \(min-width: 600px\) \{([\s\S]*?)\n\}/,
  );
  assert.ok(medium, '缺少 medium 密度块');
  assert.match(medium[1], /--moa-page-margin:\s*var\(--moa-space-6\);/);
  // expanded 栏间距 24（space-6）
  const expanded = tokensCss.match(
    /@media \(min-width: 840px\) \{([\s\S]*?)\n\}/,
  );
  assert.ok(expanded, '缺少 expanded 密度块');
  assert.match(expanded[1], /--moa-pane-gap:\s*var\(--moa-space-6\);/);
  // 触控靶区 48px（AOSP min_clickable_item_size），三档不缩小
  assert.match(tokensCss, /--moa-touch-target:\s*48px;/);
  // 状态层不透明度（ripple/pressed 目标参数）
  assert.match(tokensCss, /--moa-state-hover:\s*0\.08;/);
  assert.match(tokensCss, /--moa-state-pressed:\s*0\.1;/);
});

test('key CSS exists: focus ring, reduced motion, safe-area usage', () => {
  assert.match(tokensCss, /:focus-visible\s*\{[^}]*outline:\s*2px solid/);
  assert.match(tokensCss, /@media \(prefers-reduced-motion: reduce\)/);
  // 至少一处组件已用 env(safe-area-inset-*) 避让（Menu 底部 sheet）；
  // viewport-fit=cover 的前提就是组件自行避让，删光即回归。
  const menu = read('../src/ui/Menu.vue');
  assert.match(menu, /env\(safe-area-inset-bottom/);
});

test('design doc records the three size classes as target spec', () => {
  assert.match(designDoc, /全尺寸自适应（目标规格）/);
  assert.match(designDoc, /compact \| <600/);
  assert.match(designDoc, /medium \| 600–839/);
  assert.match(designDoc, /expanded \| ≥840/);
});
