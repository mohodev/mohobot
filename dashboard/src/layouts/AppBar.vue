<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { LOCALES, LOCALE_LABELS, useI18n, type Locale } from '@/i18n';
import { useAppearanceStore, type ThemeMode } from '@/stores/appearance';
import { useAuthStore } from '@/stores/auth';
import { useToastStore } from '@/stores/toast';
import { getSessionUsername } from '@/api/http';
import { authApi } from '@/api/v1';
import { accountUpdateOutcome } from '@/utils/authFlow.mjs';
import {
  Button,
  Dialog,
  Icon,
  IconButton,
  Menu,
  Tabs,
  TextField,
  type MenuItem,
} from '@/ui';
import { DEFAULT_SEED } from '@/design/palette';
import { useWindowSizeClass } from '@/utils/windowSize';
import { isRootPath, MAIN_NAV, MOA_NAV, MORE_NAV } from './navItems';

// Status-bar style top bar (SystemUI §10.1): 56px, translucent surface +
// backdrop blur, compact icon cluster on the trailing side.
const { t, locale, setLocale } = useI18n();
const appearance = useAppearanceStore();
const auth = useAuthStore();
const toast = useToastStore();
const route = useRoute();
const router = useRouter();

const username = computed(() => auth.username || getSessionUsername() || '');

// ---- Collapsing toolbar (pad-11, com.android.settings / M3 medium) ----
// Settings sub-pages use a collapsing toolbar: a large title at the top
// that collapses into the action bar on scroll (SettingsLib
// CollapsingToolbarBaseActivity). M3 medium top app bar: 112dp expanded
// with a headline-small (24/32) title, collapsing to the small bar whose
// title is title-large (22/28); on scroll the container colour goes from
// surface to surface-container. Here the collapsed height stays at the
// existing 56px token, so the headline row adds the other 56px, and the
// collapse progress interpolates continuously with the scroll offset the
// way CollapsingToolbarLayout shrinks its title by scroll offset.
const COLLAPSE_RANGE_PX = 56;
const collapse = ref(0);
const appbarStyle = computed(
  () => ({ '--moa-appbar-collapse': String(collapse.value) }) as Record<string, string>,
);
const pageTitle = computed(() => {
  const path = route.path === '/' ? '/welcome' : route.path;
  let best: { to: string; titleKey?: string } | undefined;
  const titled = [
    ...MAIN_NAV,
    ...MORE_NAV,
    ...MOA_NAV,
    { titleKey: 'nav.chat', to: '/chat' },
    { titleKey: 'nav.settings', to: '/settings' },
  ];
  for (const item of titled) {
    const to = item.to.split('?')[0];
    if ((path === to || path.startsWith(`${to}/`)) && (!best || to.length > best.to.length)) {
      best = { to, titleKey: item.titleKey };
    }
  }
  return best?.titleKey ? t(best.titleKey) : '';
});
// ---- Compact top bar: brand on root pages, back + title below them ----
// There is no hamburger in any tier any more: compact navigates via the
// bottom bar + full-screen sheet, medium via the rail, expanded via the
// list pane. Drill-in pages (non-root, see navItems.isRootPath) get the
// M3 small-top-app-bar pattern: 48dp back target, title-large title.
const { isCompact } = useWindowSizeClass();
const isRoot = computed(() => isRootPath(route.path));
const showBack = computed(() => isCompact.value && !isRoot.value);
function goBack() {
  // Prefer real history; a deep-linked drill-in page has no in-app
  // back entry, so fall back to its section root instead of leaving.
  const back = (window.history.state as { back?: unknown } | null)?.back;
  if (back) {
    router.back();
    return;
  }
  const section = `/${route.path.split('/').filter(Boolean)[0] ?? ''}`;
  router.push(isRootPath(section) ? section : '/welcome');
}

let scroller: Element | null = null;
let collapseFrame = 0;
function syncCollapse() {
  const top = scroller ? scroller.scrollTop : window.scrollY;
  collapse.value = Math.min(1, Math.max(0, top / COLLAPSE_RANGE_PX));
}
function onScrollCapture(event: Event) {
  if (event.target !== scroller && event.target !== document) return;
  if (collapseFrame) return;
  collapseFrame = requestAnimationFrame(() => {
    collapseFrame = 0;
    syncCollapse();
  });
}
onMounted(() => {
  scroller = document.querySelector('.moa-shell-main');
  document.addEventListener('scroll', onScrollCapture, { capture: true, passive: true });
  syncCollapse();
});
onBeforeUnmount(() => {
  document.removeEventListener('scroll', onScrollCapture, { capture: true });
  if (collapseFrame) cancelAnimationFrame(collapseFrame);
});
watch(
  () => route.path,
  () => syncCollapse(),
);

