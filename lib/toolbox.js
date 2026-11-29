/**
 * Реестр инструментов ассистента: единственное место, где известно, какие
 * действия с компьютером существуют, чего они стоят человеку (тир) и сколько
 * они имеют права сказать и работать.
 *
 * У реестра три обязанности, и все три — про ограничения, а не про удобство:
 *
 *   1. **Регистрация.** Инструмент описывается один раз: имя для модели,
 *      параметры JSON-Schema, тир подтверждения, лимит вывода, таймаут.
 *   2. **Выполнение.** `run()` не бросает: любой исход — это
 *      `{ ok, content, metadata, latencyMs, error? }`. Вывод обрезается,
 *      работа ограничена по времени (`Promise.race` + `AbortController`),
 *      каждый исход, включая отказ и таймаут, уходит в журнал.
 *   3. **Модель.** `definitions()` отдаёт определения в том виде, в каком их
 *      принимает штатный реестр хоста (`ctx.tools.register()`): сырое
 *      JSON-Schema-определение, без импорта `@deepseek-ai/dsh-tools`. Так же
 *      приходят инструменты MCP, и так же плагин, установленный junction'ом,
 *      обходится без пакетов внутри `node_modules`.
 *
 * Политика разрешений (`createApprovalPolicy`) живёт рядом, потому что она
 * читает ровно эти тиры: `trivial` проходит молча, всё выше — только по
 * сохранённому «всегда разрешаю» либо после «да» в очереди подтверждений.
 *
 * Разрешение привязывается к **действию**, а не к имени инструмента: ключ —
 * `permissionKey(name, fingerprint)`, где отпечаток считается по аргументам.
 * «Да» на запись одного файла не открывает запись другого.
 *
 * Снимки экрана — не архив: `pruneScreenshots` убирает всё старше суток и всё,
 * что вышло за предел в 200 файлов, ещё до сохранения нового снимка.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdirSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ALWAYS_APPROVE, ALWAYS_DENY, TIERS, permissionKey } from './approvals.js'

const HERE = dirname(fileURLToPath(import.meta.url))

/** Скрипт снимка экрана: PowerShell 5.1, только ASCII, JSON в stdout. */
export const SCREENSHOT_SCRIPT = join(HERE, 'pc', 'screenshot.ps1')

/** Сколько символов вывода инструмента по умолчанию доходит до модели. */
export const DEFAULT_MAX_OUTPUT_CHARS = 4096
/** Сколько по умолчанию ждём инструмент, прежде чем сказать «не успел». */
export const DEFAULT_TIMEOUT_MS = 10_000
/** Предел одного вывода PowerShell, который мы готовы прочитать в память. */
const STDOUT_LIMIT_BYTES = 1024 * 1024
const POWERSHELL = 'powershell.exe'
/** Свои инструменты плагина: по префиксу политика узнаёт их даже без реестра. */
const OWN_PREFIX = 'pc_'
const NAME_PATTERN = /^[a-z][a-z0-9_]*$/
/** Сколько символов аргументов попадает в очередь подтверждений. */
const APPROVAL_ARGS_LIMIT = 1000
/** Сколько живёт «да» без «запомнить»: один вызов в пределах пары минут. */
export const GRANT_TTL_MS = 2 * 60 * 1000
/** Больше разрешений одновременно всё равно не бывает. */
const MAX_GRANTS = 50
/** Длина отпечатка аргументов: 16 hex-символов, человеку его не читать. */
const FINGERPRINT_LENGTH = 16
/** Снимок экрана — копия экрана на диске, а не архив: сутки. */
export const SCREENSHOT_TTL_MS = 24 * 60 * 60 * 1000
/** И не больше двухсот файлов: старые уходят первыми. */
export const SCREENSHOT_MAX_FILES = 200

/**
 * Каталог снимков: `%USERPROFILE%\.dsh\voice-shots`, он же `DSH_HOME`.
 * @param {string} [root]
 * @returns {string}
 */
