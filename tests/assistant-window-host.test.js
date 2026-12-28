import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAssistantMemory } from '../lib/assistant-memory.js'
import { VALERA_ROUTING_SECTION, VALERA_SEND_TOOL } from '../lib/chat-bridge.js'

const SESSION = 'valera-window-host-session'
const LOCAL = { host: '127.0.0.1:52189', origin: 'http://127.0.0.1:52189', 'sec-fetch-site': 'same-origin' }

const waitFor = async (predicate, message) => {
  for (let i = 0; i < 100; i += 1) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 20)) }
  assert.fail(message || 'условие не наступило')
}

test('окно Валеры из плагина: открытие, чаты, ход, мост только к выбранному чату, память и остановка', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'valera-window-host-'))
  const oldHome = process.env.DSH_HOME
  const oldWorkdir = process.env.VOICE_ASSISTANT_WORKDIR
  process.env.DSH_HOME = home
  process.env.VOICE_ASSISTANT_WORKDIR = join(home, 'assistant')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'voice-assistant-session.json'), JSON.stringify({ sessionId: SESSION }))

  const disposers = []
  const listeners = new Map()
  const routes = new Map()
  const definitions = new Map()
  let disposed = false
  const memory = createAssistantMemory({ dir: join(home, 'voice-assistant-memory'), mirror: false, now: () => 1700000000000 })

  const sections = []
  function makeAgent(id) {
    const guards = []
    const restrictions = []
    const agent = {
      id, status: 'idle', followups: [], cancelled: 0, _idle: null,
      ctx: {
        systemPrompt: {
          section(section) {
            sections.push(section)
            return () => { const at = sections.indexOf(section); if (at >= 0) sections.splice(at, 1) }
          },
        },
        tools: {
          restrict(spec) { restrictions.push(spec); return () => {} },
          guard(fn) { guards.push(fn); return () => {} },
        },
      },
      async followup(input) { this.followups.push(input); this.status = 'running'; return { queued: true } },
      whenIdle() { return new Promise(resolve => { this._idle = () => { this.status = 'idle'; resolve() } }) },
      cancel() { this.cancelled += 1; this.status = 'idle'; if (this._idle) this._idle(); return true },
      async dispose() { this.wasDisposed = true },
      state: { guards, restrictions },
    }
    return agent
  }
  const assistantAgent = makeAgent(SESSION)
  const resumed = new Map()
  const resumeCalls = []
  const agentsService = {
    async resume(input) {
      const id = input.resumeSessionId
      resumeCalls.push(id)
      if (id === SESSION) return { agent: assistantAgent, session: assistantAgent, dispose: async () => {} }
      if (resumed.has(id)) return resumed.get(id)
      const agent = makeAgent(id)
      const handle = { agent, session: agent, dispose: async () => { agent.wasDisposed = true } }
      resumed.set(id, handle)
      return handle
    },
    async get() { return undefined },
    async create() { throw new Error('в этом сценарии сохранённая сессия должна возобновиться') },
  }
  const sessionQuery = {
    async listSessions() {
      return [
        { header: { id: 'chat-work', cwd: 'C:\\Projects\\Reporting', createdAt: 100 } },
        { header: { id: 'chat-trip', cwd: 'C:\\Projects\\Trip', createdAt: 200 } },
        { header: { id: SESSION, cwd: 'C:\\Projects\\Assistant', createdAt: 300 } },
        { header: { id: 'subagent-1', cwd: 'C:\\Projects\\Reporting', origin: 'subagent', createdAt: 400 } },
        { header: { id: 'child-1', cwd: 'C:\\Projects\\Reporting', parentSession: 'chat-work', createdAt: 500 } },
      ]
    },
    async readTitleSnapshots(ids) {
      const titles = { 'chat-work': ['Отчёт для Ивана', 700], 'chat-trip': ['Поездка в Сочи', 600] }
      return ids.map(id => ({ status: 'fulfilled', value: { session: { id }, title: { title: titles[id]?.[0] || '', updatedAt: titles[id]?.[1] || 0 } } }))
    },
  }

  const ctx = {
    effect(callback) { const dispose = callback(); if (typeof dispose === 'function') disposers.push(dispose) },
    inject(names, callback) {
      if (names.includes('workspaceRegistry') || names.includes('speechToText')) return
      const scoped = {}
      if (names.includes('tools')) scoped.tools = { register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name) } }
      if (names.includes('agents')) scoped.agents = agentsService
      if (names.includes('sessionQuery')) scoped.sessionQuery = sessionQuery
      if (names.includes('sessionTitle')) scoped.sessionTitle = { rename() {} }
      if (names.includes('agentDefaultModel')) scoped.agentDefaultModel = { currentSelection: () => undefined }
      const dispose = callback(scoped)
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    on(name, callback) {
      const set = listeners.get(name) ?? new Set(); set.add(callback); listeners.set(name, set)
      return () => set.delete(callback)
    },
    webServer: { register(route) { routes.set(route.path, route); return () => { if (routes.get(route.path) === route) routes.delete(route.path) } } },
  }
  async function emit(name, ...args) { for (const callback of [...(listeners.get(name) ?? [])]) await callback(...args) }
  let finishResponse
  async function call(path, { method = 'GET', token, body } = {}) {
    const route = routes.get('/voice-dialog' + path)
    assert.ok(route, 'маршрут зарегистрирован: ' + path)
    const request = new EventEmitter()
    request.method = method; request.url = '/voice-dialog' + path; request.headers = { ...LOCAL }; request.socket = { remoteAddress: '127.0.0.1' }
    if (token) request.headers['x-voice-token'] = token
    if (body !== undefined) request.headers['content-type'] = 'application/json'
    const done = new Promise(resolve => { finishResponse = resolve })
    const response = { status: 0, headers: {}, text: '', writeHead(status, headers) { this.status = status; this.headers = headers }, end(chunk) { this.text = chunk === undefined ? '' : Buffer.from(chunk).toString('utf8'); finishResponse() } }
    const pending = route.handler(request, response)
    setImmediate(() => { if (body !== undefined) request.emit('data', Buffer.from(JSON.stringify(body), 'utf8')); request.emit('end') })
    await pending; await done
    let json = null; try { json = JSON.parse(response.text) } catch { /* не JSON */ }
    return { status: response.status, json, text: response.text }
  }

  let launchedUrl = ''
  const launchCalls = []
  let windowBase = ''
  let windowToken = ''
  async function windowApi(path, options = {}) {
    const headers = { authorization: 'Bearer ' + windowToken }
    if (options.body !== undefined) headers['content-type'] = 'application/json'
    const response = await fetch(windowBase + path, { method: options.method || 'GET', headers, body: options.body === undefined ? undefined : JSON.stringify(options.body), signal: AbortSignal.timeout(5000) })
    const text = await response.text(); let json = null; try { json = JSON.parse(text) } catch { /* не JSON */ }
    return { status: response.status, json, text, headers: response.headers }
  }

  t.after(async () => {
    if (!disposed) {
      disposed = true
      for (const dispose of disposers.splice(0).reverse()) { try { await dispose() } catch { /* уже снято */ } }
    }
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome
    if (oldWorkdir === undefined) delete process.env.VOICE_ASSISTANT_WORKDIR; else process.env.VOICE_ASSISTANT_WORKDIR = oldWorkdir
    rmSync(home, { recursive: true, force: true })
  })

  const { apply } = await import(new URL('../index.js', import.meta.url).href + '?window-host=' + Date.now())
  apply(ctx, { assistantMemory: memory, launchAssistantWindow: async (url, options) => { launchedUrl = url; launchCalls.push({ url, options }); return { launched: true } } })
  const hello = await call('/handshake')
  assert.equal(hello.status, 200)
  const hostToken = hello.json.token
  let host = await call('/assistant/window/open', { method: 'POST', token: hostToken })
  assert.equal(host.status, 200)
  assert.deepEqual(host.json, { ok: true, launched: true })
  assert.ok(launchedUrl.startsWith('http://127.0.0.1:'))
  windowBase = new URL(launchedUrl).origin
  windowToken = new URLSearchParams(new URL(launchedUrl).hash.slice(1)).get('token')
  assert.ok(windowToken && windowToken.length >= 16)
  let page = await fetch(windowBase + '/')
  assert.equal(page.status, 200)
  assert.match(await page.text(), /Валера/)

  // Маленькое окно-капибара открывается тем же локальным сервером с тем же токеном.
  let companionLaunch = await call('/assistant/companion/open', { method: 'POST', token: hostToken })
  assert.equal(companionLaunch.status, 200)
  assert.deepEqual(companionLaunch.json, { ok: true, launched: true })
  const companionCall = launchCalls.at(-1)
  assert.ok(companionCall.url.includes('/companion#token='))
  assert.deepEqual(companionCall.options, { width: 430, height: 720, profile: 'companion-profile' })
  page = await fetch(windowBase + '/companion')
  assert.equal(page.status, 200)
  assert.match(await page.text(), /капибара/)
  for (const asset of ['/companion.css', '/companion.js']) assert.equal((await fetch(windowBase + asset)).status, 200)
  let companion = await windowApi('/api/companion/state')
  assert.equal(companion.status, 200)
  assert.equal(companion.json.companion, 'капибара')
  assert.deepEqual(companion.json.cards, [])
  assert.deepEqual(companion.json.plans, [])

  let state = await windowApi('/api/state')
  assert.equal(state.status, 200)
  assert.equal(state.json.name, 'Валера')
  assert.equal(state.json.busy, false)
  assert.deepEqual(state.json.messages, [])
  let chats = await windowApi('/api/chats')
  assert.equal(chats.status, 200)
  assert.equal(chats.json.available, true)
  assert.deepEqual(chats.json.chats.map(chat => chat.id), ['chat-work', 'chat-trip'])
  assert.deepEqual(chats.json.chats.map(chat => chat.title), ['Отчёт для Ивана', 'Поездка в Сочи'])
  assert.ok(!chats.json.chats.some(chat => chat.id === SESSION), 'чат самого Валеры не предлагается адресатом')

  // Настройки, голос и память теперь доступны только через API этого окна.
  // Предпочтения хранятся в DSH_HOME и переживают перезагрузку плагина.
  let preferences = await windowApi('/api/preferences')
  assert.equal(preferences.status, 200)
  assert.deepEqual(preferences.json, { ok: true, preferences: {} })
  const wantedPreferences = { mode: 'voice', wakeEnabled: true, tts: 'silero', voice: 'baya', microOn: false }
  preferences = await windowApi('/api/preferences', { method: 'POST', body: wantedPreferences })
  assert.equal(preferences.status, 200)
  assert.deepEqual(preferences.json.preferences, wantedPreferences)
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'voice-assistant-preferences.json'), 'utf8')), wantedPreferences)
  preferences = await windowApi('/api/preferences')
  assert.deepEqual(preferences.json.preferences, wantedPreferences)

  let profile = await windowApi('/api/host/assistant')
  assert.equal(profile.status, 200)
  assert.ok(typeof profile.json.persona === 'string' && profile.json.persona.length > 0)
  let changedProfile = await windowApi('/api/host/assistant', { method: 'POST', body: { facts: 'Любит чай с мятой.' } })
  assert.equal(changedProfile.status, 200)
  assert.equal(changedProfile.json.facts, 'Любит чай с мятой.')
  assert.equal(JSON.parse(readFileSync(join(home, 'voice-assistant.json'), 'utf8')).facts, 'Любит чай с мятой.')

  let memoryState = await windowApi('/api/host/assistant/memory')
  assert.equal(memoryState.status, 200)
  assert.equal(memoryState.json.enabled, true)
  memoryState = await windowApi('/api/host/assistant/memory', { method: 'POST', body: { enabled: false } })
  assert.equal(memoryState.status, 200)
  assert.equal(memoryState.json.enabled, false)
  memoryState = await windowApi('/api/host/assistant/memory', { method: 'POST', body: { enabled: true } })
  assert.equal(memoryState.status, 200)
  assert.equal(memoryState.json.enabled, true)

  // Маршруты подтверждений требуют свидетельство интерфейса. Мост из окна
  // обязан передать его в обработчик, иначе голосовой вызов /pending падал бы.
  let pendingActions = await windowApi('/api/voice/pending')
  assert.equal(pendingActions.status, 200)
  assert.deepEqual(pendingActions.json, { actions: [] })
  const staleDecision = await windowApi('/api/voice/decision', { method: 'POST', body: { id: 1, nonce: 'нет-такого', approved: true } })
  assert.equal(staleDecision.status, 409)
  assert.equal(staleDecision.json.error, 'stale action')

  // Ход из отдельного окна: сообщение уходит агенту Валеры, выбранные адресаты фиксируются на ход.
  const task = 'Передай в рабочий чат, что встреча перенесена на пятницу.'
  let res = await windowApi('/api/message', { method: 'POST', body: { text: task, targetIds: ['chat-work'] } })
  assert.equal(res.status, 200)
  assert.equal(res.json.accepted, true)
  assert.deepEqual(res.json.targetIds, ['chat-work'])
  assert.equal(res.json.sessionId, SESSION)
  assert.equal(assistantAgent.followups.length, 1)
  assert.deepEqual(assistantAgent.followups[0], { content: [{ type: 'text', text: task }], source: { kind: 'user' } })
  res = await windowApi('/api/message', { method: 'POST', body: { text: 'Не должно пройти, пока идёт ход', targetIds: [] } })
  assert.equal(res.status, 409)
  assert.equal(assistantAgent.followups.length, 1)

  const routingSection = sections.find(section => section.name === VALERA_ROUTING_SECTION)
  assert.ok(routingSection, 'динамическая секция маршрутизации добавлена агенту Валеры')
  let routingText = routingSection.text()
  assert.ok(routingText.includes('chat-work') && routingText.includes('Отчёт для Ивана'))
  assert.ok(!routingText.includes('chat-trip') && !routingText.includes('Поездка в Сочи'), 'невыбранный чат не попадает в подсказку')
  assert.ok(sections.some(section => section.name === 'assistant:memory'), 'память Валеры остаётся подключённой')
  assert.equal(sections.filter(section => section.name === VALERA_ROUTING_SECTION).length, 1)

  // Реплика пользователя сохраняется памятью и не задваивается в ленте окна.
  await emit('session/event', { id: SESSION }, { type: 'user/message', seq: 7, data: { source: { kind: 'user' }, content: [{ type: 'text', text: task }] } })
  state = await windowApi('/api/state')
  assert.equal(state.json.busy, true)
  assert.equal(state.json.memory.total, 1)
  assert.equal(state.json.messages.length, 1)
  assert.equal(state.json.messages[0].role, 'user')
  assert.equal(state.json.messages[0].text, task)

  // Модель вызывает мост. Только выбранный чат получает поручение; чужой id отклоняется.
  const sendTool = definitions.get(VALERA_SEND_TOOL)
  assert.ok(sendTool, 'инструмент моста зарегистрирован в реестре хоста')
  const messages = [
    { chatId: 'chat-work', text: 'Подготовь отчёт к пятнице и пришли мне.' },
    { chatId: 'chat-trip', text: 'Этот чат не выбирали.' },
  ]
  let toolResult = await sendTool.execute({ messages }, { signal: new AbortController().signal })
  assert.match(toolResult.content, /Отправлено в чат «Отчёт для Ивана»/)
  assert.match(toolResult.content, /не выбран пользователем/)
  assert.match(toolResult.content, /Не придумывай ответы других чатов/)
  assert.ok(!resumeCalls.includes('chat-trip'), 'невыбранный чат даже не возобновляется')
  const workHandle = resumed.get('chat-work')
  assert.ok(workHandle, 'выбранный чат возобновлён через штатный agents.resume')
  assert.equal(workHandle.agent.followups.length, 1)
  assert.deepEqual(workHandle.agent.followups[0], { content: [{ type: 'text', text: messages[0].text }], source: { kind: 'user' } })
  let dispatch = await windowApi('/api/state')
  assert.equal(dispatch.json.dispatches.length, 1)
  assert.equal(dispatch.json.dispatches[0].chatId, 'chat-work')
  assert.equal(dispatch.json.dispatches[0].ok, true)
  assert.equal(dispatch.json.dispatches[0].project, 'Reporting')
  // Повторный вызов с тем же текстом не дублирует поручение и не пишет чужому чату.
  toolResult = await sendTool.execute({ messages }, { signal: new AbortController().signal })
  assert.match(toolResult.content, /уже отправлено/)
  assert.equal(workHandle.agent.followups.length, 1)
  assert.ok(!resumed.has('chat-trip'))

  // Конец хода снимает разрешение моста; вне окна инструмент недоступен.
  assistantAgent._idle()
  await waitFor(() => routingSection.text() === '', 'маршрутизация должна сняться после whenIdle')
  state = await windowApi('/api/state')
  assert.equal(state.json.busy, false)
  assert.equal(state.json.dispatches.length, 1)
  toolResult = await sendTool.execute({ messages: [{ chatId: 'chat-work', text: 'Ещё одно' }] }, {})
  assert.match(toolResult.content, /сейчас недоступна/)
  assert.equal(workHandle.agent.followups.length, 1)

  await emit('session/event', { id: SESSION }, { type: 'assistant/message', seq: 8, data: { interrupted: false, message: { content: [{ type: 'text', text: 'Готово: поручение передано в рабочий чат.' }] } } })
  state = await windowApi('/api/state')
  assert.deepEqual(state.json.messages.map(item => item.role), ['user', 'assistant'])
  assert.equal(state.json.memory.total, 2)

  // Второй ход: выбран другой чат; «Стоп» отменяет штатный ход агента и сразу закрывает маршрут.
  res = await windowApi('/api/message', { method: 'POST', body: { text: 'Что по поездке?', targetIds: ['chat-trip'] } })
  assert.equal(res.status, 200)
  const routingTrip = routingSection.text()
  assert.ok(routingTrip.includes('chat-trip') && !routingTrip.includes('chat-work'))
  res = await windowApi('/api/cancel', { method: 'POST' })
  assert.equal(res.status, 200)
  assert.equal(res.json.ok, true)
  assert.equal(res.json.interrupted, true)
  assert.equal(assistantAgent.cancelled, 1)
  assert.equal(routingSection.text(), '')
  assert.equal(workHandle.agent.followups.length, 1)

  // Даже с выключенной памятью текущий диалог показывается окну — из летучего буфера.
  memory.setEnabled(false)
  await emit('session/event', { id: SESSION }, { type: 'user/message', seq: 9, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Это не попадёт в долгую память.' }] } })
  state = await windowApi('/api/state')
  assert.equal(state.json.memory.enabled, false)
  assert.equal(state.json.memory.total, 2)
  assert.deepEqual(state.json.messages.map(item => item.role), ['user', 'assistant', 'user'])
  assert.equal(state.json.messages.at(-1).text, 'Это не попадёт в долгую память.')

  // События обычного чата (не Валеры) превращаются в план и итоговую карточку.
  const ordinary = { id: 'chat-work', header: { id: 'chat-work', cwd: 'C:\\Projects\\Reporting' } }
  await emit('session/event', ordinary, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  await emit('session/event', ordinary, { type: 'user/message', seq: 2, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'Собери отчёт по продажам' }] } })
  await emit('session/event', ordinary, { type: 'todo/write', seq: 3, data: { turn: 1, todos: [{ content: 'Собрать цифры', status: 'in_progress' }, { content: 'Сверить итоги', status: 'pending' }] } })
  companion = await windowApi('/api/companion/state')
  assert.equal(companion.json.cards.length, 0)
  assert.equal(companion.json.plans.length, 1)
  assert.equal(companion.json.plans[0].turnOpen, true)
  assert.equal(companion.json.plans[0].pendingCount, 2)
  assert.equal(companion.json.plans[0].chatTitle, 'Отчёт для Ивана')
  await emit('session/event', ordinary, { type: 'assistant/message', seq: 4, data: { turn: 1, interrupted: false, message: { content: [{ type: 'text', text: '## Готово\n**Отчёт собран** и проверен.' }] } } })
  await emit('session/event', ordinary, { type: 'turn/end', seq: 5, data: { turn: 1, reason: { kind: 'completed' } } })
  companion = await windowApi('/api/companion/state')
  assert.equal(companion.json.cards.length, 1)
  assert.equal(companion.json.cards[0].summary, 'Готово Отчёт собран и проверен.')
  assert.equal(companion.json.cards[0].request, 'Собери отчёт по продажам')
  assert.equal(companion.json.plans[0].turnOpen, false)
  // Чат самой Валеры и делегированные сессии в ленту капибары не попадают.
  await emit('session/event', { id: SESSION }, { type: 'turn/end', seq: 101, data: { turn: 9, reason: { kind: 'completed' } } })
  await emit('session/event', { id: 'subagent-x', header: { origin: 'subagent' } }, { type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'completed' } } })
  const afterIgnored = await windowApi('/api/companion/state')
  assert.equal(afterIgnored.json.cards.length, 1)

  host = await call('/status', { token: hostToken })
  assert.equal(host.status, 200)
  assert.equal(host.json.assistantWindow.open, true)
  assert.equal(host.json.assistantWindow.pendingDispatches, 1)
  assert.equal(host.json.assistantCompanion.cards, 1)
  assert.equal(host.json.assistantCompanion.plans, 1)

  for (const dispose of disposers.splice(0).reverse()) await dispose()
  disposed = true
  assert.equal(sections.filter(section => section.name === VALERA_ROUTING_SECTION).length, 0)
  await waitFor(async () => {
    try { await fetch(windowBase + '/api/state', { headers: { authorization: 'Bearer ' + windowToken }, signal: AbortSignal.timeout(1000) }); return false }
    catch { return true }
  }, 'сервер отдельного окна должен закрыться при выгрузке плагина')
})
