/**
 * Spoken answer to an approval question.
 *
 * Pure text → decision: no I/O, no state, no clock. Speech recognition returns
 * lower-case Russian without punctuation more often than not, so the phrase is
 * normalised first (ё→е, punctuation dropped, spaces collapsed) and then matched
 * against small word lists. Ambiguity is resolved towards the safe answer: a
 * phrase carrying both «да» and «нет» becomes `unknown` or a refusal, never an
 * approval.
 *
 * «Всё» — опасное слово: «да, всё верно» — это согласие с одним вопросом, а не
 * команда одобрить всю очередь. Поэтому `all` ставится только тогда, когда
 * рядом нет уточняющих слов («верно», «хорошо», «нормально», …).
 *
 * Nothing here reads or writes the approval queue; the host decides what to do
 * with `kind`, `targetId` and `all`.
 */

/** The queue hands out numbers 1..99, so a spoken number outside that is noise. */
const MAX_ACTION_ID = 99

/** Whole words that mean «да». */
const APPROVE_WORDS = new Set([
  'да', 'ага', 'угу', 'ок', 'окей', 'оки', 'окэй', 'давай', 'верно', 'точно',
  'конечно', 'хорошо', 'ладно', 'согласен', 'согласна', 'есть',
  'yes', 'yep', 'yeah', 'ok', 'okay', 'sure',
])

/** Стеммы одобрения: подтверждаю/подтверди/разрешаю/одобряю и их формы. */
const APPROVE_PREFIXES = ['подтвержд', 'подтверди', 'подтвердя', 'разреша', 'разреши', 'разреше', 'одобря', 'одобри']

/** Whole words that mean «нет». */
const DENY_WORDS = new Set(['нет', 'неа', 'нельзя', 'никогда', 'хватит', 'no', 'nope'])

/** Стеммы запрета: запрети/запрещаю/отказываюсь. */
const DENY_PREFIXES = ['запреща', 'запрети', 'запрещу', 'откаж', 'отказа', 'отказ']

/** «Не» + глагол: это не придирка к тону, а явный запрет (приоритет отрицания). */
const STRONG_DENY_SEQUENCES = [
  ['не', 'надо'],
  ['не', 'нужно'],
  ['не', 'стоит'],
  ['не', 'хочу'],
  ['не', 'разрешай'],
  ['не', 'разрешаю'],
  ['не', 'разрешать'],
  ['не', 'разрешаем'],
  ['не', 'подтверждай'],
  ['не', 'подтверждаю'],
  ['не', 'делай'],
  ['не', 'делать'],
  ['не', 'выполняй'],
  ['не', 'выполнять'],
  ['ни', 'в', 'коем', 'случае'],
]

/** «Всегда разрешай», «больше не спрашивай», «запомни, да». */
const ALWAYS_APPROVE_SEQUENCES = [
  ['всегда', 'разрешай'],
  ['всегда', 'разрешаю'],
  ['всегда', 'разрешаем'],
  ['всегда', 'разреши'],
  ['всегда', 'подтверждай'],
  ['всегда', 'подтверждаю'],
  ['всегда', 'одобряй'],
  ['всегда', 'да'],
  ['больше', 'не', 'спрашивай'],
  ['не', 'спрашивай', 'больше'],
  ['больше', 'не', 'спрашивать'],
  ['не', 'спрашивать', 'больше'],
  ['запомни', 'да'],
  ['запомни', 'разрешаю'],
  ['запомни', 'разреши'],
  ['запомни', 'подтверждаю'],
]

/** «Всегда нет», «больше не предлагай», «запомни, нет». */
const ALWAYS_DENY_SEQUENCES = [
  ['всегда', 'нет'],
  ['всегда', 'не', 'надо'],
  ['всегда', 'не', 'разрешай'],
  ['всегда', 'запрещай'],
  ['всегда', 'запрети'],
  ['всегда', 'отказывай'],
  ['больше', 'не', 'предлагай'],
  ['не', 'предлагай', 'больше'],
  ['больше', 'не', 'предлагать'],
  ['запомни', 'нет'],
  ['запомни', 'не', 'надо'],
  ['запомни', 'запрети'],
]

/** «Отмена» без объекта — это отказ от вопроса, а не «нет» на конкретное действие. */
const CANCEL_WORDS = new Set(['стоп', 'cancel', 'отбой'])

