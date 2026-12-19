<script setup lang="ts">
// Thread side panel: history + streaming replies over
// POST /chat/threads/{id}/messages (SSE, same payload vocabulary).
// Button interactions and plugin-view actions stay inside the thread.
import { nextTick, reactive, ref, watch } from 'vue';
import { Button, IconButton, Progress } from '@/ui';
import { useI18n } from '@/i18n';
import { chatApi } from '@/api/v1';
import { fetchWithAuth } from '@/api/http';
import {
  appendError,
  applyStreamPayload,
  buildChatRequestFlags,
  drainSseFrames,
  normalizeHistoryRecord,
} from './chatCore.mjs';
import MessageBubble from './MessageBubble.vue';
import type { ViewActionInput, ViewReceipt } from './useMessages';
import type { ChatRecord, ChatThread } from './types';

const props = defineProps<{
  thread: ChatThread;
  showReasoning: boolean;
  getProviderSelection: () => { providerId: string; modelName: string };
  resolveMedia: (records: ChatRecord[]) => Promise<void>;
}>();

const emit = defineEmits<{
  close: [];
  delete: [thread: ChatThread];
  copy: [record: ChatRecord];
}>();

const { t, locale } = useI18n();
const messages = ref<ChatRecord[]>([]);
const draft = ref('');
const sending = ref(false);
const loading = ref(false);
const loadError = ref(false);
const messagesEl = ref<HTMLElement>();
let loadEpoch = 0;

async function scrollToBottom(): Promise<void> {
  await nextTick();
  const element = messagesEl.value;
  if (element) element.scrollTop = element.scrollHeight;
}

async function loadThread(threadId: string): Promise<void> {
  const epoch = ++loadEpoch;
  loading.value = true;
  loadError.value = false;
  try {
    const response = await chatApi.getThread(threadId);
    if (epoch !== loadEpoch) return;
    if (response.data?.status !== 'ok') throw new Error('load failed');
    const history = response.data?.data?.history || [];
    messages.value = history.map(normalizeHistoryRecord);
    await props.resolveMedia(messages.value);
    await scrollToBottom();
  } catch (error) {
    if (epoch !== loadEpoch) return;
    console.error('Failed to load thread:', error);
    messages.value = [];
    loadError.value = true;
  } finally {
    if (epoch === loadEpoch) loading.value = false;
  }
}

watch(
  () => props.thread.thread_id,
  (threadId) => void loadThread(threadId),
  { immediate: true },
);

async function readSse(
  body: ReadableStream<Uint8Array>,
  onPayload: (payload: unknown) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const drained = drainSseFrames(buffer);
    buffer = drained.rest;
    for (const payload of drained.payloads) onPayload(payload);
  }
}

function applyTo(botRecord: ChatRecord, payload: unknown): void {
  const result = applyStreamPayload(botRecord, payload);
  if (result.mediaPart) {
    const part = result.mediaPart;
    botRecord.content.message.push(part);
    void props.resolveMedia([botRecord]);
  }
  void scrollToBottom();
}

async function streamThreadMessage(
  parts: Record<string, unknown>[],
  botRecord: ChatRecord,
  showBot: () => void,
): Promise<void> {
  const selection = props.getProviderSelection();
  const response = await fetchWithAuth(
    chatApi.sendThreadMessageUrl(props.thread.thread_id),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: parts,
        flags: buildChatRequestFlags(),
        locale: locale.value,
        selected_provider: selection.providerId,
        selected_model: selection.modelName,
      }),
    },
  );
  if (!response.ok || !response.body) {
    throw new Error(`Thread request failed: ${response.status}`);
  }
  await readSse(response.body, (payload) => {
    const type = (payload as { type?: string; t?: string })?.type ||
      (payload as { t?: string })?.t;
    if (type !== 'end' && type !== 'user_message_saved') showBot();
    applyTo(botRecord, payload);
  });
}

