/**
 * Инструменты «рук»: клик, набор текста, горячие клавиши, фокус окна и запуск
 * приложения из белого списка.
 *
 * Всё, что трогает экран, живёт в `lib/pc/input.ps1`: этот модуль только
 * проверяет аргументы модели, раскладывает их в параметры скрипта и переводит
 * JSON-ответ в текст для модели. Один инструмент — одна фабрика, как у
 * `createScreenshotTool`: реестр получает `{ spec, execute }` и ничего не знает
 * о PowerShell.
 *
 * Ни один инструмент не угадывает координаты и не подбирает окно: `pc_click`
 * требует x, y (их даёт `pc_locate`) и целевое окно — `window` или `hwnd`, —
 * без окна клик не отправляется вовсе: координаты не говорят, какому окну они
 * принадлежат. `pc_focus` — подстроку заголовка или handle, `pc_launch` — имя из
 * `~/.dsh/voice-apps.json`. Отказ здесь дешевле, чем клик в чужое окно.
 *
 * Набор и клавиши с названным окном сначала переводят фокус на него (`pc_focus`
 * в том же скрипте), а затем передают полученный `hwnd` самому действию:
 * `input.ps1` сверяет `GetForegroundWindow` с этим handle и отказывает, если
 * фокус успел уйти. Без `window` инструмент, как и раньше, пишет в активное
 * окно — там сверять нечего.
 *
 * Тиры: клик, набор, клавиши и запуск — `medium` (меняют состояние компьютера),
 * фокус — `low` (ничего не меняет, только переключает окно). Молча не проходит
 * ни один из них: политика подтверждений спрашивает всё, что выше `trivial`.
 * У набора и клавиш тир зависит от аргументов: явное окно из «опасного» списка
 * (`DANGEROUS_WINDOW_SUBSTRINGS` — мессенджеры, соцсети, почта) делает действие
 * `high`. Причина не в формальности: набор в чат — это отправленное сообщение, а
 * не правка файла, и одно «да» на набор в Блокнот не должно его открывать.
 * Активное окно Node не видит, поэтому без явного `window` тир остаётся
 * `medium`, а описание инструмента просит модель называть окно явно.
 *
 * Текст набирается через временный файл UTF-8, а не через аргумент командной
 * строки: кириллица в командной строке PowerShell ломается на кодовой странице,
 * а файл читается как UTF-8 без вариантов. Файл живёт один вызов и удаляется в
 * `finally`, даже если скрипт отказал.
 */
import { execFile as nodeExecFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runPowerShell as defaultRunPowerShell } from '../toolbox.js'
import { defaultAllowlistFile, resolveApp } from './launch-allowlist.js'

const HERE = dirname(fileURLToPath(import.meta.url))

/** Скрипт ввода: PowerShell 5.1, только ASCII, JSON в stdout. */
export const INPUT_SCRIPT = join(HERE, 'input.ps1')

/** Ввод — это человек у экрана: 15 секунд хватает и на запуск приложения. */
export const INPUT_TIMEOUT_MS = 15_000
/** Ответ инструмента короткий: координаты, число символов, заголовок окна. */
export const INPUT_MAX_OUTPUT_CHARS = 2048
/** Предел экранной координаты: больше не бывает даже на стене из мониторов. */
const MAX_COORDINATE = 100_000
/** Больше двух тысяч символов — это уже файл, а не набор текста. */
const MAX_TYPE_CHARS = 2000
/** Комбинация клавиш длиннее — почти наверняка ошибка, а не горячая клавиша. */
const MAX_KEYS_CHARS = 80
/** Заголовок окна — подстрока; короче не ищем, длиннее не надо. */
const MAX_WINDOW_CHARS = 120
/**
 * Сколько ждём немедленной ошибки запуска (нет файла, нет прав). Ошибки
 * запуска приходят асинхронно, а ждать выхода приложения нельзя: Блокнот
 * закроют через час, а инструмент обязан ответить сейчас.
 */
