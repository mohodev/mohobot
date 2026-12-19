<script setup lang="ts">
// Message composer: auto-growing textarea, staged/active/failed
// attachments, reply preview, slash-command suggestions (wake prefixes
// from /api/v1/commands), voice buttons, model picker, stop/send.
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { Button, Icon, IconButton, Menu, Progress, type MenuItem } from '@/ui';
import { useI18n } from '@/i18n';
import { commandApi } from '@/api/v1';
import type { StagedFile, UploadView } from './useUploads';
import type { VoiceMode } from './useVoice';

export interface ModelOption {
  providerId: string;
  modelName: string;
  label: string;
}

const props = defineProps<{
  draft: string;
  stagedFiles: StagedFile[];
  activeUploads: UploadView[];
  failedUploads: UploadView[];
  replyText: string | null;
  running: boolean;
  sending: boolean;
  sendShortcut: 'enter' | 'shift_enter';
  configId: string;
  models: ModelOption[];
  selectedProvider: string;
  selectedModel: string;
  voiceMode: VoiceMode | null;
  voiceBusy: boolean;
  voiceLevels: number[];
}>();

const emit = defineEmits<{
  'update:draft': [value: string];
  send: [];
  stop: [];
  files: [files: File[]];
  removeStaged: [index: number];
  cancelUpload: [index: number];
  retryUpload: [index: number];
  discardUpload: [index: number];
  cancelReply: [];
  selectModel: [providerId: string, modelName: string];
  configureModels: [];
  openSettings: [];
  startVoice: [mode: VoiceMode];
  finishVoice: [];
  cancelVoice: [];
}>();

const { t } = useI18n();
const textarea = ref<HTMLTextAreaElement>();
const fileInput = ref<HTMLInputElement>();
const composing = ref(false);
const canSend = computed(
  () => Boolean(props.draft.trim() || props.stagedFiles.length) && !props.sending,
);
const modelLabel = computed(() => {
  const found = props.models.find(
    (model) =>
      model.providerId === props.selectedProvider &&
      model.modelName === props.selectedModel,
  );
  return found?.label || props.selectedModel || t('chat.defaultModel');
});
const modelItems = computed<MenuItem[]>(() => [
  {
    value: '__default__',
    label: t('chat.defaultModel'),
    selected: !props.selectedProvider,
  },
  ...props.models.map((model) => ({
    value: `${model.providerId}\n${model.modelName}`,
    label: model.label,
    selected:
      model.providerId === props.selectedProvider &&
      model.modelName === props.selectedModel,
  })),
  {
    value: '__configure__',
    label: props.models.length ? t('chat.configureModels') : t('chat.noModels'),
    icon: 'settings' as const,
    dividerBefore: true,
  },
]);

function onModelSelect(value: string): void {
  if (value === '__default__') emit('selectModel', '', '');
  else if (value === '__configure__') emit('configureModels');
  else {
    const [providerId, modelName] = value.split('\n');
    emit('selectModel', providerId, modelName || '');
  }
}

// ---- slash-command suggestions -------------------------------------------

interface SuggestionCommand {
  effective_command: string;
  description?: string;
  plugin_display_name?: string;
  reserved?: boolean;
}

const allCommands = ref<SuggestionCommand[]>([]);
const wakePrefixes = ref<string[]>(['/']);
const suggestionOpen = ref(false);
const suggestionIndex = ref(0);

function hasWakePrefix(text: string): boolean {
  return wakePrefixes.value.some((prefix) => text.startsWith(prefix));
}

const filteredCommands = computed<SuggestionCommand[]>(() => {
  const text = props.draft;
  if (!text || !hasWakePrefix(text) || text.includes('\n')) return [];
  const strip = (value: string) => {
    let result = value.trim();
    for (const prefix of wakePrefixes.value) {
      if (result.startsWith(prefix)) {
        result = result.slice(prefix.length);
        break;
      }
    }
    return result.toLowerCase();
  };
  const query = strip(text);
  const sortReserved = (list: SuggestionCommand[]) =>
    [...list].sort((a, b) => Number(b.reserved) - Number(a.reserved));
  if (!query) return sortReserved(allCommands.value).slice(0, 12);
  const starts: SuggestionCommand[] = [];
  const contains: SuggestionCommand[] = [];
  for (const command of allCommands.value) {
    const commandText = strip(command.effective_command);
    const meta = `${command.plugin_display_name || ''} ${command.description || ''}`.toLowerCase();
    if (commandText.startsWith(query)) starts.push(command);
    else if (commandText.includes(query) || meta.includes(query)) {
      contains.push(command);
    }
  }
  return [...sortReserved(starts), ...sortReserved(contains)].slice(0, 12);
});

