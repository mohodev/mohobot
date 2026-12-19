<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue';
import FormField from './FormField.vue';
import Icon from './Icon.vue';
import { vRipple } from './ripple';

export interface SelectOption {
  value: string | number;
  label: string;
  disabled?: boolean;
}

// Exposed dropdown (M3) wearing the AOSP Settings ListPreference single-choice
// dialog's clothes: the anchor is a read-only outlined text field with a
// trailing chevron, and the popup is a menu whose rows carry a leading radio
// (Settings dialog) plus a trailing check on the selected row (M3 menu).
// Specs: menu container surface-container, list item 48dp, 12dp padding /
// 12dp between elements, selected = secondary-container +
// on-secondary-container (m3.material.io/components/menus/specs); popup
// max-height 280dp with scroll (Compose ExposedDropdownMenuBox sample,
// heightIn(max = 280.dp), menu width matches the text field); radio icon
// 20dp / state layer 40dp / target 48dp, selected primary, unselected
// on-surface-variant (m3.material.io/components/radio-button/specs).
// Container corner uses the project menu token (--moa-radius-menu, 16px)
// instead of the baseline menu's 4dp, matching Menu.vue on Pad widths.
const props = withDefaults(
  defineProps<{
    modelValue?: string | number;
    options: SelectOption[];
    label?: string;
    hint?: string;
    error?: string;
    placeholder?: string;
    disabled?: boolean;
    required?: boolean;
  }>(),
  {},
);
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();
const id = useId();
const listId = `${id}-listbox`;

const open = ref(false);
const root = ref<HTMLElement | null>(null);
const list = ref<HTMLElement | null>(null);
const highlighted = ref(-1);
const popupStyle = ref<Record<string, string>>({});
const placement = ref<'below' | 'above'>('below');

const selectedIndex = computed(() =>
  props.options.findIndex((option) => String(option.value) === String(props.modelValue ?? '')),
);
const selected = computed(() =>
  selectedIndex.value >= 0 ? props.options[selectedIndex.value] : undefined,
);
const displayText = computed(() => selected.value?.label ?? props.placeholder ?? '');
const isPlaceholder = computed(() => !selected.value);

function firstEnabled(from = 0, step = 1): number {
  const count = props.options.length;
  if (!count) return -1;
  for (let i = 0; i < count; i += 1) {
    const index = (((from + i * step) % count) + count) % count;
    if (!props.options[index]?.disabled) return index;
  }
  return -1;
}

function position() {
  const anchor = root.value;
  if (!anchor || typeof window === 'undefined') return;
  const rect = anchor.getBoundingClientRect();
  const gap = 4;
  const edge = 8;
  const wanted = Math.min(280, props.options.length * 48 + 16);
  const below = window.innerHeight - rect.bottom - gap - edge;
  const above = rect.top - gap - edge;
  placement.value = below < wanted && above > below ? 'above' : 'below';
  const maxHeight = Math.max(96, Math.min(280, placement.value === 'below' ? below : above));
  const width = Math.min(Math.max(rect.width, 112), window.innerWidth - edge * 2);
  const left = Math.min(Math.max(rect.left, edge), window.innerWidth - width - edge);
  popupStyle.value = {
    left: `${left}px`,
    width: `${width}px`,
    maxHeight: `${maxHeight}px`,
    ...(placement.value === 'below'
      ? { top: `${rect.bottom + gap}px` }
      : { bottom: `${window.innerHeight - rect.top + gap}px` }),
  };
}

async function scrollHighlightedIntoView() {
  await nextTick();
  list.value
    ?.querySelector<HTMLElement>(`[data-index="${highlighted.value}"]`)
    ?.scrollIntoView({ block: 'nearest' });
}

function openMenu() {
  if (props.disabled || open.value) return;
  highlighted.value =
    selectedIndex.value >= 0 && !props.options[selectedIndex.value]?.disabled
      ? selectedIndex.value
      : firstEnabled();
  open.value = true;
  position();
  void scrollHighlightedIntoView();
}

