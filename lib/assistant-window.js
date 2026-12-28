/**
 * Небольшой отдельный HTTP-сервер для родного окна Валеры.
 *
 * Он не зависит от входа в веб-интерфейс DSH: слушает только loopback,
 * отдаёт одну статическую страницу и принимает API лишь с секретным
 * токеном из фрагмента адреса. Фрагмент не уходит на сервер и не попадает в
 * журналы запросов.
 */
import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'web')
const MAX_BODY = 64 * 1024
const MAX_TEXT = 12000
const MAX_TARGETS = 20
const SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin',
})
const FILES = new Map([
  ['/', ['valera.html', 'text/html; charset=utf-8']],
  ['/app.css', ['valera.css', 'text/css; charset=utf-8']],
  ['/app.js', ['valera.js', 'text/javascript; charset=utf-8']],
  // Голосовой контроллер и панель настроек переехали из основного интерфейса
  // DSH сюда: отдельное окно — единственное место для голоса и настроек Валеры.
  ['/voice-core.js', ['voice-core.js', 'text/javascript; charset=utf-8']],
  ['/voice-ui.js', ['voice-ui.js', 'text/javascript; charset=utf-8']],
  // Маленькое окно капибары-компаньона живёт на том же loopback-сервере
  // и с тем же секретным токеном: отдельный вход в DSH ей не нужен.
  ['/companion', ['companion.html', 'text/html; charset=utf-8']],
  ['/companion.css', ['companion.css', 'text/css; charset=utf-8']],
  ['/companion.js', ['companion.js', 'text/javascript; charset=utf-8']],
])

export class WindowHttpError extends Error {
  constructor(status, message) {
    super(message)
    this.name = 'WindowHttpError'
    this.status = status
  }
}

function sameSecret(provided, expected) {
  if (typeof provided !== 'string') return false
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function sendJson(response, status, value, extra = {}) {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  response.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    ...extra,
  })
  response.end(body)
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let finished = false
    const cleanup = () => {
      request.off('data', onData)
      request.off('end', onEnd)
      request.off('error', onError)
      request.off('aborted', onAborted)
    }
    const fail = (error) => {
      if (finished) return
      finished = true
      cleanup()
      reject(error)
    }
    function onData(chunk) {
      total += chunk.length
      if (total > MAX_BODY) {
        fail(new WindowHttpError(413, 'Слишком большой запрос: допустимо не больше 64 КБ'))
        request.resume()
        return
      }
      chunks.push(chunk)
    }
    function onEnd() {
      if (finished) return
      let value
      try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
      catch { fail(new WindowHttpError(400, 'Ожидался корректный JSON')); return }
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        fail(new WindowHttpError(400, 'Ожидался JSON-объект'))
        return
      }
      finished = true
      cleanup()
      resolve(value)
    }
    function onError(error) { fail(error) }
    function onAborted() { fail(new WindowHttpError(400, 'Запрос оборван')) }
    request.on('data', onData)
    request.on('end', onEnd)
    request.on('error', onError)
    request.on('aborted', onAborted)
  })
}

/**
 * @param {object} options
 * @param {() => object | Promise<object>} options.getState состояние окна
 * @param {() => object | Promise<object>} options.listChats список адресатов
 * @param {(input: {text: string, targetIds: string[]}) => object | Promise<object>} options.submit
 * @param {() => object | Promise<object>} options.cancel
 * @param {() => object | Promise<object>} [options.getCompanionState] снимок капибары
 * @param {() => object | Promise<object>} [options.getPreferences] сохранённые настройки голоса
 * @param {(input: object) => object | Promise<object>} [options.setPreferences] сохранить настройки голоса
 * @param {(request: object, response: object, originalUrl: string) => unknown} [options.forwardHost]
 *   мост к уже существующим loopback-маршрутам хоста (голос, профиль, память).
 * @param {string} [options.staticDir] каталог valera.html/css/js
 * @param {string} [options.token] для тестов; иначе случайные 256 бит
 * @param {string} [options.host] только 127.0.0.1
 * @param {number} [options.port] 0 — свободный порт
 */
