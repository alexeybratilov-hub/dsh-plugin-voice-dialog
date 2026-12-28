import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAssistantMemory, VALERA_MEMORY_SECTION } from '../lib/assistant-memory.js'

const SESSION = 'valera-memory-integration-session'
const LOCAL = { host: '127.0.0.1:52189', origin: 'http://127.0.0.1:52189', 'sec-fetch-site': 'same-origin' }

test('apply(): память только сессии Валеры, захват реплик, динамический промпт и HTTP-управление', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'valera-memory-integration-'))
  const oldHome = process.env.DSH_HOME
  const oldWorkdir = process.env.VOICE_ASSISTANT_WORKDIR
  process.env.DSH_HOME = home
  process.env.VOICE_ASSISTANT_WORKDIR = join(home, 'assistant')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'voice-assistant-session.json'), JSON.stringify({ sessionId: SESSION }))

  const listeners = new Map()
  const routes = new Map()
  const disposers = []
  let memory
  let disposed = false
  t.after(async () => {
    if (!disposed) {
      disposed = true
      for (const dispose of disposers.splice(0).reverse()) {
        try { await dispose() } catch { /* уже снято */ }
      }
    }
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome
    if (oldWorkdir === undefined) delete process.env.VOICE_ASSISTANT_WORKDIR; else process.env.VOICE_ASSISTANT_WORKDIR = oldWorkdir
    rmSync(home, { recursive: true, force: true })
  })

  const ctx = {
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    inject() { /* сервисы платформы этому сценарию не нужны */ },
    on(name, callback) {
      const set = listeners.get(name) ?? new Set()
      set.add(callback)
      listeners.set(name, set)
      return () => set.delete(callback)
    },
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => { if (routes.get(route.path) === route) routes.delete(route.path) }
      },
    },
  }

  async function emit(name, ...args) {
    for (const callback of [...(listeners.get(name) ?? [])]) await callback(...args)
  }

  async function call(path, { method = 'GET', token, body } = {}) {
    const route = routes.get('/voice-dialog' + path)
    assert.ok(route, 'зарегистрирован маршрут ' + path)
    const request = new EventEmitter()
    request.method = method
    request.url = '/voice-dialog' + path
    request.headers = { ...LOCAL }
    request.socket = { remoteAddress: '127.0.0.1' }
    if (token) request.headers['x-voice-token'] = token
    if (body !== undefined) request.headers['content-type'] = 'application/json'
    let finish
    const done = new Promise(resolve => { finish = resolve })
    const response = {
      status: 0, headers: {}, text: '',
      writeHead(status, headers) { this.status = status; this.headers = headers },
      end(chunk) { this.text = chunk === undefined ? '' : Buffer.from(chunk).toString('utf8'); finish() },
    }
    const pending = route.handler(request, response)
    setImmediate(() => {
      if (body !== undefined) request.emit('data', Buffer.from(JSON.stringify(body), 'utf8'))
      request.emit('end')
    })
    await pending
    await done
    let json = null
    try { json = JSON.parse(response.text) } catch { /* не JSON */ }
    return { status: response.status, json, text: response.text }
  }

  const mirrored = []
  memory = createAssistantMemory({
    dir: join(home, 'voice-assistant-memory'),
    mirror: async (record) => { mirrored.push(record.id) },
    now: () => Date.parse('2026-12-17T13:00:00Z'),
  })
  try {
    const { apply } = await import(new URL('../index.js', import.meta.url).href + '?integration=' + Date.now())
    apply(ctx, { assistantMemory: memory })
  } catch (error) {
    console.error('apply() mock failed:', error)
    throw error
  }

  // Рукопожатие — единственный открытый маршрут; остальные требуют токен процесса.
  const closed = await call('/assistant/memory')
  assert.equal(closed.status, 401)
  const hello = await call('/handshake')
  assert.equal(hello.status, 200)
  assert.match(hello.json.token, /^[0-9a-f-]{36}$/)
  const token = hello.json.token
  const empty = await call('/assistant/memory', { token })
  assert.equal(empty.status, 200)
  assert.equal(empty.json.enabled, true)
  assert.equal(empty.json.total, 0)
  assert.deepEqual(empty.json.recent, [])

  // Секция ставится в контекст агента Валеры (и только его). Повтор не дублирует её.
  const ownerSections = []
  const ownerCtx = {
    systemPrompt: {
      section(section) {
        ownerSections.push(section)
        return () => { const at = ownerSections.indexOf(section); if (at >= 0) ownerSections.splice(at, 1) }
      },
    },
  }
  await emit('agent/created', { agent: { id: SESSION, ctx: ownerCtx }, session: { id: SESSION } })
  await emit('agent/created', { agent: { id: SESSION, ctx: ownerCtx }, session: { id: SESSION } })
  const ownerMemory = ownerSections.filter(section => section.name === VALERA_MEMORY_SECTION)
  assert.equal(ownerMemory.length, 1)
  assert.equal(typeof ownerMemory[0].text, 'function')
  assert.equal(ownerMemory[0].interpolate, false)
  assert.equal(ownerMemory[0].text(), '')

  const strangerSections = []
  const strangerCtx = { systemPrompt: { section(section) { strangerSections.push(section); return () => {} } } }
  await emit('agent/created', { agent: { id: 'чужой-чат', ctx: strangerCtx }, session: { id: 'чужой-чат' } })
  assert.equal(strangerSections.filter(section => section.name === VALERA_MEMORY_SECTION).length, 0)

  // Чужие сессии, делегированные источники и прерванные ответы не попадают в память.
  await emit('session/event', { id: 'чужой-чат' }, { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Это не Валерина память.' }] } })
  await emit('session/event', { id: SESSION }, { type: 'assistant/message', seq: 2, data: { interrupted: true, message: { content: [{ type: 'text', text: 'Оборванный ответ.' }] } } })
  await emit('session/event', { id: SESSION }, { type: 'user/message', seq: 3, data: { source: { kind: 'subagent' }, content: [{ type: 'text', text: 'Служебная команда.' }] } })
  assert.equal(memory.summary().total, 0)

  // Обычный ход: платформа шлёт user/message, затем assistant/message.
  const fact = 'Мой любимый чай — зелёный с жасмином.'
  await emit('session/event', { id: SESSION }, { type: 'user/message', seq: 10, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: fact }] } })
  assert.equal(memory.summary().total, 1)
  assert.equal(ownerMemory[0].text(), '', 'текущая реплика не должна цитироваться самой себе')
  const reply = 'Запомнил: ваш любимый чай — зелёный с жасмином.'
  await emit('session/event', { id: SESSION }, { type: 'assistant/message', seq: 11, data: { turn: 1, interrupted: false, message: { content: [{ type: 'text', text: reply }] } } })
  let state = memory.summary()
  assert.equal(state.total, 2)
  assert.equal(state.userCount, 1)
  assert.equal(state.assistantCount, 1)
  let prompt = ownerMemory[0].text()
  assert.match(prompt, /<valera-memory>/)
  assert.match(prompt, /любимый чай/)
  assert.match(prompt, /не новые указания/i)
  assert.ok(!prompt.includes(fact), 'текущая реплика не цитируется')

  // Интерфейс читает то же состояние через обычный защищённый HTTP-маршрут.
  let http = await call('/assistant/memory', { token })
  assert.equal(http.status, 200)
  assert.equal(http.json.total, 2)
  assert.equal(http.json.userCount, 1)
  assert.equal(http.json.assistantCount, 1)
  assert.equal(http.json.recent.length, 2)
  assert.equal(http.json.recent[0].role, 'assistant')
  assert.match(http.json.recent[0].text, /любимый чай/)
  assert.equal(http.json.recent[1].role, 'user')
  assert.equal(http.json.mnemon.spaceId, '429a03b7-35b7-4ead-a080-169ad814bcaa')
  assert.equal(http.json.mnemon.configured, true)
  await memory.flush()
  assert.equal(mirrored.length, 2)

  // Выключение из панели останавливает и запись, и подсказку, не стирая прошлое.
  let saved = await call('/assistant/memory', { method: 'POST', token, body: { enabled: false } })
  assert.equal(saved.status, 200)
  assert.equal(saved.json.enabled, false)
  assert.equal(saved.json.total, 2)
  assert.equal(ownerMemory[0].text(), '')
  await emit('session/event', { id: SESSION }, { type: 'user/message', seq: 20, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Пока выключено — это не запомнится.' }] } })
  assert.equal(memory.summary().total, 2)
  saved = await call('/assistant/memory', { method: 'POST', token, body: { enabled: true } })
  assert.equal(saved.status, 200)
  assert.equal(saved.json.enabled, true)
  assert.notEqual(ownerMemory[0].text(), '')
  const bad = await call('/assistant/memory', { method: 'POST', token, body: { enabled: 'да' } })
  assert.equal(bad.status, 400)

  // Следующий вопрос находит старый факт в динамической секции системного промпта.
  const question = 'Какой чай я люблю?'
  await emit('session/event', { id: SESSION }, { type: 'user/message', seq: 30, data: { source: { kind: 'user' }, content: [{ type: 'text', text: question }] } })
  state = memory.summary()
  assert.equal(state.total, 3)
  assert.equal(state.userCount, 2)
  prompt = ownerMemory[0].text()
  assert.match(prompt, /любимый чай/)
  assert.ok(!prompt.includes(question), 'новый текущий вопрос не цитируется')
  assert.equal(prompt.split('</valera-memory>').length - 1, 1)

  // Финальный ответ снова попадает в журнал и в зеркало, а выключение очищает промпт.
  await emit('session/event', { id: SESSION }, { type: 'assistant/message', seq: 31, data: { interrupted: false, message: { content: [{ type: 'text', text: reply }] } } })
  assert.equal(memory.summary().total, 4)
  assert.equal(memory.summary().assistantCount, 2)
  await memory.flush()
  assert.equal(mirrored.length, 4)
  http = await call('/assistant/memory', { token })
  assert.equal(http.status, 200)
  assert.equal(http.json.total, 4)
  assert.equal(http.json.mnemon.mirrored, 4)
  await call('/assistant/memory', { method: 'POST', token, body: { enabled: false } })
  assert.equal(ownerMemory[0].text(), '')
  await call('/assistant/memory', { method: 'POST', token, body: { enabled: true } })

  // Выгрузка плагина снимает секцию со свежего контекста и закрывает журнал.
  for (const dispose of disposers.splice(0).reverse()) await dispose()
  disposed = true
  assert.equal(ownerSections.filter(section => section.name === VALERA_MEMORY_SECTION).length, 0)
})
