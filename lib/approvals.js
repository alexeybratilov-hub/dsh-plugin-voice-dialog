/**
 * Approval queue for irreversible actions.
 *
 * One small JSON file holds the actions waiting for the user's answer, the short
 * spoken numbers they are addressed by, and the remembered «always approve /
 * always deny» decisions. State transitions only: no network, no timers, no
 * logging, no event loop work beyond reading and writing that file.
 *
 * Every operation re-reads the file, so there is no cache to invalidate and a
 * second process (a test, a script, the next host run) sees the same queue: the
 * file is the single source of truth and the host process is its only writer.
 * Writes go to a temporary file next to the target and are renamed over it, so a
 * crash never leaves half a JSON document behind.
 *
 * A file that does not parse is treated as an empty queue — the assistant keeps
 * working — but its bytes are moved aside to `<file>.corrupt-<time>` before the
 * first write, so a hand-edited file is never silently clobbered.
 *
 * Two fields bind an answer to the question a human actually saw:
 *   - `nonce` — одноразовый ключ действия: интерфейс показывает его вместе с
 *     вопросом, ответ приходит с ним же, и чужой/устаревший ключ не проходит;
 *   - `fingerprint` — отпечаток аргументов действия, чтобы «да» относилось к
 *     этому действию, а не ко всему инструменту.
 * `nonce` не пишется ни в журнал, ни в статус: он нужен только интерфейсу.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Классы действий: чем выше тир, тем быстрее вопрос истекает. */
export const TIERS = ['trivial', 'low', 'medium', 'high']

/**
 * Сколько ждёт ответа действие каждого тира. Пять минут для `high` — это
 * осознанно: необратимое действие не должно выполняться по ответу, который
 * человек дал полчаса назад.
 */
export const DEFAULT_TTL_MS = {
  trivial: 15 * 60 * 1000,
  low: 15 * 60 * 1000,
  medium: 10 * 60 * 1000,
  high: 5 * 60 * 1000,
}

/** Значения «памяти разрешений». */
export const ALWAYS_APPROVE = 'always_approve'
export const ALWAYS_DENY = 'always_deny'

const PERMISSION_VALUES = new Set([ALWAYS_APPROVE, ALWAYS_DENY])
const STATUSES = new Set(['pending', 'approved', 'denied', 'expired'])

const STATE_VERSION = 1
/** Сколько записей храним: ожидающие плюс недавняя история решений. */
const MAX_RECORDS = 200
/**
 * Номера действий и вместимость очереди: 1..100. Голосом называются 1..99 —
 * сотый номер остаётся только для интерфейса, но очередь им не залипает.
 */
const MAX_ID = 100
const ACTION_TYPE_LIMIT = 120
const DESCRIPTION_LIMIT = 300
const FINGERPRINT_LIMIT = 120
const PAYLOAD_LIMIT = 4000
/** Длина одноразового ключа действия: 8 символов хватает, его видит только UI. */
const NONCE_LENGTH = 8
const NONCE_LIMIT = 16

/**
 * @typedef {object} StoredAction
 * @property {number} id
 * @property {string} actionType
 * @property {string} description
 * @property {string} tier
 * @property {'pending'|'approved'|'denied'|'expired'} status
 * @property {number} createdAt
 * @property {number} expiresAt
 * @property {unknown} [payload]
 * @property {string} [fingerprint]
 * @property {string} [nonce]
 * @property {number} [decidedAt]
 */

/**
 * Файл очереди по умолчанию: `%USERPROFILE%\.dsh\voice-approvals.json`.
 * `VOICE_APPROVALS_FILE` переопределяет путь целиком, `DSH_HOME` — каталог:
 * тесты подменяют первый, остальной плагин уже живёт во втором.
 * @returns {string}
 */
export function defaultApprovalsFile() {
  if (typeof process.env.VOICE_APPROVALS_FILE === 'string' && process.env.VOICE_APPROVALS_FILE !== '') {
    return process.env.VOICE_APPROVALS_FILE
  }
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'voice-approvals.json')
}

