<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from '@/i18n';
import { Button, Checkbox, Chip, Dialog, Icon, IconButton, Progress } from '@/ui';
import {
  applyCapabilitySelection,
  isCapabilitySelected,
  toggleCapabilityValue,
} from './personaLogic.mjs';

// Capability scope editor: tools grouped by MCP/plugin source, skills
// grouped by plugin with local/preset singles. A field value of null
// means "everything available"; selecting everything collapses to null.
type Row = Record<string, any>;
type Field = 'tools' | 'skills';

const props = withDefaults(
  defineProps<{
    tools?: string[] | null;
    skills?: string[] | null;
    availableTools?: Row[];
    availableSkills?: Row[];
    readonly?: boolean;
    saving?: string;
    loadingTools?: boolean;
    loadingSkills?: boolean;
    updateCapability?: (
      field: Field,
      next: string[] | null,
      previous: string[] | null,
    ) => Promise<boolean>;
  }>(),
  {
    tools: null,
    skills: null,
    availableTools: () => [],
    availableSkills: () => [],
    readonly: false,
    saving: '',
    loadingTools: false,
    loadingSkills: false,
    updateCapability: undefined,
  },
);
const emit = defineEmits<{
  'update:tools': [value: string[] | null];
  'update:skills': [value: string[] | null];
}>();
const { t } = useI18n();

interface CapItem {
  key: string;
  name: string;
  description: string;
  meta: string;
  badge: string;
  selected: boolean;
  indeterminate: boolean;
  disabled: boolean;
  configurable: boolean;
  names: string[];
  members: Row[];
}

const selectableTools = computed(() =>
  props.availableTools.filter((tool) => tool.origin !== 'builtin'),
);
const selectableToolNames = computed(() =>
  selectableTools.value.filter((tool) => tool.active !== false).map((tool) => tool.name),
);
const selectableSkillNames = computed(() =>
  props.availableSkills
    .filter((skill) => skill.active !== false && skill.plugin_active !== false)
    .map((skill) => skill.name),
);

function groupItem(
  key: string,
  name: string,
  badge: string,
  members: Row[],
  field: Field,
  countKey: string,
): CapItem {
  const active = members.filter(
    (m) => m.active !== false && m.plugin_active !== false,
  );
  const selectedCount = active.filter((m) =>
    isCapabilitySelected(props[field], m.name),
  ).length;
  return {
    key,
    name,
    description: '',
    meta: t(countKey, { selected: selectedCount, total: active.length }),
    badge,
    selected: active.length > 0 && selectedCount === active.length,
    indeterminate: selectedCount > 0 && selectedCount < active.length,
    disabled: active.length === 0,
    configurable: active.length > 0,
    names: active.map((m) => m.name),
    members,
  };
}

const toolGroups = computed<CapItem[]>(() => {
  const groups = new Map<string, { name: string; origin: string; tools: Row[] }>();
  for (const tool of selectableTools.value) {
    if (tool.origin !== 'mcp' && tool.origin !== 'plugin') continue;
    const sourceId = tool.origin_name || t('persona.capabilities.unknownSource');
    const key = `${tool.origin}:${sourceId}`;
    if (!groups.has(key)) {
      groups.set(key, {
        name: tool.origin_display_name || sourceId,
        origin: tool.origin,
        tools: [],
      });
    }
    groups.get(key)!.tools.push(tool);
  }
  return [...groups.entries()].map(([key, group]) =>
    groupItem(
      key,
      group.name,
      group.origin === 'mcp'
        ? t('persona.capabilities.mcpSource')
        : t('persona.capabilities.pluginSource'),
      group.tools,
      'tools',
      'persona.capabilities.toolCount',
    ),
  );
});

