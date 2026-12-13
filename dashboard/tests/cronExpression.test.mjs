import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import {
  CRON_PRESETS,
  describeCronExpression,
  formatCronRun,
  formatCronRunRelative,
  nextCronRunMs,
  nextCronRuns,
  validateCronExpression,
} from '../src/utils/cronExpression.mjs';

const dashboardRoot = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => readFileSync(join(dashboardRoot, rel), 'utf8');

/**
 * 后端真值：把 src/tasks/cron-schedule.ts 转译后直接调用 nextCronRun，
 * 前端等价实现必须在同一语料上接受/拒绝一致、下次时刻一致。
 * （时区传显式值；空时区前端按 API 层默认 UTC，单独断言。）
 */
async function loadBackendNextCronRun() {
  const source = readFileSync(
    join(dashboardRoot, '..', 'src', 'tasks', 'cron-schedule.ts'),
    'utf8',
  );
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  const mod = await import(
    `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
  );
  return mod.nextCronRun;
}

function outcome(fn) {
  try {
    return { ok: true, value: fn() };
  } catch {
    return { ok: false, value: null };
  }
}

const VALID_EXPRESSIONS = [
  '* * * * *',
  '*/5 * * * *',
  '0 9 * * 1-5',
  '0 0 * * 0',
  '0 0 * * 7',
  '30 4 1,15 * *',
  '0 0 29 2 *',
  '0 0 31 12 *',
  '0 0 1 1 *',
  '5/2 * * * *',
  '*/5/2 * * * *',
  '-5 * * * *',
  '0x10 * * * *',
  ',5 * * * *',
  '0 0 * * 5-7',
  '15 14 1 * *',
  '23 0-20/2 * * *',
  '0 0,12 * * *',
  '0 0 1 */2 *',
  '0 9 * * 1,3,5',
  '0 0 15 * 5',
  '0 0 */1 * 1',
  '45 23 * * 6',
  '0 2 * * *',
  '30 1 * * *',
  '  0   9  *  *  *  ',
];

const INVALID_EXPRESSIONS = [
  '',
  '* * * *',
  '* * * * * *',
  '60 * * * *',
  '* 24 * * *',
  '* * 0 * *',
  '* * 32 * *',
  '* * * 13 *',
  '* * * * 8',
  '*/0 * * * *',
  '5-2 * * * *',
  'a b c d e',
  '0 9 * * MON',
  '@daily',
  '0 9 * JAN *',
  '*/x * * * *',
  '1- * * * *',
  '0 0 30 2 *',
  '0 0 31 4 *',
  '0 9 * * 1#2',
];

test('frontend next-run matches backend cron-schedule on the shared corpus', async () => {
  const backend = await loadBackendNextCronRun();
  const froms = [Date.UTC(2026, 11, 13, 1, 23, 45), Date.UTC(2027, 5, 30, 23, 59, 30)];
  // 后端逐分钟扫描在无 occurrence 时要扫满一年（Intl 时区约 1s/条），
  // 故无效表达式只对 UTC、上海时区只取第一个起点，避免拖慢整套测试。
  const cases = [
    ...VALID_EXPRESSIONS.flatMap((expression) => [
      ...froms.map((from) => [expression, 'UTC', from]),
      [expression, 'Asia/Shanghai', froms[0]],
    ]),
    ...INVALID_EXPRESSIONS.map((expression) => [expression, 'UTC', froms[0]]),
  ];
  for (const [expression, timezone, from] of cases) {
    const expected = outcome(() => backend(expression, timezone, from));
    const actual = outcome(() => nextCronRunMs(expression, timezone, from));
    assert.deepEqual(
      actual,
      expected,
      `${expression} @ ${timezone} from ${new Date(from).toISOString()}`,
    );
  }
});

test('frontend next-run matches backend across DST transitions', async () => {
  const backend = await loadBackendNextCronRun();
  const expressions = ['0 2 * * *', '30 1 * * *', '0 0 * * *', '*/30 * * * *', '15 3 * * *', '0 3 * * *', '30 2 * * *'];
  const cases = [
    // America/New_York 春季跳变（2:00 -> 3:00）与秋季回拨（1:xx 重复）
    ['America/New_York', Date.UTC(2026, 2, 8, 6, 30)],
    ['America/New_York', Date.UTC(2026, 10, 1, 5, 30)],
    ['America/New_York', Date.UTC(2026, 10, 1, 6, 30)],
    // Australia/Lord_Howe 半小时 DST（2:00 -> 2:30）
    ['Australia/Lord_Howe', Date.UTC(2026, 9, 3, 15, 15)],
    ['Australia/Lord_Howe', Date.UTC(2026, 3, 4, 14, 45)],
    // Pacific/Chatham 45 分钟偏移
    ['Pacific/Chatham', Date.UTC(2026, 8, 26, 13, 30)],
    // America/Santiago 午夜跳变
    ['America/Santiago', Date.UTC(2026, 8, 6, 3, 30)],
    ['America/Santiago', Date.UTC(2026, 3, 5, 2, 30)],
    ['Europe/Berlin', Date.UTC(2026, 2, 29, 0, 30)],
    ['Europe/Berlin', Date.UTC(2026, 9, 25, 0, 30)],
    ['Pacific/Apia', Date.UTC(2026, 8, 26, 12, 30)],
  ];
  for (const expression of expressions) {
    for (const [timezone, from] of cases) {
      const expected = outcome(() => backend(expression, timezone, from));
      const actual = outcome(() => nextCronRunMs(expression, timezone, from));
      assert.deepEqual(
        actual,
        expected,
        `${expression} @ ${timezone} from ${new Date(from).toISOString()}`,
      );
    }
  }
});

test('invalid timezone is rejected like the backend; empty means UTC (API default)', () => {
  const bad = validateCronExpression('0 9 * * *', 'Mars/Olympus');
  assert.equal(bad.valid, false);
  assert.match(bad.error, /时区.*无效/);
  const from = Date.UTC(2026, 11, 13, 0, 0);
  assert.equal(nextCronRunMs('0 9 * * *', '', from), Date.UTC(2026, 11, 13, 9, 0));
  assert.equal(validateCronExpression('0 9 * * *', '').timezone, 'UTC');
});

test('validation errors name the offending field', () => {
  const cases = [
    ['60 * * * *', 0, /分钟字段.*超出范围/],
    ['* 24 * * *', 1, /小时字段.*超出范围/],
    ['* * 0 * *', 2, /日期字段.*超出范围/],
    ['* * * 13 *', 3, /月份字段.*超出范围/],
    ['* * * * 8', 4, /星期字段.*超出范围/],
    ['*/0 * * * *', 0, /步长无效/],
    ['5-2 * * * *', 0, /范围起始大于结束/],
    ['0 9 * * MON', 4, /不支持 JAN\/MON/],
    ['0 9 * *', -1, /需要 5 个字段/],
    ['', -1, /请输入 cron 表达式/],
    ['0 0 30 2 *', -1, /未来一年内没有运行时刻/],
  ];
  for (const [expression, fieldIndex, pattern] of cases) {
    const result = validateCronExpression(expression, 'UTC', Date.UTC(2026, 11, 13));
    assert.equal(result.valid, false, expression);
    assert.equal(result.fieldIndex, fieldIndex, expression);
    assert.match(result.error, pattern, expression);
    assert.deepEqual(result.nextRuns, []);
  }
});

test('next runs preview: chaining, timezone and truncation', () => {
  const from = Date.UTC(2026, 11, 13, 0, 0); // 2026-12-13 08:00 Asia/Shanghai
  const daily = validateCronExpression('0 9 * * *', 'Asia/Shanghai', from);
  assert.equal(daily.valid, true);
  assert.equal(daily.description, '每天 09:00 运行');
  assert.deepEqual(
    daily.nextRuns,
    [13, 14, 15, 16, 17].map((d) => Date.UTC(2026, 11, d, 1, 0)),
  );
  assert.equal(daily.truncated, false);

  // 闰日：第一次在一年窗口内，第二次超出窗口被截断（与后端续排一致）
  const leap = nextCronRuns('0 0 29 2 *', 'UTC', Date.UTC(2027, 2, 1), 5);
  assert.deepEqual(leap.runs, [Date.UTC(2028, 1, 29)]);
  assert.equal(leap.truncated, true);

  // 日期与星期 OR 语义：每月 15 日或每周五
  const orRuns = nextCronRuns('0 0 15 * 5', 'UTC', Date.UTC(2026, 11, 13), 3).runs;
  for (const run of orRuns) {
    const d = new Date(run);
    assert.ok(d.getUTCDate() === 15 || d.getUTCDay() === 5, d.toISOString());
  }
});

test('presets are all backend-valid and describable', () => {
  assert.ok(CRON_PRESETS.length >= 8);
  for (const preset of CRON_PRESETS) {
    const result = validateCronExpression(preset.expression, 'Asia/Shanghai', Date.UTC(2026, 11, 13));
    assert.equal(result.valid, true, `${preset.label} ${preset.expression}: ${result.error}`);
    assert.equal(result.nextRuns.length, 5, preset.label);
    assert.notEqual(describeCronExpression(preset.expression), '', preset.label);
  }
  assert.equal(describeCronExpression('*/15 * * * *'), '每 15 分钟运行一次');
  assert.equal(describeCronExpression('0 9 * * 1-5'), '每周一、周二、周三、周四、周五 09:00 运行');
  assert.equal(describeCronExpression('0 9 1 * *'), '每月 1 日 09:00 运行');
  assert.equal(describeCronExpression('not a cron'), '');
});

test('run formatting uses the expression timezone', () => {
  const ms = Date.UTC(2026, 11, 14, 1, 0); // Asia/Shanghai 2026-12-14 09:00 周一
  assert.equal(formatCronRun(ms, 'Asia/Shanghai'), '2026-12-14 周一 09:00');
  assert.equal(formatCronRunRelative(ms, ms - 5 * 60_000), '约 5 分钟后');
  assert.equal(formatCronRunRelative(ms, ms - 3 * 86_400_000), '约 3 天后');
});

test('Tasks page wires the cron expression UI to the backend fields', () => {
  const page = read('src/views/moho/TasksPage.vue');
  assert.match(page, /CronExpressionField/);
  assert.match(page, /value="cron">Cron 定时/);
  assert.match(page, /cron_expression:/);
  assert.match(page, /timezone:/);
  assert.match(page, /run_once:/);
  assert.match(page, /cronJobsList/);
  assert.match(page, /cronJobCreate/);
  assert.match(page, /cronJobUpdate/);
  assert.match(page, /cronJobDelete/);
  assert.match(page, /cronJobRun/);
  // 保存前用同一校验拦截无效表达式
  assert.match(page, /validateCronExpression/);
  assert.match(page, /cronValidation\.value\.valid/);

  const field = read('src/components/moho/CronExpressionField.vue');
  assert.match(field, /CRON_PRESETS/);
  assert.match(field, /validateCronExpression/);
  assert.match(field, /下次运行/);
  assert.match(field, /update:timezone/);

  const api = read('src/api/moho-v1.ts');
  assert.match(api, /cronJobsList:[\s\S]*?type: 'cron'/);
  assert.match(api, /cronJobUpdate:[\s\S]*?\/api\/v1\/cron\/jobs\//);

  const routes = read('src/router/MainRoutes.ts');
  assert.match(routes, /path: '\/cron',\s*\n\s*redirect: \{ path: '\/tasks', query: \{ tab: 'cron' \} \}/);
});
