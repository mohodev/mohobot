<script setup lang="ts">
import { computed, ref } from 'vue';
import { Card, Chip, FadeImage, Icon, IconButton, Menu, Switch, type MenuItem } from '@/ui';
import { useI18n } from '@/i18n';
import { pluginDescription, pluginDisplayName, type PluginRow } from '../shared';

const props = defineProps<{ plugin: PluginRow; pinned: boolean }>();
const emit = defineEmits<{
  open: [plugin: PluginRow];
  toggle: [plugin: PluginRow, enabled: boolean];
  action: [plugin: PluginRow, action: string];
}>();

const { t, locale } = useI18n();
const logoFailed = ref(false);

const displayName = computed(() => pluginDisplayName(props.plugin, locale.value));
const description = computed(() => pluginDescription(props.plugin, locale.value));
const stateLabel = computed(() => {
  const plugin = props.plugin;
  if (plugin.state === 'failed' || plugin.error) return t('extension.status.failed');
  if (plugin.activated) return t('extension.status.loaded');
  if (plugin.enabled) return t('extension.status.enabled');
  return t('extension.status.disabled');
});
const stateClass = computed(() => {
  const plugin = props.plugin;
  if (plugin.state === 'failed' || plugin.error) return 'is-error';
  if (plugin.activated) return 'is-success';
  if (plugin.enabled) return 'is-primary';
  return 'is-muted';
});
const hasPages = computed(
  () => (props.plugin.pages?.length || 0) > 0 || (props.plugin.views?.length || 0) > 0,
);

const menuItems = computed<MenuItem[]>(() => {
  const plugin = props.plugin;
  const items: MenuItem[] = [
    {
      value: 'pin',
      label: props.pinned ? t('extension.actions.unpin') : t('extension.actions.pin'),
      icon: 'pin',
    },
    { value: 'readme', label: t('extension.actions.readme'), icon: 'book' },
    { value: 'changelog', label: t('extension.actions.changelog'), icon: 'listChecks' },
    {
      value: 'page',
      label: t('extension.actions.openPage'),
      icon: 'external',
      disabled: !hasPages.value || !plugin.activated,
    },
    { value: 'config', label: t('extension.actions.configure'), icon: 'sliders' },
    { value: 'reload', label: t('extension.actions.reload'), icon: 'refresh' },
    { value: 'handlers', label: t('extension.actions.viewHandlers'), icon: 'layers' },
  ];
  if (!plugin.reserved) {
    items.push(
      { value: 'update', label: t('extension.actions.update'), icon: 'download' },
      { value: 'source', label: t('extension.actions.changeSource'), icon: 'link' },
      {
        value: 'uninstall',
        label: t('extension.actions.uninstall'),
        icon: 'trash',
        danger: true,
        dividerBefore: true,
      },
    );
  }
  return items;
});
</script>

<template>
  <Card class="plugin-card" padding="md">
    <div class="card-head">
      <button class="card-main" type="button" @click="emit('open', plugin)">
        <span class="logo">
          <FadeImage
            v-if="plugin.logo && !logoFailed"
            class="logo-img"
            :src="plugin.logo"
            radius="var(--moa-radius-lg)"
            @error="logoFailed = true"
          />
          <Icon v-else name="puzzle" :size="26" />
        </span>
        <span class="titles">
          <span class="name-row">
            <span class="name">{{ displayName }}</span>
            <span v-if="displayName !== plugin.name" class="id">({{ plugin.name }})</span>
            <Icon v-if="pinned" name="pin" :size="15" class="pin-icon" />
          </span>
          <span class="meta">
            <span v-if="plugin.version">v{{ plugin.version }}</span>
            <span v-if="plugin.author">· {{ plugin.author }}</span>
          </span>
        </span>
      </button>
      <Switch
        :model-value="!!plugin.enabled"
        :label="plugin.enabled ? t('extension.actions.disable') : t('extension.actions.enable')"
        @update:model-value="emit('toggle', plugin, $event)"
      />
      <Menu :items="menuItems" align="end" @select="emit('action', plugin, $event)">
        <template #activator="{ toggle }">
          <IconButton
            icon="moreVertical"
            :label="t('common.actions')"
            @click="toggle"
          />
        </template>
      </Menu>
    </div>

    <p class="description">{{ description || t('extension.plugins.noDescription') }}</p>

    <div class="chip-row">
      <span class="state-chip" :class="stateClass">{{ stateLabel }}</span>
      <Chip v-if="plugin.reserved" variant="suggestion">
        {{ t('extension.status.reserved') }}
      </Chip>
      <button
        v-if="plugin.has_update"
        class="update-chip"
        type="button"
        @click="emit('action', plugin, 'update')"
      >
        {{ t('extension.status.hasUpdate', { version: plugin.online_version || '' }) }}
      </button>
      <Chip v-for="tag in plugin.tags || []" :key="tag" variant="suggestion">
        {{ tag }}
      </Chip>
      <Chip v-if="plugin.astrbot_version" variant="suggestion">
        {{ plugin.astrbot_version }}
      </Chip>
    </div>
  </Card>
</template>

<style scoped>
.plugin-card {
  height: 100%;
}
.card-head :deep(.moa-switch-label) {
  display: none;
}
.card-head {
  display: flex;
  align-items: center;
  gap: var(--moa-space-2);
}
.card-main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: var(--moa-space-3);
  padding: 0;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.logo {
  flex: none;
  width: 48px;
  height: 48px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--moa-radius-lg);
  background: var(--moa-color-primary-container);
  color: var(--moa-color-on-primary-container);
  overflow: hidden;
}
.logo-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.titles {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.name-row {
  display: flex;
  align-items: center;
  gap: var(--moa-space-2);
  min-width: 0;
}
.name {
  font-size: var(--moa-type-title-medium);
  font-weight: var(--moa-weight-semibold);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.id {
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
}
.pin-icon {
  color: var(--moa-color-primary);
  flex: none;
}
.meta {
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-small);
}
.description {
  margin: var(--moa-space-3) 0;
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-medium);
  line-height: var(--moa-type-body-medium-line);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  min-height: calc(var(--moa-type-body-medium-line) * 2);
}
.chip-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--moa-space-2);
  align-items: center;
}
.state-chip,
.update-chip {
  display: inline-flex;
  align-items: center;
  min-height: 28px;
  padding: 2px var(--moa-space-3);
  border-radius: var(--moa-radius-sm);
  font-size: var(--moa-type-label-medium);
  font-weight: var(--moa-weight-medium);
}
.state-chip.is-success {
  background: var(--moa-color-success-container);
  color: var(--moa-color-on-success-container);
}
.state-chip.is-error {
  background: var(--moa-color-error-container);
  color: var(--moa-color-on-error-container);
}
.state-chip.is-primary {
  background: var(--moa-color-primary-container);
  color: var(--moa-color-on-primary-container);
}
.state-chip.is-muted {
  background: var(--moa-color-surface-container-high);
  color: var(--moa-color-on-surface-variant);
}
.update-chip {
  position: relative;
  border: none;
  background: var(--moa-color-tertiary-container);
  color: var(--moa-color-on-tertiary-container);
  cursor: pointer;
  font: inherit;
}
/* 可点 chip 透明扩面到 48（视觉 28 不变） */
.update-chip::after {
  content: "";
  position: absolute;
  inset: -10px 0;
}
</style>
