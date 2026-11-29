/**
 * Журнал действий ассистента: только дописывание, только правда.
 *
 * Каждая строка — один JSON-объект: кто, что, с каким аргументом, чем кончилось
 * и сколько это заняло. Журнал нужен ровно для одного вопроса, который задают
 * после «а почему оно так сделало?»: что было выполнено, по чьей инициативе и
 * с каким результатом. Поэтому здесь нет редактирования, удаления и
 * перезаписи — только `append`.
 *
 * Запись никогда не бросает: инструмент не должен падать из-за того, что диск
 * кончился или каталог оказался чужим. Сбой журнала — молчаливая потеря
 * строки, а не потеря действия.
 *
 * Сырых аргументов в журнале нет: значения ключей `text`, `message`, `body`,
 * `clipboard`, `password`, `token`, `secret` заменяются на `***`, заголовок окна
 * обрезается до 80 символов, любое другое значение — до 200. Журнал нужен,
 * чтобы понять «почему оно так сделало», а не чтобы хранить чужой текст.
 *
 * Результат инструмента тоже не обязан попадать сюда целиком: если у него есть
 * `spec.summarize(result)`, `lib/toolbox.js` присылает готовую сводку в поле
 * `summary`, и полного `content` в строке не остаётся. Ошибки идут через
 * `maskValue`, но короткие служебные формулировки вроде `blocked window` не
 * расширяются и не дополняются аргументами — иначе диагноз утонул бы в деталях.
 *
 * Ротация простая и незаметная: файл вырос больше предела — он целиком
 * уезжает в `<файл>.1` (одна архивная копия, прошлая затирается). Режется по
 * границе файла, а не по середине строки, поэтому ни одна запись не рвётся.
 */
import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** После этого размера файл уезжает в архив. Пять мегабайт — это месяцы. */
export const MAX_LOG_BYTES = 5 * 1024 * 1024
/** Сколько символов от аргументов и результата попадает в строку. */
const FIELD_LIMIT = 1000
/** Сколько символов одного значения аргумента попадает в строку. */
const VALUE_LIMIT = 200
/** Заголовок окна короче: он нужен для «что было на экране», а не целиком. */
const WINDOW_LIMIT = 80
/** Значения этих ключей в журнал не попадают вовсе. */
const SECRET_KEYS = new Set(['text', 'message', 'body', 'clipboard', 'password', 'token', 'secret'])
/** Ключи с заголовком окна: режем коротко, но не прячем. */
const WINDOW_KEYS = new Set(['window', 'title', 'windowtitle'])
/** Чем запрос к маршруту подтвердил, что пришёл из интерфейса человека. */
const UI_EVIDENCE = new Set(['origin', 'fetch-metadata', 'none'])
const MASK = '***'

/**
 * Файл журнала по умолчанию: `%USERPROFILE%\.dsh\logs\voice-actions.jsonl`.
 * `VOICE_ACTIONS_LOG` переопределяет путь целиком (тесты и ручные прогоны),
 * `DSH_HOME` — каталог, как и у остальных файлов плагина.
 * @returns {string}
 */
export function defaultActionsLogFile() {
  if (typeof process.env.VOICE_ACTIONS_LOG === 'string' && process.env.VOICE_ACTIONS_LOG !== '') {
    return process.env.VOICE_ACTIONS_LOG
  }
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'logs', 'voice-actions.jsonl')
}

/**
 * Ограничить поле журнала по длине. Строки пишутся как есть, остальное — как
 * компактный JSON: одна строка журнала должна оставаться одной строкой.
 * @param {unknown} value
 * @param {number} [limit]
 * @returns {string}
 */
function bounded(value, limit = FIELD_LIMIT) {
  if (value === undefined || value === null) return ''
  let text
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value)
  } catch {
    text = String(value)
  }
  if (typeof text !== 'string') return ''
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

/**
 * Одно значение аргумента в том виде, в каком оно попадает в журнал: секреты
 * замаскированы, заголовок окна обрезан до 80 символов, остальное — до 200.
 * Вложенные объекты обрабатываются так же, поэтому секрет не проскочит внутри
 * `{ action: { text: '…' } }`.
 * @param {unknown} value
 * @param {string} [key]
 * @returns {unknown}
 */
function maskValue(value, key = '') {
  const name = key.toLowerCase()
  if (SECRET_KEYS.has(name)) return MASK
  if (value === undefined || value === null) return value
  if (typeof value === 'object') {
    if (Array.isArray(value)) return value.slice(0, 20).map(item => maskValue(item))
    /** @type {Record<string, unknown>} */
    const mapped = {}
    for (const [inner, item] of Object.entries(value)) mapped[inner] = maskValue(item, inner)
    return mapped
  }
  if (WINDOW_KEYS.has(name)) return bounded(value, WINDOW_LIMIT)
  if (typeof value === 'string') return bounded(value, VALUE_LIMIT)
  return value
}

