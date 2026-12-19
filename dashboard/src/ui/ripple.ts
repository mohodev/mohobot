import { computed, ref, type Directive, type Ref } from 'vue';

/**
 * 真 ripple（M3 pressed state layer 的指针扩散形态）+ bottom sheet 下滑手势。
 *
 * 参数出处（M3）：
 * - state layer 不透明度：hover 8% / focus 10% / pressed 10%
 *   (https://m3.material.io/foundations/interaction/states/state-layers)，
 *   ripple 即 pressed 层，取 10%，颜色为内容色（currentColor）。
 * - 扩散时长 450ms、emphasized-decelerate 曲线 cubic-bezier(0.05, 0.7, 0.1, 1)
 *   (https://m3.material.io/styles/motion/easing-and-duration/tokens-specs)；
 *   释放淡出 200ms（short4）standard 曲线 cubic-bezier(0.2, 0, 0, 1)。
 * - 触控目标最小 48dp（--moa-touch-target），各组件以 pseudo 扩靶区；
 *   ripple 只在视觉容器内扩散，靶区外按下时圆心钳制到容器边缘。
 *
 * 实现要点：
 * - 宿主不设 overflow:hidden（会裁掉 pseudo 扩出的 48dp 靶区）；改为插入
 *   一层绝对定位的裁剪层（inset 0、border-radius: inherit、overflow:
 *   hidden、pointer-events: none），圆在层内扩散。
 * - 裁剪层 z-index: -1 + 宿主 isolation: isolate，ripple 压在容器底色/
 *   inset state layer 之上、内容（文字/图标）之下。
 * - 半径取按下点到最远角的距离，保证扩散覆盖整个元素。
 * - 按住不放时扩散到满幅后保持（fill: forwards），释放
 *   （pointerup/cancel/leave、键盘 keyup、失焦）才淡出；快速点按至少
 *   扩散 225ms 再淡出，避免一闪而过。
 * - 键盘 Enter/Space 触发居中 ripple；detail===0 的 click（辅助技术/
 *   程序化激活）同样居中触发。disabled / aria-disabled / is-disabled
 *   不触发；prefers-reduced-motion 时整体禁用（保留 hover/focus 层）。
 * - 多指：每个 pointerId 一个圆，同时最多 3 个，超出先淡出最旧的，
 *   不叠爆。
 */
export interface RippleOptions {
  /** 关闭 ripple（动态绑定时随 updated 生效）。 */
  disabled?: boolean;
  /** 圆心固定在元素中心（图标类控件可用）。 */
  centered?: boolean;
  /** 颜色，默认 currentColor。 */
  color?: string;
  /** 不透明度，默认 M3 pressed state layer 的 0.1。 */
  opacity?: number;
  /** 裁剪层内缩 px（如 Checkbox 的 40dp state layer 相对 48dp 靶区内缩 4）。 */
  inset?: number;
}

export type RippleBinding = boolean | RippleOptions | undefined;

const EXPAND_MS = 450; // emphasized 扩散
const FADE_MS = 200; // short4 释放淡出
const MIN_EXPAND_MS = 225; // 快速点按的最小可见扩散
const MAX_RIPPLES = 3;
const EASE_EMPHASIZED_DECELERATE = 'cubic-bezier(0.05, 0.7, 0.1, 1)';
const EASE_STANDARD = 'cubic-bezier(0.2, 0, 0, 1)';

