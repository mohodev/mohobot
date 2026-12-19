<script setup lang="ts">
// Plugin view card inside a chat message (part.type === 'view').
// Bridge contract preserved for plugin authors: channels
// `astrbot-plugin-page` + `moa-plugin-page` (dual compat, guest dedupes
// mirrored messages), per-card session id, kinds ready/context/
// resize/request/response, action `view:action` only. The iframe is
// sandboxed (allow-scripts, opaque origin) and fed via srcdoc with the
// server bridge SDK prepended; theme colors come from --moa-* tokens.
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { fetchWithAuth } from '@/api/http';
import { useI18n } from '@/i18n';
import { useAppearanceStore } from '@/stores/appearance';
import type { ViewActionInput, ViewReceipt } from './useMessages';
import type { MessagePart } from './types';

const props = defineProps<{
  part: MessagePart;
  runAction: (viewId: string, input: ViewActionInput) => Promise<ViewReceipt>;
}>();

const { t, locale } = useI18n();
const appearance = useAppearanceStore();
const frame = ref<HTMLIFrameElement>();
const srcdoc = ref('');
const failed = ref(false);
const height = ref(240);
const session =
  globalThis.crypto?.randomUUID?.() ||
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
let snapshot: { data: Record<string, unknown>; revision: number } | null = null;
let viewContext: Record<string, unknown> = {};
let disposed = false;

const title = computed(
  () =>
    String(props.part.title || props.part.view_metadata?.title || props.part.name || '') ||
    t('chat.pluginViewLoading'),
);

function themeColors(): Record<string, string> {
  const styles = getComputedStyle(document.documentElement);
  const read = (name: string) => styles.getPropertyValue(name).trim();
  return {
    primary: read('--moa-color-primary'),
    onPrimary: read('--moa-color-on-primary'),
    surface: read('--moa-color-surface'),
    onSurface: read('--moa-color-on-surface'),
    surfaceVariant: read('--moa-color-surface-variant'),
    onSurfaceVariant: read('--moa-color-on-surface-variant'),
    error: read('--moa-color-error'),
    outline: read('--moa-color-outline'),
  };
}

const BRIDGE_CHANNELS = ['astrbot-plugin-page', 'moa-plugin-page'];

function send(message: Record<string, unknown>): void {
  for (const channel of BRIDGE_CHANNELS) {
    frame.value?.contentWindow?.postMessage(
      { channel, session, ...message },
      '*',
    );
  }
}

function sendContext(extra: Record<string, unknown> = {}): void {
  send({
    kind: 'context',
    context: {
      ...viewContext,
      ...extra,
      pageTitle: title.value,
      target: viewContext.target || props.part.target || 'chat_message',
      isDark: appearance.dark,
      themeColors: themeColors(),
      moaThemeColors: themeColors(),
      locale: locale.value,
    },
  });
}

async function receive(event: MessageEvent): Promise<void> {
  if (
    event.source !== frame.value?.contentWindow ||
    !BRIDGE_CHANNELS.includes(event.data?.channel) ||
    (event.origin !== 'null' && event.origin !== window.location.origin)
  ) {
    return;
  }
  const message = event.data;
  if (message.kind === 'ready' && snapshot) {
    sendContext({ view: { id: String(props.part.id), ...snapshot } });
  } else if (message.kind === 'resize' && message.session === session) {
    if (typeof message.height === 'number' && Number.isFinite(message.height)) {
      height.value = Math.max(80, Math.min(1000, message.height));
    }
  } else if (message.kind === 'request' && message.session === session) {
    try {
      if (message.action !== 'view:action') {
        throw Object.assign(
          new Error('This capability is unavailable in chat views.'),
          { code: 'UNSUPPORTED_CAPABILITY' },
        );
      }
      const receipt = await props.runAction(
        String(props.part.id),
        message.input as ViewActionInput,
      );
      if (receipt.snapshot) snapshot = receipt.snapshot;
      send({
        kind: 'response',
        requestId: message.requestId,
        ok: !receipt.error,
        error: receipt.error,
        snapshot: receipt.snapshot
          ? { id: String(props.part.id), ...receipt.snapshot }
          : undefined,
      });
    } catch (failure) {
      const error = failure as {
        snapshot?: { data: Record<string, unknown>; revision: number };
        code?: string;
        message?: string;
      };
      if (error.snapshot) snapshot = error.snapshot;
      send({
        kind: 'response',
        requestId: message.requestId,
        ok: false,
        snapshot: error.snapshot
          ? { id: String(props.part.id), ...error.snapshot }
          : undefined,
        error: {
          code: error.code || 'ACTION_OUTCOME_UNKNOWN',
          message: error.message || 'The action outcome is unknown.',
        },
      });
    }
  }
}

watch([() => appearance.dark, locale], () => {
  if (snapshot) sendContext();
});

onMounted(async () => {
  window.addEventListener('message', receive);
  try {
    const [response, bridgeResponse] = await Promise.all([
      fetchWithAuth(`/api/v1/chat/views/${encodeURIComponent(String(props.part.id))}`),
      fetchWithAuth('/api/v1/plugins/page-bridge-sdk.js'),
    ]);
    if (!response.ok) throw new Error('View unavailable.');
    if (!bridgeResponse.ok) throw new Error('View bridge unavailable.');
    const { data } = await response.json();
    const bridgeSource = await bridgeResponse.text();
    if (disposed) return;
    if (data.view_metadata) props.part.view_metadata = data.view_metadata;
    snapshot = { data: data.data, revision: data.revision };
    viewContext = {
      ...data.context,
      pageName: props.part.name,
      pageTitle: props.part.title || data.context?.pageTitle || props.part.name,
      target: data.target || props.part.target || 'chat_message',
    };
    const doc = new DOMParser().parseFromString(data.html, 'text/html');
    doc.querySelectorAll('base').forEach((element) => element.remove());
    const base = doc.createElement('base');
    base.href = new URL(data.base_url, window.location.origin).href;
    const script = doc.createElement('script');
    script.textContent = bridgeSource;
    doc.head.prepend(base, script);
    srcdoc.value = `<!doctype html>${doc.documentElement.outerHTML}`;
  } catch {
    failed.value = true;
  }
});

onBeforeUnmount(() => {
  disposed = true;
  window.removeEventListener('message', receive);
});
</script>

<template>
  <div class="plugin-view-card">
    <iframe
      v-if="srcdoc"
      ref="frame"
      :srcdoc="srcdoc"
      :style="{ height: `${height}px` }"
      sandbox="allow-scripts"
      :title="title"
    />
    <div v-else class="plugin-view-fallback">
      <p v-if="part.text">{{ part.text }}</p>
      <span role="status">
        {{ failed ? t('chat.pluginViewUnavailable') : t('chat.pluginViewLoading') }}
      </span>
    </div>
  </div>
</template>

<style scoped>
.plugin-view-card {
  margin: var(--moa-space-2) 0;
  overflow: hidden;
  border-radius: var(--moa-radius-notification-inner);
  background: var(--moa-color-surface-container-low);
}
iframe {
  display: block;
  width: 100%;
  border: 0;
  background: transparent;
}
.plugin-view-fallback {
  padding: var(--moa-notification-padding);
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
}
.plugin-view-fallback p {
  margin: 0 0 var(--moa-space-1);
  color: var(--moa-color-on-surface);
}
</style>