// ---- Bot / Chat mode switch (last-route memory, legacy session keys) ----
const LAST_BOT_ROUTE_KEY = 'astrbot:last_bot_route';
const LAST_CHAT_ROUTE_KEY = 'astrbot:last_chat_route';
const isChatPath = computed(
  () => route.path === '/chat' || route.path.startsWith('/chat/'),
);
const mode = computed({
  get: () => (isChatPath.value ? 'chat' : 'bot'),
  set: (value: string) => {
    try {
      if (value === 'chat') {
        const last = sessionStorage.getItem(LAST_CHAT_ROUTE_KEY);
        router.push(last ? `/chat/${last}` : '/chat');
      } else {
        let last = sessionStorage.getItem(LAST_BOT_ROUTE_KEY) || '/welcome';
        if (last.startsWith('/chat')) last = '/welcome';
        router.push(last);
      }
    } catch {
      router.push(value === 'chat' ? '/chat' : '/welcome');
    }
  },
});
watch(
  () => route.fullPath,
  (fullPath) => {
    try {
      if (isChatPath.value) {
        const sessionId = route.params.conversationId;
        if (typeof sessionId === 'string' && sessionId) {
          sessionStorage.setItem(LAST_CHAT_ROUTE_KEY, sessionId);
        }
      } else {
        sessionStorage.setItem(LAST_BOT_ROUTE_KEY, fullPath);
      }
    } catch {
      // session storage unavailable
    }
  },
  { immediate: true },
);

// ---- Language / theme menus ----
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

// ---- Account menu + change-account dialog ----
const accountItems = computed<MenuItem[]>(() => [
  { value: 'account', label: t('shell.changePassword'), icon: 'key' },
  { value: 'logout', label: t('shell.logout'), icon: 'logout', danger: true, dividerBefore: true },
]);
const accountDialogOpen = ref(false);
const currentPassword = ref('');
const newPassword = ref('');
const confirmPassword = ref('');
const newUsername = ref('');
const accountError = ref('');
const accountLoading = ref(false);
const seedInput = ref(appearance.seed);

function onAccountSelect(value: string) {
  if (value === 'logout') {
    void auth.logout();
  } else if (value === 'account') {
    accountError.value = '';
    currentPassword.value = '';
    newPassword.value = '';
    confirmPassword.value = '';
    newUsername.value = '';
    seedInput.value = appearance.seed;
    accountDialogOpen.value = true;
  }
}

async function submitAccount() {
  accountError.value = '';
  if (newPassword.value && newPassword.value.length < 10) {
    accountError.value = t('shell.passwordMinLength');
    return;
  }
  if (newPassword.value !== confirmPassword.value) {
    accountError.value = t('shell.passwordMismatch');
    return;
  }
  accountLoading.value = true;
  try {
    const res = await authApi.updateAccount({
      password: currentPassword.value,
      new_password: newPassword.value || undefined,
      confirm_password: confirmPassword.value || undefined,
      new_username: newUsername.value || username.value || undefined,
    } as never);
    if ((res.data as { status?: string })?.status === 'error') {
      accountError.value =
        (res.data as { message?: string })?.message || t('shell.accountUpdateFailed');
      currentPassword.value = '';
      return;
    }
    const outcome = accountUpdateOutcome(res.data);
    accountDialogOpen.value = false;
    if (outcome.requiresRelogin) {
      // Backend revoked every session; do not pretend the old token works.
      auth.forceRelogin();
    } else {
      toast.success(t('shell.account'));
      await auth.logout();
    }
  } catch (err) {
    accountError.value =
      typeof err === 'string' ? err : t('shell.accountUpdateFailed');
    currentPassword.value = '';
  } finally {
    accountLoading.value = false;
  }
}

function applySeed() {
  if (!appearance.trySetSeed(seedInput.value)) {
    seedInput.value = appearance.seed;
  }
}

onMounted(() => {
  // Password-upgrade hints left by login flows open the account dialog.
  try {
    if (
      localStorage.getItem('change_pwd_hint') === 'true' ||
      localStorage.getItem('md5_pwd_hint') === 'true' ||
      localStorage.getItem('password_upgrade_required') === 'true'
    ) {
      accountDialogOpen.value = true;
    }
  } catch {
    // storage unavailable
  }
});
</script>

