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
 * Тир может быть функцией `(args) => tier`: один и тот же инструмент бывает
 * безобидным при чтении и необратимым при записи. Политика и журнал считают тир
 * через `resolveTier`, поэтому один источник правды — спецификация.
 *
 * У инструмента может быть `describe(args)` — как назвать действие в очереди
 * подтверждений — и `summarize(result)` — что о результате писать в журнал.
 * Оба необязательны: без них работают прежние `title` и полный `content`.
 *
 * Все запущенные процессы попадают в общий реестр (`trackActive`), поэтому
 * стоп-кран (`abortAll`) гасит и `AbortController` вызова, и дерево процессов
 * PowerShell. Иначе «стоп» останавливал бы только ожидание ответа.
 *
 * Снимки экрана — не архив: `pruneScreenshots` убирает всё старше суток и всё,
 * что вышло за предел в 200 файлов, ещё до сохранения нового снимка.
 */
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdirSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ALWAYS_APPROVE, ALWAYS_DENY, CODE_TIER, TIERS, permissionKey } from './approvals.js'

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
/** Сколько символов заголовка окна попадает в полезную нагрузку вопроса. */
const APPROVAL_WINDOW_LIMIT = 60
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
/** Тир по умолчанию, если функция тира вернула что-то невнятное. */
const FALLBACK_TIER = 'high'

/**
 * Что сейчас работает: процесс PowerShell и/или сигнал отмены вызова. Реестр
 * общий для всех инструментов плагина — по нему стоп-кран и гасит работу.
 * @type {Set<{ pid?: number, controller?: AbortController }>}
 */
const activeProcesses = new Set()

/**
 * Взять процесс или сигнал на учёт. Возвращает функцию снятия с учёта: её зовут
 * и при нормальном завершении, и при ошибке.
 * @param {{ pid?: number, controller?: AbortController }} entry
 * @returns {() => void}
 */
export function trackActive(entry) {
  if (!entry || (entry.pid === undefined && entry.controller === undefined)) return () => {}
  const record = { pid: Number.isInteger(entry.pid) ? entry.pid : undefined, controller: entry.controller }
  activeProcesses.add(record)
  return () => { activeProcesses.delete(record) }
}

/** Сколько процессов и сигналов на учёте: диагностика в `/status` и тесты. */
export function activeProcessCount() {
  return activeProcesses.size
}

/**
 * Убить дерево процессов по PID. На Windows — `taskkill /T /F`: дочерний
 * PowerShell запускает ещё и свои процессы, и убийство одного родителя оставило
 * бы их работать. На других платформах — обычный сигнал.
 * @param {number | undefined} pid
 * @returns {boolean}
 */
function killTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      return true
    } catch {
      return false
    }
  }
  try {
    process.kill(pid, 'SIGKILL')
    return true
  } catch {
    return false
  }
}

/**
 * Стоп-кран: прервать всё, что инструменты делают прямо сейчас.
 *
 * Сначала отменяется ожидание (`AbortController` вызова), затем гасится дерево
 * процессов: даже послушный сигналу PowerShell не обязан завершиться мгновенно,
 * а «остановил» должно значить именно это.
 * @returns {number} сколько процессов убито
 */
export function abortAll() {
  let killed = 0
  for (const entry of [...activeProcesses]) {
    try { entry.controller?.abort?.(new Error('stop-cran')) } catch { /* уже прерван */ }
    if (killTree(entry.pid)) killed += 1
  }
  activeProcesses.clear()
  return killed
}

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
 *
 * Тир считается по аргументам: у инструмента с функцией тира один и тот же
 * вызов бывает чтением и снимком всего экрана, и спрашивать нужно в зависимости
 * от того, что именно сейчас произойдёт. Без аргументов функция тира получает
 * `undefined` и обязана ответить безопасно (см. `resolveTier`).
 * @param {{ tier?: string | ((args: unknown) => unknown) } | undefined} tool
 * @param {unknown} [args]
 * @returns {boolean}
 */