export function defaultShotsDir(root) {
  return join(root || process.env.DSH_HOME || join(homedir(), '.dsh'), 'voice-shots')
}

/**
 * Пустой аргумент: его отсутствие и явный `null`/`""` — одно и то же действие,
 * поэтому в отпечаток они не входят.
 * @param {unknown} value
 * @returns {boolean}
 */
function isEmptyArgument(value) {
  if (value === undefined || value === null || value === '') return true
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === 'object') return Object.keys(value).length === 0
  return false
}

/**
 * Аргументы в том виде, в каком они попадают в отпечаток: ключи по алфавиту,
 * пустые значения выброшены. «То же действие» не должно зависеть от порядка
 * полей в JSON, который прислала модель.
 * @param {unknown} value
 * @returns {unknown}
 */
function normalizedArguments(value) {
  if (Array.isArray(value)) return value.map(item => normalizedArguments(item))
  if (value === null || typeof value !== 'object') return value
  /** @type {Record<string, unknown>} */
  const sorted = {}
  for (const key of Object.keys(value).sort()) {
    const item = normalizedArguments(/** @type {Record<string, unknown>} */ (value)[key])
    if (isEmptyArgument(item)) continue
    sorted[key] = item
  }
  return sorted
}

/**
 * Отпечаток аргументов инструмента: sha256 от нормализованных аргументов,
 * первые 16 hex-символов.
 *
 * Это не защита от подделки, а привязка согласия к действию: «да» на запись в
 * один файл не должно открывать запись в другой. Отпечаток кладётся в очередь
 * вместе с вопросом и сверяется при выдаче разрешения.
 * @param {unknown} args
 * @returns {string}
 */
export function fingerprintArgs(args) {
  let text
  try {
    const normalized = normalizedArguments(args)
    // `undefined`, `null` и `{}` — это одно и то же «аргументов нет».
    text = JSON.stringify(normalized === undefined || normalized === null ? {} : normalized)
  } catch {
    text = String(args)
  }
  return createHash('sha256').update(text).digest('hex').slice(0, FINGERPRINT_LENGTH)
}

/**
 * Достаёт ли маршрут инструмент без подтверждения? Прямой вызов имеет право
 * работать только с `trivial`: всё остальное обязано идти через очередь, даже
 * если у маршрута есть собственный вход.
 * @param {{ tier?: string } | undefined} tool
 * @returns {boolean}
 */
export function requiresApproval(tool) {
  return tool === undefined || tool.tier !== 'trivial'
}

/**
 * Удалить файл, не мешая снимку: занятый или уже удалённый файл — не ошибка.
 * @param {string} path
 * @returns {boolean}
 */
function removeShot(path) {
  try {
    rmSync(path, { force: true })
    return true
  } catch {
    return false
  }
}

/**
 * Убрать старые снимки из каталога: сначала те, что старше `maxAgeMs`, затем —
 * самые старые сверх `maxFiles`. Снимок экрана — это копия экрана на диске, а
 * не архив, и копиться ему незачем.
 * @param {string} directory
 * @param {{ maxAgeMs?: number, maxFiles?: number, now?: number }} [options]
 * @returns {{ removed: number, kept: number }}
 */
export function pruneScreenshots(directory, options = {}) {
  const maxAgeMs = Number.isFinite(options.maxAgeMs) && options.maxAgeMs > 0 ? options.maxAgeMs : SCREENSHOT_TTL_MS
  const maxFiles = Number.isInteger(options.maxFiles) && options.maxFiles > 0 ? options.maxFiles : SCREENSHOT_MAX_FILES
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  let names
  try {
    names = readdirSync(directory)
  } catch {
    return { removed: 0, kept: 0 }
  }
  /** @type {{ path: string, mtimeMs: number }[]} */
  const shots = []
  let removed = 0
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.png')) continue
    const path = join(directory, name)
    let info
    try {
      info = statSync(path)
    } catch {
      continue
    }
    if (!info.isFile()) continue
    if (now - info.mtimeMs > maxAgeMs) {
      if (removeShot(path)) removed += 1
      continue
    }
    shots.push({ path, mtimeMs: info.mtimeMs })
  }
  if (shots.length > maxFiles) {
    shots.sort((left, right) => left.mtimeMs - right.mtimeMs)
    for (const shot of shots.slice(0, shots.length - maxFiles)) {
      if (removeShot(shot.path)) removed += 1
    }
  }
  return { removed, kept: Math.min(shots.length, maxFiles) }
}