function closeMenu() {
  open.value = false;
  highlighted.value = -1;
}

function toggle() {
  if (open.value) closeMenu();
  else openMenu();
}

function choose(index: number) {
  const option = props.options[index];
  if (!option || option.disabled) return;
  closeMenu();
  emit('update:modelValue', String(option.value));
}

function move(step: number) {
  if (!props.options.length) return;
  const from =
    highlighted.value < 0 ? (step > 0 ? 0 : props.options.length - 1) : highlighted.value + step;
  highlighted.value = firstEnabled(from, step);
  void scrollHighlightedIntoView();
}

let typeahead = '';
let typeaheadTimer: ReturnType<typeof setTimeout> | undefined;
function onTypeahead(key: string) {
  typeahead += key.toLowerCase();
  clearTimeout(typeaheadTimer);
  typeaheadTimer = setTimeout(() => { typeahead = ''; }, 600);
  const start = highlighted.value + (typeahead.length === 1 ? 1 : 0);
  for (let i = 0; i < props.options.length; i += 1) {
    const index = (((start + i) % props.options.length) + props.options.length) % props.options.length;
    const option = props.options[index];
    if (option && !option.disabled && option.label.toLowerCase().startsWith(typeahead)) {
      highlighted.value = index;
      void scrollHighlightedIntoView();
      return;
    }
  }
}

function onKeydown(event: KeyboardEvent) {
  if (props.disabled) return;
  if (!open.value) {
    if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
      event.preventDefault();
      openMenu();
      if (event.key === 'ArrowUp' && selectedIndex.value < 0) {
        highlighted.value = firstEnabled(props.options.length - 1, -1);
        void scrollHighlightedIntoView();
      }
    }
    return;
  }
  switch (event.key) {
    case 'ArrowDown': event.preventDefault(); move(1); break;
    case 'ArrowUp': event.preventDefault(); move(-1); break;
    case 'Home':
      event.preventDefault();
      highlighted.value = firstEnabled();
      void scrollHighlightedIntoView();
      break;
    case 'End':
      event.preventDefault();
      highlighted.value = firstEnabled(props.options.length - 1, -1);
      void scrollHighlightedIntoView();
      break;
    case 'Enter':
    case ' ':
      event.preventDefault();
      if (highlighted.value >= 0) choose(highlighted.value);
      break;
    case 'Escape': event.preventDefault(); closeMenu(); break;
    case 'Tab': closeMenu(); break;
    default:
      if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
        onTypeahead(event.key);
      }
  }
}

function onDocumentPointerDown(event: PointerEvent) {
  const target = event.target as Node;
  if (root.value?.contains(target) || list.value?.contains(target)) return;
  closeMenu();
}
function onViewportChange() {
  if (open.value) position();
}

watch(open, (value) => {
  if (typeof document === 'undefined') return;
  if (value) {
    document.addEventListener('pointerdown', onDocumentPointerDown, true);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
  } else {
    document.removeEventListener('pointerdown', onDocumentPointerDown, true);
    window.removeEventListener('resize', onViewportChange);
    window.removeEventListener('scroll', onViewportChange, true);
  }
});
watch(() => props.disabled, (value) => { if (value) closeMenu(); });
onBeforeUnmount(() => {
  clearTimeout(typeaheadTimer);
  if (typeof document === 'undefined') return;
  document.removeEventListener('pointerdown', onDocumentPointerDown, true);
  window.removeEventListener('resize', onViewportChange);
  window.removeEventListener('scroll', onViewportChange, true);
});
</script>

