import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCompanionFeed, replyDigest, textFromContent } from '../lib/companion-feed.js'

function fresh(t) {
  const dir = mkdtempSync(join(tmpdir(), 'valera-companion-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let tick = 1000
  return { dir, now: () => (tick += 10) }
}

test('капибара: план из todo/write, короткий итог хода, карточка и перезапуск', (t) => {
  const { dir, now } = fresh(t)
  const feed = createCompanionFeed({ dir, now, maxCards: 2 })
  feed.updateChats([{ id: 'report', title: 'Отчёт для Ивана', project: 'Бухгалтерия' }])
  const chat = { id: 'report', header: { id: 'report', cwd: 'C:\\Projects\\Report' } }
  assert.equal(feed.handle(chat, { type: 'turn/start', seq: 1, data: { turn: 1 } }), null)
  feed.handle(chat, { type: 'user/message', seq: 2, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'Собери отчёт и проверь цифры' }] } })
  feed.handle(chat, { type: 'todo/write', seq: 3, data: { turn: 1, todos: [
    { content: 'Собрать цифры', status: 'in_progress' },
    { content: 'Сверить итоги', status: 'completed' },
  ] } })
  let snap = feed.snapshot()
  assert.equal(snap.name, 'Валера')
  assert.equal(snap.cards.length, 0)
  assert.equal(snap.plans.length, 1)
  assert.equal(snap.plans[0].chatTitle, 'Отчёт для Ивана')
  assert.equal(snap.plans[0].project, 'Бухгалтерия')
  assert.equal(snap.plans[0].turnOpen, true)
  assert.equal(snap.plans[0].pendingCount, 1)
  assert.deepEqual(snap.plans[0].items.map(item => item.status), ['in_progress', 'completed'])
  const partial = feed.handle(chat, { type: 'assistant/message', seq: 4, data: { turn: 1, interrupted: false, message: { content: [{ type: 'text', text: 'Промежуточный ответ' }] } } })
  assert.equal(partial, null)
  assert.equal(feed.snapshot().cards.length, 0)
  feed.handle(chat, { type: 'assistant/message', seq: 5, data: { turn: 1, interrupted: true, message: { content: [{ type: 'text', text: 'Оборванный ответ' }] } } })
  feed.handle(chat, { type: 'assistant/message', seq: 6, data: { turn: 1, interrupted: false, message: { content: [{ type: 'text', text: '## Готово\n**Отчёт собран** и проверен.\n\n```js\nconst secret = 1\n```\nПодробности: [файл](https://example.test/report).' }] } } })
  const card = feed.handle(chat, { type: 'turn/end', seq: 7, data: { turn: 1, reason: { kind: 'completed' } } })
  assert.ok(card)
  assert.equal(card.kind, 'completed')
  assert.equal(card.summary, 'Готово Отчёт собран и проверен. Подробности: файл.')
  assert.equal(card.request, 'Собери отчёт и проверь цифры')
  assert.ok(card.detail.includes('const secret = 1'))
  assert.equal(card.chatTitle, 'Отчёт для Ивана')
  assert.equal(card.todos.length, 2)
  assert.equal(feed.handle(chat, { type: 'turn/end', seq: 7, data: { turn: 1, reason: { kind: 'completed' } } }), null, 'старый seq не создаёт дубль')
  snap = feed.snapshot()
  assert.equal(snap.cards.length, 1)
  assert.equal(snap.totalCards, 1)
  assert.equal(snap.plans[0].turnOpen, false)
  assert.equal(snap.plans[0].pendingCount, 1)
  const saved = JSON.parse(readFileSync(join(dir, 'feed.json'), 'utf8'))
  assert.equal(saved.cards.length, 1)
  assert.equal(saved.cards[0].detail, card.detail)
  const restarted = createCompanionFeed({ dir, now })
  const after = restarted.snapshot()
  assert.equal(after.cards.length, 1)
  assert.equal(after.cards[0].summary, card.summary)
  assert.equal(after.plans[0].turnOpen, false, 'незавершённый план после перезапуска не обещает живой ход')
})

test('капибара: ошибки, выключенные сессии, делегации и лимит карточек', (t) => {
  const { dir, now } = fresh(t)
  const feed = createCompanionFeed({ dir, now, maxCards: 2 })
  feed.excludeSession('valera')
  const hidden = { id: 'valera' }
  feed.handle(hidden, { type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(feed.snapshot().cards.length, 0)
  const sub = { id: 'agent-child', header: { origin: 'subagent' } }
  feed.handle(sub, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  feed.handle(sub, { type: 'todo/write', seq: 2, data: { turn: 1, todos: [{ content: 'Скрытая работа', status: 'pending' }] } })
  feed.handle(sub, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(feed.snapshot().cards.length, 0)
  assert.equal(feed.snapshot().plans.length, 0)
  for (const [id, seq] of [['a', 1], ['b', 2], ['c', 3]]) {
    feed.handle({ id }, { type: 'turn/start', seq, data: { turn: seq } })
    feed.handle({ id }, { type: 'assistant/message', seq: seq * 10, data: { turn: seq, message: { content: [{ type: 'text', text: 'Ответ ' + id }] } } })
    feed.handle({ id }, { type: 'turn/end', seq: seq * 10 + 1, data: { turn: seq, reason: { kind: 'completed' } } })
  }
  assert.deepEqual(feed.snapshot().cards.map(card => card.sessionId), ['c', 'b'])
  assert.equal(feed.snapshot().totalCards, 3)
  feed.handle({ id: 'err' }, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  feed.handle({ id: 'err' }, { type: 'assistant/message', seq: 2, data: { turn: 1, message: { content: [{ type: 'text', text: 'Не вышло' }] } } })
  const errorCard = feed.handle({ id: 'err' }, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'error', error: { message: 'Диск переполнен' } } } })
  assert.equal(errorCard.kind, 'error')
  assert.equal(errorCard.error, 'Диск переполнен')
  assert.equal(errorCard.summary, 'Ошибка: Диск переполнен')
  assert.equal(feed.snapshot().cards.length, 2)
  assert.equal(feed.handle({ id: 'plain' }, { type: 'turn/end', seq: 1, data: { turn: 2, reason: { kind: 'aborted' } } }).summary, 'Работа остановлена до завершения.')
})

test('replyDigest и textFromContent не пропускают разметку в короткую подсказку', () => {
  assert.equal(textFromContent([{ type: 'image', text: 'нет' }, { type: 'text', text: 'раз' }, { type: 'text', text: 'два' }]), 'раз\nдва')
  assert.equal(textFromContent('  строка  '), 'строка')
  assert.equal(textFromContent(null), '')
  assert.equal(replyDigest('# Заголовок\n- **пункт** [ссылка](https://example.test)'), 'Заголовок пункт ссылка')
  assert.equal(Array.from(replyDigest('а'.repeat(300))).length, 240)
  assert.ok(replyDigest('а'.repeat(300)).endsWith('…'))
})
