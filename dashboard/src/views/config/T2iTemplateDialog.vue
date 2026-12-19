<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import { t2iApi } from '@/api/v1';
import { useI18n } from '@/i18n';
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
import { Alert, Button, Chip, Dialog, Progress, TextField } from '@/ui';
import { pageErrorMessage } from '@/utils/p3Pages.mjs';

// T2I 模板编辑器：模板 CRUD + 设启用 + 重置默认 + 服务端 SVG 预览，
// 全部走 /api/v1/t2i/templates*（模板不存进配置档）。
const props = defineProps<{ modelValue: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>();
const { t } = useI18n();
const toast = useToastStore();
const confirm = useConfirmStore();

const loading = ref(false);
const saving = ref(false);
const error = ref('');
const templates = ref<string[]>([]);
const activeTemplate = ref('');
const selected = ref('');
const content = ref('');
const newName = ref('');
const creating = ref(false);
const previewText = ref('moa');
const previewSvg = ref('');
const previewLoading = ref(false);

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const [listRes, activeRes] = await Promise.all([
      t2iApi.listTemplates(),
      t2iApi.getActiveTemplate(),
    ]);
    const rows = (listRes.data?.data ?? []) as Array<unknown>;
    templates.value = rows.map((row) =>
      typeof row === 'string' ? row : String((row as { name?: string })?.name ?? ''),
    ).filter(Boolean);
    activeTemplate.value = activeRes.data?.data?.active_template || '';
    if (!selected.value || !templates.value.includes(selected.value)) {
      selected.value = activeTemplate.value || templates.value[0] || '';
    }
    if (selected.value) await loadContent(selected.value);
  } catch (e) {
    error.value = pageErrorMessage(e, t('config.t2i.loadFailed'));
  } finally {
    loading.value = false;
  }
}

async function loadContent(name: string) {
  try {
    const res = await t2iApi.getTemplate(name);
    content.value = res.data?.data?.content || '';
    previewSvg.value = '';
  } catch (e) {
    error.value = pageErrorMessage(e, t('config.t2i.loadFailed'));
  }
}

watch(
  () => props.modelValue,
  (open) => {
    if (open) void load();
  },
);
onMounted(() => {
  if (props.modelValue) void load();
});

async function selectTemplate(name: string) {
  selected.value = name;
  creating.value = false;
  await loadContent(name);
}

async function save() {
  saving.value = true;
  error.value = '';
  try {
    if (creating.value) {
      const name = newName.value.trim();
      if (!name) throw new Error(t('config.t2i.templateName'));
      await t2iApi.createTemplate({ name, content: content.value });
      selected.value = name;
      creating.value = false;
      newName.value = '';
    } else if (selected.value) {
      await t2iApi.updateTemplate(selected.value, content.value);
    }
    toast.success(t('config.t2i.saved'));
    await load();
  } catch (e) {
    error.value = pageErrorMessage(e, t('config.t2i.saveFailed'));
  } finally {
    saving.value = false;
  }
}

async function setActive(name: string) {
  error.value = '';
  try {
    await t2iApi.setActiveTemplate(name);
    activeTemplate.value = name;
    toast.success(t('config.t2i.activeSet'));
  } catch (e) {
    error.value = pageErrorMessage(e, t('config.t2i.saveFailed'));
  }
}

async function removeTemplate(name: string) {
  const ok = await confirm.confirm({
    title: t('config.t2i.deleteConfirmTitle', { name }),
    confirmText: t('common.delete'),
    cancelText: t('common.cancel'),
    danger: true,
  });
  if (!ok) return;
  error.value = '';
  try {
    await t2iApi.deleteTemplate(name);
    toast.success(t('config.t2i.deleted'));
    if (selected.value === name) selected.value = '';
    await load();
  } catch (e) {
    error.value = pageErrorMessage(e, t('config.t2i.saveFailed'));
  }
}

async function resetDefault() {
  error.value = '';
  try {
    await t2iApi.resetDefaultTemplate();
    toast.success(t('config.t2i.saved'));
    await load();
  } catch (e) {
    error.value = pageErrorMessage(e, t('config.t2i.saveFailed'));
  }
}

async function preview() {
  previewLoading.value = true;
  error.value = '';
  try {
    const res = await t2iApi.render({
      text: previewText.value,
      format: 'svg',
      template_content: content.value,
    });
    const data = res.data?.data ?? res.data;
    previewSvg.value =
      typeof data === 'string' ? data : String(data?.svg ?? data?.content ?? '');
    if (!previewSvg.value) throw new Error(t('config.t2i.previewFailed'));
  } catch (e) {
    error.value = pageErrorMessage(e, t('config.t2i.previewFailed'));
  } finally {
    previewLoading.value = false;
  }
}
</script>