async function send(): Promise<void> {
  const text = draft.value.trim();
  if (!text || sending.value) return;
  draft.value = '';
  const messageId = crypto.randomUUID?.() || `${Date.now()}`;
  messages.value.push(
    reactive<ChatRecord>({
      id: `local-thread-user-${messageId}`,
      created_at: new Date().toISOString(),
      content: { type: 'user', message: [{ type: 'plain', text }] },
    }),
  );
  const botRecord = reactive<ChatRecord>({
    id: `local-thread-bot-${messageId}`,
    created_at: new Date().toISOString(),
    content: { type: 'bot', message: [], reasoning: '', isLoading: true },
  });
  messages.value.push(botRecord);
  sending.value = true;
  await scrollToBottom();
  try {
    await streamThreadMessage([{ type: 'plain', text }], botRecord, () => {});
  } catch (error) {
    appendError(botRecord, error, 'connection_error');
  } finally {
    sending.value = false;
    await scrollToBottom();
  }
}

async function handleButtonClick(
  record: ChatRecord,
  callbackData: string,
): Promise<void> {
  if (sending.value || !callbackData) return;
  const botRecord = reactive<ChatRecord>({
    id: `local-thread-button-bot-${Date.now()}`,
    created_at: new Date().toISOString(),
    content: { type: 'bot', message: [], reasoning: '', isLoading: true },
  });
  let visible = false;
  const showBot = () => {
    if (visible) return;
    visible = true;
    messages.value.push(botRecord);
    void scrollToBottom();
  };
  sending.value = true;
  try {
    await streamThreadMessage(
      [
        {
          type: 'button_interaction',
          callback_data: callbackData,
          source_message_id: record.id,
        },
      ],
      botRecord,
      showBot,
    );
  } catch (error) {
    showBot();
    appendError(botRecord, error, 'connection_error');
  } finally {
    sending.value = false;
  }
}

function runViewAction(
  viewId: string,
  input: ViewActionInput,
): Promise<ViewReceipt> {
  if (sending.value) {
    return Promise.reject(new Error('Wait for the current reply to finish.'));
  }
  const botRecord = reactive<ChatRecord>({
    id: `local-thread-view-${input.interaction_id}`,
    created_at: new Date().toISOString(),
    content: { type: 'bot', message: [], reasoning: '', isLoading: true },
  });
  let visible = false;
  sending.value = true;
  return new Promise<ViewReceipt>((resolve, reject) => {
    let acknowledged = false;
    void (async () => {
      try {
        const response = await fetchWithAuth(
          `/api/v1/chat/views/${encodeURIComponent(viewId)}/actions`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(input),
          },
        );
        if (!response.headers.get('content-type')?.includes('text/event-stream')) {
          const result = await response.json().catch(() => ({}));
          if (!response.ok) {
            throw Object.assign(new Error(result.message || 'View action failed.'), result);
          }
          acknowledged = true;
          resolve(result as ViewReceipt);
          return;
        }
        if (!response.ok || !response.body) throw new Error('View action stream unavailable.');
        await readSse(response.body, (payload) => {
          const typed = payload as { type?: string; data?: unknown };
          if (typed.type === 'ui_action_result') {
            acknowledged = true;
            resolve(typed.data as ViewReceipt);
            return;
          }
          if (!visible && typed.type !== 'end' && typed.type !== 'user_message_saved') {
            visible = true;
            messages.value.push(botRecord);
          }
          applyTo(botRecord, payload);
        });
        if (!acknowledged) {
          const status = await fetchWithAuth(
            `/api/v1/chat/views/${encodeURIComponent(viewId)}/actions/${encodeURIComponent(input.interaction_id)}`,
          );
          const outcome = await status.json().catch(() => ({}));
          if (status.ok) resolve(outcome as ViewReceipt);
          else throw Object.assign(new Error(outcome.message || 'Unknown outcome.'), outcome);
        }
      } catch (error) {
        if (!acknowledged) reject(error);
        else applyTo(botRecord, { type: 'error', data: String((error as Error).message) });
      } finally {
        sending.value = false;
      }
    })();
  });
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void send();
  }
}
</script>

