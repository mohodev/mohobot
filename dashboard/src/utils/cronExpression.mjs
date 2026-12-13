/**
 * Cron 表达式前端等价实现（Tasks/Cron 表达式 UI）。
 *
 * 语义与后端 src/tasks/cron-schedule.ts 的 nextCronRun 严格一致，
 * dashboard/tests/cronExpression.test.mjs 会把后端 TS 转译后与本模块
 * 在同一语料上逐条对照（接受/拒绝与下次运行时刻都必须相同）：
 * - 恰好 5 个字段：分钟 小时 日期 月份 星期；仅数字、*、-、/、,
 *   （不支持 JAN/MON 名称、@daily、?、L、#，与后端一样拒绝）。
 * - 星期 0 与 7 都是周日；日期与星期同时限定时为 OR 语义
 *   （任一满足即触发，标准 cron 语义）；星号斜杠 1 也算「限定」。
 * - 下次运行从下一分钟边界起算，366 天内无 occurrence 即报错
 *   （如 2 月 30 日、距下个闰日超过一年的 2 月 29 日）。
 * - 时区走 IANA 名称（Intl）；空时区按后端 API 层默认 UTC
 *   （create/update 里 `str(timezone) || 'UTC'`）。
 * 字段解析刻意复刻后端 parseCronField 的算法（包括 `5/2` 只取 5、
 * 多余 `/` 段忽略等边角行为），只把错误信息细化到字段与原因，
 * 不改变接受/拒绝集合。
 */

export class CronExpressionError extends Error {
  constructor(message, fieldIndex = -1) {
    super(message);
    this.name = 'CronExpressionError';
    this.fieldIndex = fieldIndex;
  }
}

export const CRON_FIELD_DEFS = [
  { key: 'minute', label: '分钟', min: 0, max: 59, hint: '0-59' },
  { key: 'hour', label: '小时', min: 0, max: 23, hint: '0-23' },
  { key: 'dayOfMonth', label: '日期', min: 1, max: 31, hint: '1-31' },
  { key: 'month', label: '月份', min: 1, max: 12, hint: '1-12' },
  { key: 'dayOfWeek', label: '星期', min: 0, max: 7, hint: '0-7（0/7=周日）' },
];

/** 常用预设：全部是后端可接受的 5 字段表达式（测试逐条校验）。 */
export const CRON_PRESETS = [
  { label: '每分钟', expression: '* * * * *' },
  { label: '每 5 分钟', expression: '*/5 * * * *' },
  { label: '每 15 分钟', expression: '*/15 * * * *' },
  { label: '每 30 分钟', expression: '*/30 * * * *' },
  { label: '每小时', expression: '0 * * * *' },
  { label: '每 2 小时', expression: '0 */2 * * *' },
  { label: '每天 09:00', expression: '0 9 * * *' },
  { label: '每天 00:00', expression: '0 0 * * *' },
  { label: '工作日 09:00', expression: '0 9 * * 1-5' },
  { label: '每周一 09:00', expression: '0 9 * * 1' },
  { label: '每月 1 日 09:00', expression: '0 9 1 * *' },
];

/** UI 时区下拉的常用项；仍可手输任意 IANA 名称。 */
export const CRON_TIMEZONES = [
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Singapore',
  'UTC',
  'Europe/London',
  'Europe/Berlin',
  'America/New_York',
  'America/Chicago',
  'America/Los_Angeles',
  'Australia/Sydney',
];

