import axios, {
  type AxiosError,
  type AxiosInstance,
  type InternalAxiosRequestConfig,
} from 'axios';

import { AUTH_CHALLENGE_PATHS } from '../utils/authFlow.mjs';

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
// 语义：这是自动补齐，不是人工确认/安全审批——没有人批过这次操作。
// nonce 的作用是绑定 principal+permission+method/path+payload、
// 单次消费、防重放与防挪用；权限边界仍是认证+RBAC/scope+审计。
// 防误触只来自页面对话框与 moho.ts confirmed() 的人工输入。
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
//
// 上传类（multipart/二进制）服务端把 nonce 绑在
// { __v1Transport, contentType, size, sha256 } 摘要上（见
// src/admin/v1/transport.ts digestPayload），所以发出前先把
// FormData/Blob 序列化成确定字节、算好摘要再预拿 nonce——等
// 409 再重试等于把整个文件传两遍。非 confirmation 路由发行
// 端点回 403 not confirmable，记入负缓存后不再预拿、也不再
// 序列化。axios 拦截器与 fetchWithAuth 共用这套逻辑。
// ---------------------------------------------------------------------------

type ConfirmationConfig = InternalAxiosRequestConfig & {
  __mohoConfirmationRetried?: boolean;
  __mohoSkipConfirmation?: boolean;
  /** 上传类序列化后算好的 digest payload，409 重试时复用。 */
  __mohoConfirmationPayload?: Record<string, unknown>;
};

const confirmationRequiredRoutes = new Set<string>();
/** 发行端点明确回 403 not confirmable 的路由，上传类不再预拿。 */
const confirmationNotRequiredRoutes = new Set<string>();

function confirmationRouteKey(method: string, path: string): string {
  return `${method.toUpperCase()} ${path}`;
}

type UploadBody = FormData | Blob | ArrayBuffer | ArrayBufferView;

function isUploadBody(data: unknown): data is UploadBody {
  if (typeof FormData !== 'undefined' && data instanceof FormData) return true;
  if (typeof Blob !== 'undefined' && data instanceof Blob) return true;
  return data instanceof ArrayBuffer || ArrayBuffer.isView(data);
}

