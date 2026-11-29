/**
 * Блок-лист окон: заголовки, которые плагин не читает и не трогает вовсе.
 *
 * Причина не в удобстве, а в красных линиях модели угроз: менеджеры паролей,
 * банки, платёжные системы и государственные сервисы — это места, где на экране
 * заведомо лежат секреты, коды и платёжные данные. Никакой маскировки там не
 * достаточно: окно просто не открывается для инструментов. Список подстрок, без
 * учёта регистра: «Сбербанк Онлайн» и «sberbank» — одно и то же окно.
 *
 * Таблица живёт в двух видах, и это осознанно:
 *   - **этот массив** — владелец списка для JS: `read-tools.js` и
 *     `input-tools.js` проверяют окно до запуска PowerShell, чтобы человек
 *     получил понятный отказ, а не «script failed»;
 *   - **`lib/pc/blocked.txt`** — та же таблица на диске для `.ps1`: скрипт не
 *     может импортировать JS-модуль, поэтому `screenshot.ps1`, `uia.ps1`,
 *     `ocr.ps1` и `input.ps1` читают файл (`-BlockFile <path>`, иначе файл рядом
 *     с скриптом). Файла нет — нет и действия: отказ, а не «список пуст».
 *     Расхождение двух видов ловит тест паритета
 *     (`tests/pc-blocklist.test.js`), а не глаз.
 *
 * `VOICE_PC_BLOCKLIST` (через запятую) дополняет список, а не заменяет его:
 * расширять запрет безопасно, сужать — нет. Выключателя у проверки нет вовсе:
 * пустая таблица означала бы «всё можно», поэтому недоступная таблица — это
 * отказ с причиной (`BlocklistUnavailableError`), а не разрешение.
 */
import { fileURLToPath } from 'node:url'

/**
 * Файл таблицы для PowerShell-скриптов: та же подстрока на строку, но на диске.
 * Скрипты находят его и без аргументов (рядом с собой); путь нужен тем, кто
 * передаёт свой файл или проверяет паритет списков.
 */
export const BLOCKED_FILE = fileURLToPath(new URL('./blocked.txt', import.meta.url))

/** Переменная с дополнительными подстроками: «1С, Jira». */
export const BLOCKLIST_ENV = 'VOICE_PC_BLOCKLIST'

/**
 * Отказ блок-листа: таблица запретов недоступна. Отдельный тип нужен, чтобы
 * вызывающий отличил «окно под запретом» от «проверять нечем».
 */
export class BlocklistUnavailableError extends Error {
  constructor(message = 'блок-лист окон недоступен: таблица запретов пуста') {
    super(message)
    this.name = 'BlocklistUnavailableError'
  }
}

/**
 * Подстроки заголовков, которые не отдаются инструментам.
 * Регистр не важен, поэтому пары вроде `vault`/`Vault` — это один запрет;
 * список оставлен в том виде, в каком он задан требованиями, а нормализация
 * (нижний регистр, без повторов) делается в `blocklistPatterns`.
 */
export const BLOCKED_SUBSTRINGS = Object.freeze([
  // Менеджеры паролей и аутентификаторы: там пароли и одноразовые коды.
  'KeePass',
  'KeePassXC',
  '1Password',
  'Bitwarden',
  'LastPass',
  'Dashlane',
  'NordPass',
  'Keeper',
  'Enpass',
  'RoboForm',
  'Proton Pass',
  'Authenticator',
  'Менеджер паролей',
  // Банки, платёжные системы и государственные сервисы.
  'Bank',
  'Банк',
  'Сбербанк',
  'Тинькофф',
  'Т-Банк',
  'Альфа-Банк',
  'ВТБ',
  'ПСБ',
  'Точка',
  'Госуслуги',
  'ЮMoney',
  'QIWI',
  'PayPal',
  // Кошельки и крипта: ключи и seed-фразы.
  'Coinbase',
  'MetaMask',
  'Ledger',
  'Exodus',
  'Trust Wallet',
  // Прочее, где на экране заведомо секреты.
  'vault',
  'Vault',
  'Password',
  'Steam Guard',
])

/** Сколько подстрок из окружения вообще имеет смысл читать. */
const MAX_ENV_PATTERNS = 100

/** Сколько символов одной подстроки принимаем из окружения. */
const MAX_PATTERN_CHARS = 60

/**
 * Подстроки из окружения: через запятую, пустые и слишком длинные — мимо.
 * @param {Record<string, string | undefined>} env
 * @returns {string[]}
 */
function envPatterns(env) {
  const raw = String(env?.[BLOCKLIST_ENV] ?? '')
  if (raw.trim() === '') return []
  /** @type {string[]} */
  const patterns = []
  for (const part of raw.split(',')) {
    const term = part.trim()
    if (term === '' || term.length > MAX_PATTERN_CHARS) continue
    patterns.push(term)
    if (patterns.length >= MAX_ENV_PATTERNS) break
  }
  return patterns
}

/**
 * Привести список подстрок к рабочему виду: нижний регистр, без пустых строк и
 * повторов. Пустой результат — ошибка, а не «проверка выключена»: без таблицы
 * запретов окно не открывается инструментам.
 * @param {readonly string[]} terms
 * @returns {string[]}
 * @throws {BlocklistUnavailableError} когда запрещать нечем
 */
export function normalizeBlocklistTerms(terms) {
  /** @type {string[]} */
  const patterns = []
  const seen = new Set()
  for (const term of terms) {
    const pattern = term.trim().toLowerCase()
    if (pattern === '' || seen.has(pattern)) continue
    seen.add(pattern)
    patterns.push(pattern)
  }
  if (patterns.length === 0) throw new BlocklistUnavailableError()
  return patterns
}

/**
 * Действующие подстроки: встроенный список плюс дополнение из окружения, всё в
 * нижнем регистре и без повторов.
 * @param {Record<string, string | undefined>} [env] - окружение (тесты передают своё)
 * @returns {string[]}
 * @throws {BlocklistUnavailableError} когда таблица запретов недоступна
 */
export function blocklistPatterns(env = process.env) {
  return normalizeBlocklistTerms([...BLOCKED_SUBSTRINGS, ...envPatterns(env)])
}

/**
 * Подпадает ли заголовок окна под запрет. Пустой или нестроковый заголовок не
 * блокируется: окно без имени нам всё равно ничего не расскажет, а отказывать
 * «на всякий случай» — значит молча ломать список окон.
 * @param {unknown} title
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 * @throws {BlocklistUnavailableError} когда таблица запретов недоступна
 */
export function isBlocked(title, env = process.env) {
  // Таблица проверяется первой: без неё ответ «не заблокировано» был бы
  // разрешением всего подряд.
  const patterns = blocklistPatterns(env)
  if (typeof title !== 'string') return false
  const haystack = title.trim().toLowerCase()
  if (haystack === '') return false
  return patterns.some(pattern => haystack.includes(pattern))
}