<template>
  <header class="moa-appbar" :style="appbarStyle">
    <div class="moa-appbar-row">
    <IconButton
      v-if="showBack"
      class="moa-appbar-back-btn"
      icon="arrowLeft"
      size="lg"
      :label="t('nav.backToNavigation')"
      @click="goBack"
    />
    <div v-if="!showBack" class="moa-appbar-brand" @click="router.push('/welcome')">
      <span class="moa-appbar-logo" aria-hidden="true">
        <Icon name="sparkles" filled :size="20" />
      </span>
      <span class="moa-appbar-title">moa</span>
    </div>
    <span
      v-if="pageTitle && !(isCompact && isRoot)"
      class="moa-appbar-page-title"
      aria-hidden="true"
    >{{ pageTitle }}</span>
    <span v-else-if="showBack" class="moa-appbar-page-title" aria-hidden="true">moa</span>

    <Tabs
      v-model="mode"
      class="moa-appbar-mode"
      variant="segmented"
      :items="[
        { value: 'bot', label: t('shell.botMode'), icon: 'bot' },
        { value: 'chat', label: t('shell.chatMode'), icon: 'message' },
      ]"
    />

    <div class="moa-appbar-spacer" />

    <div class="moa-appbar-cluster">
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
      <Menu :items="accountItems" align="end" @select="onAccountSelect">
        <template #activator="{ toggle, open }">
          <button
            class="moa-appbar-account"
            :class="{ 'is-open': open }"
            type="button"
            :aria-label="t('shell.account')"
            @click="toggle"
          >
            <span class="moa-appbar-avatar" aria-hidden="true">
              {{ (username || 'm').slice(0, 1).toUpperCase() }}
            </span>
            <span class="moa-appbar-account-text">
              <span class="moa-appbar-username">{{ username }}</span>
              <span class="moa-appbar-account-sub">{{ t('shell.account') }}</span>
            </span>
            <span class="moa-appbar-account-chevron" aria-hidden="true">
              <Icon name="chevronDown" :size="20" />
            </span>
          </button>
        </template>
      </Menu>
    </div>

    </div>
    <div v-if="pageTitle && !isCompact" class="moa-appbar-headline" aria-hidden="true">
      <span class="moa-appbar-headline-text">{{ pageTitle }}</span>
    </div>

    <Dialog v-model="accountDialogOpen" :title="t('shell.changePassword')" :width="460">
      <form class="moa-account-form" @submit.prevent="submitAccount">
        <TextField
          v-model="currentPassword"
          :label="t('shell.currentPassword')"
          type="password"
          icon="lock"
          autocomplete="current-password"
          revealable
        />
        <TextField
          v-model="newPassword"
          :label="t('shell.newPassword')"
          type="password"
          icon="key"
          autocomplete="new-password"
          revealable
        />
        <TextField
          v-model="confirmPassword"
          :label="t('shell.confirmPassword')"
          type="password"
          icon="shield"
          autocomplete="new-password"
          revealable
        />
        <TextField
          v-model="newUsername"
          :label="t('shell.newUsername')"
          icon="user"
          autocomplete="username"
        />
        <p v-if="accountError" class="moa-account-error" role="alert">
          {{ accountError }}
        </p>
        <div class="moa-account-seed">
          <TextField
            v-model="seedInput"
            :label="t('shell.seedColor')"
            :hint="t('shell.seedColorHint')"
            icon="sparkles"
            @enter="applySeed"
          />
          <div class="moa-account-seed-actions">
            <input
              class="moa-seed-picker"
              type="color"
              :value="appearance.seed"
              :aria-label="t('shell.seedColor')"
              @input="appearance.setSeed(($event.target as HTMLInputElement).value); seedInput = appearance.seed"
            />
            <Button variant="text" size="sm" @click="appearance.resetSeed(); seedInput = DEFAULT_SEED">
              {{ t('shell.seedColorReset') }}
            </Button>
            <Button variant="tonal" size="sm" @click="applySeed">
              {{ t('common.confirm') }}
            </Button>
          </div>
        </div>
      </form>
      <template #actions>
        <Button variant="text" @click="accountDialogOpen = false">
          {{ t('common.cancel') }}
        </Button>
        <Button :loading="accountLoading" @click="submitAccount">
          {{ t('common.save') }}
        </Button>
      </template>
    </Dialog>
  </header>
</template>

