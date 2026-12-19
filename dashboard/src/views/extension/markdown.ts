// Markdown rendering for plugin README / changelog / skill files.
// marked (lightweight, no syntax-highlight bundle) + DOMPurify with an
// explicit allowlist: plugin-supplied markdown is untrusted input, so
// raw HTML is rendered then sanitized down to inert document tags.
// Relative image/link targets are left as-is (they resolve against the
// dashboard origin and simply 404 when the asset is not served there);
// absolute http(s) links open in a new tab with noopener.
import DOMPurify from 'dompurify';
import { marked } from 'marked';

const SANITIZE_OPTIONS = {
  ALLOWED_TAGS: [
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr',
    'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'a', 'img',
    'table', 'thead', 'tbody', 'tr', 'th', 'td',
    'strong', 'em', 'del', 's', 'div', 'span', 'input',
  ],
  ALLOWED_ATTR: [
    'href', 'src', 'alt', 'title', 'target', 'rel', 'align',
    'type', 'checked', 'disabled',
  ],
};

marked.setOptions({ gfm: true, breaks: false });

function slugify(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{Letter}\p{Number}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-');
}

/** Render untrusted markdown to sanitized HTML (headings get ids). */
export function renderMarkdown(source: string): string {
  const rawHtml = marked.parse(String(source ?? ''), { async: false }) as string;
  const cleanHtml = DOMPurify.sanitize(rawHtml, SANITIZE_OPTIONS);
  if (typeof document === 'undefined') return cleanHtml;

  const container = document.createElement('div');
  container.innerHTML = cleanHtml;

  // Heading ids so README table-of-contents anchors can resolve.
  const usedIds = new Set<string>();
  container.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach((heading) => {
    if (heading.id) {
      usedIds.add(heading.id);
      return;
    }
    const base = slugify(heading.textContent || '');
    if (!base) return;
    let slug = base;
    let suffix = 1;
    while (usedIds.has(slug)) {
      slug = `${base}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(slug);
    heading.id = slug;
  });

  container.querySelectorAll('a').forEach((link) => {
    const href = link.getAttribute('href') || '';
    if (/^https?:\/\//i.test(href) || href.startsWith('//')) {
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
    }
  });
  // Task-list checkboxes are display-only.
  container.querySelectorAll('input').forEach((input) => {
    input.setAttribute('disabled', '');
    if (input.getAttribute('type') !== 'checkbox') input.remove();
  });

  return container.innerHTML;
}

/**
 * Click handler for rendered markdown: in-document `#anchor` links
 * scroll inside the container instead of reaching the hash router.
 */
export function handleMarkdownClick(event: MouseEvent): void {
  const target = event.target instanceof Element ? event.target : null;
  const anchor = target?.closest('a[href^="#"]');
  if (!anchor) return;
  event.preventDefault();
  const rawHref = anchor.getAttribute('href') || '';
  let targetId = '';
  try {
    targetId = decodeURIComponent(rawHref.slice(1));
  } catch {
    return;
  }
  if (!targetId) return;
  const root = event.currentTarget instanceof Element ? event.currentTarget : null;
  root
    ?.querySelector(`#${CSS.escape(targetId)}`)
    ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