/**
 * Обрезать текст до предела, оставив пометку: модель должна видеть, что
 * прочитала не всё, а не думать, что вывод кончился сам.
 * @param {string} text
 * @param {number} limit
 * @returns {string}
 */
function truncate(text, limit) {
  if (text.length <= limit) return text
  const dropped = text.length - limit
  return `${text.slice(0, limit)}\n… [вывод обрезан: ещё ${dropped} символов]`
}

/**
 * Достать JSON-объект из вывода PowerShell: скрипт пишет одну строку, но
 * служебные сообщения заголовков (Add-Type, предупреждения) иногда попадают
 * в stdout раньше неё.
 * @param {unknown} text
 * @returns {Record<string, unknown> | undefined}
 */
function parseJsonObject(text) {
  if (typeof text !== 'string') return undefined
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const value = JSON.parse(text.slice(start, end + 1))
    return value !== null && typeof value === 'object' ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Запуск PowerShell-скрипта плагина. Единственная точка, где плагин вообще
 * запускает процесс для инструментов: `execFile` без shell, аргументы
 * массивом, ограничение по времени и по размеру вывода.
 * @param {object} options
 * @param {string} options.script - путь к `.ps1`
 * @param {string[]} [options.args] - аргументы скрипта
 * @param {number} [options.timeoutMs]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<string>} stdout целиком
 */
export function runPowerShell({ script, args = [], timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      POWERSHELL,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: STDOUT_LIMIT_BYTES, encoding: 'utf8', signal },
      (error, stdout, stderr) => {
        if (!error) {
          resolve(String(stdout ?? ''))
          return
        }
        // Скрипт сообщает причину JSON-ом в stdout даже при ненулевом коде
        // выхода: она полезнее, чем «Command failed».
        const reported = parseJsonObject(String(stdout ?? ''))
        const detail = reported !== undefined && reported.error !== undefined
          ? String(reported.error)
          : String(stderr ?? '').trim()
        reject(new Error(detail === '' ? error.message : detail))
      },
    )
  })
}

/**
 * Инструмент `pc_screenshot`: снимок окна по подстроке заголовка или всего
 * экрана. Модели отдаётся путь и размеры, а не пиксели: содержимое экрана
 * читает отдельный инструмент и отдельно спрашивает разрешение.
 * @param {object} [options]
 * @param {typeof runPowerShell} [options.powerShell] - запуск скрипта (тесты подменяют)
 * @param {string} [options.scriptPath]
 * @param {string} [options.outDir]
 * @param {number} [options.timeoutMs]
 * @returns {{ spec: object, execute: (args?: object, context?: object) => Promise<{ content: string, metadata: object }> }}
 */
