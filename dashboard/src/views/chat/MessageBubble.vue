<script setup lang="ts">
// One message as a SystemUI notification-style card: bot messages sit on
// surface-container-low with a 28px radius (small inner corner toward the
// avatar, notification-group language), user messages are primary-toned
// and right-aligned. Markdown is sanitized (see markdown.ts).
import { computed, ref } from 'vue';
import { Button, Chip, FadeImage, Icon, IconButton } from '@/ui';
import { useI18n } from '@/i18n';
import { messageBlocks, plainTextOf } from './chatCore.mjs';
import { renderMarkdown } from './markdown';
import PluginViewCard from './PluginViewCard.vue';
import type { ViewActionInput, ViewReceipt } from './useMessages';
import type { ChatRecord, ChatThread, MessagePart } from './types';

const props = withDefaults(
  defineProps<{
    record: ChatRecord;
    streaming?: boolean;
    showReasoning?: boolean;
    replyPreview?: (messageId: string | number | undefined, fallback?: string) => string;
    runViewAction: (viewId: string, input: ViewActionInput) => Promise<ViewReceipt>;
    variant?: 'main' | 'thread';
  }>(),
  { streaming: false, showReasoning: true, variant: 'main' },
);

const emit = defineEmits<{
  copy: [record: ChatRecord];
  edit: [record: ChatRecord];
  regenerate: [record: ChatRecord];
  reply: [record: ChatRecord];
  buttonClick: [record: ChatRecord, callbackData: string];
  openThread: [thread: ChatThread];
  openRefs: [refs: unknown];
  selectText: [event: MouseEvent, record: ChatRecord];
}>();

const { t } = useI18n();
const isUser = computed(() => props.record.content.type === 'user');
const blocks = computed(() => messageBlocks(props.record.content));
const thinkingOpen = ref(false);
const isLoading = computed(
  () => props.record.content.isLoading && !plainTextOf(props.record),
);
const refs = computed(() => {
  const value = props.record.content.refs as
    | { items?: unknown[] }
    | unknown[]
    | undefined;
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.items)) return value.items;
  return [];
});
const timeLabel = computed(() => {
  if (!props.record.created_at) return '';
  const date = new Date(props.record.created_at);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
});

function actionButtons(part: MessagePart): { label: string; data: string }[] {
  const rows = (part as { rows?: unknown }).rows;
  const buttons: { label: string; data: string }[] = [];
  const collect = (items: unknown) => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (Array.isArray(item)) collect(item);
      else if (item && typeof item === 'object') {
        const button = item as Record<string, unknown>;
        const label = String(button.text || button.label || '');
        const data = String(button.callback_data || button.data || '');
        if (label && data) buttons.push({ label, data });
      }
    }
  };
  collect(rows || (part as { buttons?: unknown }).buttons);
  return buttons;
}

function toolSummary(part: MessagePart): string {
  return (part.tool_calls || [])
    .map((tool) => tool.name || tool.id || t('chat.toolCall'))
    .join(', ');
}

