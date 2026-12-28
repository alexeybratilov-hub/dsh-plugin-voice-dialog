import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAssistantMemory } from '../lib/assistant-memory.js'

test('history(): хронология отдельной сессии, полный текст, лимиты и выключенная запись', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'valera-memory-history-'))
  const memory = createAssistantMemory({ dir, mirror: false, now: () => 1000 })
  t.after(() => { memory.dispose(); rmSync(dir, { recursive: true, force: true }) })
  const first = memory.remember({ role: 'user', text: 'Старый вопрос', sessionId: 'a', ts: 100, eventKey: 'a-u1' })
  memory.remember({ role: 'assistant', text: 'Старый ответ', sessionId: 'a', ts: 101, eventKey: 'a-a1' })
  memory.remember({ role: 'user', text: 'Чужой чат', sessionId: 'b', ts: 102 })
  const fresh = memory.remember({ role: 'user', text: 'Новый вопрос\nс переносом', sessionId: 'a', ts: 103, eventKey: 'a-u2' })
  memory.remember({ role: 'assistant', text: 'Новый ответ', sessionId: 'a', ts: 104, eventKey: 'a-a2' })
  assert.equal(memory.remember({ role: 'user', text: 'дубль', sessionId: 'a', ts: 105, eventKey: 'a-u2' }), fresh)
  assert.equal(memory.summary().total, 5, 'eventKey не даёт задвоить реплику')
  let list = memory.history('a')
  assert.deepEqual(list.map(item => item.text), ['Старый вопрос', 'Старый ответ', 'Новый вопрос\nс переносом', 'Новый ответ'])
  assert.ok(list.every(item => Number.isFinite(item.ts) && Number.isFinite(item.seq) && item.id))
  assert.equal(list[2].eventKey, 'a-u2')
  assert.equal('eventKey' in first, true)
  list = memory.history('a', 2)
  assert.deepEqual(list.map(item => item.text), ['Новый вопрос\nс переносом', 'Новый ответ'])
  list = memory.history('a', 3)
  assert.deepEqual(list.map(item => item.text), ['Старый ответ', 'Новый вопрос\nс переносом', 'Новый ответ'])
  assert.deepEqual(memory.history('a', 0).map(item => item.text), ['Новый ответ'])
  list = memory.history('', 10)
  assert.deepEqual(list.map(item => item.text), ['Старый вопрос', 'Старый ответ', 'Чужой чат', 'Новый вопрос\nс переносом', 'Новый ответ'])
  assert.deepEqual(memory.history('нет-такой'), [])

  assert.equal(memory.setEnabled(false), false)
  assert.equal(memory.remember({ role: 'user', text: 'Не пишется', sessionId: 'a', ts: 110 }), null)
  assert.equal(memory.summary().total, 5)
  assert.equal(memory.history('a').length, 4)
  assert.equal(memory.setEnabled(true), true)
  memory.remember({ role: 'user', text: 'Снова пишется', sessionId: 'a', ts: 111 })
  assert.equal(memory.history('a').at(-1).text, 'Снова пишется')
  assert.equal(memory.summary().userCount, 4)
})

test('history(): maxChars оставляет свежий хвост и обрезает длинный текст без потери ролей', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'valera-memory-history-cap-'))
  const memory = createAssistantMemory({ dir, mirror: false, now: () => 1000 })
  t.after(() => { memory.dispose(); rmSync(dir, { recursive: true, force: true }) })
  memory.remember({ role: 'user', text: 'короткая старая реплика', sessionId: 's', ts: 1 })
  memory.remember({ role: 'assistant', text: 'д'.repeat(2000), sessionId: 's', ts: 2 })
  const list = memory.history('s', 10, 500)
  assert.equal(list.length, 1)
  assert.equal(list[0].role, 'assistant')
  assert.ok(list[0].text.length <= 500)
  assert.ok(list[0].text.startsWith('д'))
})