export function createScreenshotTool(options = {}) {
  const powerShell = typeof options.powerShell === 'function' ? options.powerShell : runPowerShell
  const scriptPath = typeof options.scriptPath === 'string' && options.scriptPath !== '' ? options.scriptPath : SCREENSHOT_SCRIPT
  const outDir = typeof options.outDir === 'string' && options.outDir !== '' ? options.outDir : defaultShotsDir()
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS

  const spec = {
    name: 'pc_screenshot',
    title: 'скриншот экрана или окна',
    description: 'Сделать снимок окна (по части заголовка) или всего экрана и сохранить PNG. '
      + 'Возвращает путь к файлу и размеры; содержимое экрана не читается. '
      + 'Снимки старше 24 часов удаляются, в каталоге остаётся не больше 200 файлов.',
    parameters: {
      type: 'object',
      properties: {
        window: { type: 'string', description: 'Часть заголовка окна; пусто — снимается весь экран.' },
        full: { type: 'boolean', description: 'Снять весь экран, даже если окно не указано.' },
      },
      additionalProperties: false,
    },
    tier: 'trivial',
    capability: 'desktop',
    maxOutputChars: 1024,
    timeoutMs,
  }

  /**
   * @param {{ window?: unknown, full?: unknown }} [args]
   * @param {{ signal?: AbortSignal }} [context]
   */
  async function execute(args = {}, context = {}) {
    const window = typeof args?.window === 'string' ? args.window.trim().slice(0, 120) : ''
    // Старые снимки уходят до нового: каталог не должен расти бесконечно ни по
    // времени (сутки), ни по числу файлов (двести).
    pruneScreenshots(outDir)
    const psArgs = ['-OutDir', outDir]
    if (window !== '') psArgs.push('-Window', window)
    else psArgs.push('-Full')
    const stdout = await powerShell({ script: scriptPath, args: psArgs, timeoutMs, signal: context?.signal })
    const payload = parseJsonObject(stdout)
    if (payload === undefined) throw new Error('скрипт снимка не вернул JSON')
    if (payload.error !== undefined) throw new Error(String(payload.error))
    const path = typeof payload.path === 'string' ? payload.path : ''
    const width = Number(payload.width)
    const height = Number(payload.height)
    if (path === '' || !Number.isFinite(width) || !Number.isFinite(height)) {
      throw new Error('скрипт снимка вернул неполные данные')
    }
    const dpr = Number.isFinite(Number(payload.dpr)) ? Number(payload.dpr) : 1
    /** @type {{ path: string, width: number, height: number, dpr: number, window?: string }} */
    const metadata = { path, width, height, dpr }
    if (typeof payload.window === 'string' && payload.window !== '') metadata.window = payload.window
    // Наружу — только факт снимка и координаты файла: пиксели остаются на диске.
    const content = `Скриншот сохранён: ${path} (${width}×${height}, масштаб ${dpr}).`
    return { content, metadata }
  }

  return { spec, execute }
}

/**
 * Реестр инструментов.
 * @param {object} [options]
 * @param {{ record: (entry: object) => void }} [options.log] - журнал действий
 * @param {(capability: string|undefined) => boolean} [options.capability] - есть ли возможность
 * @param {number} [options.maxOutputChars]
 * @param {number} [options.timeoutMs]
 */