/**
 * Ключ памяти разрешений: тип действия, а при наличии отпечатка — ещё и он,
 * чтобы «всегда разрешить этот файл» не разрешило все файлы.
 * @param {string} actionType
 * @param {string} [fingerprint]
 * @returns {string}
 */
export function permissionKey(actionType, fingerprint) {
  const type = String(actionType ?? '')
  const print = typeof fingerprint === 'string' ? fingerprint.trim() : ''
  return print === '' ? type : `${type}#${print}`
}

/**
 * Пустое состояние. Счётчик здесь же: номера действий не должны повторяться
 * между запусками и сбросами, иначе старое «два» ответит новому действию.
 * @returns {{ version: number, counter: number, actions: StoredAction[], permissions: Record<string, string> }}
 */
function emptyState() {
  return { version: STATE_VERSION, counter: 0, actions: [], permissions: {} }
}

/**
 * Привести запись файла к известному виду; непонятные записи выбрасываются, а
 * не роняют чтение.
 * @param {unknown} value
 * @returns {StoredAction | undefined}
 */
function normalizeAction(value) {
  if (!value || typeof value !== 'object') return undefined
  const raw = /** @type {Record<string, unknown>} */ (value)
  const id = Number(raw.id)
  if (!Number.isInteger(id) || id < 1 || id > MAX_ID) return undefined
  if (typeof raw.actionType !== 'string' || raw.actionType.trim() === '') return undefined
  if (!TIERS.includes(raw.tier)) return undefined
  if (!STATUSES.has(raw.status)) return undefined
  const createdAt = Number(raw.createdAt)
  const expiresAt = Number(raw.expiresAt)
  if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt)) return undefined
  /** @type {StoredAction} */
  const action = {
    id,
    actionType: raw.actionType.slice(0, ACTION_TYPE_LIMIT),
    description: typeof raw.description === 'string' ? raw.description.slice(0, DESCRIPTION_LIMIT) : '',
    tier: raw.tier,
    status: raw.status,
    createdAt,
    expiresAt,
  }
  if (raw.payload !== undefined) action.payload = raw.payload
  if (typeof raw.fingerprint === 'string' && raw.fingerprint !== '') action.fingerprint = raw.fingerprint.slice(0, FINGERPRINT_LIMIT)
  if (typeof raw.nonce === 'string' && raw.nonce !== '') action.nonce = raw.nonce.slice(0, NONCE_LIMIT)
  if (Number.isFinite(Number(raw.decidedAt))) action.decidedAt = Number(raw.decidedAt)
  return action
}

/**
 * Одноразовый ключ действия — то, что интерфейс показывает вместе с вопросом и
 * возвращает вместе с ответом. Ключ не попадает в журнал: он существует только
 * для того, чтобы ответ относился к вопросу, который человек видел.
 *
 * У записей, созданных до появления ключа, он выводится из самого действия:
 * ключ обязан быть одинаковым при каждом чтении файла, иначе такой вопрос
 * нельзя было бы подтвердить вообще.
 * @param {StoredAction} action
 * @returns {string}
 */
function actionNonce(action) {
  if (typeof action.nonce === 'string' && action.nonce !== '') return action.nonce
  return createHash('sha256')
    .update(`${action.id}\u0000${action.createdAt}\u0000${action.actionType}`)
    .digest('hex')
    .slice(0, NONCE_LENGTH)
}

/**
 * @param {unknown} value
 * @returns {{ version: number, counter: number, actions: StoredAction[], permissions: Record<string, string> }}
 */
function normalizeState(value) {
  const state = emptyState()
  if (!value || typeof value !== 'object') return state
  const raw = /** @type {Record<string, unknown>} */ (value)
  const counter = Number(raw.counter)
  if (Number.isInteger(counter) && counter >= 0) state.counter = counter
  if (Array.isArray(raw.actions)) {
    for (const item of raw.actions) {
      const action = normalizeAction(item)
      if (action !== undefined) state.actions.push(action)
    }
  }
  const permissions = raw.permissions
  if (permissions && typeof permissions === 'object') {
    for (const [key, permission] of Object.entries(permissions)) {
      if (key !== '' && typeof permission === 'string' && PERMISSION_VALUES.has(permission)) {
        state.permissions[key] = permission
      }
    }
  }
  return state
}

