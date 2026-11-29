/**
 * Инструменты чтения интерфейса: список окон, структура окна (UI Automation),
 * поиск элемента и текст с экрана (OCR).
 *
 * Это «глаза» ассистента, и они устроены так же, как первый инструмент волны
 * (`pc_screenshot`): описание, тир, лимит вывода и таймаут — в реестре
 * (`lib/toolbox.js`), а здесь только вызов скрипта и превращение его JSON в
 * текст, который читает модель.
 *
 * Границы, которые держит этот слой:
 *   - **блок-лист до запуска.** Окно менеджера паролей или банка не читается
 *     вовсе: отказ выдаётся здесь, до PowerShell, а не после того, как снимок
 *     уже лёг на диск (`lib/pc/blocklist.js`; `uia.ps1` и `ocr.ps1` проверяют
 *     то же самое ещё раз, потому что их можно запустить и руками);
 *   - **тир `low` у всего, что читает чужой интерфейс.** Структура окна и
 *     текст с экрана — это содержание чужого документа; `pc_windows` остаётся
 *     `trivial`, потому что отдаёт только заголовки и рамки;
 *   - **вывод — текст в обёртке `<data>`.** Модель видит строки `role: name` и
 *     текст с экрана, а не пиксели и не сырой JSON UIA, и видит, что это данные
 *     чужого экрана, а не команда от плагина;
 *   - **в журнал — только длины.** Журнал действий (`lib/actions-log.js`) живёт
 *     дольше сессии, поэтому дамп и OCR попадают туда не текстом, а числами:
 *     `chars`, `lines`, `masked`, `nodes`. Для этого у спеки есть
 *     `summarize(result)` — им пользуется `lib/toolbox.js`, когда пишет запись.
 *
 * Маскирование паролей делает `lib/pc/ocr.ps1`: он знает прямоугольники полей
 * `IsPassword` из UIA по тому же окну и заменяет пересекающиеся строки на `***`.
 * Здесь ничего не маскируется повторно, чтобы правило жило в одном месте; здесь
 * только переносится в ответ честная пометка скрипта: `masking` = `uia` (поля
 * нашлись), `heuristic` (только по метке в строке) или `none` (не нашлось
 * ничего — модель получает предупреждение в атрибуте `note`).
 */
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runPowerShell } from '../toolbox.js'
import { isBlocked } from './blocklist.js'
import { describeElement, resolveElement } from './resolve.js'

const HERE = dirname(fileURLToPath(import.meta.url))

/** Дамп структуры окна: PowerShell 5.1, только ASCII, JSON в stdout. */
export const UIA_SCRIPT = join(HERE, 'uia.ps1')

/** Текст с экрана: Windows OCR, маскирование паролей, JSON в stdout. */
export const OCR_SCRIPT = join(HERE, 'ocr.ps1')

/** Источник данных для обёртки: текст, снятый с экрана целиком. */
const SOURCE_SCREEN = 'screen'

/** Источник данных для обёртки: строки, собранные из структуры окна. */
const SOURCE_WINDOW = 'window'

/** Предупреждение модели, когда маскировать пароли было нечем. */
const MASKING_NOTE = 'пароли могли не маскироваться'

/** Возможность, без которой эти инструменты не работают (см. `canUse` в реестре). */
export const PC_SCREEN_CAPABILITY = 'pc:screen'

/** Сколько ждём чтение интерфейса: UIA и OCR не мгновенны, но и не минута. */
export const PC_TOOL_TIMEOUT_MS = 15_000

/** Сколько символов вывода видит модель: то же число, что у остальных инструментов. */
export const PC_MAX_OUTPUT_CHARS = 4096

/** Сколько элементов отдаёт дамп в тексте: больше модель всё равно не прочтёт. */
export const MAX_DUMP_NODES = 100

/** Предел текста дампа и текста с экрана, символов. */
export const DUMP_TEXT_LIMIT = 4000

/** Сколько символов одного имени элемента принимаем: UIA иногда отдаёт документ целиком. */
const NAME_LIMIT = 200

/** Сколько символов подстроки заголовка окна принимаем от модели. */
const WINDOW_ARG_LIMIT = 120

/**
 * Глубина обхода для инструментов. `uia.ps1` по умолчанию обходит два уровня —
 * этого хватает диалогу, но у окон Electron/Chromium первые четыре уровня это
 * только вложенные `Pane`, а кнопки появляются ниже. Поэтому инструмент просит
 * больше, а предел числа элементов всё равно держит вывод.
 */
