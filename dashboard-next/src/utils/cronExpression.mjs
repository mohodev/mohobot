/**
 * Cron 表达式前端等价实现（Tasks/Cron 表达式 UI）。
 *
 * 语义与后端 src/tasks/cron-schedule.ts 的 nextCronRun 严格一致，
 * tests/p7.test.mjs 锁定接受/拒绝与下次运行时刻：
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
 *
 * 文案全部经调用方传入的 t(key, params) 本地化（key 在
 * more.tasks.cron.* 域）；不传 t 时回退为 key 本身（可见，不空白）。
 */

export class CronExpressionError extends Error {
  constructor(message, fieldIndex = -1) {
    super(message);
    this.name = 'CronExpressionError';
    this.fieldIndex = fieldIndex;
  }
}

const fallbackT = (key, params) =>
  params ? `${key} ${JSON.stringify(params)}` : key;
const tr = (t) => (typeof t === 'function' ? t : fallbackT);

export const CRON_FIELD_DEFS = [
  { key: 'minute', min: 0, max: 59, hint: '0-59' },
  { key: 'hour', min: 0, max: 23, hint: '0-23' },
  { key: 'dayOfMonth', min: 1, max: 31, hint: '1-31' },
  { key: 'month', min: 1, max: 12, hint: '1-12' },
  { key: 'dayOfWeek', min: 0, max: 7, hint: '0-7' },
];