export function createToolbox(options = {}) {
  /** @type {Map<string, any>} */
  const tools = new Map()
  /**
   * Разрешения «на один вызов»: человек сказал «да» на действие в очереди, и
   * ближайший вызов с **теми же аргументами** проходит. Ключ —
   * `permissionKey(имя, отпечаток)`, значение — до какого времени разрешение
   * живёт. Другой отпечаток — другое действие, и оно снова спрашивает.
   * @type {Map<string, number>}
   */
  const grants = new Map()
  const log = options.log
  const canUse = typeof options.capability === 'function' ? options.capability : () => true
  const defaultMaxOutputChars = Number.isFinite(options.maxOutputChars) && options.maxOutputChars > 0
    ? options.maxOutputChars
    : DEFAULT_MAX_OUTPUT_CHARS
  const defaultTimeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_TIMEOUT_MS

  /**
   * Записать исход в журнал. Здесь, а не у вызывающих: иначе отказы и таймауты
   * теряются, а именно они и нужны после «почему не сработало?».
   * @param {Record<string, unknown>} entry
   */
  function record(entry) {
    try { log?.record?.(entry) } catch { /* журнал не имеет права ломать вызов */ }
  }

  /**
   * Привести вывод инструмента к строке: строка остаётся строкой, объект
   * сериализуется — модель читает текст, а не «[object Object]».
   * @param {unknown} content
   * @returns {string}
   */
  function asText(content) {
    if (typeof content === 'string') return content
    if (content === undefined || content === null) return ''
    try {
      return JSON.stringify(content)
    } catch {
      return String(content)
    }
  }

  /**
   * Выдать разрешение на один следующий вызов инструмента. Выдаёт только хост
   * после того, как человек ответил «да» на действие в очереди.
   * @param {string} name
   * @param {string} [fingerprint] - отпечаток аргументов действия
   * @param {number} [ttlMs]
   */
  function grant(name = '', fingerprint = '', ttlMs = GRANT_TTL_MS) {
    if (typeof name !== 'string' || name === '') return
    const key = permissionKey(name, typeof fingerprint === 'string' ? fingerprint : '')
    // Разрешений не может быть много: их выдают по одному на ожидающий вопрос.
    if (grants.size >= MAX_GRANTS && !grants.has(key)) grants.delete(grants.keys().next().value)
    grants.set(key, Date.now() + (Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : GRANT_TTL_MS))
  }

  /**
   * Потратить разрешение: оно одноразовое, поэтому из карты исчезает, даже
   * если уже просрочено. Отпечаток сверяется: разрешение на одно действие не
   * открывает вызов с другими аргументами.
   * @param {string} name
   * @param {string} [fingerprint]
   * @returns {boolean}
   */
  function consumeGrant(name, fingerprint = '') {
    const key = permissionKey(name, typeof fingerprint === 'string' ? fingerprint : '')
    const until = grants.get(key)
    if (until === undefined) return false
    grants.delete(key)
    return until > Date.now()
  }

  /**
   * Раздать разрешения по результату решения очереди: каждое «да» открывает
   * ровно то действие, отпечаток которого человек видел, — отказы не открывают
   * ничего.
   * @param {{ id: number, status: string }[]} applied
   * @param {{ id: number, actionType: string, fingerprint?: string }[]} waiting - очередь до решения
   */
  function grantApproved(applied = [], waiting = []) {
    for (const item of applied) {
      if (item === null || typeof item !== 'object' || item.status !== 'approved') continue
      const action = waiting.find(entry => entry?.id === item.id)
      if (action !== undefined) grant(action.actionType, action.fingerprint ?? '')
    }
  }

  /**
   * Выполнить инструмент. Никогда не бросает: результат всегда одного вида.
   * @param {string} name
   * @param {object} [args]
   * @param {{ initiator?: 'voice'|'ui'|'schedule'|'agent', signal?: AbortSignal }} [runOptions]
   * @returns {Promise<{ ok: boolean, content: string, metadata: object, latencyMs: number, error?: { code: string, message: string } }>}
   */
  async function run(name, args = {}, runOptions = {}) {
    const started = Date.now()
    const initiator = ['voice', 'ui', 'schedule', 'agent'].includes(runOptions.initiator) ? runOptions.initiator : 'agent'
    const tool = tools.get(name)
    if (tool === undefined) {
      return {
        ok: false,
        content: '',
        metadata: {},
        latencyMs: 0,
        error: { code: 'unknown_tool', message: `неизвестный инструмент: ${name}` },
      }
    }
    if (!canUse(tool.capability)) {
      const latencyMs = Date.now() - started
      const message = `возможность недоступна: ${tool.capability}`
      record({ tool: name, tier: tool.tier, args, ok: false, latencyMs, initiator, result: message, error: message })
      return { ok: false, content: '', metadata: {}, latencyMs, error: { code: 'unavailable', message } }
    }

    const limit = Number.isFinite(tool.maxOutputChars) && tool.maxOutputChars > 0 ? tool.maxOutputChars : defaultMaxOutputChars
    const limitMs = Number.isFinite(tool.timeoutMs) && tool.timeoutMs > 0 ? tool.timeoutMs : defaultTimeoutMs
    const controller = new AbortController()
    const callerSignal = runOptions.signal
    const onCallerAbort = () => { controller.abort(callerSignal?.reason) }
    if (callerSignal !== undefined && typeof callerSignal.addEventListener === 'function') {
      if (callerSignal.aborted) onCallerAbort()
      else callerSignal.addEventListener('abort', onCallerAbort, { once: true })
    }

    const timedOut = Symbol('timeout')
    let timer
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => {
        // Отменяем работу кооперативно, но ответ даём сами: `race` не ждёт,
        // послушался ли инструмент сигнала.
        controller.abort(new Error('tool timeout'))
        resolve(timedOut)
      }, limitMs)
    })

    /** @type {unknown} */
    let outcome
    let failure
    try {
      const work = Promise.resolve().then(() => tool.run(args, { signal: controller.signal }))
      // Проигравший `race` не должен всплывать необработанным отказом: если
      // таймаут уже ответил, поздняя ошибка инструмента — это диагноз, а не
      // падение процесса. Журнал о ней уже не узнает, поэтому молчим осознанно.
      work.catch(() => undefined)
      outcome = await Promise.race([work, deadline])
    } catch (error) {
      failure = error
    } finally {
      clearTimeout(timer)
      if (callerSignal !== undefined && typeof callerSignal.removeEventListener === 'function') {
        callerSignal.removeEventListener('abort', onCallerAbort)
      }
    }

    const latencyMs = Date.now() - started
    if (outcome === timedOut) {
      const message = `инструмент не уложился в ${limitMs} мс`
      record({ tool: name, tier: tool.tier, args, ok: false, latencyMs, initiator, result: message, error: message })
      return { ok: false, content: '', metadata: {}, latencyMs, error: { code: 'timeout', message } }
    }
    if (failure !== undefined) {
      const aborted = failure?.name === 'AbortError'
      const message = failure instanceof Error ? failure.message : String(failure)
      record({ tool: name, tier: tool.tier, args, ok: false, latencyMs, initiator, result: message, error: message })
      return {
        ok: false,
        content: '',
        metadata: {},
        latencyMs,
        error: { code: aborted ? 'aborted' : 'failed', message },
      }
    }

    const raw = outcome !== null && typeof outcome === 'object' ? outcome : { content: outcome }
    const content = truncate(asText(raw.content), limit)
    const metadata = raw.metadata !== null && typeof raw.metadata === 'object' ? raw.metadata : {}
    record({ tool: name, tier: tool.tier, args, ok: true, latencyMs, initiator, result: content })
    return { ok: true, content, metadata, latencyMs }
  }

  return {
    /**
     * Зарегистрировать инструмент. Ошибки в описании — это ошибка
     * программиста, а не пользователя: бросаем сразу.
     * @param {{ name: string, title?: string, description: string, parameters: object, tier: string, capability?: string, maxOutputChars?: number, timeoutMs?: number }} spec
     * @param {(args: object, context: { signal?: AbortSignal }) => Promise<{ content: unknown, metadata?: object }> | { content: unknown, metadata?: object }} impl
     */
    registerTool(spec, impl) {
      if (spec === null || typeof spec !== 'object') throw new TypeError('tool spec is required')
      if (typeof spec.name !== 'string' || !NAME_PATTERN.test(spec.name)) {
        throw new TypeError(`tool name must match ${NAME_PATTERN}: ${String(spec.name)}`)
      }
      if (typeof spec.description !== 'string' || spec.description === '') {
        throw new TypeError(`tool ${spec.name} needs a description for the model`)
      }
      if (spec.parameters === null || typeof spec.parameters !== 'object') {
        throw new TypeError(`tool ${spec.name} needs JSON-Schema parameters`)
      }
      if (!TIERS.includes(spec.tier)) throw new TypeError(`tool ${spec.name} tier must be one of ${TIERS.join(', ')}`)
      if (typeof impl !== 'function') throw new TypeError(`tool ${spec.name} needs an implementation`)
      if (tools.has(spec.name)) throw new Error(`tool ${spec.name} is already registered`)
      tools.set(spec.name, {
        name: spec.name,
        title: typeof spec.title === 'string' && spec.title !== '' ? spec.title : spec.name,
        description: spec.description,
        parameters: spec.parameters,
        tier: spec.tier,
        capability: typeof spec.capability === 'string' && spec.capability !== '' ? spec.capability : undefined,
        maxOutputChars: spec.maxOutputChars,
        timeoutMs: spec.timeoutMs,
        run: impl,
      })
      return tools.get(spec.name)
    },

    /** @param {string} name */
    has(name) {
      return tools.has(name)
    },

    grant,

    consumeGrant,

    grantApproved,

    /** @param {string} name */
    get(name) {
      return tools.get(name)
    },

    /** Список зарегистрированных инструментов в порядке регистрации. */
    list() {
      return [...tools.values()]
    },

    run,

    /**
     * Определения для штатного реестра хоста: сырой JSON-Schema-инструмент,
     * ровно такой формы, какую принимает `ctx.tools.register()` (так приходят
     * инструменты MCP). Значение, которое видит модель, — только текст.
     */
    definitions() {
      return [...tools.values()].map(tool => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        output: {
          schema: {
            type: 'object',
            properties: { content: { type: 'string' } },
            required: ['content'],
            additionalProperties: false,
          },
          /**
           * @param {unknown} _args
           * @param {{ content?: unknown } | undefined} value
           */
          render(_args, value) {
            return [{ type: 'text', text: typeof value?.content === 'string' ? value.content : '' }]
          },
        },
        /**
         * Вызов из модели идёт тем же путём, что и из интерфейса: лимиты,
         * таймаут и журнал одинаковы.
         * @param {unknown} args
         * @param {{ signal?: AbortSignal } | undefined} exec
         */
        async execute(args, exec) {
          const result = await run(tool.name, args !== null && typeof args === 'object' ? args : {}, {
            initiator: 'agent',
            signal: exec?.signal,
          })
          if (!result.ok) throw new Error(result.error?.message ?? `инструмент ${tool.name} завершился ошибкой`)
          return { content: result.content }
        },
      }))
    },
  }
}

