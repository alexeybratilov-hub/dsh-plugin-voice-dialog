/**
 * Поиск элемента на экране: лестница стратегий вместо «клика наугад».
 *
 * Дамп UIA (см. `lib/pc/uia.ps1`) — это плоский список узлов вида
 * `{ id, role, name, ... }`. Модель просит «нажми ОК», и здесь решается, какой
 * именно узел она имела в виду. Правило одно и оно важнее удобства:
 * **неоднозначность — это отказ, а не догадка**. Клик не туда в чужом интерфейсе
 * необратим, поэтому при нескольких равных кандидатах возвращается `ok: false`
 * со списком того, что вообще есть на экране: модель увидит варианты и спросит
 * человека, а не выберет первый попавшийся.
 *
 * Лестница (первое непустое совпадение выигрывает, стратегия возвращается для
 * журнала):
 *   1. `exact-name`   — имя совпало точно (без регистра, trim);
 *   2. `role-and-name`— точное имя плюс точная роль (если роль задана);
 *   3. `substring`    — имя содержит искомое;
 *   4. `role`         — роль без имени (когда имени нет вовсе);
 *   5. `ordinal`      — «первый/второй/последний» или число среди совпадений
 *                       подстроки. Порядковый номер считается по похожим
 *                       элементам и только по просьбе человека; без него
 *                       неоднозначность остаётся отказом.
 *
 * Уточнение ролью применяется и к подстроке: это сужение, а не догадка — если
 * после него остался один элемент, ответ однозначен.
 *
 * Модуль чистый: ни PowerShell, ни файлов, ни часов — его можно проверять
 * таблицей случаев. Этим же модулем следующая волна будет проверять, что
 * собирается нажать.
 */

/** Сколько кандидатов показываем модели, когда однозначного ответа нет. */
export const MAX_CANDIDATES = 10

/** Порядковый номер «с конца»: так человек говорит «последний». */
export const LAST = 'last'

/** Слова-номера: «первый» = 1, «последний» = LAST. Регистр снимается заранее. */
const ORDINAL_WORDS = new Map([
  ['первый', 1], ['первая', 1], ['первое', 1],
  ['второй', 2], ['вторая', 2], ['второе', 2],
  ['третий', 3], ['третья', 3], ['третье', 3],
  ['четвертый', 4], ['четвертая', 4], ['четвертое', 4],
  ['четвёртый', 4], ['четвёртая', 4], ['четвёртое', 4],
  ['пятый', 5], ['пятая', 5], ['пятое', 5],
  ['шестой', 6], ['шестая', 6], ['шестое', 6],
  ['седьмой', 7], ['седьмая', 7], ['седьмое', 7],
  ['восьмой', 8], ['восьмая', 8], ['восьмое', 8],
  ['девятый', 9], ['девятая', 9], ['девятое', 9],
  ['десятый', 10], ['десятая', 10], ['десятое', 10],
  [LAST, LAST], ['последний', LAST], ['последняя', LAST], ['последнее', LAST],
])

/** Пустое имя для показа: лучше прочерк, чем строка из одного пробела. */
const NO_NAME = '-'

/**
 * Текст для сравнения: строка, trim, нижний регистр. Всё, что не строка и не
 * число, — пустая строка: узел без имени не должен совпадать с пустым запросом.
 * @param {unknown} value
 * @returns {string}
 */
function text(value) {
  if (typeof value === 'string') return value.trim().toLowerCase()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

/**
 * Роль в одном виде: `ControlType.Button`, `button` и `Button` — одна роль.
 * UIA отдаёт `ProgrammaticName` («ControlType.Button»), дамп его сокращает, но
 * полагаться на это в чистом модуле незачем.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeRole(value) {
  const raw = text(value)
  if (raw === '') return ''
  const tail = raw.split('.').pop()
  return tail === undefined ? '' : tail.trim()
}

/**
 * Разобрать порядковый номер: число 1..N, цифровая строка или слово
 * («первый», «второй», «последний»). Непонятное значение — `undefined`:
 * лучше не выбрать ничего, чем выбрать не то.
 * @param {unknown} value
 * @returns {number | 'last' | undefined}
 */
export function parseOrdinal(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 ? value : undefined
  }
  if (typeof value !== 'string') return undefined
  const raw = value.trim().toLowerCase()
  if (raw === '') return undefined
  if (/^\d+$/.test(raw)) {
    const number = Number.parseInt(raw, 10)
    return number >= 1 ? number : undefined
  }
  return ORDINAL_WORDS.get(raw)
}

/**
 * Как элемент выглядит в списке кандидатов: `role: name`, как в дампе.
 * @param {{ role?: unknown, name?: unknown }} node
 * @returns {string}
 */
export function describeElement(node) {
  const role = typeof node?.role === 'string' ? node.role.trim() : ''
  const name = typeof node?.name === 'string' ? node.name.trim() : ''
  const label = role === '' ? 'элемент' : role
  return `${label}: ${name === '' ? NO_NAME : name}`
}

/**
 * Список кандидатов для модели: не больше `MAX_CANDIDATES` строк.
 * @param {object[]} nodes
 * @returns {string[]}
 */
function candidatesOf(nodes) {
  return nodes.slice(0, MAX_CANDIDATES).map(node => describeElement(node))
}