function parseCronField(field, def, fieldIndex) {
  const out = new Set();
  for (const part of field.split(',')) {
    // 与后端一致：只取前两段，多余的 `/x` 段忽略。
    const [rangePart, stepPart] = part.split('/');
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step < 1) {
      throw new CronExpressionError(
        `${def.label}字段「${field}」步长无效：步长必须是 ≥1 的整数（如 */5）`,
        fieldIndex,
      );
    }
    let lo = def.min;
    let hi = def.max;
    if (rangePart !== '*') {
      const range = (rangePart ?? '').split('-');
      lo = Number(range[0]);
      hi = range.length > 1 ? Number(range[1]) : lo;
      if (!Number.isInteger(lo) || !Number.isInteger(hi)) {
        const nameHint = /[A-Za-z@?#]/.test(field)
          ? '；不支持 JAN/MON 等名称、@daily、?、L、#，请用数字'
          : '';
        throw new CronExpressionError(
          `${def.label}字段「${field}」不是有效数字（可用 ${def.hint}，支持 *、-、/、,）${nameHint}`,
          fieldIndex,
        );
      }
      if (lo < def.min || hi > def.max) {
        throw new CronExpressionError(
          `${def.label}字段「${field}」超出范围：${def.label}只能是 ${def.hint}`,
          fieldIndex,
        );
      }
      if (lo > hi) {
        throw new CronExpressionError(
          `${def.label}字段「${field}」范围起始大于结束（${lo} > ${hi}）`,
          fieldIndex,
        );
      }
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  if (out.size === 0) {
    throw new CronExpressionError(`${def.label}字段「${field}」没有可取的值`, fieldIndex);
  }
  return out;
}

/**
 * 解析表达式。成功返回 { fields, sets, domRestricted, dowRestricted }，
 * 失败抛 CronExpressionError（带 fieldIndex，-1 表示整体问题）。
 */
export function parseCronExpression(expression) {
  const text = typeof expression === 'string' ? expression.trim() : '';
  if (!text) {
    throw new CronExpressionError('请输入 cron 表达式（5 个字段：分钟 小时 日期 月份 星期）');
  }
  const fields = text.split(/\s+/);
  if (fields.length !== 5) {
    throw new CronExpressionError(
      `cron 表达式需要 5 个字段（分钟 小时 日期 月份 星期），当前 ${fields.length} 个`,
    );
  }
  const sets = fields.map((field, i) => parseCronField(field, CRON_FIELD_DEFS[i], i));
  // 星期 7 与 0 同为周日（后端同样归一）。
  sets[4] = new Set([...sets[4]].map((d) => (d === 7 ? 0 : d)));
  return {
    fields,
    sets,
    domRestricted: fields[2] !== '*',
    dowRestricted: fields[4] !== '*',
  };
}

/** 空时区按后端 API 默认 UTC；返回实际生效的时区名。 */
export function effectiveCronTimezone(timezone) {
  const tz = typeof timezone === 'string' ? timezone.trim() : '';
  return tz || 'UTC';
}

function makeFormatter(timezone) {
  if (timezone === 'UTC') return null;
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
    });
  } catch {
    throw new CronExpressionError(
      `时区「${timezone}」无效：请使用 IANA 时区名（如 Asia/Shanghai）或 UTC`,
    );
  }
}

const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function localParts(formatter, t) {
  if (!formatter) {
    const d = new Date(t);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      dom: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      dow: d.getUTCDay(),
    };
  }
  const parts = {};
  for (const part of formatter.formatToParts(new Date(t))) parts[part.type] = part.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    dom: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    dow: WEEKDAYS[parts.weekday] ?? -1,
  };
}

/** 该时刻的 UTC 偏移（本地墙钟 - UTC），分钟对齐。 */
function offsetMs(formatter, t, parts = localParts(formatter, t)) {
  return (
    Date.UTC(parts.year, parts.month - 1, parts.dom, parts.hour, parts.minute) -
    Math.floor(t / 60_000) * 60_000
  );
}

/**
 * 下一个本地午夜的绝对时刻（已校验墙钟确为次日 00:00）。
 * 午夜不存在（跳日/午夜跳变）时返回 null，调用方退回逐分钟步进。
 */