interface SerializedUpload {
  bytes: Uint8Array;
  contentType: string;
  /** 与服务端 transport digestPayload 同形状的 confirmation payload。 */
  payload: Record<string, unknown>;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

async function serializedFromBytes(
  bytes: Uint8Array,
  contentType: string,
): Promise<SerializedUpload | null> {
  // 无 crypto.subtle（非安全上下文）时算不出摘要：返回 null，
  // 调用方保持原样发出，不阻断上传（confirmation 路由仍会 409）。
  if (!globalThis.crypto?.subtle) return null;
  const digest = await crypto.subtle.digest(
    'SHA-256',
    bytes as unknown as BufferSource,
  );
  const sha256 = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  // 服务端先把 Content-Type 整体 toLowerCase 再算摘要，这里同步。
  const normalizedContentType = contentType.toLowerCase();
  return {
    bytes,
    contentType,
    payload: {
      __v1Transport: normalizedContentType.startsWith('multipart/form-data')
        ? 'multipart'
        : 'binary',
      contentType: normalizedContentType,
      size: bytes.byteLength,
      sha256,
    },
  };
}

function escapeDispositionValue(value: string): string {
  return value
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A')
    .replace(/"/g, '%22');
}

/**
 * 把上传体序列化成确定字节 + Content-Type，并算好 digest payload。
 * FormData 自行序列化且 boundary 全小写：服务端 transport 把
 * Content-Type 整体 toLowerCase 后再按 boundary 切分，浏览器默认
 * boundary（如 ----WebKitFormBoundary…）含大写，切分必然失败、
 * 文件字段为空。自序列化同时让 409 重试能原样重发同一份字节。
 * 失败返回 null，调用方保持原样发出。
 */
async function serializeUploadBody(
  body: UploadBody,
  existingContentType?: string,
): Promise<SerializedUpload | null> {
  try {
    if (typeof FormData !== 'undefined' && body instanceof FormData) {
      const boundaryBytes = new Uint8Array(16);
      crypto.getRandomValues(boundaryBytes);
      const boundary = `----moho${[...boundaryBytes]
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('')}`;
      const encoder = new TextEncoder();
      const parts: Uint8Array[] = [];
      for (const [name, value] of body.entries()) {
        if (typeof value === 'string') {
          parts.push(
            encoder.encode(
              `--${boundary}\r\nContent-Disposition: form-data; name="${escapeDispositionValue(name)}"\r\n\r\n${value}\r\n`,
            ),
          );
        } else {
          parts.push(
            encoder.encode(
              `--${boundary}\r\nContent-Disposition: form-data; name="${escapeDispositionValue(name)}"; filename="${escapeDispositionValue(value.name || 'blob')}"\r\nContent-Type: ${value.type || 'application/octet-stream'}\r\n\r\n`,
            ),
          );
          parts.push(new Uint8Array(await value.arrayBuffer()));
          parts.push(encoder.encode('\r\n'));
        }
      }
      parts.push(encoder.encode(`--${boundary}--\r\n`));
      return serializedFromBytes(
        concatBytes(parts),
        `multipart/form-data; boundary=${boundary}`,
      );
    }
    if (typeof Blob !== 'undefined' && body instanceof Blob) {
      return serializedFromBytes(
        new Uint8Array(await body.arrayBuffer()),
        existingContentType || body.type || 'application/octet-stream',
      );
    }
    const view = body as ArrayBuffer | ArrayBufferView;
    const bytes =
      view instanceof ArrayBuffer
        ? new Uint8Array(view)
        : new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    return serializedFromBytes(
      bytes,
      existingContentType || 'application/octet-stream',
    );
  } catch {
    return null;
  }
}

/**
 * 可绑定 nonce 的 JSON 请求体：服务端 payload 是解析后的 JSON
 * object。FormData/二进制走 serializeUploadBody 的 digest
 * payload，不经这里；未序列化成功的上传体返回 null，保持原样
 * 发出（confirmation 路由会看到原始 409）。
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

/** 可自动补 nonce 的 v1 写路由（method+path），否则 null。 */
function v1WriteRoute(
  methodRaw: string,
  path: string,
): { method: string; path: string } | null {
  const method = methodRaw.toUpperCase();
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return null;
  if (!path.startsWith('/api/v1/')) return null;
  // 凭据类操作不自动确认：login/setup/logout/account 均非
  // confirmation 路由，account 靠当前密码校验。
  if (path.startsWith('/api/v1/auth/')) return null;
  return { method, path };
}

function v1WriteTarget(
  config: InternalAxiosRequestConfig,
): { method: string; path: string; body: Record<string, unknown> } | null {
  const route = v1WriteRoute(config.method || 'get', resolveRequestPath(config));
  if (!route) return null;
  const stored = (config as ConfirmationConfig).__mohoConfirmationPayload;
  if (stored) return { ...route, body: stored };
  const body = confirmationBody(config);
  if (body === null) return null;
  return { ...route, body };
}

async function issueConfirmationNonce(
  method: string,
  path: string,
  body: Record<string, unknown>,
): Promise<string> {
  // 发行端点在旧 /api 下，必须走无 baseURL 的 httpClient，
  // 否则 apiV1Client 会拼成 /api/v1/api/confirmations。
  try {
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
  } catch (error) {
    // 目标路由根本不需要 confirmation 时发行端点回 403
    // 'target is not confirmable'，标记出来供负缓存；权限不足
    // 同样是 403 但文案不同，不能误记。
    const response = (error as AxiosError).response;
    const data = response?.data as
      | { error?: string; message?: string }
      | undefined;
    const text = [data?.error, data?.message].filter(Boolean).join(' ');
    if (response?.status === 403 && /not confirmable/i.test(text)) {
      (error as { __mohoNotConfirmable?: boolean }).__mohoNotConfirmable =
        true;
    }
    throw error;
  }
}

function isNotConfirmableError(error: unknown): boolean {
  return Boolean(
    (error as { __mohoNotConfirmable?: boolean } | null)
      ?.__mohoNotConfirmable,
  );
}

/**
 * 发出前预拿 nonce：成功记正缓存，not confirmable 记负缓存，
 * 其它失败（权限/网络）返回 null 不阻断，409 重试仍可兜底。
 */
async function preIssueConfirmationNonce(
  method: string,
  path: string,
  body: Record<string, unknown>,
): Promise<string | null> {
  const key = confirmationRouteKey(method, path);
  if (confirmationNotRequiredRoutes.has(key)) return null;
  try {
    const nonce = await issueConfirmationNonce(method, path, body);
    confirmationRequiredRoutes.add(key);
    return nonce;
  } catch (error) {
    if (isNotConfirmableError(error)) {
      confirmationNotRequiredRoutes.add(key);
      confirmationRequiredRoutes.delete(key);
    }
    return null;
  }
}

async function attachConfirmationNonce(
  config: InternalAxiosRequestConfig,
): Promise<InternalAxiosRequestConfig> {
  const flagged = config as ConfirmationConfig;
  if (flagged.__mohoSkipConfirmation || flagged.__mohoConfirmationRetried) {
    return config;
  }
  const route = v1WriteRoute(config.method || 'get', resolveRequestPath(config));
  if (!route) return config;
  if (getAxiosHeader(config.headers, CONFIRMATION_HEADER)) return config;
  const key = confirmationRouteKey(route.method, route.path);

  if (isUploadBody(config.data)) {
    // 已知不需要 confirmation 的上传路由保持原样发出，不序列化。
    if (confirmationNotRequiredRoutes.has(key)) return config;
    const serialized = await serializeUploadBody(
      config.data,
      getAxiosHeader(config.headers, 'Content-Type'),
    );
    if (!serialized) return config;
    config.data = serialized.bytes;
    setAxiosHeader(config.headers, 'Content-Type', serialized.contentType);
    flagged.__mohoConfirmationPayload = serialized.payload;
    // 上传类一律预拿：等 409 再重试等于把整个文件传两遍。
    const nonce = await preIssueConfirmationNonce(
      route.method,
      route.path,
      serialized.payload,
    );
    if (nonce) setAxiosHeader(config.headers, CONFIRMATION_HEADER, nonce);
    return config;
  }

  const target = v1WriteTarget(config);
  if (!target) return config;
  if (!confirmationRequiredRoutes.has(key)) return config;
  const nonce = await preIssueConfirmationNonce(
    target.method,
    target.path,
    target.body,
  );
  if (nonce) setAxiosHeader(config.headers, CONFIRMATION_HEADER, nonce);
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
  confirmationNotRequiredRoutes.delete(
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

    // Pre-auth / credential endpoints (incl. logout, which may 401
    // when the session was already revoked) handle their own errors.
    const isAuthChallenge = AUTH_CHALLENGE_PATHS.includes(requestPath);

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

/** fetch 版 409 confirmation 判断（克隆响应读文案，不消费原响应）。 */
async function isFetchConfirmationError(response: Response): Promise<boolean> {
  if (response.status !== 409) return false;
  try {
    return /confirmation/i.test(await response.clone().text());
  } catch {
    return false;
  }
}

function jsonConfirmationPayload(
  body: string,
): Record<string, unknown> | null {
  if (!body) return {};
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function fetchWithAuth(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const fetchImpl = originalFetch ?? window.fetch.bind(window);
  // The global fetch wrapper also handles public, cross-origin resources.
  let requestUrl: URL;
  try {
    requestUrl = new URL(
      input instanceof Request ? input.url : input,
      window.location.href,
    );
    if (requestUrl.origin !== window.location.origin) {
      return fetchImpl(input, init);
    }
  } catch {
    return fetchImpl(input, init);
  }

  const method = (
    init?.method ||
    (input instanceof Request ? input.method : 'GET')
  ).toUpperCase();
  const route = v1WriteRoute(method, requestUrl.pathname);
  const token = getSessionToken();
  const locale = getLocale();

  if (!token && !locale && !route) {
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

  const send = (bodyOverride?: Uint8Array) =>
    fetchImpl(input, {
      ...init,
      method,
      headers: new Headers(headers),
      ...(bodyOverride !== undefined
        ? { body: bodyOverride as BodyInit }
        : {}),
    });

  if (!route || headers.has(CONFIRMATION_HEADER)) {
    return send();
  }

  // 与 axios 路径一致的 confirmation 自动补齐：上传类序列化后
  // 预拿 nonce 首发，JSON 类只对已学到的路由预拿；两者都在
  // 409 confirmation 时拿新 nonce 原样重发一次（nonce 可能在
  // 长上传期间过期）。负缓存路由保持原样发出。
  const key = confirmationRouteKey(route.method, route.path);
  let payload: Record<string, unknown> | null = null;
  let bodyOverride: Uint8Array | undefined;
  let shouldPreIssue = false;

  if (isUploadBody(init?.body)) {
    if (!confirmationNotRequiredRoutes.has(key)) {
      const serialized = await serializeUploadBody(
        init.body,
        headers.get('Content-Type') || undefined,
      );
      if (serialized) {
        payload = serialized.payload;
        bodyOverride = serialized.bytes;
        headers.set('Content-Type', serialized.contentType);
        shouldPreIssue = true;
      }
    }
  } else if (
    init?.body === undefined &&
    input instanceof Request &&
    !confirmationNotRequiredRoutes.has(key)
  ) {
    // body 在 Request 对象里的上传：克隆读字节算摘要，JSON 体
    // 不走这里（服务端 payload 是解析后的 object，不是摘要）。
    const contentType = headers.get('Content-Type') || '';
    if (
      contentType &&
      !contentType.toLowerCase().includes('application/json')
    ) {
      try {
        const bytes = new Uint8Array(await input.clone().arrayBuffer());
        if (bytes.byteLength > 0) {
          const serialized = await serializedFromBytes(bytes, contentType);
          if (serialized) {
            payload = serialized.payload;
            bodyOverride = serialized.bytes;
            shouldPreIssue = true;
          }
        }
      } catch {
        // 读不了就保持原样发出。
      }
    }
  } else if (typeof init?.body === 'string') {
    payload = jsonConfirmationPayload(init.body);
    shouldPreIssue =
      payload !== null && confirmationRequiredRoutes.has(key);
  } else if (init?.body === undefined && !(input instanceof Request)) {
    // 无 body 的写请求服务端 payload 是 {}，与 axios 路径一致。
    payload = {};
    shouldPreIssue = confirmationRequiredRoutes.has(key);
  }

  if (!payload) {
    return send();
  }
  if (shouldPreIssue) {
    const nonce = await preIssueConfirmationNonce(
      route.method,
      route.path,
      payload,
    );
    if (nonce) headers.set(CONFIRMATION_HEADER, nonce);
  }
  const response = await send(bodyOverride);
  if (!(await isFetchConfirmationError(response))) {
    return response;
  }
  confirmationRequiredRoutes.add(key);
  confirmationNotRequiredRoutes.delete(key);
  try {
    const nonce = await issueConfirmationNonce(
      route.method,
      route.path,
      payload,
    );
    headers.set(CONFIRMATION_HEADER, nonce);
    return await send(bodyOverride);
  } catch {
    return response;
  }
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