const LAUNCH_GRACE_MS = 200

/**
 * Окна, куда набор текста — это уже переписка, а не правка файла: мессенджеры,
 * соцсети и почта. Явно названное окно из этого списка поднимает тир
 * `pc_type`/`pc_key` до `high`: человек подтверждает отправку сообщения, а не
 * «набор текста». Регистр не важен, сравнение — по подстроке, как у блок-листа.
 */
export const DANGEROUS_WINDOW_SUBSTRINGS = Object.freeze([
  'Telegram',
  'WhatsApp',
  'Discord',
  'Slack',
  'VK',
  'ВКонтакте',
  'Mail',
  'Gmail',
  'Outlook',
  'Почта',
  'Teams',
  'Instagram',
])

/**
 * Достать JSON-объект из вывода скрипта. Копия `parseJsonObject` из
 * `lib/toolbox.js` (там она не экспортируется): скрипт пишет одну строку, но
 * служебный вывод PowerShell иногда попадает в stdout раньше неё.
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
 * Проверить ответ скрипта: JSON обязателен, `ok: false` — это отказ с причиной.
 * @param {string} stdout
 * @returns {Record<string, unknown>}
 */
function parseInputPayload(stdout) {
  const payload = parseJsonObject(stdout)
  if (payload === undefined) throw new Error('input.ps1 не вернул JSON')
  if (payload.ok === false) {
    throw new Error(typeof payload.error === 'string' && payload.error !== '' ? payload.error : 'input.ps1 отказал без причины')
  }
  return payload
}

/**
 * Общая часть всех инструментов ввода: один и тот же скрипт, один таймаут,
 * один и тот же блок-лист (если он настроен).
 * @param {object} [options]
 * @param {typeof defaultRunPowerShell} [options.runPowerShell]
 * @param {typeof defaultRunPowerShell} [options.powerShell] - прежнее имя
 * @param {string} [options.scriptPath]
 * @param {string} [options.blockFile] - файл блок-листа окон (его ведёт Node)
 * @param {number} [options.timeoutMs]
 */
function createInputCaller(options = {}) {
  const powerShell = typeof options.runPowerShell === 'function'
    ? options.runPowerShell
    : typeof options.powerShell === 'function'
      ? options.powerShell
      : defaultRunPowerShell
  const scriptPath = typeof options.scriptPath === 'string' && options.scriptPath !== '' ? options.scriptPath : INPUT_SCRIPT
  const blockFile = typeof options.blockFile === 'string' && options.blockFile !== '' ? options.blockFile : ''
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : INPUT_TIMEOUT_MS

  /**
   * @param {string[]} scriptArgs
   * @param {AbortSignal} [signal]
   * @returns {Promise<Record<string, unknown>>}
   */
  async function call(scriptArgs, signal) {
    const args = [...scriptArgs]
    if (blockFile !== '') args.push('-BlockFile', blockFile)
    const stdout = await powerShell({ script: scriptPath, args, timeoutMs, signal })
    return parseInputPayload(typeof stdout === 'string' ? stdout : '')
  }

  return { call, timeoutMs }
}

/**
 * Экранная координата: целое число в разумных пределах. Строка тоже
 * принимается — модель иногда присылает "320".
 * @param {unknown} value
 * @param {string} name
 * @returns {number}
 */
function toCoordinate(value, name) {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof number !== 'number' || !Number.isFinite(number)) throw new Error(`pc_click: ${name} должен быть числом`)
  const rounded = Math.round(number)
  if (Math.abs(rounded) > MAX_COORDINATE) throw new Error(`pc_click: ${name} вне диапазона экрана`)
  return rounded
}

/**
 * Окно из аргументов модели: trim, предел длины, пустая строка вместо мусора.
 * @param {unknown} value
 * @returns {string}
 */
function windowArgument(value) {
  return typeof value === 'string' ? value.trim().slice(0, MAX_WINDOW_CHARS) : ''
}

