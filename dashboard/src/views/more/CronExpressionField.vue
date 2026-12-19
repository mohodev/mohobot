<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from '@/i18n';
import { Alert, Chip, Combobox, TextField } from '@/ui';
import {
  CRON_FIELD_DEFS,
  CRON_PRESETS,
  CRON_TIMEZONES,
  formatCronRun,
  formatCronRunRelative,
  validateCronExpression,
} from '@/utils/cronExpression.mjs';
import '../moho/page.css';

// Cron expression editor: presets, per-field cells with cursor tracking,
// live validation + next-run preview (semantics locked to the backend by
// utils/cronExpression.mjs).
const props = withDefaults(
  defineProps<{ modelValue: string; timezone: string; disabled?: boolean }>(),
  { disabled: false },
);
const emit = defineEmits<{
  'update:modelValue': [value: string];
  'update:timezone': [value: string];
}>();

const { t, locale } = useI18n();
const now = ref(Date.now());
const activeField = ref(-1);
let timer: ReturnType<typeof setInterval> | undefined;
onMounted(() => {
  timer = setInterval(() => {
    now.value = Date.now();
  }, 30_000);
});
onBeforeUnmount(() => {
  if (timer) clearInterval(timer);
});

const validation = computed(() =>
  validateCronExpression(props.modelValue, props.timezone, now.value, 5, t),
);
const showError = computed(
  () => !validation.value.valid && props.modelValue.trim() !== '',
);
const fieldTokens = computed(() =>
  props.modelValue.trim().split(/\s+/).filter(Boolean),
);
const nextRunsText = computed(() =>
  validation.value.nextRuns
    .map(
      (run) =>
        `${formatCronRun(run, validation.value.timezone, locale.value)} (${formatCronRunRelative(run, now.value, t)})`,
    )
    .join('；'),
);

const timezoneItems = computed(() => {
  const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const items = [...CRON_TIMEZONES];
  if (browserTz && !items.includes(browserTz)) items.unshift(browserTz);
  if (props.timezone && !items.includes(props.timezone)) items.unshift(props.timezone);
  return items;
});

function applyPreset(expression: string) {
  emit('update:modelValue', expression);
  activeField.value = -1;
}

/** Highlight the field under the cursor (count fields before it). */
function trackCursor(event: Event) {
  const input = event.target as HTMLInputElement | null;
  const pos = input?.selectionStart ?? 0;
  const before = (props.modelValue ?? '').slice(0, pos);
  activeField.value = Math.min(
    before.trim() === ''
      ? 0
      : before.trim().split(/\s+/).length - 1 + (/\s$/.test(before) ? 1 : 0),
    4,
  );
}
</script>

<template>
  <div>
    <div class="p7-chips" style="margin-bottom: var(--moa-space-2)">
      <button
        v-for="preset in CRON_PRESETS"
        :key="preset.expression + preset.key"
        type="button"
        class="cron-preset"
        :disabled="disabled"
        @click="applyPreset(preset.expression)"
      >
        <Chip
          variant="filter"
          :selected="modelValue.trim() === preset.expression"
          :disabled="disabled"
        >
          {{ t(`more.tasks.cron.preset.${preset.key}`) }}
        </Chip>
      </button>
    </div>
    <div class="cron-grid">
      <div @click="trackCursor" @keyup="trackCursor">
        <TextField
          :model-value="modelValue"
          :label="t('more.tasks.cron.label')"
          placeholder="0 9 * * 1-5"
          :disabled="disabled"
          :error="showError ? validation.error : ''"
          :hint="showError ? '' : t('more.tasks.cron.hint')"
          @update:model-value="emit('update:modelValue', $event)"
        />
      </div>
      <Combobox
        :model-value="timezone"
        :options="timezoneItems"
        :label="t('more.tasks.cron.timezone')"
        placeholder="Asia/Shanghai"
        :disabled="disabled"
        :hint="t('more.tasks.cron.timezoneHint')"
        @update:model-value="emit('update:timezone', String($event))"
      />
    </div>
    <div class="cron-cells" aria-hidden="true">
      <div
        v-for="(def, i) in CRON_FIELD_DEFS"
        :key="def.key"
        class="cron-cell"
        :class="{
          'is-active': activeField === i,
          'is-error': showError && validation.fieldIndex === i,
        }"
      >
        <div class="cron-token">{{ fieldTokens[i] ?? '·' }}</div>
        <div class="p7-small p7-muted">
          {{ t(`more.tasks.cron.field.${def.key}`) }} {{ def.hint }}
        </div>
      </div>
    </div>
    <Alert v-if="validation.valid" variant="success" style="margin-top: var(--moa-space-3)">
      <div>{{ validation.description }} ({{ validation.timezone }})</div>
      <div style="margin-top: var(--moa-space-1)">
        {{ t('more.tasks.cron.nextRuns', { list: nextRunsText }) }}
        <span v-if="validation.truncated">{{ t('more.tasks.cron.truncated') }}</span>
      </div>
    </Alert>
    <Alert v-else-if="showError" variant="error" style="margin-top: var(--moa-space-3)">
      {{ validation.error }}
    </Alert>
  </div>
</template>

<style scoped>
.cron-preset {
  border: 0;
  background: transparent;
  padding: 0;
  cursor: pointer;
  min-height: var(--moa-touch-target);
  display: inline-flex;
  align-items: center;
}
.cron-preset:disabled { cursor: not-allowed; }
.cron-grid {
  display: grid;
  grid-template-columns: 2fr 1fr;
  gap: var(--moa-space-3);
  align-items: start;
}
@media (max-width: 599px) {
  .cron-grid { grid-template-columns: 1fr; }
}
.cron-cells {
  display: flex;
  gap: var(--moa-space-1);
  margin-top: var(--moa-space-2);
}
.cron-cell {
  flex: 1 1 0;
  min-width: 0;
  text-align: center;
  padding: var(--moa-space-1) 2px;
  border: 1px solid var(--moa-color-outline-variant);
  border-radius: var(--moa-radius-sm);
}
.cron-token {
  font-family: var(--moa-font-family-mono);
  font-weight: var(--moa-weight-semibold);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cron-cell.is-active {
  border-color: var(--moa-color-primary);
  background: var(--moa-color-primary-container);
  color: var(--moa-color-on-primary-container);
}
.cron-cell.is-error {
  border-color: var(--moa-color-error);
  background: var(--moa-color-error-container);
  color: var(--moa-color-on-error-container);
}
</style>