<style scoped>
.moa-appbar {
  /* Collapse progress 0 (expanded) -> 1 (collapsed), scroll-driven. */
  --moa-appbar-collapse: 0;
  display: flex; flex-direction: column;
  /* Rest: translucent surface (existing SystemUI token). Scrolled: M3
     on-scroll container colour is surface-container; the divider fades
     in with it instead of a shadow (tokens: layering by surface colour). */
  background: color-mix(
    in srgb,
    color-mix(in srgb, var(--moa-color-surface-container) 88%, transparent)
      calc(var(--moa-appbar-collapse) * 100%),
    var(--moa-appbar-bg)
  );
  backdrop-filter: blur(var(--moa-blur-appbar));
  -webkit-backdrop-filter: blur(var(--moa-blur-appbar));
  border-bottom: 1px solid color-mix(
    in srgb,
    var(--moa-color-outline-variant) calc(var(--moa-appbar-collapse) * 100%),
    transparent
  );
  flex: none;
  position: relative;
  z-index: 800;
}
.moa-appbar-row {
  display: flex; align-items: center; gap: var(--moa-space-3);
  height: var(--moa-appbar-height);
  padding: 0 var(--moa-appbar-padding-x);
  flex: none;
}
/* Collapsed title (title-large 22/28): crossfades in as the headline
   row collapses; max-width + negative margin keep the row gap honest. */
.moa-appbar-page-title {
  font-size: var(--moa-type-title-large);
  line-height: var(--moa-type-title-large-line);
  font-weight: var(--moa-weight-medium);
  color: var(--moa-color-on-surface);
  max-width: calc(240px * var(--moa-appbar-collapse));
  margin-left: calc(var(--moa-space-3) * (var(--moa-appbar-collapse) - 1));
  opacity: var(--moa-appbar-collapse);
  overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
}
/* Expanded headline row: 56px toolbar + 56px row = M3 medium 112dp.
   Headline-small 24/32, bottom-aligned, shrinking toward title-large
   as it collapses into the toolbar row. */
.moa-appbar-headline {
  display: flex; align-items: flex-end;
  height: calc(56px * (1 - var(--moa-appbar-collapse)));
  padding: 0 var(--moa-appbar-padding-x);
  overflow: hidden;
  flex: none;
}
.moa-appbar-headline-text {
  font-size: calc(var(--moa-type-headline-small) - 2px * var(--moa-appbar-collapse));
  line-height: var(--moa-type-headline-small-line);
  font-weight: var(--moa-weight-medium);
  color: var(--moa-color-on-surface);
  padding-bottom: calc(var(--moa-space-4) * (1 - var(--moa-appbar-collapse)));
  opacity: calc(1 - var(--moa-appbar-collapse));
  transform: translateY(calc(-8px * var(--moa-appbar-collapse)));
  overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
}
/* Compact drill-in back target: IconButton lg = 48×48 (M3 minimum). */
.moa-appbar-back-btn { flex: none; margin-inline-start: calc(var(--moa-space-2) * -1); }
/* Brand / account header, modelled on the AOSP Settings homepage account
   entry (SettingsHomepageActivity + AvatarViewMixin, android.googlesource.com
   platform/packages/apps/Settings) condensed into the 56px app bar, using
   the Material 3 list-item anatomy: leading avatar, label + supporting
   text, trailing icon, whole item as the single action
   (m3.material.io/components/lists/guidelines). Leading avatar is the
   40dp round list avatar (material-web.io/components/list); the row keeps
   a 48px interactive height, and state layers use the M3 fixed opacities
   hover 8% / focus 10% / press 10%
   (m3.material.io/foundations/interaction/states/state-layers). */
