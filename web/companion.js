/* Валеру видно и слышно без сборщика: маленькая страница на чистом DOM. */
(() => {
  'use strict'

  const token = new URLSearchParams(location.hash.slice(1)).get('token') || ''
  const app = document.getElementById('app')
  const speech = document.getElementById('speech')
  const speechKicker = document.getElementById('speech-kicker')
  const bubble = document.getElementById('bubble')
  const plansSection = document.getElementById('plans-section')
  const plansList = document.getElementById('plans-list')
  const plansCount = document.getElementById('plans-count')
  const feed = document.getElementById('feed')
  const feedEmpty = document.getElementById('feed-empty')
  const feedCount = document.getElementById('feed-count')
  const offlineNote = document.getElementById('offline-note')
  const refreshButton = document.getElementById('refresh-button')
  const dialog = document.getElementById('result-dialog')

  const LABELS = {
    completed: 'Готово',
    blocked: 'Нужно решение',
    'max-tokens': 'Достигнут лимит',
    error: 'Ошибка',
    aborted: 'Остановлено',
  }
  const HEADINGS = {
    completed: 'Готово',
    blocked: 'Нужно ваше решение',
    'max-tokens': 'Ответ дошёл до лимита',
    error: 'Не получилось',
    aborted: 'Работа остановлена',
  }
  const SPEECH_LEAD = {
    completed: 'Готово: ',
    blocked: 'Нужно решение: ',
    'max-tokens': 'Ответ дошёл до лимита. ',
    error: 'Ошибка: ',
    aborted: 'Остановлено: ',
  }
  const HOLD_MS = 12000

  let currentState = null
  let lastRevision = -1
  let lastAnnouncedId = null
  let bubbleHold = null
  let freshUntil = 0
  let pollTimer = 0
  let refreshing = false
  let pulseTimer = 0

  function el(tag, className, text) {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined) node.textContent = text
    return node
  }

  function kindOf(card) {
    return Object.prototype.hasOwnProperty.call(LABELS, card.kind) ? card.kind : 'completed'
  }

  function labelOf(card) {
    return LABELS[kindOf(card)] || 'Завершено'
  }

  function cleanKind(card) {
    return kindOf(card).replace(/[^a-z-]/g, '')
  }

  function timeLabel(timestamp) {
    const date = new Date(Number(timestamp))
    if (!Number.isFinite(date.getTime())) return ''
    const clock = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' }).format(date)
    const now = new Date()
    if (date.toDateString() === now.toDateString()) return clock
    return new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short' }).format(date) + ', ' + clock
  }

  function sortPlanItems(items) {
    return items.map((item, index) => ({ ...item, index }))
      .sort((a, b) => {
        const rank = status => status === 'in_progress' ? 0 : status === 'completed' ? 2 : 1
        return rank(a.status) - rank(b.status) || a.index - b.index
      })
  }

  function pulseSpeech() {
    speech.classList.remove('pulse')
    void speech.offsetWidth
    speech.classList.add('pulse')
    clearTimeout(pulseTimer)
    pulseTimer = setTimeout(() => speech.classList.remove('pulse'), 460)
  }

  function setSpeech(kicker, text) {
    const changed = bubble.textContent !== text
    speechKicker.textContent = kicker
    bubble.textContent = text
    if (changed) pulseSpeech()
  }

  function updateSpeech() {
    if (!currentState) return
    const now = Date.now()
    const activePlans = currentState.plans || []
    const newest = currentState.cards && currentState.cards[0]
    if (newest && newest.id !== lastAnnouncedId) {
      lastAnnouncedId = newest.id
      const kind = kindOf(newest)
      bubbleHold = {
        until: now + HOLD_MS,
        kicker: labelOf(newest) + ' · ' + newest.chatTitle,
        text: (SPEECH_LEAD[kind] || '') + (newest.summary || 'Ход завершён.'),
        mood: kind === 'error' || kind === 'aborted' ? 'sad' : kind === 'completed' ? 'happy' : 'thinking',
      }
      freshUntil = bubbleHold.until
      renderFeed()
    }
    if (bubbleHold && now < bubbleHold.until) {
      app.dataset.mood = bubbleHold.mood
      setSpeech(bubbleHold.kicker, bubbleHold.text)
      return
    }
    bubbleHold = null
    if (activePlans.length > 0) {
      const open = activePlans.find(plan => plan.turnOpen) || activePlans[0]
      const total = activePlans.reduce((sum, plan) => sum + plan.pendingCount, 0)
      app.dataset.mood = 'thinking'
      setSpeech(open.turnOpen ? 'Сейчас в работе' : 'В планах',
        open.turnOpen
          ? 'Иду по шагам: «' + open.chatTitle + '». Осталось: ' + total + '.'
          : 'Запланировано в «' + open.chatTitle + '»: ' + total + '.')
      return
    }
    app.dataset.mood = 'idle'
    setSpeech('На связи', 'Я рядом. Скажу коротко, когда что-то завершится.')
  }

  function renderPlans() {
    plansList.replaceChildren()
    const plans = currentState ? currentState.plans || [] : []
    plansSection.hidden = plans.length === 0
    plansCount.textContent = plans.length ? String(plans.length) : ''
    for (const plan of plans) {
      const card = el('article', 'plan-card' + (plan.turnOpen ? ' plan-card--live' : ''))
      const head = el('div', 'plan-head')
      head.append(el('div', 'plan-title', plan.chatTitle || 'Чат'))
      if (plan.turnOpen) head.append(el('span', 'plan-live', 'сейчас'))
      card.append(head)
      const list = el('ul', 'plan-items')
      const pending = sortPlanItems(plan.items || []).filter(item => item.status !== 'completed')
      for (const item of pending.slice(0, 6)) {
        const row = el('li', 'plan-item plan-item--' + (item.status === 'in_progress' ? 'in_progress' : 'pending'))
        row.append(el('span', 'plan-item-mark', item.status === 'in_progress' ? '◐' : '○'))
        row.append(el('span', 'plan-item-text', item.content))
        list.append(row)
      }
      card.append(list)
      if (pending.length > 6) card.append(el('div', 'plan-more', 'и ещё ' + (pending.length - 6) + ' пункт(ов)'))
      if (plan.project) card.setAttribute('title', plan.project)
      plansList.append(card)
    }
  }

  function renderFeed() {
    if (!currentState) return
    const cards = Array.isArray(currentState.cards) ? currentState.cards : []
    const now = Date.now()
    feed.replaceChildren()
    feedEmpty.hidden = cards.length > 0
    feedCount.textContent = cards.length ? String(cards.length) : ''
    for (const card of cards.slice(0, 12)) {
      const kind = cleanKind(card)
      const fresh = now < freshUntil && card.id === lastAnnouncedId
      const article = el('article', 'card card--' + kind + (fresh ? ' card--fresh' : ''))
      article.dataset.cardId = card.id
      const top = el('div', 'card-top')
      top.append(el('span', 'card-badge', labelOf(card)))
      top.append(el('span', 'card-time', timeLabel(card.createdAt)))
      article.append(top)
      article.append(el('h3', 'card-title', card.chatTitle || 'Чат'))
      if (card.project) article.append(el('div', 'card-project', card.project))
      article.append(el('p', 'card-summary', card.summary || 'Ход завершён.'))
      const foot = el('div', 'card-foot')
      const todoCount = Array.isArray(card.todos) ? card.todos.length : 0
      foot.append(el('span', 'card-todos-count', todoCount > 0 ? 'чек-лист: ' + todoCount : 'итог хода'))
      const open = el('button', 'open-result', 'Открыть ›')
      open.type = 'button'
      open.setAttribute('aria-label', 'Открыть результат: ' + (card.chatTitle || 'чат'))
      open.addEventListener('click', () => { openResult(card.id) })
      foot.append(open)
      article.append(foot)
      feed.append(article)
    }
  }

  function renderState() {
    const revision = Number(currentState?.revision) || 0
    if (revision === lastRevision) return
    lastRevision = revision
    renderPlans()
    renderFeed()
  }

  function openResult(cardId) {
    const card = currentState?.cards?.find(item => item.id === cardId)
    if (!card) return
    const kind = cleanKind(card)
    const badge = document.getElementById('result-badge')
    badge.textContent = labelOf(card)
    badge.className = 'badge badge--' + kind
    document.getElementById('result-title').textContent = HEADINGS[kindOf(card)] || 'Результат'
    const meta = ['Чат «' + (card.chatTitle || 'Чат') + '»', card.project, timeLabel(card.createdAt)].filter(Boolean)
    document.getElementById('result-meta').textContent = meta.join(' · ')
    const requestWrap = document.getElementById('result-request-wrap')
    requestWrap.hidden = !card.request
    document.getElementById('result-request').textContent = card.request || ''
    document.getElementById('result-summary').textContent = card.summary || 'Ход завершён.'
    const errorWrap = document.getElementById('result-error-wrap')
    errorWrap.hidden = !card.error
    document.getElementById('result-error').textContent = card.error || ''
    const detailWrap = document.getElementById('result-detail-wrap')
    const detail = String(card.detail || '').trim()
    detailWrap.hidden = detail === ''
    detailWrap.open = false
    document.getElementById('result-detail').textContent = detail
    const todosWrap = document.getElementById('result-todos-wrap')
    const todosList = document.getElementById('result-todos')
    todosList.replaceChildren()
    const todos = Array.isArray(card.todos) ? card.todos : []
    todosWrap.hidden = todos.length === 0
    for (const item of todos) {
      const row = el('li', item.status === 'completed' ? 'checked' : '')
      row.append(el('span', 'check', item.status === 'completed' ? '✓' : item.status === 'in_progress' ? '◐' : '○'))
      row.append(el('span', '', item.content))
      todosList.append(row)
    }
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal()
    } else dialog.setAttribute('open', '')
  }

  dialog.addEventListener('click', (event) => {
    if (event.target === dialog && typeof dialog.close === 'function') dialog.close()
  })

  function showConnectionProblem(message) {
    offlineNote.hidden = false
    offlineNote.textContent = message
  }

  async function refresh() {
    if (refreshing) return
    refreshing = true
    clearTimeout(pollTimer)
    if (token === '') {
      showConnectionProblem('Окно устарело: в адресе нет ключа. Закройте его и откройте заново из настроек DSH.')
      refreshing = false
      return
    }
    try {
      const response = await fetch('/api/companion/state', {
        headers: { authorization: 'Bearer ' + token },
        cache: 'no-store',
        signal: AbortSignal.timeout(8000),
      })
      if (!response.ok) {
        if (response.status === 401) showConnectionProblem('Окно больше не авторизовано. Закройте его и откройте заново из настроек DSH.')
        else throw new Error(String(response.status))
      } else {
        const value = await response.json()
        if (!value || value.ok !== true) throw new Error('bad state')
        currentState = value
        offlineNote.hidden = true
        renderState()
        updateSpeech()
      }
    } catch (error) {
      if (offlineNote.hidden) showConnectionProblem('DSH сейчас не отвечает. Попробую снова через пару секунд…')
    } finally {
      refreshing = false
      const active = currentState && Array.isArray(currentState.plans) && currentState.plans.length > 0
      pollTimer = setTimeout(refresh, active || (bubbleHold && Date.now() < bubbleHold.until) ? 1200 : 2400)
    }
  }

  refreshButton.addEventListener('click', () => { void refresh() })
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh() })
  window.addEventListener('hashchange', () => location.reload())
  void refresh()
})()
