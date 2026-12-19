import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

// v1 写请求 confirmation nonce 自动补齐（dashboard/src/api/http.ts）：
// 首次 409 confirmation -> POST /api/confirmations 拿 nonce -> 带
// x-admin-confirmation 重试一次；之后同路由预拿 nonce 首发。
// 上传类（multipart/二进制）序列化成确定字节后按服务端
// { __v1Transport, contentType, size, sha256 } 摘要预拿 nonce，
// axios 与 fetch 两条路径一致；非 confirmation 路由记负缓存。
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
  let fetchHandler = async () => Response.json({})
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: new URL('http://localhost:3000/#/personas'),
      fetch: (input, init) => fetchHandler(input, init)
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

  const {
    setupHttpClient,
    httpClient,
    fetchWithAuth,
    isConfirmationRequiredError
  } = await import('../src/api/http.ts')
  setupHttpClient()

  const calls = []
  const issuedPayloads = new Map()
  let nonceCounter = 0
  const asBytes = (data) =>
    data instanceof ArrayBuffer ? new Uint8Array(data) : data
  const digestOf = (bytes, contentType) => ({
    __v1Transport: contentType.startsWith('multipart/form-data')
      ? 'multipart'
      : 'binary',
    contentType,
    size: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex')
  })
  // 模拟服务端：nonce 绑定的摘要必须与实际字节/Content-Type 一致。
  const verifyUpload = (nonce, data, contentType) => {
    const issued = issuedPayloads.get(nonce)
    if (!issued) return false
    try {
      assert.deepEqual(
        digestOf(asBytes(data), contentType),
        issued.body
      )
      return true
    } catch {
      return false
    }
  }
  const adapter = async (config) => {
    const method = (config.method || 'get').toUpperCase()
    const path = new URL(config.url, 'http://localhost:3000').pathname
    const body =
      typeof config.data === 'string' && config.data
        ? JSON.parse(config.data)
        : config.data
    const nonce = config.headers?.get?.('x-admin-confirmation')
    const contentType = config.headers?.get?.('Content-Type')
    calls.push({ method, path, body, nonce, contentType, config })
    const respond = (status, data) => ({
      status,
      statusText: '',
      headers: {},
      data,
      config
    })
    if (path === '/api/confirmations') {
      if (body.path === '/api/v1/files') {
        const error = new Error('target is not confirmable')
        error.config = config
        error.response = respond(403, {
          ok: false,
          error: 'target is not confirmable'
        })
        throw error
      }
      nonceCounter += 1
      const issuedNonce = `nonce-${nonceCounter}`
      issuedPayloads.set(issuedNonce, body)
      return respond(201, {
        ok: true,
        confirmation: { nonce: issuedNonce }
      })
    }
    if (
      path === '/api/v1/backups/upload/chunk' ||
      path === '/api/v1/knowledge-bases/kb1/documents'
    ) {
      if (!verifyUpload(nonce, config.data, contentType)) {
        const error = new Error('confirmation required')
        error.config = config
        error.response = respond(409, {
          status: 'error',
          message: 'confirmation required',
          data: {}
        })
        throw error
      }
      return respond(200, { status: 'ok', data: { uploaded: true } })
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

  await t.test(
    'axios multipart upload pre-issues a digest-bound nonce',
    async () => {
      calls.length = 0
      const formData = new FormData()
      formData.append('upload_id', 'up-1')
      formData.append('chunk_index', '0')
      formData.append(
        'chunk',
        new File(['chunk-bytes'], 'part.bin', {
          type: 'application/octet-stream'
        })
      )
      const res = await httpClient.post(
        '/api/v1/backups/upload/chunk',
        formData
      )
      assert.equal(res.status, 200)
      // 首发就带 nonce，没有先传一遍撞 409。
      assert.deepEqual(
        calls.map((c) => `${c.method} ${c.path}`),
        ['POST /api/confirmations', 'POST /api/v1/backups/upload/chunk']
      )
      const issued = calls[0].body
      assert.equal(issued.method, 'POST')
      assert.equal(issued.path, '/api/v1/backups/upload/chunk')
      assert.equal(issued.body.__v1Transport, 'multipart')
      // 自序列化 boundary 全小写；digest 的 contentType 与实际
      // 请求头原值一致（服务端按原值切分/绑定）。
      assert.match(
        issued.body.contentType,
        /^multipart\/form-data; boundary=----moho[0-9a-f]{32}$/
      )
      const upload = calls[1]
      assert.ok(upload.nonce)
      assert.equal(upload.contentType, issued.body.contentType)
      const sentBytes = asBytes(upload.config.data)
      assert.ok(sentBytes instanceof Uint8Array)
      assert.equal(sentBytes.byteLength, issued.body.size)
      assert.equal(
        createHash('sha256').update(sentBytes).digest('hex'),
        issued.body.sha256
      )
      const text = new TextDecoder().decode(sentBytes)
      assert.match(text, /name="upload_id"\r\n\r\nup-1/)
      assert.match(text, /name="chunk"; filename="part\.bin"/)
      assert.match(text, /chunk-bytes/)
    }
  )

  await t.test(
    'non-confirmable upload routes are negative-cached',
    async () => {
      calls.length = 0
      const makeForm = () => {
        const formData = new FormData()
        formData.append('file', new File(['hello'], 'a.txt'))
        return formData
      }
      const first = await httpClient.post('/api/v1/files', makeForm())
      assert.equal(first.status, 200)
      const second = await httpClient.post('/api/v1/files', makeForm())
      assert.equal(second.status, 200)
      // 只预拿一次（403），之后不再打发行端点、也不再序列化。
      assert.deepEqual(
        calls.map((c) => `${c.method} ${c.path}`),
        ['POST /api/confirmations', 'POST /api/v1/files', 'POST /api/v1/files']
      )
      assert.equal(calls[1].nonce, undefined)
      assert.ok(calls[2].config.data instanceof FormData)
    }
  )

  await t.test(
    'fetch multipart upload carries a digest-bound nonce',
    async () => {
      calls.length = 0
      const fetchCalls = []
      fetchHandler = async (input, init) => {
        const headers = new Headers(init.headers)
        fetchCalls.push({ input, init, headers })
        const ok = verifyUpload(
          headers.get('x-admin-confirmation'),
          init.body,
          headers.get('Content-Type')
        )
        return ok
          ? Response.json({ status: 'ok', data: { installed: true } })
          : Response.json(
              { status: 'error', message: 'confirmation required', data: {} },
              { status: 409 }
            )
      }
      const formData = new FormData()
      formData.append(
        'file',
        new File(['zip-bytes'], 'plugin.zip', { type: 'application/zip' })
      )
      const res = await fetchWithAuth('/api/v1/plugins/install/upload', {
        method: 'POST',
        body: formData
      })
      assert.equal(res.status, 200)
      assert.equal(fetchCalls.length, 1)
      assert.deepEqual(
        calls.map((c) => `${c.method} ${c.path}`),
        ['POST /api/confirmations']
      )
      assert.equal(calls[0].body.path, '/api/v1/plugins/install/upload')
      assert.equal(calls[0].body.body.__v1Transport, 'multipart')
      const sent = fetchCalls[0]
      assert.ok(sent.headers.get('x-admin-confirmation'))
      assert.equal(
        sent.headers.get('Authorization'),
        'Bearer ' + 'test-dashboard-token'
      )
      assert.match(
        sent.headers.get('Content-Type'),
        /^multipart\/form-data; boundary=----moho[0-9a-f]{32}$/
      )
      assert.ok(sent.init.body instanceof Uint8Array)
      assert.match(
        new TextDecoder().decode(sent.init.body),
        /filename="plugin\.zip"/
      )
    }
  )

  await t.test(
    'fetch upload retries once with a fresh nonce on 409',
    async () => {
      calls.length = 0
      const fetchCalls = []
      fetchHandler = async (input, init) => {
        const headers = new Headers(init.headers)
        fetchCalls.push({ init, headers })
        // 模拟 nonce 在长上传期间过期：首发 409，重试放行。
        if (fetchCalls.length === 1) {
          return Response.json(
            { status: 'error', message: 'confirmation required', data: {} },
            { status: 409 }
          )
        }
        const ok = verifyUpload(
          headers.get('x-admin-confirmation'),
          init.body,
          headers.get('Content-Type')
        )
        return Response.json(
          ok
            ? { status: 'ok', data: { uploaded: true } }
            : { status: 'error', message: 'confirmation required', data: {} },
          { status: ok ? 200 : 409 }
        )
      }
      const formData = new FormData()
      formData.append('file', new File(['doc'], 'note.md'))
      const res = await fetchWithAuth(
        '/api/v1/knowledge-bases/kb1/documents',
        { method: 'POST', body: formData }
      )
      assert.equal(res.status, 200)
      assert.equal(fetchCalls.length, 2)
      // 两次发出的是同一份字节，nonce 是新拿的。
      assert.deepEqual(fetchCalls[1].init.body, fetchCalls[0].init.body)
      assert.notEqual(
        fetchCalls[1].headers.get('x-admin-confirmation'),
        fetchCalls[0].headers.get('x-admin-confirmation')
      )
      assert.deepEqual(
        calls.map((c) => `${c.method} ${c.path}`),
        ['POST /api/confirmations', 'POST /api/confirmations']
      )
    }
  )

  await t.test(
    'upload digest falls back to pure JS without crypto.subtle',
    async () => {
      // 非安全上下文（http 局域网 IP）：crypto 还在、
      // getRandomValues 可用，但 subtle 缺失。摘要必须由纯 JS
      // SHA-256 算出且与服务端校验一致，否则 confirmation
      // 路由 409。
      calls.length = 0
      const realCrypto = globalThis.crypto
      Object.defineProperty(globalThis, 'crypto', {
        configurable: true,
        writable: true,
        value: {
          getRandomValues: (array) => realCrypto.getRandomValues(array)
        }
      })
      try {
        assert.equal(globalThis.crypto.subtle, undefined)
        const formData = new FormData()
        formData.append(
          'file',
          new File(['insecure-context-bytes'], 'note.md', {
            type: 'text/markdown'
          })
        )
        const res = await httpClient.post(
          '/api/v1/knowledge-bases/kb1/documents',
          formData
        )
        assert.equal(res.status, 200)
        assert.deepEqual(
          calls.map((c) => `${c.method} ${c.path}`),
          [
            'POST /api/confirmations',
            'POST /api/v1/knowledge-bases/kb1/documents'
          ]
        )
        const issued = calls[0].body
        assert.equal(issued.body.__v1Transport, 'multipart')
        const sentBytes = asBytes(calls[1].config.data)
        assert.ok(calls[1].nonce)
        assert.equal(sentBytes.byteLength, issued.body.size)
        assert.equal(
          createHash('sha256').update(sentBytes).digest('hex'),
          issued.body.sha256
        )
      } finally {
        Object.defineProperty(globalThis, 'crypto', {
          configurable: true,
          writable: true,
          value: realCrypto
        })
      }
    }
  )
})