<template>
  <aside class="thread-panel">
    <div class="panel-head">
      <span class="panel-title">{{ t('chat.thread') }}</span>
      <IconButton
        icon="trash"
        :label="t('chat.threadDelete')"
        @click="emit('delete', thread)"
      />
      <IconButton icon="x" :label="t('chat.closePanel')" @click="emit('close')" />
    </div>
    <blockquote v-if="thread.selected_text" class="selected-text">
      <span>{{ t('chat.selectedText') }}</span>
      <p>{{ thread.selected_text }}</p>
    </blockquote>

    <div ref="messagesEl" class="thread-messages">
      <Progress v-if="loading" />
      <p v-else-if="loadError" class="note error">
        {{ t('chat.threadLoadFailed') }}
        <Button variant="text" size="sm" @click="loadThread(thread.thread_id)">
          {{ t('common.retry') }}
        </Button>
      </p>
      <MessageBubble
        v-for="record in messages"
        :key="String(record.id)"
        :record="record"
        variant="thread"
        :show-reasoning="showReasoning"
        :run-view-action="runViewAction"
        @copy="emit('copy', $event)"
        @button-click="handleButtonClick"
      />
    </div>

    <div class="thread-composer">
      <textarea
        v-model="draft"
        rows="2"
        :placeholder="t('chat.threadPlaceholder')"
        @keydown="onKeydown"
      />
      <Button icon="send" :disabled="!draft.trim() || sending" @click="send">
        {{ t('chat.send') }}
      </Button>
    </div>
  </aside>
</template>

<style scoped>
.thread-panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  width: min(clamp(320px, 30vw, 440px), 92vw);
  border-inline-start: 1px solid var(--moa-color-outline-variant);
  background: var(--moa-color-surface-container-low);
}
.panel-head {
  display: flex;
  align-items: center;
  gap: var(--moa-space-1);
  padding: var(--moa-space-3) var(--moa-space-3) var(--moa-space-2);
}
.panel-title {
  flex: 1;
  font-size: var(--moa-type-title-small);
  font-weight: var(--moa-weight-medium);
}
.selected-text {
  margin: 0 var(--moa-space-3) var(--moa-space-2);
  padding: var(--moa-space-2) var(--moa-space-3);
  border-inline-start: 3px solid var(--moa-color-primary);
  border-radius: var(--moa-radius-control);
  background: var(--moa-color-surface-container);
  font-size: var(--moa-type-body-small);
  color: var(--moa-color-on-surface-variant);
}
.selected-text p {
  margin: var(--moa-space-1) 0 0;
  color: var(--moa-color-on-surface);
  max-height: 96px;
  overflow-y: auto;
}
.thread-messages {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 var(--moa-space-3);
}
.note {
  padding: var(--moa-space-3);
  font-size: var(--moa-type-body-medium);
}
.note.error {
  color: var(--moa-color-error);
}
.thread-composer {
  display: flex;
  gap: var(--moa-space-2);
  align-items: flex-end;
  padding: var(--moa-space-3);
  padding-bottom: calc(var(--moa-space-3) + var(--moa-safe-bottom));
  border-top: 1px solid var(--moa-color-outline-variant);
}
.thread-composer textarea {
  flex: 1;
  min-width: 0;
  box-sizing: border-box;
  resize: none;
  border: 0;
  border-radius: var(--moa-radius-notification-inner);
  background: var(--moa-color-surface-container-high);
  color: var(--moa-color-on-surface);
  font: inherit;
  font-size: var(--moa-type-body-medium);
  padding: var(--moa-space-3);
  outline: none;
}
</style>