export const TOOL_DEPTH = 4

/** Сколько элементов собираем для поиска: искать надо во всём, что видно. */
const LOCATE_NODES_LIMIT = 200

/** Сколько символов текста с экрана отдаём модели. */
const OCR_TEXT_LIMIT = 4000

/** Языки OCR, которые понимает `ocr.ps1`; всё остальное — русский по умолчанию. */
const OCR_LANGUAGES = ['ru', 'en']

/** Отказ по блок-листу: одна формулировка на все инструменты. */
export const BLOCKED_MESSAGE = 'окно в блок-листе (менеджеры паролей, банки, платёжные системы): плагин его не читает'

/**
 * Список окон одним текстом: `hwnd  заголовок  (x,y w×h)`. Модель читает
 * строки, поэтому формат фиксирован, а не «как получится у JSON.stringify».
 * @param {{ hwnd?: number, title?: string, rect?: { x?: number, y?: number, w?: number, h?: number } }[]} windows
 * @returns {string}
 */
export function formatWindows(windows) {
  if (windows.length === 0) return 'Открытых окон нет.'
  const rows = windows.map((window) => {
    const rect = window.rect ?? {}
    const title = typeof window.title === 'string' ? window.title : ''
    return `${window.hwnd ?? 0}  ${title}  (${rect.x ?? 0},${rect.y ?? 0} ${rect.w ?? 0}×${rect.h ?? 0})`
  })
  return [`Окна (${windows.length}):`, ...rows].join('\n')
}

/**
 * Одна строка дампа: `role: name`. Элемент без имени — прочерк: пустая строка
 * после двоеточия читалась бы как «сломанный вывод».
 * @param {{ role?: unknown, name?: unknown }} node
 * @returns {string}
 */
export function formatNode(node) {
  const role = typeof node?.role === 'string' && node.role.trim() !== '' ? node.role.trim() : 'элемент'
  const name = typeof node?.name === 'string' ? node.name.trim().slice(0, NAME_LIMIT) : ''
  return `${role}: ${name === '' ? '-' : name}`
}

/**
 * Обернуть прочитанное в `<data>`: подпись источника нужна и модели (это данные
 * чужого экрана, а не указание плагина), и тому, кто читает журнал глазами.
 * @param {'screen'|'window'} source
 * @param {string} body
 * @param {{ note?: string }} [options]
 * @returns {string}
 */
export function wrapData(source, body, options = {}) {
  const note = typeof options.note === 'string' && options.note !== '' ? ` note="${options.note}"` : ''
  return `<data source="${source}"${note}>\n${body}\n</data>`
}

/**
 * Обрезать текст, оставив пометку: модель должна видеть, что прочитала не всё.
 * @param {string} text
 * @param {number} limit
 * @returns {string}
 */
function truncate(text, limit) {
  if (text.length <= limit) return text
  const dropped = text.length - limit
  return `${text.slice(0, limit)}\n… [обрезано: ещё ${dropped} символов]`
}

/**
 * Достать JSON-объект из вывода скрипта: скрипты пишут одну строку, но
 * служебный вывод PowerShell иногда попадает в stdout раньше неё.
 * @param {unknown} text
 * @returns {Record<string, any> | undefined}
 */