/**
 * Аргументы действия для журнала: имена полей остаются, значения — по правилам
 * `maskValue`. Общая длина строки по-прежнему ограничена `FIELD_LIMIT`.
 * @param {unknown} args
 * @returns {string}
 */
function maskedArgs(args) {
  if (args === undefined || args === null) return ''
  try {
    return bounded(maskValue(args))
  } catch {
    // Циклические или слишком глубокие аргументы: строка журнала важнее деталей.
    return bounded(String(args))
  }
}

/**
 * Ошибка для журнала: текст ошибки маскируется по тем же правилам, что и
 * аргументы. У `Error` берётся сообщение — иначе перечисление полей дало бы
 * пустой объект и диагноз бы пропал.
 * @param {unknown} error
 * @returns {string}
 */
function maskedError(error) {
  if (error instanceof Error) return bounded(maskValue(error.message), FIELD_LIMIT)
  let masked
  try { masked = maskValue(error) } catch { return bounded(String(error), FIELD_LIMIT) }
  // Объект без полей — это не диагноз; сохраняем хотя бы строковое значение.
  if (masked !== null && typeof masked === 'object' && !Array.isArray(masked) && Object.keys(masked).length === 0) {
    return bounded(String(error), FIELD_LIMIT)
  }
  return bounded(masked, FIELD_LIMIT)
}

/**
 * Хранилище журнала. Путь вычисляется при каждой записи, поэтому переменная
 * окружения, выставленная после импорта модуля, всё равно действует.
 * @param {object} [options]
 * @param {string} [options.file] - путь к журналу; по умолчанию см. `defaultActionsLogFile`
 * @param {number} [options.maxBytes] - предел размера до ротации
 * @param {(() => number) | number} [options.now] - часы (нужны тестам)
 */
export function createActionsLog(options = {}) {
  const explicitFile = typeof options.file === 'string' && options.file !== '' ? options.file : undefined
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : MAX_LOG_BYTES
  const clock = typeof options.now === 'function'
    ? options.now
    : () => (Number.isFinite(options.now) ? options.now : Date.now())
  const file = () => explicitFile ?? defaultActionsLogFile()

  /**
   * Убрать текущий файл в `.1`, если он перерос предел. Отсутствующий или
   * нечитаемый файл — не повод что-то менять.
   * @param {string} target
   */
  function rotate(target) {
    let size
    try {
      size = statSync(target).size
    } catch {
      return
    }
    if (size <= maxBytes) return
    try { rmSync(`${target}.1`, { force: true }) } catch { /* архив мог не читаться */ }
    try { renameSync(target, `${target}.1`) } catch { /* файл занят — допишем в текущий */ }
  }

  return {
    /** Текущий путь журнала. */
    file,

    /**
     * Дописать одно действие.
     * @param {object} entry
     * @param {string} entry.tool
     * @param {string} entry.tier
     * @param {unknown} [entry.args]
     * @param {boolean} entry.ok
     * @param {number} entry.latencyMs
     * @param {'voice'|'ui'|'schedule'|'agent'} entry.initiator
     * @param {'origin'|'fetch-metadata'|'none'} [entry.uiEvidence] - чем доказан
     *   интерфейс: `Origin`, метка Fetch Metadata или ни то ни другое (Desktop)
     * @param {unknown} [entry.result]
     * @param {unknown} [entry.summary] - короткая сводка результата вместо
     *   полного `content`: её отдаёт `spec.summarize` инструмента
     * @param {unknown} [entry.error]
     */
    record(entry = {}) {
      const target = file()
      try {
        mkdirSync(dirname(target), { recursive: true })
        rotate(target)
        // Сводка заменяет результат, а не дополняет его: два поля об одном и
        // том же только запутали бы чтение журнала.
        const summarized = entry.summary !== undefined && entry.summary !== null
        /** @type {Record<string, unknown>} */
        const line = {
          at: new Date(clock()).toISOString(),
          tool: String(entry.tool ?? ''),
          tier: String(entry.tier ?? ''),
          args: maskedArgs(entry.args),
          ok: entry.ok === true,
          latencyMs: Number.isFinite(entry.latencyMs) ? Math.round(Number(entry.latencyMs)) : 0,
          initiator: typeof entry.initiator === 'string' && entry.initiator !== '' ? entry.initiator : 'ui',
        }
        if (summarized) line.summary = bounded(maskValue(entry.summary, 'summary'), FIELD_LIMIT)
        else line.result = bounded(entry.result)
        if (UI_EVIDENCE.has(entry.uiEvidence)) line.uiEvidence = entry.uiEvidence
        // Ошибка тоже может нести пользовательский текст: маскируем её так же,
        // как аргументы, но не переписываем — короткий диагноз остаётся собой.
        if (entry.error !== undefined && entry.error !== null) line.error = maskedError(entry.error)
        appendFileSync(target, `${JSON.stringify(line)}\n`, 'utf8')
      } catch { /* журнал не имеет права ломать действие */ }
    },
  }
}
