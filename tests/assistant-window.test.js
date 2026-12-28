import test from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { createAssistantWindow } from '../lib/assistant-window.js'

const TOKEN = 'valera-window-test-token-0123456789'

function call(base, path, options = {}) {
  const url = new URL(path, base)
  const headers = { ...(options.headers || {}) }
  if (options.token) headers.authorization = 'Bearer ' + options.token
  let body = options.body
  if (body !== undefined && !Buffer.isBuffer(body) && typeof body !== 'string') {
    if (!headers['content-type']) headers['content-type'] = 'application/json'
    body = JSON.stringify(body)
  }
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: url.hostname, port: url.port, path: url.pathname + url.search, method: options.method || 'GET', headers }, (res) => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

test('отдельное окно: статика, CSP, токен, Origin, API и остановка', async (t) => {
  const submitted = []
  const chats = { available: true, chats: [{ id: 'alpha', title: 'Отчёт', project: 'Работа', updatedAt: 2 }] }
  const state = { name: 'Валера', busy: false, memory: { enabled: true, total: 3 }, messages: [{ role: 'user', text: 'Привет' }] }
  let cancelled = 0
  const server = createAssistantWindow({
    port: 0, token: TOKEN,
    async getState() { return state },
    async listChats() { return chats },
    async submit(input) { submitted.push(input); return { accepted: true, targetIds: input.targetIds } },
    async cancel() { cancelled += 1; return { interrupted: false } },
  })
  t.after(() => server.stop())
  const info = await server.start()
  assert.match(info.origin, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(info.url, info.origin + '/#token=' + encodeURIComponent(TOKEN))
  assert.deepEqual(await server.start(), info, 'start() идемпотентен')

  let res = await call(info.origin, '/')
  assert.equal(res.status, 200)
  assert.match(res.headers['content-type'], /^text\/html/)
  assert.match(res.text, /Валера/)
  assert.match(res.headers['content-security-policy'], /default-src 'none'/)
  assert.match(res.headers['content-security-policy'], /script-src 'self'/)
  assert.equal(res.headers['x-content-type-options'], 'nosniff')
  assert.equal(res.headers['x-frame-options'], 'DENY')
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.equal(res.headers['referrer-policy'], 'no-referrer')
  res = await call(info.origin, '/app.js?cache=1')
  assert.equal(res.status, 200)
  assert.match(res.headers['content-type'], /^text\/javascript/)
  assert.ok(res.text.length > 100)
  res = await call(info.origin, '/app.css')
  assert.equal(res.status, 200)
  res = await call(info.origin, '/app.js', { method: 'HEAD' })
  assert.equal(res.status, 200)
  assert.equal(res.text, '')
  assert.ok(Number(res.headers['content-length']) > 100)
  res = await call(info.origin, '/app.js', { method: 'POST' })
  assert.equal(res.status, 405)
  assert.equal(res.headers.allow, 'GET, HEAD')
  res = await call(info.origin, '/package.json')
  assert.equal(res.status, 404)
  res = await call(info.origin, '/api/state')
  assert.equal(res.status, 401)
  assert.match(res.headers['www-authenticate'], /^Bearer/)
  res = await call(info.origin, '/api/state', { token: TOKEN + 'x' })
  assert.equal(res.status, 401)
  res = await call(info.origin, '/api/state', { token: TOKEN, headers: { host: 'evil.example' } })
  assert.equal(res.status, 403)
  res = await call(info.origin, '/api/state', { token: TOKEN, headers: { origin: 'http://evil.example' } })
  assert.equal(res.status, 403)
  res = await call(info.origin, '/api/state', { token: TOKEN, headers: { origin: info.origin } })
  assert.equal(res.status, 200)
  assert.deepEqual(res.json, { ok: true, ...state })
  res = await call(info.origin, '/api/chats', { token: TOKEN })
  assert.equal(res.status, 200)
  assert.deepEqual(res.json, { ok: true, ...chats })
  res = await call(info.origin, '/api/state', { method: 'POST', token: TOKEN })
  assert.equal(res.status, 405)
  assert.equal(res.headers.allow, 'GET')

  res = await call(info.origin, '/api/message', { method: 'POST', token: TOKEN, headers: { 'content-type': 'text/plain' }, body: 'x' })
  assert.equal(res.status, 415)
  res = await call(info.origin, '/api/message', { method: 'POST', token: TOKEN, body: { text: '   ' } })
  assert.equal(res.status, 400)
  res = await call(info.origin, '/api/message', { method: 'POST', token: TOKEN, headers: { 'content-type': 'application/json' }, body: '{nope' })
  assert.equal(res.status, 400)
  res = await call(info.origin, '/api/message', { method: 'POST', token: TOKEN, body: { text: 'x'.repeat(12001) } })
  assert.equal(res.status, 413)
  res = await call(info.origin, '/api/message', { method: 'POST', token: TOKEN, body: { text: 'hi', targetIds: 'alpha' } })
  assert.equal(res.status, 400)
  res = await call(info.origin, '/api/message', { method: 'POST', token: TOKEN, body: { text: 'hi', targetIds: Array.from({ length: 21 }, (_, i) => 'c' + i) } })
  assert.equal(res.status, 400)
  res = await call(info.origin, '/api/message', { method: 'POST', token: TOKEN, headers: { 'content-type': 'application/json' }, body: Buffer.alloc(70 * 1024, 32) })
  assert.equal(res.status, 413)
  assert.equal(submitted.length, 0)
  res = await call(info.origin, '/api/message', { method: 'POST', token: TOKEN, body: { text: '  Сделай отчёт  ', targetIds: ['alpha', 'alpha', ' alpha '] } })
  assert.equal(res.status, 200)
  assert.deepEqual(res.json, { ok: true, accepted: true, targetIds: ['alpha'] })
  assert.deepEqual(submitted, [{ text: 'Сделай отчёт', targetIds: ['alpha'] }])
  res = await call(info.origin, '/api/message', { token: TOKEN })
  assert.equal(res.status, 405)
  assert.equal(res.headers.allow, 'POST')
  res = await call(info.origin, '/api/cancel', { token: TOKEN, method: 'POST' })
  assert.deepEqual(res.json, { ok: true, interrupted: false })
  assert.equal(cancelled, 1)
  res = await call(info.origin, '/api/cancel', { token: TOKEN, method: 'GET' })
  assert.equal(res.status, 405)
  res = await call(info.origin, '/api/unknown', { token: TOKEN })
  assert.equal(res.status, 404)

  await server.stop()
  await assert.rejects(call(info.origin, '/'), error => Boolean(error?.code), 'после stop() порт закрыт')
  const restarted = await server.start()
  assert.ok(restarted.port > 0)
  res = await call(restarted.origin, '/api/state', { token: TOKEN })
  assert.equal(res.status, 200)
  await server.stop()
})

test('окошко-капибара: своя страница, защищённый снимок и связь с уже открытым сервером', async (t) => {
  const state = { name: 'Валера', companion: 'капибара', revision: 3, cards: [{ id: 'c1', summary: 'Готово' }], plans: [] }
  const server = createAssistantWindow({
    port: 0, token: TOKEN,
    async getState() { return { name: 'Валера' } },
    async listChats() { return { available: true, chats: [] } },
    async submit() { return { accepted: true } },
    async cancel() { return { interrupted: false } },
    async getCompanionState() { return state },
  })
  t.after(() => server.stop())
  const info = await server.start()
  assert.equal(info.companionUrl, info.origin + '/companion#token=' + encodeURIComponent(TOKEN))
  let res = await call(info.origin, '/companion')
  assert.equal(res.status, 200)
  assert.match(res.headers['content-type'], /^text\/html/)
  assert.match(res.text, /капибара/i)
  assert.match(res.headers['content-security-policy'], /script-src 'self'/)
  assert.doesNotMatch(res.text, /<script(?![^>]*\bsrc=)[^>]*>/, 'никаких встроенных скриптов')
  res = await call(info.origin, '/companion.js')
  assert.equal(res.status, 200)
  assert.match(res.headers['content-type'], /^text\/javascript/)
  assert.ok(res.text.length > 500)
  res = await call(info.origin, '/companion.css')
  assert.equal(res.status, 200)
  assert.match(res.headers['content-type'], /^text\/css/)
  res = await call(info.origin, '/api/companion/state')
  assert.equal(res.status, 401)
  res = await call(info.origin, '/api/companion/state', { token: TOKEN })
  assert.equal(res.status, 200)
  assert.deepEqual(res.json, { ok: true, ...state })
  res = await call(info.origin, '/api/companion/state', { token: TOKEN, method: 'POST' })
  assert.equal(res.status, 405)
  assert.equal(res.headers.allow, 'GET')
})

test('окно Валеры: голос, настройки и подтверждения работают через его API, а не через чат DSH', async (t) => {
  let preferences = { mode: 'voice', wakeEnabled: true }
  const forwarded = []
  const submitted = []
  const server = createAssistantWindow({
    port: 0, token: TOKEN,
    async getState() { return { name: 'Валера' } },
    async listChats() { return { available: true, chats: [] } },
    async submit(input) { submitted.push(input); return { accepted: true, sessionId: 'assistant-session', targetIds: input.targetIds } },
    async cancel() { return { interrupted: false } },
    async getPreferences() { return preferences },
    async setPreferences(input) { preferences = { ...input }; return preferences },
    async forwardHost(request, response, originalUrl) {
      forwarded.push({ url: originalUrl, method: request.method })
      const body = Buffer.from(JSON.stringify({ ok: true, echo: originalUrl }), 'utf8')
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length })
      response.end(body)
    },
  })
  t.after(() => server.stop())
  const info = await server.start()

  let res = await call(info.origin, '/')
  assert.match(res.text, /voiceToggle|voice toggle|id="voiceToggle"/)
  assert.match(res.text, /settingsOverlay/)
  for (const src of ['/voice-core.js', '/voice-ui.js', '/app.js']) assert.match(res.text, new RegExp('src="' + src + '"'))
  assert.doesNotMatch(res.text, /<script(?![^>]*\bsrc=)[^>]*>/, 'во всём окне нет встроенных скриптов')
  for (const asset of ['/voice-core.js', '/voice-ui.js']) {
    res = await call(info.origin, asset)
    assert.equal(res.status, 200)
    assert.match(res.headers['content-type'], /^text\/javascript/)
    assert.ok(res.text.length > 10000)
  }
  assert.ok((await call(info.origin, '/voice-core.js')).text.includes('createController'))
  assert.ok((await call(info.origin, '/voice-ui.js')).text.includes('hostApi'))
  res = await call(info.origin, '/api/preferences')
  assert.equal(res.status, 401, 'голосовые настройки закрыты токеном того же окна')

  res = await call(info.origin, '/api/preferences', { token: TOKEN })
  assert.equal(res.status, 200)
  assert.deepEqual(res.json, { ok: true, preferences: { mode: 'voice', wakeEnabled: true } })
  res = await call(info.origin, '/api/preferences', { token: TOKEN, method: 'POST', body: { mode: 'text', tts: 'silero', wakeEnabled: false } })
  assert.equal(res.status, 200)
  assert.deepEqual(res.json.preferences, { mode: 'text', tts: 'silero', wakeEnabled: false })
  preferences = { mode: 'voice' }
  res = await call(info.origin, '/api/preferences', { token: TOKEN, method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' })
  assert.equal(res.status, 415)
  res = await call(info.origin, '/api/preferences', { token: TOKEN, method: 'POST', body: [] })
  assert.equal(res.status, 400)
  res = await call(info.origin, '/api/preferences', { token: TOKEN, method: 'POST', body: { mode: 'voice', speechStream: true } })
  assert.equal(res.status, 200)
  assert.deepEqual(preferences, { mode: 'voice', speechStream: true })

  res = await call(info.origin, '/api/voice/handshake', { token: TOKEN })
  assert.deepEqual(res.json, { token: 'valera-window' })
  res = await call(info.origin, '/api/voice/handshake', { token: TOKEN, method: 'POST' })
  assert.equal(res.status, 405)

  res = await call(info.origin, '/api/voice/pending?wait=0', { token: TOKEN, headers: { origin: info.origin, 'sec-fetch-site': 'same-origin' } })
  assert.equal(res.status, 200)
  assert.equal(res.json.echo, '/voice-dialog/pending?wait=0')
  res = await call(info.origin, '/api/voice/status?full=1', { token: TOKEN })
  assert.equal(res.json.echo, '/voice-dialog/status?full=1')
  res = await call(info.origin, '/api/host/assistant/memory', { token: TOKEN })
  assert.equal(res.json.echo, '/voice-dialog/assistant/memory')
  res = await call(info.origin, '/api/host/assistant', { token: TOKEN })
  assert.equal(res.json.echo, '/voice-dialog/assistant')
  assert.deepEqual(forwarded.map(item => item.url), ['/voice-dialog/pending?wait=0', '/voice-dialog/status?full=1', '/voice-dialog/assistant/memory', '/voice-dialog/assistant'])
  res = await call(info.origin, '/api/voice/pending', {})
  assert.equal(res.status, 401)
  assert.equal(forwarded.length, 4)

  res = await call(info.origin, '/api/voice/converse', { token: TOKEN, method: 'POST', body: { text: '  Передай привет  ', targetIds: [' a ', 'a', 'b'] } })
  assert.equal(res.status, 200)
  assert.deepEqual(res.json, { ok: true, accepted: true, sessionId: 'assistant-session', targetIds: ['a', 'b'] })
  assert.deepEqual(submitted, [{ text: 'Передай привет', targetIds: ['a', 'b'] }])
  assert.equal(forwarded.length, 4, 'голосовой ввод идёт через submit окна, не в обход')
  res = await call(info.origin, '/api/voice/converse', { token: TOKEN, method: 'POST', body: { text: '   ' } })
  assert.equal(res.status, 400)
  res = await call(info.origin, '/api/voice/converse', { token: TOKEN, method: 'POST', body: { text: 'x'.repeat(12001) } })
  assert.equal(res.status, 413)
  assert.equal(submitted.length, 1)
})
