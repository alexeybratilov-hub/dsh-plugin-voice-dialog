/**
 * Дневник капибары-компаньона: что в обычных чатах DSH уже готово и что
 * запланировано. Это чистый обработчик событий сессий, без сети и без
 * доступа к содержимому файлов. Записи хранятся локально, только на этом
 * компьютере. Системный промпт по ним не строится — это экран уведомлений.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

const MAX_CARDS = 30
const MAX_PLANS = 20
const MAX_DETAIL = 8000
const MAX_REPLY = 20000
const MAX_TODOS = 30
const MAX_TODO_TEXT = 500
const KNOWN_KINDS = new Set(['completed', 'blocked', 'max-tokens', 'error', 'aborted'])
const TODO_STATES = new Set(['pending', 'in_progress', 'completed'])

function normalizeText(value) {
  return String(value ?? '')
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
}

function clip(value, limit) {
  const chars = Array.from(String(value ?? '').replace(/\s+/g, ' ').trim())
  if (chars.length <= limit) return chars.join('')
  return chars.slice(0, Math.max(1, limit - 1)).join('').trimEnd() + '…'
}

/** Текст мультимодального сообщения DSH: массив блоков или строка. */
export function textFromContent(content) {
  if (typeof content === 'string') return normalizeText(content).trim()
  if (!Array.isArray(content)) return ''
  return normalizeText(content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')).trim()
}

/**
 * Короткая человеческая суть заключительной реплики: убираем разметку и
 * служебные блоки, оставляя начало ответа. Полный текст сохраняется отдельно
 * для окна результата.
 */
export function replyDigest(value, limit = 240) {
  const source = normalizeText(value)
  const withoutCode = source.replace(/```[\s\S]*?```/g, ' ')
  const pieces = []
  for (const rawLine of withoutCode.split('\n')) {
    let line = rawLine.trim()
    if (line === '') continue
    if (/^#{1,6}\s+/.test(line)) line = line.replace(/^#{1,6}\s+/, '')
    if (/^>\s?/.test(line)) line = line.replace(/^>\s?/, '')
    if (/^[-*+]\s+/.test(line)) line = line.replace(/^[-*+]\s+(?:\[[ xX]\]\s*)?/, '')
    if (/^\d+[.)]\s+/.test(line)) line = line.replace(/^\d+[.)]\s+/, '')
    if (/^([-*_=]\s*){3,}$/.test(line)) continue
    if (/^\|?[\s:|-]+\|?$/.test(line)) continue
    line = line
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/[*_`~]+/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (line !== '') pieces.push(line)
    if (pieces.join(' ').length >= limit) break
  }
  return clip(pieces.join(' '), limit)
}

function normalizeTodos(value) {
  if (!Array.isArray(value)) return []
  return value.slice(0, MAX_TODOS).flatMap((todo) => {
    const text = clip(normalizeText(todo?.content), MAX_TODO_TEXT)
    if (text === '') return []
    const status = TODO_STATES.has(todo?.status) ? todo.status : 'pending'
    return [{ content: text, status }]
  })
}

function reasonDetail(reason) {
  if (!reason || typeof reason !== 'object') return ''
  const error = reason.error
  if (typeof error?.message === 'string' && error.message.trim() !== '') return clip(error.message, 500)
  if (typeof reason.reason === 'string' && reason.reason.trim() !== '') return clip(reason.reason, 500)
  if (typeof reason.reason?.message === 'string') return clip(reason.reason.message, 500)
  return ''
}

function delegated(session) {
  const header = session?.header && typeof session.header === 'object' ? session.header : {}
  const meta = session?.meta && typeof session.meta === 'object' ? session.meta : {}
  const origin = header.origin ?? meta.origin ?? session?.origin
  const parent = header.parentSession ?? meta.parentSession ?? session?.parentSession
  return Boolean(origin) || (typeof parent === 'string' && parent !== '')
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * @param {object} [options]
 * @param {string} [options.dir] каталог для feed.json
 * @param {() => number} [options.now]
 * @param {string[]} [options.excludedIds] сессии, которые не показываем (Валера)
 * @param {number} [options.maxCards]
 */
export function createCompanionFeed(options = {}) {
  const dir = options.dir || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'voice-assistant-companion')
  const file = join(dir, 'feed.json')
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const maxCards = Number.isInteger(options.maxCards) && options.maxCards > 0 ? options.maxCards : MAX_CARDS
  const excluded = new Set(Array.isArray(options.excludedIds) ? options.excludedIds : [])
  const active = new Map()
  const lastSeq = new Map()
  const chatMeta = new Map()
  let storageError = null
  let state = { version: 1, rev: 0, updatedAt: 0, cards: [], plans: [], totalCards: 0 }

  try {
    if (existsSync(file)) {
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      const cards = Array.isArray(raw?.cards) ? raw.cards
        .filter(card => card && typeof card.id === 'string' && typeof card.sessionId === 'string')
        .slice(0, maxCards) : []
      const plans = Array.isArray(raw?.plans) ? raw.plans
        .filter(plan => plan && typeof plan.sessionId === 'string' && Array.isArray(plan.items))
        .slice(0, MAX_PLANS) : []
      // Незавершённый ход после перезапуска уже не «сейчас идёт»: показываем
      // его задачи как план, но не обещаем живую работу.
      state = {
        version: 1,
        rev: Number.isFinite(Number(raw?.rev)) ? Number(raw.rev) : 0,
        updatedAt: Number(raw?.updatedAt) || 0,
        cards,
        plans: plans.map(plan => ({ ...plan, turnOpen: false })),
        totalCards: Number(raw?.totalCards) || cards.length,
      }
    }
  } catch (error) {
    storageError = errorMessage(error)
  }

  function persist() {
    try {
      mkdirSync(dir, { recursive: true })
      const temp = file + '.tmp'
      writeFileSync(temp, JSON.stringify(state), 'utf8')
      renameSync(temp, file)
      storageError = null
    } catch (error) {
      storageError = errorMessage(error)
    }
  }

  function decorateCard(card) {
    const meta = chatMeta.get(card.sessionId)
    return {
      ...card,
      chatTitle: meta?.title || card.chatTitle || 'Чат',
      project: meta?.project || card.project || '',
      todos: Array.isArray(card.todos) ? card.todos.map(item => ({ ...item })) : [],
    }
  }

  function decoratePlan(plan) {
    const meta = chatMeta.get(plan.sessionId)
    return {
      ...plan,
      chatTitle: meta?.title || plan.chatTitle || 'Чат',
      project: meta?.project || plan.project || '',
      items: plan.items.map(item => ({ ...item })),
      turnOpen: active.has(plan.sessionId) && plan.turnOpen === true,
    }
  }

  /** Снимок безопасен для JSON-ответа: только текст, статусы и метаданные. */
  function snapshot() {
    const cards = state.cards.map(decorateCard)
    const plans = state.plans.map(decoratePlan)
      .map(plan => ({ ...plan, pendingCount: plan.items.filter(item => item.status !== 'completed').length }))
      .filter(plan => plan.pendingCount > 0)
      .sort((a, b) => Number(b.turnOpen) - Number(a.turnOpen) || b.updatedAt - a.updatedAt)
      .slice(0, 12)
    return {
      name: 'Валера',
      companion: 'капибара',
      revision: state.rev,
      updatedAt: state.updatedAt,
      cards,
      plans,
      totalCards: state.totalCards,
      storageError,
      storage: { available: storageError === null, dir },
    }
  }

  function ensureActive(sessionId, turn) {
    let item = active.get(sessionId)
    if (!item || (typeof turn === 'number' && typeof item.turn === 'number' && item.turn !== turn)) {
      item = {
        sessionId, turn: typeof turn === 'number' ? turn : null, startedAt: now(),
        turnOpen: true, userText: '', lastReply: '', todos: [], changedPlan: false,
      }
      active.set(sessionId, item)
    }
    return item
  }

  function upsertPlan(sessionId, items, turn, turnOpen) {
    const meta = chatMeta.get(sessionId)
    const previous = state.plans.find(plan => plan.sessionId === sessionId)
    const next = {
      ...previous,
      sessionId,
      chatTitle: meta?.title || previous?.chatTitle || 'Чат',
      project: meta?.project || previous?.project || '',
      items,
      turnOpen,
      turn: typeof turn === 'number' ? turn : previous?.turn ?? null,
      updatedAt: now(),
    }
    state.plans = [next, ...state.plans.filter(plan => plan.sessionId !== sessionId)].slice(0, MAX_PLANS)
  }

  function touch() {
    state.rev += 1
    state.updatedAt = now()
  }

  /**
   * Скормить одно событие сессии DSH. Возвращает карточку, если ход только
   * что закончился, иначе null. Никогда не бросает наружу ошибки хранилища:
   * уведомления не должны срывать ход чата.
   * @param {{id?: string, header?: object, meta?: object}} session
   * @param {{type?: string, seq?: number, data?: any}} event
   */
  function handle(session, event) {
    if (!event || typeof event.type !== 'string') return null
    const sessionId = String(session?.id ?? '')
    if (sessionId === '' || excluded.has(sessionId) || delegated(session)) return null
    try {
      if (Number.isFinite(event.seq)) {
        const previous = lastSeq.get(sessionId)
        if (previous !== undefined && event.seq <= previous) return null
        lastSeq.set(sessionId, event.seq)
        if (lastSeq.size > 500) lastSeq.delete(lastSeq.keys().next().value)
      }
      const data = event.data
      if (event.type === 'turn/start') {
        const turn = typeof data?.turn === 'number' ? data.turn : null
        active.set(sessionId, {
          sessionId, turn, startedAt: now(), turnOpen: true, userText: '',
          lastReply: '', todos: [],
        })
        const hadPlan = state.plans.some(plan => plan.sessionId === sessionId)
        if (hadPlan) {
          state.plans = state.plans.filter(plan => plan.sessionId !== sessionId)
          touch()
          persist()
        }
        return null
      }
      if (event.type === 'user/message') {
        if (data?.source?.kind !== 'user') return null
        const text = textFromContent(data?.content)
        if (text === '') return null
        const item = ensureActive(sessionId, data?.turn)
        item.userText = text.slice(0, 4000)
        return null
      }
      if (event.type === 'todo/write') {
        const items = normalizeTodos(data?.todos)
        const item = ensureActive(sessionId, data?.turn)
        item.todos = items
        upsertPlan(sessionId, items, data?.turn, true)
        touch()
        persist()
        return null
      }
      if (event.type === 'assistant/message') {
        if (data?.interrupted === true) return null
        const text = textFromContent(data?.message?.content)
        if (text === '') return null
        const item = ensureActive(sessionId, data?.turn)
        item.lastReply = text.slice(0, MAX_REPLY)
        return null
      }
      if (event.type !== 'turn/end') return null

      const rawKind = typeof data?.reason?.kind === 'string' ? data.reason.kind : 'completed'
      const kind = KNOWN_KINDS.has(rawKind) ? rawKind : 'completed'
      const item = active.get(sessionId) || ensureActive(sessionId, data?.turn)
      const finalText = item.lastReply || ''
      const digest = replyDigest(finalText)
      const detail = reasonDetail(data?.reason)
      let summary = digest || 'Ход завершён.'
      if (kind === 'error') summary = clip('Ошибка: ' + (detail || 'ход завершился с ошибкой'), 240)
      else if (kind === 'aborted') summary = 'Работа остановлена до завершения.'
      else if (kind === 'max-tokens') summary = clip('Ответ дошёл до лимита длины. ' + digest, 240)
      else if (kind === 'blocked') summary = clip(digest || 'Нужно ваше решение, чтобы продолжить.', 240)
      const startedAt = typeof item.startedAt === 'number' ? item.startedAt : now()
      const meta = chatMeta.get(sessionId)
      const card = {
        id: randomUUID(),
        sessionId,
        chatTitle: meta?.title || 'Чат',
        project: meta?.project || '',
        kind,
        turn: typeof data?.turn === 'number' ? data.turn : item.turn,
        summary,
        request: clip(item.userText || '', 180),
        detail: normalizeText(finalText).slice(0, MAX_DETAIL),
        error: detail,
        todos: item.todos.map(todo => ({ ...todo })),
        createdAt: now(),
        durationMs: Math.max(0, now() - startedAt),
      }
      if (state.plans.some(plan => plan.sessionId === sessionId)) {
        state.plans = state.plans.map(plan => plan.sessionId === sessionId ? { ...plan, turnOpen: false, endedAt: card.createdAt } : plan)
      }
      active.delete(sessionId)
      state.cards = [card, ...state.cards].slice(0, maxCards)
      state.totalCards = Math.max(state.totalCards + 1, state.totalCards)
      touch()
      persist()
      return decorateCard(card)
    } catch (error) {
      storageError = errorMessage(error)
      return null
    }
  }

  /** Обновить названия чатов и проекты по списку sessionQuery. */
  function updateChats(chats) {
    if (!Array.isArray(chats)) return
    let changed = false
    for (const chat of chats.slice(0, 200)) {
      if (!chat || typeof chat.id !== 'string' || chat.id === '') continue
      const next = { title: clip(normalizeText(chat.title || 'Чат'), 160), project: clip(normalizeText(chat.project || ''), 120) }
      const previous = chatMeta.get(chat.id)
      if (!previous || previous.title !== next.title || previous.project !== next.project) {
        chatMeta.set(chat.id, next)
        changed = true
      }
    }
    if (!changed) return
    for (const card of state.cards) {
      const meta = chatMeta.get(card.sessionId)
      if (meta) { card.chatTitle = meta.title; card.project = meta.project }
    }
    for (const plan of state.plans) {
      const meta = chatMeta.get(plan.sessionId)
      if (meta) { plan.chatTitle = meta.title; plan.project = meta.project }
    }
    touch()
    persist()
  }

  function excludeSession(id) {
    if (typeof id === 'string' && id !== '') excluded.add(id)
  }

  return {
    handle,
    snapshot,
    updateChats,
    excludeSession,
    clearActive() { active.clear() },
    dispose() { active.clear(); lastSeq.clear() },
  }
}