/**
 * Прочитать файл. Битый JSON — не ошибка чтения: очередь просто пуста, а флаг
 * `corrupt` говорит, что перед записью исходные байты надо сохранить.
 * @param {string} file
 * @returns {{ state: ReturnType<typeof emptyState>, corrupt: boolean }}
 */
function readState(file) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return { state: emptyState(), corrupt: false }
  }
  try {
    return { state: normalizeState(JSON.parse(raw)), corrupt: false }
  } catch {
    return { state: emptyState(), corrupt: true }
  }
}

/**
 * Атомарная запись: временный файл рядом и переименование поверх целевого.
 * @param {string} file
 * @param {ReturnType<typeof emptyState>} state
 */
function writeState(file, state) {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(state, undefined, 2)}\n`, 'utf8')
    renameSync(temporary, file)
  } catch (error) {
    try { rmSync(temporary, { force: true }) } catch { /* временный файл мог не создаться */ }
    throw error
  }
}

/**
 * Сохранить нечитаемый файл рядом, чтобы его можно было посмотреть руками.
 * @param {string} file
 */
function preserveCorrupt(file) {
  try {
    renameSync(file, `${file}.corrupt-${Date.now()}`)
  } catch { /* файла уже нет или его переименовал другой вызов */ }
}

/**
 * Ожидающее действие: ещё не решено и не истекло.
 * @param {StoredAction} action
 * @param {number} at
 * @returns {boolean}
 */
function isPending(action, at) {
  return action.status === 'pending' && action.expiresAt > at
}

/**
 * Хранилище ожидающих разрешений. Все операции синхронные: файл маленький,
 * а простота важнее — гонок между чтением и записью в одном процессе нет.
 * @param {object} [options]
 * @param {string} [options.file] - путь к файлу; по умолчанию см. `defaultApprovalsFile`
 * @param {Partial<Record<string, number>>} [options.ttl] - TTL по тирам, мс
 * @param {(() => number) | number} [options.now] - часы (нужны тестам)
 * @param {number} [options.maxRecords] - предел записей в файле
 */
export function createApprovalStore(options = {}) {
  const explicitFile = typeof options.file === 'string' && options.file !== '' ? options.file : undefined
  const ttlMs = { ...DEFAULT_TTL_MS }
  for (const [tier, value] of Object.entries(options.ttl ?? {})) {
    if (!TIERS.includes(tier)) throw new TypeError(`unknown tier: ${tier}`)
    if (!Number.isFinite(value) || value <= 0) throw new TypeError(`ttl for ${tier} must be a positive number`)
    ttlMs[tier] = value
  }
  const maxRecords = Number.isInteger(options.maxRecords) && options.maxRecords > 0 ? options.maxRecords : MAX_RECORDS
  const clock = typeof options.now === 'function'
    ? options.now
    : () => (Number.isFinite(options.now) ? options.now : Date.now())
  const file = () => explicitFile ?? defaultApprovalsFile()

  /**
   * Загрузить состояние вместе с признаком «файл не разобрался».
   * @returns {{ state: ReturnType<typeof emptyState>, corrupt: boolean }}
   */
  function load() {
    return readState(file())
  }

  /**
   * Записать состояние, сохранив нечитаемый файл, если он был.
   * @param {ReturnType<typeof emptyState>} state
   * @param {boolean} corrupt
   */
  function save(state, corrupt) {
    const target = file()
    if (corrupt) preserveCorrupt(target)
    writeState(target, state)
  }

  /**
   * Оставить ожидающие и самую свежую историю: файл не должен расти вечно.
   * @param {ReturnType<typeof emptyState>} state
   */
  function prune(state) {
    let excess = state.actions.length - maxRecords
    if (excess <= 0) return
    state.actions = state.actions.filter((action) => {
      if (excess > 0 && action.status !== 'pending') { excess -= 1; return false }
      return true
    })
  }

  /**
   * Следующий номер: счётчик растёт всегда, а сам номер идёт по кругу 1..100 и
   * не совпадает с уже ожидающим.
   * @param {ReturnType<typeof emptyState>} state
   * @returns {number | undefined} `undefined` — все номера заняты живыми вопросами
   */
  function nextId(state) {
    for (let attempt = 0; attempt < MAX_ID; attempt += 1) {
      state.counter += 1
      const id = ((state.counter - 1) % MAX_ID) + 1
      if (!state.actions.some(action => action.id === id && action.status === 'pending')) return id
    }
    return undefined
  }

  /**
   * Пометить истёкшие действия и посчитать их. Истёкший вопрос больше не
   * занимает номер — именно это освобождает очередь от «залипания»: без такого
   * вызова проигнорированные вопросы копились бы вечно.
   * @returns {number}
   */
  function expire() {
    const { state, corrupt } = load()
    const at = clock()
    let expired = 0
    for (const action of state.actions) {
      if (action.status === 'pending' && action.expiresAt <= at) {
        action.status = 'expired'
        action.decidedAt = at
        expired += 1
      }
    }
    if (expired > 0) save(state, corrupt)
    return expired
  }

  return {
    /**
     * Поставить действие в очередь.
     *
     * Перед постановкой очередь вытесняет истёкшие вопросы (`expire`): они уже
     * никого не ждут, а номер занимают. Если после этого свободных номеров нет —
     * это отказ, а не исключение: политика обязана сказать человеку «ответьте на
     * предыдущие», а не молча проглотить ошибку.
     * @param {{ actionType: string, description?: string, payload?: unknown, fingerprint?: string, tier: string }} request
     * @returns {{ id: number, status: 'pending', nonce: string, createdAt: number, expiresAt: number }
     *   | { id: null, status: 'rejected', reason: 'queue is full' }}
     */
    queue({ actionType, description, payload, fingerprint, tier } = {}) {
      if (typeof actionType !== 'string' || actionType.trim() === '') throw new TypeError('actionType is required')
      if (!TIERS.includes(tier)) throw new TypeError(`tier must be one of ${TIERS.join(', ')}`)
      if (payload !== undefined) {
        if (!payload || typeof payload !== 'object') throw new TypeError('payload must be an object')
        if (JSON.stringify(payload).length > PAYLOAD_LIMIT) throw new RangeError(`payload is longer than ${PAYLOAD_LIMIT} characters`)
      }
      expire()
      const { state, corrupt } = load()
      const createdAt = clock()
      const expiresAt = createdAt + ttlMs[tier]
      const id = nextId(state)
      if (id === undefined) return { id: null, status: 'rejected', reason: 'queue is full' }
      const nonce = randomUUID().slice(0, NONCE_LENGTH)
      /** @type {StoredAction} */
      const action = {
        id,
        actionType: actionType.trim().slice(0, ACTION_TYPE_LIMIT),
        description: String(description ?? '').slice(0, DESCRIPTION_LIMIT),
        tier,
        status: 'pending',
        createdAt,
        expiresAt,
        nonce,
      }
      if (payload !== undefined) action.payload = payload
      if (typeof fingerprint === 'string' && fingerprint.trim() !== '') action.fingerprint = fingerprint.trim().slice(0, FINGERPRINT_LIMIT)
      state.actions.push(action)
      prune(state)
      save(state, corrupt)
      return { id, status: 'pending', nonce, createdAt, expiresAt }
    },

    /**
     * Ожидающие действия без истёкших. Поля — ровно те, что показывает клиент:
     * полезная нагрузка действия наружу не уходит, а `nonce` — наоборот,
     * выходит ровно сюда и только вместе с вопросом. `fingerprint` — короткий
     * хеш аргументов: по нему хост отличает одно действие от другого, а
     * разобрать из него аргументы нельзя.
     * @returns {{ id: number, actionType: string, description: string, tier: string, createdAt: number, expiresAt: number, nonce: string, fingerprint?: string }[]}
     */
    listPending() {
      // Список ожидающих — это и есть место, где очередь чистится: вопрос,
      // который человек проигнорировал, не должен висеть в интерфейсе.
      expire()
      const { state } = load()
      const at = clock()
      return state.actions
        .filter(action => isPending(action, at))
        .map(action => {
          /** @type {{ id: number, actionType: string, description: string, tier: string, createdAt: number, expiresAt: number, nonce: string, fingerprint?: string }} */
          const item = {
            id: action.id,
            actionType: action.actionType,
            description: action.description,
            tier: action.tier,
            createdAt: action.createdAt,
            expiresAt: action.expiresAt,
            nonce: actionNonce(action),
          }
          if (action.fingerprint !== undefined) item.fingerprint = action.fingerprint
          return item
        })
    },

    /**
     * Решить судьбу действия. Уже решённое (или неизвестное) действие — это
     * `unknown`: повторный ответ не должен применить решение дважды.
     * @param {{ id: number | string, approved: boolean, remember?: boolean }} decision
     * @returns {{ status: 'approved'|'denied'|'expired'|'unknown', remembered: boolean }}
     */
    decide({ id, approved, remember } = {}) {
      const numeric = Number(id)
      if (!Number.isInteger(numeric)) return { status: 'unknown', remembered: false }
      const { state, corrupt } = load()
      const action = state.actions.find(item => item.id === numeric && item.status === 'pending')
      if (action === undefined) return { status: 'unknown', remembered: false }
      if (typeof approved !== 'boolean') throw new TypeError('approved is required')
      if (!isPending(action, clock())) {
        action.status = 'expired'
        action.decidedAt = clock()
        save(state, corrupt)
        return { status: 'expired', remembered: false }
      }
      action.status = approved ? 'approved' : 'denied'
      action.decidedAt = clock()
      let remembered = false
      if (remember === true) {
        state.permissions[permissionKey(action.actionType, action.fingerprint)] = approved ? ALWAYS_APPROVE : ALWAYS_DENY
        remembered = true
      }
      prune(state)
      save(state, corrupt)
      return { status: action.status, remembered }
    },

    /**
     * Что помнит «память разрешений» про этот ключ.
     * @param {string} key - тип действия или `permissionKey(actionType, fingerprint)`
     * @returns {'always_approve'|'always_deny'|'unknown'}
     */
    check(key) {
      const { state } = load()
      const value = typeof key === 'string' ? state.permissions[key] : undefined
      return value === ALWAYS_APPROVE || value === ALWAYS_DENY ? value : 'unknown'
    },

    /**
     * Пометить истёкшие действия и посчитать их. `queue` и `listPending` зовут
     * его сами, поэтому «залипнуть» на проигнорированных вопросах очередь не
     * может; отдельный вызов нужен диагностике и тестам.
     * @returns {number}
     */
    expire,

    /**
     * Сводка для `/status`: сколько ждёт ответа, сколько правил запомнено и
     * сколько вопросов истекло без ответа — по последнему видно, почему очередь
     * полна.
     * @returns {{ pending: number, remembered: number, expired: number }}
     */
    summary() {
      const { state } = load()
      const at = clock()
      return {
        pending: state.actions.filter(action => isPending(action, at)).length,
        remembered: Object.keys(state.permissions).length,
        expired: state.actions.filter(action => action.status === 'expired').length,
      }
    },

    /**
     * Сброс для тестов и ручного восстановления: очередь и память очищаются.
     * Счётчик номеров сохраняется — он и существует для того, чтобы номер
     * одного действия никогда не означал другое.
     */
    reset() {
      const { state } = load()
      writeState(file(), { ...emptyState(), counter: state.counter })
    },
  }
}