export function requiresApproval(tool, args) {
  return tool === undefined || resolveTier(tool, args) !== 'trivial'
}

/**
 * Тир инструмента для конкретного вызова. `tier` — строка или функция
 * `(args) => tier`: второе нужно инструментам, у которых чтение безобидно, а
 * запись необратима. Невнятный ответ функции — это `high`, а не «разрешить по
 * умолчанию»: ошибка в спецификации должна вести к вопросу, а не к выполнению.
 * @param {{ tier?: string | ((args: unknown) => unknown) } | undefined} tool
 * @param {unknown} [args]
 * @returns {string}
 */
export function resolveTier(tool, args) {
  const spec = tool?.tier
  let value = spec
  if (typeof spec === 'function') {
    try { value = spec(args) } catch { value = undefined }
  }
  return typeof value === 'string' && TIERS.includes(value) ? value : FALLBACK_TIER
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
    // Снятие с учёта объявлено до запуска: колбэк ссылается на него, а сам
    // процесс появляется только после возврата `execFile`.
    let untrack = () => {}
    const child = execFile(
      POWERSHELL,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: STDOUT_LIMIT_BYTES, encoding: 'utf8', signal },
      (error, stdout, stderr) => {
        untrack()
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
    // PID нужен стоп-крану: по нему гасится дерево процессов, а не только
    // ожидание ответа.
    untrack = trackActive({ pid: child?.pid, controller: undefined })
  })
}

/**
 * Попадёт ли в кадр весь рабочий стол: окно не названо или запрошен `full`.
 * Тир снимка считается по тому, что окажется в файле, а не по тому, какие поля
 * пришли в аргументах: пустой `window` в `execute` означает «весь экран».
 * @param {unknown} args
 * @returns {boolean}
 */