async function fetchCommands(): Promise<void> {
  try {
    const response = await commandApi.list(
      props.configId && props.configId !== 'default' ? props.configId : undefined,
    );
    if (response.data.status !== 'ok') return;
    const data = response.data.data as unknown as {
      items?: Record<string, unknown>[];
      wake_prefix?: string[];
    };
    if (Array.isArray(data.wake_prefix) && data.wake_prefix.length) {
      wakePrefixes.value = data.wake_prefix;
    }
    const displayPrefix = wakePrefixes.value[0] || '/';
    const result: SuggestionCommand[] = [];
    const seen = new Set<string>();
    const add = (item: Record<string, unknown>) => {
      if (!item.enabled) return;
      if (item.type === 'group') {
        const subs = item.sub_commands as Record<string, unknown>[] | undefined;
        subs?.forEach(add);
        return;
      }
      const base = String(item.effective_command || '');
      if (!base) return;
      const effective = hasWakePrefix(base) ? base : `${displayPrefix}${base}`;
      if (seen.has(effective)) return;
      seen.add(effective);
      result.push({
        effective_command: effective,
        description: String(item.description || ''),
        plugin_display_name: String(item.plugin_display_name || ''),
        reserved: Boolean(item.reserved),
      });
      const aliases = item.aliases as string[] | undefined;
      for (const alias of aliases || []) {
        const aliasCommand = hasWakePrefix(alias)
          ? alias
          : `${displayPrefix}${alias}`;
        if (seen.has(aliasCommand)) continue;
        seen.add(aliasCommand);
        result.push({
          effective_command: aliasCommand,
          description: String(item.description || ''),
          plugin_display_name: String(item.plugin_display_name || ''),
          reserved: Boolean(item.reserved),
        });
      }
    };
    (data.items || []).forEach(add);
    allCommands.value = result;
  } catch {
    // Suggestions are best-effort; chat works without them.
  }
}

watch(() => props.configId, fetchCommands);
onMounted(fetchCommands);

function pickCommand(command: SuggestionCommand): void {
  emit('update:draft', `${command.effective_command} `);
  suggestionOpen.value = false;
  void nextTick(() => textarea.value?.focus());
}

// ---- input handling --------------------------------------------------------

function autoResize(): void {
  const element = textarea.value;
  if (!element) return;
  element.style.height = 'auto';
  element.style.height = `${Math.min(element.scrollHeight, 200)}px`;
}

watch(
  () => props.draft,
  () => {
    void nextTick(autoResize);
    suggestionOpen.value =
      !composing.value && filteredCommands.value.length > 0;
    suggestionIndex.value = 0;
  },
);

function onKeydown(event: KeyboardEvent): void {
  if (suggestionOpen.value && filteredCommands.value.length) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      suggestionIndex.value =
        (suggestionIndex.value + 1) % filteredCommands.value.length;
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      suggestionIndex.value =
        (suggestionIndex.value - 1 + filteredCommands.value.length) %
        filteredCommands.value.length;
      return;
    }
    if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
      const command = filteredCommands.value[suggestionIndex.value];
      if (command && props.draft.trim() !== command.effective_command) {
        event.preventDefault();
        pickCommand(command);
        return;
      }
    }
    if (event.key === 'Escape') {
      suggestionOpen.value = false;
      return;
    }
  }
  if (event.key !== 'Enter' || composing.value) return;
  const isSendHotkey =
    event.ctrlKey ||
    event.metaKey ||
    (props.sendShortcut === 'enter' ? !event.shiftKey : event.shiftKey);
  if (isSendHotkey) {
    event.preventDefault();
    if (canSend.value) emit('send');
  }
}

function onPaste(event: ClipboardEvent): void {
  const files = Array.from(event.clipboardData?.files || []);
  if (files.length) {
    event.preventDefault();
    emit('files', files);
  }
}

function onDrop(event: DragEvent): void {
  const files = Array.from(event.dataTransfer?.files || []);
  if (files.length) emit('files', files);
}

function onFileChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  if (input.files?.length) emit('files', Array.from(input.files));
  input.value = '';
}

function focus(): void {
  textarea.value?.focus();
}

defineExpose({ focus });
</script>