<template>
  <FormField :label="label" :hint="hint" :error="error" :required="required" :html-for="id">
    <div
      ref="root"
      class="moa-select"
      :class="{ 'has-error': !!error, 'is-disabled': disabled, 'is-open': open }"
    >
      <button
        :id="id"
        v-ripple
        type="button"
        class="moa-select-trigger"
        :disabled="disabled"
        aria-haspopup="listbox"
        :aria-expanded="open"
        :aria-controls="open ? listId : undefined"
        :aria-activedescendant="open && highlighted >= 0 ? `${listId}-${highlighted}` : undefined"
        :aria-invalid="!!error || undefined"
        :aria-required="required || undefined"
        @click="toggle"
        @keydown="onKeydown"
      >
        <span class="moa-select-value" :class="{ 'is-placeholder': isPlaceholder }">
          {{ displayText }}
        </span>
        <Icon name="chevronDown" :size="24" class="moa-select-icon" />
      </button>
      <!-- Teleported so dialog/card overflow cannot clip the menu (the native
           popup it replaces was never clipped); fixed-positioned to the anchor. -->
      <Teleport to="body">
        <Transition name="moa-select-menu">
          <div
            v-if="open"
            :id="listId"
            ref="list"
            class="moa-select-menu"
            :class="`is-${placement}`"
            role="listbox"
            :aria-label="label"
            :style="popupStyle"
          >
            <button
              v-for="(option, index) in options"
              v-ripple
              :id="`${listId}-${index}`"
              :key="String(option.value)"
              type="button"
              role="option"
              tabindex="-1"
              class="moa-select-option"
              :class="{
                'is-selected': index === selectedIndex,
                'is-highlighted': index === highlighted,
              }"
              :data-index="index"
              :disabled="option.disabled"
              :aria-selected="index === selectedIndex"
              :aria-disabled="option.disabled || undefined"
              @pointermove="highlighted = index"
              @click="choose(index)"
            >
              <span class="moa-select-radio" aria-hidden="true">
                <span class="moa-select-radio-dot" />
              </span>
              <span class="moa-select-option-label">{{ option.label }}</span>
              <Icon
                v-if="index === selectedIndex"
                name="check"
                :size="20"
                class="moa-select-check"
              />
              <span v-else class="moa-select-check-spacer" aria-hidden="true" />
            </button>
          </div>
        </Transition>
      </Teleport>
    </div>
  </FormField>
</template>

<style scoped>
/* Anchor: outlined text field, height 56px to stay level with M3 filled
   TextField/Combobox rows; hover outline on-surface, focus/open primary
   2px (1px border + 1px inset ring), error likewise. */
