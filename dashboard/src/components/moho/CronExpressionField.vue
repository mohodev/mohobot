<template>
  <div class="cron-expression-field">
    <div class="d-flex flex-wrap ga-1 mb-2">
      <v-chip
        v-for="preset in CRON_PRESETS"
        :key="preset.expression + preset.label"
        size="small"
        :color="modelValue.trim() === preset.expression ? 'primary' : undefined"
        :variant="modelValue.trim() === preset.expression ? 'flat' : 'tonal'"
        :disabled="disabled"
        @click="applyPreset(preset.expression)"
      >
        {{ preset.label }}
      </v-chip>
    </div>

    <v-row dense>
      <v-col cols="12" sm="8">
        <v-text-field
          :model-value="modelValue"
          label="Cron 表达式（分钟 小时 日期 月份 星期）"
          placeholder="0 9 * * 1-5"
          variant="outlined"
          density="compact"
          class="cron-expression-input"
          :disabled="disabled"
          :error="showError"
          :error-messages="showError ? validation.error : []"
          :hint="showError ? '' : '支持 *、-、/、,（如 */15、1-5、1,15）；不支持 JAN/MON 名称与 @daily'"
          persistent-hint
          @update:model-value="emit('update:modelValue', $event ?? '')"
          @click="trackCursor"
          @keyup="trackCursor"
        />
      </v-col>
      <v-col cols="12" sm="4">
        <v-combobox
          :model-value="timezone"
          :items="timezoneItems"
          label="时区"
          placeholder="Asia/Shanghai"
          variant="outlined"
          density="compact"
          :disabled="disabled"
          hint="IANA 时区名；留空按 UTC"
          persistent-hint
          @update:model-value="emit('update:timezone', typeof $event === 'string' ? $event : '')"
        />
      </v-col>
    </v-row>

    <div class="d-flex ga-1 mt-1" aria-hidden="true">
      <div
        v-for="(def, i) in CRON_FIELD_DEFS"
        :key="def.key"
        class="cron-field-cell"
        :class="{
          'cron-field-active': activeField === i,
          'cron-field-error': showError && validation.fieldIndex === i,
        }"
      >
        <div class="cron-field-token">{{ fieldTokens[i] ?? '·' }}</div>
        <div class="text-caption">{{ def.label }} {{ def.hint }}</div>
      </div>
    </div>

    <v-alert
      v-if="validation.valid"
      type="success"
      variant="tonal"
      density="compact"
      class="mt-3"
    >
      <div>{{ validation.description }}（{{ validation.timezone }}）</div>
      <div class="text-body-2 mt-1">
        下次运行：
        <span v-for="(run, i) in validation.nextRuns" :key="run">
          {{ i > 0 ? '；' : '' }}{{ formatCronRun(run, validation.timezone) }}（{{
            formatCronRunRelative(run, now)
          }}）
        </span>
        <span v-if="validation.truncated">；再往后的运行时刻超出一年窗口，后端续排时将无法排定</span>
      </div>
    </v-alert>
    <v-alert v-else-if="showError" type="error" variant="tonal" density="compact" class="mt-3">
      {{ validation.error }}
    </v-alert>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  CRON_FIELD_DEFS,
  CRON_PRESETS,
  CRON_TIMEZONES,
  formatCronRun,
  formatCronRunRelative,
  validateCronExpression,
} from '@/utils/cronExpression.mjs';

const props = withDefaults(
  defineProps<{ modelValue: string; timezone: string; disabled?: boolean }>(),
  { disabled: false },
);
const emit = defineEmits<{
  'update:modelValue': [value: string];
  'update:timezone': [value: string];
}>();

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
  validateCronExpression(props.modelValue, props.timezone, now.value, 5),
);
const showError = computed(() => !validation.value.valid && props.modelValue.trim() !== '');
const fieldTokens = computed(() => props.modelValue.trim().split(/\s+/).filter(Boolean));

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

/** 光标所在字段高亮（按光标前空白分隔的字段数定位）。 */
function trackCursor(event: Event) {
  const input = event.target as HTMLInputElement | null;
  const pos = input?.selectionStart ?? 0;
  const before = (props.modelValue ?? '').slice(0, pos);
  activeField.value = Math.min(before.trim() === '' ? 0 : before.trim().split(/\s+/).length - 1 + (/\s$/.test(before) ? 1 : 0), 4);
}
</script>

<style scoped>
.cron-expression-input :deep(input) {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 1.05rem;
  letter-spacing: 0.04em;
}
.cron-field-cell {
  flex: 1 1 0;
  min-width: 0;
  text-align: center;
  padding: 4px 2px;
  border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
  border-radius: 6px;
}
.cron-field-token {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cron-field-active {
  border-color: rgb(var(--v-theme-primary));
  background: rgba(var(--v-theme-primary), 0.08);
}
.cron-field-error {
  border-color: rgb(var(--v-theme-error));
  background: rgba(var(--v-theme-error), 0.08);
}
</style>