<template>
  <div class="composer" @dragover.prevent @drop.prevent="onDrop">
    <div v-if="suggestionOpen && filteredCommands.length" class="suggestions" role="listbox" :aria-label="t('chat.commands')">
      <button
        v-for="(command, index) in filteredCommands"
        :key="command.effective_command"
        type="button"
        class="suggestion"
        :class="{ active: index === suggestionIndex }"
        role="option"
        :aria-selected="index === suggestionIndex"
        @mousedown.prevent="pickCommand(command)"
        @mouseenter="suggestionIndex = index"
      >
        <span class="suggestion-command">{{ command.effective_command }}</span>
        <span class="suggestion-desc">
          {{ command.description || command.plugin_display_name }}
        </span>
      </button>
    </div>

    <div v-if="replyText !== null" class="reply-preview">
      <Icon name="reply" :size="14" />
      <span class="reply-text">{{ replyText }}</span>
      <IconButton icon="x" :label="t('chat.cancelReply')" @click="emit('cancelReply')" />
    </div>

    <div
      v-if="stagedFiles.length || activeUploads.length || failedUploads.length"
      class="attachments"
    >
      <div v-for="(file, index) in stagedFiles" :key="`staged-${index}`" class="attachment">
        <img v-if="file.type === 'image'" :src="file.url" :alt="file.original_name" />
        <Icon v-else :name="file.type === 'record' ? 'audio' : 'file'" :size="20" />
        <span class="attachment-name">{{ file.original_name }}</span>
        <IconButton icon="x" :label="t('chat.removeAttachment')" @click="emit('removeStaged', index)" />
      </div>
      <div v-for="(upload, index) in activeUploads" :key="`active-${index}`" class="attachment">
        <Icon name="upload" :size="20" />
        <span class="attachment-name">
          {{ upload.name }} · {{ t('chat.uploading', { percent: upload.percent }) }}
        </span>
        <Progress :value="upload.percent" class="attachment-progress" />
        <IconButton icon="x" :label="t('chat.cancelUpload')" @click="emit('cancelUpload', index)" />
      </div>
      <div v-for="(upload, index) in failedUploads" :key="`failed-${index}`" class="attachment failed">
        <Icon name="alert" :size="20" />
        <span class="attachment-name" :title="upload.error">
          {{ upload.name }} · {{ t('chat.uploadFailed') }}
        </span>
        <IconButton icon="refresh" :label="t('chat.retryUpload')" @click="emit('retryUpload', index)" />
        <IconButton icon="x" :label="t('chat.cancelUpload')" @click="emit('discardUpload', index)" />
      </div>
    </div>

    <div v-if="voiceMode" class="voice-bar" role="status">
      <span class="voice-dot" />
      <span>{{ t('chat.voiceRecording') }}</span>
      <span class="voice-levels" aria-hidden="true">
        <span
          v-for="(level, index) in voiceLevels.slice(-32)"
          :key="index"
          :style="{ height: `${4 + Math.round(level * 20)}px` }"
        />
      </span>
      <Button variant="text" size="sm" @click="emit('cancelVoice')">
        {{ t('chat.voiceCancel') }}
      </Button>
      <Button size="sm" :loading="voiceBusy" @click="emit('finishVoice')">
        {{ t('chat.voiceStop') }}
      </Button>
    </div>

    <div class="composer-box">
      <textarea
        ref="textarea"
        class="composer-input"
        rows="1"
        :value="draft"
        :placeholder="t('chat.placeholder')"
        :disabled="Boolean(voiceMode)"
        @input="emit('update:draft', ($event.target as HTMLTextAreaElement).value)"
        @keydown="onKeydown"
        @paste="onPaste"
        @compositionstart="composing = true"
        @compositionend="composing = false"
        @blur="suggestionOpen = false"
      />
      <div class="composer-actions">
        <input ref="fileInput" type="file" multiple hidden @change="onFileChange" />
        <IconButton
          icon="paperclip"
          :label="t('chat.upload')"
          :disabled="Boolean(voiceMode)"
          @click="fileInput?.click()"
        />
        <IconButton
          icon="mic"
          :label="t('chat.voiceTranscribe')"
          :disabled="Boolean(voiceMode) || voiceBusy"
          @click="emit('startVoice', 'transcribe')"
        />
        <IconButton
          icon="audio"
          :label="t('chat.voiceSendAudio')"
          :disabled="Boolean(voiceMode) || voiceBusy"
          @click="emit('startVoice', 'audio')"
        />
        <Menu :items="modelItems" @select="onModelSelect">
          <template #activator="{ toggle }">
            <Button variant="text" size="sm" icon="sparkles" class="model-button" @click="toggle">
              <span class="model-label">{{ modelLabel }}</span>
            </Button>
          </template>
        </Menu>
        <IconButton icon="sliders" :label="t('chat.settings')" @click="emit('openSettings')" />
        <span class="composer-spacer" />
        <Button
          v-if="running"
          variant="danger"
          icon="stop"
          @click="emit('stop')"
        >
          {{ t('chat.stop') }}
        </Button>
        <Button
          v-else
          icon="send"
          :disabled="!canSend"
          @click="emit('send')"
        >
          {{ t('chat.send') }}
        </Button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.composer {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: var(--moa-space-2);
}
.suggestions {
  position: absolute;
  bottom: calc(100% + var(--moa-space-2));
  inset-inline: 0;
  /* 键盘弹出时不顶出可视区 */
  max-height: min(320px, 50dvh);
  overflow-y: auto;
  padding: var(--moa-space-2);
  border-radius: var(--moa-radius-menu);
  background: var(--moa-color-surface-container-high);
  box-shadow: var(--moa-shadow-menu);
  z-index: 5;
}
.suggestion {
  display: flex;
  gap: var(--moa-space-3);
  align-items: center;
  width: 100%;
  min-height: var(--moa-touch-target);
  padding: var(--moa-space-2) var(--moa-space-3);
  border: 0;
  border-radius: var(--moa-radius-control);
  background: none;
  color: var(--moa-color-on-surface);
  font: inherit;
  text-align: start;
  cursor: pointer;
}
.suggestion.active {
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
}
.suggestion-command {
  font-family: var(--moa-font-family-mono);
  font-size: var(--moa-type-body-medium);
  flex: none;
}
.suggestion-desc {
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.reply-preview {
  display: flex;
  align-items: center;
  gap: var(--moa-space-2);
  padding: var(--moa-space-1) var(--moa-space-2) var(--moa-space-1) var(--moa-space-3);
  border-radius: var(--moa-radius-notification-inner);
  background: var(--moa-color-surface-container);
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-medium);
}
.reply-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.attachments {
  display: flex;
  flex-wrap: wrap;
  gap: var(--moa-space-2);
}
.attachment {
  display: flex;
  align-items: center;
  gap: var(--moa-space-2);
  max-width: min(280px, 100%);
  padding: var(--moa-space-1) var(--moa-space-1) var(--moa-space-1) var(--moa-space-3);
  border-radius: var(--moa-radius-notification-inner);
  background: var(--moa-color-surface-container);
  font-size: var(--moa-type-body-small);
}
.attachment.failed {
  background: var(--moa-color-error-container);
  color: var(--moa-color-on-error-container);
}
.attachment img {
  width: 36px;
  height: 36px;
  object-fit: cover;
  border-radius: var(--moa-radius-control);
}
.attachment-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.attachment-progress {
  width: 64px;
}
.voice-bar {
  display: flex;
  align-items: center;
  gap: var(--moa-space-3);
  padding: var(--moa-space-2) var(--moa-space-3);
  border-radius: var(--moa-radius-notification);
  background: var(--moa-color-error-container);
  color: var(--moa-color-on-error-container);
  font-size: var(--moa-type-body-medium);
}
.voice-dot {
  width: 10px;
  height: 10px;
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-error);
  animation: moa-pulse 1.2s infinite;
}
@keyframes moa-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
.voice-levels {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: 1;
  height: 24px;
  overflow: hidden;
}
.voice-levels span {
  width: 3px;
  border-radius: var(--moa-radius-full);
  background: currentColor;
  opacity: 0.7;
}
.composer-box {
  border-radius: var(--moa-radius-notification);
  background: var(--moa-color-surface-container-high);
  padding: var(--moa-space-2);
}
.composer-input {
  width: 100%;
  box-sizing: border-box;
  border: 0;
  resize: none;
  background: none;
  color: var(--moa-color-on-surface);
  font: inherit;
  font-size: var(--moa-type-body-large);
  line-height: var(--moa-type-body-large-line);
  padding: var(--moa-space-2) var(--moa-space-3);
  outline: none;
  max-height: 200px;
}
.composer-input::placeholder {
  color: var(--moa-color-on-surface-variant);
}
.composer-actions {
  display: flex;
  align-items: center;
  gap: var(--moa-space-1);
  flex-wrap: wrap;
}
.model-button {
  min-width: 0;
}
.model-label {
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.composer-spacer {
  flex: 1;
}
@media (max-width: 599px) {
  /* compact：模型名截断收窄，附件名可缩，语音条换行 */
  .model-label { max-width: 96px; }
  .attachment { max-width: 100%; }
  .attachment-name { min-width: 0; }
  .voice-bar { flex-wrap: wrap; }
  .composer-input { max-height: 40dvh; }
}
</style>
