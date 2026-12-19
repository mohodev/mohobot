<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Button, EmptyState, Progress } from '@/ui';
import { fetchWithAuth, httpClient } from '@/api/http';
import { pluginApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useAppearanceStore } from '@/stores/appearance';
import {
  BRIDGE_CHANNELS,
  bridgeThemeColors,
  buildBridgeApiPath,
  filenameFromContentDisposition,
  isBridgeChannel,
  parseSseBlock,
} from '../extensionLogic.mjs';
import {
  downloadBlob,
  envelopeData,
  errorMessage,
  pluginDisplayName,
  pluginViewTitle,
  type PluginRow,
} from '../shared';

// Plugin page host (iframe + postMessage bridge).
//
// Compatibility contract kept for plugin authors: channel
// `astrbot-plugin-page`, guest globals `window.AstrBotPluginView` /
// `window.AstrBotPluginPage`, CSS variables `--astrbot-color-*`.
// moa aliases are injected alongside (dual compat): channel
// `moa-plugin-page`, `window.MoaPluginView` / `window.MoaPluginPage`,
// `--moa-color-*`. The host accepts guest messages on either channel
// and mirrors every host->guest message on both; the guest SDK dedupes.
//
// The iframe is sandboxed without allow-same-origin (opaque origin), so
// plugin code cannot reach the dashboard DOM or session token; all API
// access goes through this host, which validates endpoints and keeps
// the auth + confirmation-nonce contract via httpClient/fetchWithAuth.
const props = withDefaults(
  defineProps<{
    pluginId: string;
    viewName: string;
    target?: string;
    sessionId?: string | null;
    /** Chat snapshot view payload (P6); presence switches capability split. */
    snapshot?: Record<string, any> | null;
    /** Per-card session nonce echoed in bridge messages (chat views). */
    sessionNonce?: string | null;
    viewActionHandler?: (input: any) => Promise<any>;
    chatHandler?: (action: 'chat:fill' | 'chat:send', text: string, sessionId: any) => Promise<any>;
  }>(),
  { target: 'plugin_page', sessionId: null, snapshot: null, sessionNonce: null },
);

const { t, locale } = useI18n();
const appearance = useAppearanceStore();

const loading = ref(true);
const error = ref('');
const plugin = ref<PluginRow | null>(null);
const pageTitle = ref('');
const iframeSrc = ref('');
const iframeRef = ref<HTMLIFrameElement | null>(null);
const frameHeight = ref<number | null>(null);

let lockedOrigin: string | null = null;
const sseControllers = new Map<string, AbortController>();

const isDark = computed(() => appearance.dark);
const displayName = computed(() =>
  plugin.value ? pluginDisplayName(plugin.value, locale.value) : props.pluginId,
);

function themeColors(): Record<string, string> {
  const style = getComputedStyle(document.documentElement);
  return bridgeThemeColors((name) => style.getPropertyValue(name));
}

function buildContext(): Record<string, any> {
  const colors = themeColors();
  const context: Record<string, any> = {
    pluginName: props.pluginId,
    displayName: displayName.value,
    pageName: props.viewName,
    pageTitle: pageTitle.value || props.viewName,
    locale: locale.value,
    i18n: plugin.value?.i18n || {},
    target: props.target,
    sessionId: props.sessionId,
    isDark: isDark.value,
    // Legacy key plugin pages already read, plus the moa alias.
    themeColors: colors,
    moaThemeColors: colors,
  };
  if (props.snapshot) context.view = props.snapshot;
  return context;
}

function postToGuest(message: Record<string, any>) {
  const target = iframeRef.value?.contentWindow;
  if (!target) return;
  // Strip Vue reactive proxies / non-cloneable values before posting.
  try {
    message = JSON.parse(JSON.stringify(message));
  } catch {
    // keep the original; postMessage will surface the clone error
  }
  const targetOrigin =
    lockedOrigin && lockedOrigin !== 'null' ? lockedOrigin : '*';
  for (const channel of BRIDGE_CHANNELS) {
    target.postMessage(
      {
        channel,
        ...(props.sessionNonce ? { session: props.sessionNonce } : {}),
        ...message,
      },
      targetOrigin,
    );
  }
}

function sendContext() {
  postToGuest({ kind: 'context', context: buildContext() });
}

function unwrapEnvelope(data: any): any {
  if (data && typeof data === 'object' && data.status === 'error') {
    throw new Error(data.message || 'Plugin bridge request failed.');
  }
  if (data && typeof data === 'object' && 'data' in data) return data.data;
  return data;
}

