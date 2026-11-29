/**
 * Белый список приложений для `pc_launch`: единственное место, где решается,
 * что вообще разрешено запускать.
 *
 * Список — обычный JSON-файл `%USERPROFILE%\.dsh\voice-apps.json`
 * (`VOICE_APPS_FILE` переопределяет путь, `DSH_HOME` — каталог, как у остальных
 * файлов плагина):
 *
 *   { "apps": { "notepad": { "path": "C:\\Windows\\System32\\notepad.exe",
 *                            "args": [], "sha256": "..." } } }
 *
 * Читается он каждый раз заново: человек правит файл руками, и перезапускать
 * плагин ради новой строки не должен. Модуль только читает — ни шаблона, ни
 * исправления, ни создания файла здесь нет: чинить конфиг должен человек, а
 * «allowlist пуст» — честный ответ, а не повод что-то дописать.
 *
 * Битый JSON, отсутствующий файл, строка без пути — это пустой (или короткий)
 * список, а не исключение: инструмент отвечает «не разрешено» и не падает.
 *
 * Проверка sha256 обязательна. Смысл простой: имя приложения человек настраивает
 * один раз, а файл по этому пути может подменить кто-то другой. Запись без
 * sha256 или с хешем неверного формата — невалидная: запуск отклоняется с
 * причиной, а не проходит «без проверки». Нечитаемый файл — это не «пропустить
 * проверку», а «не совпало».
 *
 * Путь обязан быть абсолютным (относительный зависит от текущего каталога
 * хоста), а сам файл — обычным файлом: символическая ссылка, junction или иной
 * reparse point отклоняются. Иначе проверенный хеш относился бы к одному файлу,
 * а запускался другой, и вся сверка выше была бы украшением.
 */
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

/** Длина sha256 в hex-виде: всё остальное — не хеш, а мусор в поле. */
const SHA256_PATTERN = /^[0-9a-f]{64}$/

/**
 * Файл списка по умолчанию: `%USERPROFILE%\.dsh\voice-apps.json`.
 * @returns {string}
 */
export function defaultAllowlistFile() {
  if (typeof process.env.VOICE_APPS_FILE === 'string' && process.env.VOICE_APPS_FILE !== '') {
    return process.env.VOICE_APPS_FILE
  }
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'voice-apps.json')
}

/**
 * Имя приложения в том виде, в каком оно ищется: регистр и лишние пробелы не
 * должны решать, разрешён запуск или нет.
 * @param {unknown} name
 * @returns {string}
 */
function normalizeName(name) {
  return typeof name === 'string' ? name.trim().toLowerCase() : ''
}

/**
 * Прочитать список. Возвращает нормализованный объект: только записи с
 * абсолютным путём, аргументы — массив строк, имя — в нижнем регистре, sha256 —
 * в нижнем регистре. Наличие и формат хеша проверяет `resolveApp`: список
 * показывает, что человек написал, а решает о запуске одно место.
 * @param {string} [file]
 * @returns {{ apps: Record<string, { name: string, path: string, args: string[], sha256?: string }> }}
 */
export function loadAllowlist(file = defaultAllowlistFile()) {
  /** @type {Record<string, { name: string, path: string, args: string[], sha256?: string }>} */
  const apps = {}
  const target = typeof file === 'string' && file !== '' ? file : defaultAllowlistFile()
  let document
  try {
    // BOM: файл могли сохранить в Блокноте, а JSON.parse его не прощает.
    document = JSON.parse(readFileSync(target, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return { apps }
  }
  const source = document !== null && typeof document === 'object' ? document.apps : undefined
  if (source === null || typeof source !== 'object' || Array.isArray(source)) return { apps }
  for (const [rawName, entry] of Object.entries(source)) {
    const name = normalizeName(rawName)
    if (name === '') continue
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const path = typeof entry.path === 'string' ? entry.path.trim() : ''
    // Относительный путь зависит от текущего каталога хоста: это не то, что
    // человек имел в виду, и не то, что можно проверить хешем.
    if (path === '' || !isAbsolute(path)) continue
    const args = Array.isArray(entry.args) ? entry.args.filter(item => typeof item === 'string') : []
    const app = { name, path, args }
    if (typeof entry.sha256 === 'string' && entry.sha256.trim() !== '') {
      app.sha256 = entry.sha256.trim().toLowerCase()
    }
    apps[name] = app
  }
  return { apps }
}

/**
 * Сообщение для пустого списка: человеку нужно знать, что именно поправить.
 * @param {string} file
 * @returns {string}
 */
export function emptyAllowlistMessage(file) {
  return `allowlist пуст: добавьте приложение в ${file}`
}

/**
 * sha256 файла; пустая строка, если файл не читается.
 * @param {string} path
 * @returns {string}
 */
function sha256File(path) {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex')
  } catch {
    return ''
  }
}

/**
 * Проверить одно имя по списку: обычный ли файл лежит по пути и совпадает ли хеш.
 * @param {string} name
 * @param {{ file?: string, apps?: Record<string, object> }} [options] - путь к
 *   списку или уже прочитанный список (тесты и повторные вызовы)
 * @returns {{ ok: true, app: { name: string, path: string, args: string[], sha256?: string } }
 *   | { ok: false, reason: 'not allowed' | 'missing file' | 'reparse point' | 'missing sha256'
 *     | 'invalid sha256' | 'hash mismatch', message: string }}
 */
export function resolveApp(name, options = {}) {
  const file = typeof options.file === 'string' && options.file !== '' ? options.file : defaultAllowlistFile()
  const apps = options.apps !== null && typeof options.apps === 'object' ? options.apps : loadAllowlist(file).apps
  const key = normalizeName(name)
  const app = key === '' ? undefined : apps[key]
  if (app === undefined) {
    const empty = Object.keys(apps).length === 0
    return {
      ok: false,
      reason: 'not allowed',
      message: empty ? emptyAllowlistMessage(file) : `приложение не разрешено: ${key === '' ? 'пустое имя' : key}`,
    }
  }
  let info
  try {
    // lstat, а не stat: ссылка или reparse point — это уже не тот файл, который
    // человек вписал в список, и проверять хеш у цели ссылки поздно.
    info = lstatSync(app.path)
  } catch {
    info = undefined
  }
  if (info === undefined) {
    return { ok: false, reason: 'missing file', message: `файл приложения не найден: ${app.path}` }
  }
  if (info.isSymbolicLink()) {
    return {
      ok: false,
      reason: 'reparse point',
      message: `reparse point вместо файла: ${app.path} не запускается`,
    }
  }
  if (!info.isFile()) {
    return { ok: false, reason: 'missing file', message: `файл приложения не найден: ${app.path}` }
  }
  // Хеш обязателен: без него «разрешено» означало бы «что угодно по этому пути».
  if (app.sha256 === undefined || app.sha256 === '') {
    return {
      ok: false,
      reason: 'missing sha256',
      message: `sha256 не указан: добавьте поле sha256 для «${app.name}» в ${file}`,
    }
  }
  if (!SHA256_PATTERN.test(app.sha256)) {
    return {
      ok: false,
      reason: 'invalid sha256',
      message: `sha256 неверного формата у «${app.name}»: нужно 64 hex-символа`,
    }
  }
  const actual = sha256File(app.path)
  if (actual !== app.sha256) {
    return {
      ok: false,
      reason: 'hash mismatch',
      message: `hash mismatch: ${app.path} (в списке ${app.sha256}, у файла ${actual === '' ? 'не читается' : actual})`,
    }
  }
  return { ok: true, app }
}