<template>
  <Dialog
    :model-value="modelValue"
    :title="t('config.t2i.title')"
    :width="860"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="p3-form">
      <p class="t2i-note">{{ t('config.t2i.body') }}</p>
      <Alert v-if="error" kind="error" closable :close-label="t('common.close')" @close="error = ''">{{ error }}</Alert>
      <Progress v-if="loading" />
      <div class="t2i-layout">
        <div class="t2i-list">
          <button
            v-for="name in templates"
            :key="name"
            type="button"
            class="t2i-item"
            :class="{ 'is-active': selected === name && !creating }"
            @click="selectTemplate(name)"
          >
            <span class="t2i-item-name">{{ name }}</span>
            <Chip v-if="activeTemplate === name" variant="filter" selected>{{ t('config.t2i.active') }}</Chip>
          </button>
          <Button size="sm" variant="tonal" icon="plus" @click="creating = true; content = ''; newName = ''">
            {{ t('config.t2i.newTemplate') }}
          </Button>
          <Button size="sm" variant="text" icon="refresh" @click="resetDefault">
            {{ t('config.t2i.resetDefault') }}
          </Button>
        </div>
        <div class="t2i-editor">
          <TextField v-if="creating" v-model="newName" :label="t('config.t2i.templateName')" required />
          <TextField
            v-model="content"
            multiline
            :rows="12"
            :label="t('config.t2i.content')"
            class="t2i-content"
          />
          <div class="t2i-actions">
            <Button size="sm" variant="tonal" :loading="saving" @click="save">{{ t('common.save') }}</Button>
            <Button
              v-if="!creating && selected && activeTemplate !== selected"
              size="sm"
              variant="outlined"
              @click="setActive(selected)"
            >
              {{ t('config.t2i.setActive') }}
            </Button>
            <Button
              v-if="!creating && selected"
              size="sm"
              variant="text"
              icon="trash"
              @click="removeTemplate(selected)"
            >
              {{ t('common.delete') }}
            </Button>
          </div>
          <div class="t2i-preview-row">
            <TextField v-model="previewText" :label="t('config.t2i.previewText')" class="t2i-preview-text" />
            <Button size="sm" variant="outlined" icon="eye" :loading="previewLoading" @click="preview">
              {{ t('config.t2i.preview') }}
            </Button>
          </div>
          <!-- 服务端渲染的 SVG 预览（后端生成，非用户 HTML 注入面） -->
          <div v-if="previewSvg" class="t2i-preview" v-html="previewSvg" />
        </div>
      </div>
    </div>
    <template #actions>
      <Button variant="text" @click="emit('update:modelValue', false)">{{ t('common.close') }}</Button>
    </template>
  </Dialog>
</template>

<style scoped src="../shared/page.css"></style>
<style scoped>
.t2i-note { margin: 0; color: var(--moa-color-on-surface-variant); }
.t2i-layout {
  display: grid;
  grid-template-columns: minmax(180px, 240px) minmax(0, 1fr);
  gap: var(--moa-space-4);
  align-items: start;
}
@media (max-width: 720px) {
  .t2i-layout { grid-template-columns: 1fr; }
}
.t2i-list { display: flex; flex-direction: column; gap: var(--moa-space-1); }
.t2i-item {
  display: flex;
  align-items: center;
  gap: var(--moa-space-2);
  min-height: var(--moa-touch-target);
  padding: var(--moa-space-2) var(--moa-space-3);
  border: 0;
  border-radius: var(--moa-radius-control);
  background: transparent;
  color: inherit;
  cursor: pointer;
  text-align: start;
}
.t2i-item:hover { background: var(--moa-color-surface-container-high); }
.t2i-item.is-active {
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
}
.t2i-item-name { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.t2i-editor { display: flex; flex-direction: column; gap: var(--moa-space-3); min-width: 0; }
.t2i-content :deep(textarea) { font-family: var(--moa-font-family-mono); font-size: var(--moa-type-body-small); }
.t2i-actions { display: flex; gap: var(--moa-space-2); flex-wrap: wrap; }
.t2i-preview-row { display: flex; gap: var(--moa-space-2); align-items: flex-end; }
.t2i-preview-text { flex: 1; }
.t2i-preview {
  padding: var(--moa-space-3);
  border-radius: var(--moa-radius-control);
  background: var(--moa-color-surface-container-high);
  overflow-x: auto;
}
.t2i-preview :deep(svg) { max-width: 100%; height: auto; }
@media (max-width: 599px) {
  .t2i-preview-row { flex-wrap: wrap; }
  .t2i-preview-text { flex: 1 1 100%; min-width: 0; }
  .t2i-actions > .moa-btn.is-filled { flex: 1 1 100%; order: 1; }
}
</style>