function formatToolValue(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
</script>

<template>
  <div
    class="message-row"
    :class="{ user: isUser, thread: variant === 'thread' }"
    :data-message-id="record.id"
  >
    <div class="avatar" :class="{ user: isUser }" aria-hidden="true">
      <Icon :name="isUser ? 'user' : 'sparkles'" :size="18" />
    </div>
    <div class="message-main">
      <div class="message-meta">
        <span class="message-author">
          {{ isUser ? t('chat.you') : record.sender_name || t('chat.assistant') }}
        </span>
        <span v-if="timeLabel" class="message-time">{{ timeLabel }}</span>
        <span v-if="streaming" class="message-streaming">
          {{ t('chat.generating') }}
        </span>
      </div>

      <div
        class="bubble"
        :class="{ user: isUser }"
        @mouseup="!isUser && emit('selectText', $event, record)"
      >
        <div v-if="isLoading" class="typing" role="status" :aria-label="t('chat.thinking')">
          <span /><span /><span />
        </div>

        <template v-for="(block, blockIndex) in blocks" :key="blockIndex">
          <div v-if="block.kind === 'thinking' && showReasoning" class="thinking">
            <button
              type="button"
              class="thinking-toggle"
              :aria-expanded="thinkingOpen"
              @click="thinkingOpen = !thinkingOpen"
            >
              <Icon name="sparkles" :size="14" />
              <span>{{ t('chat.reasoning') }}</span>
              <Icon :name="thinkingOpen ? 'chevronUp' : 'chevronDown'" :size="14" />
            </button>
            <div v-if="thinkingOpen" class="thinking-body">
              <template v-for="(part, partIndex) in block.parts" :key="partIndex">
                <p v-if="part.type === 'think'" class="think-text">{{ part.think }}</p>
                <div v-else-if="part.type === 'tool_call'" class="tool-call">
                  <div class="tool-call-head">
                    <Icon name="wrench" :size="14" />
                    <span>{{ toolSummary(part) }}</span>
                  </div>
                  <template v-for="(tool, toolIndex) in part.tool_calls" :key="toolIndex">
                    <pre v-if="tool.arguments != null" class="tool-json">{{ formatToolValue(tool.arguments) }}</pre>
                    <div v-if="tool.result != null" class="tool-result">
                      <span>{{ t('chat.toolResult') }}</span>
                      <pre class="tool-json">{{ formatToolValue(tool.result) }}</pre>
                    </div>
                  </template>
                </div>
              </template>
            </div>
          </div>

          <template v-else-if="block.kind === 'content'">
            <template v-for="(part, partIndex) in block.parts" :key="partIndex">
              <!-- eslint-disable vue/no-v-html -- sanitized in markdown.ts -->
              <div
                v-if="part.type === 'plain' && !isUser"
                class="markdown"
                v-html="renderMarkdown(part.text || '')"
              />
              <!-- eslint-enable vue/no-v-html -->
              <p v-else-if="part.type === 'plain'" class="plain-text">{{ part.text }}</p>

              <blockquote v-else-if="part.type === 'reply'" class="reply-quote">
                <Icon name="reply" :size="14" />
                <span>
                  {{ replyPreview?.(part.message_id, part.selected_text) || t('chat.replyTo') }}
                </span>
              </blockquote>

              <FadeImage
                v-else-if="part.type === 'image' && part.embedded_url"
                class="media-image"
                :src="part.embedded_url"
                :alt="part.filename || ''"
              />
              <audio
                v-else-if="part.type === 'record' && part.embedded_url"
                class="media-audio"
                controls
                :src="part.embedded_url"
              />
              <video
                v-else-if="part.type === 'video' && part.embedded_url"
                class="media-video"
                controls
                :src="part.embedded_url"
              />
              <div
                v-else-if="['image', 'record', 'video', 'file'].includes(part.type)"
                class="file-part"
              >
                <Icon
                  :name="part.type === 'image' ? 'image' : part.type === 'record' ? 'audio' : 'file'"
                  :size="18"
                />
                <span>{{ part.filename || part.type }}</span>
              </div>

              <div v-else-if="part.type === 'error'" class="error-part" role="alert">
                <Icon name="alert" :size="16" />
                <div>
                  <strong>{{ t('chat.errorTitle') }}</strong>
                  <p>{{ part.message || part.code }}</p>
                </div>
              </div>

              <div v-else-if="part.type === 'actionrow'" class="action-row">
                <Button
                  v-for="(button, buttonIndex) in actionButtons(part)"
                  :key="buttonIndex"
                  variant="tonal"
                  size="sm"
                  @click="emit('buttonClick', record, button.data)"
                >
                  {{ button.label }}
                </Button>
              </div>

              <PluginViewCard
                v-else-if="part.type === 'view'"
                :part="part"
                :run-action="runViewAction"
              />
            </template>
          </template>
        </template>
      </div>

      <div v-if="refs.length || record.threads?.length" class="message-chips">
        <Chip
          v-if="refs.length"
          variant="assist"
          icon="book"
          @click="emit('openRefs', record.content.refs)"
        >
          {{ t('chat.refs') }} · {{ refs.length }}
        </Chip>
        <Chip
          v-for="thread in record.threads || []"
          :key="thread.thread_id"
          variant="assist"
          icon="branch"
          @click="emit('openThread', thread)"
        >
          {{ thread.selected_text.slice(0, 24) || t('chat.thread') }}
        </Chip>
      </div>

      <div v-if="!streaming && variant === 'main'" class="message-actions">
        <IconButton icon="copy" :label="t('chat.copyMessage')" @click="emit('copy', record)" />
        <IconButton
          v-if="isUser"
          icon="pencil"
          :label="t('chat.editMessage')"
          :disabled="record.can_edit === false"
          @click="emit('edit', record)"
        />
        <IconButton
          v-else
          icon="refresh"
          :label="t('chat.regenerate')"
          :disabled="record.can_retry === false"
          @click="emit('regenerate', record)"
        />
        <IconButton icon="reply" :label="t('chat.reply')" @click="emit('reply', record)" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.message-row {
  display: flex;
  gap: var(--moa-space-3);
  padding: var(--moa-space-2) 0;
}
.message-row.user {
  flex-direction: row-reverse;
}
.avatar {
  flex: none;
  width: 36px;
  height: 36px;
  border-radius: var(--moa-radius-full);
  display: grid;
  place-items: center;
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
}
.avatar.user {
  background: var(--moa-color-primary);
  color: var(--moa-color-on-primary);
}
.message-main {
  min-width: 0;
  max-width: min(760px, 88%);
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-1);
}
.message-row.user .message-main {
  align-items: flex-end;
}
.message-meta {
  display: flex;
  gap: var(--moa-space-2);
  align-items: baseline;
  padding: 0 var(--moa-space-2);
  font-size: var(--moa-type-label-medium);
  color: var(--moa-color-on-surface-variant);
}
.message-author {
  font-weight: var(--moa-weight-medium);
  color: var(--moa-color-on-surface);
}
.message-streaming {
  color: var(--moa-color-primary);
}
.bubble {
  padding: var(--moa-notification-padding);
  border-radius: var(--moa-radius-notification);
  border-start-start-radius: var(--moa-radius-xs);
  background: var(--moa-color-surface-container-low);
  color: var(--moa-color-on-surface);
  font-size: var(--moa-type-body-large);
  line-height: var(--moa-type-body-large-line);
  overflow-wrap: anywhere;
}
.bubble.user {
  border-start-start-radius: var(--moa-radius-notification);
  border-start-end-radius: var(--moa-radius-xs);
  background: var(--moa-color-primary-container);
  color: var(--moa-color-on-primary-container);
}
.plain-text {
  margin: 0;
  white-space: pre-wrap;
}
.typing {
  display: flex;
  gap: 6px;
  padding: var(--moa-space-1) 0;
}
.typing span {
  width: 8px;
  height: 8px;
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-on-surface-variant);
  animation: moa-typing 1.2s infinite ease-in-out;
}
.typing span:nth-child(2) { animation-delay: 0.15s; }
.typing span:nth-child(3) { animation-delay: 0.3s; }
@keyframes moa-typing {
  0%, 60%, 100% { opacity: 0.3; transform: translateY(0); }
  30% { opacity: 1; transform: translateY(-3px); }
}
.thinking {
  margin-bottom: var(--moa-space-2);
  border-radius: var(--moa-radius-notification-inner);
  background: var(--moa-color-surface-container);
  padding: var(--moa-space-2) var(--moa-space-3);
}
.thinking-toggle {
  display: flex;
  align-items: center;
  gap: var(--moa-space-2);
  border: 0;
  background: none;
  min-height: var(--moa-touch-target);
  padding: var(--moa-space-2) 0;
  cursor: pointer;
  color: var(--moa-color-on-surface-variant);
  font: inherit;
  font-size: var(--moa-type-label-large);
}
.thinking-body {
  margin-top: var(--moa-space-2);
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-medium);
}
.think-text {
  margin: 0 0 var(--moa-space-2);
  white-space: pre-wrap;
}
.tool-call {
  margin-bottom: var(--moa-space-2);
}
.tool-call-head {
  display: flex;
  gap: var(--moa-space-2);
  align-items: center;
  font-weight: var(--moa-weight-medium);
}
.tool-json {
  margin: var(--moa-space-1) 0;
  padding: var(--moa-space-2);
  border-radius: var(--moa-radius-control);
  background: var(--moa-color-surface-container-high);
  font-family: var(--moa-font-family-mono);
  font-size: var(--moa-type-body-small);
  overflow-x: auto;
  white-space: pre-wrap;
}
.reply-quote {
  display: flex;
  gap: var(--moa-space-2);
  align-items: center;
  margin: 0 0 var(--moa-space-2);
  padding: var(--moa-space-2) var(--moa-space-3);
  border-inline-start: 3px solid var(--moa-color-primary);
  border-radius: var(--moa-radius-control);
  background: var(--moa-color-surface-container);
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-medium);
}
.media-image,
.media-video {
  display: block;
  min-height: 120px;
  max-width: 100%;
  max-height: 420px;
  border-radius: var(--moa-radius-notification-inner);
  margin: var(--moa-space-2) 0;
}
.media-audio {
  display: block;
  margin: var(--moa-space-2) 0;
  max-width: 100%;
}
.file-part {
  display: flex;
  gap: var(--moa-space-2);
  align-items: center;
  margin: var(--moa-space-2) 0;
  padding: var(--moa-space-3);
  border-radius: var(--moa-radius-notification-inner);
  background: var(--moa-color-surface-container);
  font-size: var(--moa-type-body-medium);
}
.error-part {
  display: flex;
  gap: var(--moa-space-3);
  margin: var(--moa-space-2) 0;
  padding: var(--moa-space-3);
  border-radius: var(--moa-radius-notification-inner);
  background: var(--moa-color-error-container);
  color: var(--moa-color-on-error-container);
  font-size: var(--moa-type-body-medium);
}
.error-part p {
  margin: var(--moa-space-1) 0 0;
}
.action-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--moa-space-2);
  margin-top: var(--moa-space-2);
}
.message-chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--moa-space-2);
  padding: 0 var(--moa-space-2);
}
.message-actions {
  display: flex;
  gap: var(--moa-space-1);
  padding: 0 var(--moa-space-1);
  opacity: 0;
  transition: opacity var(--moa-duration-short3) var(--moa-ease-standard);
}
.message-row:hover .message-actions,
.message-row:focus-within .message-actions {
  opacity: 1;
}
@media (hover: none) {
  .message-actions { opacity: 0.75; }
}