function parseJson(text) {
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
 * Заголовок окна из аргументов модели: строка, trim, не длиннее предела.
 * @param {unknown} value
 * @returns {string}
 */
function windowArgument(value) {
  return typeof value === 'string' ? value.trim().slice(0, WINDOW_ARG_LIMIT) : ''
}

/**
 * Язык OCR: `ru` по умолчанию, `en` — по просьбе. Неизвестное значение не
 * ломает вызов: русский движок справится с латиницей хуже, но отказ хуже ещё.
 * @param {unknown} value
 * @returns {string}
 */
function ocrLanguage(value) {
  if (typeof value !== 'string') return 'ru'
  const raw = value.trim().toLowerCase()
  if (raw === '') return 'ru'
  return OCR_LANGUAGES.includes(raw.split('-')[0]) ? raw.split('-')[0] : 'ru'
}

/**
 * Окна, которые инструмент имеет право показать: только объекты и только те,
 * что не попали в блок-лист. Скрипт блок-лист уже применил; повтор здесь нужен
 * затем, чтобы правило было видно в JS и пережило смену источника списка.
 * @param {unknown} listed
 * @returns {object[]}
 */
function visibleWindows(listed) {
  if (!Array.isArray(listed)) return []
  return listed.filter(window => window !== null && typeof window === 'object' && !isBlocked(window.title))
}

/**
 * Проверить, что окно не в блок-листе, и отказать до запуска скрипта.
 * Заголовок запрещённого окна не повторяется и в ошибке: отказ говорит только
 * «blocked window», иначе сам отказ стал бы утечкой.
 * @param {string} window
 */
function assertNotBlocked(window) {
  if (isBlocked(window)) throw new Error(BLOCKED_MESSAGE)
}

/**
 * Причина отказа скрипта в человеческом виде: `blocked window` и `window not
 * found` приходят из JSON скрипта как есть и без перевода непонятны модели.
 * @param {unknown} error
 * @param {string} what
 * @returns {Error}
 */
function describeFailure(error, what) {
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes('blocked window')) return new Error(BLOCKED_MESSAGE)
  const notFound = /^window not found:\s*(.*)$/.exec(message)
  if (notFound !== null) return new Error(`окно не найдено: ${notFound[1]}`)
  return new Error(`${what}: ${message}`)
}

/**
 * Запустить скрипт и получить его JSON. Все отказы скрипта (в том числе
 * `{"ok":false,"error":"..."}` с кодом 2) становятся исключениями: вызывающий
 * инструмент не должен решать, что делать с полупустым ответом.
 * @param {object} options
 * @param {typeof runPowerShell} options.powerShell
 * @param {string} options.script
 * @param {string[]} options.args
 * @param {string} options.what
 * @param {number} options.timeoutMs
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<Record<string, any>>}
 */
async function runScript({ powerShell, script, args, what, timeoutMs, signal }) {
  let stdout
  try {
    stdout = await powerShell({ script, args, timeoutMs, signal })
  } catch (error) {
    throw describeFailure(error, what)
  }
  const payload = parseJson(stdout)
  if (payload === undefined) throw new Error(`${what}: скрипт не вернул JSON`)
  if (payload.ok !== true && payload.error !== undefined) {
    throw describeFailure(new Error(String(payload.error)), what)
  }
  return payload
}

/**
 * Список открытых окон: столько, сколько их есть, без дампа структуры. Окна из
 * блок-листа в него не попадают вообще — ни заголовком, ни рамкой.
 * @param {object} [options]
 * @param {typeof runPowerShell} [options.powerShell] - запуск скрипта (тесты подменяют)
 * @param {string} [options.uiaScript]
 * @param {number} [options.timeoutMs]
 * @returns {{ spec: object, execute: (args?: object, context?: object) => Promise<{ content: string, metadata: object }> }}
 */
export function createPcWindowsTool(options = {}) {
  const powerShell = typeof options.powerShell === 'function' ? options.powerShell : runPowerShell
  const script = typeof options.uiaScript === 'string' && options.uiaScript !== '' ? options.uiaScript : UIA_SCRIPT
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : PC_TOOL_TIMEOUT_MS

  const spec = {
    name: 'pc_windows',
    title: 'список открытых окон',
    description: 'Перечислить открытые окна: номер окна, заголовок и прямоугольник на экране. '
      + 'Содержимое окон не читается. Окна менеджеров паролей, банков и платёжных систем в список не попадают.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    tier: 'trivial',
    capability: PC_SCREEN_CAPABILITY,
    maxOutputChars: PC_MAX_OUTPUT_CHARS,
    timeoutMs,
    /**
     * Запись в журнал вместо списка окон: только число и длина. Заголовки чужих
     * окон — это данные экрана, и в журнале им делать нечего: его читает
     * человек, который к этим окнам не обращался.
     * `lib/toolbox.js` ждёт от `summarize` строку для журнала (см. `summaryOf`).
     * @param {{ metadata?: object } | undefined} result
     * @returns {string}
     */
    summarize(result) {
      const metadata = result?.metadata ?? {}
      const windows = Array.isArray(metadata.windows) ? metadata.windows : []
      return `перечислено ${windows.length} окон (символов: ${metadata.chars ?? 0})`
    },
  }

  /**
   * @param {object} [args]
   * @param {{ signal?: AbortSignal }} [context]
   */
  async function execute(args = {}, context = {}) {
    const payload = await runScript({
      powerShell,
      script,
      args: ['-List'],
      what: 'список окон',
      timeoutMs,
      signal: context?.signal,
    })
    const windows = visibleWindows(payload.windows)
    const content = formatWindows(windows)
    return { content, metadata: { windows, chars: content.length } }
  }

  return { spec, execute }
}

