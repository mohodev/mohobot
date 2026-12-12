import axios, {
  type AxiosError,
  type AxiosInstance,
  type InternalAxiosRequestConfig,
} from 'axios';

const AUTH_HEADER = 'Authorization';
const LOCALE_HEADER = 'Accept-Language';
export const CONFIRMATION_HEADER = 'x-admin-confirmation';

let configured = false;
let originalFetch: typeof window.fetch | null = null;

export const httpClient = axios;
export const apiV1Client = axios.create({ baseURL: '/api/v1' });

// MohoBot: session token lives in sessionStorage under 'moho-admin-session',
// matching the previous React dashboard (see dashboard/src/lib/api.ts there).
// It is session-scoped on purpose: closing the tab logs the admin out.
export const MOHO_SESSION_KEY = 'moho-admin-session';
export const MOHO_SESSION_USER_KEY = 'moho-admin-user';

/** Current MohoBot session token, or null when logged out / storage unavailable. */
export function getSessionToken(): string | null {
  try {
    return sessionStorage.getItem(MOHO_SESSION_KEY);
  } catch {
    return null;
  }
}

/** Current signed-in username, or null outside an authenticated session. */
export function getSessionUsername(): string | null {
  try {
    return sessionStorage.getItem(MOHO_SESSION_USER_KEY);
  } catch {
    return null;
  }
}

function getLocale(): string | null {
  return localStorage.getItem('astrbot-locale');
}

function setAxiosHeader(
  headers: InternalAxiosRequestConfig['headers'],
  key: string,
  value: string,
) {
  if (typeof headers.set === 'function') {
    headers.set(key, value);
    return;
  }
  headers[key] = value;
}

function getAxiosHeader(
  headers: InternalAxiosRequestConfig['headers'] | undefined,
  key: string,
): string | undefined {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') {
    const value = headers.get(key);
    return typeof value === 'string' ? value : undefined;
  }
  const record = headers as Record<string, unknown>;
  const value = record[key] ?? record[key.toLowerCase()];
  return typeof value === 'string' ? value : undefined;
}

/** Same-origin pathname for an axios config, or '' for cross-origin/invalid. */
function resolveRequestPath(config: {
  url?: string;
  baseURL?: string;
}): string {
  try {
    const url = config.url || '';
    const baseURL = config.baseURL;
    const resolvedUrl =
      url && baseURL && !/^([a-z][a-z\d+\-.]*:)?\/\//i.test(url)
        ? `${baseURL.replace(/\/+$/, '')}/${url.replace(/^\/+/, '')}`
        : url;
    const requestUrl = new URL(resolvedUrl || '/', window.location.origin);
    return requestUrl.origin === window.location.origin
      ? requestUrl.pathname
      : '';
  } catch {
    return '';
  }
}

function attachAxiosHeaders(config: InternalAxiosRequestConfig) {
  // Dashboard credentials must not be attached to third-party requests.
  try {
    const requestUrl = new URL(axios.getUri(config), window.location.href);
    if (requestUrl.origin !== window.location.origin) return config;
  } catch {
    return config;
  }

  const token = getSessionToken();
  if (token && !getAxiosHeader(config.headers, AUTH_HEADER)) {
    setAxiosHeader(config.headers, AUTH_HEADER, `Bearer ${token}`);
  }

  const locale = getLocale();
  if (locale) {
    setAxiosHeader(config.headers, LOCALE_HEADER, locale);
  }

  return config;
}

// ---------------------------------------------------------------------------
// MohoBot confirmation nonce 自动补齐（仅 /api/v1 写请求）
//
// 服务端对 confirmation 路由要求 x-admin-confirmation nonce（绑定
// principal + permission + action + payload，一次性），AstrBot 页面
// 不带这个头，保存会 409。旧 /api 写操作有 moho.ts confirmed() 的
// 输入“确认”人工流程，绝不能被这里自动绕过，所以只处理 /api/v1。
//
// 策略：
// 1. 首次命中 409 confirmation 错误时，POST /api/confirmations 拿
//    nonce（形状同 moho.ts issueConfirmation），带头重试一次，并
//    记住该 method+path 需要 confirmation；
// 2. 之后同路由写请求在发出前预先拿 nonce 首发，避免无谓 409；
// 3. 预拿失败不阻断请求，仍可走 409 重试兜底；重试再失败则把
//    错误原样抛给页面，不无限循环、不关闭 confirmation。
// ---------------------------------------------------------------------------