/**
 * Слова, которые превращают «всё» в «всё верно»: это согласие с показанным
 * вопросом, а не «одобри все пункты». При них «все» остаётся обычным «да».
 */
const ALL_QUALIFIERS = new Set(['верно', 'хорошо', 'нормально', 'правильно', 'так', 'понял', 'ок'])

const UNIT_VALUES = new Map([
  ['один', 1], ['одна', 1], ['одно', 1],
  ['два', 2], ['две', 2],
  ['три', 3],
  ['четыре', 4],
  ['пять', 5],
  ['шесть', 6],
  ['семь', 7],
  ['восемь', 8],
  ['девять', 9],
])

const TEEN_VALUES = new Map([
  ['десять', 10],
  ['одиннадцать', 11],
  ['двенадцать', 12],
  ['тринадцать', 13],
  ['четырнадцать', 14],
  ['пятнадцать', 15],
  ['шестнадцать', 16],
  ['семнадцать', 17],
  ['восемнадцать', 18],
  ['девятнадцать', 19],
])

const TEN_VALUES = new Map([
  ['двадцать', 20],
  ['тридцать', 30],
  ['сорок', 40],
  ['пятьдесят', 50],
  ['шестьдесят', 60],
  ['семьдесят', 70],
  ['восемьдесят', 80],
  ['девяносто', 90],
])

/** Порядковые числительные: «второй», «третьего» и т. п. */
const ORDINAL_STEMS = [
  ['перв', 1],
  ['втор', 2],
  ['трет', 3],
  ['четверт', 4],
  ['пят', 5],
  ['шест', 6],
  ['седьм', 7],
  ['восьм', 8],
  ['девят', 9],
  ['десят', 10],
]

const ORDINAL_ENDINGS = /(ый|ий|ой|ая|яя|ое|ее|ого|его|ому|ему|ым|им|ом|ем|ую|юю|ей|ых|их|ыми|ими|ья|ье|ьего|ьей)$/

/**
 * Слова фразы в нормальном виде: нижний регистр, ё→е, пунктуация выброшена,
 * пробелы схлопнуты. «Всё» и «все» после этого неразличимы — так и задумано.
 * @param {unknown} text
 * @returns {string[]}
 */
function tokenize(text) {
  if (typeof text !== 'string') return []
  return text
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
}

/**
 * Есть ли в фразе заданная последовательность слов подряд.
 * @param {string[]} tokens
 * @param {string[]} sequence
 * @returns {boolean}
 */
function hasSequence(tokens, sequence) {
  for (let index = 0; index + sequence.length <= tokens.length; index += 1) {
    let matched = true
    for (let offset = 0; offset < sequence.length; offset += 1) {
      if (tokens[index + offset] !== sequence[offset]) { matched = false; break }
    }
    if (matched) return true
  }
  return false
}

/**
 * Индекс первого слова, подходящего под предикат.
 * @param {string[]} tokens
 * @param {(token: string) => boolean} predicate
 * @returns {number}
 */
function firstIndex(tokens, predicate) {
  for (let index = 0; index < tokens.length; index += 1) {
    if (predicate(tokens[index])) return index
  }
  return -1
}

/**
 * Порядковое числительное словом: «первый» → 1, «третьего» → 3.
 * @param {string} token
 * @returns {number | undefined}
 */
function ordinalValue(token) {
  for (const [stem, value] of ORDINAL_STEMS) {
    if (token.length > stem.length && token.startsWith(stem) && ORDINAL_ENDINGS.test(token)) return value
  }
  return undefined
}

/**
 * Число в позиции `index`: цифрой, словом или составным («двадцать три»).
 * @param {string[]} tokens
 * @param {number} index
 * @returns {{ value: number, length: number } | undefined}
 */
function numberAt(tokens, index) {
  const token = tokens[index]
  if (/^\d+$/.test(token)) {
    const value = Number(token)
    return value >= 1 && value <= MAX_ACTION_ID ? { value, length: 1 } : undefined
  }
  const teen = TEEN_VALUES.get(token)
  if (teen !== undefined) return { value: teen, length: 1 }
  const ten = TEN_VALUES.get(token)
  if (ten !== undefined) {
    const unit = UNIT_VALUES.get(tokens[index + 1])
    if (unit !== undefined) return { value: ten + unit, length: 2 }
    return { value: ten, length: 1 }
  }
  const unit = UNIT_VALUES.get(token)
  if (unit !== undefined) return { value: unit, length: 1 }
  const ordinal = ordinalValue(token)
  if (ordinal !== undefined) return { value: ordinal, length: 1 }
  return undefined
}