/**
 * Привести вход к тому виду, с которым работает лестница: цель и пул узлов.
 * @param {unknown} target
 * @returns {{ name: string, role: string, ordinal: number | 'last' | undefined, enabledOnly: boolean }}
 */
function normalizeTarget(target) {
  const source = target !== null && typeof target === 'object' ? target : {}
  return {
    name: text(/** @type {{ name?: unknown }} */ (source).name),
    role: normalizeRole(/** @type {{ role?: unknown }} */ (source).role),
    ordinal: parseOrdinal(/** @type {{ ordinal?: unknown }} */ (source).ordinal),
    enabledOnly: /** @type {{ enabledOnly?: unknown }} */ (source).enabledOnly === true,
  }
}

/**
 * Пул узлов: только объекты, при `enabledOnly` — без заведомо выключенных.
 * @param {unknown} nodes
 * @param {{ enabledOnly: boolean }} target
 * @returns {object[]}
 */
function poolOf(nodes, target) {
  if (!Array.isArray(nodes)) return []
  const list = nodes.filter(node => node !== null && typeof node === 'object')
  if (!target.enabledOnly) return list
  return list.filter(node => /** @type {{ enabled?: unknown }} */ (node).enabled !== false)
}

/**
 * Выбрать из совпадений ступени: один — сразу, несколько — только по
 * порядковому номеру. `undefined` означает «неоднозначно, пробуй следующую
 * ступень или откажи».
 * @param {object[]} matches
 * @param {number | 'last' | undefined} ordinal
 * @param {string} strategy
 * @returns {{ ok: true, element: object, strategy: string } | { ok: false, reason: string, candidates: string[], matched: number } | undefined}
 */
function pick(matches, ordinal, strategy) {
  if (matches.length === 1) return { ok: true, element: matches[0], strategy }
  if (ordinal === undefined) return undefined
  if (ordinal === LAST) return { ok: true, element: matches[matches.length - 1], strategy: 'ordinal' }
  if (ordinal <= matches.length) return { ok: true, element: matches[ordinal - 1], strategy: 'ordinal' }
  // Номер за пределом совпадений — не повод вернуться к ступеням ниже: человек
  // сказал «третий», а третьего нет, и он должен узнать именно это.
  return { ok: false, reason: 'ordinal-out-of-range', candidates: candidatesOf(matches), matched: matches.length }
}

/**
 * Найти элемент по описанию.
 * @param {object[]} nodes - узлы дампа UIA
 * @param {{ name?: unknown, role?: unknown, ordinal?: unknown, enabledOnly?: unknown }} [target]
 * @returns {{ ok: true, element: object, strategy: string } | { ok: false, reason: string, candidates: string[], matched?: number, ambiguous?: boolean }}
 */
export function resolveElement(nodes, target = {}) {
  const wanted = normalizeTarget(target)
  const pool = poolOf(nodes, wanted)
  if (wanted.name === '' && wanted.role === '') {
    return { ok: false, reason: 'no-target', candidates: candidatesOf(pool) }
  }

  /** @type {{ strategy: string, matches: object[] }[]} */
  const stages = []
  // Порядковый номер — это счёт похожих элементов, поэтому «второй» считается по
  // подстроке (с уточнением ролью), даже если где-то нашлось точное имя: человек
  // говорит «второй файл», видя несколько файлов, а не один.
  const counted = wanted.ordinal !== undefined
  if (wanted.name !== '') {
    // Ступени идут в том порядке, в каком их понимает человек: сначала «это
    // ровно он», потом «это он и это кнопка», потом «в имени есть такое».
    const exact = pool.filter(node => text(/** @type {{ name?: unknown }} */ (node).name) === wanted.name)
    const partial = pool.filter(node => text(/** @type {{ name?: unknown }} */ (node).name).includes(wanted.name))
    if (!counted) {
      stages.push({ strategy: 'exact-name', matches: exact })
      if (wanted.role !== '') {
        stages.push({ strategy: 'role-and-name', matches: exact.filter(node => normalizeRole(/** @type {{ role?: unknown }} */ (node).role) === wanted.role) })
      }
    }
    // Уточнение ролью идёт раньше «просто подстроки»: если роль названа, она
    // сужает выбор и никогда не расширяет его.
    if (wanted.role !== '') {
      stages.push({ strategy: 'role-and-name', matches: partial.filter(node => normalizeRole(/** @type {{ role?: unknown }} */ (node).role) === wanted.role) })
    }
    stages.push({ strategy: 'substring', matches: partial })
  } else {
    stages.push({ strategy: 'role', matches: pool.filter(node => normalizeRole(/** @type {{ role?: unknown }} */ (node).role) === wanted.role) })
  }

  /** @type {object[] | undefined} */
  let ambiguous
  for (const stage of stages) {
    if (stage.matches.length === 0) continue
    const picked = pick(stage.matches, wanted.ordinal, stage.strategy)
    if (picked !== undefined) return picked
    // Первая непустая, но неоднозначная ступень — самые близкие кандидаты:
    // именно их и надо показать человеку.
    if (ambiguous === undefined) ambiguous = stage.matches
  }

  if (ambiguous !== undefined) {
    return { ok: false, reason: 'ambiguous', ambiguous: true, candidates: candidatesOf(ambiguous), matched: ambiguous.length }
  }
  return { ok: false, reason: 'not-found', candidates: candidatesOf(pool) }
}
