<script setup lang="ts">
import { computed } from 'vue';
import { LOCALES, LOCALE_LABELS, useI18n, type Locale } from '@/i18n';
import { useAppearanceStore, type ThemeMode } from '@/stores/appearance';
import { Icon, IconButton, Menu, type MenuItem } from '@/ui';

// Shared auth-page chrome: brand mark, language + theme switchers,
// notification-card-like surface (28px radius) on a tonal backdrop.
defineProps<{ title: string; subtitle?: string }>();
const { t, locale, setLocale } = useI18n();
const appearance = useAppearanceStore();

const languageItems = computed<MenuItem[]>(() =>
  LOCALES.map((code) => ({
    value: code,
    label: LOCALE_LABELS[code],
    selected: code === locale.value,
  })),
);
const themeItems = computed<MenuItem[]>(() => [
  { value: 'light', label: t('shell.themeLight'), icon: 'sun', selected: appearance.mode === 'light' },
  { value: 'dark', label: t('shell.themeDark'), icon: 'moon', selected: appearance.mode === 'dark' },
  { value: 'system', label: t('shell.themeSystem'), icon: 'monitor', selected: appearance.mode === 'system' },
]);
const themeIcon = computed(() =>
  appearance.mode === 'dark' ? 'moon' : appearance.mode === 'system' ? 'monitor' : 'sun',
);
</script>

<template>
  <div class="moa-auth-page">
    <section class="moa-auth-card">
      <header class="moa-auth-header">
        <span class="moa-auth-logo" aria-hidden="true">
          <Icon name="sparkles" filled :size="26" />
        </span>
        <div class="moa-auth-tools">
          <Menu
            :items="languageItems"
            align="end"
            @select="(value) => setLocale(value as Locale)"
          >
            <template #activator="{ toggle }">
              <IconButton icon="globe" :label="t('shell.language')" @click="toggle" />
            </template>
          </Menu>
          <Menu
            :items="themeItems"
            align="end"
            @select="(value) => appearance.setMode(value as ThemeMode)"
          >
            <template #activator="{ toggle }">
              <IconButton :icon="themeIcon" :label="t('shell.theme')" @click="toggle" />
            </template>
          </Menu>
        </div>
      </header>
      <h1 class="moa-auth-title">{{ title }}</h1>
      <p v-if="subtitle" class="moa-auth-subtitle">{{ subtitle }}</p>
      <slot />
    </section>
  </div>
</template>

<style scoped>
.moa-auth-page {
  min-height: 100dvh;
  display: flex; align-items: center; justify-content: center;
  padding: var(--moa-space-4);
  background:
    radial-gradient(
      720px 480px at 18% -8%,
      var(--moa-color-primary-container),
      transparent 62%
    ),
    radial-gradient(
      640px 440px at 88% 108%,
      var(--moa-color-tertiary-container),
      transparent 60%
    ),
    var(--moa-color-surface);
}
.moa-auth-card {
  width: 420px;
  max-width: 100%;
  max-height: calc(100dvh - 32px);
  overflow-y: auto;
  padding: var(--moa-space-6);
  /* 键盘避让/安全区：底部留白随 safe-area */
  padding-bottom: calc(var(--moa-space-6) + var(--moa-safe-bottom));
  border-radius: var(--moa-radius-notification);
  background: var(--moa-color-surface-container-lowest);
  color: var(--moa-color-on-surface);
  box-shadow: var(--moa-shadow-dialog);
  animation: moa-auth-in var(--moa-duration-medium2) var(--moa-ease-emphasized-decelerate);
}
@keyframes moa-auth-in {
  from { opacity: 0; transform: translateY(16px); }
  to { opacity: 1; transform: none; }
}
.moa-auth-header {
  display: flex; align-items: flex-start; justify-content: space-between;
  margin-bottom: var(--moa-space-4);
}
.moa-auth-logo {
  display: flex; align-items: center; justify-content: center;
  width: 52px; height: 52px;
  border-radius: var(--moa-radius-lg);
  background: var(--moa-color-primary);
  color: var(--moa-color-on-primary);
}
.moa-auth-tools { display: flex; gap: var(--moa-space-1); }
.moa-auth-title {
  margin: 0;
  font-size: var(--moa-page-title-size);
  line-height: var(--moa-page-title-line);
  font-weight: var(--moa-weight-regular);
}
@media (max-width: 599px) {
  /* compact：卡片边距 16、贴边距收窄给表单更多宽 */
  .moa-auth-page { padding: var(--moa-space-3); }
  .moa-auth-card {
    padding: var(--moa-space-4);
    padding-bottom: calc(var(--moa-space-4) + var(--moa-safe-bottom));
    max-height: calc(100dvh - 24px);
  }
}
.moa-auth-subtitle {
  margin: var(--moa-space-2) 0 0;
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-medium);
}
</style>