type ConfirmationConfig = InternalAxiosRequestConfig & {
  __mohoConfirmationRetried?: boolean;
  __mohoSkipConfirmation?: boolean;
};

const confirmationRequiredRoutes = new Set<string>();

function confirmationRouteKey(method: string, path: string): string {
  return `${method.toUpperCase()} ${path}`;
}

/**
 * 可绑定 nonce 的请求体：服务端 payload 是解析后的 JSON object。
 * FormData/二进制无法按 object 绑定，返回 null 表示不自动补 nonce
 * （这类路由若要求 confirmation，页面会看到原始 409）。
 */
function confirmationBody(
  config: InternalAxiosRequestConfig,
): Record<string, unknown> | null {
  const data: unknown = config.data;
  if (data === undefined || data === null || data === '') return {};
  if (typeof data === 'string') {
    try {
      const parsed: unknown = JSON.parse(data);
      return parsed !== null &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (typeof data === 'object' && !Array.isArray(data)) {
    if (typeof FormData !== 'undefined' && data instanceof FormData) {
      return null;
    }
    if (data instanceof Blob || data instanceof ArrayBuffer) return null;
    return data as Record<string, unknown>;
  }
  return null;
}

function v1WriteTarget(
  config: InternalAxiosRequestConfig,
): { method: string; path: string; body: Record<string, unknown> } | null {
  const method = (config.method || 'get').toUpperCase();
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return null;
  const path = resolveRequestPath(config);
  if (!path.startsWith('/api/v1/')) return null;
  // 凭据类操作不自动确认：login/setup/logout/account 均非
  // confirmation 路由，account 靠当前密码校验。
  if (path.startsWith('/api/v1/auth/')) return null;
  const body = confirmationBody(config);
  if (body === null) return null;
  return { method, path, body };
}

async function issueConfirmationNonce(
  method: string,
  path: string,
  body: Record<string, unknown>,
): Promise<string> {
  // 发行端点在旧 /api 下，必须走无 baseURL 的 httpClient，
  // 否则 apiV1Client 会拼成 /api/v1/api/confirmations。
  const res = await httpClient.post(
    '/api/confirmations',
    { method, path, body },
    { __mohoSkipConfirmation: true } as Record<string, unknown>,
  );
  const data = (res.data ?? {}) as Record<string, unknown>;
  const confirmation = data.confirmation as
    | Record<string, unknown>
    | undefined;
  const nonce = confirmation?.nonce ?? data.nonce;
  if (typeof nonce !== 'string' || !nonce) {
    throw new Error('确认服务没有返回 nonce');
  }
  return nonce;
}

async function attachConfirmationNonce(
  config: InternalAxiosRequestConfig,
): Promise<InternalAxiosRequestConfig> {
  const flagged = config as ConfirmationConfig;
  if (flagged.__mohoSkipConfirmation || flagged.__mohoConfirmationRetried) {
    return config;
  }
  const target = v1WriteTarget(config);
  if (!target) return config;
  if (getAxiosHeader(config.headers, CONFIRMATION_HEADER)) return config;
  if (
    !confirmationRequiredRoutes.has(
      confirmationRouteKey(target.method, target.path),
    )
  ) {
    return config;
  }
  try {
    const nonce = await issueConfirmationNonce(
      target.method,
      target.path,
      target.body,
    );
    setAxiosHeader(config.headers, CONFIRMATION_HEADER, nonce);
  } catch {
    // 预拿失败（权限/网络）不阻断：请求照常发出，409 时再重试兜底。
  }
  return config;
}

/** 409 且错误信息指向 confirmation（兼容旧 {error} 与 v1 envelope {message}）。 */
export function isConfirmationRequiredError(error: unknown): boolean {
  const axiosError = error as AxiosError;
  if (axiosError.response?.status !== 409) return false;
  const data = axiosError.response.data as
    | { error?: string; message?: string; code?: string }
    | string
    | undefined;
  const text =
    typeof data === 'string'
      ? data
      : [data?.error, data?.message, data?.code].filter(Boolean).join(' ');
  return /confirmation/i.test(text);
}

function retryWithConfirmationNonce(
  instance: AxiosInstance,
  error: AxiosError,
): Promise<unknown> {
  const config = error.config as ConfirmationConfig | undefined;
  if (
    !config ||
    config.__mohoSkipConfirmation ||
    config.__mohoConfirmationRetried ||
    !isConfirmationRequiredError(error)
  ) {
    return Promise.reject(error);
  }
  const target = v1WriteTarget(config);
  if (!target) return Promise.reject(error);
  confirmationRequiredRoutes.add(
    confirmationRouteKey(target.method, target.path),
  );
  return issueConfirmationNonce(target.method, target.path, target.body)
    .then((nonce) => {
      config.__mohoConfirmationRetried = true;
      setAxiosHeader(config.headers, CONFIRMATION_HEADER, nonce);
      return instance.request(config);
    })
    .catch(() => Promise.reject(error));
}

function normalizeAxiosError(error: AxiosError) {
  if (error.response?.status === 401) {
    const requestPath = error.config ? resolveRequestPath(error.config) : '';

    const isAuthChallenge = [
      // MohoBot pre-auth endpoints (legacy + v1).
      '/api/auth/login',
      '/api/auth/session',
      '/api/auth/bootstrap/session',
      '/api/setup/status',
      '/api/setup/init',
      '/api/v1/auth/login',
      '/api/v1/auth/setup',
      '/api/v1/auth/setup-status',
    ].includes(requestPath);

    if (requestPath.startsWith('/api/') && !isAuthChallenge) {
      // Clear the MohoBot session; also drop any stale AstrBot-era keys.
      try {
        sessionStorage.removeItem(MOHO_SESSION_KEY);
        sessionStorage.removeItem(MOHO_SESSION_USER_KEY);
      } catch {
        // Storage availability must not prevent the login redirect.
      }
      ['user', 'token'].forEach((key) => localStorage.removeItem(key));

      if (!window.location.hash.startsWith('#/auth/login')) {
        window.location.hash = '/auth/login';
      }
    }
  }

  if (error.response?.status === 429) {
    const data = error.response.data as { message?: string } | undefined;
    if (data?.message) {
      return Promise.reject(data.message);
    }
  }
  return Promise.reject(error);
}

function installAxiosInterceptors(instance: AxiosInstance) {
  instance.interceptors.request.use(attachAxiosHeaders);
  instance.interceptors.request.use(attachConfirmationNonce);
  // 响应拦截器 FIFO：先给 409 confirmation 一次补 nonce 重试机会，
  // 重试后的错误再进 normalizeAxiosError 做 401 清理等处理。
  instance.interceptors.response.use(
    (response) => response,
    (error: AxiosError) => retryWithConfirmationNonce(instance, error),
  );
  instance.interceptors.response.use((response) => response, normalizeAxiosError);
}

export function fetchWithAuth(input: RequestInfo | URL, init?: RequestInit) {
  const fetchImpl = originalFetch ?? window.fetch.bind(window);
  // The global fetch wrapper also handles public, cross-origin resources.
  try {
    const requestUrl = new URL(
      input instanceof Request ? input.url : input,
      window.location.href,
    );
    if (requestUrl.origin !== window.location.origin) {
      return fetchImpl(input, init);
    }
  } catch {
    return fetchImpl(input, init);
  }

  const token = getSessionToken();
  const locale = getLocale();

  if (!token && !locale) {
    return fetchImpl(input, init);
  }

  const requestHeaders =
    typeof input !== 'string' && 'headers' in input
      ? (input as Request).headers
      : undefined;
  const headers = new Headers(init?.headers || requestHeaders);

  if (token && !headers.has(AUTH_HEADER)) {
    headers.set(AUTH_HEADER, `Bearer ${token}`);
  }
  if (locale && !headers.has(LOCALE_HEADER)) {
    headers.set(LOCALE_HEADER, locale);
  }

  return fetchImpl(input, { ...init, headers });
}

export function setupHttpClient() {
  if (configured) {
    return;
  }

  installAxiosInterceptors(axios);
  installAxiosInterceptors(apiV1Client);

  originalFetch = window.fetch.bind(window);
  window.fetch = fetchWithAuth;

  configured = true;
}
