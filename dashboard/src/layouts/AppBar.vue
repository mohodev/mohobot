<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { LOCALES, LOCALE_LABELS, useI18n, type Locale } from '@/i18n';
import { useAppearanceStore, type ThemeMode } from '@/stores/appearance';
import { useAuthStore } from '@/stores/auth';
import { useShellStore } from '@/stores/shell';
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

// Status-bar style top bar (SystemUI §10.1): 56px, translucent surface +
// backdrop blur, compact icon cluster on the trailing side.
const { t, locale, setLocale } = useI18n();
const appearance = useAppearanceStore();
const auth = useAuthStore();
const shell = useShellStore();
const toast = useToastStore();
const route = useRoute();
const router = useRouter();

const username = computed(() => auth.username || getSessionUsername() || '');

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
  <header class="moa-appbar">
    <IconButton
      class="moa-appbar-menu-btn"
      icon="menu"
      :label="t('shell.menu')"
      @click="shell.setMobileOpen(true)"
    />
    <div class="moa-appbar-brand" @click="router.push('/welcome')">
      <span class="moa-appbar-logo" aria-hidden="true">
        <Icon name="sparkles" filled :size="20" />
      </span>
      <span class="moa-appbar-title">moa</span>
    </div>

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
  display: flex; align-items: center; gap: var(--moa-space-3);
  height: var(--moa-appbar-height);
  padding: 0 var(--moa-appbar-padding-x);
  background: var(--moa-appbar-bg);
  backdrop-filter: blur(var(--moa-blur-appbar));
  -webkit-backdrop-filter: blur(var(--moa-blur-appbar));
  border-bottom: 1px solid var(--moa-color-outline-variant);
  flex: none;
  position: relative;
  z-index: 800;
}
.moa-appbar-menu-btn { display: none; }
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
@media (max-width: 960px) {
  .moa-appbar-menu-btn { display: inline-flex; }
  /* Avatar-only account trigger, like the Settings homepage avatar. */
  .moa-appbar-account-text,
  .moa-appbar-account-chevron { display: none; }
  .moa-appbar-account { padding-inline-end: var(--moa-space-1); }
}
@media (max-width: 640px) {
  .moa-appbar-title { display: none; }
}
</style>