const skillItems = computed<CapItem[]>(() => {
  const items: CapItem[] = [];
  const pluginGroups = new Map<string, { name: string; skills: Row[] }>();
  for (const skill of props.availableSkills) {
    if (skill.active === false) continue;
    if (skill.source_type === 'plugin') {
      const sourceId =
        skill.plugin_name || skill.source_label || t('persona.capabilities.unknownSource');
      const key = `plugin:${sourceId}`;
      if (!pluginGroups.has(key)) {
        pluginGroups.set(key, {
          name: skill.plugin_display_name || skill.source_label || sourceId,
          skills: [],
        });
        items.push(
          groupItem(key, pluginGroups.get(key)!.name, '', [], 'skills', 'persona.capabilities.skillCount'),
        );
      }
      pluginGroups.get(key)!.skills.push(skill);
      continue;
    }
    const badge =
      skill.source_type === 'sandbox_only'
        ? t('persona.capabilities.presetSource')
        : skill.source_type === 'both'
          ? t('persona.capabilities.localAndSandboxSource')
          : t('persona.capabilities.localSource');
    items.push({
      key: `skill:${skill.name}`,
      name: skill.name,
      description: skill.description || '',
      meta: '',
      badge,
      selected: isCapabilitySelected(props.skills, skill.name),
      indeterminate: false,
      disabled: false,
      configurable: false,
      names: [skill.name],
      members: [skill],
    });
  }
  return items.map((item) => {
    const group = pluginGroups.get(item.key);
    if (!group) return item;
    return groupItem(
      item.key,
      group.name,
      t('persona.capabilities.pluginSource'),
      group.skills,
      'skills',
      'persona.capabilities.skillCount',
    );
  });
});

async function apply(field: Field, next: string[] | null, previous: string[] | null) {
  if (props.readonly || props.saving) return false;
  if (props.updateCapability) {
    return (await props.updateCapability(field, next, previous)) !== false;
  }
  if (field === 'tools') emit('update:tools', next);
  else emit('update:skills', next);
  return true;
}

async function toggle(field: Field, item: CapItem) {
  const available = field === 'tools' ? selectableToolNames.value : selectableSkillNames.value;
  const previous = props[field];
  const next = toggleCapabilityValue(previous, available, item.names, item.names.length > 1);
  await apply(field, next, previous);
}

async function toggleAll(field: Field, items: CapItem[]) {
  const names = items.flatMap((item) => item.names);
  if (!names.length) return;
  const available = field === 'tools' ? selectableToolNames.value : selectableSkillNames.value;
  const previous = props[field];
  const next = toggleCapabilityValue(previous, available, names, true);
  await apply(field, next, previous);
}

function listState(items: CapItem[]) {
  const selectable = items.filter((item) => !item.disabled);
  const selected = selectable.filter((item) => item.selected).length;
  return {
    selectable,
    selected,
    all: selectable.length > 0 && selected === selectable.length,
    partial:
      items.some((item) => item.indeterminate) ||
      (selected > 0 && selected < selectable.length),
  };
}

/* ------------------------------------------------- selection dialog */
const dialog = ref<{
  open: boolean;
  field: Field;
  name: string;
  items: Row[];
  chosen: string[];
}>({ open: false, field: 'tools', name: '', items: [], chosen: [] });

function openDialog(field: Field, item: CapItem) {
  if (props.readonly || props.saving || !item.members.length) return;
  dialog.value = {
    open: true,
    field,
    name: item.name,
    items: item.members,
    chosen: item.members
      .filter((m) => isCapabilitySelected(props[field], m.name))
      .map((m) => m.name),
  };
}
const dialogSelectable = computed(() =>
  dialog.value.items.filter((item) => item.active !== false),
);
const dialogAll = computed(
  () =>
    dialogSelectable.value.length > 0 &&
    dialogSelectable.value.every((item) => dialog.value.chosen.includes(item.name)),
);
const dialogPartial = computed(
  () =>
    dialogSelectable.value.some((item) => dialog.value.chosen.includes(item.name)) &&
    !dialogAll.value,
);
function toggleDialogItem(name: string) {
  const chosen = [...dialog.value.chosen];
  const index = chosen.indexOf(name);
  if (index === -1) chosen.push(name);
  else chosen.splice(index, 1);
  dialog.value = { ...dialog.value, chosen };
}
function toggleDialogAll() {
  const names = dialogSelectable.value.map((item) => item.name);
  const chosen = dialogAll.value
    ? dialog.value.chosen.filter((name) => !names.includes(name))
    : [...new Set([...dialog.value.chosen, ...names])];
  dialog.value = { ...dialog.value, chosen };
}
async function saveDialog() {
  const field = dialog.value.field;
  const available = field === 'tools' ? selectableToolNames.value : selectableSkillNames.value;
  const previous = props[field];
  const next = applyCapabilitySelection(
    previous,
    available,
    dialog.value.items.map((item) => item.name),
    dialog.value.chosen,
  );
  if (await apply(field, next, previous)) dialog.value.open = false;
}
</script>