interface ActiveRipple {
  el: HTMLSpanElement;
  startedAt: number;
  released: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

interface RippleState {
  options: RippleOptions;
  layer: HTMLSpanElement | null;
  ripples: Map<string, ActiveRipple>;
  restorePosition: string | null;
  restoreIsolation: string | null;
  lastKeyboardAt: number;
  handlers: Record<string, EventListener>;
}

const states = new WeakMap<HTMLElement, RippleState>();

function normalize(value: RippleBinding): RippleOptions {
  if (value === false) return { disabled: true };
  if (!value || value === true) return {};
  return value;
}

function reducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function hostDisabled(el: HTMLElement, options: RippleOptions): boolean {
  if (options.disabled) return true;
  if ((el as HTMLButtonElement).disabled) return true;
  if (el.getAttribute('aria-disabled') === 'true') return true;
  return el.classList.contains('is-disabled');
}

function ensureLayer(el: HTMLElement, state: RippleState): HTMLSpanElement {
  if (state.layer?.isConnected) return state.layer;
  const layer = document.createElement('span');
  layer.className = 'moa-ripple-layer';
  layer.setAttribute('aria-hidden', 'true');
  const inset = state.options.inset ?? 0;
  Object.assign(layer.style, {
    position: 'absolute',
    inset: `${inset}px`,
    borderRadius: 'inherit',
    overflow: 'hidden',
    pointerEvents: 'none',
    zIndex: '-1',
  } satisfies Partial<CSSStyleDeclaration>);
  el.prepend(layer);
  state.layer = layer;
  return layer;
}

function fadeOut(state: RippleState, key: string) {
  const ripple = state.ripples.get(key);
  if (!ripple || ripple.released) return;
  ripple.released = true;
  const wait = Math.max(0, MIN_EXPAND_MS - (performance.now() - ripple.startedAt));
  const finish = () => {
    const done = () => {
      ripple.el.remove();
      state.ripples.delete(key);
    };
    if (typeof ripple.el.animate === 'function') {
      const anim = ripple.el.animate(
        [{ opacity: ripple.el.style.opacity }, { opacity: '0' }],
        { duration: FADE_MS, easing: EASE_STANDARD, fill: 'forwards' },
      );
      anim.onfinish = done;
      anim.oncancel = done;
    } else {
      done();
    }
  };
  if (wait > 0) ripple.timer = setTimeout(finish, wait);
  else finish();
}

function spawn(el: HTMLElement, state: RippleState, key: string, clientX?: number, clientY?: number) {
  if (hostDisabled(el, state.options) || reducedMotion()) return;
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return;
  // 多指不叠爆：超出上限立即移除最旧的（不走淡出，避免圆叠圆）。
  while (state.ripples.size >= MAX_RIPPLES) {
    const oldestKey = state.ripples.keys().next().value as string;
    const oldest = state.ripples.get(oldestKey);
    if (oldest?.timer) clearTimeout(oldest.timer);
    oldest?.el.remove();
    state.ripples.delete(oldestKey);
  }
  const inset = state.options.inset ?? 0;
  const width = rect.width - inset * 2;
  const height = rect.height - inset * 2;
  // 圆心：指针位置（钳制进容器，靶区 pseudo 外按下也贴边扩散）或中心。
  const cx =
    state.options.centered || clientX === undefined
      ? width / 2
      : Math.min(Math.max(clientX - rect.left - inset, 0), width);
  const cy =
    state.options.centered || clientY === undefined
      ? height / 2
      : Math.min(Math.max(clientY - rect.top - inset, 0), height);
  // 半径覆盖最远角。
  const radius = Math.hypot(Math.max(cx, width - cx), Math.max(cy, height - cy));
  const layer = ensureLayer(el, state);
  const circle = document.createElement('span');
  circle.className = 'moa-ripple';
  circle.setAttribute('aria-hidden', 'true');
  const opacity = String(state.options.opacity ?? 0.1);
  Object.assign(circle.style, {
    position: 'absolute',
    left: `${cx - radius}px`,
    top: `${cy - radius}px`,
    width: `${radius * 2}px`,
    height: `${radius * 2}px`,
    borderRadius: '50%',
    background: state.options.color ?? 'currentColor',
    opacity,
    pointerEvents: 'none',
    transform: 'scale(0)',
    transformOrigin: 'center',
    willChange: 'transform, opacity',
  } satisfies Partial<CSSStyleDeclaration>);
  layer.append(circle);
  state.ripples.set(key, { el: circle, startedAt: performance.now(), released: false });
  if (typeof circle.animate === 'function') {
    circle.animate([{ transform: 'scale(0)' }, { transform: 'scale(1)' }], {
      duration: EXPAND_MS,
      easing: EASE_EMPHASIZED_DECELERATE,
      fill: 'forwards',
    });
  } else {
    circle.style.transform = 'scale(1)';
  }
}

function releaseAll(state: RippleState) {
  for (const key of [...state.ripples.keys()]) fadeOut(state, key);
}

export const vRipple: Directive<HTMLElement, RippleBinding> = {
  mounted(el, binding) {
    const state: RippleState = {
      options: normalize(binding.value),
      layer: null,
      ripples: new Map(),
      restorePosition: null,
      restoreIsolation: null,
      lastKeyboardAt: 0,
      handlers: {},
    };
    states.set(el, state);
    if (typeof window === 'undefined') return;
    const computed = window.getComputedStyle(el);
    if (computed.position === 'static') {
      state.restorePosition = el.style.position || '';
      el.style.position = 'relative';
    }
    if (computed.isolation !== 'isolate') {
      state.restoreIsolation = el.style.isolation || '';
      el.style.isolation = 'isolate';
    }
    const on = (type: string, handler: EventListener, opts?: AddEventListenerOptions) => {
      state.handlers[type] = handler;
      el.addEventListener(type, handler, opts);
    };
    on('pointerdown', (event) => {
      const e = event as PointerEvent;
      if (e.button !== 0) return; // 只响应主键/触摸/笔尖
      spawn(el, state, `pointer:${e.pointerId}`, e.clientX, e.clientY);
    });
    const releasePointer = (event: Event) => {
      fadeOut(state, `pointer:${(event as PointerEvent).pointerId}`);
    };
    on('pointerup', releasePointer);
    on('pointercancel', releasePointer);
    // 指针滑出元素（未捕获时）即收尾；触摸拖出后浏览器发 pointercancel。
    on('pointerleave', releasePointer);
    on('keydown', (event) => {
      const e = event as KeyboardEvent;
      if (e.repeat || (e.key !== 'Enter' && e.key !== ' ')) return;
      state.lastKeyboardAt = performance.now();
      spawn(el, state, 'keyboard');
    });
    on('keyup', (event) => {
      const e = event as KeyboardEvent;
      if (e.key === 'Enter' || e.key === ' ') fadeOut(state, 'keyboard');
    });
    on('blur', () => releaseAll(state));
    on('click', (event) => {
      // detail===0：键盘/辅助技术激活。键盘已有居中 ripple 时不重复；
      // 无 keydown 的程序化 click 在此补一个居中 ripple 并自动释放。
      const e = event as MouseEvent;
      if (e.detail !== 0) return;
      if (performance.now() - state.lastKeyboardAt < 500) return;
      spawn(el, state, 'activate');
      fadeOut(state, 'activate');
    });
  },
  updated(el, binding) {
    const state = states.get(el);
    if (!state) return;
    state.options = normalize(binding.value);
    if (state.layer) {
      state.layer.style.inset = `${state.options.inset ?? 0}px`;
    }
    if (hostDisabled(el, state.options)) releaseAll(state);
  },
  unmounted(el) {
    const state = states.get(el);
    if (!state) return;
    for (const [type, handler] of Object.entries(state.handlers)) {
      el.removeEventListener(type, handler);
    }
    for (const ripple of state.ripples.values()) {
      if (ripple.timer) clearTimeout(ripple.timer);
      ripple.el.remove();
    }
    state.layer?.remove();
    if (state.restorePosition !== null) el.style.position = state.restorePosition;
    if (state.restoreIsolation !== null) el.style.isolation = state.restoreIsolation;
    states.delete(el);
  },
};

/**
 * Modal bottom sheet 下滑关闭手势（M3 bottom sheet：drag handle 拖拽关闭，
 * https://m3.material.io/components/bottom-sheets/guidelines）。
 * 只从顶部 handle 区起拖（不与 sheet 内滚动/点击冲突）；下滑跟手，
 * scrim 同步变淡；释放时位移超过阈值（sheet 高的 30%，钳制 72–160px）
 * 或下滑速度 > 0.5px/ms 即关闭，否则 emphasized 曲线吸附回位。
 * 上滑带阻尼（0.25 倍）不脱离底边。prefers-reduced-motion 时直接关闭/
 * 回位不做动画。enabled 为 false（如宽屏锚定形态、persistent 对话框）
 * 时完全不响应，防误关。
 */
export interface SheetDragOptions {
  /** sheet 元素（量高算阈值/关闭行程）。 */
  sheet: Ref<HTMLElement | null>;
  enabled: () => boolean;
  onDismiss: () => void;
}

export function useSheetDrag(options: SheetDragOptions) {
  const offsetY = ref(0);
  const dragging = ref(false);
  const settling = ref(false);
  let pointerId: number | null = null;
  let startY = 0;
  let samples: { y: number; t: number }[] = [];
  let settleTimer: ReturnType<typeof setTimeout> | undefined;

  const sheetStyle = computed<Record<string, string>>(() => {
    if (!dragging.value && !settling.value && offsetY.value === 0)
      return {} as Record<string, string>;
    return {
      transform: `translateY(${offsetY.value}px)`,
      transition: settling.value
        ? 'transform 250ms cubic-bezier(0.05, 0.7, 0.1, 1)' // medium1 emphasized-decelerate 吸附
        : 'none',
    };
  });
  /** scrim 剩余不透明度比例（1→0），宿主按自己的 scrim 形态套用。 */
  const scrimRatio = computed(() => Math.max(0, Math.min(1, 1 - offsetY.value / 240)));

  function reset() {
    offsetY.value = 0;
    dragging.value = false;
    settling.value = false;
    pointerId = null;
    samples = [];
  }

  function settleTo(target: number, dismiss: boolean) {
    if (reducedMotion()) {
      reset();
      if (dismiss) options.onDismiss();
      return;
    }
    settling.value = true;
    dragging.value = false;
    offsetY.value = target;
    clearTimeout(settleTimer);
    settleTimer = setTimeout(
      () => {
        reset();
        if (dismiss) options.onDismiss();
      },
      dismiss ? 200 : 250, // 关闭 short4 / 回位 medium1
    );
  }

  function onPointerdown(event: PointerEvent) {
    if (!options.enabled() || pointerId !== null || event.button !== 0) return;
    pointerId = event.pointerId;
    startY = event.clientY;
    samples = [{ y: event.clientY, t: performance.now() }];
    dragging.value = true;
    settling.value = false;
    clearTimeout(settleTimer);
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
  }

  function onPointermove(event: PointerEvent) {
    if (event.pointerId !== pointerId) return;
    const dy = event.clientY - startY;
    offsetY.value = dy >= 0 ? dy : dy * 0.25; // 上滑阻尼
    const now = performance.now();
    samples.push({ y: event.clientY, t: now });
    samples = samples.filter((s) => now - s.t <= 120);
  }

  function endDrag(event: PointerEvent, cancelled: boolean) {
    if (event.pointerId !== pointerId) return;
    pointerId = null;
    const height = options.sheet.value?.offsetHeight ?? 0;
    const threshold = Math.min(160, Math.max(72, height * 0.3));
    let velocity = 0;
    if (samples.length >= 2) {
      const first = samples[0];
      const last = samples[samples.length - 1];
      if (last.t > first.t) velocity = (last.y - first.y) / (last.t - first.t);
    }
    const dismiss =
      !cancelled && (offsetY.value > threshold || (velocity > 0.5 && offsetY.value > 24));
    if (dismiss) settleTo(Math.max(height, offsetY.value + 1), true);
    else settleTo(0, false);
  }

  return {
    sheetStyle,
    scrimRatio,
    /** 手势进行/吸附中（宿主只在此期间套 scrim 内联透明度，不压入场动画）。 */
    active: computed(() => dragging.value || settling.value || offsetY.value !== 0),
    dragging,
    handlers: {
      onPointerdown,
      onPointermove,
      onPointerup: (event: PointerEvent) => endDrag(event, false),
      onPointercancel: (event: PointerEvent) => endDrag(event, true),
    },
  };
}