/**
 * Политика разрешений для `tools/pre-execute`.
 *
 * Решение принимается по тиру, а не по названию инструмента:
 *   - `trivial` (чтение вроде снимка экрана) проходит молча, но попадает в журнал;
 *   - выше — `approvals.check(permissionKey(name, fingerprint))`: сохранённое
 *     «всегда разрешаю» пропускает, «всегда запрещаю» отказывает, незнакомое
 *     действие ставится в очередь и вызов отклоняется с просьбой подтвердить.
 * Отпечаток считается по аргументам (`fingerprintArgs`), поэтому разрешение
 * относится к конкретному действию: «да» на одну запись не открывает другую.
 *
 * Ожидание здесь осознанно не блокирующее: ждать в `pre-execute` решения
 * человека — значит держать ход агента живым до таймаута, а отказ безопаснее
 * выполнения. Поэтому:
 *   - «да» с «запомнить» живёт в памяти разрешений и пропускает всегда;
 *   - «да» без «запомнить» — одноразовое разрешение на один следующий вызов
 *     с тем же отпечатком (`toolbox.grant`), которое хост выдаёт, когда человек
 *     ответил в очереди;
 *   - всё остальное снова спрашивает.
 * Так очередь остаётся единственным источником правды о том, что разрешено
 * сейчас, а «да» не приходится повторять бесконечно.
 *
 * @param {object} options
 * @param {ReturnType<typeof createToolbox>} options.toolbox
 * @param {ReturnType<typeof import('./approvals.js').createApprovalStore>} options.approvals
 * @param {{ record: (entry: object) => void }} [options.log]
 * @returns {(exec: { name?: string, arguments?: unknown }, next: () => Promise<unknown>) => Promise<unknown>}
 */
