<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from '@/i18n';
import { useShellStore } from '@/stores/shell';
import { formatVersionLabel } from '@/brand';
import { Icon, IconButton } from '@/ui';
import {
  isNavActive,
  MAIN_NAV,
  MOA_GROUP_ID,
  MOA_NAV,
  MORE_GROUP_ID,
  MORE_NAV,
  pluginNavItems,
  type NavItem,
} from './navItems';

// Pad Settings preference-list navigation (1dp = 1px). Sources:
// - M3 navigation drawer specs: 56px active indicator, 24px icon,
//   12px indicator inset from each panel edge, 28px content keyline,
//   0px between items, full-corner secondary-container pill, and a
//   56px title-small group headline.
//   https://m3.material.io/components/navigation-drawer/specs
// - M3 lists: standardized 56px one-line / 72px two-line item heights;
//   preference title body-large, summary body-medium/on-surface-variant.
//   https://m3.material.io/components/lists
// - AndroidX PreferenceCategory titles default to the accent/primary
//   colour (preferenceCategoryTitleTextColor), hence primary below.
//   https://developer.android.com/reference/androidx/preference/R.attr
// - M3 state layers use the content colour: hover 8%, focus/pressed 10%.
//   https://m3.material.io/foundations/interaction/states/state-layers
const { t, locale } = useI18n();
const shell = useShellStore();
const route = useRoute();
const router = useRouter();

const rail = computed(() => shell.rail);

const moreItems = computed<NavItem[]>(() => {
  const pluginItems = pluginNavItems(
    shell.pluginsWithPages,
    locale.value,
    shell.groupByPlugin,
  );
  const all = [...pluginItems, ...MORE_NAV];
  const pinned = all.filter((item) => shell.isPinned(item.to));
  const rest = all.filter((item) => !shell.isPinned(item.to));
  return [...pinned, ...rest];
});

const versionLabel = computed(() => formatVersionLabel(shell.version));

function go(item: NavItem) {
  shell.setMobileOpen(false);
  router.push(item.to);
}

onMounted(() => {
  void shell.fetchVersion();
  void shell.fetchPlugins();
});
</script>

<template>
  <div
    v-if="shell.mobileOpen"
    class="moa-sidebar-scrim"
    @click="shell.setMobileOpen(false)"
  />
  <aside
    class="moa-sidebar"
    :class="{ 'is-rail': rail, 'is-mobile-open': shell.mobileOpen }"
    aria-label="main navigation"
  >
    <nav class="moa-sidebar-nav">
      <!-- main navigation -->
      <button
        v-for="item in MAIN_NAV"
        :key="item.to"
        class="moa-nav-item"
        :class="{ 'is-active': isNavActive(item.to, route.path) }"
        type="button"
        :aria-current="isNavActive(item.to, route.path) ? 'page' : undefined"
        :title="rail ? t(item.titleKey!) : undefined"
        @click="go(item)"
      >
        <Icon :name="item.icon" :size="24" :filled="isNavActive(item.to, route.path)" />
        <span v-if="!rail" class="moa-nav-label">{{ t(item.titleKey!) }}</span>
      </button>

      <!-- more group (plugin pages live here) -->
      <div v-if="!rail" class="moa-nav-group-header">
        <button
          class="moa-nav-group-toggle"
          type="button"
          :aria-expanded="!shell.isGroupCollapsed(MORE_GROUP_ID)"
          @click="shell.toggleGroup(MORE_GROUP_ID)"
        >
          <span>{{ t('nav.more') }}</span>
          <Icon
            name="chevronDown"
            :size="16"
            class="moa-nav-chevron"
            :class="{ 'is-collapsed': shell.isGroupCollapsed(MORE_GROUP_ID) }"
          />
        </button>
        <IconButton
          icon="grid"
          size="sm"
          :active="shell.groupByPlugin"
          :label="shell.groupByPlugin ? t('nav.ungroupByPlugin') : t('nav.groupByPlugin')"
          @click="shell.toggleGroupByPlugin()"
        />
      </div>
      <div v-else class="moa-nav-divider" />
      <template v-if="rail || !shell.isGroupCollapsed(MORE_GROUP_ID)">
        <div
          v-for="item in moreItems"
          :key="item.to"
          class="moa-nav-row"
          :class="{ 'is-pinned': shell.isPinned(item.to) }"
        >
          <button
            class="moa-nav-item"
            :class="{
              'is-active': isNavActive(item.to, route.path),
              'has-summary': !!item.subCaption,
            }"
            type="button"
            :aria-current="isNavActive(item.to, route.path) ? 'page' : undefined"
            :title="rail ? (item.rawTitle ?? t(item.titleKey!)) : undefined"
            @click="go(item)"
          >
            <Icon :name="item.icon" :size="24" :filled="isNavActive(item.to, route.path)" />
            <span v-if="!rail" class="moa-nav-label">
              <span class="moa-nav-title">{{ item.rawTitle ?? t(item.titleKey!) }}</span>
              <span v-if="item.subCaption" class="moa-nav-subcaption">
                {{ item.subCaption }}
              </span>
            </span>
          </button>
          <IconButton
            v-if="!rail"
            class="moa-nav-pin"
            icon="pin"
            size="sm"
            :active="shell.isPinned(item.to)"
            :label="shell.isPinned(item.to) ? t('nav.unpin') : t('nav.pin')"
            @click="shell.togglePin(item.to)"
          />
        </div>
      </template>

      <!-- moa group -->
      <div v-if="!rail" class="moa-nav-group-header">
        <button
          class="moa-nav-group-toggle"
          type="button"
          :aria-expanded="!shell.isGroupCollapsed(MOA_GROUP_ID)"
          @click="shell.toggleGroup(MOA_GROUP_ID)"
        >
          <span>{{ t('nav.moaGroup') }}</span>
          <Icon
            name="chevronDown"
            :size="16"
            class="moa-nav-chevron"
            :class="{ 'is-collapsed': shell.isGroupCollapsed(MOA_GROUP_ID) }"
          />
        </button>
      </div>
      <div v-else class="moa-nav-divider" />
      <template v-if="rail || !shell.isGroupCollapsed(MOA_GROUP_ID)">
        <button
          v-for="item in MOA_NAV"
          :key="item.to"
          class="moa-nav-item"
          :class="{ 'is-active': isNavActive(item.to, route.path) }"
          type="button"
          :aria-current="isNavActive(item.to, route.path) ? 'page' : undefined"
          :title="rail ? t(item.titleKey!) : undefined"
          @click="go(item)"
        >
          <Icon :name="item.icon" :size="24" :filled="isNavActive(item.to, route.path)" />
          <span v-if="!rail" class="moa-nav-label">{{ t(item.titleKey!) }}</span>
        </button>
      </template>
    </nav>

    <footer class="moa-sidebar-footer">
      <button
        class="moa-nav-item"
        :class="{ 'is-active': isNavActive('/settings', route.path) }"
        type="button"
        :aria-current="isNavActive('/settings', route.path) ? 'page' : undefined"
        :title="rail ? t('nav.settings') : undefined"
        @click="go({ titleKey: 'nav.settings', icon: 'settings', to: '/settings' })"
      >
        <Icon name="settings" :size="24" :filled="isNavActive('/settings', route.path)" />
        <span v-if="!rail" class="moa-nav-label">{{ t('nav.settings') }}</span>
      </button>
      <div v-if="!rail && versionLabel" class="moa-sidebar-version">
        moa {{ versionLabel }}
      </div>
      <IconButton
        class="moa-sidebar-rail-toggle"
        :icon="rail ? 'chevronRight' : 'chevronLeft'"
        size="sm"
        :label="rail ? t('nav.expandSidebar') : t('nav.collapseSidebar')"
        @click="shell.toggleRail()"
      />
    </footer>
  </aside>