<template>
  <div class="cap-editor">
    <section
      v-for="section in [
        {
          field: 'tools' as Field,
          title: t('persona.capabilities.tools'),
          icon: 'wrench' as const,
          items: toolGroups,
          empty: t('persona.capabilities.noTools'),
          inactive: t('persona.capabilities.toolInactive'),
          configure: t('persona.capabilities.configureTools'),
          loading: loadingTools,
        },
        {
          field: 'skills' as Field,
          title: t('persona.capabilities.skills'),
          icon: 'zap' as const,
          items: skillItems,
          empty: t('persona.capabilities.noSkills'),
          inactive: t('persona.capabilities.skillInactive'),
          configure: t('persona.capabilities.configureSkills'),
          loading: loadingSkills,
        },
      ]"
      :key="section.field"
      class="cap-list"
    >
      <header class="cap-head">
        <Checkbox
          :model-value="listState(section.items).all"
          :indeterminate="listState(section.items).partial"
          :disabled="readonly || Boolean(saving) || listState(section.items).selectable.length === 0"
          :label="section.title"
          @update:model-value="toggleAll(section.field, section.items)"
        />
        <Icon :name="section.icon" :size="18" />
        <span class="cap-count">
          {{ listState(section.items).selected }}/{{ listState(section.items).selectable.length }}
        </span>
      </header>
      <div v-if="section.loading || section.items.length === 0" class="cap-empty">
        <Progress v-if="section.loading" variant="circular" :size="20" />
        <span v-else>{{ section.empty }}</span>
      </div>
      <ul v-else class="cap-items">
        <li v-for="item in section.items" :key="item.key">
          <div
            class="cap-item"
            :class="{ 'is-disabled': readonly || Boolean(saving) || item.disabled }"
            @click="!(readonly || saving || item.disabled) && toggle(section.field, item)"
          >
            <Checkbox
              :model-value="item.selected"
              :indeterminate="item.indeterminate"
              :disabled="readonly || Boolean(saving) || item.disabled"
              :label="item.name"
              @click.stop
              @update:model-value="toggle(section.field, item)"
            />
            <span class="cap-item-text">
              <span v-if="item.badge" class="cap-item-name">
                <Chip>{{ item.badge }}</Chip>
              </span>
              <small v-if="item.meta || item.description">
                {{ [item.meta, item.description].filter(Boolean).join(' · ') }}
              </small>
            </span>
            <Chip v-if="item.disabled">{{ section.inactive }}</Chip>
          </div>
          <IconButton
            v-if="item.configurable"
            icon="settings"
            :label="section.configure"
            size="sm"
            :disabled="readonly || Boolean(saving)"
            @click="openDialog(section.field, item)"
          />
        </li>
      </ul>
    </section>

    <Dialog
      v-model="dialog.open"
      :title="
        t(
          dialog.field === 'tools'
            ? 'persona.capabilities.toolDialogTitle'
            : 'persona.capabilities.skillDialogTitle',
          { name: dialog.name },
        )
      "
      :width="640"
      :persistent="Boolean(saving)"
    >
      <p class="cap-dialog-hint">
        {{
          t(
            dialog.field === 'tools'
              ? 'persona.capabilities.toolDialogHint'
              : 'persona.capabilities.skillDialogHint',
          )
        }}
      </p>
      <div class="cap-dialog-all">
        <Checkbox
          :model-value="dialogAll"
          :indeterminate="dialogPartial"
          :disabled="dialogSelectable.length === 0"
          :label="
            t(
              dialog.field === 'tools'
                ? 'persona.capabilities.selectAllTools'
                : 'persona.capabilities.selectAllSkills',
            )
          "
          @update:model-value="toggleDialogAll"
        />
      </div>
      <ul class="cap-dialog-items">
        <li v-for="item in dialog.items" :key="item.name">
          <div
            class="cap-item"
            :class="{ 'is-disabled': item.active === false || Boolean(saving) }"
            @click="item.active !== false && !saving && toggleDialogItem(item.name)"
          >
            <Checkbox
              :model-value="dialog.chosen.includes(item.name)"
              :disabled="item.active === false"
              :label="item.name"
              @click.stop
              @update:model-value="toggleDialogItem(item.name)"
            />
            <span class="cap-item-text">
              <span class="cap-item-name">{{ item.name }}</span>
              <small v-if="item.description">{{ item.description }}</small>
            </span>
            <Chip v-if="item.active === false">
              {{
                t(
                  dialog.field === 'tools'
                    ? 'persona.capabilities.toolInactive'
                    : 'persona.capabilities.skillInactive',
                )
              }}
            </Chip>
          </div>
        </li>
      </ul>
      <template #actions>
        <Button variant="text" :disabled="Boolean(saving)" @click="dialog.open = false">
          {{ t('common.cancel') }}
        </Button>
        <Button :loading="Boolean(saving)" @click="saveDialog">{{ t('common.save') }}</Button>
      </template>
    </Dialog>
  </div>
