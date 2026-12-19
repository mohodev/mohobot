// moa 品牌单一来源：名称只在这里定义，版本号只来自后端
// GET /api/v1/stats/version（见 stores/shell.ts），前端不写死版本。
export const APP_NAME = 'moa';
export const APP_DASHBOARD_TITLE = 'moa Dashboard';

/** 去掉 v 前缀并 trim；非字符串/空返回 ''。 */
export function normalizeVersion(value: unknown): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value).trim().replace(/^v/i, '');
}

/**
 * 从 /api/v1/stats/version 响应里取版本。
 * 兼容 v1 envelope { status, data: { version, dashboard_version } }
 * 与直接传 data 对象两种形状。
 */
export function versionFromStatsPayload(payload: unknown): {
  version: string;
  dashboardVersion: string;
} {
  const root =
    payload && typeof payload === 'object'
      ? (payload as Record<string, unknown>)
      : {};
  const data =
    root.data && typeof root.data === 'object'
      ? (root.data as Record<string, unknown>)
      : root;
  return {
    version: normalizeVersion(data.version),
    dashboardVersion: normalizeVersion(
      data.dashboard_version ?? data.dashboardVersion,
    ),
  };
}

/** 侧边栏展示用：有版本显示 vX.Y.Z，没有显示空（不编造）。 */
export function formatVersionLabel(version: unknown): string {
  const normalized = normalizeVersion(version);
  return normalized ? `v${normalized}` : '';
}