</template>

<style scoped>
.moa-sidebar {
  display: flex; flex-direction: column;
  width: var(--moa-sidebar-width);
  flex: none;
  height: 100%;
  /* 12px = M3 drawer active-indicator padding: the selected pill is
     inset 12px from both panel edges. */
  padding: var(--moa-space-3);
  background: var(--moa-color-surface-container-low);
  transition: width var(--moa-duration-medium2) var(--moa-ease-standard);
  overflow: hidden;
}
/* Rail: 72px panel, 56px indicator -> 8px inset each side. */
.moa-sidebar.is-rail {
  width: var(--moa-sidebar-rail-width);
  align-items: center;
  padding-inline: var(--moa-space-2);
}
.moa-sidebar-nav {
  display: flex; flex-direction: column; gap: 0;
  flex: 1; width: 100%;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-width: thin;
}
.moa-nav-item {
  display: flex; align-items: center; gap: var(--moa-space-3);
  width: 100%;
  /* M3 list/drawer: one-line row 56px, leading icon 24px (template),
     16px start / 24px end padding inside the pill, so the icon sits
     28px from the panel edge (12 inset + 16). */
  min-height: 56px;
  padding: var(--moa-space-2) var(--moa-space-6) var(--moa-space-2) var(--moa-space-4);
  border: 0;
  border-radius: var(--moa-radius-full);
  background: transparent;
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-body-large);
  line-height: var(--moa-type-body-large-line);
  font-weight: var(--moa-weight-regular);
  text-align: start;
  cursor: pointer;
  user-select: none;
  -webkit-tap-highlight-color: transparent;
  transition:
    background-color var(--moa-duration-short4) var(--moa-ease-standard),
    color var(--moa-duration-short4) var(--moa-ease-standard);
}
/* Two-line preference (title + summary): 72px row. */
.moa-nav-item.has-summary { min-height: 72px; }
.moa-sidebar.is-rail .moa-nav-item {
  justify-content: center;
  width: 56px; height: 56px; min-height: 56px;
  padding: 0;
  margin-inline: auto;
}
/* M3 state layers over the container, in the content colour:
   hover 8%, focus/pressed 10%. */