/* Markdown body */
.markdown :deep(p) { margin: 0 0 var(--moa-space-3); }
.markdown :deep(p:last-child) { margin-bottom: 0; }
.markdown :deep(h1),
.markdown :deep(h2),
.markdown :deep(h3),
.markdown :deep(h4) {
  margin: var(--moa-space-4) 0 var(--moa-space-2);
  line-height: 1.3;
}
.markdown :deep(h1) { font-size: var(--moa-type-title-large); }
.markdown :deep(h2) { font-size: var(--moa-type-title-medium); }
.markdown :deep(h3),
.markdown :deep(h4) { font-size: var(--moa-type-title-small); }
.markdown :deep(ul),
.markdown :deep(ol) {
  margin: 0 0 var(--moa-space-3);
  padding-inline-start: var(--moa-space-5);
}
.markdown :deep(li) { margin-bottom: var(--moa-space-1); }
.markdown :deep(a) { color: var(--moa-color-primary); }
.markdown :deep(blockquote) {
  margin: 0 0 var(--moa-space-3);
  padding-inline-start: var(--moa-space-3);
  border-inline-start: 3px solid var(--moa-color-outline-variant);
  color: var(--moa-color-on-surface-variant);
}
.markdown :deep(code) {
  font-family: var(--moa-font-family-mono);
  font-size: 0.92em;
  background: var(--moa-color-surface-container-high);
  border-radius: var(--moa-radius-xs);
  padding: 0 var(--moa-space-1);
}
.markdown :deep(.moa-code-block) {
  position: relative;
  margin: 0 0 var(--moa-space-3);
  border-radius: var(--moa-radius-notification-inner);
  background: var(--moa-color-surface-container-highest);
  overflow: hidden;
}
.markdown :deep(.moa-code-lang) {
  display: block;
  padding: var(--moa-space-1) var(--moa-space-3);
  font-size: var(--moa-type-label-small);
  color: var(--moa-color-on-surface-variant);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.markdown :deep(.moa-code-block pre) {
  margin: 0;
  padding: var(--moa-space-3);
  overflow-x: auto;
}
.markdown :deep(.moa-code-block code) {
  background: none;
  padding: 0;
  font-size: var(--moa-type-body-medium);
}
.markdown :deep(table) {
  border-collapse: collapse;
  margin: 0 0 var(--moa-space-3);
  display: block;
  overflow-x: auto;
}
.markdown :deep(th),
.markdown :deep(td) {
  border: 1px solid var(--moa-color-outline-variant);
  padding: var(--moa-space-1) var(--moa-space-2);
  text-align: start;
}
.markdown :deep(img) {
  max-width: 100%;
  border-radius: var(--moa-radius-notification-inner);
}
.markdown :deep(hr) {
  border: 0;
  border-top: 1px solid var(--moa-color-outline-variant);
  margin: var(--moa-space-4) 0;
}
/* highlight.js token colors from the Material You palette */
.markdown :deep(.hljs-keyword),
.markdown :deep(.hljs-selector-tag),
.markdown :deep(.hljs-built_in) { color: var(--moa-color-primary); }
.markdown :deep(.hljs-string),
.markdown :deep(.hljs-regexp) { color: var(--moa-color-tertiary); }
.markdown :deep(.hljs-number),
.markdown :deep(.hljs-literal) { color: var(--moa-color-secondary); }
.markdown :deep(.hljs-comment) {
  color: var(--moa-color-on-surface-variant);
  font-style: italic;
}
.markdown :deep(.hljs-title),
.markdown :deep(.hljs-name),
.markdown :deep(.hljs-attr) { color: var(--moa-color-primary); }
.markdown :deep(.hljs-variable),
.markdown :deep(.hljs-template-variable) { color: var(--moa-color-error); }
@media (max-width: 599px) {
  /* compact：气泡吃满剩余宽（头像 36 + gap 12），内边距 12 */
  .message-main { max-width: calc(100% - 48px); }
  .bubble { padding: var(--moa-space-3); }
  .message-meta { flex-wrap: wrap; }
  .message-actions { flex-wrap: wrap; }
}
</style>
