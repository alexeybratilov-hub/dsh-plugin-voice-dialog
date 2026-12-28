'use strict';

// Голос и настройки Валеры живут только в её отдельном окне.
// Контроллер (web/voice-core.js) — прежний, но его сетевой слой переведён
// на защищённый API окна. Голосовой ввод идёт через /api/voice/converse,
// то есть в тот же отдельный чат Валеры, а не в открытый чат DSH.
(() => {
  const V = window.ValeraVoice;
  if (!V) return;
  const $ = (id) => document.getElementById(id);
  const strings = V.DICT.ru;
  const nativeFetch = window.fetch.bind(window);
  let token = '';
  try { token = new URLSearchParams(location.hash.slice(1)).get('token') || ''; } catch (_) { token = ''; }
  const STORAGE_KEY = 'voice-dialog.preferences.v1';

  function localJson(data, status) {
    return new Response(JSON.stringify(data), {
      status: status || 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Прежний контроллер зовёт /voice-dialog/*. Переписываем его запросы на
  // /api/voice/* и добавляем Bearer-токен окна. /handshake остаётся локальным.
  window.fetch = function (input, init) {
    try {
      const href = typeof input === 'string' ? input : (input instanceof URL ? input.href : (input && input.url) || '');
      const u = new URL(href, location.href);
      if (u.origin !== location.origin || !u.pathname.startsWith('/voice-dialog/')) return nativeFetch(input, init);
      const suffix = u.pathname.slice('/voice-dialog'.length);
      if (suffix === '/handshake') return Promise.resolve(localJson({ token: 'valera-window' }));
      const opts = Object.assign({}, init || {});
      const headers = new Headers(opts.headers || undefined);
      headers.set('Authorization', 'Bearer ' + token);
      headers.delete('x-voice-token');
      let body = opts.body;
      if (suffix === '/converse' && typeof body === 'string') {
        try {
          const payload = JSON.parse(body);
          const bridge = window.__valeraVoiceBridge;
          payload.targetIds = bridge && typeof bridge.getSelected === 'function' ? bridge.getSelected() : [];
          body = JSON.stringify(payload);
        } catch (_) { /* пусть хост сам скажет о плохом JSON */ }
      }
      opts.headers = headers;
      if (body !== undefined) opts.body = body;
      return nativeFetch('/api/voice' + suffix + u.search, opts);
    } catch (_) { return nativeFetch(input, init); }
  };

  async function hostApi(path, options) {
    const opts = options || {};
    const headers = { Accept: 'application/json', Authorization: 'Bearer ' + token };
    const init = { method: opts.method || 'GET', headers, cache: 'no-store' };
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    const response = await nativeFetch(path, init);
    let data = null;
    try { data = await response.json(); } catch (_) { data = null; }
    if (!response.ok) throw new Error((data && data.error) || ('Ошибка запроса: ' + response.status));
    if (data && data.ok === false) throw new Error(data.error || 'Ошибка запроса');
    return data || {};
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function errorMessage(error) { return error && error.message ? error.message : String(error); }
  function clip(text, limit) {
    const s = String(text == null ? '' : text);
    return s.length > limit ? s.slice(0, limit - 1) + '…' : s;
  }
  function formatWhen(ts) {
    const d = new Date(Number(ts));
    if (!Number.isFinite(d.getTime())) return '';
    try { return new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(d); }
    catch (_) { return ''; }
  }
  function setInlineStatus(node, text, isError) {
    if (!node) return;
    node.textContent = text || '';
    node.classList.toggle('is-error', Boolean(isError));
  }

  let controller = null;
  let voiceEnv = null;
  let lastPrefsJson = '';
  let prefSaveTimer = null;
  let settingsOpened = false;
  let profileLoaded = false;
  let loadedMemory = null;
  let lastApprovalsKey = '';
  const voiceUpdaters = [];

  function addChoiceGroup(parent, key, options, hint, dynamicHint) {
    const box = el('section', 'setting-group');
    const row = el('div', 'choices');
    row.setAttribute('role', 'group');
    const items = options.map((opt) => {
      const btn = el('button', 'choice', opt.label);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        try { controller.setPreferences({ [key]: opt.value }); }
        catch (error) { controller.fail(errorMessage(error)); }
      });
      row.append(btn);
      return { btn, opt };
    });
    box.append(row);
    if (hint || dynamicHint) {
      const p = el('p', 'setting-hint');
      box.append(p);
      voiceUpdaters.push((state) => {
        p.textContent = dynamicHint ? dynamicHint(state.preferences) : hint;
      });
    }
    voiceUpdaters.push((state) => {
      const prefs = state.preferences;
      for (const item of items) {
        const active = item.opt.active ? item.opt.active(prefs) : prefs[key] === item.opt.value;
        item.btn.classList.toggle('is-selected', Boolean(active));
        item.btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
    });
    return box;
  }

  function addGroup(parent, title, hint) {
    const box = el('section', 'setting-group');
    if (title) box.append(el('h3', 'setting-title', title));
    if (hint) box.append(el('p', 'setting-hint', hint));
    parent.append(box);
    return box;
  }

  function buildVoiceSettings() {
    const root = $('voiceSettings');
    if (!root) return;
    root.replaceChildren();
    const lead = el('p', 'settings-lead', 'Голосовые настройки теперь только здесь: в отдельном окне Валеры. ' + (strings.speedNote || ''));
    root.append(lead);

    addChoiceGroup(root, 'output', [
      { label: strings.replyVoice, value: 'voice' },
      { label: strings.replyText, value: 'text' },
    ]);

    addChoiceGroup(root, 'speechStream', [
      { label: strings.speechStreamOn, value: true, active: (p) => p.speechStream !== false },
      { label: strings.speechStreamOff, value: false, active: (p) => p.speechStream === false },
    ], strings.speechStreamHint);

    const wake = addGroup(root, strings.wakeTitle, strings.wakeHint);
    const wakeChoices = el('div', 'choices');
    const wakeButtons = [
      { label: strings.wakeOn, value: true }, { label: strings.wakeOff, value: false },
    ].map((opt) => {
      const btn = el('button', 'choice', opt.label);
      btn.type = 'button';
      btn.addEventListener('click', () => controller.setPreferences({ wakeEnabled: opt.value }));
      wakeChoices.append(btn);
      return { btn, opt };
    });
    wake.append(wakeChoices);
    voiceUpdaters.push((state) => {
      for (const item of wakeButtons) {
        const active = item.opt.value ? state.preferences.wakeEnabled === true : state.preferences.wakeEnabled !== true;
        item.btn.classList.toggle('is-selected', active);
        item.btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
    });
    const wakeField = el('label', 'compact-field');
    wakeField.append(el('span', null, strings.wakeWordsLabel));
    const wakeInput = el('input');
    wakeInput.id = 'wakeWords';
    wakeInput.type = 'text';
    wakeInput.value = controller.store.get().preferences.wakeWords || '';
    wakeInput.placeholder = strings.wakeExample;
    wakeInput.addEventListener('input', () => controller.setPreferences({ wakeWords: wakeInput.value }));
    wakeField.append(wakeInput);
    wake.append(wakeField);
    voiceUpdaters.push((state) => {
      const value = state.preferences.wakeWords || '';
      if (document.activeElement !== wakeInput && wakeInput.value !== value) wakeInput.value = value;
    });

    addChoiceGroup(wake, 'collectSamples', [
      { label: strings.samplesOff, value: false, active: (p) => p.collectSamples !== true },
      { label: strings.samplesOn, value: true, active: (p) => p.collectSamples === true },
    ], strings.samplesHint);
    const sampleRow = el('div', 'sample-row');
    const sampleBtn = el('button', 'btn btn-quiet', strings.samplesStart);
    sampleBtn.type = 'button';
    sampleBtn.addEventListener('click', () => {
      try {
        const current = controller.store.get();
        const task = current.sampleRecording ? controller.stopVoiceRecord() : controller.startVoiceRecord();
        if (task && typeof task.catch === 'function') task.catch((error) => controller.fail(V.errorText(error, controller.store.get().strings)));
      } catch (error) { controller.fail(V.errorText(error, controller.store.get().strings)); }
    });
    sampleRow.append(sampleBtn);
    wake.append(sampleRow);
    voiceUpdaters.push((state) => {
      sampleBtn.textContent = state.sampleRecording ? strings.samplesStop + ' · ' + state.sampleSeconds + ' с' : strings.samplesStart;
      sampleBtn.classList.toggle('is-recording', Boolean(state.sampleRecording));
    });
    const sampleLabels = el('div', 'choices');
    const sampleLabelButtons = [
      { label: strings.samplesLabelName, value: 'pos' }, { label: strings.samplesLabelBackground, value: 'neg' },
    ].map((opt) => {
      const btn = el('button', 'choice', opt.label);
      btn.type = 'button';
      btn.addEventListener('click', () => controller.setPreferences({ sampleLabel: opt.value }));
      sampleLabels.append(btn);
      return { btn, opt };
    });
    wake.append(sampleLabels);
    voiceUpdaters.push((state) => {
      for (const item of sampleLabelButtons) {
        const active = item.opt.value === 'neg' ? state.preferences.sampleLabel === 'neg' : state.preferences.sampleLabel !== 'neg';
        item.btn.classList.toggle('is-selected', active);
        item.btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
    });

    addChoiceGroup(root, 'bargeIn', [
      { label: strings.bargeOn, value: true, active: (p) => p.bargeIn !== false },
      { label: strings.bargeOff, value: false, active: (p) => p.bargeIn === false },
    ], '', (p) => p.bargeIn === false ? strings.bargeOffHint : strings.bargeHint);
    addChoiceGroup(root, 'dictation', [
      { label: strings.dictationWhole, value: 'whole' }, { label: strings.dictationSplit, value: 'split' },
    ], '', (p) => p.dictation === 'split' ? strings.dictationSplitHint : strings.dictationWholeHint);
    addChoiceGroup(root, 'followUp', [
      { label: strings.followUpOff, value: 0 }, { label: strings.followUpShort, value: 3000 }, { label: strings.followUpLong, value: 5000 },
    ], strings.followUpHint);
    addChoiceGroup(root, 'language', [
      { label: strings.langRu, value: 'ru' }, { label: strings.langEn, value: 'en' }, { label: strings.langAuto, value: 'auto' },
    ]);
    addGroup(root, strings.engine, strings.engineSilero + '. ' + strings.engineNote);
    addChoiceGroup(root, 'voice', V.VOICES.map((voice) => ({
      label: strings['voice' + voice.charAt(0).toUpperCase() + voice.slice(1)] || voice,
      value: voice,
    })), strings.voiceHint);
    const speedGroup = addChoiceGroup(root, 'speed', [
      { label: strings.speedSlow, value: 80 }, { label: strings.speedNormal, value: 100 }, { label: strings.speedFast, value: 120 },
    ], strings.speedHint);
    const pauseGroup = addChoiceGroup(root, 'pauses', [
      { label: strings.pauseShort, value: 0.6 }, { label: strings.pauseNormal, value: 1 }, { label: strings.pauseExpressive, value: 1.7 },
    ], strings.pauseHint);
    voiceUpdaters.push((state) => {
      const show = state.preferences.tts === 'silero';
      speedGroup.hidden = !show;
      pauseGroup.hidden = !show;
    });
    addChoiceGroup(root, 'sensitivity', [
      { label: strings.sensitivityLow, value: 'low' }, { label: strings.sensitivityNormal, value: 'normal' }, { label: strings.sensitivityHigh, value: 'high' },
    ]);

    const statusGroup = addGroup(root, strings.status);
    const statusLines = el('div', 'status-lines');
    statusGroup.append(statusLines);
    voiceUpdaters.push((state) => {
      const e = state.engine || {};
      statusLines.replaceChildren();
      const line1 = el('div');
      line1.append(strings.statusAsr + ': ');
      const addMark = (node, ready) => node.append(el('span', !e.checked ? 'mark-checking' : ready ? 'mark-ready' : 'mark-missing', !e.checked ? strings.checking : ready ? strings.ready : strings.missing));
      addMark(line1, e.asr);
      line1.append(' · ' + strings.statusTts + ': ');
      addMark(line1, e.tts);
      line1.append(' · ' + strings.worker + ': ' + (e.worker === 'ready' ? strings.workerReady : e.worker === 'starting' ? strings.workerStarting : strings.workerStopped));
      statusLines.append(line1);
      const micLine = el('div');
      micLine.textContent = strings.mic + ': ' + (state.preferences.micOn === true
        ? (state.wakeListening ? strings.wakeArmed : strings.idle + ' (' + state.phase + ')')
        : strings.micOffState);
      statusLines.append(micLine);
      statusLines.append(el('div', 'setting-hint', (strings.recognized || 'Услышано') + ': ' + (state.heardText || '—') + ' · KWS ' + Number(state.wakeScore || 0).toFixed(2)));
      const slow = e.degraded === true && (!e.hostAsr || e.hostAsr.available !== true);
      statusLines.append(el('div', slow ? 'mark-missing' : 'setting-hint', slow
        ? strings.asrSlow + (e.degradedReason ? ': ' + String(e.degradedReason).slice(0, 80) : '')
        : strings.asrFast));
      if (e.lastError) statusLines.append(el('div', 'setting-hint', String(e.lastError)));
      if (state.error) statusLines.append(el('div', 'mark-missing', String(state.error)));
      else if (state.notice) statusLines.append(el('div', 'setting-hint', String(state.notice)));
    });
    const actions = el('div', 'settings-actions');
    const testBtn = el('button', 'btn btn-quiet', strings.speakTest);
    testBtn.type = 'button';
    testBtn.addEventListener('click', async () => {
      try { await controller.testVoice(strings.testPhrase); }
      catch (error) { controller.fail(V.errorText(error, controller.store.get().strings)); }
    });
    const refreshBtn = el('button', 'btn btn-quiet', strings.status);
    refreshBtn.type = 'button';
    refreshBtn.addEventListener('click', () => {
      try { const r = controller.refreshEngine(); if (r && typeof r.catch === 'function') r.catch(() => {}); } catch (_) {}
    });
    actions.append(testBtn, refreshBtn);
    root.append(actions);
  }

  function updateTopbar(state) {
    const mic = $('voiceToggle');
    if (mic) {
      const on = state.preferences.micOn === true;
      mic.classList.toggle('is-on', on);
      mic.setAttribute('aria-pressed', on ? 'true' : 'false');
      const title = V.micTitle(state.strings, state);
      mic.title = title;
      mic.setAttribute('aria-label', title);
    }
    const out = $('voiceToggleOutput');
    if (out) {
      const voice = state.preferences.output !== 'text';
      out.textContent = voice ? 'Голос' : 'Текст';
      out.classList.toggle('is-voice', voice);
      out.title = voice ? 'Ответы озвучиваются. Нажмите, чтобы отвечать текстом.' : 'Ответы текстом. Нажмите, чтобы отвечать голосом.';
      out.setAttribute('aria-label', voice ? 'Ответы голосом включены. Переключить на текст.' : 'Ответы текстом включены. Переключить на голос.');
    }
  }

  function updateVoiceStrip(state) {
    const strip = $('voiceStrip');
    if (!strip) return;
    const error = String(state.error || '').trim();
    const phaseKeys = { starting: 'hudStarting', listening: 'hudRecording', transcribing: 'hudTranscribing', thinking: 'hudThinking', speaking: 'hudSpeaking' };
    let title = '';
    let detail = '';
    let tone = 'active';
    if (error) { title = error; tone = 'error'; }
    else if (phaseKeys[state.phase]) {
      title = strings[phaseKeys[state.phase]] || state.phase;
      const heard = String(state.wakeText || state.transcript || state.heardText || '').trim();
      if (heard && (state.phase === 'starting' || state.phase === 'listening' || state.phase === 'transcribing')) detail = strings.hudHeard + ': ' + clip(heard, 260);
      else detail = String(state.notice || '');
    }
    else if (state.notice) { title = String(state.notice); tone = 'notice'; }
    else if (state.hudNote) { title = String(state.hudNote); tone = 'notice'; }
    else if (state.preferences.micOn === true) {
      title = V.micTitle(state.strings, state);
      detail = state.wakeListening ? (strings.wakeArmed || 'Слушаю имя') : '';
    }
    strip.hidden = !title;
    if (!title) return;
    strip.dataset.tone = tone;
    $('voiceStripTitle').textContent = title;
    const d = $('voiceStripDetail');
    d.textContent = detail;
    d.hidden = !detail;
    const stop = $('voiceStripStop');
    if (stop) stop.hidden = !(state.phase === 'thinking' || state.phase === 'speaking' || state.phase === 'transcribing');
  }

  function updateApprovals(state) {
    const box = $('approvals');
    if (!box) return;
    const now = Number.isFinite(state.approvalNow) && state.approvalNow > 0 ? state.approvalNow : Date.now();
    const live = V.liveApprovals(state, now);
    const note = String(state.approvalNote || '').trim();
    const all = Array.isArray(state.pendingApprovals) ? state.pendingApprovals : [];
    const key = live.map((a) => String(a.id) + ':' + String(a.expiresAt || '')).join('|') + '#' + note;
    const secondsChanged = live.some((a) => Number.isFinite(Number(a.expiresAt)) && Math.ceil((Number(a.expiresAt) - now) / 1000) !== Math.ceil((Number(a.expiresAt) - (now - 1000)) / 1000));
    const stamp = live.some((a) => Number.isFinite(Number(a.expiresAt))) ? Math.floor(now / 1000) : '';
    const fullKey = key + ':' + stamp;
    if (fullKey === lastApprovalsKey) return;
    lastApprovalsKey = fullKey;
    box.replaceChildren();
    if (live.length === 0 && note === '') { box.hidden = true; return; }
    box.hidden = false;
    live.slice(0, 3).forEach((action) => {
      const index = all.indexOf(action);
      const tierHigh = action.tier === 'high';
      const card = el('div', 'approval-card' + (tierHigh ? ' is-high' : ''));
      const head = el('div', 'approval-head');
      head.append(el('span', 'approval-number', '№ ' + (index >= 0 ? index + 1 : 1)));
      head.append(el('span', 'approval-description', clip(action.description || 'Действие ждёт разрешения', 200)));
      box.append(card);
      card.append(head);
      const meta = el('div', 'approval-meta');
      if (tierHigh) meta.append(el('span', 'approval-tier', strings.tierHigh || 'Важное действие'));
      const expiresAt = Number(action.expiresAt);
      if (Number.isFinite(expiresAt)) {
        const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
        meta.append(el('span', null, V.fill ? V.fill(strings.expiresIn || 'ещё {s} с', seconds) : 'ещё ' + seconds + ' с'));
      }
      if (meta.childNodes.length) card.append(meta);
      const code = typeof action.code === 'string' && /^[0-9]{4}$/.test(action.code) ? action.code : '';
      const needsCode = tierHigh && (action.requiresCode === true || code !== '');
      if (needsCode) {
        const codeLine = el('div', 'approval-code');
        codeLine.append(el('span', null, strings.codeLabel || 'Код'));
        if (code) codeLine.append(el('strong', null, code));
        codeLine.append(el('span', 'setting-hint', code ? (strings.codeHint || '') : (strings.codeRequired || 'Нужен код подтверждения')));
        card.append(codeLine);
      }
      const actions = el('div', 'approval-actions');
      const answer = (approved, remember) => {
        try { void Promise.resolve(controller.decideApproval(action, { approved, remember, code: code || undefined })).catch((error) => controller.fail(errorMessage(error))); }
        catch (error) { controller.fail(errorMessage(error)); }
      };
      const yes = el('button', 'btn btn-send', strings.approve || 'Разрешить'); yes.type = 'button'; yes.addEventListener('click', () => answer(true, false));
      const no = el('button', 'btn btn-quiet', strings.deny || 'Запретить'); no.type = 'button'; no.addEventListener('click', () => answer(false, false));
      const always = el('button', 'link-btn', strings.alwaysAllow || 'Всегда разрешать'); always.type = 'button'; always.addEventListener('click', () => answer(true, true));
      actions.append(yes, no, always);
      card.append(actions);
    });
    if (live.length > 3) box.append(el('p', 'approval-more', 'И ещё ' + (live.length - 3) + ' — остальные появятся после ответа.'));
    if (note !== '') box.append(el('p', 'approval-note', note));
  }

  function renderStore(state) {
    if (window.__valeraVoiceBridge && voiceEnv) {
      try { voiceEnv.running = Boolean(window.__valeraVoiceBridge.isBusy()); } catch (_) {}
    }
    for (const update of voiceUpdaters) {
      try { update(state); } catch (error) { /* одна секция не должна ронять остальные */ }
    }
    updateTopbar(state);
    updateVoiceStrip(state);
    updateApprovals(state);
  }

  async function persistPrefs(keepalive) {
    if (!controller) return;
    const preferences = controller.store.get().preferences;
    try {
      const response = await nativeFetch('/api/preferences', {
        method: 'POST', keepalive: Boolean(keepalive), cache: 'no-store',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(preferences),
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
    } catch (error) {
      setInlineStatus($('settingsStatus'), 'Настройки голоса не сохранены: ' + errorMessage(error), true);
    }
  }

  function schedulePrefsSave() {
    if (prefSaveTimer) clearTimeout(prefSaveTimer);
    prefSaveTimer = setTimeout(() => { prefSaveTimer = null; void persistPrefs(false); }, 350);
  }

  function setMemoryView(data) {
    loadedMemory = data;
    const enabled = data.enabled === true;
    const badge = $('memoryBadge');
    badge.textContent = enabled ? 'Включена' : 'Отключена';
    badge.className = 'memory-badge ' + (enabled ? 'is-on' : 'is-off');
    const parts = ['Реплик: ' + Number(data.total || 0), 'Вы: ' + Number(data.userCount || 0), 'Валера: ' + Number(data.assistantCount || 0)];
    if (data.mnemon && typeof data.mnemon === 'object') {
      parts.push('Копия в Mnemon: ' + Number(data.mnemon.mirrored || 0));
      if (Number(data.mnemon.pending || 0) > 0) parts.push('в очереди: ' + Number(data.mnemon.pending));
      if (Number(data.mnemon.failed || 0) > 0) parts.push('ошибок: ' + Number(data.mnemon.failed));
    }
    $('memoryCounts').textContent = parts.join(' · ');
    const toggle = $('memoryToggle');
    toggle.disabled = false;
    toggle.textContent = enabled ? 'Отключить' : 'Включить';
    toggle.classList.toggle('is-danger', enabled);
    const warnings = [];
    if (data.storageError) warnings.push('Локальное хранилище: ' + data.storageError);
    if (data.mnemon && data.mnemon.lastError) warnings.push('Mnemon: ' + data.mnemon.lastError);
    const warn = $('memoryWarning');
    warn.hidden = warnings.length === 0;
    warn.textContent = warnings.join(' · ');
    const list = $('memoryRecent');
    list.replaceChildren();
    const recent = Array.isArray(data.recent) ? data.recent.slice(0, 12) : [];
    if (recent.length === 0) {
      list.append(el('p', 'memory-empty', 'Пока пусто. Первая же реплика в этом окне появится здесь.'));
      return;
    }
    for (const item of recent) {
      const row = el('article', 'memory-item');
      const meta = el('div', 'memory-item-meta');
      meta.append(el('strong', null, item.role === 'user' ? 'Вы' : 'Валера'));
      const when = formatWhen(item.ts);
      if (when) meta.append(el('span', null, when));
      row.append(meta);
      row.append(el('p', null, clip(item.text, 600)));
      list.append(row);
    }
  }

  async function loadProfile() {
    setInlineStatus($('profileStatus'), 'Загружаю…', false);
    try {
      const assistant = await hostApi('/api/host/assistant');
      $('profilePersona').value = assistant.persona || '';
      $('profileAddress').value = assistant.address || '';
      $('profileCorrections').value = assistant.corrections || '';
      $('profileFacts').value = assistant.facts || '';
      $('profileScope').value = assistant.scope || 'all';
      profileLoaded = true;
      $('profileSave').disabled = false;
      setInlineStatus($('profileStatus'), '', false);
    } catch (error) {
      $('profileSave').disabled = true;
      setInlineStatus($('profileStatus'), 'Не удалось загрузить: ' + errorMessage(error), true);
    }
  }

  async function loadMemory() {
    try {
      const data = await hostApi('/api/host/assistant/memory');
      setMemoryView(data);
    } catch (error) {
      setInlineStatus($('memoryWarning'), 'Не удалось загрузить память: ' + errorMessage(error), true);
      $('memoryWarning').hidden = false;
    }
  }

  function setupSettings() {
    const overlay = $('settingsOverlay');
    const tabs = { profile: $('tabProfile'), voice: $('tabVoice') };
    let lastFocus = null;
    function selectTab(name) {
      const voice = name === 'voice';
      tabs.profile.classList.toggle('is-active', !voice);
      tabs.voice.classList.toggle('is-active', voice);
      tabs.profile.setAttribute('aria-selected', voice ? 'false' : 'true');
      tabs.voice.setAttribute('aria-selected', voice ? 'true' : 'false');
      tabs.profile.tabIndex = voice ? -1 : 0;
      tabs.voice.tabIndex = voice ? 0 : -1;
      $('settingsProfile').hidden = voice;
      $('settingsVoice').hidden = !voice;
    }
    function openSettings() {
      lastFocus = document.activeElement;
      overlay.hidden = false;
      settingsOpened = true;
      if (!profileLoaded) void loadProfile();
      if (!loadedMemory) void loadMemory();
      setTimeout(() => { try { $('profilePersona').focus(); } catch (_) {} }, 0);
    }
    function closeSettings() {
      overlay.hidden = true;
      settingsOpened = false;
      try { if (lastFocus && typeof lastFocus.focus === 'function') lastFocus.focus(); } catch (_) {}
      const st = $('settingsStatus'); if (st) st.textContent = '';
    }
    $('settingsBtn').addEventListener('click', openSettings);
    $('settingsClose').addEventListener('click', closeSettings);
    overlay.addEventListener('mousedown', (event) => { if (event.target === overlay) closeSettings(); });
    document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && settingsOpened) { event.preventDefault(); closeSettings(); } });
    tabs.profile.addEventListener('click', () => selectTab('profile'));
    tabs.voice.addEventListener('click', () => selectTab('voice'));
    tabs.profile.addEventListener('keydown', (event) => { if (event.key === 'ArrowRight') { event.preventDefault(); selectTab('voice'); tabs.voice.focus(); } });
    tabs.voice.addEventListener('keydown', (event) => { if (event.key === 'ArrowLeft') { event.preventDefault(); selectTab('profile'); tabs.profile.focus(); } });

    $('profileSave').addEventListener('click', async () => {
      if (!profileLoaded) return;
      const btn = $('profileSave');
      btn.disabled = true;
      setInlineStatus($('profileStatus'), 'Сохраняю…', false);
      try {
        const next = {
          persona: $('profilePersona').value,
          address: $('profileAddress').value,
          corrections: $('profileCorrections').value,
          facts: $('profileFacts').value,
          scope: $('profileScope').value,
        };
        const assistant = await hostApi('/api/host/assistant', { method: 'POST', body: next });
        $('profilePersona').value = assistant.persona || '';
        $('profileAddress').value = assistant.address || '';
        $('profileCorrections').value = assistant.corrections || '';
        $('profileFacts').value = assistant.facts || '';
        $('profileScope').value = assistant.scope || 'all';
        setInlineStatus($('profileStatus'), 'Сохранено', false);
      } catch (error) { setInlineStatus($('profileStatus'), 'Не сохранено: ' + errorMessage(error), true); }
      finally { btn.disabled = false; }
    });

    $('memoryToggle').addEventListener('click', async () => {
      if (!loadedMemory) return;
      const btn = $('memoryToggle');
      btn.disabled = true;
      try {
        const data = await hostApi('/api/host/assistant/memory', { method: 'POST', body: { enabled: !(loadedMemory.enabled === true) } });
        setMemoryView(data);
      } catch (error) {
        setInlineStatus($('memoryWarning'), 'Не удалось переключить память: ' + errorMessage(error), true);
        $('memoryWarning').hidden = false;
        btn.disabled = false;
      }
    });

    $('openCompanion').addEventListener('click', async () => {
      const btn = $('openCompanion');
      btn.disabled = true;
      setInlineStatus($('companionStatus'), 'Открываю…', false);
      try {
        const result = await hostApi('/api/host/assistant/companion/open', { method: 'POST' });
        setInlineStatus($('companionStatus'), result.launched === false ? ('Не открылось: ' + (result.reason || 'браузер не найден')) : 'Окошко открыто', result.launched === false);
      } catch (error) { setInlineStatus($('companionStatus'), 'Не открылось: ' + errorMessage(error), true); }
      finally { btn.disabled = false; }
    });

    selectTab('profile');
  }

  async function boot() {
    let savedPrefs = {};
    try { const data = await hostApi('/api/preferences'); if (data.preferences && typeof data.preferences === 'object' && !Array.isArray(data.preferences)) savedPrefs = data.preferences; }
    catch (_) { /* первый запуск или сервер ещё поднимается — применим значения по умолчанию */ }
    let localPrefs = {};
    try { const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); if (raw && typeof raw === 'object' && !Array.isArray(raw)) localPrefs = raw; } catch (_) {}
    const initial = Object.assign({}, V.defaultPreferences(), localPrefs, savedPrefs, { assistantSession: true });
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(initial)); } catch (_) {}
    controller = V.createController();
    controller.setStrings(strings);
    voiceEnv = { sessionId: 'valera-window', running: false, inputActions: { setDraft() {}, submit() {} } };
    controller.lastEnv = voiceEnv;

    buildVoiceSettings();
    setupSettings();
    lastPrefsJson = JSON.stringify(controller.store.get().preferences);

    $('voiceToggle').addEventListener('click', () => {
      try {
        const task = controller.toggleMic();
        if (task && typeof task.catch === 'function') task.catch((error) => controller.fail(V.errorText(error, controller.store.get().strings)));
      } catch (error) { controller.fail(V.errorText(error, controller.store.get().strings)); }
    });
    $('voiceToggleOutput').addEventListener('click', () => {
      try { controller.setPreferences({ output: controller.store.get().preferences.output === 'voice' ? 'text' : 'voice' }); }
      catch (error) { controller.fail(errorMessage(error)); }
    });
    $('voiceStripStop').addEventListener('click', () => {
      try { const task = controller.stopCran('voice'); if (task && typeof task.catch === 'function') task.catch(() => {}); }
      catch (error) { controller.fail(errorMessage(error)); }
    });
    window.addEventListener('keydown', (event) => {
      if (!event.ctrlKey || !event.altKey) return;
      if (String(event.key).toLowerCase() === 'v') { event.preventDefault(); try { void controller.toggleMic(); } catch (error) { controller.fail(errorMessage(error)); } }
      if (event.key === 'Escape') { event.preventDefault(); try { void controller.stopCran('key'); } catch (_) {} }
    });

    controller.store.subscribe((state) => {
      renderStore(state);
      const serialized = JSON.stringify(state.preferences);
      if (serialized !== lastPrefsJson) { lastPrefsJson = serialized; schedulePrefsSave(); }
    });
    renderStore(controller.store.get());

    let audioResumed = false;
    const resumeAudio = () => {
      if (audioResumed) return;
      audioResumed = true;
      try { const r = controller.resumeAudio(); if (r && typeof r.catch === 'function') r.catch(() => {}); } catch (_) {}
      window.removeEventListener('pointerdown', resumeAudio);
      window.removeEventListener('keydown', resumeAudio);
    };
    window.addEventListener('pointerdown', resumeAudio, { passive: true });
    window.addEventListener('keydown', resumeAudio);

    const wakeTick = setInterval(() => { try { void controller.ensureWake(); } catch (_) {} }, 400);
    let stuckTick = null;
    try { stuckTick = controller.watchdog(); } catch (_) {}
    const pendingTick = setInterval(() => { try { void controller.refreshPending(); } catch (_) {} }, 2000);
    const approvalTick = setInterval(() => {
      try {
        const state = controller.store.get();
        if (V.liveApprovals(state, Date.now()).length > 0) controller.store.set({ approvalNow: Date.now() });
      } catch (_) {}
    }, 1000);
    const onVisibility = () => { if (!document.hidden) { try { void controller.refreshPending(); } catch (_) {} } };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', () => {
      clearInterval(wakeTick); clearInterval(pendingTick); clearInterval(approvalTick);
      if (stuckTick) clearInterval(stuckTick);
      if (prefSaveTimer) { clearTimeout(prefSaveTimer); prefSaveTimer = null; void persistPrefs(true); }
      try { void controller.stopWake(); } catch (_) {}
      try { controller.stopAll(); } catch (_) {}
    }, { once: true });

    try { await controller.refreshPending(); } catch (_) {}
    try { const r = controller.refreshEngine(); if (r && typeof r.catch === 'function') r.catch(() => {}); } catch (_) {}
  }

  // Сервер и localStorage для настроек требуют пары миллисекунд; интерфейс
  // появляется, как только они готовы. Ошибки запуска не прячем.
  boot().catch((error) => {
    const strip = $('voiceStrip');
    if (strip) {
      strip.hidden = false;
      strip.dataset.tone = 'error';
      $('voiceStripTitle').textContent = 'Голос не запустился: ' + errorMessage(error);
    }
  });
})();