/** 常用预设：全部是后端可接受的 5 字段表达式（测试逐条校验）。 */
export const CRON_PRESETS = [
  { key: 'everyMinute', expression: '* * * * *' },
  { key: 'every5', expression: '*/5 * * * *' },
  { key: 'every15', expression: '*/15 * * * *' },
  { key: 'every30', expression: '*/30 * * * *' },
  { key: 'hourly', expression: '0 * * * *' },
  { key: 'every2Hours', expression: '0 */2 * * *' },
  { key: 'daily9', expression: '0 9 * * *' },
  { key: 'daily0', expression: '0 0 * * *' },
  { key: 'weekday9', expression: '0 9 * * 1-5' },
  { key: 'monday9', expression: '0 9 * * 1' },
  { key: 'monthly1', expression: '0 9 1 * *' },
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

function parseCronField(field, def, fieldIndex, t) {
  const label = t(`more.tasks.cron.field.${def.key}`);
  const out = new Set();
  for (const part of field.split(',')) {
    // 与后端一致：只取前两段，多余的 `/x` 段忽略。
    const [rangePart, stepPart] = part.split('/');
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step < 1) {
      throw new CronExpressionError(
        t('more.tasks.cron.err.step', { label, field }),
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
          ? t('more.tasks.cron.err.nameUnsupported')
          : '';
        throw new CronExpressionError(
          t('more.tasks.cron.err.notNumber', { label, field, hint: def.hint }) + nameHint,
          fieldIndex,
        );
      }
      if (lo < def.min || hi > def.max) {
        throw new CronExpressionError(
          t('more.tasks.cron.err.outOfRange', { label, field, hint: def.hint }),
          fieldIndex,
        );
      }
      if (lo > hi) {
        throw new CronExpressionError(
          t('more.tasks.cron.err.rangeOrder', { label, field, lo, hi }),
          fieldIndex,
        );
      }
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  if (out.size === 0) {
    throw new CronExpressionError(
      t('more.tasks.cron.err.noValues', { label, field }),
      fieldIndex,
    );
  }
  return out;
}

/**
 * 解析表达式。成功返回 { fields, sets, domRestricted, dowRestricted }，
 * 失败抛 CronExpressionError（带 fieldIndex，-1 表示整体问题）。
 */
export function parseCronExpression(expression, t = fallbackT) {
  t = tr(t);
  const text = typeof expression === 'string' ? expression.trim() : '';
  if (!text) {
    throw new CronExpressionError(t('more.tasks.cron.err.empty'));
  }
  const fields = text.split(/\s+/);
  if (fields.length !== 5) {
    throw new CronExpressionError(
      t('more.tasks.cron.err.fieldCount', { count: fields.length }),
    );
  }
  const sets = fields.map((field, i) => parseCronField(field, CRON_FIELD_DEFS[i], i, t));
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

function makeFormatter(timezone, t = fallbackT) {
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
      tr(t)('more.tasks.cron.err.badTimezone', { tz: timezone }),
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
export function nextCronRunMs(expression, timezone, fromMs, t = fallbackT) {
  const parsed = parseCronExpression(expression, t);
  const tz = effectiveCronTimezone(timezone);
  const formatter = makeFormatter(tz, t);
  const [minutes, hours, doms, months, dows] = parsed.sets;
  const sortedMinutes = [...minutes].sort((a, b) => a - b);
  const start = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
  const cap = start + 366 * 24 * 60 * 60_000;
  let cursor = start;
  // 逐分钟兜底时最坏约一年的分钟数；跳跃正常时远小于此。
  for (let guard = 0; cursor <= cap && guard < 600_000; guard += 1) {
    const parts = localParts(formatter, cursor);
    const domOk = doms.has(parts.dom);
    const dowOk = dows.has(parts.dow);
    const dayOk =
      parsed.domRestricted && parsed.dowRestricted ? domOk || dowOk : domOk && dowOk;
    if (!months.has(parts.month) || !dayOk) {
      const midnight = nextLocalMidnightMs(formatter, parts, cursor);
      cursor = midnight !== null && midnight > cursor ? midnight : cursor + 60_000;
      continue;
    }
    if (!hours.has(parts.hour)) {
      const target = cursor + (60 - parts.minute) * 60_000;
      cursor = offsetMs(formatter, target) === offsetMs(formatter, cursor, parts) ? target : cursor + 60_000;
      continue;
    }
    if (!minutes.has(parts.minute)) {
      const nextMinute = sortedMinutes.find((m) => m > parts.minute);
      const delta = nextMinute !== undefined ? nextMinute - parts.minute : 60 - parts.minute + sortedMinutes[0];
      const target = cursor + delta * 60_000;
      cursor = offsetMs(formatter, target) === offsetMs(formatter, cursor, parts) ? target : cursor + 60_000;
      continue;
    }
    return cursor;
  }
  throw new CronExpressionError(tr(cursor)('more.tasks.cron.err.noRunInYear'));
}

/**
 * 接下来 count 次运行时刻。后续 occurrence 超出后端 366 天窗口时
 * 截断并标记 truncated（与后端续排时算不出下一次的行为对应）。
 */
export function nextCronRuns(expression, timezone, fromMs = Date.now(), count = 5, t = fallbackT) {
  const runs = [];
  let from = fromMs;
  let truncated = false;
  for (let i = 0; i < count; i += 1) {
    try {
      const next = nextCronRunMs(expression, timezone, from, t);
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

const WEEKDAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const pad2 = (n) => String(n).padStart(2, '0');

function singleValue(set) {
  return set.size === 1 ? [...set][0] : null;
}

/** 人话描述（常见形态，文案经 t 本地化）；复杂表达式回退到逐字段说明。解析失败返回 ''。 */
export function describeCronExpression(expression, t = fallbackT) {
  t = tr(t);
  let parsed;
  try {
    parsed = parseCronExpression(expression, t);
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
  if (stepMatch && fields[1] === '*' && restDaily) return t('more.tasks.cron.desc.everyMinutes', { n: stepMatch[1] });
  if (fields[0] === '*' && fields[1] === '*' && restDaily) return t('more.tasks.cron.desc.everyMinute');
  const hourStep = /^\*\/(\d+)$/.exec(fields[1]);
  if (minute !== null && hourStep && restDaily) {
    return t('more.tasks.cron.desc.everyHours', { n: hourStep[1], minute });
  }
  if (minute !== null && fields[1] === '*' && restDaily) {
    return t('more.tasks.cron.desc.hourlyAt', { minute });
  }
  if (time && restDaily) return t('more.tasks.cron.desc.daily', { time });
  if (time && fields[2] === '*' && fields[3] === '*' && fields[4] !== '*') {
    const days = [...dows].sort((a, b) => a - b).map((d) => t(`more.tasks.cron.weekday.${WEEKDAY_KEYS[d]}`));
    return t('more.tasks.cron.desc.weekly', { days: days.join(', '), time });
  }
  if (time && fields[3] === '*' && fields[4] === '*' && doms.size > 0 && fields[2] !== '*') {
    const days = [...doms].sort((a, b) => a - b).join(', ');
    return t('more.tasks.cron.desc.monthly', { days, time });
  }
  if (time && fields[4] === '*' && fields[2] !== '*' && fields[3] !== '*') {
    const ms = [...months].sort((a, b) => a - b).join(', ');
    const ds = [...doms].sort((a, b) => a - b).join(', ');
    return t('more.tasks.cron.desc.yearly', { months: ms, days: ds, time });
  }
  const summary = CRON_FIELD_DEFS.map((def, i) => `${t(`more.tasks.cron.field.${def.key}`)} ${fields[i]}`).join(' · ');
  const orNote =
    parsed.domRestricted && parsed.dowRestricted
      ? t('more.tasks.cron.desc.orNote')
      : '';
  return `${summary}${orNote}`;
}

/**
 * 即时校验 + 预览：UI 输入时调用。永不抛错，
 * 返回 { valid, error, fieldIndex, timezone, description, nextRuns, truncated }。
 */
export function validateCronExpression(expression, timezone, fromMs = Date.now(), count = 5, t = fallbackT) {
  t = tr(t);
  const tz = effectiveCronTimezone(timezone);
  try {
    parseCronExpression(expression, t);
    const { runs, truncated } = nextCronRuns(expression, tz, fromMs, count, t);
    return {
      valid: true,
      error: '',
      fieldIndex: -1,
      timezone: tz,
      description: describeCronExpression(expression, t),
      nextRuns: runs,
      truncated,
    };
  } catch (error) {
    return {
      valid: false,
      error: error instanceof Error ? error.message : t('more.tasks.cron.err.invalid'),
      fieldIndex: error instanceof CronExpressionError ? error.fieldIndex : -1,
      timezone: tz,
      description: '',
      nextRuns: [],
      truncated: false,
    };
  }
}

/** 在表达式时区下格式化运行时刻，如「2026-12-14 Mon 09:00」。 */
export function formatCronRun(ms, timezone, locale = 'zh-CN') {
  const tz = effectiveCronTimezone(timezone);
  try {
    const parts = {};
    const formatter = new Intl.DateTimeFormat(locale, {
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

/** 相对时间粗描（文案经 t 本地化）。 */
export function formatCronRunRelative(ms, nowMs = Date.now(), t = fallbackT) {
  t = tr(t);
  const diffMin = Math.round((ms - nowMs) / 60_000);
  if (diffMin <= 0) return t('more.tasks.cron.relative.soon');
  if (diffMin < 60) return t('more.tasks.cron.relative.minutes', { n: diffMin });
  const diffHour = Math.round(diffMin / 60);
  if (diffHour < 48) return t('more.tasks.cron.relative.hours', { n: diffHour });
  return t('more.tasks.cron.relative.days', { n: Math.round(diffHour / 24) });
}
