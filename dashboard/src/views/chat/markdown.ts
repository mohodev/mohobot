// Message markdown: marked (parse) + highlight.js core + curated languages (code)
// + DOMPurify (sanitize). Lightweight by design — no mermaid/katex/shiki
// (the old dashboard's 26MB webui is what this rewrite is escaping).
// Fenced blocks keep their language label; unknown languages render as
// plain escaped code. Raw HTML in messages is sanitized, links are
// forced to a new tab with noopener.
import DOMPurify from 'dompurify';
import { highlightCode } from './highlight';
import { marked } from 'marked';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

marked.use({
  breaks: true,
  gfm: true,
  renderer: {
    code({ text, lang }: { text: string; lang?: string }) {
      const language = (lang || '').trim().split(/\s+/)[0];
      const body = highlightCode(text, language) ?? escapeHtml(text);
      const label = language
        ? `<span class="moa-code-lang">${escapeHtml(language)}</span>`
        : '';
      return `<div class="moa-code-block">${label}<pre><code class="hljs">${body}</code></pre></div>`;
    },
  },
});

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
});

export function renderMarkdown(text: string): string {
  if (!text) return '';
  const html = marked.parse(text, { async: false }) as string;
  return DOMPurify.sanitize(html, {
    ADD_ATTR: ['target'],
  });
}
