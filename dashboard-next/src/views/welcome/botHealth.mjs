// Welcome health判定（纯函数，单测见 tests/p2-pages.test.mjs）。
//
// 一个 bot 计为 issue 当且仅当它未运行或网关明确断开；console 模式
// bot 没有外部网关，connected=false / 未运行对它不是故障。判定容错
// 后端可能给出的多种状态形状（adapter/type/platform/mode/state/
// status/console 标记），字段缺失时退回 running + gateway.connected。
// 显式 error 类状态仍计为 issue，console bot 崩了不能被豁免掩盖。

const ERROR_STATES = new Set([
  'error', 'failed', 'failure', 'crashed', 'crash',
  'disconnected', 'gateway_down', 'gateway-down', 'unhealthy',
]);
const HEALTHY_STATES = new Set([
  'running', 'online', 'connected', 'ready', 'idle', 'console',
]);
const INACTIVE_STATES = new Set(['disabled', 'console']);

function rec(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
function norm(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/** bot 的状态字符串（state 优先，其次 status / gateway 上的同名字段）。 */
export function botState(bot) {
  const b = rec(bot);
  const gateway = rec(b.gateway);
  return norm(b.state) || norm(b.status) || norm(gateway.state) || norm(gateway.status);
}

/** 是否 console 模式 bot（无外部网关）。 */
export function isConsoleBot(bot) {
  const b = rec(bot);
  const gateway = rec(b.gateway);
  if (b.console === true || b.is_console === true || b.isConsole === true) return true;
  if (gateway.console === true || gateway.is_console === true) return true;
  const markers = [
    b.adapter, b.type, b.platform, b.mode, b.state, b.status,
    gateway.adapter, gateway.type, gateway.platform, gateway.mode,
    gateway.state, gateway.status,
  ];
  return markers.some((value) => norm(value) === 'console');
}

/** 该 bot 是否计为健康 issue。 */
export function isBotIssue(bot) {
  const b = rec(bot);
  if (!b.id && !b.name && !b.adapter && !b.type) return false;
  const state = botState(b);
  if (ERROR_STATES.has(state)) return true;
  if (isConsoleBot(b)) return false;
  if (INACTIVE_STATES.has(state)) return false;
  const gateway = rec(b.gateway);
  // 显式健康状态且网关未明确断开：不因 running 字段缺失误报。
  if (HEALTHY_STATES.has(state) && gateway.connected !== false) return false;
  return !b.running || gateway.connected === false;
}

export function botIssues(bots) {
  return (Array.isArray(bots) ? bots : []).filter(isBotIssue);
}

/** 网关展示状态：connected / console / console-fallback / unconfigured / disconnected。 */
export function gatewayState(bot) {
  const b = rec(bot);
  const gateway = rec(b.gateway);
  if (gateway.connected) return 'connected';
  const state = norm(gateway.state) || norm(b.state);
  if (state === 'console-fallback' || gateway.fallback) return 'console-fallback';
  if (state === 'console' || isConsoleBot(b)) return 'console';
  if (state === 'unconfigured' || gateway.configured === false) return 'unconfigured';
  return 'disconnected';
}