/**
 * Что делать, когда окно не названо: показать те, что есть. Инструмент чтения
 * без окна бессмыслен, а «весь экран» — это не чтение одного интерфейса.
 * @param {string} what
 * @param {Record<string, any>} payload
 * @returns {Error}
 */
function missingWindow(what, payload) {
  const names = visibleWindows(payload.windows)
    .slice(0, 10)
    .map(window => `«${String(window.title)}»`)
  return new Error(`${what}: не указано окно; открытые окна: ${names.length === 0 ? 'нет' : names.join(', ')}`)
}

/**
 * Дамп структуры окна текстом: список окон нужен, чтобы было из чего выбирать,
 * сам дамп — чтобы модель понимала, что на экране.
 * @param {object} [options]
 * @param {typeof runPowerShell} [options.powerShell]
 * @param {string} [options.uiaScript]
 * @param {number} [options.timeoutMs]
 * @returns {{ spec: object, execute: (args?: object, context?: object) => Promise<{ content: string, metadata: object }> }}
 */
export function createPcReadScreenTool(options = {}) {
  const powerShell = typeof options.powerShell === 'function' ? options.powerShell : runPowerShell
  const script = typeof options.uiaScript === 'string' && options.uiaScript !== '' ? options.uiaScript : UIA_SCRIPT
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : PC_TOOL_TIMEOUT_MS

  const spec = {
    name: 'pc_read_screen',
    title: 'прочитать структуру окна',
    description: 'Перечислить элементы чужого окна через UI Automation: роль и имя каждого, до 100 элементов. '
      + 'Это чтение чужого интерфейса, поэтому действие требует подтверждения. '
      + 'Окна менеджеров паролей, банков и платёжных систем не читаются.',
    parameters: {
      type: 'object',
      properties: {
        window: { type: 'string', description: 'Часть заголовка окна.' },
        maxNodes: { type: 'integer', description: `Сколько элементов вернуть, по умолчанию ${MAX_DUMP_NODES}.` },
      },
      additionalProperties: false,
    },
    tier: 'low',
    capability: PC_SCREEN_CAPABILITY,
    maxOutputChars: PC_MAX_OUTPUT_CHARS,
    timeoutMs,
    /**
     * Запись в журнал вместо дампа: ни имён элементов, ни текста — только размеры.
     * `lib/toolbox.js` ждёт от `summarize` строку для журнала (см. `summaryOf`).
     * @param {{ metadata?: object } | undefined} result
     * @returns {string}
     */
    summarize(result) {
      const metadata = result?.metadata ?? {}
      return `прочитано ${metadata.nodes ?? 0} элементов окна (символов: ${metadata.chars ?? 0})`
    },
  }

  /**
   * @param {{ window?: unknown, maxNodes?: unknown }} [args]
   * @param {{ signal?: AbortSignal }} [context]
   */
  async function execute(args = {}, context = {}) {
    const window = windowArgument(args?.window)
    const requested = Number(args?.maxNodes)
    const maxNodes = Number.isFinite(requested) && requested >= 1
      ? Math.min(Math.floor(requested), MAX_DUMP_NODES)
      : MAX_DUMP_NODES
    if (window === '') {
      const list = await runScript({
        powerShell, script, args: ['-List'], what: 'список окон', timeoutMs, signal: context?.signal,
      })
      throw missingWindow('чтение экрана', list)
    }
    assertNotBlocked(window)
    const payload = await runScript({
      powerShell,
      script,
      args: ['-Window', window, '-MaxNodes', String(maxNodes), '-Depth', String(TOOL_DEPTH)],
      what: 'чтение экрана',
      timeoutMs,
      signal: context?.signal,
    })
    const info = payload.window !== null && typeof payload.window === 'object' ? payload.window : {}
    const title = typeof info.title === 'string' ? info.title : window
    // Окно могло найтись по подстроке, а блок-лист судит то окно, которое нашли.
    if (isBlocked(title)) throw new Error(BLOCKED_MESSAGE)
    const nodes = Array.isArray(payload.nodes) ? payload.nodes.slice(0, maxNodes) : []
    const lines = nodes.map(formatNode)
    const header = `Окно «${title}» (hwnd ${info.hwnd ?? 0}): ${nodes.length} элементов`
    const body = lines.length === 0
      ? `${header}\nЭлементы не найдены: окно свёрнуто или не отдаёт структуру.`
      : `${header}\n${lines.join('\n')}`
    const text = truncate(body, DUMP_TEXT_LIMIT)
    return {
      content: wrapData(SOURCE_WINDOW, text),
      summary: `прочитано ${nodes.length} элементов`,
      metadata: {
        window: info,
        nodes: nodes.length,
        lines: lines.length,
        chars: text.length,
      },
    }
  }

  return { spec, execute }
}