function nextLocalMidnightMs(formatter, parts, t) {
  const target = new Date(Date.UTC(parts.year, parts.month - 1, parts.dom + 1));
  const ty = target.getUTCFullYear();
  const tm = target.getUTCMonth() + 1;
  const td = target.getUTCDate();
  const localAsUtc = Date.UTC(ty, tm - 1, td);
  if (!formatter) return localAsUtc;
  const offsets = new Set([
    offsetMs(formatter, t, parts),
    offsetMs(formatter, localAsUtc - 86_400_000),
    offsetMs(formatter, localAsUtc),
    offsetMs(formatter, localAsUtc + 86_400_000),
  ]);
  let best = null;
  for (const offset of offsets) {
    const candidate = localAsUtc - offset;
    const p = localParts(formatter, candidate);
    if (p.year === ty && p.month === tm && p.dom === td && p.hour === 0 && p.minute === 0) {
      if (best === null || candidate < best) best = candidate;
    }
  }
  return best;
}

/**
 * 下一次运行时刻（ms）。与后端 nextCronRun 同语义；实现上用
 * 日/时/分跳跃代替后端逐分钟扫描（跳跃跨越时区跳变时退回逐分钟，
 * 保证不跳过任何匹配分钟），结果由对照测试锁定一致。
 */
export function nextCronRunMs(expression, timezone, fromMs) {
  const parsed = parseCronExpression(expression);
  const tz = effectiveCronTimezone(timezone);
  const formatter = makeFormatter(tz);
  const [minutes, hours, doms, months, dows] = parsed.sets;
  const sortedMinutes = [...minutes].sort((a, b) => a - b);
  const start = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
  const cap = start + 366 * 24 * 60 * 60_000;
  let t = start;
  // 逐分钟兜底时最坏约一年的分钟数；跳跃正常时远小于此。
  for (let guard = 0; t <= cap && guard < 600_000; guard += 1) {
    const parts = localParts(formatter, t);
    const domOk = doms.has(parts.dom);
    const dowOk = dows.has(parts.dow);
    const dayOk =
      parsed.domRestricted && parsed.dowRestricted ? domOk || dowOk : domOk && dowOk;
    if (!months.has(parts.month) || !dayOk) {
      const midnight = nextLocalMidnightMs(formatter, parts, t);
      t = midnight !== null && midnight > t ? midnight : t + 60_000;
      continue;
    }
    if (!hours.has(parts.hour)) {
      const target = t + (60 - parts.minute) * 60_000;
      t = offsetMs(formatter, target) === offsetMs(formatter, t, parts) ? target : t + 60_000;
      continue;
    }
    if (!minutes.has(parts.minute)) {
      const nextMinute = sortedMinutes.find((m) => m > parts.minute);
      const delta = nextMinute !== undefined ? nextMinute - parts.minute : 60 - parts.minute + sortedMinutes[0];
      const target = t + delta * 60_000;
      t = offsetMs(formatter, target) === offsetMs(formatter, t, parts) ? target : t + 60_000;
      continue;
    }
    return t;
  }
  throw new CronExpressionError('该表达式在未来一年内没有运行时刻（请检查日期/月份组合，如 2 月 30 日）');
}

/**
 * 接下来 count 次运行时刻。后续 occurrence 超出后端 366 天窗口时
 * 截断并标记 truncated（与后端续排时算不出下一次的行为对应）。
 */
export function nextCronRuns(expression, timezone, fromMs = Date.now(), count = 5) {
  const runs = [];
  let from = fromMs;
  let truncated = false;
  for (let i = 0; i < count; i += 1) {
    try {
      const next = nextCronRunMs(expression, timezone, from);
      runs.push(next);
      from = next;
    } catch (error) {
      if (runs.length === 0) throw error;
      truncated = true;
      break;
    }
  }
  return { runs, truncated };
}

const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const pad2 = (n) => String(n).padStart(2, '0');

function singleValue(set) {
  return set.size === 1 ? [...set][0] : null;
}