async function bridgeRequest(config: Record<string, any>): Promise<any> {
  const res = await httpClient.request(config);
  return unwrapEnvelope(res.data);
}

async function handleUpload(message: any): Promise<any> {
  const path = buildBridgeApiPath(props.pluginId, message.endpoint);
  let file: File;
  if (message.file instanceof File) {
    file = message.file;
  } else if (message.fileBuffer) {
    file = new File([message.fileBuffer], message.fileName || 'upload.bin', {
      type: message.fileType || 'application/octet-stream',
      lastModified: message.fileLastModified || Date.now(),
    });
  } else if (message.file && typeof message.file.arrayBuffer === 'function') {
    const buffer = await message.file.arrayBuffer();
    file = new File([buffer], message.fileName || message.file.name || 'upload.bin', {
      type: message.fileType || message.file.type || 'application/octet-stream',
    });
  } else {
    throw new Error('Plugin bridge upload requires a file.');
  }
  const form = new FormData();
  form.append('file', file);
  return bridgeRequest({
    method: 'POST',
    url: path,
    data: form,
    timeout: 60_000,
  });
}

async function handleDownload(message: any): Promise<any> {
  const path = buildBridgeApiPath(props.pluginId, message.endpoint);
  const res = await httpClient.request({
    method: 'GET',
    url: path,
    params: message.params || {},
    responseType: 'blob',
  });
  const blob = res.data instanceof Blob ? res.data : new Blob([res.data]);
  const filename =
    message.filename ||
    filenameFromContentDisposition(res.headers?.['content-disposition']);
  downloadBlob(blob, filename);
  return { filename };
}

