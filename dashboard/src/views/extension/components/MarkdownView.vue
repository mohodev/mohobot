<script setup lang="ts">
import { computed } from 'vue';
import { handleMarkdownClick, renderMarkdown } from '../markdown';

const props = defineProps<{ source: string }>();
const html = computed(() => renderMarkdown(props.source || ''));
</script>

<template>
  <!-- Sanitized by DOMPurify in renderMarkdown; plugin markdown is untrusted. -->
  <div class="markdown" @click="handleMarkdownClick" v-html="html" />
</template>

<style scoped>
.markdown {
  color: var(--moa-color-on-surface);
  font-size: var(--moa-type-body-medium);
  line-height: 1.65;
  overflow-wrap: anywhere;
}
.markdown :deep(h1),
.markdown :deep(h2),
.markdown :deep(h3),
.markdown :deep(h4) {
  margin: var(--moa-space-5) 0 var(--moa-space-2);
  line-height: 1.3;
}
.markdown :deep(h1) { font-size: var(--moa-page-title-size); }
.markdown :deep(h2) { font-size: 20px; }
.markdown :deep(h3) { font-size: 17px; }
.markdown :deep(h4) { font-size: 15px; }
.markdown :deep(p),
.markdown :deep(ul),
.markdown :deep(ol),
.markdown :deep(blockquote),
.markdown :deep(pre),
.markdown :deep(table) {
  margin: 0 0 var(--moa-space-3);
}
.markdown :deep(a) {
  color: var(--moa-color-primary);
  text-decoration: none;
}
.markdown :deep(a:hover) { text-decoration: underline; }
.markdown :deep(code) {
  font-family: var(--moa-font-family-mono);
  font-size: 0.92em;
  background: var(--moa-color-surface-container-high);
  border-radius: var(--moa-radius-xs, 4px);
  padding: 1px 5px;
}
.markdown :deep(pre) {
  background: var(--moa-color-surface-container-high);
  border-radius: var(--moa-radius-md, 12px);
  padding: var(--moa-space-3) var(--moa-space-4);
  overflow-x: auto;
}
.markdown :deep(pre code) {
  background: transparent;
  padding: 0;
}
.markdown :deep(blockquote) {
  border-left: 3px solid var(--moa-color-outline-variant);
  padding-left: var(--moa-space-4);
  color: var(--moa-color-on-surface-variant);
}
.markdown :deep(img) {
  max-width: 100%;
  height: auto;
  border-radius: var(--moa-radius-md, 12px);
}
.markdown :deep(table) {
  border-collapse: collapse;
  display: block;
  max-width: 100%;
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
}
.markdown :deep(th),
.markdown :deep(td) {
  border: 1px solid var(--moa-color-outline-variant);
  padding: var(--moa-space-2) var(--moa-space-3);
  text-align: left;
}
.markdown :deep(hr) {
  border: none;
  border-top: 1px solid var(--moa-color-outline-variant);
  margin: var(--moa-space-5) 0;
}
@media (max-width: 599px) {
  .markdown :deep(pre) { padding-inline: var(--moa-space-3); }
  .markdown :deep(blockquote) { padding-left: var(--moa-space-3); margin-inline: 0; }
  .markdown :deep(ul), .markdown :deep(ol) { padding-left: var(--moa-space-5); }
}
</style>