.moa-select {
  position: relative;
  display: flex; align-items: center;
  min-height: 56px;
  border: 1px solid var(--moa-color-outline);
  border-radius: var(--moa-radius-control);
  background: var(--moa-color-surface-container-lowest);
  transition: border-color var(--moa-duration-short4) var(--moa-ease-standard),
    box-shadow var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-select:not(.is-disabled):hover { border-color: var(--moa-color-on-surface); }
.moa-select:focus-within,
.moa-select.is-open {
  border-color: var(--moa-color-primary);
  box-shadow: inset 0 0 0 1px var(--moa-color-primary);
}
.moa-select.has-error { border-color: var(--moa-color-error); }
.moa-select.has-error:focus-within,
.moa-select.has-error.is-open {
  border-color: var(--moa-color-error);
  box-shadow: inset 0 0 0 1px var(--moa-color-error);
}
.moa-select.is-disabled { opacity: var(--moa-disabled-opacity); }
.moa-select-trigger {
  position: relative;
  flex: 1; min-width: 0;
  display: flex; align-items: center; gap: var(--moa-space-2);
  min-height: 50px;
  padding: 0 var(--moa-space-3) 0 var(--moa-space-4);
  border: 0; outline: 0; background: transparent;
  border-radius: inherit;
  font: inherit;
  font-size: var(--moa-type-body-large);
  line-height: var(--moa-type-body-large-line);
  color: var(--moa-color-on-surface);
  text-align: start;
  cursor: pointer;
}
.moa-select-trigger:disabled { cursor: not-allowed; }
.moa-select-value {
  flex: 1; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.moa-select-value.is-placeholder { color: var(--moa-color-on-surface-variant); }
.moa-select-icon {
  flex: none;
  color: var(--moa-color-on-surface-variant);
  transition: transform var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-select.is-open .moa-select-icon { transform: rotate(180deg); }

/* Menu: surface-container, project menu radius, 8px inset padding so the
   selected pill sits inside the container (Menu.vue pattern); max-height
   (280px cap) and width are set inline from the anchor. */
.moa-select-menu {
  position: fixed; z-index: 1100;
  overflow-y: auto; overscroll-behavior: contain;
  padding: var(--moa-space-2);
  border-radius: var(--moa-radius-menu);
  background: var(--moa-color-surface-container);
  color: var(--moa-color-on-surface);
  box-shadow: var(--moa-shadow-menu);
  scrollbar-width: thin;
  scrollbar-color: var(--moa-color-outline-variant) transparent;
}
.moa-select-option {
  position: relative;
  display: flex; align-items: center; gap: var(--moa-space-3);
  width: 100%; min-height: 48px;
  padding: 0 var(--moa-space-3);
  border: 0; border-radius: var(--moa-radius-md);
  background: transparent;
  font: inherit;
  font-size: var(--moa-type-body-large);
  line-height: var(--moa-type-body-large-line);
  color: var(--moa-color-on-surface);
  text-align: start; cursor: pointer;
  transition: background-color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-select-option.is-highlighted:not(:disabled) {
  background: color-mix(in srgb, var(--moa-color-on-surface) 8%, transparent);
}
/* pressed 层由 v-ripple 真扩散替代（见 ripple.ts）。 */
.moa-select-option.is-selected {
  background: var(--moa-color-secondary-container);
  color: var(--moa-color-on-secondary-container);
  font-weight: var(--moa-weight-medium);
}
.moa-select-option.is-selected.is-highlighted:not(:disabled) {
  background: color-mix(
    in srgb,
    var(--moa-color-on-secondary-container) 8%,
    var(--moa-color-secondary-container)
  );
}
.moa-select-option:disabled { opacity: var(--moa-disabled-opacity); cursor: not-allowed; }
.moa-select-option-label {
  flex: 1; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.moa-select-check { flex: none; }
.moa-select-check-spacer { flex: none; width: 20px; }

/* Radio: 20px ring, 2px stroke, 10px dot (M3 radio measurements);
   the 48px row is its target. */
.moa-select-radio {
  flex: none;
  display: inline-flex; align-items: center; justify-content: center;
  width: 20px; height: 20px;
  border: 2px solid var(--moa-color-on-surface-variant);
  border-radius: var(--moa-radius-full);
  box-sizing: border-box;
  transition: border-color var(--moa-duration-short4) var(--moa-ease-standard);
}
.moa-select-radio-dot {
  width: 10px; height: 10px;
  border-radius: var(--moa-radius-full);
  background: var(--moa-color-primary);
  transform: scale(0);
  transition: transform var(--moa-duration-short4) var(--moa-ease-emphasized-decelerate);
}
.moa-select-option.is-selected .moa-select-radio { border-color: var(--moa-color-primary); }
.moa-select-option.is-selected .moa-select-radio-dot { transform: scale(1); }

.moa-select-menu-enter-active {
  transition: opacity var(--moa-duration-short4) var(--moa-ease-emphasized-decelerate),
    transform var(--moa-duration-short4) var(--moa-ease-emphasized-decelerate);
}
.moa-select-menu-leave-active {
  transition: opacity var(--moa-duration-short3) var(--moa-ease-emphasized-accelerate);
}
.moa-select-menu-enter-from { opacity: 0; transform: translateY(-4px) scale(0.99); }
.moa-select-menu.is-above.moa-select-menu-enter-from { transform: translateY(4px) scale(0.99); }
.moa-select-menu-leave-to { opacity: 0; }

@media (prefers-reduced-motion: reduce) {
  .moa-select, .moa-select-icon, .moa-select-option, .moa-select-radio,
  .moa-select-radio-dot, .moa-select-menu-enter-active, .moa-select-menu-leave-active {
    transition: none;
  }
}
</style>