function shootsWholeDesktop(args) {
  if (args?.full === true) return true
  const window = typeof args?.window === 'string' ? args.window.trim() : ''
  return window === ''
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
      + 'Поля с паролем заливаются чёрным, их число приходит в ответе; если замаскировать их '
      + 'не удалось, снимок не сохраняется и вызов отклоняется. '
      + 'Снимок всего экрана требует подтверждения и отказывает, если на экране есть '
      + 'запрещённое окно (менеджер паролей, банк). '
      + 'Снимки старше 24 часов удаляются, в каталоге остаётся не больше 200 файлов.',
    parameters: {
      type: 'object',
      properties: {
        window: { type: 'string', description: 'Часть заголовка окна; пусто — снимается весь экран.' },
        full: { type: 'boolean', description: 'Снять весь экран, даже если окно не указано.' },
      },
      additionalProperties: false,
    },
    // Окно человек и так видит; весь экран — это всё, что у него открыто, и
    // такой снимок спрашивает подтверждение, как всякое действие выше чтения.
    tier: args => (shootsWholeDesktop(args) ? 'medium' : 'trivial'),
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
    // Маскирование полей с паролем: скрипт делает его до записи файла, а здесь
    // проверяется, что оно действительно было. Это условие выдачи картинки, а
    // не приписка к ней: нет подтверждения, что UIA нашёл все поля, — снимок
    // убирается с диска и вызов отклоняется. Молчаливое «masked: 0» было бы
    // враньём, а картинка с примечанием «не проверяли» — утечкой.
    const masked = payload.masking === 'uia' && Number.isInteger(payload.masked) && payload.masked >= 0
      ? payload.masked
      : null
    if (masked === null) {
      // Скрипт мог успеть сохранить файл (старая версия, чужая заглушка):
      // файл с возможным паролем не должен пережить этот вызов.
      removeShot(path)
      throw new Error('masking unavailable')
    }
    /** @type {{ path: string, width: number, height: number, dpr: number, masked: number, masking: string, window?: string }} */
    const metadata = { path, width, height, dpr, masked, masking: 'uia' }
    if (typeof payload.window === 'string' && payload.window !== '') metadata.window = payload.window
    // Наружу — только факт снимка и координаты файла: пиксели остаются на диске.
    const content = `Скриншот сохранён: ${path} (${width}×${height}, масштаб ${dpr}). `
      + `Полей с паролем залито чёрным: ${masked}.`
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
  /**
   * Проверка возможностей системы. Отдельно от «функции нет»: отсутствие
   * проверки — это не «всё разрешено», а незнание, и инструмент, объявивший
   * возможность, без неё не работает (fail-closed).
   */
  const capabilityCheck = typeof options.capability === 'function' ? options.capability : null
  const defaultMaxOutputChars = Number.isFinite(options.maxOutputChars) && options.maxOutputChars > 0
    ? options.maxOutputChars
    : DEFAULT_MAX_OUTPUT_CHARS
  const defaultTimeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_TIMEOUT_MS

  /**
   * Можно ли пользоваться возможностью, которую объявил инструмент.
   *
   * Правило fail-closed: объявленная возможность должна быть подтверждена
   * функцией `capability`, иначе вызов отклоняется. Инструмент, который
   * возможность не объявляет, проверку не проходит вовсе — там не о чем
   * спрашивать, и прежнее поведение сохраняется.
   * @param {{ capability?: string } | undefined} tool
   * @returns {boolean}
   */
  function capabilityAllows(tool) {
    const name = typeof tool?.capability === 'string' ? tool.capability : ''
    if (name === '') return true
    if (capabilityCheck === null) return false
    try {
      return capabilityCheck(name) === true
    } catch {
      // Сломанная проверка — это «не знаю», а не «можно».
      return false
    }
  }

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
   * Короткая запись о результате для журнала. Инструмент, у которого есть
   * `summarize`, сам решает, что о нём можно записать: полный `content` может
   * быть текстом с экрана или содержимым файла. Ошибка суммаризации — это не
   * повод писать полный текст, а повод не писать ничего.
   * @param {{ summarize?: (result: { content: unknown, metadata: object }) => unknown }} tool
   * @param {{ content: unknown, metadata: object }} result
   * @returns {string | undefined}
   */
  function summaryOf(tool, result) {
    if (typeof tool?.summarize !== 'function') return undefined
    try {
      const text = tool.summarize(result)
      return typeof text === 'string' && text.trim() !== '' ? text.trim() : ''
    } catch {
      return ''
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
    // Тир зависит от аргументов, поэтому считается на каждый вызов — и в
    // журнале, и в политике он должен быть одним и тем же.
    const tier = resolveTier(tool, args)
    if (!capabilityAllows(tool)) {
      const latencyMs = Date.now() - started
      const message = `возможность недоступна: ${tool.capability}`
      record({ tool: name, tier, args, ok: false, latencyMs, initiator, result: message, error: message })
      return { ok: false, content: '', metadata: {}, latencyMs, error: { code: 'unavailable', message } }
    }

    const limit = Number.isFinite(tool.maxOutputChars) && tool.maxOutputChars > 0 ? tool.maxOutputChars : defaultMaxOutputChars
    const limitMs = Number.isFinite(tool.timeoutMs) && tool.timeoutMs > 0 ? tool.timeoutMs : defaultTimeoutMs
    const controller = new AbortController()
    // Стоп-кран гасит и ожидание ответа, и сам процесс: сигнал на учёте, пока
    // вызов жив.
    const untrack = trackActive({ controller })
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
      untrack()
      if (callerSignal !== undefined && typeof callerSignal.removeEventListener === 'function') {
        callerSignal.removeEventListener('abort', onCallerAbort)
      }
    }

    const latencyMs = Date.now() - started
    if (outcome === timedOut) {
      const message = `инструмент не уложился в ${limitMs} мс`
      record({ tool: name, tier, args, ok: false, latencyMs, initiator, result: message, error: message })
      return { ok: false, content: '', metadata: {}, latencyMs, error: { code: 'timeout', message } }
    }
    if (failure !== undefined) {
      const aborted = failure?.name === 'AbortError'
      const message = failure instanceof Error ? failure.message : String(failure)
      record({ tool: name, tier, args, ok: false, latencyMs, initiator, result: message, error: message })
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
    // Инструмент с `summarize` пишет в журнал сводку, а не полный вывод: журнал
    // отвечает на «что было сделано», а не хранит чужой текст.
    const summary = summaryOf(tool, { content: asText(raw.content), metadata })
    if (summary === undefined) record({ tool: name, tier, args, ok: true, latencyMs, initiator, result: content })
    else record({ tool: name, tier, args, ok: true, latencyMs, initiator, summary })
    return { ok: true, content, metadata, latencyMs }
  }

  return {
    /**
     * Зарегистрировать инструмент. Ошибки в описании — это ошибка
     * программиста, а не пользователя: бросаем сразу.
     * @param {{ name: string, title?: string, description: string, parameters: object, tier: string | ((args: unknown) => string), describe?: (args: unknown) => unknown, summarize?: (result: { content: unknown, metadata: object }) => unknown, capability?: string, maxOutputChars?: number, timeoutMs?: number }} spec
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
      // Тир — строка или функция аргументов: у одного инструмента чтение и
      // запись стоят по-разному.
      if (typeof spec.tier !== 'function' && !TIERS.includes(spec.tier)) {
        throw new TypeError(`tool ${spec.name} tier must be one of ${TIERS.join(', ')} or a function of the arguments`)
      }
      if (spec.describe !== undefined && typeof spec.describe !== 'function') {
        throw new TypeError(`tool ${spec.name} describe must be a function of the arguments`)
      }
      if (spec.summarize !== undefined && typeof spec.summarize !== 'function') {
        throw new TypeError(`tool ${spec.name} summarize must be a function of the result`)
      }
      // Возможность — имя, а не флаг: по нему проверка решает, есть ли она в
      // системе. Непонятное значение молча выключило бы проверку, поэтому — нет.
      if (spec.capability !== undefined && (typeof spec.capability !== 'string' || spec.capability === '')) {
        throw new TypeError(`tool ${spec.name} capability must be a non-empty name`)
      }
      if (typeof impl !== 'function') throw new TypeError(`tool ${spec.name} needs an implementation`)
      if (tools.has(spec.name)) throw new Error(`tool ${spec.name} is already registered`)
      tools.set(spec.name, {
        name: spec.name,
        title: typeof spec.title === 'string' && spec.title !== '' ? spec.title : spec.name,
        description: spec.description,
        parameters: spec.parameters,
        tier: spec.tier,
        describe: spec.describe,
        summarize: spec.summarize,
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
     * Стоп-кран для инструментов: прервать все вызовы и погасить процессы.
     * @returns {number} сколько процессов убито
     */
    abortAll,

    /** Сколько вызовов и процессов сейчас работает — для `/status`. */
    activeCount() {
      return activeProcesses.size
    },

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
 *   - «да» с «запомнить» живёт в памяти разрешений и пропускает всегда — кроме
 *     тира `high`: там «запомнить» не снимает код, вопрос задаётся снова, и код
 *     вводится каждый раз (см. `CODE_TIER`);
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
   * Полезная нагрузка вопроса: только то, что и так произносится вслух, плюс
   * отпечаток аргументов. Сырых аргументов в очереди нет: там мог бы оказаться
   * текст сообщения, содержимое буфера обмена или путь к личному файлу, а
   * очередь видит и человек, и голосовой ответ.
   * @param {unknown} args
   * @param {string} fingerprint
   * @returns {{ window?: string, x?: number, y?: number, chars: number, fingerprint: string }}
   */
  function approvalPayload(args, fingerprint) {
    let text
    try { text = JSON.stringify(args ?? {}) } catch { text = String(args) }
    return {
      ...windowOf(args) !== '' ? { window: windowOf(args) } : {},
      ...pointOf(args),
      chars: text.length,
      fingerprint,
    }
  }

  /**
   * Точка на экране — единственное уточнение действий мыши, которое безопасно
   * показать в очереди: «клик в 320, 240» человек и так произносит. Нет
   * координат — нет и поля: у остальных инструментов их просто не бывает.
   * @param {unknown} args
   * @returns {{ x: number, y: number } | {}}
   */
  function pointOf(args) {
    const x = Number(args?.x)
    const y = Number(args?.y)
    if (!Number.isFinite(x) || !Number.isFinite(y)) return {}
    return { x, y }
  }

  /**
   * Заголовок окна — единственное уточнение аргументов, которое безопасно
   * показать: он и так произносится в вопросе.
   * @param {unknown} args
   * @returns {string}
   */
  function windowOf(args) {
    const window = typeof args?.window === 'string' ? args.window.trim() : ''
    return window.slice(0, APPROVAL_WINDOW_LIMIT)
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
    const window = windowOf(args)
    const hint = window !== '' ? `окно «${window}»` : args?.full === true ? 'весь экран' : ''
    return hint === '' ? title : `${title} — ${hint}`
  }

  /**
   * Описание действия для очереди. Своё описание инструмента (`spec.describe`)
   * главнее: он знает, что именно делает, и может назвать это без подробностей
   * аргументов. Без него остаётся прежний заголовок с безопасным уточнением.
   * @param {{ title?: string, describe?: (args: unknown) => unknown } | undefined} tool
   * @param {string} name
   * @param {unknown} args
   * @returns {string}
   */
  function describeAction(tool, name, args) {
    if (typeof tool?.describe === 'function') {
      try {
        const text = tool.describe(args)
        if (typeof text === 'string' && text.trim() !== '') return text.trim()
      } catch { /* описание инструмента не должно срывать вопрос */ }
    }
    return actionDescription(tool?.title ?? name, args)
  }

  return async function approvalPolicy(exec, next) {
    const name = typeof exec?.name === 'string' ? exec.name : ''
    const tool = toolbox.get(name)
    // Чужие инструменты плагин не трогает: его политика — только о себе.
    if (tool === undefined && !name.startsWith(OWN_PREFIX)) return next()
    const args = exec?.arguments ?? {}
    const tier = tool === undefined ? FALLBACK_TIER : resolveTier(tool, args)
    if (tier === 'trivial') return next()
    const title = tool?.title ?? name
    // «Да» относится к действию, а не к инструменту: ключ памяти — имя плюс
    // отпечаток аргументов.
    const fingerprint = fingerprintArgs(args)
    const key = permissionKey(name, fingerprint)
    const remembered = approvals.check(key)

    // Запомненное «всегда разрешаю» пропускает вызов — кроме тира `high`.
    // Там код из четырёх цифр доказывает, что действие подтвердил человек, а не
    // что оно было разрешено когда-то раньше: «запомнить» на этом тире не
    // снимает код, поэтому вопрос задаётся снова.
    if (remembered === ALWAYS_APPROVE && tier !== CODE_TIER) {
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

    const description = describeAction(tool, name, args)
    /** @type {{ status?: string } | undefined} */
    let queued
    try {
      // Одинаковые ожидающие действия не размножаем: повторный вызов с теми же
      // аргументами — это тот же вопрос, а с другими — уже другой.
      const alreadyWaiting = approvals.listPending()
        .some(action => permissionKey(action.actionType, action.fingerprint) === key)
      if (!alreadyWaiting) {
        queued = approvals.queue({ actionType: name, description, tier, fingerprint, payload: approvalPayload(args, fingerprint) })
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
    // Тир `high` подтверждается кодом из вопроса: без него «да» не проходит, и
    // модель должна знать об этом до, а не после отказа. Запомненное разрешение
    // кода не отменяет — и об этом говорится в самом отказе, а не в документации.
    const hint = tier === CODE_TIER
      ? 'Подтвердите голосом «да» и код из четырёх цифр или в интерфейсе. '
        + 'Код нужен каждый раз: «запомнить» его не снимает.'
      : 'Подтвердите голосом «да» или в интерфейсе.'
    return {
      kind: 'deny',
      reason: `Требуется подтверждение: ${description}. ${hint}`,
    }
  }
}
