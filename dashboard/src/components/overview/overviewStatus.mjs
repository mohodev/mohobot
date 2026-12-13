// Overview health判定（纯函数，单测见 dashboard/tests/overviewStatus.test.mjs）。
//
// Console 模式 bot 没有外部 gateway：gateway.connected=false / 未运行
// 对它不是故障，不计为 issue。判定容错多种状态形状，兼容基线
// （adapter/type/platform='console'）与后续后端可能新增的
// state/status/console 语义字段；字段不存在时退回原判定
// （!running 或 gateway 断开）。
// 显式 error 状态仍计为 issue，console bot 崩了不能被豁免掩盖。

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

/** 是否 console 模式 bot（无外部 gateway）。 */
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

/** 该 bot 是否计为 Overview issue。 */
export function isBotIssue(bot) {
  const b = rec(bot);
  if (!b.id && !b.name && !b.adapter && !b.type) return false;
  const state = botState(b);
  if (ERROR_STATES.has(state)) return true;
  if (isConsoleBot(b)) return false;
  if (INACTIVE_STATES.has(state)) return false;
  const gateway = rec(b.gateway);
  // 显式健康状态且 gateway 未明确断开：不因 running 字段缺失误报。
  if (HEALTHY_STATES.has(state) && gateway.connected !== false) return false;
  return !b.running || gateway.connected === false;
}

export function botIssues(bots) {
  return (Array.isArray(bots) ? bots : []).filter(isBotIssue);
}