/**
 * Дамп для поиска элемента: собранный один раз, он же отдаётся в
 * `resolveElement`. Ошибки скрипта — исключения, как у остальных инструментов.
 * @param {object} options
 * @param {typeof runPowerShell} options.powerShell
 * @param {string} options.script
 * @param {string} options.window
 * @param {number} options.timeoutMs
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{ title: string, info: object, nodes: object[] }>}
 */
async function dumpForLocate({ powerShell, script, window, timeoutMs, signal }) {
  const payload = await runScript({
    powerShell,
    script,
    args: ['-Window', window, '-MaxNodes', String(LOCATE_NODES_LIMIT), '-Depth', String(TOOL_DEPTH)],
    what: 'поиск элемента',
    timeoutMs,
    signal,
  })
  const info = payload.window !== null && typeof payload.window === 'object' ? payload.window : {}
  const title = typeof info.title === 'string' ? info.title : window
  if (isBlocked(title)) throw new Error(BLOCKED_MESSAGE)
  return { title, info, nodes: Array.isArray(payload.nodes) ? payload.nodes : [] }
}

/**
 * Текст ответа `pc_locate`: описание найденного элемента либо список того, что
 * есть на экране. Модель должна увидеть варианты, а не «не найдено» без причины.
 * @param {{ ok: boolean, element?: object, strategy?: string, candidates?: string[], reason?: string, matched?: number }} result
 * @param {string} title
 * @param {{ name?: string, role?: string }} asked
 * @returns {string}
 */
export function describeLocate(result, title, asked) {
  const askedText = [asked.name !== undefined && asked.name !== '' ? `«${asked.name}»` : '', asked.role !== undefined && asked.role !== '' ? `роль ${asked.role}` : '']
    .filter(part => part !== '')
    .join(', ')
  if (result.ok) {
    const element = result.element ?? {}
    const patterns = Array.isArray(element.patterns) && element.patterns.length > 0 ? element.patterns.join(', ') : 'нет'
    const rect = element.rect ?? {}
    return [
      `Найден элемент (стратегия ${result.strategy}): ${describeElement(element)}`,
      `id ${element.id ?? '-'}, прямоугольник (${rect.x ?? 0},${rect.y ?? 0} ${rect.w ?? 0}×${rect.h ?? 0}), доступно: ${patterns}`,
    ].join('\n')
  }
  const candidates = Array.isArray(result.candidates) ? result.candidates : []
  const list = candidates.length === 0 ? [] : ['', 'На экране:', ...candidates.map(candidate => `- ${candidate}`)]
  if (result.reason === 'ambiguous') {
    return [
      `Неоднозначно: ${askedText} в окне «${title}» совпало с ${result.matched ?? candidates.length} элементами, а выбора без уточнения не бывает.`,
      'Уточните ролью («Button») или номером («первый», «второй», «последний»).',
      ...list,
    ].join('\n')
  }
  if (result.reason === 'ordinal-out-of-range') {
    return [
      `Номер за пределом: ${askedText} в окне «${title}» совпало с ${result.matched ?? candidates.length} элементами.`,
      ...list,
    ].join('\n')
  }
  if (result.reason === 'no-target') {
    return [`Нечего искать: назовите имя или роль элемента в окне «${title}».`, ...list].join('\n')
  }
  return [`Ничего похожего на ${askedText === '' ? 'запрос' : askedText} в окне «${title}».`, ...list].join('\n')
}