/** 人话描述（常见形态）；复杂表达式回退到逐字段说明。解析失败返回 ''。 */
export function describeCronExpression(expression) {
  let parsed;
  try {
    parsed = parseCronExpression(expression);
  } catch {
    return '';
  }
  const { fields, sets } = parsed;
  const [minutes, hours, doms, months, dows] = sets;
  const minute = singleValue(minutes);
  const hour = singleValue(hours);
  const restDaily = fields[2] === '*' && fields[3] === '*' && fields[4] === '*';
  const time = minute !== null && hour !== null ? `${pad2(hour)}:${pad2(minute)}` : null;

  const stepMatch = /^\*\/(\d+)$/.exec(fields[0]);
  if (stepMatch && fields[1] === '*' && restDaily) return `每 ${stepMatch[1]} 分钟运行一次`;
  if (fields[0] === '*' && fields[1] === '*' && restDaily) return '每分钟运行一次';
  const hourStep = /^\*\/(\d+)$/.exec(fields[1]);
  if (minute !== null && hourStep && restDaily) {
    return `每 ${hourStep[1]} 小时运行一次（在第 ${minute} 分钟）`;
  }
  if (minute !== null && fields[1] === '*' && restDaily) {
    return `每小时的第 ${minute} 分钟运行`;
  }
  if (time && restDaily) return `每天 ${time} 运行`;
  if (time && fields[2] === '*' && fields[3] === '*' && fields[4] !== '*') {
    const days = [...dows].sort((a, b) => a - b).map((d) => WEEKDAY_LABELS[d]);
    return `每${days.join('、')} ${time} 运行`;
  }
  if (time && fields[3] === '*' && fields[4] === '*' && doms.size > 0 && fields[2] !== '*') {
    const days = [...doms].sort((a, b) => a - b).join('、');
    return `每月 ${days} 日 ${time} 运行`;
  }
  if (time && fields[4] === '*' && fields[2] !== '*' && fields[3] !== '*') {
    const ms = [...months].sort((a, b) => a - b).join('、');
    const ds = [...doms].sort((a, b) => a - b).join('、');
    return `每年 ${ms} 月 ${ds} 日 ${time} 运行`;
  }
  const summary = CRON_FIELD_DEFS.map((def, i) => `${def.label} ${fields[i]}`).join(' · ');
  const orNote =
    parsed.domRestricted && parsed.dowRestricted
      ? '（日期与星期任一满足即触发）'
      : '';
  return `${summary}${orNote}`;
}

/**
 * 即时校验 + 预览：UI 输入时调用。永不抛错，
 * 返回 { valid, error, fieldIndex, timezone, description, nextRuns, truncated }。
 */
export function validateCronExpression(expression, timezone, fromMs = Date.now(), count = 5) {
  const tz = effectiveCronTimezone(timezone);
  try {
    parseCronExpression(expression);
    const { runs, truncated } = nextCronRuns(expression, tz, fromMs, count);
    return {
      valid: true,
      error: '',
      fieldIndex: -1,
      timezone: tz,
      description: describeCronExpression(expression),
      nextRuns: runs,
      truncated,
    };
  } catch (error) {
    return {
      valid: false,
      error: error instanceof Error ? error.message : 'cron 表达式无效',
      fieldIndex: error instanceof CronExpressionError ? error.fieldIndex : -1,
      timezone: tz,
      description: '',
      nextRuns: [],
      truncated: false,
    };
  }
}

/** 在表达式时区下格式化运行时刻，如「2026-12-14 周一 09:00」。 */
export function formatCronRun(ms, timezone) {
  const tz = effectiveCronTimezone(timezone);
  try {
    const parts = {};
    const formatter = new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
    });
    for (const part of formatter.formatToParts(new Date(ms))) parts[part.type] = part.value;
    return `${parts.year}-${parts.month}-${parts.day} ${parts.weekday} ${parts.hour}:${parts.minute}`;
  } catch {
    return new Date(ms).toLocaleString();
  }
}

/** 相对时间粗描，如「约 5 分钟后」「约 3 天后」。 */
export function formatCronRunRelative(ms, nowMs = Date.now()) {
  const diffMin = Math.round((ms - nowMs) / 60_000);
  if (diffMin <= 0) return '即将运行';
  if (diffMin < 60) return `约 ${diffMin} 分钟后`;
  const diffHour = Math.round(diffMin / 60);
  if (diffHour < 48) return `约 ${diffHour} 小时后`;
  return `约 ${Math.round(diffHour / 24)} 天后`;
}