</template>

<style scoped>
.cap-editor { display: flex; flex-direction: column; gap: var(--moa-space-3); }
.cap-list {
  border: 1px solid var(--moa-color-outline-variant);
  border-radius: var(--moa-radius-md);
  background: var(--moa-color-surface-container-lowest);
  overflow: hidden;
}
.cap-head {
  display: flex; align-items: center; gap: var(--moa-space-2);
  min-height: 48px; padding: var(--moa-space-1) var(--moa-space-3);
  border-bottom: 1px solid var(--moa-color-outline-variant);
  color: var(--moa-color-on-surface);
}
.cap-title { font-weight: var(--moa-weight-semibold); font-size: var(--moa-type-body-medium); }
.cap-count { margin-left: auto; color: var(--moa-color-on-surface-variant); font-size: var(--moa-type-body-small); }
.cap-empty {
  display: flex; align-items: center; justify-content: center; gap: var(--moa-space-2);
  min-height: 88px; padding: var(--moa-space-4); text-align: center;
  color: var(--moa-color-on-surface-variant); font-size: var(--moa-type-body-small);
}
.cap-items, .cap-dialog-items {
  list-style: none; margin: 0; padding: var(--moa-space-1);
  max-height: 360px; overflow-y: auto;
}
.cap-items li, .cap-dialog-items li { display: flex; align-items: center; }
.cap-item {
  flex: 1; min-width: 0; display: flex; align-items: center; gap: var(--moa-space-2);
  min-height: 48px; padding: var(--moa-space-1) var(--moa-space-2);
  border: 0; border-radius: var(--moa-radius-sm); background: transparent;
  color: var(--moa-color-on-surface); text-align: start; cursor: pointer;
  transition: background-color var(--moa-duration-short4) var(--moa-ease-standard);
}
.cap-item:hover:not(.is-disabled) {
  background: color-mix(in srgb, var(--moa-color-on-surface) 6%, transparent);
}
.cap-item.is-disabled { opacity: var(--moa-disabled-opacity); cursor: not-allowed; }
.cap-item-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.cap-item-name {
  display: flex; align-items: center; flex-wrap: wrap; gap: var(--moa-space-2);
  font-size: var(--moa-type-body-medium); overflow-wrap: anywhere;
}
.cap-item-text small {
  color: var(--moa-color-on-surface-variant); font-size: var(--moa-type-body-small);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.cap-dialog-hint { color: var(--moa-color-on-surface-variant); }
.cap-dialog-all { margin-bottom: var(--moa-space-2); }
</style>