/**
 * Handle окна из аргументов модели: положительное целое или 0, если его нет.
 * Строка с числом принимается (модель иногда присылает "1234"); всё остальное —
 * ошибка аргументов. Подменить мусор окном по заголовку значило бы кликнуть не
 * туда, а молча проигнорировать — потерять точное окно, которое просили.
 * @param {unknown} value
 * @param {string} tool - имя инструмента для текста ошибки
 * @returns {number}
 */
function hwndArgument(value, tool) {
  if (value === undefined || value === null || value === '') return 0
  const number = typeof value === 'string' ? Number(value.trim()) : value
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) {
    throw new Error(`${tool}: hwnd должен быть положительным целым числом`)
  }
  return number
}

/**
 * Названо ли окно, которое относится к «опасному» списку. Пустое или
 * нестроковое значение — это не оно: без окна действие остаётся `medium`.
 * @param {unknown} window
 * @returns {boolean}
 */
export function isDangerousWindow(window) {
  if (typeof window !== 'string') return false
  const haystack = window.trim().toLowerCase()
  if (haystack === '') return false
  return DANGEROUS_WINDOW_SUBSTRINGS.some(term => haystack.includes(term.toLowerCase()))
}

/**
 * Тир набора текста и горячих клавиш — функция от аргументов: явное окно из
 * «опасного» списка даёт `high`, всё остальное `medium`. Так реестр и политика
 * подтверждений узнают про риск там, где он известен, то есть на вызове.
 * @param {object} [args]
 * @returns {'medium' | 'high'}
 */
export function tierOf(args) {
  return isDangerousWindow(args?.window) ? 'high' : 'medium'
}

/**
 * `pc_click`: клик по экранным координатам в названном окне.
 * @param {object} [options] - см. `createInputCaller`
 * @returns {{ spec: object, execute: (args?: object, context?: object) => Promise<{ content: string, metadata: object }> }}
 */
export function createClickTool(options = {}) {
  const { call, timeoutMs } = createInputCaller(options)
  const spec = {
    name: 'pc_click',
    title: 'клик по экранным координатам в окне',
    description: 'Кликает мышью по экранным координатам в пикселях. Сначала найди элемент через pc_locate — '
      + 'не угадывай координаты. Обязательно назови окно: window (часть заголовка) или hwnd — '
      + 'точка, которая не принадлежит этому окну, не нажимается. '
      + 'button: left (по умолчанию) или right; double: двойной клик.',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'integer', description: 'Экранный x в пикселях.' },
        y: { type: 'integer', description: 'Экранный y в пикселях.' },
        window: { type: 'string', description: 'Часть заголовка целевого окна, без учёта регистра.' },
        hwnd: { type: 'integer', description: 'Handle целевого окна, если он уже известен (точнее, чем window).' },
        button: { type: 'string', enum: ['left', 'right'], description: 'Кнопка мыши; по умолчанию left.' },
        double: { type: 'boolean', description: 'Двойной клик.' },
      },
      required: ['x', 'y'],
      additionalProperties: false,
    },
    tier: 'medium',
    capability: 'pc:input',
    maxOutputChars: INPUT_MAX_OUTPUT_CHARS,
    timeoutMs,
    /**
     * Действие для очереди подтверждений: точка и окно, но ни текста, ни
     * содержимого окна.
     * @param {object} [args]
     * @returns {string}
     */
    describe(args = {}) {
      const x = Math.round(Number(args?.x))
      const y = Math.round(Number(args?.y))
      const point = Number.isFinite(x) && Number.isFinite(y) ? `${x},${y}` : '?'
      const hwnd = Number(args?.hwnd)
      if (Number.isFinite(hwnd) && hwnd > 0) return `Клик в точке ${point} (окно ${Math.round(hwnd)})`
      const window = windowArgument(args?.window)
      return window === '' ? `Клик в точке ${point}` : `Клик в точке ${point} в окне «${window}»`
    },
  }

  /**
   * @param {{ x?: unknown, y?: unknown, window?: unknown, hwnd?: unknown, button?: unknown, double?: unknown }} [args]
   * @param {{ signal?: AbortSignal }} [context]
   */
  async function execute(args = {}, context = {}) {
    const x = toCoordinate(args?.x, 'x')
    const y = toCoordinate(args?.y, 'y')
    const hwnd = hwndArgument(args?.hwnd, 'pc_click')
    const window = windowArgument(args?.window)
    // Целевое окно обязательно: клик «куда получилось» — это уже чужая кнопка.
    if (hwnd === 0 && window === '') throw new Error('pc_click: нужен window или hwnd — клик без целевого окна запрещён')
    const button = args?.button === 'right' ? 'right' : 'left'
    const double = args?.double === true
    const action = button === 'right' ? 'rightclick' : double ? 'doubleclick' : 'click'
    // hwnd точнее подстроки: окно могло сменить заголовок, а handle — нет.
    const scriptArgs = hwnd > 0
      ? ['-Action', action, '-X', String(x), '-Y', String(y), '-Hwnd', String(hwnd)]
      : ['-Action', action, '-X', String(x), '-Y', String(y), '-Window', window]
    // Правая кнопка двойным кликом — это два нажатия той же кнопки; скрипт
    // делает это сам по -Double.
    if (double && button === 'right') scriptArgs.push('-Double')
    await call(scriptArgs, context?.signal)
    const label = button === 'right' ? 'Правый клик' : double ? 'Двойной клик' : 'Клик'
    const where = hwnd > 0 ? `окно ${hwnd}` : `окне «${window}»`
    /** @type {{ action: string, x: number, y: number, button: string, double: boolean, hwnd?: number, window?: string }} */
    const metadata = { action, x, y, button, double }
    if (hwnd > 0) metadata.hwnd = hwnd
    else metadata.window = window
    return {
      content: `${label}: ${x}, ${y} — ${where}.`,
      metadata,
    }
  }

  return { spec, execute }
}