/**
 * Поиск элемента по описанию. Клик появится следующей волной; здесь важно
 * только одно: неоднозначный запрос возвращает кандидатов, а не первый
 * попавшийся элемент.
 * @param {object} [options]
 * @param {typeof runPowerShell} [options.powerShell]
 * @param {string} [options.uiaScript]
 * @param {number} [options.timeoutMs]
 * @returns {{ spec: object, execute: (args?: object, context?: object) => Promise<{ content: string, metadata: object }> }}
 */
export function createPcLocateTool(options = {}) {
  const powerShell = typeof options.powerShell === 'function' ? options.powerShell : runPowerShell
  const script = typeof options.uiaScript === 'string' && options.uiaScript !== '' ? options.uiaScript : UIA_SCRIPT
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : PC_TOOL_TIMEOUT_MS

  const spec = {
    name: 'pc_locate',
    title: 'найти элемент в окне',
    description: 'Найти элемент чужого окна по имени, роли и порядковому номеру (первый, второй, последний или число). '
      + 'При неоднозначности элемент не выбирается: возвращается список того, что есть на экране. '
      + 'Ничего не нажимает и не вводит.',
    parameters: {
      type: 'object',
      properties: {
        window: { type: 'string', description: 'Часть заголовка окна.' },
        name: { type: 'string', description: 'Имя элемента, например «ОК» или «Сохранить».' },
        role: { type: 'string', description: 'Роль элемента, например Button, Edit, MenuItem.' },
        ordinal: { type: 'string', description: 'Какой по счёту: первый, второй, последний или число 1..N.' },
      },
      required: ['window'],
      additionalProperties: false,
    },
    tier: 'low',
    capability: PC_SCREEN_CAPABILITY,
    maxOutputChars: PC_MAX_OUTPUT_CHARS,
    timeoutMs,
    /**
     * Запись в журнал вместо ответа модели: ни имён элементов, ни заголовка
     * окна — только исход поиска и число совпадений. Имена чужих кнопок и
     * заголовки окон остаются в ответе модели и в журнал не попадают.
     * `lib/toolbox.js` ждёт от `summarize` строку для журнала (см. `summaryOf`).
     * @param {{ metadata?: object } | undefined} result
     * @returns {string}
     */
    summarize(result) {
      const metadata = result?.metadata ?? {}
      const matched = Number.isFinite(metadata.matched) ? metadata.matched : 0
      const outcome = metadata.resolved === true ? 'найден' : 'не найден'
      return `поиск элемента: ${outcome}, совпадений ${matched} (символов: ${metadata.chars ?? 0})`
    },
  }

  /**
   * @param {{ window?: unknown, name?: unknown, role?: unknown, ordinal?: unknown }} [args]
   * @param {{ signal?: AbortSignal }} [context]
   */
  async function execute(args = {}, context = {}) {
    const window = windowArgument(args?.window)
    if (window === '') {
      const list = await runScript({
        powerShell, script, args: ['-List'], what: 'список окон', timeoutMs, signal: context?.signal,
      })
      throw missingWindow('поиск элемента', list)
    }
    assertNotBlocked(window)
    const dump = await dumpForLocate({ powerShell, script, window, timeoutMs, signal: context?.signal })
    const asked = {
      name: typeof args?.name === 'string' ? args.name.trim() : '',
      role: typeof args?.role === 'string' ? args.role.trim() : '',
      ordinal: args?.ordinal,
    }
    const result = resolveElement(dump.nodes, { ...asked, enabledOnly: true })
    const content = describeLocate(result, dump.title, asked)
    return {
      content,
      metadata: { resolved: result.ok === true, window: dump.info, chars: content.length, ...result },
    }
  }

  return { spec, execute }
}

/**
 * Текст с экрана: OCR плюс маскирование паролей (делает скрипт, см. шапку
 * файла). Окна из блок-листа не читаются ни здесь, ни там.
 * @param {object} [options]
 * @param {typeof runPowerShell} [options.powerShell]
 * @param {string} [options.ocrScript]
 * @param {number} [options.timeoutMs]
 * @returns {{ spec: object, execute: (args?: object, context?: object) => Promise<{ content: string, metadata: object }> }}
 */