.moa-nav-item:hover {
  background: color-mix(in srgb, var(--moa-color-on-surface) calc(var(--moa-state-hover) * 100%), transparent);
  color: var(--moa-color-on-surface);
}
.moa-nav-item:focus-visible {
  background: color-mix(in srgb, var(--moa-color-on-surface) calc(var(--moa-state-focus) * 100%), transparent);
  color: var(--moa-color-on-surface);
}
.moa-nav-item:active {
  background: color-mix(in srgb, var(--moa-color-on-surface) calc(var(--moa-state-pressed) * 100%), transparent);
  color: var(--moa-color-on-surface);
}
.moa-nav-item.is-active {
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
  font-weight: var(--moa-weight-medium);
}
.moa-nav-item.is-active:hover {
  background: color-mix(in srgb, var(--moa-color-on-secondary-container) calc(var(--moa-state-hover) * 100%), var(--moa-color-secondary-container));
}
.moa-nav-item.is-active:focus-visible,
.moa-nav-item.is-active:active {
  background: color-mix(in srgb, var(--moa-color-on-secondary-container) calc(var(--moa-state-pressed) * 100%), var(--moa-color-secondary-container));
}
.moa-nav-label {
  flex: 1; min-width: 0;
  display: flex; flex-direction: column; justify-content: center;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.moa-nav-title {
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.moa-nav-subcaption {
  font-size: var(--moa-type-body-medium);
  line-height: var(--moa-type-body-medium-line);
  font-weight: var(--moa-weight-regular);
  color: var(--moa-color-on-surface-variant);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.moa-nav-item.is-active .moa-nav-subcaption { color: inherit; }
.moa-nav-group-header {
  display: flex; align-items: center; gap: var(--moa-space-1);
  /* 56px headline row, matching the drawer headline height. */
  min-height: 56px;
  /* Headline text aligns with the icon keyline: 12 + 16 = 28px. */
  padding: 0 var(--moa-space-2) 0 var(--moa-space-4);
}
.moa-nav-group-toggle {
  flex: 1; min-width: 0;
  display: flex; align-items: center; justify-content: space-between;
  border: 0; background: transparent; cursor: pointer;
  padding: var(--moa-space-3) 0;
  /* PreferenceCategory label: primary, title-small/medium. */
  color: var(--moa-color-primary);
  font-size: var(--moa-type-title-small);
  line-height: var(--moa-type-title-small-line);
  font-weight: var(--moa-weight-medium);
  text-align: start;
  user-select: none;
  -webkit-tap-highlight-color: transparent;
}
.moa-nav-chevron {
  flex: none;
  transition: transform var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-nav-chevron.is-collapsed { transform: rotate(-90deg); }
.moa-nav-divider {
  height: 1px; margin: var(--moa-space-3) var(--moa-space-4);
  background: var(--moa-color-outline-variant);
}
.moa-nav-row { position: relative; display: flex; align-items: center; }
.moa-nav-row .moa-nav-item {
  flex: 1;
  /* Reserve the trailing pin slot (32px button + 8px inset + 8px gap)
     so the title/summary never slides under it. */
  padding-inline-end: 48px;
}
.moa-nav-pin {
  position: absolute; inset-inline-end: var(--moa-space-2);
  opacity: 0;
  transition: opacity var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-nav-row:hover .moa-nav-pin,
.moa-nav-row:focus-within .moa-nav-pin,
.moa-nav-row.is-pinned .moa-nav-pin { opacity: 1; }
.moa-sidebar-footer {
  position: relative;
  display: flex; flex-direction: column; gap: 0;
  width: 100%;
  padding-top: var(--moa-space-2);
}
/* Divider inset to the 28px keyline (12 panel + 16 here). */
.moa-sidebar-footer::before {
  content: '';
  position: absolute; top: 0;
  inset-inline: var(--moa-space-4);
  height: 1px;
  background: var(--moa-color-outline-variant);
}
.moa-sidebar-version {
  padding: var(--moa-space-2) var(--moa-space-4) 0;
  font-size: var(--moa-type-body-small);
  line-height: var(--moa-type-body-small-line);
  color: var(--moa-color-on-surface-variant);
}
.moa-sidebar-rail-toggle { align-self: flex-end; margin-top: var(--moa-space-1); }
.moa-sidebar.is-rail .moa-sidebar-rail-toggle { align-self: center; }
.moa-sidebar-scrim { display: none; }

@media (max-width: 960px) {
  .moa-sidebar {
    position: fixed; inset-inline-start: 0; top: 0; bottom: 0;
    z-index: 950;
    transform: translateX(-105%);
    transition: transform var(--moa-duration-medium2) var(--moa-ease-emphasized-decelerate);
    box-shadow: var(--moa-shadow-dialog);
  }
  .moa-sidebar.is-mobile-open { transform: translateX(0); }
  .moa-sidebar-scrim {
    display: block;
    position: fixed; inset: 0; z-index: 940;
    background: var(--moa-scrim-bg);
  }
}
</style>