/**
 * Перевести фокус на названное окно и вернуть его handle для самого действия.
 * Пустое окно — 0: набор и клавиши в активное окно остаются как были, сверять
 * там нечего. Ответ без handle — отказ: без него нельзя ни сверить фокус, ни
 * поручиться, что ввод ушёл в целевое окно.
 * @param {string} window
 * @param {string} tool - имя инструмента для текста ошибки
 * @param {(args: string[], signal?: AbortSignal) => Promise<Record<string, unknown>>} call
 * @param {{ signal?: AbortSignal } | undefined} context
 * @returns {Promise<number>}
 */
async function focusTarget(window, tool, call, context) {
  if (window === '') return 0
  const focused = await call(['-Action', 'focus', '-Window', window], context?.signal)
  const handle = Number(focused.hwnd)
  if (!Number.isInteger(handle) || handle <= 0) throw new Error(`${tool}: скрипт не назвал окно после фокусировки`)
  return handle
}

/**
 * `pc_type`: набор текста в активное окно.
 * @param {object} [options] - см. `createInputCaller`
 * @returns {{ spec: object, execute: (args?: object, context?: object) => Promise<{ content: string, metadata: object }> }}
 */
export function createTypeTool(options = {}) {
  const { call, timeoutMs } = createInputCaller(options)
  const spec = {
    name: 'pc_type',
    title: 'набор текста в окно',
    description: 'Печатает текст в активное окно (через буфер обмена, кириллица сохраняется). '
      + 'Окно можно назвать явно (window) — тогда инструмент сначала переключится на него и перед набором '
      + 'проверит, что активным осталось именно оно; если фокус ушёл, текст не вводится. '
      + 'В мессенджеры и почту набирай только с явным window: без окна действие не знает, куда пишет. '
      + 'До 2000 символов.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Текст для набора; кириллица и переносы строк допустимы.' },
        window: { type: 'string', description: 'Часть заголовка окна, в которое набирать; без него — активное окно.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    // Тир — функция от аргументов: явное окно мессенджера или почты даёт `high`.
    tier: tierOf,
    capability: 'pc:input',
    maxOutputChars: INPUT_MAX_OUTPUT_CHARS,
    timeoutMs,
    /**
     * Действие для очереди подтверждений: число символов и окно, но ни одного
     * символа набранного текста — очередь показывает её человеку и произносит.
     * @param {object} [args]
     * @returns {string}
     */
    describe(args = {}) {
      const count = typeof args?.text === 'string' ? args.text.length : 0
      const window = windowArgument(args?.window)
      return window === ''
        ? `Набрать ${count} символов в активное окно`
        : `Набрать ${count} символов в окне «${window}»`
    },
  }

  /**
   * @param {{ text?: unknown, window?: unknown }} [args]
   * @param {{ signal?: AbortSignal }} [context]
   */
  async function execute(args = {}, context = {}) {
    const text = typeof args?.text === 'string' ? args.text : ''
    if (text.trim() === '') throw new Error('pc_type: текст пуст')
    if (text.length > MAX_TYPE_CHARS) throw new Error(`pc_type: слишком длинный текст (${text.length} > ${MAX_TYPE_CHARS})`)
    const window = windowArgument(args?.window)
    // Явное окно сначала поднимается: набор идёт туда, где фокус, и отказ
    // блок-листа по целевому окну останавливает действие до временного файла.
    // Из ответа берётся handle: набор получит его же и сверит фокус сам —
    // подстрока заголовка к моменту набора уже ничего не гарантирует.
    const target = await focusTarget(window, 'pc_type', call, context)
    // Кириллица в аргументах командной строки PowerShell зависит от кодовой
    // страницы консоли; файл UTF-8 читается одинаково всегда.
    const directory = mkdtempSync(join(tmpdir(), 'voice-type-'))
    const file = join(directory, 'text.txt')
    try {
      writeFileSync(file, text, 'utf8')
      const scriptArgs = ['-Action', 'type', '-TextFile', file]
      if (target > 0) scriptArgs.push('-Hwnd', String(target))
      const payload = await call(scriptArgs, context?.signal)
      const chars = Number.isFinite(Number(payload.chars)) ? Number(payload.chars) : text.length
      /** @type {{ chars: number, usedClipboard: boolean, restored: boolean, window?: string, hwnd?: number }} */
      const metadata = { chars, usedClipboard: payload.usedClipboard === true, restored: payload.restored === true }
      if (window !== '') {
        metadata.window = window
        metadata.hwnd = target
      }
      return {
        content: window === '' ? `Напечатано ${chars} символов.` : `Напечатано ${chars} символов в окне «${window}».`,
        metadata,
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }

  return { spec, execute }
}

/**
 * `pc_key`: горячая клавиша в активное окно.
 * @param {object} [options] - см. `createInputCaller`
 * @returns {{ spec: object, execute: (args?: object, context?: object) => Promise<{ content: string, metadata: object }> }}
 */
export function createKeyTool(options = {}) {
  const { call, timeoutMs } = createInputCaller(options)
  const spec = {
    name: 'pc_key',
    title: 'горячая клавиша',
    description: 'Нажимает горячую клавишу в активном окне: ctrl+s, ctrl+shift+esc, alt+tab (без win), enter, tab, esc, '
      + 'стрелки, home/end, f1..f12. Неизвестная комбинация — отказ, а не догадка. '
      + 'С явным window сначала переключается на него и перед нажатием проверяет, что активным осталось именно оно. '
      + 'В мессенджеры и почту нажимай только с явным window.',
    parameters: {
      type: 'object',
      properties: {
        keys: { type: 'string', description: 'Комбинация: модификаторы через «+», например ctrl+s.' },
        window: { type: 'string', description: 'Часть заголовка окна, куда нажимать; без него — активное окно.' },
      },
      required: ['keys'],
      additionalProperties: false,
    },
    // Тир — функция от аргументов: явное окно мессенджера или почты даёт `high`.
    tier: tierOf,
    capability: 'pc:input',
    maxOutputChars: INPUT_MAX_OUTPUT_CHARS,
    timeoutMs,
    /**
     * Действие для очереди подтверждений: комбинация и окно, без лишнего.
     * @param {object} [args]
     * @returns {string}
     */
    describe(args = {}) {
      const keys = typeof args?.keys === 'string' ? args.keys.trim().slice(0, MAX_KEYS_CHARS) : ''
      const window = windowArgument(args?.window)
      return window === '' ? `Клавиши ${keys} в активное окно` : `Клавиши ${keys} в окне «${window}»`
    },
  }

  /**
   * @param {{ keys?: unknown, window?: unknown }} [args]
   * @param {{ signal?: AbortSignal }} [context]
   */
  async function execute(args = {}, context = {}) {
    const keys = typeof args?.keys === 'string' ? args.keys.trim() : ''
    if (keys === '') throw new Error('pc_key: укажите keys')
    if (keys.length > MAX_KEYS_CHARS) throw new Error('pc_key: слишком длинная комбинация')
    const window = windowArgument(args?.window)
    const target = await focusTarget(window, 'pc_key', call, context)
    const scriptArgs = ['-Action', 'key', '-Keys', keys]
    if (target > 0) scriptArgs.push('-Hwnd', String(target))
    const payload = await call(scriptArgs, context?.signal)
    const sent = typeof payload.keys === 'string' ? payload.keys : keys
    /** @type {{ keys: string, sent: string, window?: string, hwnd?: number }} */
    const metadata = { keys, sent }
    if (window !== '') {
      metadata.window = window
      metadata.hwnd = target
    }
    return {
      content: window === '' ? `Нажато: ${keys} (${sent}).` : `Нажато: ${keys} (${sent}) в окне «${window}».`,
      metadata,
    }
  }

  return { spec, execute }
}

/**
 * `pc_focus`: перевести окно на передний план. Только переключение — ничего не
 * печатает и не нажимает, поэтому тир ниже остальных.
 * @param {object} [options] - см. `createInputCaller`
 * @returns {{ spec: object, execute: (args?: object, context?: object) => Promise<{ content: string, metadata: object }> }}
 */
export function createFocusTool(options = {}) {
  const { call, timeoutMs } = createInputCaller(options)
  const spec = {
    name: 'pc_focus',
    title: 'фокус окна',
    description: 'Выводит окно на передний план: по части заголовка (window) или по handle (hwnd). '
      + 'Ничего не печатает и не нажимает.',
    parameters: {
      type: 'object',
      properties: {
        window: { type: 'string', description: 'Часть заголовка окна, без учёта регистра.' },
        hwnd: { type: 'integer', description: 'Handle окна, если он уже известен.' },
      },
      additionalProperties: false,
    },
    tier: 'low',
    capability: 'pc:input',
    maxOutputChars: INPUT_MAX_OUTPUT_CHARS,
    timeoutMs,
  }

  /**
   * @param {{ window?: unknown, hwnd?: unknown }} [args]
   * @param {{ signal?: AbortSignal }} [context]
   */
  async function execute(args = {}, context = {}) {
    const scriptArgs = ['-Action', 'focus']
    const hwnd = Number(args?.hwnd)
    if (Number.isFinite(hwnd) && hwnd > 0) {
      scriptArgs.push('-Hwnd', String(Math.round(hwnd)))
    } else {
      const window = windowArgument(args?.window)
      if (window === '') throw new Error('pc_focus: нужен window или hwnd')
      scriptArgs.push('-Window', window)
    }
    const payload = await call(scriptArgs, context?.signal)
    const title = typeof payload.title === 'string' ? payload.title : ''
    const handle = Number(payload.hwnd)
    return {
      content: `Фокус: «${title}» (окно ${Number.isFinite(handle) ? handle : '?'}).`,
      metadata: { hwnd: Number.isFinite(handle) ? handle : 0, title },
    }
  }

  return { spec, execute }
}

/**
 * Запустить процесс без shell: путь и аргументы массивом, ничего не склеивается
 * в строку команды. Ответ — «запущено», а не «закрыто».
 * @param {Function} execFile
 * @param {string} file
 * @param {string[]} args
 * @returns {Promise<{ started: boolean }>}
 */
function startProcess(execFile, file, args) {
  return new Promise((resolve, reject) => {
    let settled = false
    let timer
    /**
     * @param {'ok'|'error'} kind
     * @param {unknown} [value]
     */
    const settle = (kind, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (kind === 'error') reject(value)
      else resolve({ started: true })
    }
    // Ошибка запуска приходит асинхронно (ENOENT, EACCES), поэтому даём ей
    // небольшое окно. Дольше ждать нельзя: приложение работает до закрытия.
    timer = setTimeout(() => settle('ok'), LAUNCH_GRACE_MS)
    let child
    try {
      child = execFile(file, args, { windowsHide: true, detached: true, stdio: 'ignore' }, (error) => {
        if (error) settle('error', error)
        else settle('ok')
      })
    } catch (error) {
      settle('error', error)
      return
    }
    if (child !== null && typeof child === 'object') {
      if (typeof child.unref === 'function') child.unref()
      if (typeof child.once === 'function') child.once('error', error => settle('error', error))
    }
  })
}

/**
 * `pc_launch`: запуск приложения только из белого списка.
 * @param {object} [options]
 * @param {Function} [options.execFile] - запуск процесса (тесты подменяют)
 * @param {string} [options.allowlistFile] - путь к `voice-apps.json`
 * @param {number} [options.timeoutMs]
 * @returns {{ spec: object, execute: (args?: object, context?: object) => Promise<{ content: string, metadata: object }> }}
 */
export function createLaunchTool(options = {}) {
  const execFile = typeof options.execFile === 'function' ? options.execFile : nodeExecFile
  const allowlistFile = typeof options.allowlistFile === 'string' && options.allowlistFile !== ''
    ? options.allowlistFile
    : defaultAllowlistFile()
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : INPUT_TIMEOUT_MS
  const spec = {
    name: 'pc_launch',
    title: 'запуск приложения из allowlist',
    description: 'Запускает приложение, которое человек разрешил в ~/.dsh/voice-apps.json. '
      + 'Имени нет в списке, файл отсутствует, sha256 не указан или не совпал, путь относительный или вместо файла '
      + 'ссылка — отказ. Аргументы передаются массивом, без shell.',
    parameters: {
      type: 'object',
      properties: {
        app: { type: 'string', description: 'Имя приложения из ~/.dsh/voice-apps.json, например notepad.' },
      },
      required: ['app'],
      additionalProperties: false,
    },
    tier: 'medium',
    capability: 'pc:input',
    maxOutputChars: INPUT_MAX_OUTPUT_CHARS,
    timeoutMs,
    /**
     * Действие для очереди подтверждений: имя из белого списка, без путей и
     * аргументов.
     * @param {object} [args]
     * @returns {string}
     */
    describe(args = {}) {
      const name = typeof args?.app === 'string' ? args.app.trim() : ''
      return name === '' ? 'Запустить приложение' : `Запустить ${name}`
    },
  }

  /**
   * @param {{ app?: unknown }} [args]
   * @param {{ signal?: AbortSignal }} [context]
   */
  async function execute(args = {}, context = {}) {
    const name = typeof args?.app === 'string' ? args.app.trim() : ''
    if (name === '') throw new Error('pc_launch: укажите app')
    if (context?.signal?.aborted === true) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    const resolved = resolveApp(name, { file: allowlistFile })
    if (!resolved.ok) throw new Error(resolved.message)
    await startProcess(execFile, resolved.app.path, resolved.app.args)
    return {
      content: `Запущено: ${resolved.app.name} (${resolved.app.path}).`,
      metadata: { app: resolved.app.name, path: resolved.app.path, args: resolved.app.args },
    }
  }

  return { spec, execute }
}