export function createApprovalPolicy({ toolbox, approvals, log } = {}) {
  if (toolbox === undefined || toolbox === null) throw new TypeError('toolbox is required')
  if (approvals === undefined || approvals === null) throw new TypeError('approvals are required')

  /**
   * @param {Record<string, unknown>} entry
   */
  function record(entry) {
    try { log?.record?.(entry) } catch { /* журнал не имеет права ломать решение */ }
  }

  /**
   * Полезная нагрузка для очереди: аргументы, но не больше предела, и только
   * как текст — в очереди незачем хранить чужие структуры целиком.
   * @param {unknown} args
   */
  function approvalPayload(args) {
    let text
    try { text = JSON.stringify(args ?? {}) } catch { text = String(args) }
    return { arguments: text.length <= APPROVAL_ARGS_LIMIT ? text : `${text.slice(0, APPROVAL_ARGS_LIMIT)}…` }
  }

  /**
   * Человекочитаемое описание действия для очереди. Аргументы целиком сюда не
   * попадают: очередь показывает этот текст в интерфейсе и произносит его, а
   * там не должно быть ни текста сообщения, ни содержимого буфера обмена.
   * Разрешены только безопасные уточнения — заголовок окна и «весь экран».
   * @param {string} title
   * @param {unknown} args
   * @returns {string}
   */
  function actionDescription(title, args) {
    const window = typeof args?.window === 'string' ? args.window.trim() : ''
    const hint = window !== '' ? `окно «${window.slice(0, 60)}»` : args?.full === true ? 'весь экран' : ''
    return hint === '' ? title : `${title} — ${hint}`
  }

  return async function approvalPolicy(exec, next) {
    const name = typeof exec?.name === 'string' ? exec.name : ''
    const tool = toolbox.get(name)
    // Чужие инструменты плагин не трогает: его политика — только о себе.
    if (tool === undefined && !name.startsWith(OWN_PREFIX)) return next()
    const tier = tool?.tier ?? 'high'
    const args = exec?.arguments ?? {}
    if (tier === 'trivial') return next()
    const title = tool?.title ?? name
    // «Да» относится к действию, а не к инструменту: ключ памяти — имя плюс
    // отпечаток аргументов.
    const fingerprint = fingerprintArgs(args)
    const key = permissionKey(name, fingerprint)
    const remembered = approvals.check(key)

    if (remembered === ALWAYS_APPROVE) {
      record({ tool: name, tier, args, ok: true, latencyMs: 0, initiator: 'agent', result: 'разрешено (запомнено)' })
      return next()
    }
    if (remembered === ALWAYS_DENY) {
      record({ tool: name, tier, args, ok: false, latencyMs: 0, initiator: 'agent', result: 'запрещено (запомнено)' })
      return { kind: 'deny', reason: `Действие «${title}» запрещено сохранённым правилом.` }
    }
    // Разрешение, выданное ответом «да» в очереди: действует ровно один раз.
    if (toolbox.consumeGrant(name, fingerprint)) {
      record({ tool: name, tier, args, ok: true, latencyMs: 0, initiator: 'agent', result: 'разрешено (подтверждено)' })
      return next()
    }

    const description = actionDescription(title, args)
    /** @type {{ status?: string } | undefined} */
    let queued
    try {
      // Одинаковые ожидающие действия не размножаем: повторный вызов с теми же
      // аргументами — это тот же вопрос, а с другими — уже другой.
      const alreadyWaiting = approvals.listPending()
        .some(action => permissionKey(action.actionType, action.fingerprint) === key)
      if (!alreadyWaiting) {
        queued = approvals.queue({ actionType: name, description, tier, fingerprint, payload: approvalPayload(args) })
      }
    } catch { /* очередь недоступна — решение всё равно «отказ» */ }
    // Переполнение — это не повод молча отклонять действие: человек должен
    // узнать, что от него ждут ответа на предыдущие вопросы.
    if (queued?.status === 'rejected') {
      const message = 'Слишком много неподтверждённых действий — ответьте на предыдущие'
      record({ tool: name, tier, args, ok: false, latencyMs: 0, initiator: 'agent', result: message })
      return { kind: 'deny', reason: message }
    }
    record({ tool: name, tier, args, ok: false, latencyMs: 0, initiator: 'agent', result: 'ожидает подтверждения' })
    return {
      kind: 'deny',
      reason: `Требуется подтверждение: ${description}. Подтвердите голосом «да» или в интерфейсе.`,
    }
  }
}