async function handleSseSubscribe(message: any): Promise<any> {
  const subscriptionId = String(message.subscriptionId || '');
  if (!subscriptionId) throw new Error('SSE subscriptionId is required.');
  const path = buildBridgeApiPath(props.pluginId, message.endpoint);
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(message.params || {})) {
    if (value !== undefined && value !== null) params.set(key, String(value));
  }
  const url = params.toString() ? `${path}?${params.toString()}` : path;
  const controller = new AbortController();
  sseControllers.set(subscriptionId, controller);

  void (async () => {
    try {
      const response = await fetchWithAuth(url, {
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        throw new Error(`SSE request failed (${response.status})`);
      }
      postToGuest({ kind: 'sse_state', subscriptionId, state: 'open' });
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let lastEventId = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const parsed = parseSseBlock(block, lastEventId);
          lastEventId = parsed.lastEventId;
          if (parsed.hasData) {
            postToGuest({
              kind: 'sse_message',
              subscriptionId,
              data: parsed.data,
              eventType: parsed.eventType,
              lastEventId: parsed.lastEventId,
            });
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
      postToGuest({ kind: 'sse_state', subscriptionId, state: 'closed' });
    } catch (err) {
      if (!controller.signal.aborted) {
        postToGuest({ kind: 'sse_state', subscriptionId, state: 'error' });
      }
    } finally {
      sseControllers.delete(subscriptionId);
    }
  })();

  return { subscriptionId };
}

async function dispatchAction(message: any): Promise<any> {
  switch (message.action) {
    case 'api:get':
      return bridgeRequest({
        method: 'GET',
        url: buildBridgeApiPath(props.pluginId, message.endpoint),
        params: message.params || {},
      });
    case 'api:post':
      return bridgeRequest({
        method: 'POST',
        url: buildBridgeApiPath(props.pluginId, message.endpoint),
        data: message.body || {},
      });
    case 'files:upload':
      return handleUpload(message);
    case 'files:download':
      return handleDownload(message);
    case 'sse:subscribe':
      return handleSseSubscribe(message);
    case 'sse:unsubscribe': {
      const controller = sseControllers.get(String(message.subscriptionId || ''));
      controller?.abort();
      sseControllers.delete(String(message.subscriptionId || ''));
      return { ok: true };
    }
    case 'view:action':
      if (!props.viewActionHandler) {
        throw new Error('View actions are unavailable in this plugin view.');
      }
      return props.viewActionHandler(message.input);
    case 'chat:fill':
    case 'chat:send':
      if (!props.chatHandler) {
        throw new Error('Chat control is unavailable in this plugin view.');
      }
      return props.chatHandler(message.action, String(message.text || ''), message.sessionId);
    default:
      throw new Error(`Unknown plugin bridge action: ${String(message.action)}`);
  }
}

async function onMessage(event: MessageEvent) {
  const frame = iframeRef.value;
  if (!frame || event.source !== frame.contentWindow) return;
  const data = event.data;
  if (!data || !isBridgeChannel(data.channel)) return;
  if (event.origin !== window.location.origin && event.origin !== 'null') return;
  if (lockedOrigin !== null && event.origin !== lockedOrigin) return;
  if (props.sessionNonce && data.session !== props.sessionNonce) return;
  if (lockedOrigin === null) lockedOrigin = event.origin;

  if (data.kind === 'ready') {
    sendContext();
    return;
  }
  if (data.kind === 'resize') {
    const height = Number(data.height);
    if (Number.isFinite(height) && height > 0) frameHeight.value = Math.ceil(height);
    return;
  }
  if (data.kind !== 'request' || !data.requestId) return;
  try {
    const result = await dispatchAction(data);
    postToGuest({
      kind: 'response',
      requestId: data.requestId,
      ok: true,
      data: result,
      ...(props.snapshot ? { snapshot: props.snapshot } : {}),
    });
  } catch (err) {
    postToGuest({
      kind: 'response',
      requestId: data.requestId,
      ok: false,
      error: errorMessage(err),
    });
  }
}

async function load() {
  loading.value = true;
  error.value = '';
  iframeSrc.value = '';
  lockedOrigin = null;
  try {
    const pluginRes = await pluginApi.get(props.pluginId);
    const found = envelopeData<any>(pluginRes);
    if (!found || typeof found !== 'object') {
      error.value = t('extension.pluginView.pluginNotFound');
      return;
    }
    plugin.value = found;
    if (!found.activated) {
      error.value = t('extension.pluginView.pluginDisabled');
      return;
    }
    const pageRes = await pluginApi.page(props.pluginId, props.viewName);
    const page = envelopeData<any>(pageRes) || {};
    if (!page.content_path) {
      error.value = t('extension.pluginView.notFound');
      return;
    }
    pageTitle.value =
      page.title || pluginViewTitle(found, locale.value, props.viewName);
    const separator = page.content_path.includes('?') ? '&' : '?';
    iframeSrc.value = `${page.content_path}${separator}theme=${isDark.value ? 'dark' : 'light'}`;
  } catch (err) {
    error.value = errorMessage(err) || t('extension.pluginView.loadFailed');
  } finally {
    loading.value = false;
  }
}

watch([locale, isDark, () => appearance.seed, () => props.sessionId], () => {
  if (iframeSrc.value) sendContext();
});
watch(
  () => props.snapshot,
  () => {
    if (iframeSrc.value) sendContext();
  },
  { deep: true },
);
watch(
  () => [props.pluginId, props.viewName],
  () => void load(),
);

onMounted(() => {
  window.addEventListener('message', onMessage);
  void load();
});
onBeforeUnmount(() => {
  window.removeEventListener('message', onMessage);
  for (const controller of sseControllers.values()) controller.abort();
  sseControllers.clear();
});
</script>

<template>
  <div class="plugin-frame-wrap">
    <div v-if="loading" class="state">
      <Progress variant="circular" />
      <span>{{ t('extension.pluginView.loading') }}</span>
    </div>
    <EmptyState
      v-else-if="error"
      icon="alert"
      :title="t('extension.pluginView.loadFailed')"
      :description="error"
    >
      <Button variant="tonal" icon="refresh" @click="load">
        {{ t('extension.actions.refresh') }}
      </Button>
    </EmptyState>
    <iframe
      v-else-if="iframeSrc"
      ref="iframeRef"
      class="plugin-frame"
      :class="{ 'is-snapshot': !!snapshot }"
      :style="{
        colorScheme: isDark ? 'dark' : 'light',
        ...(snapshot && frameHeight ? { height: `${frameHeight}px` } : {}),
      }"
      :src="iframeSrc"
      :title="pageTitle || viewName"
      sandbox="allow-scripts allow-forms allow-downloads"
      referrerpolicy="no-referrer"
      :style-color-scheme="isDark ? 'dark' : 'light'"
      @load="sendContext"
    />
  </div>
</template>

<style scoped>
.plugin-frame-wrap {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  width: 100%;
}
.state {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--moa-space-3);
  padding: var(--moa-space-7) 0;
  color: var(--moa-color-on-surface-variant);
}
.plugin-frame {
  flex: 1;
  width: 100%;
  min-height: 480px;
  border: 1px solid var(--moa-color-outline-variant);
  border-radius: var(--moa-radius-card);
  background: var(--moa-color-surface);
}
.plugin-frame.is-snapshot {
  flex: none;
  min-height: 0;
}
</style>