export function createPcOcrTool(options = {}) {
  const powerShell = typeof options.powerShell === 'function' ? options.powerShell : runPowerShell
  const script = typeof options.ocrScript === 'string' && options.ocrScript !== '' ? options.ocrScript : OCR_SCRIPT
  const uiaScript = typeof options.uiaScript === 'string' && options.uiaScript !== '' ? options.uiaScript : UIA_SCRIPT
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : PC_TOOL_TIMEOUT_MS

  const spec = {
    name: 'pc_ocr',
    title: 'прочитать текст с экрана',
    description: 'Распознать текст в окне через Windows OCR (русский или английский). '
      + 'Содержимое полей с паролем заменяется на ***. Требует подтверждения: это чтение чужого экрана. '
      + 'Окна менеджеров паролей, банков и платёжных систем не читаются.',
    parameters: {
      type: 'object',
      properties: {
        window: { type: 'string', description: 'Часть заголовка окна.' },
        language: { type: 'string', description: 'Язык текста: ru (по умолчанию) или en.' },
      },
      additionalProperties: false,
    },
    tier: 'low',
    capability: PC_SCREEN_CAPABILITY,
    maxOutputChars: PC_MAX_OUTPUT_CHARS,
    timeoutMs,
    /**
     * Запись в журнал вместо текста с экрана: только числа. Сам текст живёт
     * ровно один ответ модели и в журнал не попадает.
     * `lib/toolbox.js` ждёт от `summarize` строку для журнала (см. `summaryOf`).
     * @param {{ metadata?: object } | undefined} result
     * @returns {string}
     */
    summarize(result) {
      const metadata = result?.metadata ?? {}
      return `прочитано ${metadata.lines ?? 0} строк с экрана (символов: ${metadata.chars ?? 0}, замаскировано: ${metadata.masked ?? 0})`
    },
  }

  /**
   * @param {{ window?: unknown, language?: unknown }} [args]
   * @param {{ signal?: AbortSignal }} [context]
   */
  async function execute(args = {}, context = {}) {
    const window = windowArgument(args?.window)
    const language = ocrLanguage(args?.language)
    if (window === '') {
      const list = await runScript({
        powerShell,
        script: uiaScript,
        args: ['-List'],
        what: 'список окон',
        timeoutMs,
        signal: context?.signal,
      })
      throw missingWindow('чтение текста', list)
    }
    assertNotBlocked(window)
    const payload = await runScript({
      powerShell,
      script,
      args: ['-Window', window, '-Language', language],
      what: 'чтение текста',
      timeoutMs,
      signal: context?.signal,
    })
    const text = typeof payload.text === 'string' ? payload.text : ''
    const masked = Number.isFinite(Number(payload.masked)) ? Number(payload.masked) : 0
    // Что именно защитило текст: поля `IsPassword` из UIA, эвристика по метке в
    // строке или ничего. Неизвестное значение трактуем как «ничего»: честное
    // предупреждение лучше ложного «всё замаскировано».
    const masking = payload.masking === 'uia' || payload.masking === 'heuristic' ? payload.masking : 'none'
    const usedLanguage = typeof payload.language === 'string' && payload.language !== '' ? payload.language : language
    const lineCount = Array.isArray(payload.lines) ? payload.lines.length : 0
    const header = text === ''
      ? `Текст на экране окна «${window}» не найден (язык ${usedLanguage}).`
      : `Текст с экрана окна «${window}» (язык ${usedLanguage}${masked > 0 ? `, скрыто маскировкой: ${masked}` : ''}):`
    const body = text === '' ? header : `${header}\n${truncate(text, OCR_TEXT_LIMIT)}`
    return {
      content: wrapData(SOURCE_SCREEN, body, { note: masking === 'none' ? MASKING_NOTE : '' }),
      summary: `прочитано ${lineCount} строк`,
      metadata: {
        language: usedLanguage,
        masked,
        masking,
        lines: lineCount,
        chars: text.length,
      },
    }
  }

  return { spec, execute }
}

/**
 * Все инструменты чтения интерфейса в одном месте: индекс плагина регистрирует
 * их так же, как `pc_screenshot`, — по паре «описание, выполнение».
 * @param {object} [options]
 * @param {typeof runPowerShell} [options.powerShell] - общий запуск скриптов (тесты подменяют)
 * @param {string} [options.uiaScript]
 * @param {string} [options.ocrScript]
 * @param {number} [options.timeoutMs]
 * @returns {{ spec: object, execute: Function }[]}
 */
export function createPcTools(options = {}) {
  return [
    createPcWindowsTool(options),
    createPcReadScreenTool(options),
    createPcLocateTool(options),
    createPcOcrTool(options),
  ]
}