.moa-appbar-brand {
  display: flex; align-items: center; gap: var(--moa-space-3);
  min-height: 48px;
  padding: var(--moa-space-1) var(--moa-space-3) var(--moa-space-1) var(--moa-space-1);
  border-radius: var(--moa-radius-full);
  cursor: pointer; user-select: none;
  transition: background-color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-appbar-brand:hover {
  background: color-mix(in srgb, var(--moa-color-on-surface) 8%, transparent);
}
.moa-appbar-brand:active {
  background: color-mix(in srgb, var(--moa-color-on-surface) 10%, transparent);
}
.moa-appbar-logo {
  display: flex; align-items: center; justify-content: center;
  width: 40px; height: 40px; flex: none;
  border-radius: var(--moa-radius-lg);
  background: var(--moa-color-primary);
  color: var(--moa-color-on-primary);
}
.moa-appbar-title {
  font-size: var(--moa-type-title-medium);
  line-height: var(--moa-type-title-medium-line);
  font-weight: var(--moa-weight-semibold);
  letter-spacing: 0.01em;
}
.moa-appbar-spacer { flex: 1; }
.moa-appbar-cluster {
  display: flex; align-items: center; gap: var(--moa-space-1);
}
.moa-appbar-account {
  display: flex; align-items: center; gap: var(--moa-space-3);
  min-height: 48px;
  padding: var(--moa-space-1) var(--moa-space-2) var(--moa-space-1) var(--moa-space-1);
  border: 0; border-radius: var(--moa-radius-full);
  background: transparent;
  color: var(--moa-color-on-surface);
  font: inherit; text-align: start;
  cursor: pointer;
  transition: background-color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-appbar-account:hover,
.moa-appbar-account.is-open {
  background: color-mix(in srgb, var(--moa-color-on-surface) 8%, transparent);
}
.moa-appbar-account:active {
  background: color-mix(in srgb, var(--moa-color-on-surface) 10%, transparent);
}
.moa-appbar-account:focus-visible {
  background: color-mix(in srgb, var(--moa-color-on-surface) 10%, transparent);
  outline: 2px solid var(--moa-color-primary);
  outline-offset: 2px;
}
.moa-appbar-avatar {
  display: flex; align-items: center; justify-content: center;
  width: 40px; height: 40px; flex: none;
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-primary-container);
  color: var(--moa-color-on-primary-container);
  font-size: var(--moa-type-title-medium);
  line-height: var(--moa-type-title-medium-line);
  font-weight: var(--moa-weight-medium);
}
/* Title + summary stack, as in a two-line Preference / list item:
   headline on-surface, supporting text on-surface-variant. */
.moa-appbar-account-text {
  display: flex; flex-direction: column; justify-content: center;
  min-width: 0;
}
.moa-appbar-username {
  font-size: var(--moa-type-title-small);
  line-height: var(--moa-type-title-small-line);
  font-weight: var(--moa-weight-medium);
  max-width: 160px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.moa-appbar-account-sub {
  font-size: var(--moa-type-body-small);
  line-height: var(--moa-type-body-small-line);
  color: var(--moa-color-on-surface-variant);
  max-width: 160px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.moa-appbar-account-chevron {
  display: flex; align-items: center; flex: none;
  color: var(--moa-color-on-surface-variant);
  transition: transform var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-appbar-account.is-open .moa-appbar-account-chevron {
  transform: rotate(180deg);
}
.moa-account-form { display: flex; flex-direction: column; gap: var(--moa-space-4); }
.moa-account-error { margin: 0; color: var(--moa-color-error); }
.moa-account-seed {
  display: flex; flex-direction: column; gap: var(--moa-space-2);
  padding-top: var(--moa-space-4);
  border-top: 1px solid var(--moa-color-outline-variant);
}
.moa-account-seed-actions {
  display: flex; align-items: center; gap: var(--moa-space-2);
}
.moa-seed-picker {
  width: 40px; height: 40px; padding: 0;
  border: 1px solid var(--moa-color-outline-variant);
  border-radius: var(--moa-radius-md);
  background: transparent; cursor: pointer;
}
/* Until the bar is wide enough for brand + title + mode switch +
   cluster, the account trigger is avatar-only, like the Settings
   homepage avatar. (The split now starts at 840, so this gate is
   about app-bar fit, not the old drawer breakpoint.) */
@media (max-width: 1023px) {
  .moa-appbar-account-text,
  .moa-appbar-account-chevron { display: none; }
  .moa-appbar-account { padding-inline-end: var(--moa-space-1); }
}

/* Medium (600–839): logo-only brand and a capped collapsed title keep
   brand + title + Bot/Chat switch + cluster inside 600px. */
@media (min-width: 600px) and (max-width: 839px) {
  .moa-appbar-row { gap: var(--moa-space-2); }
  .moa-appbar-title { display: none; }
  .moa-appbar-page-title {
    min-width: 0;
    max-width: calc(120px * var(--moa-appbar-collapse));
  }
}

/* Compact (<600): small top app bar. The Bot/Chat segmented switch is
   redundant with the bottom bar's welcome/chat destinations, and the
   collapsing headline gives way to a plain title-large title next to
   the back arrow (root pages keep the brand instead). Trailing icon
   buttons grow to the 48px minimum touch target. */
@media (max-width: 599px) {
  .moa-appbar-row {
    gap: var(--moa-space-1);
    padding-inline: var(--moa-space-2);
  }
  .moa-appbar-mode { display: none; }
  .moa-appbar-page-title {
    flex: 0 1 auto;
    min-width: 0;
    max-width: none;
    margin-left: var(--moa-space-1);
    opacity: 1;
  }
  .moa-appbar-cluster { gap: 0; }
  .moa-appbar-cluster :deep(.moa-icon-btn) {
    width: 48px;
    height: 48px;
  }
}
</style>