/**
 * Номер ожидающего действия во фразе: первое число в диапазоне 1..99.
 * @param {string[]} tokens
 * @returns {number | undefined}
 */
function findTargetId(tokens) {
  for (let index = 0; index < tokens.length; index += 1) {
    const found = numberAt(tokens, index)
    if (found !== undefined) return found.value
  }
  return undefined
}

/**
 * @param {string} token
 * @returns {boolean}
 */
function isApprove(token) {
  if (APPROVE_WORDS.has(token)) return true
  return APPROVE_PREFIXES.some(prefix => token.startsWith(prefix))
}

/**
 * @param {string} token
 * @returns {boolean}
 */
function isCancel(token) {
  return CANCEL_WORDS.has(token) || token.startsWith('отмен')
}

/**
 * @param {string} token
 * @returns {boolean}
 */
function isDeny(token) {
  if (isCancel(token)) return true
  if (DENY_WORDS.has(token)) return true
  return DENY_PREFIXES.some(prefix => token.startsWith(prefix))
}

/**
 * Явный запрет: «не надо», «не разрешай», «запрети». При нём приоритет
 * отрицания не обсуждается — даже если в фразе есть «да».
 * @param {string[]} tokens
 * @returns {boolean}
 */
function isStrongDeny(tokens) {
  if (STRONG_DENY_SEQUENCES.some(sequence => hasSequence(tokens, sequence))) return true
  return tokens.some(token => DENY_PREFIXES.some(prefix => token.startsWith(prefix)))
}

/**
 * Разобрать голосовой ответ в решение по ожидающим разрешениям.
 *
 * `targetId` — номер действия, `all` — «все». Оба присутствуют в результате
 * только когда действительно прозвучали, поэтому вызывающий код отличает
 * «да» от «да, номер три» и от «да, все».
 * @param {unknown} text - фраза после распознавания речи
 * @returns {{ kind: 'approve'|'deny'|'alwaysApprove'|'alwaysDeny'|'cancel'|'unknown', targetId?: number, all?: boolean }}
 */
export function parseVoiceDecision(text) {
  const tokens = tokenize(text)
  if (tokens.length === 0) return { kind: 'unknown' }

  /** Поля, которые не зависят от решения: номер действия и «все». */
  const addressed = {}
  const targetId = findTargetId(tokens)
  if (targetId !== undefined) addressed.targetId = targetId
  // «Все» — только как явная команда: «всё», «все действия», «подтверждаю все».
  // С уточняющим словом («да, всё верно») это согласие с одним вопросом.
  if (tokens.includes('все') && !tokens.some(token => ALL_QUALIFIERS.has(token))) addressed.all = true

  if (ALWAYS_DENY_SEQUENCES.some(sequence => hasSequence(tokens, sequence))) {
    return { kind: 'alwaysDeny', ...addressed }
  }
  if (ALWAYS_APPROVE_SEQUENCES.some(sequence => hasSequence(tokens, sequence))) {
    return { kind: 'alwaysApprove', ...addressed }
  }

  const approveIndex = firstIndex(tokens, isApprove)
  const denyIndex = firstIndex(tokens, isDeny)

  if (isStrongDeny(tokens)) return { kind: 'deny', ...addressed }
  // «Отмена» без номера и без «все» — отказ от самого вопроса.
  if (firstIndex(tokens, isCancel) >= 0 && approveIndex < 0 && addressed.all !== true && addressed.targetId === undefined) {
    return { kind: 'cancel', ...addressed }
  }
  if (approveIndex >= 0 && denyIndex >= 0) {
    // «да, нет» — частая ошибка распознавания: не угадываем. «Нет, да» —
    // отрицание прозвучало первым и перевешивает.
    return { kind: approveIndex < denyIndex ? 'unknown' : 'deny', ...addressed }
  }
  if (denyIndex >= 0) return { kind: 'deny', ...addressed }
  if (approveIndex >= 0) return { kind: 'approve', ...addressed }
  // Голое «все» в диалоге подтверждения означает согласие со всеми пунктами.
  if (addressed.all === true) return { kind: 'approve', ...addressed }
  return { kind: 'unknown', ...addressed }
}
