<script setup lang="ts">
import Icon from './Icon.vue';
import { vRipple } from './ripple';

withDefaults(
  defineProps<{ modelValue?: string; placeholder?: string; disabled?: boolean }>(),
  {},
);
const emit = defineEmits<{ 'update:modelValue': [value: string]; submit: [] }>();
</script>

<template>
  <div class="moa-search" :class="{ 'is-disabled': disabled }">
    <Icon name="search" :size="20" class="moa-search-icon" />
    <input
      class="moa-search-input"
      type="search"
      :value="modelValue"
      :placeholder="placeholder"
      :disabled="disabled"
      @input="emit('update:modelValue', ($event.target as HTMLInputElement).value)"
      @keydown.enter="emit('submit')"
    />
    <button
      v-if="modelValue"
      v-ripple
      class="moa-search-clear"
      type="button"
      aria-label="clear search"
      @click="emit('update:modelValue', '')"
    >
      <Icon name="x" :size="20" />
    </button>
  </div>
</template>

<style scoped>
/*
 * M3 Search（contained，Settings Pad 版）参数出处：
 * m3.material.io/components/search/specs 与 .../search/guidelines
 * - 容器高 56dp、全圆角（contained 聚焦后形状不变）、
 *   底色 surface-container-high（聚焦亦然，不跳色阶）；
 * - contained leading/trailing padding 16dp，label 与 trailing
 *   图标触控区间距 4dp；本组件 leading 图标 20px（项目图标阶梯），
 *   故 16 padding + 20 图标 + 20 间距 = 输入文字自 56px 处起排；
 * - 输入文字 body-large / on-surface，placeholder（supporting text）
 *   同为 body-large / on-surface-variant；
 * - 聚焦出现 trailing clear 图标（已有 v-if 逻辑），状态层
 *   hover 8% / focus 10%（--moa-state-* token）。
 */
.moa-search {
  display: flex; align-items: center;
  min-height: 56px;
  /* 右侧 8px：clear 40px 触控区内 20px 图标距右缘约 18px，近 16dp 规格 */
  padding: 0 var(--moa-space-2) 0 var(--moa-space-4);
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-surface-container-high);
  color: var(--moa-color-on-surface);
  transition:
    background-color var(--moa-duration-short4) var(--moa-ease-standard),
    box-shadow var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-search:not(.is-disabled):hover {
  background: color-mix(
    in srgb,
    var(--moa-color-on-surface) calc(var(--moa-state-hover) * 100%),
    var(--moa-color-surface-container-high)
  );
}
/* 聚焦：contained 形状/底色角色不变，叠 10% 状态层 + 内描边示焦 */
.moa-search:focus-within {
  background: color-mix(
    in srgb,
    var(--moa-color-on-surface) calc(var(--moa-state-focus) * 100%),
    var(--moa-color-surface-container-high)
  );
  box-shadow: inset 0 0 0 1px var(--moa-color-primary);
}
.moa-search.is-disabled { opacity: var(--moa-disabled-opacity); }
.moa-search-icon {
  flex: none;
  margin-right: var(--moa-space-5);
  color: var(--moa-color-on-surface-variant);
  transition: color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-search:focus-within .moa-search-icon { color: var(--moa-color-on-surface); }
.moa-search-input {
  flex: 1; min-width: 0; border: 0; outline: 0; background: transparent;
  /* 输入靶区撑满 56dp 容器高（≥48dp 最小触控目标） */
  align-self: stretch; min-height: var(--moa-touch-target);
  font-size: var(--moa-type-body-large);
  line-height: var(--moa-type-body-large-line);
  color: var(--moa-color-on-surface);
  caret-color: var(--moa-color-primary);
}
.moa-search-input::placeholder {
  font-size: var(--moa-type-body-large);
  line-height: var(--moa-type-body-large-line);
  color: var(--moa-color-on-surface-variant);
  opacity: 1; /* Firefox 默认再压暗 placeholder */
}
/* 已有自绘 clear，隐藏 WebKit 原生取消钮避免双 × */
.moa-search-input::-webkit-search-cancel-button { -webkit-appearance: none; }
.moa-search-clear {
  position: relative;
  /* 视觉 40×40（与 IconButton md 一致），label 间距 4dp；靶区 pseudo 扩到 48 */
  display: inline-flex; align-items: center; justify-content: center;
  flex: none; width: 40px; height: 40px;
  margin-left: var(--moa-space-1);
  padding: 0; border: 0; background: transparent; cursor: pointer;
  color: var(--moa-color-on-surface-variant);
  border-radius: var(--moa-radius-full);
  transition:
    background-color var(--moa-duration-short4) var(--moa-ease-standard),
    color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-search-clear:hover {
  background: color-mix(
    in srgb,
    var(--moa-color-on-surface) calc(var(--moa-state-hover) * 100%),
    transparent
  );
  color: var(--moa-color-on-surface);
}
/* pressed 层由 v-ripple 真扩散替代（见 ripple.ts）。 */
.moa-search-clear::after {
  content: '';
  position: absolute; left: 50%; top: 50%;
  width: var(--moa-touch-target); height: var(--moa-touch-target);
  transform: translate(-50%, -50%);
}
/* 全局 :focus-visible 外描边会溢出胶囊，改为内收 */
.moa-search-clear:focus-visible { outline-offset: -2px; }
</style>