export function createAssistantWindow(options = {}) {
  const host = options.host === undefined ? '127.0.0.1' : options.host
  if (host !== '127.0.0.1') throw new TypeError('Окно Валеры слушает только 127.0.0.1')
  for (const name of ['getState', 'listChats', 'submit', 'cancel']) {
    if (typeof options[name] !== 'function') throw new TypeError('createAssistantWindow: нужна функция ' + name)
  }
  const staticDir = options.staticDir || WEB_DIR
  const token = typeof options.token === 'string' && options.token.length >= 16
    ? options.token
    : randomBytes(32).toString('base64url')
  let server = null
  let info = null
  let starting = null
  let closing = null
  const sockets = new Set()

  async function start() {
    if (info) return info
    if (closing) await closing
    if (starting) return starting
    starting = new Promise((resolve, reject) => {
      const candidate = createServer({ maxHeaderSize: 16384 }, (request, response) => {
        handle(request, response).catch((error) => {
          try {
            if (!response.headersSent) {
              if (error instanceof WindowHttpError) sendJson(response, error.status, { ok: false, error: error.message })
              else sendJson(response, 500, { ok: false, error: 'Внутренняя ошибка окна' })
            } else response.destroy()
          } catch { /* соединение уже закрыто */ }
        })
      })
      candidate.on('connection', (socket) => {
        sockets.add(socket)
        socket.on('close', () => sockets.delete(socket))
      })
      const onStartError = (error) => {
        starting = null
        server = null
        reject(error)
      }
      candidate.once('error', onStartError)
      candidate.listen(Number.isInteger(options.port) ? options.port : 0, host, () => {
        candidate.off('error', onStartError)
        candidate.on('error', () => { /* ошибка отдельного запроса не роняет агента */ })
        const address = candidate.address()
        const port = address && typeof address === 'object' ? address.port : 0
        if (!port) { onStartError(new Error('Не удалось определить порт окна')); candidate.close(); return }
        const origin = 'http://' + host + ':' + port
        server = candidate
        info = {
          origin, port,
          url: origin + '/#token=' + encodeURIComponent(token),
          companionUrl: origin + '/companion#token=' + encodeURIComponent(token),
        }
        starting = null
        resolve(info)
      })
    })
    return starting
  }

  async function stop() {
    starting = null
    if (closing) return closing
    const current = server
    server = null
    info = null
    for (const socket of sockets) { try { socket.destroy() } catch { /* уже закрыт */ } }
    sockets.clear()
    if (!current) return
    closing = new Promise((resolve) => {
      try { current.close(() => { closing = null; resolve() }) }
      catch { closing = null; resolve() }
    })
    await closing
  }

  function authorized(request) {
    const header = request.headers.authorization
    const prefix = 'Bearer '
    if (typeof header !== 'string' || !header.startsWith(prefix)) return false
    return sameSecret(header.slice(prefix.length), token)
  }

  async function handle(request, response) {
    const current = info
    if (!current) { sendJson(response, 503, { ok: false, error: 'Окно ещё не готово' }); return }
    if (request.headers.host !== host + ':' + current.port) { sendJson(response, 403, { ok: false, error: 'forbidden' }); return }
    const remote = String(request.socket?.remoteAddress ?? '')
    if (remote !== host && remote !== '::ffff:' + host) { sendJson(response, 403, { ok: false, error: 'forbidden' }); return }
    let pathname = ''
    let search = ''
    try { const incoming = new URL(String(request.url || '/'), current.origin); pathname = incoming.pathname; search = incoming.search }
    catch { sendJson(response, 400, { ok: false, error: 'Некорректный адрес' }); return }
    const method = String(request.method || 'GET').toUpperCase()

    if (!pathname.startsWith('/api/')) {
      const asset = FILES.get(pathname)
      if (!asset) { sendJson(response, 404, { ok: false, error: 'not found' }); return }
      if (method !== 'GET' && method !== 'HEAD') { sendJson(response, 405, { ok: false, error: 'method not allowed' }, { Allow: 'GET, HEAD' }); return }
      let body
      try { body = readFileSync(join(staticDir, asset[0])) }
      catch { sendJson(response, 404, { ok: false, error: 'not found' }); return }
      response.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': asset[1], 'Content-Length': body.length })
      response.end(method === 'HEAD' ? undefined : body)
      return
    }

    if (!authorized(request)) {
      sendJson(response, 401, { ok: false, error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer realm="valera"' })
      return
    }
    const originHeader = request.headers.origin
    if (originHeader !== undefined && originHeader !== current.origin) {
      sendJson(response, 403, { ok: false, error: 'forbidden' }); return
    }

    if (pathname === '/api/state') {
      if (method !== 'GET') { sendJson(response, 405, { ok: false, error: 'method not allowed' }, { Allow: 'GET' }); return }
      const state = await options.getState()
      sendJson(response, 200, { ok: true, ...(state || {}) })
      return
    }
    if (pathname === '/api/companion/state') {
      if (method !== 'GET') { sendJson(response, 405, { ok: false, error: 'method not allowed' }, { Allow: 'GET' }); return }
      if (typeof options.getCompanionState !== 'function') { sendJson(response, 404, { ok: false, error: 'not found' }); return }
      const state = await options.getCompanionState()
      sendJson(response, 200, { ok: true, ...(state || {}) })
      return
    }
    if (pathname === '/api/chats') {
      if (method !== 'GET') { sendJson(response, 405, { ok: false, error: 'method not allowed' }, { Allow: 'GET' }); return }
      const chats = await options.listChats()
      sendJson(response, 200, { ok: true, ...(chats || {}) })
      return
    }
    if (pathname === '/api/message') {
      if (method !== 'POST') { sendJson(response, 405, { ok: false, error: 'method not allowed' }, { Allow: 'POST' }); return }
      if (String(request.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') {
        sendJson(response, 415, { ok: false, error: 'Нужен Content-Type: application/json' }); return
      }
      const payload = await readJson(request)
      const text = typeof payload.text === 'string' ? payload.text.trim() : ''
      if (text === '') throw new WindowHttpError(400, 'Сообщение пустое')
      if (text.length > MAX_TEXT) throw new WindowHttpError(413, 'Сообщение длиннее ' + MAX_TEXT + ' символов')
      let targetIds = []
      if (payload.targetIds !== undefined) {
        if (!Array.isArray(payload.targetIds) || payload.targetIds.some(id => typeof id !== 'string')) {
          throw new WindowHttpError(400, 'targetIds должен быть массивом строк')
        }
        targetIds = [...new Set(payload.targetIds.map(id => id.trim()).filter(Boolean))]
        if (targetIds.length > MAX_TARGETS) throw new WindowHttpError(400, 'Выбрано слишком много чатов')
      }
      const result = await options.submit({ text, targetIds })
      sendJson(response, 200, { ok: true, ...(result || {}) })
      return
    }
    if (pathname === '/api/cancel') {
      if (method !== 'POST') { sendJson(response, 405, { ok: false, error: 'method not allowed' }, { Allow: 'POST' }); return }
      const result = await options.cancel()
      sendJson(response, 200, { ok: true, ...(result || {}) })
      return
    }
    if (pathname === '/api/preferences') {
      if (method === 'GET') {
        if (typeof options.getPreferences !== 'function') { sendJson(response, 404, { ok: false, error: 'not found' }); return }
        sendJson(response, 200, { ok: true, preferences: await options.getPreferences() }); return
      }
      if (method !== 'POST') { sendJson(response, 405, { ok: false, error: 'method not allowed' }, { Allow: 'GET, POST' }); return }
      if (String(request.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') {
        sendJson(response, 415, { ok: false, error: 'Нужен Content-Type: application/json' }); return
      }
      if (typeof options.setPreferences !== 'function') { sendJson(response, 404, { ok: false, error: 'not found' }); return }
      const payload = await readJson(request)
      sendJson(response, 200, { ok: true, preferences: await options.setPreferences(payload) }); return
    }
    // Голосовой ввод в отдельном окне идёт по тому же пути, что и текстовая
    // просьба: с выбранными адресатами и без записи в обычный чат DSH.
    // Остальные голосовые маршруты проксируются хосту без разбора тела —
    // там есть потоковые двоичные данные.
    if (pathname === '/api/voice/converse') {
      if (method !== 'POST') { sendJson(response, 405, { ok: false, error: 'method not allowed' }, { Allow: 'POST' }); return }
      if (String(request.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') {
        sendJson(response, 415, { ok: false, error: 'Нужен Content-Type: application/json' }); return
      }
      const payload = await readJson(request)
      const text = typeof payload.text === 'string' ? payload.text.trim() : ''
      if (text === '') throw new WindowHttpError(400, 'Сообщение пустое')
      if (text.length > MAX_TEXT) throw new WindowHttpError(413, 'Сообщение длиннее ' + MAX_TEXT + ' символов')
      let targetIds = []
      if (payload.targetIds !== undefined) {
        if (!Array.isArray(payload.targetIds) || payload.targetIds.some(id => typeof id !== 'string')) {
          throw new WindowHttpError(400, 'targetIds должен быть массивом строк')
        }
        targetIds = [...new Set(payload.targetIds.map(id => id.trim()).filter(Boolean))]
        if (targetIds.length > MAX_TARGETS) throw new WindowHttpError(400, 'Выбрано слишком много чатов')
      }
      const result = await options.submit({ text, targetIds })
      sendJson(response, 200, { ok: true, ...(result || {}) }); return
    }
    if (pathname === '/api/voice/handshake') {
      // Внутренний токен контроллера нужен только его HTTP-обёртке. Настоящая
      // граница аутентификации — Bearer-токен окна, уже проверенный выше.
      if (method !== 'GET') { sendJson(response, 405, { ok: false, error: 'method not allowed' }, { Allow: 'GET' }); return }
      sendJson(response, 200, { token: 'valera-window' }); return
    }
    if (typeof options.forwardHost === 'function' && (pathname.startsWith('/api/voice/') || pathname.startsWith('/api/host/'))) {
      const from = pathname.startsWith('/api/voice/') ? '/api/voice/' : '/api/host/'
      const original = '/voice-dialog/' + pathname.slice(from.length) + search
      await options.forwardHost(request, response, original); return
    }
    sendJson(response, 404, { ok: false, error: 'not found' })
  }

  return { start, stop }
}
