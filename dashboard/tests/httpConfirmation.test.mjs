import assert from 'node:assert/strict'
import { test } from 'node:test'

// v1 写请求 confirmation nonce 自动补齐（dashboard/src/api/http.ts）：
// 首次 409 confirmation -> POST /api/confirmations 拿 nonce -> 带
// x-admin-confirmation 重试一次；之后同路由预拿 nonce 首发。
// 旧 /api 写操作（人工“确认”流程）与 auth 写操作不自动补。

test('v1 write requests auto-issue confirmation nonces', async (t) => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const originalStorage = Object.getOwnPropertyDescriptor(
    globalThis,
    'localStorage'
  )
  const originalSessionStorage = Object.getOwnPropertyDescriptor(
    globalThis,
    'sessionStorage'
  )
  const nativeFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = nativeFetch
    if (originalWindow)
      Object.defineProperty(globalThis, 'window', originalWindow)
    else delete globalThis.window
    if (originalStorage)
      Object.defineProperty(globalThis, 'localStorage', originalStorage)
    else delete globalThis.localStorage
    if (originalSessionStorage)
      Object.defineProperty(globalThis, 'sessionStorage', originalSessionStorage)
    else delete globalThis.sessionStorage
  })
  const local = new Map()
  const session = new Map([['moho-admin-session', 'test-dashboard-token']])
  const storageOf = (map) => ({
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, value),
    removeItem: (key) => map.delete(key)
  })
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: new URL('http://localhost:3000/#/personas'),
      fetch: async () => Response.json({})
    }
  })
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: storageOf(local)
  })
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    writable: true,
    value: storageOf(session)
  })

  const { setupHttpClient, httpClient, isConfirmationRequiredError } =
    await import('../src/api/http.ts')
  setupHttpClient()

  const calls = []
  let nonceCounter = 0
  const adapter = async (config) => {
    const method = (config.method || 'get').toUpperCase()
    const path = new URL(config.url, 'http://localhost:3000').pathname
    const body =
      typeof config.data === 'string' && config.data
        ? JSON.parse(config.data)
        : config.data
    const nonce = config.headers?.get?.('x-admin-confirmation')
    calls.push({ method, path, body, nonce, config })
    const respond = (status, data) => ({
      status,
      statusText: '',
      headers: {},
      data,
      config
    })
    if (path === '/api/confirmations') {
      nonceCounter += 1
      return respond(201, {
        ok: true,
        confirmation: { nonce: `nonce-${nonceCounter}` }
      })
    }
    if (path === '/api/v1/personas' && !nonce) {
      // 旧服务端形状 { ok:false, error } 与 v1 envelope 都要认。
      const error = new Error('confirmation required')
      error.config = config
      error.response = respond(409, {
        ok: false,
        error: 'confirmation required'
      })
      throw error
    }
    if (path === '/api/characters' && !nonce) {
      const error = new Error('confirmation required')
      error.config = config
      error.response = respond(409, {
        ok: false,
        error: 'confirmation required'
      })
      throw error
    }
    if (path === '/api/v1/auth/login') {
      const error = new Error('account locked')
      error.config = config
      error.response = respond(409, {
        status: 'error',
        message: 'account locked',
        data: {}
      })
      throw error
    }
    return respond(200, { status: 'ok', data: { saved: true } })
  }
  httpClient.defaults.adapter = adapter
  t.after(() => {
    delete httpClient.defaults.adapter
  })

  await t.test('409 confirmation retries once with an issued nonce', async () => {
    const res = await httpClient.post('/api/v1/personas', { name: 'miko' })
    assert.equal(res.status, 200)
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.path}`),
      ['POST /api/v1/personas', 'POST /api/confirmations', 'POST /api/v1/personas']
    )
    // 发行请求绑定 method/path/body，且带 session 凭据。
    assert.deepEqual(calls[1].body, {
      method: 'POST',
      path: '/api/v1/personas',
      body: { name: 'miko' }
    })
    assert.equal(
      calls[1].config.headers.get('Authorization'),
      'Bearer test-dashboard-token'
    )
    assert.equal(calls[2].nonce, 'nonce-1')
    assert.deepEqual(calls[2].body, { name: 'miko' })
  })

  await t.test('learned routes pre-issue the nonce before first send', async () => {
    calls.length = 0
    const res = await httpClient.post('/api/v1/personas', { name: 'second' })
    assert.equal(res.status, 200)
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.path}`),
      ['POST /api/confirmations', 'POST /api/v1/personas']
    )
    assert.equal(calls[1].nonce, 'nonce-2')
  })

  await t.test('legacy /api writes are not auto-confirmed', async () => {
    calls.length = 0
    await assert.rejects(
      httpClient.post('/api/characters', { name: 'legacy' }),
      /confirmation required/
    )
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.path}`),
      ['POST /api/characters']
    )
  })

  await t.test('auth 409 (locked) is not treated as confirmation', async () => {
    calls.length = 0
    await assert.rejects(
      httpClient.post('/api/v1/auth/login', { username: 'miko' }),
      /account locked/
    )
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.path}`),
      ['POST /api/v1/auth/login']
    )
    assert.equal(
      isConfirmationRequiredError({
        response: { status: 409, data: { message: 'confirmation required' } }
      }),
      true
    )
    assert.equal(
      isConfirmationRequiredError({
        response: { status: 409, data: { message: 'account locked' } }
      }),
      false
    )
  })
})
