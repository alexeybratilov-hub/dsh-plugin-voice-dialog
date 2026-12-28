'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  const els = {
    auth: $('auth'), authText: $('authText'), authRetry: $('authRetry'),
    app: $('app'), log: $('log'), welcome: $('welcome'), messages: $('messages'),
    streamWrap: $('streamWrap'), streamText: $('streamText'), busyHint: $('busyHint'),
    statusOrb: $('statusOrb'), statusText: $('statusText'),
    memoryChip: $('memoryChip'), memoryText: $('memoryText'),
    connectionBanner: $('connectionBanner'), composer: $('composer'), input: $('input'),
    sendBtn: $('sendBtn'), stopBtn: $('stopBtn'), routeHint: $('routeHint'),
    chatsList: $('chatsList'), chatsStatus: $('chatsStatus'), chatSearch: $('chatSearch'),
    refreshChats: $('refreshChats'), selectedCount: $('selectedCount'), clearTargets: $('clearTargets'),
    dispatches: $('dispatches'), dispatchesList: $('dispatchesList'),
  };
  const STORAGE_KEY = 'valera.window.targets.v1';

  let token = '';
  try { token = new URLSearchParams(location.hash.slice(1)).get('token') || ''; } catch { token = ''; }

  let authenticated = Boolean(token);
  let currentState = null;
  let chats = [];
  let chatsAvailable = true;
  let chatsLoading = false;
  let sending = false;
  let stopping = false;
  let pollTimer = null;
  let pollInFlight = false;
  let pollRequested = false;
  let pollDelay = 900;
  let networkBad = false;
  let actionNotice = '';
  let actionTimer = null;
  let forceScroll = false;
  let lastMessagesKey = '';
  let lastStreamKey = '';
  let lastDispatchesKey = '';
  let lastStreamingVisible = false;
  const selected = new Set(loadTargets());

  // Голосовому контроллеру из voice-ui.js нужен тот же выбор адресатов,
  // что и у текстового поля. Он не читает внутренние переменные напрямую.
  window.__valeraVoiceBridge = {
    getSelected: () => [...selected],
    isBusy: () => Boolean(currentState && currentState.busy),
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function loadTargets() {
    try {
      const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
      return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string' && id.length > 0).slice(0, 20) : [];
    } catch { return []; }
  }

  function saveTargets() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify([...selected])); } catch { /* память браузера недоступна */ }
  }

  function formatTime(ts) {
    const date = new Date(Number(ts));
    if (!Number.isFinite(date.getTime())) return '';
    try {
      return new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' }).format(date);
    } catch { return ''; }
  }

  class ApiError extends Error {
    constructor(message, status) { super(message); this.name = 'ApiError'; this.status = status || 0; }
  }

  async function api(path, options) {
    const opts = options || {};
    const headers = { Accept: 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const init = { method: opts.method || 'GET', headers, cache: 'no-store', credentials: 'omit' };
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    let response;
    try { response = await fetch(path, init); }
    catch (error) { throw new ApiError('Нет соединения с локальным окном: ' + error.message, 0); }
    let data = null;
    try { data = await response.json(); } catch { data = null; }
    if (response.status === 401) {
      showAuth('Ключ этого окна больше не действует. Откройте окно Валеры заново кнопкой в настройках голосового плагина DSH.');
      throw new ApiError('Нужен новый ключ окна', 401);
    }
    if (!response.ok || !data || data.ok === false) {
      throw new ApiError((data && data.error) || ('Ошибка запроса: ' + response.status), response.status);
    }
    return data;
  }

  function paintBanner() {
    if (networkBad) {
      els.connectionBanner.textContent = 'Связь с Валерой потеряна. Пробую снова…';
      els.connectionBanner.hidden = false;
    } else if (actionNotice) {
      els.connectionBanner.textContent = actionNotice;
      els.connectionBanner.hidden = false;
    } else {
      els.connectionBanner.hidden = true;
    }
  }

  function flashNotice(text, ms) {
    actionNotice = text;
    paintBanner();
    if (actionTimer) clearTimeout(actionTimer);
    actionTimer = setTimeout(() => { actionNotice = ''; actionTimer = null; paintBanner(); }, ms || 7000);
  }

  function showAuth(message) {
    authenticated = false;
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    els.auth.hidden = false;
    if (message) els.authText.textContent = message;
    els.statusOrb.classList.add('offline');
    els.statusText.textContent = 'Окно закрыто';
  }

  function renderMemory(memory) {
    const m = memory || {};
    const enabled = m.enabled !== false;
    els.memoryChip.classList.toggle('is-off', !enabled);
    if (!enabled) {
      els.memoryText.textContent = 'Память выключена';
      els.memoryChip.title = 'Долговременная память Валеры сейчас выключена в настройках плагина.';
    } else if (Number(m.total) > 0) {
      els.memoryText.textContent = 'Память Валеры · ' + Number(m.total);
      els.memoryChip.title = 'В долговременной памяти Валеры записей: ' + Number(m.total) + '.';
    } else {
      els.memoryText.textContent = 'Память Валеры · пока пусто';
      els.memoryChip.title = 'Валера начнёт запоминать ваши разговоры в отдельную память.';
    }
  }

  function messageNode(message) {
    const isUser = message.role === 'user';
    const article = el('article', 'message ' + (isUser ? 'user' : 'assistant'));
    const meta = el('div', 'message-meta');
    meta.append(el('span', '', isUser ? 'Вы' : 'Валера'), el('span', '', formatTime(message.ts)));
    article.append(meta, el('div', 'bubble', typeof message.text === 'string' ? message.text : ''));
    return article;
  }

  function nearBottom() {
    return els.log.scrollHeight - els.log.scrollTop - els.log.clientHeight < 130;
  }

  function scrollToBottom() {
    els.log.scrollTop = els.log.scrollHeight;
  }

  function renderMessages(messages) {
    const key = messages.map((m) => String(m.id || '') + '|' + String(m.role || '') + '|' + String(m.text || '')).join('\u0001');
    if (key !== lastMessagesKey) {
      const stick = nearBottom() || forceScroll || lastMessagesKey === '';
      lastMessagesKey = key;
      const fragment = document.createDocumentFragment();
      for (const message of messages) fragment.append(messageNode(message));
      els.messages.replaceChildren(fragment);
      if (stick) requestAnimationFrame(scrollToBottom);
    }
    if (messages.length > 0) els.welcome.hidden = true;
  }

  function renderStream(state, messages) {
    const stream = state.stream && typeof state.stream.text === 'string' ? state.stream : null;
    const active = Boolean(stream && stream.text !== '');
    els.streamWrap.hidden = !active;
    if (active) {
      const key = String(stream.seq || 0) + '|' + stream.text;
      if (key !== lastStreamKey) {
        lastStreamKey = key;
        const stick = nearBottom() || forceScroll || !lastStreamingVisible;
        els.streamText.textContent = stream.text;
        if (stick) requestAnimationFrame(scrollToBottom);
      }
    } else {
      lastStreamKey = '';
    }
    lastStreamingVisible = active;
    els.busyHint.hidden = !state.busy || active;
    els.welcome.hidden = messages.length > 0 || active || Boolean(state.busy);
  }

  function renderDispatches(items) {
    const list = Array.isArray(items) ? items : [];
    const key = list.map((d) => [d.ts, d.chatId, d.title, d.ok, d.error || ''].join(':')).join('|');
    els.dispatches.hidden = list.length === 0;
    if (key === lastDispatchesKey) return;
    lastDispatchesKey = key;
    const fragment = document.createDocumentFragment();
    for (const item of list.slice().reverse().slice(0, 6)) {
      const row = el('div', 'dispatch-row' + (item.ok ? '' : ' failed'));
      const mark = el('span', 'dispatch-mark', item.ok ? '✓' : '×');
      const name = el('span', 'dispatch-name', item.title || 'Чат');
      const time = el('span', 'dispatch-time', formatTime(item.ts));
      row.title = item.ok ? 'Поручение доставлено в чат' : ('Не доставлено: ' + (item.error || 'неизвестная ошибка'));
      row.append(mark, name, time);
      fragment.append(row);
    }
    els.dispatchesList.replaceChildren(fragment);
  }

  function renderState(state) {
    currentState = state;
    els.app.classList.remove('is-loading');
    els.statusOrb.classList.remove('offline');
    const busy = Boolean(state.busy);
    els.statusOrb.classList.toggle('busy', busy);
    if (busy) els.statusText.textContent = state.stream && state.stream.text ? 'Отвечает…' : (state.status === 'running' ? 'Думает…' : 'Передаёт поручение…');
    else els.statusText.textContent = 'На связи';
    renderMemory(state.memory);
    const messages = Array.isArray(state.messages) ? state.messages : [];
    renderMessages(messages);
    renderStream(state, messages);
    renderDispatches(state.dispatches);
    els.stopBtn.hidden = !busy;
    els.stopBtn.disabled = stopping;
    updateComposer();
    forceScroll = false;
  }

  function updateComposer() {
    const text = els.input.value.trim();
    const busy = !currentState || Boolean(currentState.busy) || sending;
    const blockedTargets = !chatsAvailable && selected.size > 0;
    els.sendBtn.disabled = busy || text.length === 0 || blockedTargets;
    els.selectedCount.textContent = 'Выбрано: ' + selected.size;
    els.clearTargets.disabled = selected.size === 0;
    els.routeHint.classList.toggle('has-targets', selected.size > 0 && !blockedTargets);
    if (blockedTargets) {
      els.routeHint.textContent = 'Список чатов недоступен — обновите его или снимите выбор';
    } else if (selected.size === 0) {
      els.routeHint.textContent = 'Адресаты не выбраны — обычный разговор';
    } else {
      const names = chats.filter((chat) => selected.has(chat.id)).map((chat) => chat.title);
      const title = names.length > 0 ? names.slice(0, 2).join(' · ') + (names.length > 2 ? ' +' + (names.length - 2) : '') : 'выбранные чаты';
      els.routeHint.textContent = 'Поручение → ' + title;
    }
  }

  function renderChatsList() {
    const fragment = document.createDocumentFragment();
    if (!chatsAvailable) {
      fragment.append(el('div', 'empty-chats', 'Список рабочих чатов сейчас недоступен. Попробуйте обновить его кнопкой ↻.'));
      els.chatsList.replaceChildren(fragment);
      return;
    }
    const query = els.chatSearch.value.trim().toLocaleLowerCase('ru-RU');
    const visible = chats.filter((chat) => {
      if (!query) return true;
      return String(chat.title || '').toLocaleLowerCase('ru-RU').includes(query) || String(chat.project || '').toLocaleLowerCase('ru-RU').includes(query);
    });
    if (visible.length === 0) {
      fragment.append(el('div', 'empty-chats', chats.length === 0 ? 'Обычных рабочих чатов пока нет. С Валерой можно просто поговорить.' : 'Ничего не найдено. Измените запрос.'));
    }
    for (const chat of visible) {
      const label = el('label', 'chat-choice');
      label.title = chat.title + (chat.project ? ' · ' + chat.project : '');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = selected.has(chat.id);
      input.addEventListener('change', () => {
        if (input.checked) selected.add(chat.id); else selected.delete(chat.id);
        saveTargets();
        updateComposer();
      });
      const copy = el('span', 'chat-copy');
      copy.append(el('span', 'chat-title', chat.title || 'Без названия'), el('span', 'chat-project', chat.project || 'DSH'));
      label.append(input, copy);
      fragment.append(label);
    }
    els.chatsList.replaceChildren(fragment);
  }

  async function loadChats() {
    if (chatsLoading || !authenticated) return;
    chatsLoading = true;
    els.refreshChats.disabled = true;
    els.chatsStatus.className = 'chats-status';
    els.chatsStatus.textContent = 'Загружаю чаты…';
    try {
      const data = await api('/api/chats');
      if (!authenticated) return;
      chatsAvailable = data.available !== false;
      chats = Array.isArray(data.chats) ? data.chats : [];
      if (chatsAvailable) {
        const ids = new Set(chats.map((chat) => chat.id));
        let pruned = false;
        for (const id of [...selected]) if (!ids.has(id)) { selected.delete(id); pruned = true; }
        if (pruned) saveTargets();
        els.chatsStatus.textContent = chats.length === 0 ? 'Рабочих чатов DSH пока нет' : ('Чатов DSH: ' + chats.length);
      } else {
        els.chatsStatus.className = 'chats-status is-error';
        els.chatsStatus.textContent = 'Чаты недоступны' + (data.reason ? ': ' + data.reason : '');
      }
      renderChatsList();
      updateComposer();
    } catch (error) {
      if (error.status === 401) return;
      chatsAvailable = false;
      els.chatsStatus.className = 'chats-status is-error';
      els.chatsStatus.textContent = 'Не удалось загрузить чаты: ' + error.message;
      renderChatsList();
      updateComposer();
    } finally {
      chatsLoading = false;
      els.refreshChats.disabled = false;
    }
  }

  function schedulePoll(delay) {
    pollDelay = delay;
    if (!authenticated) return;
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(runPoll, delay);
  }

  async function runPoll() {
    if (!authenticated) return;
    if (pollInFlight) { pollRequested = true; return; }
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    pollInFlight = true;
    let delay = 900;
    try {
      const state = await api('/api/state');
      if (!authenticated) return;
      if (networkBad) { networkBad = false; paintBanner(); }
      renderState(state);
      delay = state.busy ? 350 : 900;
    } catch (error) {
      if (error.status === 401) return;
      networkBad = true;
      paintBanner();
      els.statusOrb.classList.add('offline');
      els.statusText.textContent = 'Нет связи';
      delay = 1800;
    } finally {
      pollInFlight = false;
      if (authenticated) {
        const requested = pollRequested;
        pollRequested = false;
        schedulePoll(requested ? 60 : delay);
      }
    }
  }

  function requestPoll() {
    if (!authenticated) return;
    if (pollInFlight) { pollRequested = true; return; }
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(runPoll, 50);
  }

  async function sendMessage(event) {
    if (event) event.preventDefault();
    const text = els.input.value.trim();
    if (!text || sending || !currentState || currentState.busy) return;
    if (!chatsAvailable && selected.size > 0) return;
    sending = true;
    updateComposer();
    try {
      await api('/api/message', { method: 'POST', body: { text, targetIds: [...selected] } });
      els.input.value = '';
      forceScroll = true;
      actionNotice = '';
      paintBanner();
      requestPoll();
    } catch (error) {
      if (error.status !== 401) flashNotice('Не удалось отправить: ' + error.message);
    } finally {
      sending = false;
      updateComposer();
    }
  }

  async function stopTurn() {
    if (stopping) return;
    stopping = true;
    els.stopBtn.disabled = true;
    try {
      await api('/api/cancel', { method: 'POST' });
      requestPoll();
    } catch (error) {
      if (error.status !== 401) flashNotice('Не получилось остановить: ' + error.message);
    } finally {
      stopping = false;
      els.stopBtn.disabled = false;
    }
  }

  els.composer.addEventListener('submit', sendMessage);
  els.input.addEventListener('input', updateComposer);
  els.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void sendMessage();
    }
  });
  els.stopBtn.addEventListener('click', stopTurn);
  els.chatSearch.addEventListener('input', renderChatsList);
  els.refreshChats.addEventListener('click', () => { void loadChats(); });
  els.clearTargets.addEventListener('click', () => {
    selected.clear();
    saveTargets();
    renderChatsList();
    updateComposer();
    els.chatSearch.focus();
  });
  els.authRetry.addEventListener('click', () => {
    if (!token) {
      els.authText.textContent = 'В адресе окна нет ключа доступа. Откройте Валеру заново кнопкой «Открыть окно Валеры» в настройках голосового плагина DSH.';
      return;
    }
    els.auth.hidden = true;
    authenticated = true;
    networkBad = false;
    paintBanner();
    void loadChats();
    void runPoll();
  });

  updateComposer();
  if (!token) {
    showAuth('В адресе окна нет ключа доступа. Откройте Валеру заново кнопкой «Открыть окно Валеры» в настройках голосового плагина DSH.');
  } else {
    void loadChats();
    void runPoll();
  }
})();
