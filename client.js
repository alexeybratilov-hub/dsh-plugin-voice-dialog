/**
 * Voice dialog — browser half.
 *
 * Adds a microphone control beside the composer, a live status dock below it,
 * and one settings page. Speech recognition and synthesis run on the Host
 * through the bundle's loopback endpoints; this module only captures audio,
 * drives the dialog modes, and submits ordinary prompts through the composer.
 */
window.__ModuleLoader__.load({
  id: '@local/voice-dialog',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useSyncExternalStore } = React

    const STORAGE_KEY = 'voice-dialog.preferences.v1'
    // Relative route: the Desktop shell forwards non-static dsh-app://app paths
    // to the Host with its cookie, and the served Web page resolves the same
    // path against its own origin. No absolute host URL is needed.
    const BASE = '/voice-dialog'
    // Хост даёт токен рукопожатием, а дальше требует его заголовком в каждом
    // запросе: без x-voice-token маршруты /voice-dialog/* отвечают 401.
    // Токен живёт в памяти загруженного модуля, поэтому после перезагрузки
    // страницы рукопожатие выполняется заново.
    const HANDSHAKE = `${BASE}/handshake`
    // Очередь ожидающих подтверждений и ответ на них. Решение можно отдать
    // двумя способами: телом `{ id, approved, remember, via: 'click' }` из
    // плашки или фразой `{ text, via: 'voice' }` — её разбирает хост.
    const PENDING_ROUTE = `${BASE}/pending`
    const DECISION_ROUTE = `${BASE}/decision`
    const STOP_ROUTE = `${BASE}/stop`
    let apiToken = ''
    let handshakePending
    // Пока хост молчит, рукопожатие повторяем не чаще раза в 2 с: иначе при
    // ~10 запросах/с на /wake каждая неудача превращалась бы в свой запрос.
    const HANDSHAKE_BACKOFF_MS = 2000
    let nextHandshakeAt = 0
    // Строку «Переподключение…» знает контроллер: HTTP-слой текстов не держит.
    let reconnectNotice = () => {}
    let reconnectShown = false

    /**
     * Рукопожатие: единственный маршрут без токена. Любая ошибка проглатывается —
     * вызывающий код просто не станет слать заведомо обречённый запрос.
     * @returns {Promise<boolean>} true, когда токен есть
     */
    async function ensureToken() {
      if (apiToken !== '') return true
      // Параллельные вызовы ждут одно рукопожатие, а не устраивают гонку.
      if (handshakePending) return handshakePending
      if (Date.now() < nextHandshakeAt) return false
      handshakePending = fetch(HANDSHAKE, { signal: AbortSignal.timeout(8000) })
        .then((response) => (response.ok ? response.json() : undefined))
        .then((value) => {
          const token = typeof value?.token === 'string' ? value.token : ''
          if (token === '') {
            nextHandshakeAt = Date.now() + HANDSHAKE_BACKOFF_MS
            return false
          }
          apiToken = token
          nextHandshakeAt = 0
          return true
        })
        .catch(() => {
          nextHandshakeAt = Date.now() + HANDSHAKE_BACKOFF_MS
          return false
        })
        .finally(() => { handshakePending = undefined })
      return handshakePending
    }

    /**
     * Псевдо-ответ для недоступного хоста: вызывающий код смотрит только на
     * `ok`/`status`, а сами данные взять неоткуда.
     * @returns {{ ok: false, status: number, json: () => Promise<{ error: string }> }}
     */
    function offlineResponse() {
      return { ok: false, status: 503, json: async () => ({ error: 'offline' }) }
    }

    /**
     * Запрос к хосту с токеном. На 401 берём токен заново и повторяем ровно
     * один раз: старый токен мог протухнуть, а неверный адрес — нет.
     * Заголовки и тело вызывающего сохраняются как есть, поэтому бинарные
     * маршруты (/sample, /wake) остаются бинарными.
     */
    async function apiFetch(path, init) {
      const request = (token) => {
        const headers = new Headers(init?.headers ?? undefined)
        if (token !== '') headers.set('x-voice-token', token)
        return fetch(path, { ...init, headers })
      }
      // Без токена первый запрос всё равно получил бы 401: на /wake их до
      // десяти в секунду, и каждый стоил бы лишнего круга до хоста.
      if (apiToken === '' && !(await ensureToken())) return offlineResponse()
      let response = await request(apiToken)
      if (response.status !== 401) {
        // Связь есть — при следующем обрыве сообщение о переподключении уместно.
        reconnectShown = false
        return response
      }
      apiToken = ''
      const renewed = await ensureToken()
      if (!renewed) return response
      response = await request(apiToken)
      // Повторное рукопожатие не помогло: один раз говорим пользователю.
      if (response.status === 401 && !reconnectShown) {
        reconnectShown = true
        reconnectNotice()
      }
      return response
    }

    const DICT = {
      ru: {
        assistantNav: 'Ассистент',
        assistantIntro: 'Личность, правила и все настройки голосового ассистента. Работает вне сессий: настройки общие для всего приложения.',
        personaTitle: 'Личность',
        personaHint: 'Кто ты и как себя ведёшь. Этот текст подмешивается в системный промпт новых сессий.',
        addressTitle: 'Как обращаться к пользователю',
        addressHint: 'Например: «по имени, уважительно» или «сэр».',
        correctionsTitle: 'Поправки и правила',
        correctionsHint: 'По одной на строку. Это ваши коррекции поведения: «не заканчивай ответ вопросом», «сначала вывод, потом детали».',
        factsTitle: 'Что помнить о пользователе',
        factsHint: 'По одному факту в строке: имя, привычки, предпочтения. Эти строки попадают в системный промпт новых сессий.',
        scopeTitle: 'Куда применять личность',
        scopeAll: 'Во все новые чаты',
        scopeAssistant: 'Только в сессию ассистента',
        scopeOff: 'Выключить',
        scopeHint: 'В обычных чатах ассистент говорит в текущей сессии; «только в сессию» оставит их без персоны, «выключить» убирает её везде.',
        saveProfile: 'Сохранить',
        profileSaved: 'Сохранено',
        profileError: 'Не удалось сохранить настройки ассистента.',
        voiceSectionTitle: 'Голос',
        title: 'Голосовой диалог',
        intro: 'Локальные распознавание и озвучка: звук не покидает этот компьютер. Выберите режим микрофона и способ ответа.',
        modeNote: 'Микрофон слушает имя постоянно, но только когда включён: скажи «Валера» — начнётся распознавание команды. Морда капибары включает и выключает микрофон, и это состояние запоминается.',
        reply: 'Ответ ассистента',
        replyVoice: 'Голосом',
        replyText: 'Только текстом',
        speechStreamTitle: 'Начинать говорить, не дожидаясь конца ответа',
        speechStreamOn: 'Включено',
        speechStreamOff: 'Выключено',
        speechStreamHint: 'Готовые фразы озвучиваются, пока ответ ещё печатается: первая фраза звучит почти сразу. Если выключено — сначала ждём ответ целиком.',
        language: 'Язык распознавания',
        langRu: 'Русский',
        langEn: 'Английский',
        langAuto: 'Определять автоматически',
        engine: 'Движок озвучки',
        engineSilero: 'Silero (локальный) — единственный движок',
        voice: 'Голос чтения',
        voiceHint: 'Интонация и паузы следуют знакам препинания: точка, вопрос, восклицание, тире и многоточие звучат по-разному. Ударения и «ё» расставляются автоматически.',
        speed: 'Скорость речи',
        speedSlow: 'Медленная',
        speedNormal: 'Обычная',
        speedFast: 'Быстрая',
        speedHint: 'Ускоряет или замедляет чтение, сохраняя естественные интонации.',
        pauses: 'Паузы',
        pauseShort: 'Короткие',
        pauseNormal: 'Обычные',
        pauseExpressive: 'Выразительные',
        pauseHint: 'Меняет длину пауз на знаках препинания: с «Выразительными» точка и многоточие звучат как у чтеца.',
        voiceBaya: 'Бая — тёплый женский',
        voiceKseniya: 'Ксения — спокойный женский',
        voiceXenia: 'Ксения (alt) — мягкий женский',
        voiceAidar: 'Айдар — низкий мужской',
        voiceEugene: 'Евгений — ровный мужской',
        voiceRandom: 'Случайный голос',
        sensitivity: 'Чувствительность микрофона',
        sensitivityLow: 'Низкая',
        sensitivityNormal: 'Средняя',
        sensitivityHigh: 'Высокая',
        speakTest: 'Проверить голос',
        testPhrase: 'Проверка голоса: точка. Пауза? Восклицание! И многоточие…',
        status: 'Состояние движков',
        statusAsr: 'Распознавание',
        statusTts: 'Озвучка',
        // Режим распознавания: линия деградации видна сразу, без логов.
        asrFast: 'Распознавание: быстрое',
        asrSlow: 'Распознавание работает в медленном режиме',
        ready: 'готово',
        missing: 'не найдено',
        checking: 'проверяю…',
        worker: 'Локальный движок',
        workerStopped: 'выключен',
        workerStarting: 'запускается',
        workerReady: 'готов',
        idle: 'Голосовой режим выключен',
        stop: 'Остановить',
        mic: 'Голосовой ввод',
        micOnTitle: 'Микрофон включён — выключить',
        micOffTitle: 'Микрофон выключен — включить',
        // Капибара показывает не «включено/выключено», а что микрофон делает
        // прямо сейчас: ждёт имя, пишет, распознаёт, ждёт ответа или читает.
        micWaitingTitle: 'Жду имя — назовите кодовое слово',
        micDeafTitle: 'Микрофон включён, но не слышу — переподключаюсь',
        micPhaseTitles: {
          starting: 'Включаю микрофон — говорите',
          listening: 'Записываю — говорите',
          transcribing: 'Распознаю запись',
          thinking: 'Думаю над ответом',
          speaking: 'Говорю ответ',
        },
        micOffState: 'выключен — нажми капибару',
        samplesOn: 'Сохранять',
        samplesOff: 'Не сохранять',
        samplesHint: 'Локально сохраняет образцы речи для обучения своей модели имени: «Валера» — положительные, речь без имени — отрицательные.',
        samplesStart: 'Запись голоса',
        samplesLabelName: 'Метка: имя',
        samplesLabelBackground: 'Метка: фон',
        samplesStop: 'Остановить запись',
        samplesSaved: 'Образец сохранён',
        samplesEmpty: 'Слишком короткая запись',
        samplesFailed: 'Не удалось сохранить образец',
        recognized: 'Распознано',
        noSpeech: 'Речь не распознана. Попробуйте ещё раз.',
        noSpeechStopped: 'Речь не распознана три раза подряд — непрерывный режим выключен.',
        micDenied: 'Браузер не дал доступ к микрофону. Разрешите его в настройках сайта.',
        micMissing: 'Микрофон не найден.',
        micBusy: 'Микрофон занят — подождите секунду и нажмите ещё раз.',
        micFailed: 'Не удалось открыть микрофон — попробую ещё раз через пару секунд.',
        network: 'Локальный движок недоступен. Проверьте, что плагин «Голосовой диалог» включён.',
        engineError: 'Ошибка движка',
        submitError: 'Не удалось отправить сообщение',
        pendingQuestion: 'Ассистент ждёт ответа в диалоге — ответьте там, затем включите голосовой режим снова.',
        busy: 'Ассистент ещё отвечает — дождитесь ответа.',
        addedToDraft: 'Транскрипт добавлен в черновик — проверьте и отправьте вручную.',
        tooLong: 'Запись слишком длинная — разделите её на части',
        reconnect: 'Переподключение к ассистенту…',
        voiceOn: 'Ответы голосом',
        voiceOff: 'Ответы текстом',
        speedNote: 'Первое распознавание загружает модель (~3–5 с), дальше быстрее.',
        engineNote: 'Silero произносит русский текст локально: паузы и интонация следуют знакам препинания, ударения и «ё» расставляются сами. Других движков нет — английские слова читаются тем же голосом.',
        wakeTitle: 'Активация по имени',
        wakeHint: 'Микрофон слушает кодовое слово и запускает диалог: услышав имя, плагин подаёт сигнал и начинает запись вопроса. Пока ассистент говорит, микрофон занят озвучкой.',
        wakeOn: 'Включена',
        wakeOff: 'Выключена',
        wakeWordsLabel: 'Кодовые слова (через запятую)',
        wakeExample: 'валера, валерчик, валерий',
        wakeHeard: 'Услышал имя — говорите',
        // Плашка в shell.overlay: короткие подписи фаз и событий (см. AssistantHud).
        hudStarting: 'Включаю микрофон',
        hudRecording: 'Записываю',
        hudTranscribing: 'Распознаю',
        hudThinking: 'Думаю',
        hudSpeaking: 'Говорю',
        hudHeard: 'Услышал',
        hudMissed: 'Не расслышал — повторите',
        shortcutMic: 'Голосовой ассистент: включить или выключить микрофон',
        // Подтверждения действий: плашка с тремя ответами и голосовой ответ.
        // `{n}` и `{s}` подставляются через `fill` — числа без склейки строк.
        approve: 'Разрешить',
        deny: 'Запретить',
        alwaysAllow: 'Всегда разрешать',
        pendingCount: 'и ещё {n}',
        approved: 'Разрешено',
        denied: 'Запрещено',
        remembered: 'Больше не спрошу',
        expiresIn: 'ещё {s} с',
        tierHigh: 'Высокий риск',
        staleApproval: 'Вопрос устарел — показываю актуальный',
        // Тир `high` подтверждается кодом: он показан крупно, его называют
        // голосом или вводят кнопкой. Без кода «да» не отправляется.
        codeLabel: 'Код',
        codeHint: 'Назовите код из четырёх цифр или нажмите «Разрешить»',
        codeRequired: 'Назовите код из четырёх цифр — без него не подтвержу',
        shortcutStop: 'Голосовой ассистент: остановить всё',
        stopCran: 'Остановил всё',
        // Хост не подтвердил прерывание хода: остановлены только действия и
        // очередь подтверждений, ответ в чате продолжается. Не обещаем больше.
        stopCranActions: 'Остановил действия',
        listeningPrompts: [
          'Да, я вас слушаю.',
          'Вы что-то сказали?',
          'Слушаю вас.',
          'Я здесь, говорите.',
          'Да, слушаю внимательно.',
        ],
        queuedAsk: 'Принял — отвечу сразу после текущего ответа.',
        stopped: 'Остановил.',
        wakeArmed: 'Слушаю кодовое слово',
        bargeTitle: 'Прерывание голосом',
        bargeHint: 'Пока читаю ответ, микрофон слушает кодовое слово. Скажи «Валера» — озвучка сразу останавливается и можно говорить новую команду. Текст, отправленный в чат, тоже прерывает чтение.',
        bargeOn: 'Включено',
        bargeOff: 'Выключено',
        bargeOffHint: 'Прерывание выключено: остановить чтение можно только кнопкой.',
        followUpTitle: 'Слушать после ответа',
        followUpOff: 'Выключено',
        followUpShort: '3 секунды',
        followUpLong: '5 секунд',
        followUpHint: 'После ответа микрофон сам открывается на это время: следующий вопрос можно задать без имени, как в разговоре. Если за это время речи нет — микрофон закрывается и снова ждёт кодовое слово.',
        // не используется: отдельная сессия отключена
        assistantSessionTitle: 'Отдельная сессия «Ассистент»',
        assistantSessionOn: 'Включено',
        assistantSessionOff: 'Выключено',
        assistantSessionHint: 'Голосовые вопросы уходят в отдельную сессию «Ассистент», а ваши чаты остаются чистыми. Если выключено — как раньше, в текущий чат.',
        dictationTitle: 'Длина записи',
        dictationWhole: 'Целиком',
        dictationSplit: 'По паузам',
        dictationWholeHint: 'Пишу до трёх минут, распознаю всю запись разом и отправляю одним сообщением. После долгой речи отправка ждёт паузу в 5 секунд, чтобы не рвать мысль; короткая команда уходит почти сразу.',
        dictationSplitHint: 'Старое поведение: короткая пауза (около секунды) завершает фразу и отправляет её отдельным сообщением.',
      },
      en: {
        assistantNav: 'Assistant',
        assistantIntro: 'Personality, rules and every voice assistant setting. Applies to the whole application, not to a single session.',
        personaTitle: 'Personality',
        personaHint: 'Who you are and how you behave. This text is added to the system prompt of new sessions.',
        addressTitle: 'How to address the user',
        addressHint: 'For example: "by name, respectfully" or "sir".',
        correctionsTitle: 'Corrections and rules',
        correctionsHint: 'One per line. These are your behaviour corrections: "do not end an answer with a question", "conclusion first, details after".',
        factsTitle: 'What to remember about the user',
        factsHint: 'One fact per line: name, habits, preferences. These lines go into the system prompt of new sessions.',
        scopeTitle: 'Where to apply the personality',
        scopeAll: 'All new chats',
        scopeAssistant: 'Assistant session only',
        scopeOff: 'Turn off',
        scopeHint: 'In regular chats the assistant speaks in your current session; "assistant session only" leaves those chats without the personality, "turn off" removes it everywhere.',
        saveProfile: 'Save',
        profileSaved: 'Saved',
        profileError: 'Could not save the assistant settings.',
        voiceSectionTitle: 'Voice',
        title: 'Voice dialog',
        intro: 'Local recognition and speech: audio never leaves this computer. Choose a microphone mode and how replies are delivered.',
        modeNote: 'The microphone listens for the name all the time, but only while it is on: say "Valera" and command recognition starts. The capybara face turns it on and off, and that choice is remembered.',
        reply: 'Assistant reply',
        replyVoice: 'With voice',
        replyText: 'Text only',
        speechStreamTitle: 'Start speaking before the answer is finished',
        speechStreamOn: 'On',
        speechStreamOff: 'Off',
        speechStreamHint: 'Finished sentences are voiced while the answer is still being written: the first phrase sounds almost immediately. When off, the whole answer is spoken after it is complete.',
        language: 'Recognition language',
        langRu: 'Russian',
        langEn: 'English',
        langAuto: 'Detect automatically',
        engine: 'Speech engine',
        engineSilero: 'Silero (local) — the only engine',
        voice: 'Reading voice',
        voiceHint: 'Intonation and pauses follow the punctuation: a full stop, a question, an exclamation, a dash and an ellipsis all sound different. Stress and «ё» are placed automatically.',
        speed: 'Speech rate',
        speedSlow: 'Slow',
        speedNormal: 'Normal',
        speedFast: 'Fast',
        speedHint: 'Speeds the reading up or slows it down without flattening the intonation.',
        pauses: 'Pauses',
        pauseShort: 'Short',
        pauseNormal: 'Normal',
        pauseExpressive: 'Expressive',
        pauseHint: 'Stretches the pauses at punctuation: with “Expressive”, a full stop and an ellipsis sound like a reader’s.',
        voiceBaya: 'Baya — warm female',
        voiceKseniya: 'Kseniya — calm female',
        voiceXenia: 'Xenia — soft female',
        voiceAidar: 'Aidar — low male',
        voiceEugene: 'Eugene — even male',
        voiceRandom: 'Random voice',
        sensitivity: 'Microphone sensitivity',
        sensitivityLow: 'Low',
        sensitivityNormal: 'Normal',
        sensitivityHigh: 'High',
        speakTest: 'Test voice',
        testPhrase: 'Voice check: a full stop. A pause? An exclamation! And an ellipsis…',
        status: 'Engine status',
        statusAsr: 'Recognition',
        statusTts: 'Speech',
        asrFast: 'Recognition: fast',
        asrSlow: 'Recognition is running in slow mode',
        ready: 'ready',
        missing: 'missing',
        checking: 'checking…',
        worker: 'Local engine',
        workerStopped: 'stopped',
        workerStarting: 'starting',
        workerReady: 'ready',
        idle: 'Voice mode is off',
        stop: 'Stop',
        mic: 'Voice input',
        micOnTitle: 'Microphone is on — turn off',
        micOffTitle: 'Microphone is off — turn on',
        micWaitingTitle: 'Waiting for the name — say the wake word',
        micDeafTitle: 'Microphone is on, but I cannot hear it — reconnecting',
        micPhaseTitles: {
          starting: 'Starting the microphone — speak',
          listening: 'Recording — speak',
          transcribing: 'Transcribing the recording',
          thinking: 'Thinking about the answer',
          speaking: 'Speaking the answer',
        },
        micOffState: 'off — press the capybara',
        samplesOn: 'Save',
        samplesOff: 'Do not save',
        samplesHint: 'Stores speech samples locally to train a custom wake-word model: name utterances as positives, speech without the name as negatives.',
        samplesStart: 'Record voice',
        samplesLabelName: 'Label: name',
        samplesLabelBackground: 'Label: background',
        samplesStop: 'Stop recording',
        samplesSaved: 'Sample saved',
        samplesEmpty: 'Recording is too short',
        samplesFailed: 'Could not save the sample',
        recognized: 'Recognized',
        noSpeech: 'No speech recognized. Try again.',
        noSpeechStopped: 'No speech recognized three times in a row — continuous mode is off.',
        micDenied: 'The browser denied microphone access. Allow it in the site settings.',
        micMissing: 'No microphone found.',
        micBusy: 'The microphone is busy — wait a second and press again.',
        micFailed: 'Could not open the microphone — retrying in a couple of seconds.',
        network: 'Local engine unavailable. Check that the Voice dialog plugin is enabled.',
        engineError: 'Engine error',
        submitError: 'Could not send the message',
        pendingQuestion: 'The assistant is waiting in the conversation — answer there, then enable voice mode again.',
        busy: 'The assistant is still answering — wait for the reply.',
        addedToDraft: 'Transcript added to the draft — review and send it manually.',
        tooLong: 'Recording is too long — split it into parts',
        reconnect: 'Reconnecting to the assistant…',
        voiceOn: 'Replies with voice',
        voiceOff: 'Replies as text',
        speedNote: 'The first recognition loads the model (~3–5 s), then it is faster.',
        engineNote: 'Silero speaks Russian locally: pauses and intonation follow the punctuation, and stress is placed automatically. There is no other engine — English words are read by the same voice.',
        wakeTitle: 'Wake word activation',
        wakeHint: 'The microphone listens for the wake word and starts the dialog: on a match the plugin chimes and records your question. The microphone is busy while the assistant speaks.',
        wakeOn: 'Enabled',
        wakeOff: 'Disabled',
        wakeWordsLabel: 'Wake words (comma separated)',
        wakeExample: 'valera, valerchik, valeriy',
        wakeHeard: 'Heard the name — go ahead',
        hudStarting: 'Starting microphone',
        hudRecording: 'Recording',
        hudTranscribing: 'Transcribing',
        hudThinking: 'Thinking',
        hudSpeaking: 'Speaking',
        hudHeard: 'Heard',
        hudMissed: 'Did not catch that — please repeat',
        shortcutMic: 'Voice assistant: turn the microphone on or off',
        // Action approvals: the plate with three answers and the voice answer.
        approve: 'Allow',
        deny: 'Deny',
        alwaysAllow: 'Always allow',
        pendingCount: 'and {n} more',
        approved: 'Allowed',
        denied: 'Denied',
        remembered: "Won't ask again",
        expiresIn: '{s}s left',
        tierHigh: 'High risk',
        staleApproval: 'That question expired — showing the current one',
        // The `high` tier is confirmed with a code: shown large, spoken aloud or
        // sent by the button. Without a code "yes" is not sent at all.
        codeLabel: 'Code',
        codeHint: 'Say the four-digit code or press "Allow"',
        codeRequired: 'Say the four-digit code — I cannot confirm without it',
        shortcutStop: 'Voice assistant: stop everything',
        stopCran: 'Stopped everything',
        // Host did not confirm interrupting the turn: only actions and the
        // approval queue are stopped, the reply in the chat goes on.
        stopCranActions: 'Stopped the actions',
        listeningPrompts: [
          'Yes, I am listening.',
          'Did you say something?',
          'I am here, go ahead.',
          'Listening.',
          'Yes, go ahead.',
        ],
        queuedAsk: 'Got it — I will answer right after the current reply.',
        stopped: 'Stopped.',
        wakeArmed: 'Listening for the wake word',
        bargeTitle: 'Voice interruption',
        bargeHint: 'While the answer is read aloud, the microphone listens for the wake word. Say it and playback stops at once so you can speak a new command. Sending a message in chat also stops playback.',
        bargeOn: 'Enabled',
        bargeOff: 'Disabled',
        bargeOffHint: 'Interruption is off: only the stop button stops playback.',
        followUpTitle: 'Listen after the answer',
        followUpOff: 'Off',
        followUpShort: '3 seconds',
        followUpLong: '5 seconds',
        followUpHint: 'After a spoken answer the microphone opens for this window: ask the next question without the wake word, like in a conversation. If nothing is said, it closes and waits for the wake word again.',
        // не используется: отдельная сессия отключена
        assistantSessionTitle: 'Separate "Assistant" session',
        assistantSessionOn: 'Enabled',
        assistantSessionOff: 'Disabled',
        assistantSessionHint: 'Voice questions go to a separate "Assistant" session, keeping your chats clean. When off, they go to the current chat as before.',
        dictationTitle: 'Recording length',
        dictationWhole: 'Whole take',
        dictationSplit: 'Per pause',
        dictationWholeHint: 'Records up to three minutes, transcribes the whole take at once and sends it as one message. After a long stretch it waits for a 5-second pause so a thought is not cut; a short command goes out almost immediately.',
        dictationSplitHint: 'Old behaviour: a short pause (about a second) ends the phrase and sends it as a separate message.',
      },
    }

    const MODES = ['continuous', 'hold', 'click']
    const VOICES = ['baya', 'kseniya', 'xenia', 'aidar', 'eugene', 'random']
    // Speech rate is Silero's prosody percent; pauses scale every punctuation break.
    const SPEEDS = [80, 100, 120]
    const PAUSES = [0.6, 1, 1.7]
    const THRESHOLDS = { low: 0.035, normal: 0.018, high: 0.01 }
    const SILENCE_MS = { low: 1500, normal: 1100, high: 800 }
    const MAX_UTTERANCE_MS = 45000
    const MAX_HOLD_MS = 120000
    // «Целиком» — режим диктовки: до 20 минут одной записью, чтобы можно
    // надиктовать длинный промт, главу или мемуары, а не склейку из кусков.
    const WHOLE_MAX_MS = 1200000
    const MAX_SILENT_WAIT_MS = 15000
    /** Слова, которыми заканчивают диктовку: не ждать десяти секунд тишины. */
    const DICTATION_END = ['закончил', 'закончила', 'закончили', 'все сказал', 'всё сказал', 'отправляй', 'конец записи', 'закончим на этом']
    const TURN_TIMEOUT_MS = 240000
    const TURN_WATCHDOG_MS = 25000
    const EMPTY_LIMIT = 3
    // Звук перед срабатыванием, который уже не попадёт в запись: детектор имени
    // отвечает не мгновенно, и всё сказанное за это время надо приклеить вручную.
    // Границы среза считаются от момента срабатывания модели (wakeHitAt), а не
    // от активации: ответ хоста в режиме cli тянется секундами, и всё это время
    // пользователь уже говорит команду (см. wakeLagMs).
    const WAKE_PREFIX_TAIL_MS = 300
    // Окно проверки распознаванием: имя могло прозвучать в пределах окна KWS
    // (1,5 с анализа). Назад берём 2,5 с, вперёд — немного после активации:
    // дальше идут слова команды, а не проверяемое имя.
    const WAKE_VERIFY_LEAD_MS = 2500
    const WAKE_VERIFY_TAIL_MS = 300
    // Непроверенная активация: запись короче секунды — шум, а не команда.
    const WAKE_UNVERIFIED_MIN_SECONDS = 1
    // Зависший /wake раньше держал inFlight навсегда: детектор глухо стоял,
    // а очередь кадров росла без границы.
    const WAKE_TIMEOUT_MS = 3000
    const WAKE_PENDING_LIMIT = 20
    // Один звуковой сигнал на активацию: одно имя подтверждают несколько путей
    // (поток KWS, срез буфера, финальный кусок) в пределах пары секунд.
    const CHIME_GAP_MS = 1500
    // Сколько микрофон должен молчать подряд, чтобы кнопка сказала «не слышу».
    const WAKE_STALL_MS = 2000
    // Предел текста в плашке: длинную фразу не показываем целиком.
    const HUD_TEXT_LIMIT = 40
    // Подтверждения: шаг опроса очереди и предел описания действия в плашке.
    // Две секунды — компромисс между «вопрос видно сразу» и лишним трафиком;
    // после любого решения список перечитывается вне очереди.
    const PENDING_POLL_MS = 2000
    const APPROVAL_TEXT_LIMIT = 120
    // Ранняя озвучка: шаг опроса растущего текста и предел ожидания фразы.
    // Ответ приходит дельтами, поэтому 300 мс — достаточный шаг.
    const SPEECH_STREAM_POLL_MS = 300
    // Сколько пустых ответов потока подряд терпим, прежде чем спросить
    // авторитетный финал: платформа может не прислать ни одной дельты, и без
    // этого запаса ответ не прозвучал бы вовсе.
    const EMPTY_STREAM_POLLS = 2
    // Очередь фраз, которую так и не закрыли, не должна держать ход вечно.
    const SPEECH_QUEUE_IDLE_MS = 30000

    function defaultPreferences() {
      return {
        mode: 'click',
        // Микрофон по умолчанию выключен: приложение не включает его само,
        // а запоминает последнее состояние пользователя.
        micOn: false,
        // Собирать образцы речи для обучения своей KWS-модели (локально).
        // По умолчанию выключено: запись голоса — только по явному согласию.
        collectSamples: false,
        // Метка для кнопки «Запись голоса»: pos — имя, neg — речь без имени и фон.
        sampleLabel: 'pos',
        output: 'voice',
        // Говорить по мере поступления текста: первая готовая фраза звучит,
        // пока ответ ещё печатается, а не после финала.
        speechStream: true,
        autoSpeakForeign: true,
        bargeIn: true,
        dictation: 'whole',
        followUp: 3000,
        assistantSession: false,
        wakeEnabled: true,
        wakeWords: 'валера',
        language: 'ru',
        tts: 'silero',
        voice: 'baya',
        speed: 100,
        pauses: 1,
        sensitivity: 'normal',
        autoStop: true,
      }
    }

    function loadPreferences() {
      const base = defaultPreferences()
      try {
        const raw = localStorage.getItem(STORAGE_KEY)
        if (!raw) return base
        const parsed = JSON.parse(raw)
        // Кодовое слово теперь одно. Алиасы «валерчик» и «валерий» убраны по
        // просьбе пользователя: озвучка произносит имя в ответе, микрофон ловит
        // его из колонок и прерывает чтение. Старую строку мигрируем один раз.
        const previousWords = String(parsed.wakeWords ?? '')
        const normalized = previousWords.toLowerCase().replace(/\s+/g, ' ').trim()
        const aliasesOnly = normalized === 'валера, валерчик, валерий' || normalized === 'валера,валерчик,валерий'
        const loaded = {
          ...base,
          ...parsed,
          mode: MODES.includes(parsed.mode) ? parsed.mode : base.mode,
          output: parsed.output === 'text' ? 'text' : 'voice',
          // Настройка включена по умолчанию: выключенной считаем только явную.
          speechStream: parsed.speechStream !== false,
          language: ['ru', 'en', 'auto'].includes(parsed.language) ? parsed.language : base.language,
          tts: 'silero',
          wakeWords: aliasesOnly ? 'валера' : (previousWords || base.wakeWords),
          bargeIn: parsed.bargeIn !== false,
          dictation: parsed.dictation === 'split' ? 'split' : 'whole',
          followUp: [0, 3000, 5000].includes(Number(parsed.followUp)) ? Number(parsed.followUp) : base.followUp,
          assistantSession: parsed.assistantSession === true,
          micOn: parsed.micOn === true,
          // Старое значение по умолчанию было true, поэтому согласием считаем
          // только явное true: иначе обновление тихо включило бы запись голоса.
          collectSamples: parsed.collectSamples === true,
          sampleLabel: parsed.sampleLabel === 'neg' ? 'neg' : 'pos',
          voice: VOICES.includes(parsed.voice) ? parsed.voice : base.voice,
          speed: SPEEDS.includes(Number(parsed.speed)) ? Number(parsed.speed) : base.speed,
          pauses: PAUSES.includes(Number(parsed.pauses)) ? Number(parsed.pauses) : base.pauses,
          sensitivity: Object.prototype.hasOwnProperty.call(THRESHOLDS, parsed.sensitivity) ? parsed.sensitivity : base.sensitivity,
        }
        // Миграцию сразу сохраняем: иначе старое значение вернётся при перезагрузке.
        if (loaded.wakeWords !== previousWords) savePreferences(loaded)
        return loaded
      } catch { return base }
    }

    function savePreferences(preferences) {
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(preferences)) } catch { /* storage may be unavailable */ }
    }

    function stringsFor(localeId) {
      return String(localeId ?? '').toLowerCase().startsWith('ru') ? DICT.ru : DICT.en
    }

    /**
     * Текст ошибки для интерфейса. Код состояния хоста показываем числом,
     * сетевой сбой — своей фразой: английских подробностей в UI быть не должно.
     */
    function errorText(error, strings) {
      const message = error instanceof Error ? error.message : String(error)
      if (/^\d{3}$/.test(message)) return `${strings.engineError}: ${message}`
      if (error instanceof TypeError || /failed to fetch|networkerror/i.test(message)) return strings.network
      return message === '' ? strings.engineError : message
    }

    function createStore(initial) {
      let state = initial
      const listeners = new Set()
      return {
        get: () => state,
        set(patch) {
          state = { ...state, ...patch }
          for (const listener of listeners) listener()
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      }
    }

    function useStore(store) {
      return useSyncExternalStore(store.subscribe, store.get, store.get)
    }

    function encodeWave(samples) {
      const bytes = new Uint8Array(44 + samples.length * 2)
      const view = new DataView(bytes.buffer)
      const text = (at, value) => { for (let i = 0; i < value.length; i++) bytes[at + i] = value.charCodeAt(i) }
      text(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); text(8, 'WAVE'); text(12, 'fmt ')
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
      view.setUint32(24, 16000, true); view.setUint32(28, 32000, true)
      view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data')
      view.setUint32(40, samples.length * 2, true)
      for (let i = 0; i < samples.length; i++) {
        const value = Math.max(-1, Math.min(1, samples[i]))
        view.setInt16(44 + i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true)
      }
      return bytes
    }

    /**
     * Обрезать запись до участка речи. Микрофон активации может висеть открытым
     * минутами, и без обрезки в распознавание уходила вся эта тишина.
     */
    /**
     * Собрать WAV 16 кГц моно из PCM16 — тот же формат, что ждёт /transcribe.
     * Нужен для нарезки из кольцевого буфера, без остановки микрофона.
     */
    function encodePcm16Wave(samples) {
      const out = new Uint8Array(44 + samples.length * 2)
      const view = new DataView(out.buffer)
      const write = (offset, text) => {
        for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i))
      }
      write(0, 'RIFF')
      view.setUint32(4, out.length - 8, true)
      write(8, 'WAVE')
      write(12, 'fmt ')
      view.setUint32(16, 16, true)
      view.setUint16(20, 1, true)
      view.setUint16(22, 1, true)
      view.setUint32(24, 16000, true)
      view.setUint32(28, 32000, true)
      view.setUint16(32, 2, true)
      view.setUint16(34, 16, true)
      write(36, 'data')
      view.setUint32(40, samples.length * 2, true)
      out.set(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength), 44)
      return out
    }

    /** Приклеить PCM16 в начало готового WAV (звук, сказанный до записи). */
    function prependPcm(wave, pcm) {
      try {
        const body = new Uint8Array(wave.buffer, wave.byteOffset + 44, wave.byteLength - 44)
        const total = pcm.length + Math.floor(body.length / 2)
        const merged = new Int16Array(total)
        merged.set(pcm, 0)
        merged.set(new Int16Array(body.buffer, body.byteOffset, Math.floor(body.length / 2)), pcm.length)
        return encodePcm16Wave(merged)
      } catch { return wave }
    }

    function trimWave(wave, startMs, endMs) {
      try {
        const view = new DataView(wave.buffer, wave.byteOffset, wave.byteLength)
        const sampleRate = view.getUint32(24, true)
        const total = Math.floor((wave.byteLength - 44) / 2)
        const start = Math.max(0, Math.min(total, Math.floor((startMs * sampleRate) / 1000)))
        const end = Math.max(start + 1, Math.min(total, Math.ceil((endMs * sampleRate) / 1000)))
        const length = (end - start) * 2
        const out = new Uint8Array(44 + length)
        out.set(wave.subarray(0, 44), 0)
        out.set(wave.subarray(44 + start * 2, 44 + end * 2), 44)
        const outView = new DataView(out.buffer)
        outView.setUint32(4, out.length - 8, true)
        outView.setUint32(40, length, true)
        return out
      } catch { return wave }
    }

    /** Turn Markdown into text worth speaking in the browser fallback. */
    function cleanForSpeech(text) {
      return String(text ?? '')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/~~~[\s\S]*?~~~/g, ' ')
        .replace(/`([^`]*)`/g, '$1')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/https?:\/\/\S+/g, ' ')
        .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
        .replace(/[*_~|]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
    }

    class CaptureError extends Error {}

    /**
     * Делим ответ на короткие фразы: первую синтезируем сразу и начинаем
     * читать, пока синтезируются следующие. Так голос звучит почти мгновенно,
     * а не после обработки всего текста.
     */
    function splitSpeechBlocks(text, maxLength = 180) {
      const source = String(text ?? '')
      // Фразы режем по тем же границам, что и растущий текст: иначе «т. е.» и
      // «А. С. Пушкин» разваливались бы на обрубки «т», «А», «С».
      const sentences = []
      let from = 0
      for (const end of sentenceEnds(source)) {
        const sentence = source.slice(from, end).trim()
        if (sentence !== '') sentences.push(sentence)
        from = end
      }
      const tail = source.slice(from).trim()
      if (tail !== '') sentences.push(tail)
      const blocks = []
      let current = ''
      const flush = () => {
        if (current.trim() !== '') blocks.push(current.trim())
        current = ''
      }
      const add = (piece) => {
        if (current === '') current = piece
        else if ((current + ' ' + piece).length <= maxLength) current += ' ' + piece
        else { flush(); current = piece }
      }
      for (const sentence of sentences) {
        if (sentence.length <= maxLength) { add(sentence); continue }
        flush()
        for (const clause of sentence.split(/(?<=,)\s+/)) {
          let rest = clause.trim()
          while (rest.length > maxLength) {
            let cut = rest.lastIndexOf(' ', maxLength)
            if (cut < 40) cut = maxLength
            blocks.push(rest.slice(0, cut).trim())
            rest = rest.slice(cut).trim()
          }
          if (rest !== '') add(rest)
        }
      }
      flush()
      return blocks
    }

    /**
     * Сокращения, после которых точка фразу не заканчивает: без них «т. е.»,
     * «и т. д.», «др.», «напр.», «см.» уходили бы в синтез обрубками («т»,
     * «д»). Инициалы («А. С. Пушкин») отсекаются правилом ниже: слева от точки
     * должно стоять слово хотя бы из двух букв.
     */
    const SPEECH_ABBREVIATIONS = new Set([
      'др', 'напр', 'см', 'стр', 'рис', 'им', 'проч', 'пр', 'ул', 'пл', 'гр',
      'т', 'е', 'д', 'к', 'г', 'гг', 'млн', 'млрд', 'тыс', 'руб', 'коп',
    ])

    /**
     * Заканчивает ли знак из `terminator` фразу в позиции `at`.
     * `!`, `?` и `…` — всегда конец. Точка (или точки) — только если слева
     * стоит слово хотя бы из двух букв и это не сокращение: «т. е.»,
     * «и т. д.», «А. С. Пушкин» фразу не заканчивают.
     * @param {string} source
     * @param {number} at - позиция знака
     * @param {string} terminator - сам знак (`.`/`!`/`?`/`…` и их пары)
     * @returns {boolean}
     */
    function endsSentence(source, at, terminator) {
      if (/[!?…]/.test(terminator)) return true
      const word = /([\p{L}\p{N}]+)$/u.exec(source.slice(0, at))?.[1] ?? ''
      return word.length >= 2 && !SPEECH_ABBREVIATIONS.has(word.toLowerCase())
    }

    /**
     * Концы законченных фраз в тексте: позиции сразу после `.`, `!`, `?` или
     * `…`, за которыми идёт пробел или конец строки. Внутри фразы (например
     * «т.е.» без пробела) границы нет, поэтому обрубки в синтез не уходят.
     * @param {string} text
     * @returns {number[]}
     */
    function sentenceEnds(text) {
      const source = String(text ?? '')
      const ends = []
      for (const match of source.matchAll(/[.!?…]+(?=\s|$)/g)) {
        if (endsSentence(source, match.index, match[0])) ends.push(match.index + match[0].length)
      }
      return ends
    }

    /**
     * Конец последней законченной фразы в тексте. `-1` — таких ещё нет.
     * @param {string} text
     * @returns {number}
     */
    function sentenceCut(text) {
      const ends = sentenceEnds(text)
      return ends.length > 0 ? ends[ends.length - 1] : -1
    }

    /**
     * Длина общего начала двух строк.
     * @param {string} left
     * @param {string} right
     * @returns {number}
     */
    function commonPrefixLength(left, right) {
      const limit = Math.min(left.length, right.length)
      let index = 0
      while (index < limit && left[index] === right[index]) index += 1
      return index
    }

    /**
     * С какого места нового текста продолжать озвучку, если ответ переписан:
     * с ближайшей границы предложения, а не с обрубка вроде «! Ну что.».
     * Если границы после расхождения нет — хотя бы с начала слова.
     * @param {string} source - новый текст
     * @param {number} from - позиция, где тексты разошлись
     * @returns {number}
     */
    function rewrittenStart(source, from) {
      const rest = source.slice(from)
      const edge = /[.!?…]+\s*/.exec(rest)
      if (edge) return from + edge.index + edge[0].length
      const word = /[\p{L}\p{N}]/u.exec(rest)
      return word ? from + word.index : source.length
    }

    /**
     * Порция растущего текста к озвучке: `said` — что уже отправлено в синтез,
     * `chunk` — что отправляем сейчас. До финала отдаём только законченные
     * фразы, на финале — весь остаток.
     *
     * Модель может переписать текст ответа: тогда держимся за общее начало и
     * говорим только то, чего ещё не было. Без этого финал с другим текстом
     * читался бы с начала и дублировал уже сказанное.
     * @param {string} text - накопленный частичный (или финальный) текст
     * @param {string} said - что уже ушло в синтез
     * @param {{ final?: boolean }} [options]
     * @returns {{ said: string, chunk: string }}
     */
    function earlySpeechStep(text, said, options = {}) {
      const source = String(text ?? '')
      const spoken = String(said ?? '')
      // Переписанный текст: общее начало — единственное, что точно прозвучало.
      const start = source.startsWith(spoken)
        ? spoken.length
        : rewrittenStart(source, commonPrefixLength(spoken, source))
      if (start >= source.length) return { said: source, chunk: '' }
      const rest = source.slice(start)
      const cut = options.final === true ? rest.length : sentenceCut(rest)
      if (cut <= 0) return { said: source.slice(0, start), chunk: '' }
      return { said: source.slice(0, start + cut), chunk: rest.slice(0, cut) }
    }

    /** One microphone capture with a live level reading and 16 kHz PCM16 output. */
    class Capture {
      constructor() {
        this.stream = undefined
        this.recorder = undefined
        this.context = undefined
        this.analyser = undefined
        this.samples = new Float32Array(512)
        this.chunks = []
        this.disposed = false
      }

      async start() {
        const devices = navigator.mediaDevices
        if (!devices) throw new CaptureError('unavailable')
        if (typeof MediaRecorder === 'undefined') throw new CaptureError('unavailable')
        let stream
        try {
          stream = await devices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false })
        } catch (error) {
          const name = error && error.name
          if (name === 'NotAllowedError' || name === 'SecurityError') throw new CaptureError('permission')
          if (name === 'NotFoundError' || name === 'OverconstrainedError') throw new CaptureError('missing')
          // Прослушивание имени только что отпустило микрофон: Windows отдаёт
          // NotReadableError, если устройство ещё доосвобождается.
          if (name === 'NotReadableError' || name === 'AbortError' || name === 'TrackStartError') throw new CaptureError('busy')
          throw new CaptureError('unavailable')
        }
        if (this.disposed) {
          for (const track of stream.getTracks()) track.stop()
          throw new CaptureError('cancelled')
        }
        this.stream = stream
        this.context = new AudioContext()
        // Политика автовоспроизведения может держать контекст на паузе:
        // без running анализатор отдаёт нули, и кодовое слово не поймать.
        try { await this.context.resume() } catch { /* жест пользователя разбудит позже */ }
        this.analyser = this.context.createAnalyser()
        this.analyser.fftSize = 512
        this.source = this.context.createMediaStreamSource(stream)
        this.source.connect(this.analyser)
        this.recorder = new MediaRecorder(stream)
        this.recorder.ondataavailable = (event) => { if (!this.disposed && event.data.size > 0) this.chunks.push(event.data) }
        this.recorder.start()
      }

      amplitude() {
        if (!this.analyser) return 0
        this.analyser.getFloatTimeDomainData(this.samples)
        let sum = 0
        for (let i = 0; i < this.samples.length; i++) sum += this.samples[i] * this.samples[i]
        return Math.sqrt(sum / this.samples.length)
      }

      /** Разбудить аудиоконтекст после жеста пользователя, если браузер его усыпил. */
      resume() {
        if (!this.context || this.context.state !== 'suspended') return
        try { void this.context.resume() } catch { /* останется на паузе */ }
      }

      async stop() {
        const recorder = this.recorder
        const context = this.context
        if (!recorder || !context || recorder.state !== 'recording') {
          await this.dispose()
          throw new CaptureError('empty')
        }
        try {
          await new Promise((resolve, reject) => {
            recorder.onstop = resolve
            recorder.onerror = () => reject(new CaptureError('empty'))
            recorder.stop()
          })
          for (const track of this.stream.getTracks()) track.stop()
          const blob = new Blob(this.chunks, { type: recorder.mimeType })
          if (blob.size === 0) throw new CaptureError('empty')
          const decoded = await context.decodeAudioData(await blob.arrayBuffer())
          const length = Math.max(1, Math.floor(decoded.duration * 16000))
          const offline = new OfflineAudioContext(1, length, 16000)
          const source = offline.createBufferSource()
          source.buffer = decoded
          source.connect(offline.destination)
          source.start()
          const rendered = await offline.startRendering()
          return { wave: encodeWave(rendered.getChannelData(0)), seconds: decoded.duration }
        } finally {
          await this.dispose()
        }
      }

      async dispose() {
        this.disposed = true
        try { this.detachWake?.() } catch { /* поток уже отключён */ }
        this.detachWake = undefined
        if (this.source) {
          try { this.source.disconnect() } catch { /* уже отключён */ }
          this.source = undefined
        }
        if (this.recorder && this.recorder.state === 'recording') {
          try { this.recorder.stop() } catch { /* already stopped */ }
        }
        if (this.stream) {
          for (const track of this.stream.getTracks()) track.stop()
          this.stream = undefined
        }
        if (this.context && this.context.state !== 'closed') {
          try { await this.context.close() } catch { /* already closed */ }
        }
        this.context = undefined
        this.analyser = undefined
        this.chunks = []
      }
    }

    const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

    function looksCanceled(error) {
      return error instanceof DOMException && error.name === 'AbortError'
    }

    /** Отказ по таймауту (AbortSignal.timeout): это зависший хост, а не отмена. */
    function looksTimedOut(error) {
      return error instanceof DOMException && error.name === 'TimeoutError'
    }

    /** Расстояние Левенштейна: распознавание может переставить или потерять букву. */
    function editDistance(a, b) {
      if (a === b) return 0
      if (a.length === 0 || b.length === 0) return Math.max(a.length, b.length)
      let previous = new Array(b.length + 1)
      let current = new Array(b.length + 1)
      for (let j = 0; j <= b.length; j += 1) previous[j] = j
      for (let i = 1; i <= a.length; i += 1) {
        current[0] = i
        for (let j = 1; j <= b.length; j += 1) {
          const cost = a[i - 1] === b[j - 1] ? 0 : 1
          current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost)
        }
        const swap = previous
        previous = current
        current = swap
      }
      return previous[b.length]
    }

    /** Привести распознанный текст к виду для сравнения: без регистра, пунктуации и «ё». */
    function normalizeSpeech(text) {
      return String(text ?? '')
        .toLowerCase()
        .replace(/ё/g, 'е')
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        // Аканье и иканье: распознавание часто пишет «Олера» вместо «Валера»,
        // «валИрий» вместо «валЕрий». Сводим гласные к одной форме с обеих сторон.
        .replace(/[оа]/g, 'а')
        .replace(/[ыи]/g, 'и')
        .replace(/\s+/g, ' ')
        .trim()
    }

    /**
     * Найти кодовое слово в НАЧАЛЕ фразы.
     * Допускает одну опечатку распознавания в слове длиной от четырёх букв.
     * Возвращает остаток фразы: если он не пуст, это сразу готовая команда.
     */
    function matchWakePhrase(text, words, options = {}) {
      const anywhere = options.anywhere !== false
      const normalized = normalizeSpeech(text)
      if (normalized === '') return { hit: false, rest: '' }
      const tokens = normalized.split(' ')
      const originalTokens = String(text ?? '').trim().split(/\s+/).filter(Boolean)
      const phrases = String(words ?? '')
        .split(',')
        .map((item) => normalizeSpeech(item).split(' ').filter(Boolean))
        .filter((phrase) => phrase.length > 0)
      // Имя ищем в ЛЮБОМ месте фразы, как Алиса: важно только оно, а всё, что
      // сказано после него, считаем командой. Слова до имени игнорируем.
      // В окне продолжения ищем только в начале, иначе имя внутри команды
      // («спроси у Валеры») съело бы половину фразы.
      for (const phrase of phrases) {
        if (phrase.length > tokens.length) continue
        const maxOffset = anywhere ? tokens.length - phrase.length : 1
        for (let offset = 0; offset <= maxOffset; offset += 1) {
          if (!anywhere && offset === 1 && !WAKE_LEAD_FILLERS.has(tokens[0])) continue
          let ok = true
          for (let i = 0; i < phrase.length; i += 1) {
            const allowed = phrase[i].length >= 4 ? 1 : 0
            if (editDistance(tokens[offset + i], phrase[i]) > allowed) { ok = false; break }
          }
          if (!ok) continue
          const cut = offset + phrase.length
          const rest = originalTokens.length >= cut
            ? originalTokens.slice(cut).join(' ')
            : tokens.slice(cut).join(' ')
          return { hit: true, rest }
        }
      }
      return { hit: false, rest: '' }
    }

    /** Вводные слова, которые можно сказать перед именем. */
    const WAKE_LEAD_FILLERS = new Set(['ну', 'э', 'ээ', 'эээ', 'а', 'аа', 'так', 'вот', 'ага', 'угу', 'мм', 'ммм'])

    /**
     * Стоп-слова, и их же хватает на фразу стоп-крана. Набор один на два
     * смысла: «Валера, стоп» после имени гасит чтение и ничего не пишет в чат,
     * а сказанное само по себе («стоп-стоп-стоп», «останови», «стой», «stop»,
     * «cancel», «halt») — команда остановки, когда ассистент занят.
     */
    const STOP_WORDS = new Set([
      'стоп', 'стой', 'остановись', 'останови', 'остановите', 'отмена',
      'отмени', 'отмените', 'хватит', 'замолчи', 'тихо', 'прекрати',
      'stop', 'cancel', 'halt',
    ])

    /**
     * Это команда остановки? «Стоп-стоп-стоп» — та же команда, просто
     * повторённая, поэтому принимается фраза, целиком собранная из стоп-слов.
     * «Останови музыку» сюда не попадает: там есть слово, которого нет в наборе.
     * Слова разбирает `decisionWords` — тот же разбор, что у ответов на
     * подтверждение, чтобы нормализация была одна на весь клиент.
     * @param {string} text
     * @returns {boolean}
     */
    function isStopPhrase(text) {
      const words = decisionWords(text)
      if (words.length === 0) return false
      return words.every((word) => STOP_WORDS.has(word))
    }

    /** Случайная фраза-подсказка, когда имя услышали, а команду — нет. */
    function pickListeningPrompt(strings) {
      const list = Array.isArray(strings?.listeningPrompts) && strings.listeningPrompts.length > 0
        ? strings.listeningPrompts
        : ['Да, я вас слушаю.']
      return list[Math.floor(Math.random() * list.length)]
    }

    /** Слова-заполнители: после имени их не считаем командой. */
    const WAKE_FILLERS = new Set(['э', 'ээ', 'эээ', 'а', 'аа', 'ну', 'ага', 'угу', 'мм', 'ммм', 'вот', 'так'])

    function stripWakeFillers(text) {
      const words = String(text ?? '').trim().split(/\s+/).filter(Boolean)
      while (words.length > 0) {
        const head = words[0].toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
        if (!WAKE_FILLERS.has(head)) break
        words.shift()
      }
      return words.join(' ')
    }

    // Собственный звук плагина (сигналы) попадает в микрофон. Пока он звучит,
    // детекторы речи молчат, иначе плагин реагирует сам на себя.
    let selfSoundUntil = 0
    function markSelfSound(milliseconds) {
      selfSoundUntil = Math.max(selfSoundUntil, Date.now() + milliseconds)
    }

    /** Мягкий сигнал «готов слушать»: звучит, когда открывается окно продолжения. */
    function playReadyChime() {
      markSelfSound(600)
      try {
        const AudioCtor = window.AudioContext || window.webkitAudioContext
        if (!AudioCtor) return
        const context = new AudioCtor()
        const start = context.currentTime
        for (const [frequency, offset] of [[784, 0], [988, 0.14]]) {
          const oscillator = context.createOscillator()
          const gain = context.createGain()
          oscillator.type = 'sine'
          oscillator.frequency.value = frequency
          gain.gain.setValueAtTime(0.0001, start + offset)
          gain.gain.exponentialRampToValueAtTime(0.12, start + offset + 0.02)
          gain.gain.exponentialRampToValueAtTime(0.0001, start + offset + 0.18)
          oscillator.connect(gain).connect(context.destination)
          oscillator.start(start + offset)
          oscillator.stop(start + offset + 0.2)
        }
        setTimeout(() => { void context.close().catch(() => undefined) }, 700)
      } catch { /* звук не критичен */ }
    }

    /** Двухтональный сигнал «услышал имя». */
    function playChime() {
      markSelfSound(700)
      try {
        const AudioCtor = window.AudioContext || window.webkitAudioContext
        if (!AudioCtor) return
        const context = new AudioCtor()
        const start = context.currentTime
        for (const [frequency, offset] of [[988, 0], [1319, 0.16]]) {
          const oscillator = context.createOscillator()
          const gain = context.createGain()
          oscillator.type = 'sine'
          oscillator.frequency.value = frequency
          gain.gain.setValueAtTime(0.0001, start + offset)
          gain.gain.exponentialRampToValueAtTime(0.22, start + offset + 0.02)
          gain.gain.exponentialRampToValueAtTime(0.0001, start + offset + 0.22)
          oscillator.connect(gain).connect(context.destination)
          oscillator.start(start + offset)
          oscillator.stop(start + offset + 0.24)
        }
        setTimeout(() => { void context.close().catch(() => undefined) }, 900)
      } catch { /* звук не критичен для работы */ }
    }

    /** One shared controller serving both composer entries and the settings page. */
    function createController() {
      const store = createStore({
        preferences: loadPreferences(),
        strings: DICT.ru,
        phase: 'idle',
        enabled: false,
        wakeListening: false,
        activeSession: '',
        level: 0,
        transcript: '',
        heardText: '',
        // Подтверждённый текст имени: плашка показывает «Услышал: …».
        wakeText: '',
        // Короткое событие для плашки, которое не должно попадать в строку
        // состояния настроек (например, «не расслышал»).
        hudNote: '',
        // Ожидающие подтверждения — снимок `GET /pending`, общий для плашки и
        // для голосового решения. `approvalNow` — момент, на который плашка
        // считает остаток времени; `approvalNote` — ошибка последнего ответа.
        pendingApprovals: [],
        approvalNow: 0,
        approvalNote: '',
        // Тумблер включён, а прослушивание не держится (см. refreshWakeHealth).
        micStalled: false,
        wakeScore: 0,
        speakIndex: 0,
        speakTotal: 0,
        speakSkipped: 0,
        lastSpokenText: '',
        lastSpokenAt: 0,
        sampleRecording: false,
        sampleSeconds: 0,
        error: '',
        notice: '',
        engine: { asr: false, tts: false, worker: 'stopped', mode: 'auto', checked: false },
      })
      const runtime = {
        capture: undefined,
        captureSession: '',
        generation: 0,
        starting: false,
        pending: undefined,
        envs: new Map(),
        lastSpoken: new Map(),
        running: new Map(),
        vadTimer: undefined,
        turnTimer: undefined,
        watchdogTimer: undefined,
        errorTimer: undefined,
        noticeTimer: undefined,
        hudTimer: undefined,
        // Опрос очереди подтверждений: один запрос за раз, и номер снимка,
        // чтобы опоздавший ответ не перебил свежий.
        pendingInFlight: false,
        pendingSeq: 0,
        approvalNoteTimer: undefined,
        audio: undefined,
        audioCancel: undefined,
        ttsAbort: undefined,
        transcribeAbort: undefined,
        speechCanceled: false,
        // Ранняя озвучка: что уже ушло в синтез, сколько порций текста пришло
        // и когда прозвучала первая фраза (диагностика `st=`).
        spokenPrefix: '',
        // Курсор потока ответа: `{ sessionId, attemptId, after, settled }`.
        // Переживает ход: хост держит запись ответа ещё пять минут, и первый
        // опрос нового хода не должен прочитать её заново.
        streamCursor: { sessionId: '', attemptId: '', after: 0, settled: false },
        earlyDeltas: 0,
        earlyStartedAt: 0,
        earlySpeechAt: 0,
        emptyAttempts: 0,
        foreignSession: '',
        wakeCapture: undefined,
        wakeVadTimer: undefined,
        wakeBusy: false,
        wakeWarmed: false,
        wakeNextAt: 0,
        bargeCapture: undefined,
        bargeTimer: undefined,
        bargeBusy: false,
        wakeFollowUp: false,
        wakeChimed: false,
        // Момент последнего сигнала «услышал имя»: один сигнал на активацию,
        // даже если её подтвердили несколько путей подряд (поток, срез, финал).
        chimeAt: 0,
        wakeFailNotified: false,
        wakeStarts: 0,
        wakeResponses: 0,
        wakeCalls: 0,
        // Задержка ответа хоста на последний кусок имени: сколько звука ещё не
        // проверено детектором и должно быть приклеено к началу записи.
        wakeLagMs: 0,
        // Сколько раз подряд /wake не ответил вовремя (при двух — перезапуск).
        wakeStalls: 0,
        // Момент срабатывания KWS: от него считаются окно проверки и префикс.
        wakeHitAt: 0,
        // Вердикт 'miss' при уже сказанной речи: запись не снимаем, а решаем по
        // её длине — короткий шум тихо отбрасываем, длинное отправляем в чат.
        wakeUnverified: false,
        // Диагностика: сколько непроверенных команд отправлено (unv=) и сколько
        // раз префикс признан подозрительным и не приклеен (preDrop=).
        unvSends: 0,
        preDrops: 0,
        // Сколько звука в идущей записи уже признано речью и когда она началась.
        recVoicedMs: 0,
        recStartedAt: 0,
        // Кольцевой буфер последних 20 секунд: нарезка без остановки микрофона.
        wakeRing: { chunks: [], samples: 0, base: 0 },
        wakeSegs: 0,
        wakeSegSamples: 0,
        wakeSegText: '',
        // Звук, уже сказанный после имени: приклеим его к началу записи.
        prefixPcm: undefined,
        prefixUsed: false,
        wakePeak: 0,
        wakeLastText: '',
        wakeHits: 0,
        wakeFails: 0,
        stuckPhase: '',
        stuckSince: 0,
        // С какого момента микрофон молчит подряд (для честного «не слышу»).
        stalledSince: 0,
        wakeFollowAttempts: 0,
        followUpListen: false,
        voiceTurn: false,
        // Идёт ли ход отдельной сессии «Ассистент» и какой у неё id: по нему
        // стоп-кран гасит именно её, а не простаивающий чат.
        assistantTurn: false,
        assistantSessionId: undefined,
        thinkCapture: undefined,
        thinkTimer: undefined,
        thinkBusy: false,
        // Хост ответил 409: квота на образцы исчерпана, больше не отправляем.
        sampleQuota: false,
      }

      const controller = {
        store,
        lastEnv: undefined,
        setStrings(strings) { store.set({ strings }) },
        setPreferences(patch) {
          const preferences = { ...store.get().preferences, ...patch }
          savePreferences(preferences)
          store.set({ preferences })
          if (patch.mode !== undefined && patch.mode !== 'continuous' && store.get().enabled) {
            void controller.stopAll()
          }
          if (patch.wakeEnabled !== undefined) {
            if (preferences.wakeEnabled) {
              runtime.wakeNextAt = 0
              controller.notice(store.get().strings.wakeArmed)
              void controller.ensureWake()
            } else void controller.stopWake()
          }
          if (patch.bargeIn !== undefined) {
            if (preferences.bargeIn === false) void controller.stopBarge()
            else if (store.get().phase === 'speaking') void controller.startBarge()
          }
          // Динамик рядом с микрофоном: переключение на текст сразу гасит чтение.
          if (patch.output !== undefined && preferences.output === 'text') controller.stopSpeaking()
          // Тумблер микрофона: выключили — освобождаем устройство, включили — снова слушаем имя.
          if (patch.micOn !== undefined) {
            runtime.wakeNextAt = 0
            if (preferences.micOn !== true) {
              void controller.stopAll()
              void controller.stopWake()
            } else {
              void controller.ensureWake()
            }
          }
        },
        /** Клик по капибаре: включить или выключить микрофон. */
        toggleMic() {
          const on = store.get().preferences.micOn === true
          controller.setPreferences({ micOn: !on })
        },
        clearMessages() {
          clearTimeout(runtime.errorTimer)
          clearTimeout(runtime.noticeTimer)
          clearTimeout(runtime.hudTimer)
          store.set({ error: '', notice: '', hudNote: '' })
        },
        fail(message) {
          clearTimeout(runtime.noticeTimer)
          clearTimeout(runtime.errorTimer)
          clearTimeout(runtime.hudTimer)
          store.set({ error: message, notice: '', hudNote: '', phase: 'idle' })
          runtime.errorTimer = setTimeout(() => { store.set({ error: '' }) }, 10000)
        },
        notice(message) {
          clearTimeout(runtime.errorTimer)
          clearTimeout(runtime.noticeTimer)
          clearTimeout(runtime.hudTimer)
          store.set({ notice: message, error: '', hudNote: '' })
          runtime.noticeTimer = setTimeout(() => { store.set({ notice: '' }) }, 8000)
        },
        /**
         * Подтверждённая активация по имени — единственная точка, где звучит
         * сигнал «услышал». Одно и то же имя подтверждают несколько путей
         * (поток KWS, срез буфера, финальный кусок, прерывание чтения), поэтому
         * сигнал дедуплицирован по времени: один «динь» на одну активацию.
         * Ложные срабатывания сюда не доходят — только подтверждённые.
         * @param {string} [text] распознанное имя с командой
         */
        wakeConfirmed(text) {
          const now = Date.now()
          if (now - (runtime.chimeAt ?? 0) >= CHIME_GAP_MS) {
            runtime.chimeAt = now
            playChime()
          }
          store.set({ wakeText: hudSnippet(text) })
          controller.notice(store.get().strings.wakeHeard)
        },
        /**
         * Короткая плашка в shell.overlay: событие, которое не должно попадать
         * в строку состояния настроек. Гаснет сама.
         * @param {string} text
         * @param {number} [milliseconds]
         */
        hudNote(text, milliseconds = 4000) {
          clearTimeout(runtime.hudTimer)
          const value = String(text ?? '')
          store.set({ hudNote: value })
          if (value === '') return
          runtime.hudTimer = setTimeout(() => { store.set({ hudNote: '' }) }, milliseconds)
        },
        /**
         * Кнопка «Стоп» в плашке: прерывает чтение ответа, не выключая микрофон
         * и не снимая ожидание следующей команды.
         */
        stopReading() {
          controller.stopSpeaking()
          if (store.get().phase === 'speaking') store.set({ phase: 'idle', level: 0 })
          controller.notice(store.get().strings.stopped)
        },
        /**
         * Занят ли ассистент прямо сейчас: ждёт ответа на вопрос, выполняет ход
         * или у него работает инструмент. Именно в этом состоянии «стоп» — это
         * стоп-кран, а не слово в чате.
         * @returns {boolean}
         */
        busyNow() {
          if (liveApprovals(store.get()).length > 0) return true
          if (runtime.pending !== undefined) return true
          if (controller.assistantBusy()) return true
          return controller.lastEnv?.running === true
        },
        /**
         * Идёт ли ход отдельной сессии «Ассистент». В этом режиме текущий чат
         * простаивает, поэтому «занят» определяется по ассистентскому ходу.
         * @returns {boolean}
         */
        assistantBusy() {
          return runtime.assistantTurn === true
        },
        /**
         * Сессия, которую должно гасить стоп-краном. Сначала та, где реально
         * идёт ход: ассистентская, затем ожидаемый ответ в чате. Если ход идёт
         * в чате — его id; в покое — текущий чат, сессия идущей записи, затем
         * последняя ассистентская. Пустая строка — идентификатор неизвестен,
         * и тогда хосту его не отправляем.
         * @returns {string}
         */
        currentSessionId() {
          // Ход ассистентской сессии важнее чата: в этом режиме простаивает
          // именно чат, и называть его нельзя — хост погасил бы не тот ход.
          if (controller.assistantBusy()) {
            // id ещё не пришёл (ответ /converse в пути): поле не отправляем,
            // хост сам знает свою ассистентскую сессию.
            return String(runtime.assistantSessionId ?? '')
          }
          const candidates = [
            runtime.pending?.sessionId,
            controller.lastEnv?.sessionId,
            runtime.captureSession,
            store.get().activeSession,
            runtime.assistantSessionId,
          ]
          for (const value of candidates) {
            const id = String(value ?? '')
            if (id !== '') return id
          }
          return ''
        },
        /**
         * Стоп-кран: попросить хост отменить ожидающие подтверждения, погасить
         * запущенные процессы инструментов и прервать ход в названной сессии,
         * затем остановить диалог. Ответ хоста не обязателен: остановка должна
         * случиться даже при сбое сети. Текст плашки честный: «Остановил всё» —
         * только когда хост подтвердил прерывание хода (`interrupted`), иначе
         * «Остановил действия»: ответ в чате продолжается.
         * @param {'voice'|'key'|'ui'} [via] - чем человек остановил
         * @returns {Promise<boolean>}
         */
        async stopCran(via = 'ui') {
          const strings = store.get().strings
          // Хост гасит именно ту сессию, которую назвал клиент; без поля он
          // работает по-старому (своя очередь действий).
          const body = { via }
          const sessionId = controller.currentSessionId()
          if (sessionId !== '') body.sessionId = sessionId
          let interrupted = false
          try {
            const response = await apiFetch(STOP_ROUTE, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
              signal: AbortSignal.timeout(8000),
            })
            if (response.ok) {
              const value = await response.json().catch(() => undefined)
              interrupted = value?.interrupted === true
            }
          } catch { /* остановка важнее отчёта о ней */ }
          try { await controller.stopAll() } catch { /* уже остановлено */ }
          // Очередь больше не ждёт ответа: показывать отменённый вопрос нельзя.
          store.set({ pendingApprovals: [], approvalNote: '' })
          controller.hudNote(interrupted ? strings.stopCran : strings.stopCranActions, 3000)
          return true
        },
        async refreshEngine() {
          try {
            const response = await apiFetch(`${BASE}/status`, { signal: AbortSignal.timeout(8000) })
            if (!response.ok) throw new Error(String(response.status))
            const value = await response.json()
            store.set({ engine: { ...value, checked: true } })
          } catch {
            store.set({ engine: { asr: false, tts: false, worker: 'stopped', mode: 'auto', checked: true } })
          }
        },
        /**
         * Опросить очередь ожидающих подтверждений. Скрытая вкладка не
         * опрашивается: вопрос всё равно никто не читает, а при возврате
         * список обновляет обработчик видимости. Ответы устаревших запросов
         * отбрасываются по номеру снимка.
         * @returns {Promise<void>}
         */
        async refreshPending() {
          if (isHidden()) return
          if (runtime.pendingInFlight) return
          runtime.pendingInFlight = true
          const seq = ++runtime.pendingSeq
          try {
            const response = await apiFetch(PENDING_ROUTE, { signal: AbortSignal.timeout(8000) })
            if (!response.ok) return
            const value = await response.json()
            if (seq !== runtime.pendingSeq) return
            store.set({
              pendingApprovals: Array.isArray(value?.actions) ? value.actions : [],
              approvalNow: Date.now(),
            })
          } catch {
            // Очередь — вспомогательная: молчим, следующий тик повторит.
          } finally {
            runtime.pendingInFlight = false
          }
        },
        /** Короткий итог решения в плашке: «Разрешено», «Запрещено», «Больше не спрошу». */
        approvalSummary(result) {
          const strings = store.get().strings
          if (result?.remember === true) { controller.hudNote(strings.remembered); return }
          controller.hudNote(result?.approved === true ? strings.approved : strings.denied)
        },
        /**
         * Ошибку ответа показываем в самой плашке: она приоритетнее общей
         * строки ошибок, и без этого нажатие «молча» ничего бы не делало.
         * @param {string} message
         */
        approvalFailed(message) {
          clearTimeout(runtime.approvalNoteTimer)
          store.set({ approvalNote: String(message ?? '') })
          runtime.approvalNoteTimer = setTimeout(() => { store.set({ approvalNote: '' }) }, 6000)
        },
        /**
         * Прямое решение из плашки: кнопки «Разрешить», «Запретить»,
         * «Всегда разрешать». После ответа очередь перечитывается сразу, чтобы
         * плашка показала следующее действие, а не решённое.
         * @param {{ id: number, nonce?: string }} action ожидающее действие
         * @param {{ approved: boolean, remember?: boolean, code?: string }} answer
         * @returns {Promise<boolean>} true — хост принял решение
         */
        async decideApproval(action, answer) {
          if (!action || action.id === undefined) return false
          const strings = store.get().strings
          const approved = answer?.approved === true
          const remember = answer?.remember === true
          const body = { id: action.id, approved, remember, via: 'click' }
          // Тир `high` подтверждается кодом из плашки: кнопка отправляет ровно
          // тот код, который человек видит перед собой.
          const code = typeof answer?.code === 'string' ? answer.code : action.code
          if (typeof code === 'string' && code !== '') body.code = code
          // `nonce` привязывает ответ к показанному вопросу. Старый хост его не
          // присылает — тогда поля просто нет, и запрос остаётся прежним.
          if (typeof action.nonce === 'string' && action.nonce !== '') body.nonce = action.nonce
          try {
            const response = await apiFetch(DECISION_ROUTE, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
              signal: AbortSignal.timeout(8000),
            })
            // 409 — вопрос на экране уже не тот, что в очереди (истёк срок или
            // хост показал другое действие). Перечитываем список, чтобы плашка
            // не висела с вопросом, на который нельзя ответить.
            if (response.status === 409) {
              // Тот же 409 значит и «нужен код»: хост не принял «да» без него.
              // Это не устаревший вопрос — очередь перечитывать незачем.
              const value = await response.json().catch(() => ({}))
              if (value?.error === 'code required') {
                controller.approvalFailed(strings.codeRequired)
                return false
              }
              controller.approvalFailed(strings.staleApproval)
              await controller.refreshPending()
              return false
            }
            if (!response.ok) throw new Error(String(response.status))
            store.set({ approvalNote: '' })
            await controller.refreshPending()
            controller.approvalSummary({ approved, remember })
            return true
          } catch (error) {
            controller.approvalFailed(errorText(error, strings))
            return false
          }
        },
        /**
         * Голосовой ответ на подтверждение. Фразу разбирает хост; клиент
         * проверяет её локально (иначе «да» ушло бы в чат) и прикладывает
         * `nonce` названного действия, а без номера — первого ожидающего.
         * @param {string} text распознанная фраза
         * @returns {Promise<boolean>} true — фраза была ответом, а не командой
         */
        async answerByVoice(text) {
          const live = liveApprovals(store.get())
          if (live.length === 0) return false
          if (!looksLikeDecision(text)) return false
          const number = decisionTargetNumber(text)
          const target = number !== undefined ? (live[number - 1] ?? live[0]) : live[0]
          // Код тира `high`: четыре цифры из фразы («да, 4821»). Без кода «да»
          // не отправляется вовсе — лучше переспросить, чем показать ошибку
          // хоста, который всё равно откажет.
          const code = decisionCodeIn(text)
          if (target?.requiresCode === true && code === '') {
            controller.approvalFailed(store.get().strings.codeRequired)
            return true
          }
          const body = { text, via: 'voice' }
          if (code !== '') body.code = code
          if (target && typeof target.nonce === 'string' && target.nonce !== '') body.nonce = target.nonce
          const strings = store.get().strings
          try {
            const response = await apiFetch(DECISION_ROUTE, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
              signal: AbortSignal.timeout(8000),
            })
            if (response.status === 409) {
              controller.approvalFailed(strings.staleApproval)
              await controller.refreshPending()
            } else if (!response.ok) throw new Error(String(response.status))
            const value = await response.json().catch(() => ({}))
            const applied = Array.isArray(value?.applied) ? value.applied : []
            store.set({ approvalNote: '' })
            await controller.refreshPending()
            if (applied.length > 0) {
              const last = applied[applied.length - 1]
              controller.approvalSummary({ approved: last?.status !== 'denied' })
            }
          } catch (error) {
            controller.approvalFailed(errorText(error, strings))
          }
          // Команда была ответом: в чат она не уходит ни при ошибке, ни при
          // непонятой хосту фразе. Возвращаемся в покой и снова слушаем имя.
          runtime.followUpListen = false
          runtime.wakeFollowAttempts = 0
          runtime.wakeNextAt = Date.now() + 400
          store.set({ phase: 'idle', level: 0 })
          return true
        },
        observe(env) {
          if (!env || !env.sessionId) return
          const previous = runtime.running.get(env.sessionId)
          runtime.running.set(env.sessionId, env.running)
          runtime.envs.set(env.sessionId, env)
          controller.lastEnv = env
          if (env.running === true && previous !== true && !runtime.pending) {
            runtime.foreignSession = env.sessionId
            controller.stopSpeaking()
            void controller.stopWake()
            if (runtime.captureSession === env.sessionId && store.get().phase === 'listening') void controller.cancelListening()
          }
          if (env.running === true && runtime.pending && runtime.pending.sessionId === env.sessionId) {
            runtime.pending.sawRunning = true
          }
          if (previous === true && env.running === false) {
            if (runtime.pending && runtime.pending.sessionId === env.sessionId) {
              void controller.finishTurn(env)
              return
            }
            if (runtime.foreignSession === env.sessionId) {
              runtime.foreignSession = ''
              // Ответ на «чужой» ход (например, отправленный голосовой активацией
              // «Валера») тоже озвучиваем, если выбран голосовой ответ.
              if (!runtime.pending && store.get().preferences.output === 'voice' && store.get().preferences.autoSpeakForeign !== false) {
                void controller.speakForeign(env.sessionId)
              }
              if (store.get().enabled && store.get().preferences.mode === 'continuous' && store.get().activeSession === env.sessionId) {
                setTimeout(() => {
                  const latest = runtime.envs.get(env.sessionId)
                  if (store.get().enabled && latest && !latest.running && store.get().phase === 'idle') void controller.startRecording(latest)
                }, 400)
              }
            }
          }
        },
        /**
         * Можно ли сейчас держать микрофон открытым ради кодового слова:
         * диалог выключен, ассистент не говорит и не думает, микрофон свободен.
         */
        wakeAllowed() {
          const state = store.get()
          if (!state.preferences.wakeEnabled) return false
          // Тумблер на морде капибары: выключили — микрофон не открываем вообще.
          if (state.preferences.micOn !== true) return false
          if (state.enabled) return false
          // Фаза может рассинхронизироваться (застряла на «transcribing» и т.п.),
          // поэтому смотрим на реальные ресурсы, а не на ярлык фазы: если запись
          // не идёт и ответ не ждётся, слушать имя можно всегда.
          if (runtime.capture || runtime.wakeCapture || runtime.wakeBusy) return false
          if (runtime.pending) return false
          if (runtime.audio || runtime.ttsAbort) return false
          // Ход ассистента не мешает слушать имя: микрофон работает всегда,
          // пока включён тумблер. Раньше занятая сессия глушила активацию.
          return true
        },
        /** Передать жест пользователя аудиоконтексту прослушивания. */
        resumeAudio() {
          runtime.wakeCapture?.resume()
        },
        /** Идемпотентно запустить прослушивание кодового слова. */
        async ensureWake() {
          // Захват мог умереть (перезагрузка контекста, ошибка устройства), но
          // остаться в поле: иначе прослушивание «включено», а микрофон глухой.
          const stale = runtime.wakeCapture
          if (stale && (!stale.context || !stale.context.state || stale.context.state === 'closed')) {
            runtime.wakeCapture = undefined
            try { await stale.dispose() } catch { /* уже закрыт */ }
          }
          // Тот же самолечащийся подход для слушателя «пока думаю».
          const staleThink = runtime.thinkCapture
          if (staleThink && (!staleThink.context || !staleThink.context.state || staleThink.context.state === 'closed')) {
            runtime.thinkCapture = undefined
            try { await staleThink.dispose() } catch { /* уже закрыт */ }
          }
          if (runtime.wakeCapture || runtime.wakeBusy) return
          // Состояние могло рассинхронизироваться: флаг «слушаю» без потока.
          if (!runtime.wakeCapture && store.get().wakeListening) store.set({ wakeListening: false })
          if (Date.now() < runtime.wakeNextAt) return
          if (!controller.wakeAllowed()) return
          runtime.wakeNextAt = Date.now() + 600
          await controller.startWakeCapture()
        },
        async startWakeCapture() {
          // Сессия не обязательна: микрофон слушает имя постоянно, а env
          // понадобится только чтобы отправить распознанную команду.
          const env = controller.lastEnv
          if (!runtime.wakeWarmed) {
            runtime.wakeWarmed = true
            // Готовим только распознавание: озвучка загрузится при первом ответе.
            void apiFetch(`${BASE}/warm`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ language: store.get().preferences.language, tts: false }),
              signal: AbortSignal.timeout(3000),
            }).catch(() => undefined)
          }
          const capture = new Capture()
          runtime.wakeCapture = capture
          // Новый захват — новый буфер: старые отсчёты не должны смешиваться.
          runtime.wakeRing = { chunks: [], samples: 0, base: 0 }
          try {
            await capture.start()
          } catch (error) {
            if (runtime.wakeCapture === capture) runtime.wakeCapture = undefined
            await capture.dispose()
            // Небольшая пауза и снова: постоянно открытый микрофон важнее.
            runtime.wakeNextAt = Date.now() + 1500
            runtime.wakeFails += 1
            runtime.lastCaptureError = String(error && error.message ? error.message : error).slice(0, 48)
            // Один раз объясняем, почему молчит, а не повторяем бесконечно.
            const recentlyWorked = Date.now() - (runtime.lastCaptureOkAt ?? 0) < 10000
            if (!runtime.wakeFailNotified && runtime.wakeFails >= 3 && !recentlyWorked) {
              runtime.wakeFailNotified = true
              const strings = store.get().strings
              const message = error instanceof CaptureError && error.message === 'permission' ? strings.micDenied
                : error instanceof CaptureError && error.message === 'missing' ? strings.micMissing
                  : error instanceof CaptureError && error.message === 'busy' ? strings.micBusy
                    : strings.micFailed
              controller.fail(message)
            }
            return
          }
          runtime.wakeFailNotified = false
          runtime.lastCaptureOkAt = Date.now()
          runtime.wakeStarts += 1
          if (runtime.wakeCapture !== capture) { await capture.dispose(); return }
          const captureStartedAt = Date.now()
          runtime.wakeStartedAt = captureStartedAt
          // Новый цикл прослушивания: прошлое «Услышал: …» больше не актуально.
          store.set({ wakeListening: true, wakeText: '' })
          runtime.wakeChimed = false
          runtime.wakeConfirm = 0
          runtime.wakeHost = undefined
          capture.detachWake = controller.startWakeStreaming(capture)
          // Если дорожка микрофона оборвалась, сразу переоткрываем поток,
          // иначе прослушивание остаётся «включённым», но глухим навсегда.
          try {
            for (const track of capture.stream?.getAudioTracks?.() ?? []) {
              track.addEventListener('ended', () => { void controller.stopWake(true) })
            }
          } catch { /* не критично */ }
          const threshold = THRESHOLDS[store.get().preferences.sensitivity] ?? THRESHOLDS.normal
          // Пауза после имени: сигнал всё равно звучит сразу (по частичному
          // тексту), а окно ждёт 0,9 с — короткая пауза перед командой не
          // обрывает фразу, и «Валера, …» уходит одним куском.
          const silenceMs = 900
          let heard = false
          let speechStarted = 0
          let lastVoice = Date.now()
          let windowStart = Date.now()
          let lastPublish = 0
          let stillTicks = 0
          clearInterval(runtime.wakeVadTimer)
          runtime.wakeVadTimer = setInterval(() => {
            if (runtime.wakeCapture !== capture) { clearInterval(runtime.wakeVadTimer); return }
            const state = store.get()
            // Останавливаемся только по реальным причинам: диалог выключен,
            // микрофон занят записью или ассистент читает ответ. Фаза может
            // застрять, и тогда прослушивание имени больше не включится.
            if (!state.preferences.wakeEnabled || state.preferences.micOn !== true || state.enabled || runtime.capture || runtime.audio) {
              void controller.stopWake()
              return
            }
            const now = Date.now()
            if (now < selfSoundUntil) { heard = false; lastVoice = now; return }
            capture.resume()
            const level = capture.amplitude()
            // Мёртвый поток отдаёт ровно нули: переоткрываем микрофон.
            if (level < 1e-6) {
              stillTicks += 1
              if (stillTicks > 40) { void controller.stopWake(true); return }
            } else {
              stillTicks = 0
            }
            // Уровень нужен кнопке микрофона: она подсвечивается, пока слушаем имя.
            if (now - lastPublish > 110) {
              lastPublish = now
              store.set({ level: Math.min(1, level * 6) })
            }
            if (!heard && now - windowStart > 15000) windowStart = now
            // Решает VAD в хосте (Silero), но только когда он уже услышал речь:
            // до этого работает локальный уровень, иначе на фоновом шуме VAD
            // молчит и имя перестаёт срабатывать вовсе.
            const host = runtime.wakeHost
            const hostFresh = host && now - host.at < 900
            // Срабатываем, если речь увидел VAD ИЛИ локальный уровень: тихое
            // «Валера» VAD иногда не различает, и окно не закрывалось.
            const voiced = (hostFresh && host.speech) || level >= threshold
            if (voiced) {
              if (!heard) speechStarted = now
              heard = true
              lastVoice = now
            }
            const silenceFor = hostFresh && heard ? host.silenceMs : now - lastVoice
            // Фразу разбираем из буфера, а микрофон не закрываем: если имени
            // нет, прослушивание продолжается тем же потоком.
            if (heard && silenceFor >= silenceMs && now - speechStarted >= 250) {
              heard = false
              void controller.wakeSegment({
                startMs: Math.max(0, speechStarted - 400 - captureStartedAt),
                endMs: Math.max(0, lastVoice + 700 - captureStartedAt),
              })
              return
            }
            if (heard && now - speechStarted > 12000) {
              heard = false
              void controller.wakeSegment({
                startMs: Math.max(0, speechStarted - 400 - captureStartedAt),
                endMs: Math.max(0, lastVoice + 700 - captureStartedAt),
              })
            }
          }, 80)
        },
        /**
         * Поток кодового слова: частичный текст приходит прямо во время речи,
         * поэтому сигнал звучит почти сразу после имени, а не после паузы 0,4 с.
         */
        startWakeStreaming(capture, prefix = 'wake', onUpdate) {
          const context = capture.context
          const source = capture.source
          if (!context || !source || typeof context.createScriptProcessor !== 'function') return () => undefined
          const key = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
          const ratio = context.sampleRate / 16000
          const processor = context.createScriptProcessor(4096, 1, 1)
          let disposed = false
          let inFlight = false
          let pending = []
          // Один сбой — ещё не повод мигать микрофоном; два подряд — переоткрываем
          // прослушивание имени, иначе поток остаётся «включённым», но глухим.
          const noteStall = () => {
            runtime.wakeStalls += 1
            if (runtime.wakeStalls < 2) return
            runtime.wakeStalls = 0
            if (disposed) return
            void controller.stopWake(true)
            setTimeout(() => { void controller.ensureWake() }, 600)
          }
          // Кадры копятся в очередь и уходят слитно: звук не теряется, поэтому
          // кольцевой буфер идёт вровень с реальным временем.
          const flush = () => {
            if (disposed || inFlight || pending.length === 0) return
            const parts = pending
            pending = []
            let total = 0
            for (const part of parts) total += part.length
            let body = parts[0]
            if (parts.length > 1) {
              body = new Int16Array(total)
              let at = 0
              for (const part of parts) { body.set(part, at); at += part.length }
            }
            inFlight = true
            const sentAt = Date.now()
            try {
              // Таймаут обязателен: без него зависший хост оставлял inFlight
              // навсегда — прослушивание «включено», а детектор глухой.
              apiFetch(`${BASE}/wake`, {
                method: 'POST',
                headers: { 'content-type': 'application/octet-stream', 'x-wake-key': key },
                body: body.buffer,
                signal: AbortSignal.timeout(WAKE_TIMEOUT_MS),
              }).then((response) => (response.ok ? response.json() : undefined))
                .then((value) => {
                  if (disposed) return
                  // Ответ пришёл — серия зависаний прервана.
                  runtime.wakeStalls = 0
                  // Задержку ответа помним: именно столько речи сказано после
                  // того куска, который хост сейчас разбирал.
                  if (prefix === 'wake') runtime.wakeLagMs = Date.now() - sentAt
                  if (!value) return
                  runtime.wakeResponses += 1
                  const update = {
                    text: typeof value.text === 'string' ? value.text : '',
                    speech: value.speech === true,
                    silenceMs: Number(value.silenceMs) || 0,
                    spoken: value.spoken === true,
                    score: Number.isFinite(Number(value.score)) ? Number(value.score) : undefined,
                    level: runtime.wakeChunkLevel ?? 0,
                    at: Date.now(),
                  }
                  if (update.text !== runtime.wakeLastText) {
                    runtime.wakeLastText = update.text
                    store.set({ heardText: update.text })
                  }
                  if (typeof onUpdate === 'function') { onUpdate(update); return }
                  runtime.wakeHost = update
                  // Своя KWS-модель: хост отдаёт вероятность имени на последних 1,5 с.
                  // Порог поднят до 0,9, а пограничные срабатывания требуют
                  // подтверждения вторым окном: одиночный «похожий» кусок
                  // фоновой речи больше не открывает запись.
                  // Порог 0,9: рабочая модель даёт на голос пользователя ~0,99,
                  // запас есть, а фоновые похожие звуки ниже 0,9 почти не доходят.
                  const trigger = Math.max(0.9, Number(value.kws) > 0 ? Number(value.kws) : 0.9)
                  if (typeof value.score === 'number') store.set({ wakeScore: value.score })
                  if (typeof value.score === 'number' && value.score >= trigger && !runtime.wakeChimed) {
                    // Уровень звука должен быть речевым: модель иногда даёт 0,99
                    // на тишине и шорохе, и это открывало запись в пустой комнате.
                    const chunkLevel = Number(update.level)
                    if (Number.isFinite(chunkLevel) && chunkLevel > 0 && chunkLevel < 0.008) {
                      runtime.wakeQuietRejects = (runtime.wakeQuietRejects ?? 0) + 1
                      return
                    }
                    const now = Date.now()
                    const strong = value.score >= trigger + 0.06
                    const previous = runtime.wakeConfirm ?? 0
                    if (strong || (previous > 0 && now - previous >= 350 && now - previous <= 2000)) {
                      runtime.wakeConfirm = 0
                      runtime.wakeChimed = true
                      // Отсчёт окна проверки и префикса — от срабатывания модели.
                      runtime.wakeHitAt = now
                      runtime.wakeHits += 1
                      runtime.wakeHitSource = 'kws'
                      runtime.wakeHitScore = value.score
                      void controller.wakeActivate()
                    } else if (previous === 0) {
                      // Первое окно выше порога — ждём подтверждения, но не долго.
                      runtime.wakeConfirm = now
                      setTimeout(() => { if (runtime.wakeConfirm === now) runtime.wakeConfirm = 0 }, 2000)
                    }
                  } else if (typeof value.score === 'number' && value.score < trigger * 0.9) {
                    runtime.wakeConfirm = 0
                  }
                  if (update.text !== '') controller.wakePartial(update.text)
                })
                .catch((error) => {
                  // Таймаут отправит inFlight в finally, но поток к этому моменту
                  // уже глухой. Два подряд — переоткрываем прослушивание имени.
                  if (prefix !== 'wake' || !looksTimedOut(error)) return
                  noteStall()
                })
                .finally(() => { inFlight = false; if (pending.length > 0) flush() })
            } catch (error) {
              // apiFetch бросил синхронно (нет AbortSignal.timeout, отвалился
              // fetch): без сброса inFlight поток оставался «включённым», но
              // глухим до конца сессии. Считаем это тем же зависанием.
              inFlight = false
              if (prefix === 'wake') noteStall()
            }
          }
          processor.onaudioprocess = (event) => {
            if (disposed) return
            // Отправляем ВСЁ, включая тишину: VAD должен видеть конец речи,
            // иначе он залипает в состоянии «говорит» и окно не закрывается.
            const input = event.inputBuffer.getChannelData(0)
            runtime.wakeCalls += 1
            let peak = 0
            for (let k = 0; k < input.length; k += 8) peak = Math.max(peak, Math.abs(input[k]))
            runtime.wakePeak = peak
            const count = Math.max(1, Math.floor(input.length / ratio))
            // Микрофоны бывают тихими: подтягиваем уровень, иначе VAD и
            // распознавание слышат шорох вместо речи. Цель — 0,22 по пику
            // (раньше 0,15): пользователю приходилось говорить слишком громко.
            const gain = peak > 1e-4 && peak < 0.22 ? Math.min(5, 0.22 / peak) : 1
            const pcm = new Int16Array(count)
            for (let index = 0; index < count; index += 1) {
              const from = Math.floor(index * ratio)
              const to = Math.min(input.length, Math.floor((index + 1) * ratio))
              let sum = 0
              for (let i = from; i < to; i += 1) sum += input[i]
              const value = to > from ? sum / (to - from) : 0
              pcm[index] = Math.max(-1, Math.min(1, value * gain)) * 32767
            }
            // Копим последние 20 секунд: когда VAD решит, что фраза кончилась,
            // нарежем кусок из буфера, не закрывая микрофон.
            if (prefix === 'wake') {
              const ring = runtime.wakeRing
              ring.chunks.push(pcm)
              ring.samples += pcm.length
              const limit = 16000 * 20
              while (ring.samples > limit && ring.chunks.length > 1) {
                const dropped = ring.chunks.shift()
                ring.samples -= dropped.length
                ring.base += dropped.length
              }
            }
            let sumSquares = 0
            for (let index = 0; index < pcm.length; index += 1) sumSquares += pcm[index] * pcm[index]
            runtime.wakeChunkLevel = Math.sqrt(sumSquares / Math.max(1, pcm.length)) / 32767
            pending.push(pcm)
            // Пока хост не ответил, очередь не должна расти без границы:
            // при зависшем запросе это память до конца сессии. Старые кадры
            // выбрасываем — свежий звук важнее для детектора.
            if (pending.length > WAKE_PENDING_LIMIT) pending.shift()
            flush()
          }
          // Полосовой фильтр отключён: после его появления поток микрофона
          // перестал доходить до детектора (hit=0, brg best=0). Вернём, когда
          // проверим, что он не глушит захват.
          source.connect(processor)
          processor.connect(context.destination)
          return () => {
            disposed = true
            try { processor.disconnect() } catch { /* уже отключён */ }
            try { source.disconnect(processor) } catch { /* уже отключён */ }
          }
        },

        /**
         * Частичный текст из потока: услышали имя — сразу открываем запись,
         * не дожидаясь конца фразы. Шум и тишину отсеивает уже запись.
         */
        wakePartial(text) {
          const state = store.get()
          if (!state.wakeListening || runtime.wakeChimed) return
          const match = matchWakePhrase(text, state.preferences.wakeWords)
          if (!match.hit) return
          if (isStopPhrase(stripWakeFillers(match.rest))) return
          runtime.wakeChimed = true
          runtime.wakeHitAt = Date.now()
          runtime.wakeHits += 1
          void controller.wakeActivate()
        },

        /**
         * Звучала ли в идущей записи речь. Нужно для вердикта 'miss': он
         * приходит через 150 мс…4 с после активации — ровно тогда, когда
         * человек уже договорил, и снимать запись вслепую нельзя.
         * @returns {boolean}
         */
        recordingHasSpeech() {
          const capture = runtime.capture
          if (!capture) return false
          if (runtime.recHost?.speech === true) return true
          const threshold = THRESHOLDS[store.get().preferences.sensitivity] ?? THRESHOLDS.normal
          const level = capture.amplitude()
          if (Number.isFinite(level) && level >= threshold) return true
          // Хост мог ещё не ответить: смотрим на накопленную речь в записи.
          const elapsed = Date.now() - (runtime.recStartedAt || Date.now())
          return elapsed > 1200 && (runtime.recVoicedMs ?? 0) > 500
        },

        /**
         * Имя услышано — переключаемся с прослушивания на запись команды.
         * Запись открывается сразу, а проверка распознаванием идёт параллельно:
         * раньше её ждали, и всё сказанное после имени (150 мс…4 с, в режиме cli —
         * секунды) пропадало — запись стартовала после ответа /transcribe.
         */
        async wakeActivate() {
          if (runtime.wakeBusy) return
          if (runtime.capture) return
          const target = controller.lastEnv
          if (!target) return
          runtime.wakeBusy = true
          try {
            runtime.wakeFollowUp = true
            runtime.wakeFollowAttempts = 0
            // Хвост кольцевого буфера — единственный звук, которого в записи
            // уже не будет: он прозвучал, пока хост разбирал последний кусок
            // имени. Границы считаем от срабатывания модели (wakeHitAt):
            // задержка ответа (wakeLagMs) — это уже сказанная речь, а 300 мс
            // после попадания — то, что успело прозвучать до старта записи.
            const startedAt = runtime.wakeStartedAt || Date.now()
            const hitElapsed = Math.max(0, (runtime.wakeHitAt || Date.now()) - startedAt)
            const prefixStartMs = Math.max(0, hitElapsed - (runtime.wakeLagMs ?? 0))
            // Срез держим локально: startRecording открывает запись с чистого
            // листа и стирает префикс от предыдущей команды.
            const prefix = controller.wakeSegmentWave({
              startMs: prefixStartMs,
              endMs: hitElapsed + WAKE_PREFIX_TAIL_MS,
            })
            // Проверку запускаем до stopWake: срез буфера делается синхронно,
            // а сам запрос к хосту идёт уже параллельно с записью. Любое
            // попадание проверяем распознаванием: модель принимает имя от
            // любого голоса, и фоновые «вроде имени» дают высокий score.
            const verification = controller.verifyWakeAudio()
            await controller.stopWake()
            // Даём Windows отпустить устройство: без паузы запись падала
            // с «микрофон занят», и вызов терялся целиком.
            await delay(150)
            // quiet: ошибку микрофона покажем только если запись не встала вовсе.
            await controller.startRecording(target, { quiet: true }).catch(() => undefined)
            if (!runtime.capture) {
              await delay(350)
              await controller.startRecording(target, { quiet: true }).catch(() => undefined)
            }
            // Запись не встала — возвращаемся к прослушиванию имени, а не молчим.
            if (!runtime.capture) {
              runtime.wakeNextAt = Date.now() + 200
              // Флаги продолжения ставит только вставшая запись: иначе пустой
              // ход озвучил бы «да, я слушаю» и снова открыл микрофон.
              runtime.wakeFollowUp = false
              runtime.wakeFollowAttempts = 0
              return
            }
            // Запись идёт — возвращаем префикс в состояние: его допишет finish,
            // а вырезание ведущего имени уберёт слова, сказанные до него.
            runtime.prefixPcm = prefix
            runtime.prefixUsed = false
            // Пока шла запись, команда могла уже закончиться и уйти в работу:
            // тогда снимать нечего — лишний текст лучше потерянной команды.
            const recordingGeneration = runtime.generation
            const verdict = await verification
            // Положительный образец для KWS пишем только при подтверждённом
            // попадании: ложное срабатывание на чужую речь иначе попадает в
            // обучающий набор и портит модель.
            if (verdict === 'hit') controller.collectSample(prefix, true)
            const stillRecording = runtime.capture !== undefined && runtime.generation === recordingGeneration
            if (verdict === 'miss' && stillRecording) {
              // Имени в проверочном окне не нашлось. Если человек уже говорит —
              // это может быть искажённое имя («Валерий», «Валерия»), и снимать
              // запись нельзя: потерянная команда хуже лишней. Решит finishCapture
              // по длине записи. Тишина — доказательство чужой речи, её снимаем.
              runtime.wakeAsrRejects = (runtime.wakeAsrRejects ?? 0) + 1
              if (controller.recordingHasSpeech()) {
                runtime.wakeUnverified = true
                runtime.wakeFollowUp = false
                runtime.wakeFollowAttempts = 0
                return
              }
              runtime.wakeChimed = false
              runtime.wakeHits = Math.max(0, runtime.wakeHits - 1)
              runtime.wakeFollowUp = false
              runtime.wakeFollowAttempts = 0
              await controller.cancelListening()
              // Человеку сказали не то, что услышали: плашка объясняет, почему
              // запись не началась, и не трогает строку состояния настроек.
              controller.hudNote(store.get().strings.hudMissed)
              runtime.wakeNextAt = Date.now() + 300
              return
            }
            // Имя подтверждено распознаванием: звуковой сигнал, «Услышал: …» и
            // подпись фазы в плашке. Поток мог подтвердить его раньше — сигнал
            // дедуплицирован по времени (CHIME_GAP_MS).
            controller.wakeConfirmed(runtime.wakeVerifyText ?? runtime.wakeSegText ?? '')
          } finally {
            runtime.wakeBusy = false
            // Прослушивание возвращаем уже без флага занятости: с ним ensureWake
            // молчит, и микрофон остался бы закрытым до следующего клика.
            if (!runtime.capture) void controller.ensureWake()
          }
        },

        /** Закрыть микрофон активации перед записью, озвучкой или выключением. */
        async stopWake(restart = false) {
          clearInterval(runtime.wakeVadTimer)
          runtime.wakeVadTimer = undefined
          const capture = runtime.wakeCapture
          runtime.wakeCapture = undefined
          if (store.get().wakeListening) store.set({ wakeListening: false, level: 0 })
          if (capture) await capture.dispose()
          runtime.wakeNextAt = Date.now() + (restart ? 400 : 0)
        },
        /** Разобрать короткий фрагмент: если это кодовое слово — запустить диалог. */
        /**
         * Образец для обучения KWS: положительный — имя услышано, отрицательный —
         * речь без имени. Пишется только при включённом сборе в настройках.
         */
        collectSample(samples, hit) {
          if (store.get().preferences.collectSamples !== true) return
          // Квота кончилась (хост ответил 409) — молча перестаём слать образцы.
          if (runtime.sampleQuota) return
          if (!samples || samples.length < 16000 * 0.4) return
          const now = Date.now()
          if (now - (runtime.sampleAt ?? 0) < 1500) return
          runtime.sampleAt = now
          runtime.samplePosts = (runtime.samplePosts ?? 0) + 1
          try {
            void apiFetch(`${BASE}/sample`, {
              method: 'POST',
              headers: { 'content-type': 'audio/wav', 'x-sample-label': hit ? 'pos' : 'neg', 'x-sample-consent': '1' },
              body: samples instanceof Uint8Array ? samples : encodePcm16Wave(samples),
            }).then((response) => {
              if (response.status === 409) runtime.sampleQuota = true
            }).catch(() => undefined)
          } catch { /* сбор образцов не должен мешать активации */ }
        },
        /** Кнопка «Запись голоса»: пишем PCM, пока не нажмут ещё раз. */
        async startVoiceRecord() {
          if (runtime.voiceRecord) return
          const strings = store.get().strings
          await controller.stopWake()
          const capture = new Capture()
          try {
            await capture.start()
          } catch {
            await capture.dispose()
            controller.fail(strings.micBusy)
            void controller.ensureWake()
            return
          }
          const context = capture.context
          const source = capture.source
          const ratio = context.sampleRate / 16000
          const processor = context.createScriptProcessor(4096, 1, 1)
          const chunks = []
          processor.onaudioprocess = (event) => {
            const input = event.inputBuffer.getChannelData(0)
            const count = Math.max(1, Math.floor(input.length / ratio))
            const pcm = new Int16Array(count)
            for (let index = 0; index < count; index += 1) {
              const from = Math.floor(index * ratio)
              const to = Math.min(input.length, Math.floor((index + 1) * ratio))
              let sum = 0
              for (let k = from; k < to; k += 1) sum += input[k]
              const value = to > from ? sum / (to - from) : 0
              pcm[index] = Math.max(-1, Math.min(1, value)) * 32767
            }
            if (chunks.length < 16000 * 60 / 1365) chunks.push(pcm)
          }
          source.connect(processor)
          processor.connect(context.destination)
          runtime.voiceRecord = { capture, processor, chunks, startedAt: Date.now() }
          store.set({ sampleRecording: true, sampleSeconds: 0 })
          clearInterval(runtime.sampleTimer)
          runtime.sampleTimer = setInterval(() => {
            const record = runtime.voiceRecord
            if (!record) return
            store.set({ sampleSeconds: Math.floor((Date.now() - record.startedAt) / 1000) })
          }, 500)
          controller.notice(strings.samplesStart)
        },

        async stopVoiceRecord() {
          const record = runtime.voiceRecord
          if (!record) return
          runtime.voiceRecord = undefined
          clearInterval(runtime.sampleTimer)
          runtime.sampleTimer = undefined
          store.set({ sampleRecording: false, sampleSeconds: 0 })
          try { record.processor.disconnect() } catch { /* уже отключён */ }
          try { record.capture.source?.disconnect?.(record.processor) } catch { /* уже отключён */ }
          try { await record.capture.dispose() } catch { /* уже закрыт */ }
          const strings = store.get().strings
          const seconds = (Date.now() - record.startedAt) / 1000
          let total = 0
          for (const chunk of record.chunks) total += chunk.length
          if (total < 16000 * 0.3) {
            controller.notice(strings.samplesEmpty)
          } else {
            const merged = new Int16Array(total)
            let at = 0
            for (const chunk of record.chunks) { merged.set(chunk, at); at += chunk.length }
            try {
              const response = await apiFetch(`${BASE}/sample`, {
                method: 'POST',
                headers: {
                  'content-type': 'audio/wav',
                  'x-sample-label': store.get().preferences.sampleLabel === 'neg' ? 'neg' : 'pos',
                  'x-sample-consent': '1',
                },
                body: encodePcm16Wave(merged),
              })
              if (response.status === 409) runtime.sampleQuota = true
              else if (!response.ok) throw new Error(String(response.status))
              else controller.notice(`${strings.samplesSaved}: ${seconds.toFixed(1)} с`)
            } catch {
              controller.notice(strings.samplesFailed)
            }
          }
          runtime.wakeNextAt = 0
          void controller.ensureWake()
        },
        /** Вырезать участок фразы из кольцевого буфера (без остановки микрофона). */
        wakeSegmentWave(segment) {
          const ring = runtime.wakeRing
          if (ring.samples === 0) return undefined
          // Буфер скользящий: переводим абсолютные отсчёты захвата в индексы
          // буфера через его начало (ring.base), иначе нарезается не тот кусок.
          const startAbs = Math.floor(segment.startMs * 16)
          const endAbs = Math.ceil(segment.endMs * 16)
          const startS = Math.max(0, startAbs - ring.base)
          const endS = Math.min(ring.samples, endAbs - ring.base)
          if (endS - startS < 1600) return undefined
          const out = new Int16Array(endS - startS)
          let index = 0
          let written = 0
          for (const chunk of ring.chunks) {
            const chunkStart = index
            const chunkEnd = index + chunk.length
            index = chunkEnd
            if (chunkEnd <= startS || chunkStart >= endS) continue
            const from = Math.max(startS, chunkStart) - chunkStart
            const to = Math.min(endS, chunkEnd) - chunkStart
            if (to <= from) continue
            out.set(chunk.subarray(from, to), written)
            written += to - from
          }
          return written > 0 ? out.subarray(0, written) : undefined
        },
        /**
         * Перепроверить попадание модели распознаванием: в окне вокруг самого
         * попадания (2,5 с назад и 0,3 с после активации) должно звучать имя.
         * Защита от ложных активаций на чужих фразах вроде «Алиса, выключи свет».
         *
         * Три исхода: 'hit' — имя в тексте есть, 'miss' — текста достаточно и
         * имени в нём нет, 'unknown' — проверить не удалось (пусто, ошибка,
         * таймаут). Доказательством шума считается только 'miss': на 'unknown'
         * запись не отменяем, иначе живой вызов терялся.
         * @returns {Promise<'hit' | 'miss' | 'unknown'>}
         */
        async verifyWakeAudio() {
          try {
            const startedAt = runtime.wakeStartedAt || Date.now()
            const hitElapsed = Math.max(0, (runtime.wakeHitAt || Date.now()) - startedAt)
            // Окно считаем от попадания, а не от активации: слабое срабатывание
            // ждёт подтверждения вторым окном до 2 с, и имя оказывалось за
            // границей прежних 2,2 с — отсюда ложный 'miss' на живой команде.
            const activateElapsed = Math.max(hitElapsed, Date.now() - startedAt)
            const samples = controller.wakeSegmentWave({
              startMs: Math.max(0, hitElapsed - WAKE_VERIFY_LEAD_MS),
              endMs: activateElapsed + WAKE_VERIFY_TAIL_MS,
            })
            if (!samples || samples.length < 16000 * 0.4) return 'unknown'
            const response = await apiFetch(`${BASE}/transcribe`, {
              method: 'POST',
              headers: { 'content-type': 'audio/wav', 'x-voice-language': store.get().preferences.language },
              body: encodePcm16Wave(samples),
              signal: AbortSignal.timeout(4000),
            })
            if (!response.ok) return 'unknown'
            const payload = await response.json().catch(() => ({}))
            const text = String(payload.text ?? '').trim()
            runtime.wakeVerifyText = text.slice(0, 40)
            // Пустой ответ — это сбой распознавания, а не доказательство шума:
            // иначе живой вызов терялся (asr=9 при девяти «Валер» подряд).
            if (text.length < 3) return 'unknown'
            return matchWakePhrase(text, store.get().preferences.wakeWords, { anywhere: true }).hit ? 'hit' : 'miss'
          } catch {
            // Распознавание недоступно — не мешаем активации.
            return 'unknown'
          }
        },
        /**
         * Разобрать фразу из буфера, НЕ закрывая микрофон: если имени нет —
         * прослушивание продолжается тем же потоком (Windows не мигает).
         */
        async wakeSegment(segment) {
          if (runtime.wakeBusy) return
          runtime.wakeBusy = true
          try {
            runtime.wakeSegs += 1
            const samples = controller.wakeSegmentWave(segment)
            runtime.wakeSegSamples = samples ? samples.length : 0
            if (!samples || samples.length < 1600) return
            // Тихий огрызок (шум, щелчок) в распознавание не отправляем:
            // иначе шум рвёт фразу на куски и имя теряется.
            let loudest = 0
            for (let i = 0; i < samples.length; i += 16) loudest = Math.max(loudest, Math.abs(samples[i]))
            if (loudest < 900) return
            const text = await controller.transcribeWake(encodePcm16Wave(samples))
            runtime.wakeSegText = text.slice(0, 40)
            const match = matchWakePhrase(text, store.get().preferences.wakeWords)
            controller.collectSample(samples, match.hit)
            if (!match.hit) return
            const rest = stripWakeFillers(match.rest)
            if (isStopPhrase(rest)) {
              controller.notice(store.get().strings.stopped)
              return
            }
            controller.wakeConfirmed(rest !== '' ? rest : text)
            const target = controller.lastEnv
            if (!target) return
            if (rest !== '') {
              if (store.get().phase !== 'idle' || runtime.pending) return
              controller.submit(target, rest, runtime.generation)
              return
            }
            runtime.wakeFollowUp = true
            runtime.wakeFollowAttempts = 0
            await controller.stopWake()
            await controller.startRecording(target)
          } finally {
            runtime.wakeBusy = false
          }
        },
        /** Локальное распознавание короткого фрагмента для активации. */
        async transcribeWake(wave) {
          try {
            const response = await apiFetch(`${BASE}/transcribe`, {
              method: 'POST',
              headers: { 'content-type': 'audio/wav', 'x-voice-language': store.get().preferences.language },
              body: wave,
              signal: AbortSignal.timeout(20000),
            })
            if (!response.ok) return ''
            const payload = await response.json().catch(() => ({}))
            return String(payload.text ?? '')
          } catch { return '' }
        },
        /** Слушать имя, пока модель думает: можно обратиться, не дожидаясь ответа. */
        async startThinkListen() {
          if (runtime.thinkCapture || runtime.thinkBusy) return
          if (store.get().preferences.wakeEnabled !== true) return
          if (store.get().phase !== 'thinking') return
          const env = controller.lastEnv
          if (!env) return
          if (runtime.wakeCapture) await controller.stopWake()
          const capture = new Capture()
          runtime.thinkCapture = capture
          try {
            await capture.start()
          } catch {
            if (runtime.thinkCapture === capture) runtime.thinkCapture = undefined
            await capture.dispose()
            return
          }
          if (runtime.thinkCapture !== capture) { await capture.dispose(); return }
          const listenStartedAt = Date.now()
          const threshold = (THRESHOLDS[store.get().preferences.sensitivity] ?? THRESHOLDS.normal) * 1.2
          let heard = false
          let speechStarted = 0
          let lastVoice = Date.now()
          clearInterval(runtime.thinkTimer)
          runtime.thinkTimer = setInterval(() => {
            if (runtime.thinkCapture !== capture) { clearInterval(runtime.thinkTimer); return }
            if (store.get().phase !== 'thinking') { void controller.stopThinkListen(); return }
            const now = Date.now()
            if (now < selfSoundUntil) { heard = false; lastVoice = now; return }
            capture.resume()
            const level = capture.amplitude()
            if (level >= threshold) {
              if (!heard) speechStarted = now
              heard = true
              lastVoice = now
            }
            if (heard && now - lastVoice >= 500 && now - speechStarted >= 250) {
              void controller.finishThink(capture, {
                startMs: Math.max(0, speechStarted - 400 - listenStartedAt),
                endMs: Math.max(0, lastVoice + 700 - listenStartedAt),
              })
              return
            }
            if (heard && now - speechStarted > 9000) {
              void controller.finishThink(capture, {
                startMs: Math.max(0, speechStarted - 400 - listenStartedAt),
                endMs: Math.max(0, lastVoice + 700 - listenStartedAt),
              })
            }
          }, 80)
        },
        async stopThinkListen() {
          clearInterval(runtime.thinkTimer)
          runtime.thinkTimer = undefined
          const capture = runtime.thinkCapture
          runtime.thinkCapture = undefined
          if (capture) await capture.dispose()
        },
        async finishThink(capture, segment) {
          clearInterval(runtime.thinkTimer)
          if (runtime.thinkCapture !== capture) return
          runtime.thinkCapture = undefined
          runtime.thinkBusy = true
          try {
            const result = await capture.stop().catch(() => undefined)
            if (!result || result.seconds < 0.25) return
            const wave = segment ? trimWave(result.wave, segment.startMs, segment.endMs) : result.wave
            const text = await controller.transcribeWake(wave)
            const match = matchWakePhrase(text, store.get().preferences.wakeWords)
            if (!match.hit) return
            const rest = stripWakeFillers(match.rest)
            if (isStopPhrase(rest)) {
              controller.notice(store.get().strings.stopped)
              return
            }
            controller.wakeConfirmed(rest !== '' ? rest : text)
            const env = controller.lastEnv
            if (rest === '' || !env) return
            if (store.get().preferences.assistantSession === true) {
              controller.notice(store.get().strings.queuedAsk)
              void controller.askAssistant(env, rest, runtime.generation)
              return
            }
            // Модель ещё думает: отправляем как обычное сообщение — оно встанет
            // в очередь и будет обработано сразу после текущего ответа.
            env.inputActions.setDraft(rest)
            env.inputActions.submit()
            controller.notice(store.get().strings.queuedAsk)
          } catch { /* сообщение не потеряно — осталось в черновике */ } finally {
            runtime.thinkBusy = false
            if (store.get().phase === 'thinking') setTimeout(() => { void controller.startThinkListen() }, 500)
          }
        },
        /** Слушать кодовое слово во время чтения: только «Валера», как Алиса. */
        async startBarge() {
          if (runtime.bargeCapture || runtime.bargeBusy) return
          if (store.get().preferences.bargeIn === false) return
          if (store.get().phase !== 'speaking' || !runtime.audio) return
          // Микрофон активации закрываем: иначе два потока слушают одновременно.
          if (runtime.wakeCapture) await controller.stopWake()
          const capture = new Capture()
          runtime.bargeCapture = capture
          try {
            await capture.start()
          } catch (error) {
            runtime.bargeError = String(error && error.message ? error.message : error).slice(0, 40)
            if (runtime.bargeCapture === capture) runtime.bargeCapture = undefined
            await capture.dispose()
            return
          }
          if (runtime.bargeCapture !== capture) { await capture.dispose(); return }
          const startedAt = Date.now()
          runtime.bargeStarts = (runtime.bargeStarts ?? 0) + 1
          runtime.bargeScores = 0
          runtime.bargeBest = 0
          runtime.bargePeak = 0
          runtime.bargeError = ''
          runtime.bargeEcho = 0
          runtime.bargeEchoGain = undefined
          runtime.bargeLevel = 0
          runtime.bargeHistory = []
          // Оцениваем эхо по первым ~800 мс, пока человек молчит: в микрофоне
          // сейчас только мой голос из колонок. Этот коэффициент помогает
          // отличать твой голос от моего, не трогая громкость ответа.
          clearInterval(runtime.bargeTimer)
          runtime.bargeTimer = setInterval(() => {
            if (runtime.bargeCapture !== capture || store.get().phase !== 'speaking') {
              clearInterval(runtime.bargeTimer)
              return
            }
            // Уровень берём из того же потока, что слышит модель: анализатор
            // на этом захвате иногда молчит и отдаёт нули.
            const level = runtime.bargeLevel || capture.amplitude()
            runtime.bargePeak = Math.max(runtime.bargePeak ?? 0, level)
            const output = controller.outputLevel()
            const history = runtime.bargeHistory
            // Коэффициент эха оцениваем только на громком чтении: на тишине
            // получалось 0.001, и фильтр собственного голоса не работал —
            // из-за этого чтение прерывалось своим же звуком из колонок.
            if (output >= 0.02) history.push([level, output])
            if (history.length > 40) history.shift()
            if (history.length >= 6) {
              let numerator = 0
              let denominator = 0
              for (const sample of history) {
                numerator += sample[1] * sample[0]
                denominator += sample[1] * sample[1]
              }
              if (denominator > 0) {
                const gain = Math.min(3, numerator / denominator)
                runtime.bargeEchoGain = runtime.bargeEchoGain === undefined
                  ? gain
                  : runtime.bargeEchoGain * 0.7 + gain * 0.3
              }
            }
            if (runtime.bargeEchoGain !== undefined) runtime.bargeEcho = runtime.bargeEchoGain * output
          }, 80)
          // Имя определяет та же KWS-модель, что и обычную активацию: реакция
          // только на «Валеру», а не на громкость и не на другие слова.
          capture.detachWake = controller.startWakeStreaming(capture, 'barge', (update) => {
            runtime.bargeScores = (runtime.bargeScores ?? 0) + 1
            const streamLevel = Number(update.level)
            if (Number.isFinite(streamLevel) && streamLevel >= 0) runtime.bargeLevel = streamLevel
            const score = Number(update.score)
            if (Number.isFinite(score)) runtime.bargeBest = Math.max(runtime.bargeBest ?? 0, score)
            if (!Number.isFinite(score) || score < 0.65) return
            if (Date.now() - startedAt < 900) return
            const threshold = THRESHOLDS[store.get().preferences.sensitivity] ?? THRESHOLDS.normal
            const level = Number(update.level) || capture.amplitude()
            // Фоновый звук тише речи не должен прерывать чтение: иначе шум
            // снаружи останавливает ответ и пишется в запись как команда.
            if (level > 0 && level < threshold * 0.9) {
              runtime.bargeGated = (runtime.bargeGated ?? 0) + 1
              return
            }
            // Эхо-вычитание больше НЕ решает судьбу прерывания: коэффициент
            // уходил вверх (2-3), остаток всегда получался отрицательным, и
            // живое имя отбрасывалось (rej=26). Своё эхо отсекает сама модель:
            // она обучена на голос пользователя и на синтетических голосах,
            // включая озвучку, даёт около нуля.
            runtime.bargeEcho = (runtime.bargeEchoGain ?? 0) * controller.outputLevel()
            // Одиночный всплеск похожего звука — ещё не имя: пограничные оценки
            // требуют подтверждения вторым окном (как у обычной активации).
            const now = Date.now()
            const strong = score >= 0.9
            const previous = runtime.bargeConfirmAt ?? 0
            if (!strong) {
              const confirmed = previous > 0 && now - previous >= 350 && now - previous <= 2000
              if (!confirmed) {
                if (!(previous > 0 && now - previous < 350)) runtime.bargeConfirmAt = now
                return
              }
            }
            runtime.bargeConfirmAt = 0
            void controller.bargeConfirmed()
          })
        },
        /** Имя услышано во время чтения: останавливаем ответ и слушаем команду. */
        async bargeConfirmed() {
          const capture = runtime.bargeCapture
          clearInterval(runtime.bargeTimer)
          runtime.bargeTimer = undefined
          runtime.bargeCapture = undefined
          runtime.bargeHits = (runtime.bargeHits ?? 0) + 1
          runtime.bargeBusy = true
          try {
            if (capture) {
              try { capture.detachWake?.() } catch { /* поток уже отключён */ }
              await capture.stop().catch(() => undefined)
              await capture.dispose().catch(() => undefined)
            }
          } finally {
            runtime.bargeBusy = false
          }
          if (store.get().phase !== 'speaking') return
          controller.stopSpeaking()
          controller.wakeConfirmed()
          const target = controller.lastEnv
          if (!target) return
          // Перед записью освобождаем микрофон от прослушивания имени, иначе
          // устройство остаётся занятым и запись падает с «микрофон занят».
          await controller.stopWake().catch(() => undefined)
          // Даём Windows долю секунды освободить устройство перед записью.
          await delay(250)
          runtime.wakeFollowUp = true
          runtime.wakeFollowAttempts = 0
          await controller.startRecording(target, { quiet: true })
          // Если запись не встала с первого раза, повторяем молча: после
          // прерывания пользователь не должен видеть ошибку микрофона.
          if (!runtime.capture) {
            await delay(400)
            await controller.startRecording(target, { quiet: true }).catch(() => undefined)
          }
          // Если запись не началась (микрофон занят или env пустой), всё равно
          // возвращаемся к прослушиванию имени, а не остаёмся в тишине.
          setTimeout(() => {
            if (runtime.capture) return
            // Чтение уже остановлено этим прерыванием: флаг должен сброситься,
            // иначе следующий ответ не озвучивается до перезагрузки страницы.
            runtime.speechCanceled = false
            void controller.ensureWake()
          }, 600)
        },
        async stopBarge() {
          clearInterval(runtime.bargeTimer)
          runtime.bargeTimer = undefined
          runtime.bargeConfirmAt = 0
          const capture = runtime.bargeCapture
          runtime.bargeCapture = undefined
          if (capture) await capture.dispose()
        },
        async startRecording(env, options) {
          options = options ?? {}
          if (!env || !env.sessionId) return
          if (env.pendingInteraction) { controller.notice(store.get().strings.pendingQuestion); return }
          if (env.running) { controller.notice(store.get().strings.busy); return }
          if (env.inputPhase && env.inputPhase !== 'plain') { controller.notice(store.get().strings.busy); return }
          if (runtime.capture && runtime.captureSession === env.sessionId) return
          if (runtime.starting) return
          if (runtime.capture) await controller.cancelListening()
          if (runtime.wakeCapture) await controller.stopWake()
          // Новая запись начинается с чистого листа: префикс от предыдущей
          // команды (короткой или пустой) не должен подклеиться к её началу,
          // иначе блок «вырезать всё до имени» съест первые слова.
          runtime.prefixPcm = undefined
          runtime.prefixUsed = false
          const generation = ++runtime.generation
          runtime.captureSession = env.sessionId
          runtime.envs.set(env.sessionId, env)
          controller.lastEnv = env
          store.set({ phase: 'starting', level: 0, transcript: '', error: '', notice: '', activeSession: env.sessionId })
          const capture = new Capture()
          runtime.capture = capture
          runtime.starting = true
          let startError
          // Микрофон только что отпустило прослушивание имени — второй попытки
          // через мгновение обычно хватает.
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              await capture.start()
              startError = undefined
              break
            } catch (error) {
              startError = error
              const busy = error instanceof CaptureError && error.message === 'busy'
              if (!busy || attempt === 1) break
              await delay(300)
            }
          }
          if (startError) {
            runtime.starting = false
            if (runtime.capture === capture) runtime.capture = undefined
            await capture.dispose()
            if (generation !== runtime.generation) return
            if (startError instanceof CaptureError && startError.message === 'cancelled') return
            runtime.lastCaptureError = String(startError && startError.message ? startError.message : startError).slice(0, 48)
            const strings = store.get().strings
            const message = startError instanceof CaptureError && startError.message === 'permission' ? strings.micDenied
              : startError instanceof CaptureError && startError.message === 'missing' ? strings.micMissing
                : startError instanceof CaptureError && startError.message === 'busy' ? strings.micBusy
                  : strings.micFailed
            store.set({ enabled: false })
            if (options.quiet !== true) controller.fail(message)
            return
          }
          runtime.starting = false
          if (generation !== runtime.generation || runtime.capture !== capture) {
            await capture.dispose()
            return
          }
          store.set({ phase: 'listening' })
          void controller.warm(env)
          controller.trackLevel(capture, env.sessionId, generation)
        },
        async warm(env) {
          const preferences = store.get().preferences
          try {
            await apiFetch(`${BASE}/warm`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                language: preferences.language,
                // Load the speech model while the user is still talking.
                tts: preferences.output === 'voice' && preferences.tts === 'silero',
              }),
              signal: AbortSignal.timeout(3000),
            })
          } catch { /* best effort */ }
        },
        trackLevel(capture, sessionId, generation) {
          const threshold = THRESHOLDS[store.get().preferences.sensitivity] ?? THRESHOLDS.normal
          // «Целиком»: ждём длинную паузу, чтобы не рвать мысль на части, и
          // распознаём всю запись одним куском — одно сообщение вместо пяти.
          const whole = store.get().preferences.dictation !== 'split'
          const baseSilenceMs = SILENCE_MS[store.get().preferences.sensitivity] ?? SILENCE_MS.normal
          const maxUtteranceMs = whole ? WHOLE_MAX_MS : MAX_UTTERANCE_MS
          const maxHoldMs = whole ? WHOLE_MAX_MS : MAX_HOLD_MS
          let heardSpeech = false
          let speechStarted = 0
          let lastVoice = Date.now()
          const startedAt = Date.now()
          let lastPublish = 0
          // Сколько звука в этой записи уже признано речью: по этому признаку
          // wakeActivate решает, можно ли снимать запись при вердикте 'miss'.
          let voicedMs = 0
          let lastTickAt = Date.now()
          runtime.recVoicedMs = 0
          runtime.recStartedAt = startedAt
          clearInterval(runtime.vadTimer)
          // Пока идёт запись, тот же потоковый VAD решает, где конец фразы:
          // порог по громкости больше не нужен.
          runtime.recHost = undefined
          capture.detachWake = controller.startWakeStreaming(capture, 'rec', (update) => {
            runtime.recHost = update
            // Конец диктовки можно сказать словами, не дожидаясь долгой паузы.
            if (!whole || !heardSpeech) return
            const tail = String(update.text || '').slice(-80).toLowerCase()
            if (!DICTATION_END.some((word) => tail.includes(word))) return
            void controller.finish(sessionId, generation, {
              startMs: Math.max(0, speechStarted - 400 - startedAt),
              endMs: Math.max(0, lastVoice + 300 - startedAt),
            })
          })
          runtime.vadTimer = setInterval(() => {
            if (runtime.capture !== capture || runtime.generation !== generation) {
              clearInterval(runtime.vadTimer)
              return
            }
            const now = Date.now()
            const level = capture.amplitude()
            if (now - lastPublish > 90) {
              lastPublish = now
              store.set({ level: Math.min(1, level * 6) })
            }
            const host = runtime.recHost
            const hostFresh = host && now - host.at < 900
            const continueThreshold = threshold * 0.6
            const voiced = (hostFresh && host.speech) || level >= continueThreshold
            if (voiced) {
              if (!heardSpeech) speechStarted = now
              heardSpeech = true
              lastVoice = now
            }
            // Копим только речевые такты, а не всё время записи.
            const tickSpan = Math.max(0, Math.min(400, now - lastTickAt))
            lastTickAt = now
            if (voiced) voicedMs += tickSpan
            runtime.recVoicedMs = voicedMs
            // Пауза засчитывается только если И хост, И локальный уровень
            // согласны, что речь кончилась: иначе тихий микрофон обрывал
            // фразу на середине, когда серверный VAD объявлял тишину.
            const localSilence = now - lastVoice
            const silenceFor = hostFresh && heardSpeech ? Math.min(host.silenceMs, localSilence) : localSilence
            const preference = store.get().preferences
            if (runtime.followUpListen) {
              const followUpMs = Number(preference.followUp ?? 0)
              if (!heardSpeech && followUpMs > 0 && now - startedAt > followUpMs) {
                // Тишина после ответа: закрываем микрофон и возвращаемся к кодовому слову.
                runtime.followUpListen = false
                void controller.cancelListening()
                return
              }
            } else if (preference.mode === 'hold') {
              if (now - startedAt > maxHoldMs) {
                void controller.cancelListening()
                controller.notice(store.get().strings.tooLong)
              }
              return
            }
            if (!preference.autoStop) return
            if (!heardSpeech && preference.mode === 'click' && now - startedAt > MAX_SILENT_WAIT_MS) {
              void controller.cancelListening()
              controller.notice(store.get().strings.noSpeech)
              return
            }
            // Короткая команда ждёт паузу меньше, длинная диктовка — больше:
            // иначе «который час» висит шесть секунд, а глава не рвётся на паузах.
            const spokenMs = heardSpeech ? lastVoice - speechStarted : 0
            const pauseToStop = whole
              ? (spokenMs > 10000 ? 5000 : spokenMs > 3000 ? 3500 : 1300)
              : Math.min(baseSilenceMs, 900)
            // В распознавание отправляем только участок речи, без тишины до и после.
            const segmentOf = () => ({
              startMs: Math.max(0, speechStarted - 400 - startedAt),
              endMs: Math.max(0, lastVoice + 700 - startedAt),
            })
            if (heardSpeech && silenceFor >= pauseToStop && now - speechStarted >= 400) {
              void controller.finish(sessionId, generation, segmentOf())
              return
            }
            if (heardSpeech && now - speechStarted > maxUtteranceMs) {
              void controller.finish(sessionId, generation, segmentOf())
              return
            }
            if (!heardSpeech && preference.mode === 'click' && now - startedAt > maxUtteranceMs) {
              void controller.cancelListening()
              controller.notice(store.get().strings.noSpeech)
            }
          }, 90)
        },
        /**
         * Завершение записи. Тонкая обёртка нужна ради единого сброса: любой
         * выход — удачный, пустой, короткий или отменённый — гасит состояние
         * записи, иначе префикс от одной команды подклеивается к следующей.
         */
        async finish(sessionId, generation, segment) {
          try {
            await controller.finishCapture(sessionId, generation, segment)
          } finally {
            controller.resetRecordingState(generation)
          }
        },
        async finishCapture(sessionId, generation, segment) {
          if (generation !== runtime.generation) return
          const capture = runtime.capture
          if (!capture || runtime.captureSession !== sessionId) return
          runtime.capture = undefined
          runtime.captureSession = ''
          clearInterval(runtime.vadTimer)
          store.set({ phase: 'transcribing', level: 0 })
          let result
          try {
            result = await capture.stop()
          } catch {
            if (generation === runtime.generation) {
              controller.notice(store.get().strings.noSpeech)
              await controller.afterFailure(sessionId)
            }
            return
          }
          if (generation !== runtime.generation) return
          if (!result || result.seconds < 0.3) {
            controller.notice(store.get().strings.noSpeech)
            await controller.afterFailure(sessionId)
            return
          }
          // Непроверенная активация: модель сработала, имя распознаванием не
          // подтвердилось, но человек говорил. Короткий хвост — шум, тихо
          // отбрасываем; длинная запись — обычная команда, отправляем: лучше
          // лишняя команда, чем потерянная.
          if (runtime.wakeUnverified === true) {
            if (result.seconds < WAKE_UNVERIFIED_MIN_SECONDS) {
              runtime.wakeFollowUp = false
              runtime.wakeFollowAttempts = 0
              runtime.wakeNextAt = Date.now() + 400
              store.set({ phase: 'idle', level: 0 })
              return
            }
            runtime.unvSends += 1
          }
          try {
            const abort = new AbortController()
            runtime.transcribeAbort = abort
            let wave = segment ? trimWave(result.wave, segment.startMs, segment.endMs) : result.wave
            // Дописываем звук, сказанный после имени до переключения на запись:
            // иначе первое слово команды теряется. Обнулять префикс здесь не
            // нужно — его гасит общий сброс в finally обёртки finish.
            if (runtime.prefixPcm && runtime.prefixPcm.length > 0) {
              if (runtime.wakeUnverified === true) {
                // Имени в проверочном окне не нашлось: в срез префикса могли
                // попасть слова, сказанные до имени. Такой префикс к записи не
                // приклеиваем (preDrop в диагностике), сама запись уходит.
                runtime.preDrops += 1
              } else {
                wave = prependPcm(wave, runtime.prefixPcm)
                runtime.prefixUsed = true
              }
            }
            const response = await apiFetch(`${BASE}/transcribe`, {
              method: 'POST',
              headers: { 'content-type': 'audio/wav', 'x-voice-language': store.get().preferences.language },
              body: wave,
              signal: abort.signal,
            })
            runtime.transcribeAbort = undefined
            if (generation !== runtime.generation) return
            // Хост ограничивает размер тела записи: объясняем, что делать,
            // вместо технической строки из ответа.
            if (response.status === 413) {
              controller.notice(store.get().strings.tooLong)
              await controller.afterFailure(sessionId)
              return
            }
            const payload = await response.json().catch(() => ({}))
            // Текст ошибки хоста в интерфейс не отдаём: только код состояния.
            if (!response.ok) throw new Error(String(response.status))
            let text = String(payload.text ?? '').trim()
            // Распознаватели помечают шум как «(звук …)», «(музыка)», «(шум)».
            // Такую пометку не отправляем в чат: это не команда.
            const withoutNoise = text.replace(/\([^)]*\)?/g, ' ').replace(/\s+/g, ' ').trim()
            // Слово-терминатор диктовки («закончил») в текст сообщения не пишем.
            if (store.get().preferences.dictation !== 'split') {
              for (const word of DICTATION_END) {
                const cut = text.replace(new RegExp(`[,\\s]*${word}[,.!?\\s]*$`, 'i'), '').trim()
                if (cut !== '') text = cut
              }
            }
            // Сказали имя с командой — это тоже положительный образец для KWS.
            if (store.get().preferences.collectSamples === true) {
              const lead = matchWakePhrase(text, store.get().preferences.wakeWords, { anywhere: false })
              if (lead.hit) controller.collectSample(wave, true)
            }
            // Из записи с префиксом вырезаем всё до имени включительно:
            // перед ним могли звучать слова, не относящиеся к команде.
            if (runtime.prefixUsed) {
              runtime.prefixUsed = false
              const words = text.split(/\s+/).filter(Boolean)
              for (let index = 0; index < Math.min(words.length, 5); index += 1) {
                const head = words.slice(0, index + 1).join(' ')
                if (!matchWakePhrase(head, store.get().preferences.wakeWords).hit) continue
                const rest = stripWakeFillers(words.slice(index + 1).join(' '))
                if (rest !== '') { text = rest; break }
              }
              const lead = matchWakePhrase(text, store.get().preferences.wakeWords, { anywhere: false })
              if (lead.hit) {
                const rest = stripWakeFillers(lead.rest)
                if (rest !== '') text = rest
              }
            }
            if (withoutNoise === '') {
              controller.notice(store.get().strings.noSpeech)
              await controller.afterFailure(sessionId)
              return
            }
            if (text === '') {
              controller.notice(store.get().strings.noSpeech)
              await controller.afterFailure(sessionId)
              return
            }
            if (runtime.followUpListen) {
              const wake = matchWakePhrase(text, store.get().preferences.wakeWords, { anywhere: false })
              if (wake.hit) {
                text = stripWakeFillers(wake.rest)
                if (text === '') {
                  // Во время доклада сказали только имя — это повторная активация.
                  controller.wakeConfirmed('')
                  runtime.followUpListen = true
                  const again = runtime.envs.get(sessionId) ?? controller.lastEnv
                  if (again) { await controller.startRecording(again); return }
                }
              }
              runtime.followUpListen = false
            }
            store.set({ transcript: text })
            const env = runtime.envs.get(sessionId)
            controller.submit(env ?? controller.lastEnv, text, generation)
          } catch (error) {
            if (generation !== runtime.generation || looksCanceled(error)) return
            controller.fail(errorText(error, store.get().strings))
            await controller.afterFailure(sessionId)
          }
        },
        insertTranscript(env, text) {
          const draft = String(env.draft ?? '')
          try {
            const span = env.inputActions.captureInsertion()
            const joiner = draft === '' || /[\s\n]$/.test(draft) ? '' : ' '
            if (env.inputActions.insertText(joiner + text, span)) return true
          } catch { /* fall back to replacing the document */ }
          try {
            env.inputActions.setDraft(draft.trim() === '' ? text : `${draft.trimEnd()} ${text}`)
            return true
          } catch { return false }
        },
        /**
         * Голосовой вопрос в собственную сессию «Ассистент» через хост-агента.
         * Возвращает true, если запрос принят; false — тогда работает старый путь
         * через композер текущего чата.
         */
        async askAssistant(env, text, generation) {
          const strings = store.get().strings
          const after = runtime.assistantSeq ?? 0
          store.set({ phase: 'thinking', transcript: text })
          // Пока ход ассистентской сессии идёт, ассистент занят: «стоп» — это
          // стоп-кран, а не слово в чат, и гасить надо именно эту сессию.
          runtime.assistantTurn = true
          try {
            const response = await apiFetch(`${BASE}/converse`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ text }),
              signal: AbortSignal.timeout(20000),
            })
            if (!response.ok) {
              store.set({ phase: 'idle' })
              return false
            }
            const value = await response.json()
            const sessionId = String(value.sessionId ?? '')
            if (sessionId === '') {
              store.set({ phase: 'idle' })
              return false
            }
            runtime.assistantSessionId = sessionId
            // Ранняя озвучка: готовые фразы звучат, пока модель ещё пишет.
            const early = await controller.beginEarlySpeech(generation, sessionId)
            let reply = null
            for (let attempt = 0; attempt < 600 && !reply; attempt += 1) {
              if (generation !== runtime.generation) { early?.stop(); return true }
              reply = await controller.fetchReply(sessionId, after, early)
              // Поток закрылся, а финала нет: ждать больше нечего. Иначе ход
              // висел бы до конца счёта — сотни холостых опросов.
              if (!reply && early?.done === true) break
              if (!reply) await delay(SPEECH_STREAM_POLL_MS)
            }
            if (!reply && !(early && early.done === true)) {
              early?.stop()
              store.set({ phase: 'idle' })
              controller.notice(strings.submitError)
              return true
            }
            if (reply) runtime.assistantSeq = reply.seq
            const preferences = store.get().preferences
            if (early && early.done === true) {
              // Остаток ответа уже прозвучал из потока: дочитываем финальный
              // текст (если он пришёл) и дожидаемся очереди.
              store.set({ phase: 'speaking' })
              try {
                await early.finish(reply ? reply.text : '')
              } catch { /* ответ остался в тексте */ }
            } else if (early) {
              // Остаток финала досказывает тот же проигрыватель: уже сказанные
              // фразы повторно не читаются.
              store.set({ phase: 'speaking' })
              try {
                await early.finish(reply.text)
              } catch { /* ответ остался в тексте */ }
            } else if (preferences.output === 'voice') {
              store.set({ phase: 'speaking' })
              try {
                await controller.speak(reply.text, generation)
              } catch { /* ответ остался в тексте */ }
            }
            if (generation !== runtime.generation) return true
            store.set({ phase: 'idle' })
            runtime.voiceTurn = true
            const followUpMs = Number(preferences.followUp ?? 0)
            if (followUpMs > 0 && !store.get().enabled) {
              await delay(350)
              if (generation === runtime.generation && store.get().phase === 'idle' && !runtime.pending) {
                runtime.followUpListen = true
                playReadyChime()
                await delay(600)
                await controller.startRecording(controller.lastEnv)
              }
            }
            return true
          } catch {
            store.set({ phase: 'idle' })
            return false
          } finally {
            runtime.assistantTurn = false
          }
        },
        async submit(env, text, generation) {
          if (generation !== runtime.generation) return
          // Стоп-кран: «стоп-стоп-стоп», «остановись», «отмена», когда ассистент
          // действительно занят — работает инструмент или ждёт подтверждение.
          // В покое это обычные слова, и они идут в чат как раньше.
          if (isStopPhrase(text) && controller.busyNow()) {
            await controller.stopCran('voice')
            return
          }
          // Ответ на подтверждение имеет приоритет над чатом: пока действие
          // ждёт, «да»/«нет» — это решение, а не сообщение. Незнакомая фраза
          // («открой блокнот») проверку не проходит и уходит в чат как раньше.
          if (liveApprovals(store.get()).length > 0 && looksLikeDecision(text)) {
            await controller.answerByVoice(text)
            return
          }
          // Отдельная сессия «Ассистент»: голос не пишется в текущий чат.
          if (store.get().preferences.assistantSession === true) {
            const handled = await controller.askAssistant(env, text, generation)
            if (handled) return
          }
          if (!env || !env.inputActions || !env.sessionId) {
            controller.fail(store.get().strings.submitError)
            return
          }
          const strings = store.get().strings
          if (env.running || (env.inputPhase && env.inputPhase !== 'plain')) {
            controller.insertTranscript(env, text)
            store.set({ phase: 'idle' })
            controller.notice(strings.busy)
            return
          }
          const draft = String(env.draft ?? '').trim()
          if (draft !== '') {
            controller.insertTranscript(env, text)
            store.set({ phase: 'idle', enabled: false })
            controller.notice(strings.addedToDraft)
            return
          }
          try {
            env.inputActions.setDraft(text)
            env.inputActions.submit()
          } catch {
            controller.fail(strings.submitError)
            return
          }
          runtime.emptyAttempts = 0
          runtime.wakeFollowUp = false
          runtime.wakeFollowAttempts = 0
          runtime.followUpListen = false
          runtime.voiceTurn = true
          runtime.pending = { sessionId: env.sessionId, after: runtime.lastSpoken.get(env.sessionId) ?? 0, startedAt: Date.now(), sawRunning: false }
          void controller.startThinkListen()
          store.set({ phase: 'thinking' })
          clearTimeout(runtime.turnTimer)
          clearTimeout(runtime.watchdogTimer)
          runtime.turnTimer = setTimeout(() => {
            if (!runtime.pending) return
            runtime.pending = undefined
            controller.fail(store.get().strings.submitError)
            void controller.afterFailure(env.sessionId)
          }, TURN_TIMEOUT_MS)
          runtime.watchdogTimer = setTimeout(() => {
            const pending = runtime.pending
            if (!pending || pending.sawRunning) return
            runtime.pending = undefined
            clearTimeout(runtime.turnTimer)
            controller.fail(store.get().strings.submitError)
            void controller.afterFailure(pending.sessionId)
          }, TURN_WATCHDOG_MS)
        },
        /**
         * Один опрос ответа. С ранней озвучкой (`early`) сначала спрашиваем
         * растущий текст: пока поток открыт, финального текста ещё нет, а
         * готовые фразы уже прочитаны. Как только поток закрылся (или слишком
         * долго молчит), читаем авторитетный финал по обычному контракту.
         * @param {string} sessionId
         * @param {number} after
         * @param {{ attemptId: string, after: number, emptyPolls: number, done: boolean, feed: Function }|undefined} [early]
         */
        async fetchReply(sessionId, after, early) {
          try {
            if (early && early.done !== true && !(await controller.pollStream(sessionId, early))) return null
            const response = await apiFetch(`${BASE}/reply?session=${encodeURIComponent(sessionId)}&after=${after}`, { signal: AbortSignal.timeout(8000) })
            if (response.status === 204) {
              // Финал ещё не пришёл: поток продолжаем опрашивать с чистым
              // счётчиком, иначе каждый следующий опрос снова дёргал бы
              // финальный маршрут.
              if (early && early.done !== true) early.emptyPolls = 0
              return null
            }
            if (!response.ok) return null
            const value = await response.json()
            if (typeof value.text === 'string') runtime.lastReplyAt = Date.now()
            return typeof value.text === 'string' ? value : null
          } catch { return null }
        },
        /**
         * Один опрос растущего текста (`/reply?stream=1`). Возвращает true, когда
         * дальше идёт авторитетный финал: поток закрылся или слишком долго
         * молчит.
         * @param {string} sessionId
         * @param {{ sessionId: string, attemptId: string, skipAttempt: string, after: number, emptyPolls: number, done: boolean, feed: Function }} early
         * @returns {Promise<boolean>}
         */
        async pollStream(sessionId, early) {
          try {
            const response = await apiFetch(`${BASE}/reply?stream=1&session=${encodeURIComponent(sessionId)}&after=${early.after}`, { signal: AbortSignal.timeout(8000) })
            if (response.status === 204) return controller.countEmptyPoll(early)
            if (!response.ok) return false
            const value = await response.json()
            const attemptId = typeof value.attemptId === 'string' ? value.attemptId : ''
            // Запись прошлого хода: хост держит её ещё пять минут, но ответ
            // уже прозвучал, и второй раз читать его нельзя.
            if (attemptId !== '' && attemptId === early.skipAttempt) return controller.countEmptyPoll(early)
            early.emptyPolls = 0
            // Смена попытки (модель переписала ответ): курсор относится к
            // прежнему тексту, поэтому его сбрасываем. Уже сказанное в этом
            // ходе не забываем: `feed` продолжит с произнесённого префикса, а
            // при расхождении — с ближайшей границы предложения.
            if (attemptId !== '' && attemptId !== early.attemptId) {
              early.attemptId = attemptId
              early.after = 0
            }
            if (typeof value.seq === 'number') early.after = value.seq
            if (typeof value.partial === 'string') early.feed(value.partial, value.done === true || value.final === true)
            if (value.done === true || value.final === true) early.done = true
            runtime.streamCursor = { sessionId, attemptId: early.attemptId, after: early.after, settled: early.done === true }
            return early.done
          } catch { return false }
        },
        /**
         * Считать пустой ответ потока: после `EMPTY_STREAM_POLLS` подряд пора
         * спросить авторитетный финал, иначе ответ потеряется вовсе.
         * @param {{ emptyPolls: number }} early
         * @returns {boolean}
         */
        countEmptyPoll(early) {
          early.emptyPolls = (early.emptyPolls ?? 0) + 1
          return early.emptyPolls >= EMPTY_STREAM_POLLS
        },
        /**
         * Закрыть курсор потока: ход закончен, запись этого ответа больше не
         * читаем — даже если хост отдаёт её ещё пять минут.
         * @param {{ sessionId: string, attemptId: string, after: number }} early
         */
        settleStreamCursor(early) {
          runtime.streamCursor = {
            sessionId: early.sessionId,
            attemptId: early.attemptId,
            after: early.after,
            settled: true,
          }
        },
        /**
         * Что уйдёт в синтез из растущего текста: граница последней законченной
         * фразы и следующая порция. Побочных эффектов нет — проигрыватель не
         * открывается, поэтому по этому видно и нарезку фраз, и дочитывание
         * переписанного ответа.
         * @param {string} text - накопленный частичный (или финальный) текст
         * @param {{ said?: string, final?: boolean }} [options]
         * @returns {{ cut: number, chunk: string }}
         */
        speechPreview(text, options = {}) {
          const step = earlySpeechStep(text, options.said ?? '', { final: options.final === true })
          return { cut: sentenceCut(text), chunk: step.chunk }
        },
        async finishTurn(env) {
          const pending = runtime.pending
          if (!pending) return
          void controller.stopThinkListen()
          const generation = runtime.generation
          pending.sawRunning = true
          runtime.pending = undefined
          clearTimeout(runtime.turnTimer)
          clearTimeout(runtime.watchdogTimer)
          // Ранняя озвучка: готовые фразы звучат, пока модель ещё пишет.
          const early = await controller.beginEarlySpeech(generation, pending.sessionId)
          let reply = null
          for (let attempt = 0; attempt < 3 && !reply; attempt++) {
            if (generation !== runtime.generation) { early?.stop(); return }
            reply = await controller.fetchReply(pending.sessionId, pending.after, early)
            if (!reply) await delay(400 + attempt * 400)
          }
          if (generation !== runtime.generation) { early?.stop(); return }
          if (reply) runtime.lastSpoken.set(pending.sessionId, reply.seq)
          const stale = reply && typeof reply.time === 'number' && reply.time < pending.startedAt - 3000
          const preferences = store.get().preferences
          if (early && early.done === true) {
            // Финал пришёл тем же маршрутом, что и дельты (или поток закрылся
            // без него): досказываем остаток и ждём очередь, даже если
            // авторитетный /reply уже пуст.
            store.set({ phase: 'speaking' })
            try {
              await early.finish(reply && !stale ? reply.text : '')
            } catch (error) {
              if (!looksCanceled(error) && error instanceof Error) controller.notice(error.message)
            }
          } else if (early && reply && !stale) {
            // Остаток финала досказывает тот же проигрыватель: уже сказанные
            // фразы повторно не читаются.
            store.set({ phase: 'speaking' })
            try {
              await early.finish(reply.text)
            } catch (error) {
              if (!looksCanceled(error) && error instanceof Error) controller.notice(error.message)
            }
          } else {
            // Раннее начало не понадобилось: закрываем пустую очередь фраз.
            early?.stop()
            if (reply && !stale && preferences.output === 'voice') {
              store.set({ phase: 'speaking' })
              try {
                await controller.speak(reply.text, generation)
              } catch (error) {
                if (!looksCanceled(error) && error instanceof Error) controller.notice(error.message)
              }
            }
          }
          if (generation !== runtime.generation) return
          if (env && env.pendingInteraction) {
            store.set({ phase: 'idle', enabled: false })
            controller.notice(store.get().strings.pendingQuestion)
            return
          }
          if (store.get().enabled && store.get().preferences.mode === 'continuous' && store.get().activeSession === pending.sessionId) {
            await delay(250)
            const latest = runtime.envs.get(pending.sessionId)
            if (generation === runtime.generation && store.get().enabled && latest && !latest.running) {
              void controller.startRecording(latest)
              return
            }
          }
          // Если чтение прервали голосом, запись уже стартовала — не сбрасываем её фазу.
          // Любую другую фазу возвращаем в idle, иначе активация по имени замрёт.
          const settled = store.get().phase
          if (settled !== 'starting' && settled !== 'listening' && settled !== 'transcribing') store.set({ phase: 'idle' })
          runtime.wakeNextAt = Date.now() + 300
          // Как Алиса: после ответа ещё несколько секунд слушаем без имени.
          const followUpMs = Number(store.get().preferences.followUp ?? 0)
          if (runtime.voiceTurn && followUpMs > 0 && !store.get().enabled) {
            runtime.voiceTurn = false
            await delay(350)
            const env = controller.lastEnv
            if (env && store.get().phase === 'idle' && !runtime.pending && !store.get().enabled) {
              runtime.followUpListen = true
              playReadyChime()
              // Ждём, пока сигнал дозвучит: иначе микрофон запишет его как речь.
              await delay(600)
              await controller.startRecording(env)
              return
            }
          }
          runtime.voiceTurn = false
        },
        /**
         * Озвучить ответ на ход, который начал не этот плагин
         * (голосовая активация, другой инструмент или ручной ввод).
         * Берём последний ответ новее уже прочитанного, чтобы не повторяться.
         */
        async speakForeign(sessionId) {
          const generation = runtime.generation
          await controller.stopWake()
          const last = runtime.lastSpoken.get(sessionId) ?? 0
          let reply = null
          for (let attempt = 0; attempt < 3 && !reply; attempt++) {
            if (generation !== runtime.generation) return
            reply = await controller.fetchReply(sessionId, last)
            if (!reply) await delay(350 + attempt * 350)
          }
          if (!reply || generation !== runtime.generation) return
          runtime.lastSpoken.set(sessionId, reply.seq)
          store.set({ phase: 'speaking' })
          try {
            await controller.speak(reply.text, generation)
          } catch (error) {
            if (!looksCanceled(error) && error instanceof Error) controller.notice(error.message)
          } finally {
            if (generation === runtime.generation && store.get().phase === 'speaking') store.set({ phase: 'idle' })
            runtime.wakeNextAt = Date.now() + 300
          }
        },
        /** Один AudioContext на все ответы: фразы стыкуются встык, без пауз. */
        ensurePlayback() {
          const Ctor = window.AudioContext ?? window.webkitAudioContext
          if (!runtime.audioContext || runtime.audioContext.state === 'closed') {
            runtime.audioContext = new Ctor()
            runtime.playNodes = []
            runtime.playCursor = 0
            // Анализатор на выходе: по нему знаем, что звучит прямо сейчас, и
            // вычитаем этот уровень из микрофона как собственное эхо.
            runtime.playGain = runtime.audioContext.createGain()
            runtime.playAnalyser = runtime.audioContext.createAnalyser()
            runtime.playAnalyser.fftSize = 2048
            runtime.playGain.connect(runtime.playAnalyser)
            runtime.playAnalyser.connect(runtime.audioContext.destination)
            runtime.playSamples = new Float32Array(2048)
            // Смена устройства вывода: старый контекст остаётся «running», но звук
            // уходит в никуда — снаружи это выглядит как «перестал говорить».
            if (!runtime.deviceWatch && navigator.mediaDevices?.addEventListener) {
              runtime.deviceWatch = true
              navigator.mediaDevices.addEventListener('devicechange', () => {
                try { runtime.audioContext?.close() } catch { /* уже закрыт */ }
                runtime.audioContext = undefined
                runtime.playNodes = []
                runtime.playCursor = 0
              })
            }
          }
          return runtime.audioContext
        },
        /** Уровень моего собственного воспроизведения прямо сейчас (RMS). */
        outputLevel() {
          const analyser = runtime.playAnalyser
          if (!analyser) return 0
          const buffer = runtime.playSamples ?? (runtime.playSamples = new Float32Array(analyser.fftSize))
          analyser.getFloatTimeDomainData(buffer)
          let sum = 0
          for (let index = 0; index < buffer.length; index += 1) sum += buffer[index] * buffer[index]
          return Math.sqrt(sum / buffer.length)
        },
        stopPlaybackNodes() {
          const nodes = runtime.playNodes ?? []
          runtime.playNodes = []
          for (const node of nodes) {
            try { node.stop() } catch { /* уже остановлен */ }
          }
          runtime.playCursor = 0
        },
        async speak(text, generation) {
          runtime.speakCalls = (runtime.speakCalls ?? 0) + 1
          runtime.speechCanceled = false
          // Профиль эха — свой на каждый ответ.
          runtime.bargeEcho = 0
          runtime.bargeHistory = []
          runtime.bargePeak = 0
          runtime.bargeConfirmAt = 0
          const preferences = store.get().preferences
          const cleaned = cleanForSpeech(text)
          if (cleaned === '') return
          // Один и тот же ответ не озвучиваем дважды: событие конца хода и
          // «чужой» ход могут прийти почти одновременно.
          const fingerprint = `${cleaned.length}:${cleaned.slice(0, 120)}`
          if (runtime.lastSpokenText === fingerprint && Date.now() - runtime.lastSpokenAt < 4000) return
          runtime.lastSpokenText = fingerprint
          runtime.lastSpokenAt = Date.now()
          const blocks = splitSpeechBlocks(cleaned)
          if (blocks.length === 0) return
          // Видно в статусе: сколько фраз ответа реально прочитано.
          store.set({ speakIndex: 0, speakTotal: blocks.length, speakSkipped: 0 })
          const abort = new AbortController()
          runtime.ttsAbort = abort
          const request = (block) => controller.requestTts(block, preferences, abort)
          const context = controller.ensurePlayback()
          if (context.state === 'suspended') {
            try { await context.resume() } catch { /* ждём жеста пользователя */ }
          }
          // Автовоспроизведение запрещено до жеста: тогда читаем по-старому,
          // отдельными элементами — звук всё равно будет.
          if (context.state !== 'running') {
            let pending = request(blocks[0])
            for (let index = 0; index < blocks.length; index += 1) {
              let blob = null
              try {
                blob = await pending
              } catch {
                try { blob = await request(blocks[index]) } catch { blob = null }
              }
              if (generation !== runtime.generation) return
              pending = index + 1 < blocks.length ? request(blocks[index + 1]) : undefined
              if (blob) await controller.playBlob(blob, generation, Boolean(pending))
              store.set({ speakIndex: index + 1 })
              if (!pending) break
            }
            return
          }
          // Очередь фраз и предзагрузка живут в `playQueue`: тот же проигрыватель
          // принимает и фразы ранней озвучки по мере их поступления.
          const player = controller.playQueue(generation, preferences, abort)
          player.push(blocks)
          player.finish()
          await player.done
        },
        /**
         * Проигрыватель фраз в одном AudioContext: следующая начинается ровно
         * там, где закончилась предыдущая, поэтому между фразами нет провалов.
         * Очередь может расти на ходу (`push`): так ранняя озвучка отдаёт фразы
         * по мере того, как модель их пишет, не дожидаясь конца ответа.
         * Предзагрузка строго по индексам: очередь «сдвигом» дублировала блоки —
         * часть фраз играла дважды, часть терялась.
         * @param {number} generation
         * @param {object} preferences
         * @param {AbortController} abort
         * @returns {{ push: (list: string[]) => void, finish: () => void, done: Promise<void> }}
         */
        playQueue(generation, preferences, abort) {
          const context = controller.ensurePlayback()
          const request = (block) => controller.requestTts(block, preferences, abort)
          const blocks = []
          const cache = new Map()
          let closed = false
          let release
          const done = new Promise((resolve) => { release = resolve })
          const cancelled = () => runtime.speechCanceled || generation !== runtime.generation
          // Ждём следующую фразу стрима. Сторож: очередь, которую так и не
          // закрыли, не должна держать ход вечно.
          const waitForNext = async (position) => {
            const deadline = Date.now() + SPEECH_QUEUE_IDLE_MS
            while (!closed && blocks.length <= position) {
              if (cancelled()) return
              if (Date.now() > deadline) { closed = true; return }
              await delay(60)
            }
          }
          controller.stopPlaybackNodes()
          const marker = { paused: false }
          runtime.audio = marker
          runtime.audioCancel = () => { runtime.speechCanceled = true; controller.stopPlaybackNodes() }
          // Слушаем кодовое слово во время чтения: с переходом на AudioContext
          // этот вызов потерялся, и прервать ответ голосом было нельзя.
          void controller.startBarge()
          const prefetch = (position) => {
            if (position >= blocks.length || cache.has(position)) return
            cache.set(position, request(blocks[position]))
          }
          void (async () => {
            try {
              // Планируем буферы подряд: следующий начинается ровно там, где
              // закончился предыдущий, поэтому между фразами нет провалов.
              let cursor = context.currentTime + 0.08
              runtime.playCursor = cursor
              prefetch(0)
              prefetch(1)
              prefetch(2)
              const skipped = []
              for (let index = 0; ; index += 1) {
                if (cancelled()) return
                if (index >= blocks.length) {
                  // Очередь ещё открыта: ждём следующую фразу ранней озвучки.
                  if (closed) break
                  await waitForNext(index)
                  if (cancelled()) return
                  if (index >= blocks.length) {
                    if (closed) break
                    continue
                  }
                }
                let blob
                try {
                  blob = await cache.get(index)
                } catch {
                  // Повторяем один раз: сетевой сбой не должен съедать конец ответа.
                  try { blob = await request(blocks[index]) } catch { blob = null }
                }
                cache.delete(index)
                prefetch(index + 3)
                if (cancelled()) return
                if (!blob) { skipped.push(index); continue }
                let buffer
                try {
                  buffer = await context.decodeAudioData(await blob.arrayBuffer())
                } catch {
                  // Один битый блок не должен глушить весь ответ.
                  skipped.push(index)
                  continue
                }
                if (cancelled()) return
                const startAt = Math.max(cursor, context.currentTime + 0.02)
                const source = context.createBufferSource()
                source.buffer = buffer
                source.connect(runtime.playGain ?? context.destination)
                source.start(startAt)
                cursor = startAt + buffer.duration
                runtime.playCursor = cursor
                runtime.playNodes.push(source)
                store.set({ speakIndex: index + 1 })
              }
              // Пропущенные фразы пробуем ещё раз и ставим в хвост: лучше
              // прочитать их с запозданием, чем потерять конец ответа.
              for (const index of skipped) {
                if (cancelled()) return
                let buffer
                try {
                  const retry = await request(blocks[index])
                  buffer = await context.decodeAudioData(await retry.arrayBuffer())
                } catch {
                  store.set({ speakSkipped: (store.get().speakSkipped ?? 0) + 1 })
                  continue
                }
                const startAt = Math.max(cursor, context.currentTime + 0.02)
                const source = context.createBufferSource()
                source.buffer = buffer
                source.connect(runtime.playGain ?? context.destination)
                source.start(startAt)
                cursor = startAt + buffer.duration
                runtime.playCursor = cursor
                runtime.playNodes.push(source)
              }
              // Ждём, пока доиграет последний буфер. На паузе currentTime стоит —
              // это штатно, поэтому сторож срабатывает только на 20 секунд.
              let lastTime = -1
              let stillSince = 0
              while (!runtime.speechCanceled && generation === runtime.generation) {
                const now = context.currentTime
                if (now >= runtime.playCursor - 0.03) break
                if (now === lastTime) {
                  if (stillSince === 0) stillSince = Date.now()
                  if (Date.now() - stillSince > 20000) break
                } else {
                  stillSince = 0
                  lastTime = now
                }
                await delay(80)
              }
              if (!runtime.speechCanceled && generation !== runtime.generation) return
            } finally {
              if (runtime.ttsAbort === abort) runtime.ttsAbort = undefined
              if (runtime.audio === marker) runtime.audio = undefined
              runtime.audioCancel = undefined
              controller.stopPlaybackNodes()
              if (!runtime.speechCanceled) void controller.stopBarge()
              release()
            }
          })()
          return {
            push(list) {
              if (closed || cancelled()) return
              const from = blocks.length
              for (const block of list) blocks.push(block)
              // Новые фразы сразу уходят в предзагрузку: цикл проигрывания берёт
              // их из кэша и не ждёт синтеза на своём такте.
              for (let position = from; position < blocks.length; position += 1) prefetch(position)
              // Видно в статусе: сколько фраз ответа уже известно проигрывателю.
              store.set({ speakTotal: blocks.length })
            },
            finish() { closed = true },
            done,
          }
        },
        /**
         * Ранняя озвучка: проигрыватель открывается до финала, а фразы приходят
         * порциями из растущего текста (`feed`). Возвращает undefined, когда
         * раннее начало выключено или невозможно — тогда ответ читается целиком
         * после финала (см. `speak`).
         *
         * `after` — курсор опроса `/reply?stream=1`, `done` — поток закрылся.
         * @param {number} generation
         * @param {string} sessionId
         * @returns {Promise<{ sessionId: string, attemptId: string, after: number, done: boolean, feed: Function, finish: Function, stop: Function }|undefined>}
         */
        async beginEarlySpeech(generation, sessionId) {
          const preferences = store.get().preferences
          // Выключенная настройка — прежнее поведение: ждём финал целиком.
          if (preferences.speechStream === false || preferences.output !== 'voice') return undefined
          let context
          try { context = controller.ensurePlayback() } catch { return undefined }
          if (context.state === 'suspended') {
            try { await context.resume() } catch { /* нужен жест пользователя */ }
          }
          // Без жеста пользователя автовоспроизведение запрещено: раннее начало
          // всё равно не зазвучит, поэтому ждём финал и читаем его целиком.
          if (context.state !== 'running') return undefined
          runtime.speakCalls = (runtime.speakCalls ?? 0) + 1
          runtime.speechCanceled = false
          runtime.bargeEcho = 0
          runtime.bargeHistory = []
          runtime.bargePeak = 0
          runtime.bargeConfirmAt = 0
          runtime.spokenPrefix = ''
          runtime.earlyDeltas = 0
          runtime.earlyStartedAt = 0
          runtime.earlySpeechAt = 0
          store.set({ speakIndex: 0, speakTotal: 0, speakSkipped: 0 })
          const abort = new AbortController()
          runtime.ttsAbort = abort
          const player = controller.playQueue(generation, preferences, abort)
          const sessionKey = String(sessionId ?? '')
          const cursor = runtime.streamCursor
          // Курсор чужой сессии не подходит: `after` считается по её записям.
          const resumed = sessionKey !== '' && cursor.sessionId === sessionKey
          const early = {
            sessionId: sessionKey,
            // Смена `attemptId` ниже означает новую попытку в этом же ходе.
            attemptId: resumed ? cursor.attemptId : '',
            // Запись, которую озвучили в прошлом ходе: её пропускаем, хотя хост
            // держит её ещё пять минут.
            skipAttempt: resumed && cursor.settled === true ? cursor.attemptId : '',
            after: resumed ? cursor.after : 0,
            emptyPolls: 0,
            done: false,
            /**
             * Озвучить новую порцию накопленного текста. Готовые фразы уходят в
             * проигрыватель сразу, обрубок остаётся до следующей порции или до
             * финала: `spokenPrefix` дополняется ровно отправленным.
             * @param {string} partial
             * @param {boolean} final
             */
            feed(partial, final) {
              const text = String(partial ?? '')
              if (text === '') return
              if (generation !== runtime.generation || runtime.speechCanceled) return
              if (runtime.earlyStartedAt === 0) runtime.earlyStartedAt = Date.now()
              runtime.earlyDeltas += 1
              const step = earlySpeechStep(text, runtime.spokenPrefix, { final: final === true })
              runtime.spokenPrefix = step.said
              if (step.chunk === '') return
              const blocks = splitSpeechBlocks(cleanForSpeech(step.chunk))
              if (blocks.length === 0) return
              if (runtime.earlySpeechAt === 0) {
                runtime.earlySpeechAt = Date.now()
                // Первая фраза уже звучит: фаза «говорю» и прерывание голосом
                // включаются так же, как в обычной озвучке.
                store.set({ phase: 'speaking' })
                void controller.startBarge()
              }
              player.push(blocks)
            },
            /** Финал: досказать остаток и дождаться, пока доиграет очередь. */
            async finish(text) {
              early.feed(text, true)
              controller.settleStreamCursor(early)
              player.finish()
              await player.done
            },
            /** Ранняя озвучка больше не нужна: очередь закрывается пустой. */
            stop() {
              controller.settleStreamCursor(early)
              player.finish()
            },
          }
          return early
        },
        requestTts(text, preferences, abort) {
          return apiFetch(`${BASE}/tts`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              text,
              voice: preferences.voice,
              provider: 'silero',
              speed: preferences.speed,
              pauses: preferences.pauses,
            }),
            signal: abort.signal,
          }).then((response) => {
            // 413 — фраза не влезла в лимит тела: подсказка понятнее кода.
            if (response.status === 413) {
              const tooLong = store.get().strings.tooLong
              controller.notice(tooLong)
              throw new Error(tooLong)
            }
            if (!response.ok) throw new Error(String(response.status))
            return response.blob()
          })
        },
        playBlob(blob, generation, more = false) {
          return new Promise((resolve, reject) => {
            if (generation !== runtime.generation) { resolve(); return }
            const url = URL.createObjectURL(blob)
            const audio = new Audio(url)
            let pausedSince = 0
            const guard = setInterval(() => {
              if (runtime.audio !== audio || audio.ended) { clearInterval(guard); return }
              if (!audio.paused) { pausedSince = 0; return }
              // Пауза из-за голосового прерывания — штатная, её не трогаем.
              if (runtime.bargeCapture) { pausedSince = 0; return }
              if (pausedSince === 0) pausedSince = Date.now()
              if (Date.now() - pausedSince > 15000) {
                // Воспроизведение зависло: завершаем, чтобы фаза не залипла.
                clearInterval(guard)
                runtime.audioCancel?.(new DOMException('canceled', 'AbortError'))
                return
              }
              audio.play().catch(() => undefined)
            }, 2000)
            const cleanup = () => {
              clearInterval(guard)
              if (runtime.audio === audio) runtime.audio = undefined
              runtime.audioCancel = undefined
              URL.revokeObjectURL(url)
              if (!more) void controller.stopBarge()
            }
            runtime.audio = audio
            runtime.audioCancel = (error) => { cleanup(); reject(error) }
            audio.onended = () => { cleanup(); resolve() }
            audio.onerror = () => { cleanup(); reject(new Error('audio playback failed')) }
            audio.play().then(() => { void controller.startBarge() }).catch((error) => { cleanup(); reject(error) })
          })
        },
        stopSpeaking() {
          runtime.speechCanceled = true
          void controller.stopBarge()
          try { runtime.ttsAbort?.abort() } catch { /* already aborted */ }
          runtime.ttsAbort = undefined
          controller.stopPlaybackNodes()
          if (runtime.audio) {
            runtime.audioCancel?.(new DOMException('canceled', 'AbortError'))
            runtime.audio = undefined
            runtime.audioCancel = undefined
          }
        },
        async afterFailure(sessionId) {
          const strings = store.get().strings
          store.set({ phase: 'idle' })
          runtime.wakeNextAt = Date.now() + 400
          // Активация по имени: имя услышали, а команду — нет. Спрашиваем вслух
          // (или текстом) и слушаем ещё раз, вместо тихого завершения.
          if (runtime.wakeFollowUp) {
            const env = runtime.envs.get(sessionId) ?? controller.lastEnv
            if (env && runtime.wakeFollowAttempts < 2) {
              runtime.wakeFollowAttempts += 1
              // Имя услышали, а команду — нет: отвечаем голосом «да, я слушаю»
              // (как Алиса) и только потом снова открываем запись.
              const prompt = pickListeningPrompt(strings)
              if (store.get().preferences.output === 'voice') {
                try { await controller.speak(prompt, runtime.generation) } catch { /* без озвучки */ }
              } else {
                controller.notice(prompt)
              }
              if (runtime.wakeFollowUp && !runtime.pending && !store.get().enabled) {
                await delay(500)
                await controller.startRecording(env)
                return
              }
            }
            runtime.wakeFollowUp = false
            runtime.wakeFollowAttempts = 0
          }
          if (!store.get().enabled) return
          runtime.emptyAttempts += 1
          if (runtime.emptyAttempts >= EMPTY_LIMIT) {
            runtime.emptyAttempts = 0
            store.set({ enabled: false })
            controller.notice(strings.noSpeechStopped)
            return
          }
          if (store.get().preferences.mode !== 'continuous') return
          const env = runtime.envs.get(sessionId)
          if (!env) return
          const generation = runtime.generation
          await delay(1200)
          if (generation !== runtime.generation || !store.get().enabled || env.running) return
          void controller.startRecording(env)
        },
        /**
         * Единый сброс состояния записи: префикс из кольцевого буфера, таймер
         * VAD, признак хостового VAD, счётчик речевых тактов и вердикт
         * непроверенной активации. Вызывается на любом выходе из записи —
         * удачном, пустом, коротком, отменённом и при полной остановке.
         *
         * `generation` — поколение снимаемой записи. Если за это время уже
         * стартовала следующая (afterFailure, повторная активация по имени),
         * её префикс и таймер трогать нельзя: они чужие.
         */
        resetRecordingState(generation) {
          if (generation !== undefined && generation !== runtime.generation) return
          runtime.prefixPcm = undefined
          runtime.prefixUsed = false
          // Вердикт относится к снятой записи: следующая начинается с чистого листа.
          runtime.wakeUnverified = false
          runtime.recVoicedMs = 0
          runtime.recStartedAt = 0
          clearInterval(runtime.vadTimer)
          runtime.vadTimer = undefined
          runtime.recHost = undefined
        },
        async cancelListening() {
          runtime.generation += 1
          runtime.followUpListen = false
          void controller.stopWake()
          try { runtime.transcribeAbort?.abort() } catch { /* already aborted */ }
          runtime.transcribeAbort = undefined
          const capture = runtime.capture
          runtime.capture = undefined
          runtime.captureSession = ''
          controller.resetRecordingState()
          store.set({ phase: 'idle', level: 0 })
          if (capture) await capture.dispose()
        },
        async stopAll() {
          runtime.generation += 1
          clearTimeout(runtime.turnTimer)
          clearTimeout(runtime.watchdogTimer)
          try { runtime.transcribeAbort?.abort() } catch { /* already aborted */ }
          runtime.transcribeAbort = undefined
          runtime.pending = undefined
          runtime.speechCanceled = true
          runtime.followUpListen = false
          runtime.voiceTurn = false
          void controller.stopThinkListen()
          store.set({ enabled: false, phase: 'idle', level: 0, activeSession: '' })
          controller.stopSpeaking()
          void controller.stopWake()
          runtime.wakeNextAt = Date.now() + 400
          const capture = runtime.capture
          runtime.capture = undefined
          runtime.captureSession = ''
          // Та же причина, что и в cancelListening: гасим запись целиком,
          // включая префикс — он не должен пережить остановку.
          controller.resetRecordingState()
          if (capture) await capture.dispose()
        },
        tap(env) {
          const state = store.get()
          if (state.phase === 'starting') { void controller.stopAll(); return }
          if (state.phase === 'listening') { void controller.finish(env.sessionId, runtime.generation); return }
          if (state.phase === 'speaking') {
            controller.stopSpeaking()
            void controller.startRecording(env)
            return
          }
          if (state.phase === 'thinking' || state.phase === 'transcribing') {
            void controller.stopAll()
            return
          }
          if (state.preferences.mode === 'hold') { void controller.startRecording(env); return }
          if (state.preferences.mode === 'continuous') {
            if (state.enabled) { void controller.stopAll(); return }
            store.set({ enabled: true })
            void controller.startRecording(env)
            return
          }
          void controller.startRecording(env)
        },
        stop(env) {
          if (env) controller.lastEnv = env
          void controller.stopAll()
        },
        async testVoice(text) {
          controller.clearMessages()
          store.set({ phase: 'speaking' })
          try {
            await controller.speak(text, runtime.generation)
          } finally {
            if (store.get().phase === 'speaking') store.set({ phase: 'idle' })
            void controller.refreshEngine()
          }
        },
        releaseSession(sessionId) {
          if (runtime.captureSession === sessionId) void controller.cancelListening()
          if (store.get().activeSession === sessionId) void controller.stopAll()
        },
        /** Короткий отчёт о состоянии для /voice-dialog/status. */
        diagnose() {
          const state = store.get()
          const env = controller.lastEnv
          return `phase=${state.phase} mic=${state.preferences.micOn === true} wake=${state.wakeListening} pk=${(runtime.wakePeak ?? 0).toFixed(3)}` + ` brg=${runtime.bargeStarts ?? 0}/${runtime.bargeHits ?? 0}/${(runtime.bargeBest ?? 0).toFixed(2)} bg=${runtime.bargeGated ?? 0}/${runtime.bargeScores ?? 0}` + ` hit=${runtime.wakeHits}/${String(runtime.wakeHitSource ?? '').slice(0, 5)}/${(runtime.wakeHitScore ?? 0).toFixed(2)} asr=${runtime.wakeAsrRejects ?? 0} vt=${String(runtime.wakeVerifyText ?? '').slice(0, 12)}`
            + ` out=${store.get().preferences.output} actx=${runtime.audioContext?.state ?? 'none'} gain=${(runtime.playGain?.gain?.value ?? -1).toFixed(2)} mute=${Boolean(runtime.speechCanceled)}`
            + ` spkN=${runtime.speakCalls ?? 0}`
            // Ранняя озвучка: сколько порций текста пришло до финала и через
            // сколько миллисекунд после первой из них зазвучала первая фраза.
            + ` st=${runtime.earlyDeltas ?? 0}/${Math.max(0, (runtime.earlySpeechAt || 0) - (runtime.earlyStartedAt || 0))}`
            + ` run=${env ? env.running === true : 'none'} pend=${Boolean(runtime.pending)}`
            // Подтверждения: сколько действий ждёт ответа — по этой строке
            // видно, что опрос очереди живой и плашка не пустая.
            + ` ap=${Array.isArray(state.pendingApprovals) ? state.pendingApprovals.length : 0}`
            + ` aud=${Boolean(runtime.audio)} tts=${Boolean(runtime.ttsAbort)}`
            + ` cap=${Boolean(runtime.capture)} wcap=${Boolean(runtime.wakeCapture)}`
            + ` busy=${Boolean(runtime.wakeBusy)} next=${Math.max(0, Math.round((runtime.wakeNextAt - Date.now()) / 1000))}`
            + ` starts=${runtime.wakeStarts} fails=${runtime.wakeFails} resp=${runtime.wakeResponses} lag=${runtime.wakeLagMs ?? 0} stall=${runtime.wakeStalls ?? 0} pre=${Boolean(runtime.prefixPcm)}`
            + ` unv=${runtime.unvSends ?? 0} preDrop=${runtime.preDrops ?? 0}`
            + ` spk=${state.speakIndex ?? 0}/${state.speakTotal ?? 0}` + ` skip=${state.speakSkipped ?? 0}` + ` bpk=${(runtime.bargePeak ?? 0).toFixed(3)} echo=${(runtime.bargeEcho ?? 0).toFixed(3)} bsc2=${runtime.bargeScores ?? 0}/${(runtime.bargeBest ?? 0).toFixed(2)} berr=${String(runtime.bargeError ?? "").slice(0, 24)}` + ` ctx=${runtime.wakeCapture?.context?.state ?? 'none'} lvl=${state.level.toFixed(2)}`
            + ` el=${Math.round((Date.now() - (runtime.wakeStartedAt || Date.now())) / 1000)} ring=${(runtime.wakeRing.samples / 16000).toFixed(1)}s segs=${runtime.wakeSegs} smp=${runtime.wakeSegSamples} segtxt=${runtime.wakeSegText}` + ` hits=${runtime.wakeHits} calls=${runtime.wakeCalls} peak=${runtime.wakePeak.toFixed(3)} sr=${runtime.wakeCapture?.context?.sampleRate ?? 0} txt=${(runtime.wakeLastText || '').slice(0, 30)}` + ` host=${runtime.wakeHost ? (runtime.wakeHost.speech ? 'sp' : 'sil') + '/' + runtime.wakeHost.silenceMs : 'none'}`
            + ` err=${String(state.error).slice(0, 40)} cerr=${String(runtime.lastCaptureError ?? '').slice(0, 32)}`
        },
        /**
         * Сторож застрявшей фазы: если запись не идёт, звука нет и ответ не
         * ждётся, а фаза всё ещё не idle — возвращаемся в покой и снова
         * включаем прослушивание имени. Иначе один сбой навсегда глушит
         * активацию по слову.
         */
        watchdog() {
          return setInterval(() => {
            controller.refreshWakeHealth()
            const state = store.get()
            if (state.phase === 'idle') { runtime.stuckPhase = ''; runtime.stuckSince = 0; return }
            if (runtime.capture || runtime.starting || runtime.pending || runtime.ttsAbort || runtime.audio) {
              runtime.stuckPhase = ''
              runtime.stuckSince = 0
              return
            }
            if (runtime.stuckPhase !== state.phase) {
              runtime.stuckPhase = state.phase
              runtime.stuckSince = Date.now()
              return
            }
            if (Date.now() - runtime.stuckSince < 20000) return
            runtime.stuckPhase = ''
            runtime.stuckSince = 0
            // Тумблер принадлежит пользователю: раньше сторож гасил enabled, и
            // голос пропадал до ручного включения («вслух перестал отвечать»).
            // Теперь только снимаем застрявшее ожидание ответа и возвращаем
            // прослушивание имени.
            runtime.pending = undefined
            runtime.speechCanceled = false
            runtime.wakeNextAt = 0
            store.set({ phase: 'idle', level: 0 })
            void controller.ensureWake()
          }, 2000)
        },
        /**
         * Честное «не слышу» для кнопки микрофона: тумблер включён, а поток
         * прослушивания имени не держится. Считаем это только по сторожу раз в
         * две секунды и только когда тишина длится не меньше WAKE_STALL_MS:
         * короткие паузы между циклами (стоп прослушивания перед записью,
         * ответ, перезапуск) глухотой не считаются, иначе кнопка мигала бы
         * предупреждением между ходами.
         *
         * Состояние берём из стора, а не из внутренних флагов: попытки открыть
         * микрофон идут фоном, и по ним «тишина» дёргалась бы на каждом такте.
         */
        refreshWakeHealth() {
          const state = store.get()
          const healthy = state.preferences.micOn !== true
            || state.preferences.wakeEnabled !== true
            || state.phase !== 'idle'
            || state.wakeListening === true
          if (healthy) {
            runtime.stalledSince = 0
            if (state.micStalled === true) store.set({ micStalled: false })
            return
          }
          if (!runtime.stalledSince) { runtime.stalledSince = Date.now(); return }
          if (Date.now() - runtime.stalledSince < WAKE_STALL_MS) return
          if (state.micStalled !== true) store.set({ micStalled: true })
        },
      }
      // Токен не приняли даже после нового рукопожатия: HTTP-слой просит
      // показать это один раз, текст берём из словаря текущей локали.
      reconnectNotice = () => { controller.notice(store.get().strings.reconnect) }
      return controller
    }

    // Пиктограмма ассистента по референсу: крупная голова капибары, маленькие
    // ушки, вихор темени, сонные глаза, ноздри и длинная линия носа с галочкой.
    // Только штрих currentColor — без рамки и плашек, поэтому знак совпадает
    // по размеру и весу с остальными иконками интерфейса.
    // `muted` перечёркивает значок: микрофон выключен.
    let capybaraMaskSeq = 0

    function CapybaraIcon({ size = 18, muted = false }) {
      const maskRef = useRef(undefined)
      if (!maskRef.current) {
        capybaraMaskSeq += 1
        maskRef.current = `voice-dialog-capybara-${capybaraMaskSeq}`
      }
      const maskId = maskRef.current
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
        h('defs', null,
          h('mask', { id: maskId, maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: 24, height: 24 },
            h('rect', { x: 0, y: 0, width: 24, height: 24, fill: '#fff' }),
            h('circle', { cx: 5.5, cy: 6.3, r: 1.8, fill: '#000' }),
            h('circle', { cx: 18.5, cy: 6.3, r: 1.8, fill: '#000' }))),
        h('g', { mask: `url(#${maskId})` },
          h('path', {
            d: 'M12 5.8C14.6 5.45 16.6 6.05 18 7.4C20.4 9.4 21.7 12 22 14.8C22.3 17.9 21.1 21 18.7 22.2C16.7 23.1 14.3 23.35 12 23.35C9.7 23.35 7.3 23.1 5.3 22.2C2.9 21 1.7 17.9 2 14.8C2.3 12 3.6 9.4 6 7.4C7.4 6.05 9.4 5.45 12 5.8Z',
            stroke: 'currentColor', strokeWidth: 1.5, strokeLinejoin: 'round',
          })),
        h('circle', { cx: 5.5, cy: 6.3, r: 1.9, stroke: 'currentColor', strokeWidth: 1.5 }),
        h('circle', { cx: 18.5, cy: 6.3, r: 1.9, stroke: 'currentColor', strokeWidth: 1.5 }),
        h('path', {
          d: 'M11.55 6.05L11.95 5.15M12.45 6.05L12.05 5.15',
          stroke: 'currentColor', strokeWidth: 1.15, strokeLinecap: 'round',
        }),
        h('path', {
          d: 'M7.3 12.77Q8.8 13.83 10.3 12.77',
          stroke: 'currentColor', strokeWidth: 1.45, strokeLinecap: 'round',
        }),
        h('path', {
          d: 'M13.7 12.77Q15.2 13.83 16.7 12.77',
          stroke: 'currentColor', strokeWidth: 1.45, strokeLinecap: 'round',
        }),
        h('ellipse', { cx: 10.85, cy: 15.33, rx: 0.27, ry: 0.43, fill: 'currentColor' }),
        h('ellipse', { cx: 13.15, cy: 15.33, rx: 0.27, ry: 0.43, fill: 'currentColor' }),
        h('path', {
          d: 'M12 15.6V18.9M12 18.9l-.38.3M12 18.9l.38.3',
          stroke: 'currentColor', strokeWidth: 1, strokeLinecap: 'round',
        }),
        // Крест-накрест: микрофон выключен.
        muted ? h('path', {
          d: 'M4.2 19.8L19.8 4.2M4.2 4.2L19.8 19.8',
          stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round',
        }) : null)
    }

    function StopIcon({ size = 16 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': true },
        h('rect', { x: 6, y: 6, width: 12, height: 12, rx: 2.5, fill: 'currentColor' }))
    }

    function SpeakerIcon({ size = 16 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
        h('path', {
          d: 'M2.9 9.4h3.4L10.6 5.9v12.2L6.3 14.6H2.9Z',
          stroke: 'currentColor', strokeWidth: 1.6, strokeLinejoin: 'round', strokeLinecap: 'round',
        }),
        h('path', { d: 'M13.5 8.9a4.6 4.6 0 0 1 0 6.2', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }),
        h('path', { d: 'M16.4 6.2a8 8 0 0 1 0 11.6', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }))
    }

    function SpeakerOffIcon({ size = 16 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
        h('path', {
          d: 'M2.9 9.4h3.4L10.6 5.9v12.2L6.3 14.6H2.9Z',
          stroke: 'currentColor', strokeWidth: 1.6, strokeLinejoin: 'round', strokeLinecap: 'round',
        }),
        h('path', { d: 'M14.4 9.3 19.6 14.7M19.6 9.3 14.4 14.7', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }))
    }

    const buttonBase = {
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6,
      border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-1)',
      color: 'var(--dsw-alias-label-primary)', borderRadius: 8, cursor: 'pointer',
      font: 'inherit', lineHeight: 1.2,
    }

    /** Короткий текст для плашки: одна строка, не длиннее HUD_TEXT_LIMIT. */
    function hudSnippet(text) {
      const value = String(text ?? '').replace(/\s+/g, ' ').trim()
      if (value === '') return ''
      return value.length > HUD_TEXT_LIMIT ? `${value.slice(0, HUD_TEXT_LIMIT - 1)}…` : value
    }

    /** Подставить значение в строку словаря: `{n}` / `{s}`. */
    function fill(template, value) {
      return String(template ?? '').replace(/\{(?:n|s)\}/g, String(value))
    }

    /** Вкладка скрыта: опрос очереди и плашка в этом состоянии бессмысленны. */
    function isHidden() {
      try { return typeof document !== 'undefined' && document.visibilityState === 'hidden' }
      catch { return false }
    }

    /**
     * Подписка на возврат вкладки: очередь перечитывается сразу, а не через
     * тик опроса. Без DOM (тесты, SSR) — пустая уборка.
     * @param {() => void} handler
     * @returns {() => void} уборка
     */
    function watchVisibility(handler) {
      const remove = () => {}
      try {
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return remove
        document.addEventListener('visibilitychange', handler)
        return () => { try { document.removeEventListener('visibilitychange', handler) } catch { /* уже снят */ } }
      } catch { return remove }
    }

    /** Описание действия в плашке: одна строка, не длиннее APPROVAL_TEXT_LIMIT. */
    function approvalSnippet(text) {
      const value = String(text ?? '').replace(/\s+/g, ' ').trim()
      if (value === '') return ''
      return value.length > APPROVAL_TEXT_LIMIT ? `${value.slice(0, APPROVAL_TEXT_LIMIT - 1)}…` : value
    }

    /**
     * Живые ожидающие подтверждения. Хост убирает истёкшие из своей очереди,
     * но между опросами клиент держит старый снимок и не должен показывать
     * вопрос, на который уже нельзя ответить.
     * @param {object} state снимок стора
     * @param {number} [now]
     * @returns {object[]}
     */
    function liveApprovals(state, now) {
      const actions = Array.isArray(state?.pendingApprovals) ? state.pendingApprovals : []
      const at = Number.isFinite(now) ? now : Date.now()
      return actions.filter((action) => {
        if (!action || action.id === undefined) return false
        const expiresAt = Number(action.expiresAt)
        return !Number.isFinite(expiresAt) || expiresAt > at
      })
    }

    /** Остаток времени действия в секундах; undefined — срока нет. */
    function secondsLeft(expiresAt, now) {
      const value = Number(expiresAt)
      if (!Number.isFinite(value)) return undefined
      return Math.max(0, Math.ceil((value - now) / 1000))
    }

    /**
     * Снимок первого ожидающего подтверждения для плашки: само действие, его
     * номер в очереди, тир, сколько ещё ждёт и сколько секунд осталось.
     * @param {object} state снимок стора
     * @returns {{ action: object, number: number, extra: number, tier: string, seconds: number|undefined }|undefined}
     */
    function approvalView(state) {
      const now = Number.isFinite(state?.approvalNow) && state.approvalNow > 0 ? state.approvalNow : Date.now()
      const actions = Array.isArray(state?.pendingApprovals) ? state.pendingApprovals : []
      const live = liveApprovals(state, now)
      if (live.length === 0) return undefined
      const action = live[0]
      const index = actions.indexOf(action)
      return {
        action,
        number: index >= 0 ? index + 1 : 1,
        extra: live.length - 1,
        tier: String(action.tier ?? ''),
        seconds: secondsLeft(action.expiresAt, now),
      }
    }

    // Голосовой ответ «да/нет» на вопрос подтверждения. Разбор консервативный:
    // фраза принимается, только если целиком собрана из слов ответа. Иначе
    // «открой блокнот» при ожидающем действии ушло бы не в чат, а в очередь
    // разрешений — то есть команда была бы съедена.
    const DECISION_CORE = new Set([
      'да', 'нет', 'неа', 'ага', 'угу', 'ок', 'окей', 'ok', 'yes', 'no', 'nope', 'yeah',
      'отмена', 'отменить', 'отменяю', 'cancel',
      'всегда', 'все', 'all', 'always',
      'разрешить', 'запретить', 'подтвердить', 'принять', 'отклонить',
      'подтверждаю', 'разрешаю', 'запрещаю', 'отклоняю', 'одобряю', 'принимаю',
      'approve', 'deny', 'confirm', 'allow',
    ])
    // Явные глаголы согласия/отказа: только они разрешают длинную фразу.
    const DECISION_STRONG = new Set([
      'подтверждаю', 'разрешаю', 'запрещаю', 'отклоняю', 'одобряю', 'принимаю',
      'approve', 'deny', 'confirm',
    ])
    // Слова-обёртки, которые не меняют смысл ответа: «да, всё верно».
    const DECISION_FILLERS = new Set([
      'не', 'надо', 'нужно', 'можно', 'пожалуйста', 'пожалуиста', 'ну', 'так',
      'хорошо', 'ладно', 'конечно', 'верно', 'точно', 'спасибо', 'это', 'то',
      'действие', 'номер', 'подтверждение', 'please',
    ])
    // Названный номер действия: «номер два», «второй», «3».
    const ORDINAL_WORDS = {
      1: 1, один: 1, первый: 1, первое: 1, first: 1,
      2: 2, два: 2, две: 2, второй: 2, второе: 2, second: 2,
      3: 3, три: 3, третий: 3, третье: 3, third: 3,
      4: 4, четыре: 4, четвертый: 4, четвертое: 4, fourth: 4,
      5: 5, пять: 5, пятый: 5, пятое: 5, fifth: 5,
    }
    // Фразы длиннее этого числа слов принимаются только с явным глаголом.
    const DECISION_MAX_WORDS = 4
    // Код подтверждения: ровно четыре цифры в слове фразы.
    const CODE_WORD = /^\d{4}$/

    /** Слова фразы в нижнем регистре без пунктуации и «ё». */
    function decisionWords(text) {
      const normalized = String(text ?? '').toLowerCase().replace(/ё/g, 'е')
        .replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
      return normalized === '' ? [] : normalized.split(' ')
    }

    /** Похоже ли распознанное на ответ «да/нет» ожидающему подтверждению. */
    function looksLikeDecision(text) {
      const words = decisionWords(text)
      if (words.length === 0) return false
      // Незнакомое слово — это команда, а не ответ: её место в чате.
      for (const word of words) {
        if (DECISION_CORE.has(word) || DECISION_FILLERS.has(word)) continue
        if (ORDINAL_WORDS[word] !== undefined) continue
        // Код подтверждения («да, 4821») — часть ответа, а не команда.
        if (CODE_WORD.test(word)) continue
        return false
      }
      if (words.length > DECISION_MAX_WORDS && !words.some((word) => DECISION_STRONG.has(word))) return false
      return words.some((word) => DECISION_CORE.has(word) || ORDINAL_WORDS[word] !== undefined)
    }

    /**
     * Код подтверждения, названный цифрами. Словами («четыре восемь два один»)
     * не разбираем: распознавание приходит цифрами, а угадывание кода опаснее
     * повторного вопроса.
     * @param {string} text
     * @returns {string} четыре цифры или ''
     */
    function decisionCodeIn(text) {
      const match = String(text ?? '').match(/(?<!\d)\d{4}(?!\d)/)
      return match === null ? '' : match[0]
    }

    /**
     * Номер действия, названный в фразе. undefined — номер не назван, и ответ
     * относится к первому ожидающему.
     * @returns {number|undefined}
     */
    function decisionTargetNumber(text) {
      for (const word of decisionWords(text)) {
        const value = ORDINAL_WORDS[word]
        if (value !== undefined) return value
      }
      return undefined
    }

    /**
     * Что микрофон делает прямо сейчас. Раньше синий цвет значил только
     * «включён», хотя микрофон мог быть глухим, занятым записью или чтением.
     * @param {object} state снимок стора
     * @returns {'off' | 'waiting' | 'deaf' | 'active' | 'on'}
     */
    function micState(state) {
      if (state.preferences.micOn !== true) return 'off'
      if (state.phase !== 'idle') return 'active'
      if (state.wakeListening) return 'waiting'
      // Включён, а прослушивания нет дольше пары секунд (сторож): поток не
      // открылся. Честное «не слышу» вместо «синяя — значит всё хорошо».
      // Короткие переходные паузы (конец записи, чтение ответа) сюда не
      // попадают: сторож ставит флаг только когда тишина затянулась.
      return state.micStalled === true ? 'deaf' : 'on'
    }

    /** Подпись кнопки микрофона соответствует её состоянию, а не тумблеру. */
    function micTitle(strings, state) {
      const mode = micState(state)
      if (mode === 'off') return strings.micOffTitle
      if (mode === 'deaf') return strings.micDeafTitle
      if (mode === 'active') return strings.micPhaseTitles?.[state.phase] ?? strings.micWaitingTitle
      if (mode === 'waiting') return strings.micWaitingTitle
      return strings.micOnTitle
    }

    /** Фазы, во время которых человеку полезно видеть, что именно услышали. */
    const HUD_PHASE_KEYS = {
      starting: 'hudStarting',
      listening: 'hudRecording',
      transcribing: 'hudTranscribing',
      thinking: 'hudThinking',
      speaking: 'hudSpeaking',
    }
    const HUD_HEARD_PHASES = new Set(['starting', 'listening', 'transcribing'])

    /**
     * Что показать в плашке. Одна плашка, без накопления: сначала ожидающее
     * подтверждение (на него нужно ответить), потом ошибка, потом активная
     * фаза, потом разовое сообщение.
     * @returns {{ tone: 'approval'|'error'|'active'|'notice', text: string, detail: string, stop: boolean, approval?: object } | undefined}
     */
    function hudView(state) {
      const strings = state.strings
      // Подтверждение выше остальных сообщений: агент стоит и ждёт ответа,
      // и без плашки вопрос вообще не виден.
      const approval = approvalView(state)
      if (approval) return { tone: 'approval', text: '', detail: '', stop: false, approval }
      const error = String(state.error ?? '').trim()
      if (error !== '') return { tone: 'error', text: error, detail: '', stop: false }
      const phaseKey = HUD_PHASE_KEYS[state.phase]
      const phaseText = phaseKey ? String(strings[phaseKey] ?? '') : ''
      if (phaseText !== '') {
        const heard = hudSnippet(state.wakeText)
        const notice = String(state.notice ?? '').trim()
        return {
          tone: 'active',
          text: phaseText,
          detail: heard !== '' && HUD_HEARD_PHASES.has(state.phase) ? `${strings.hudHeard}: ${heard}` : notice,
          stop: state.phase === 'speaking',
        }
      }
      const notice = String(state.notice ?? '').trim()
      if (notice !== '') return { tone: 'notice', text: notice, detail: '', stop: false }
      const note = String(state.hudNote ?? '').trim()
      if (note !== '') return { tone: 'notice', text: note, detail: '', stop: false }
      return undefined
    }

    /**
     * Оформление интерактивных элементов: видимый фокус, наведение и индикатор
     * активности. Отдельный <style>, потому что `:focus-visible` и `:hover`
     * нельзя выразить инлайновым style; цвета — только токены темы.
     */
    const UI_STYLES = `
[data-vd-control] { background: transparent; outline: none; transition: background-color 120ms ease-out; }
[data-vd-control]:hover { background: var(--dsw-alias-interactive-bg-hover); }
[data-vd-control]:active { background: var(--dsw-alias-interactive-bg-hover-solid); }
[data-vd-control]:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
[data-vd-control][data-vd-state='deaf']:focus-visible { outline-color: var(--dsw-alias-state-warn-primary); }
@keyframes vd-breathe { 0%, 100% { opacity: 1 } 50% { opacity: .35 } }
[data-vd-active]::after {
  content: ''; position: absolute; right: 2px; bottom: 2px; width: 6px; height: 6px;
  box-sizing: border-box; border-radius: 50%;
  background: var(--dsw-alias-brand-primary);
  box-shadow: 0 0 0 2px var(--dsw-alias-bg-layer-1);
  animation: vd-breathe 1400ms ease-in-out infinite;
}
[data-vd-hud-dot] { flex: 0 0 auto; width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-brand-primary); animation: vd-breathe 1400ms ease-in-out infinite; }
[data-vd-hud-dot='error'] { background: var(--dsw-alias-state-error-primary); animation: none; }
[data-vd-hud-dot='notice'] { background: var(--dsw-alias-label-secondary); animation: none; }
[data-vd-hud-dot='warn'] { background: var(--dsw-alias-state-warn-primary); animation: none; }
@media (prefers-reduced-motion: reduce) {
  [data-vd-active]::after, [data-vd-hud-dot] { animation: none; }
  [data-vd-control] { transition: none; }
}
`

    /**
     * Один <style> на страницу: повторная загрузка плагина не плодит копии.
     * @returns {() => void} уборка
     */
    function installUiStyles() {
      const remove = () => {}
      try {
        if (typeof document === 'undefined' || !document.head || typeof document.createElement !== 'function') return remove
        if (document.getElementById('voice-dialog-ui-styles')) return remove
        const style = document.createElement('style')
        style.id = 'voice-dialog-ui-styles'
        style.textContent = UI_STYLES
        document.head.appendChild(style)
        return () => { try { style.remove() } catch { /* уже убран */ } }
      } catch { return remove }
    }

    function MicButton(props) {
      const { controller, sessionId, inputActions, useSession, useInput, useSessionStatus } = props
      const state = useStore(controller.store)
      const strings = state.strings
      const draft = useInput(value => value.draft)
      const inputPhase = useInput(value => value.phase)
      const running = useSession(value => value.running)
      const status = useSessionStatus(value => value.get(sessionId))
      const env = {
        sessionId, inputActions, draft, inputPhase, running,
        pendingInteraction: Boolean(status && status.pendingInteraction),
      }
      const envRef = useRef(env)
      envRef.current = env

      useEffect(() => {
        controller.observe(envRef.current)
      })

      useEffect(() => {
        const onVisibility = () => {
          if (document.visibilityState === 'hidden') return
          if (controller.store.get().preferences.micOn === true) void controller.ensureWake()
        }
        document.addEventListener('visibilitychange', onVisibility)
        return () => { document.removeEventListener('visibilitychange', onVisibility) }
      }, [])

      useEffect(() => () => { controller.releaseSession(sessionId) }, [sessionId])

      // Морда капибары — только тумблер микрофона: включить или выключить
      // прослушивание имени. Никаких записей, удержаний и панелей.
      const micOn = state.preferences.micOn === true
      const toggle = () => {
        try {
          controller.toggleMic()
        } catch (error) {
          controller.fail(`${state.strings.engineError}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      const onKeyDown = (event) => {
        if (event.key !== ' ' && event.key !== 'Enter') return
        event.preventDefault()
        toggle()
      }

      // Три состояния вместо двух: выключен, жду имя, работаю (запись,
      // распознавание, ответ, чтение). Плюс честное «не слышу», когда тумблер
      // включён, а прослушивание не поднялось.
      const mode = micState(state)
      const title = micTitle(strings, state)
      const color = mode === 'off' ? 'var(--dsw-alias-label-secondary)'
        : mode === 'deaf' ? 'var(--dsw-alias-state-warn-primary)'
          : 'var(--dsw-alias-brand-primary)'
      return h('button', {
        type: 'button',
        title,
        'aria-label': title,
        'aria-pressed': micOn,
        'data-dsh-plugin': '@local/voice-dialog',
        'data-vd-control': '',
        'data-vd-state': mode,
        // Пульсирующая точка появляется только у активной работы и не меняет
        // размер кнопки: иконка остаётся 20 px в 28×28.
        'data-vd-active': mode === 'active' ? '' : undefined,
        onClick: toggle,
        onKeyDown,
        style: {
          ...buttonBase,
          // Фон и обводку фокуса рисует stylesheet: инлайновый background
          // перебил бы :hover, а :focus-visible инлайном не выражается.
          background: undefined,
          position: 'relative',
          width: 28,
          height: 28,
          padding: 0,
          border: 'none',
          color,
        },
      },
      h(CapybaraIcon, { size: 20, muted: mode === 'off' }))
    }

    /**
     * Динамик рядом с микрофоном: включает и выключает озвучку ответов.
     * Состояние то же, что у настройки «Способ ответа» во вкладке «Ассистент».
     */
    function SpeakerButton(props) {
      const { controller } = props
      const state = useStore(controller.store)
      const strings = state.strings
      const voice = state.preferences.output === 'voice'
      return h('button', {
        type: 'button',
        title: voice ? strings.voiceOn : strings.voiceOff,
        'aria-label': voice ? strings.voiceOn : strings.voiceOff,
        'aria-pressed': voice,
        'data-dsh-plugin': '@local/voice-dialog',
        'data-vd-control': '',
        'data-vd-state': voice ? 'on' : 'off',
        onClick: () => controller.setPreferences({ output: voice ? 'text' : 'voice' }),
        style: {
          ...buttonBase,
          // Как и у микрофона: hover и focus-visible живут в stylesheet, иначе
          // инлайновый фон перебивал бы :hover.
          background: undefined,
          width: 30,
          height: 30,
          padding: 0,
          border: 'none',
          color: voice ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)',
        },
      }, voice ? h(SpeakerIcon, { size: 28 }) : h(SpeakerOffIcon, { size: 28 }))
    }

    // Панель статуса над композером больше не дублирует настройки: все они
    // живут во вкладке «Ассистент». Здесь остаётся только сообщение об ошибке
    // (например, браузер не дал микрофон), и оно гаснет само.
    function VoiceNotice(props) {
      const state = useStore(props.controller.store)
      if (state.error === '') return null
      return h('div', {
        role: 'alert',
        style: {
          marginTop: 6, padding: '6px 10px', borderRadius: 8, fontSize: 12,
          border: '1px solid var(--dsw-alias-border-l1)',
          background: 'var(--dsw-alias-bg-layer-1)',
          color: 'var(--dsw-alias-state-error-primary)',
        },
      }, state.error)
    }

    /**
     * Плашка подтверждения в той же `shell.overlay`: что именно ассистент
     * собирается сделать, под каким номером это действие в очереди, насколько
     * оно рискованное и сколько ещё ждёт ответа. Три ответа — «Разрешить»,
     * «Запретить», «Всегда разрешать»; клики ловят только кнопки, поэтому
     * композер и чат под плашкой остаются рабочими.
     *
     * Тир `high` — предупреждающий цвет, `role="alert"` и `aria-live="assertive"`:
     * запись файла или запуск программы не должны проскочить незамеченными.
     * Остальные тиры объявляются вежливо, чтобы не перебивать чтение ответа.
     */
    function ApprovalHud(props) {
      const { controller, strings, approval } = props
      const { action, number, extra, tier, seconds } = approval
      const high = tier === 'high'
      const note = String(props.note ?? '').trim()
      // Код подтверждения тира `high`: хост отдаёт его только вместе с вопросом.
      // Без кода вопрос тоже показывается — тогда человек видит подсказку, а не
      // молча неработающую кнопку.
      const code = typeof action.code === 'string' && /^\d{4}$/.test(action.code) ? action.code : ''
      const needsCode = high && (action.requiresCode === true || code !== '')
      const warn = 'var(--dsw-alias-state-warn-primary)'
      /** Ответ на вопрос: одна кнопка — одно решение, без подтверждений. */
      const answer = (approved, remember) => {
        void controller.decideApproval(action, { approved, remember, code })
      }
      const answerButton = (label, approved, remember, primary) => h('button', {
        type: 'button',
        'data-vd-control': '',
        'data-vd-answer': remember === true ? 'always' : approved === true ? 'approve' : 'deny',
        title: label,
        'aria-label': label,
        onClick: () => answer(approved, remember),
        style: {
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          flex: '0 0 auto', minWidth: 56, minHeight: 28, padding: '4px 10px',
          boxSizing: 'border-box', borderRadius: 8,
          border: primary ? '1px solid var(--dsw-alias-brand-primary)' : '1px solid var(--dsw-alias-border-l1)',
          // Вторичные кнопки берут фон из stylesheet: иначе инлайновый
          // `transparent` перебивал бы :hover.
          background: primary ? 'var(--dsw-alias-brand-primary)' : undefined,
          color: primary ? 'var(--dsw-alias-bg-base)' : 'var(--dsw-alias-label-primary)',
          font: 'inherit', fontSize: 12, lineHeight: '16px',
          cursor: 'pointer',
          // Клики ловят только ответы: остальная плашка прозрачна для мыши.
          pointerEvents: 'auto',
        },
      }, label)
      return h('div', {
        role: high ? 'alert' : 'status',
        'aria-live': high ? 'assertive' : 'polite',
        // Ответы в плашке меняются целиком: атомарное объявление повторяло бы
        // уже прочитанное.
        'aria-atomic': 'false',
        'data-vd-hud': 'approval',
        'data-vd-approval': high ? 'high' : 'normal',
        style: {
          pointerEvents: 'none', display: 'flex', flexDirection: 'column', gap: 6,
          boxSizing: 'border-box', maxWidth: 'min(92vw, 520px)', padding: '8px 12px',
          borderRadius: 12,
          border: `1px solid ${high ? warn : 'var(--dsw-alias-border-l1)'}`,
          background: 'var(--dsw-alias-bg-layer-1)',
          color: 'var(--dsw-alias-label-primary)',
          boxShadow: '0 8px 24px rgba(0, 0, 0, 0.18)',
          fontSize: 12, lineHeight: '16px',
        },
      },
      // Первая строка переносится: на узком экране тир и остаток времени уходят
      // на свою строку, а описание получает всю ширину — иначе 120 символов
      // сжимались бы в узкий столбик в пять строк.
      h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', columnGap: 8, rowGap: 2, minWidth: 0 } },
        h('span', {
          'data-vd-hud-dot': high ? 'warn' : 'notice',
          'aria-hidden': true,
          // Точка выровнена по первой строке описания, а не по верху бокса.
          style: { marginTop: 5 },
        }),
        // Номер действия в очереди: по нему голосовой ответ «номер два»
        // находит нужный пункт.
        h('span', {
          'data-vd-approval-number': String(number),
          style: { flex: '0 0 auto', fontWeight: 600, fontVariantNumeric: 'tabular-nums' },
        }, `№ ${number}`),
        h('span', {
          // Описание вопроса читают перед нажатием: 120 символов влезают в
          // две строки, а не обрезаются многоточием в одну.
          style: { flex: '1 1 180px', minWidth: 0, overflow: 'hidden', wordBreak: 'break-word' },
        }, approvalSnippet(action.description)),
        h('span', {
          style: {
            flex: '0 0 auto', marginLeft: 'auto', display: 'inline-flex', gap: 6,
            color: high ? warn : 'var(--dsw-alias-label-secondary)',
          },
        },
        high ? strings.tierHigh : tier,
        seconds !== undefined
          ? h('span', { 'data-vd-expires': String(seconds) }, fill(strings.expiresIn, seconds))
          : null)),
      // Код и подсказка к нему — отдельной строкой и крупно: его читают с экрана
      // и называют голосом, поэтому мелкий серый текст тут не годится.
      needsCode
        ? h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' } },
          h('span', {
            'data-vd-approval-code-label': '',
            style: { color: warn, fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.04em' },
          }, strings.codeLabel),
          code !== ''
            ? h('span', {
              'data-vd-approval-code': code,
              style: {
                fontWeight: 700, fontSize: 20, lineHeight: '24px',
                fontVariantNumeric: 'tabular-nums', letterSpacing: '0.08em',
              },
            }, code)
            : null,
          h('span', {
            'data-vd-approval-code-hint': '',
            style: { color: 'var(--dsw-alias-label-secondary)', minWidth: 0 },
          }, code === '' ? strings.codeRequired : strings.codeHint))
        : null,
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
        answerButton(strings.approve, true, false, true),
        answerButton(strings.deny, false, false, false),
        answerButton(strings.alwaysAllow, true, true, false),
        extra > 0
          ? h('span', {
            'data-vd-pending-count': String(extra),
            style: { flex: '0 0 auto', color: 'var(--dsw-alias-label-secondary)' },
          }, fill(strings.pendingCount, extra))
          : null),
      note !== ''
        ? h('span', { role: 'alert', style: { color: 'var(--dsw-alias-state-error-primary)' } }, note)
        : null)
    }

    /**
     * Плашка состояния в `shell.overlay`: в чате видно, что ассистент делает
     * (записываю, распознаю, думаю, говорю), что он услышал и почему молчит.
     * Раньше эти сообщения были видны только на странице настроек.
     *
     * Место — по центру сверху: слой платформы лежит над колонками и не
     * пересекается с композером, его меню и кнопкой отправки, которые живут
     * внизу. Плашка гаснет сама (фаза или таймер сообщения), не накапливается
     * и не перехватывает клики: `pointer-events` включён только у кнопок.
     */
    function AssistantHud(props) {
      const { controller } = props
      const state = useStore(controller.store)
      const view = hudView(state)
      if (!view) return null
      const strings = state.strings
      const tone = view.tone
      return h('div', {
        'data-dsh-plugin': '@local/voice-dialog',
        'data-dsh-part': 'assistant-hud',
        style: {
          position: 'absolute', left: 0, right: 0,
          top: 'calc(var(--dsh-frame-overlay-top, 20px) + 8px)',
          display: 'flex', justifyContent: 'center', padding: '0 16px',
          pointerEvents: 'none',
        },
      }, tone === 'approval' ? h(ApprovalHud, {
        controller,
        strings,
        approval: view.approval,
        note: state.approvalNote,
      }) : h('div', {
        role: tone === 'error' ? 'alert' : 'status',
        'aria-live': tone === 'error' ? 'assertive' : 'polite',
        'aria-atomic': 'true',
        'data-vd-hud': tone,
        style: {
          pointerEvents: 'none', display: 'flex', alignItems: 'center', gap: 8,
          boxSizing: 'border-box', maxWidth: 'min(92vw, 460px)', padding: '7px 12px',
          borderRadius: 999, border: '1px solid var(--dsw-alias-border-l1)',
          background: 'var(--dsw-alias-bg-layer-1)',
          color: tone === 'error' ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-primary)',
          boxShadow: '0 8px 24px rgba(0, 0, 0, 0.18)',
          fontSize: 12, lineHeight: '16px',
        },
      },
      h('span', { 'data-vd-hud-dot': tone, 'aria-hidden': true }),
      h('span', {
        style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      },
      view.text,
      view.detail !== ''
        ? h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, ` · ${view.detail}`)
        : null),
      view.stop ? h('button', {
        type: 'button',
        'data-vd-control': '',
        title: strings.stop,
        'aria-label': strings.stop,
        onClick: () => { controller.stopReading() },
        style: {
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          flex: '0 0 auto', width: 28, height: 28, marginLeft: 2, padding: 0,
          borderRadius: 8, border: 'none', cursor: 'pointer',
          color: 'var(--dsw-alias-label-primary)',
          // Единственный элемент плашки, который ловит клики.
          pointerEvents: 'auto',
        },
      }, h(StopIcon, { size: 14 })) : null))
    }

    function RowLabel({ children }) {
      return h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', marginBottom: 4 } }, children)
    }

    function Choice({ label, selected, onClick }) {
      return h('button', {
        type: 'button',
        onClick,
        'aria-pressed': selected,
        style: {
          ...buttonBase, padding: '5px 10px', fontSize: 12,
          background: selected ? 'var(--dsw-alias-brand-primary)' : 'transparent',
          color: selected ? 'var(--dsw-alias-bg-base)' : 'var(--dsw-alias-label-primary)',
          borderColor: selected ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l1)',
        },
      }, label)
    }

    function VoiceSettings(props) {
      const { controller } = props
      const state = useStore(controller.store)
      const strings = state.strings
      const preferences = state.preferences
      useEffect(() => { void controller.refreshEngine() }, [])
      const workerLabel = state.engine.worker === 'ready' ? strings.workerReady
        : state.engine.worker === 'starting' ? strings.workerStarting : strings.workerStopped
      // Медленный режим — это локальный движок с откатом. Если хостовый GigaAM
      // доступен, распознавание идёт через него, и строка про медленный режим
      // врала бы: degraded остаётся от прежних сбоев.
      const slowAsr = state.engine.degraded === true && state.engine.hostAsr?.available !== true
      const mark = (ready) => !state.engine.checked ? strings.checking
        : ready ? h('span', { style: { color: 'var(--dsw-alias-state-success-primary)' } }, strings.ready)
          : h('span', { style: { color: 'var(--dsw-alias-state-warn-primary)' } }, strings.missing)
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 18, padding: '4px 2px', maxWidth: 640, color: 'var(--dsw-alias-label-primary)' } },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
          h('div', { style: { fontSize: 15, fontWeight: 600 } }, strings.title),
          h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, strings.intro),
          h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, strings.speedNote)),
        // Режимов больше нет: микрофон просто включён/выключен, а запись
        // начинается только когда услышано имя.
        h('div', null,
          h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, strings.modeNote)),
        h('div', null,
          h(RowLabel, null, strings.reply),
          h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            h(Choice, { label: strings.replyVoice, selected: preferences.output === 'voice', onClick: () => controller.setPreferences({ output: 'voice' }) }),
            h(Choice, { label: strings.replyText, selected: preferences.output === 'text', onClick: () => controller.setPreferences({ output: 'text' }) }))),
        // Раннее начало: озвучиваем готовые фразы, пока ответ ещё печатается.
        h('div', null,
          h(RowLabel, null, strings.speechStreamTitle),
          h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            h(Choice, { label: strings.speechStreamOn, selected: preferences.speechStream !== false, onClick: () => controller.setPreferences({ speechStream: true }) }),
            h(Choice, { label: strings.speechStreamOff, selected: preferences.speechStream === false, onClick: () => controller.setPreferences({ speechStream: false }) })),
          h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginTop: 6 } }, strings.speechStreamHint)),
        h('div', null,
          h(RowLabel, null, strings.wakeTitle),
          h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            h(Choice, { label: strings.wakeOn, selected: preferences.wakeEnabled === true, onClick: () => controller.setPreferences({ wakeEnabled: true }) }),
            h(Choice, { label: strings.wakeOff, selected: preferences.wakeEnabled !== true, onClick: () => controller.setPreferences({ wakeEnabled: false }) })),
          h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginTop: 6 } }, strings.wakeHint),
          h('div', { style: { marginTop: 8, display: 'flex', flexDirection: 'column', gap: 4 } },
            h('div', { style: { fontSize: 12 } }, strings.wakeWordsLabel),
            h('input', {
              type: 'text',
              value: preferences.wakeWords ?? '',
              placeholder: strings.wakeExample,
              onChange: (event) => controller.setPreferences({ wakeWords: event.target.value }),
              style: {
                padding: '6px 8px', fontSize: 13, borderRadius: 6,
                border: '1px solid var(--dsw-alias-border-l1)',
                background: 'var(--dsw-alias-bg-base)',
                color: 'var(--dsw-alias-label-primary)',
              },
            }),
            h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4 } },
              h(Choice, { label: strings.samplesOff, selected: preferences.collectSamples !== true, onClick: () => controller.setPreferences({ collectSamples: false }) }),
              h(Choice, { label: strings.samplesOn, selected: preferences.collectSamples === true, onClick: () => controller.setPreferences({ collectSamples: true }) })),
            h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6, alignItems: 'center' } },
              h('button', {
                type: 'button',
                onClick: () => {
                  if (state.sampleRecording) void controller.stopVoiceRecord()
                  else void controller.startVoiceRecord()
                },
                style: {
                  padding: '6px 12px', fontSize: 12, borderRadius: 6, cursor: 'pointer',
                  border: '1px solid var(--dsw-alias-border-l1)',
                  background: state.sampleRecording ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-bg-base)',
                  color: state.sampleRecording ? '#ffffff' : 'var(--dsw-alias-label-primary)',
                },
              }, state.sampleRecording ? `${strings.samplesStop} · ${state.sampleSeconds} с` : strings.samplesStart),
              h(Choice, { label: strings.samplesLabelName, selected: preferences.sampleLabel !== 'neg', onClick: () => controller.setPreferences({ sampleLabel: 'pos' }) }),
              h(Choice, { label: strings.samplesLabelBackground, selected: preferences.sampleLabel === 'neg', onClick: () => controller.setPreferences({ sampleLabel: 'neg' }) })),
            h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, strings.samplesHint))),
        h('div', null,
          h(RowLabel, null, strings.bargeTitle),
          h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            h(Choice, { label: strings.bargeOn, selected: preferences.bargeIn !== false, onClick: () => controller.setPreferences({ bargeIn: true }) }),
            h(Choice, { label: strings.bargeOff, selected: preferences.bargeIn === false, onClick: () => controller.setPreferences({ bargeIn: false }) })),
          h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginTop: 6 } },
            preferences.bargeIn === false ? strings.bargeOffHint : strings.bargeHint)),
        h('div', null,
          h(RowLabel, null, strings.dictationTitle),
          h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            h(Choice, { label: strings.dictationWhole, selected: preferences.dictation !== 'split', onClick: () => controller.setPreferences({ dictation: 'whole' }) }),
            h(Choice, { label: strings.dictationSplit, selected: preferences.dictation === 'split', onClick: () => controller.setPreferences({ dictation: 'split' }) })),
          h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginTop: 6 } },
            preferences.dictation === 'split' ? strings.dictationSplitHint : strings.dictationWholeHint)),
        h('div', null,
          h(RowLabel, null, strings.followUpTitle),
          h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            h(Choice, { label: strings.followUpOff, selected: Number(preferences.followUp) === 0, onClick: () => controller.setPreferences({ followUp: 0 }) }),
            h(Choice, { label: strings.followUpShort, selected: Number(preferences.followUp) === 3000, onClick: () => controller.setPreferences({ followUp: 3000 }) }),
            h(Choice, { label: strings.followUpLong, selected: Number(preferences.followUp) === 5000, onClick: () => controller.setPreferences({ followUp: 5000 }) })),
          h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginTop: 6 } }, strings.followUpHint)),
        h('div', null,
          h(RowLabel, null, strings.language),
          h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            h(Choice, { label: strings.langRu, selected: preferences.language === 'ru', onClick: () => controller.setPreferences({ language: 'ru' }) }),
            h(Choice, { label: strings.langEn, selected: preferences.language === 'en', onClick: () => controller.setPreferences({ language: 'en' }) }),
            h(Choice, { label: strings.langAuto, selected: preferences.language === 'auto', onClick: () => controller.setPreferences({ language: 'auto' }) }))),
        h('div', null,
          h(RowLabel, null, strings.engine),
          h('div', { style: { fontSize: 12 } }, strings.engineSilero),
          h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginTop: 6 } }, strings.engineNote)),
        h('div', null,
          h(RowLabel, null, strings.voice),
          h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            VOICES.map(voice => h(Choice, {
              key: voice,
              label: strings[`voice${voice.charAt(0).toUpperCase()}${voice.slice(1)}`],
              selected: preferences.voice === voice,
              onClick: () => controller.setPreferences({ voice }),
            }))),
          h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginTop: 6 } }, strings.voiceHint)),
        preferences.tts === 'silero' ? h('div', null,
          h(RowLabel, null, strings.speed),
          h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            h(Choice, { label: strings.speedSlow, selected: preferences.speed === 80, onClick: () => controller.setPreferences({ speed: 80 }) }),
            h(Choice, { label: strings.speedNormal, selected: preferences.speed === 100, onClick: () => controller.setPreferences({ speed: 100 }) }),
            h(Choice, { label: strings.speedFast, selected: preferences.speed === 120, onClick: () => controller.setPreferences({ speed: 120 }) })),
          h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginTop: 6 } }, strings.speedHint)) : null,
        preferences.tts === 'silero' ? h('div', null,
          h(RowLabel, null, strings.pauses),
          h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            h(Choice, { label: strings.pauseShort, selected: preferences.pauses === 0.6, onClick: () => controller.setPreferences({ pauses: 0.6 }) }),
            h(Choice, { label: strings.pauseNormal, selected: preferences.pauses === 1, onClick: () => controller.setPreferences({ pauses: 1 }) }),
            h(Choice, { label: strings.pauseExpressive, selected: preferences.pauses === 1.7, onClick: () => controller.setPreferences({ pauses: 1.7 }) })),
          h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginTop: 6 } }, strings.pauseHint)) : null,
        h('div', null,
          h(RowLabel, null, strings.sensitivity),
          h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            h(Choice, { label: strings.sensitivityLow, selected: preferences.sensitivity === 'low', onClick: () => controller.setPreferences({ sensitivity: 'low' }) }),
            h(Choice, { label: strings.sensitivityNormal, selected: preferences.sensitivity === 'normal', onClick: () => controller.setPreferences({ sensitivity: 'normal' }) }),
            h(Choice, { label: strings.sensitivityHigh, selected: preferences.sensitivity === 'high', onClick: () => controller.setPreferences({ sensitivity: 'high' }) }))),
        h('div', null,
          h(RowLabel, null, strings.status),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3, fontSize: 12 } },
            h('div', null, `${strings.statusAsr}: `, mark(state.engine.asr), ' · ', `${strings.statusTts}: `, mark(state.engine.tts), ' · ', `${strings.worker}: `, workerLabel),
            // Живое состояние: видно, слушает ли микрофон имя прямо сейчас.
            h('div', null, `${strings.mic}: `, state.preferences.micOn === true
              ? (state.wakeListening ? strings.wakeArmed : `${strings.idle} (${state.phase})`)
              : strings.micOffState),
            h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, `${strings.recognized}: ${state.heardText || '—'} · KWS ${Number(state.wakeScore ?? 0).toFixed(2)}`),
            // Медленный режим распознавания: движок отдаёт degraded и причину,
            // и человек видит, почему команда думает секундами, а не мгновение.
            h('div', {
              style: {
                fontSize: 11,
                color: slowAsr
                  ? 'var(--dsw-alias-state-warn-primary)'
                  : 'var(--dsw-alias-label-secondary)',
              },
            }, slowAsr
              ? `${strings.asrSlow}${state.engine.degradedReason ? `: ${String(state.engine.degradedReason).slice(0, 80)}` : ''}`
              : strings.asrFast),
            state.engine.lastError ? h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 11 } }, state.engine.lastError) : null,
            state.error !== '' ? h('div', { role: 'alert', style: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 11 } }, state.error) : null,
            state.notice !== '' ? h('div', { style: { color: 'var(--dsw-alias-state-warn-primary)', fontSize: 11 } }, state.notice) : null)),
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
          h('button', {
            type: 'button',
            onClick: () => { void (async () => {
              try {
                await controller.testVoice(strings.testPhrase)
              } catch (error) {
                controller.fail(errorText(error, strings))
              }
            })() },
            style: { ...buttonBase, padding: '6px 12px', fontSize: 12 },
          }, h(SpeakerIcon, { size: 14 }), strings.speakTest),
          h('button', {
            type: 'button',
            onClick: () => { void controller.refreshEngine() },
            style: { ...buttonBase, padding: '6px 12px', fontSize: 12 },
          }, strings.status)))
    }

    function AssistantIcon({ size = 18 }) {
      return h('span', {
        style: { display: 'inline-flex' },
        'data-dsh-plugin': '@local/voice-dialog',
        'data-dsh-part': 'sidebar-icon',
      }, h(CapybaraIcon, { size: Math.round(size * 1.1) }))
    }

    function AssistantPanel(props) {
      const { controller } = props
      const state = useStore(controller.store)
      const strings = state.strings
      const [profile, setProfile] = React.useState({ persona: '', address: '', corrections: '', facts: '', scope: 'all' })
      const [status, setStatus] = React.useState('')

      React.useEffect(() => {
        let alive = true
        apiFetch(`${BASE}/assistant`, { signal: AbortSignal.timeout(8000) })
          .then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
          .then((value) => {
            if (!alive) return
            setProfile({
              persona: String(value.persona ?? ''),
              address: String(value.address ?? ''),
              corrections: String(value.corrections ?? ''),
              facts: String(value.facts ?? ''),
              scope: value.scope === 'assistant' || value.scope === 'off' ? value.scope : 'all',
            })
          })
          .catch(() => { if (alive) setStatus(strings.profileError) })
        return () => { alive = false }
      }, [])

      const save = async () => {
        setStatus('')
        try {
          const response = await apiFetch(`${BASE}/assistant`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(profile),
            signal: AbortSignal.timeout(8000),
          })
          if (!response.ok) throw new Error(String(response.status))
          const value = await response.json()
          setProfile({
            persona: String(value.persona ?? ''),
            address: String(value.address ?? ''),
            corrections: String(value.corrections ?? ''),
            facts: String(value.facts ?? ''),
            scope: value.scope === 'assistant' || value.scope === 'off' ? value.scope : 'all',
          })
          setStatus(strings.profileSaved)
        } catch { setStatus(strings.profileError) }
      }

      const field = {
        padding: '8px 10px', fontSize: 13, borderRadius: 8, boxSizing: 'border-box', width: '100%',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
        fontFamily: 'inherit',
      }
      const hint = { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginTop: 4 }
      return h('div', {
        style: {
          padding: '18px 22px',
          boxSizing: 'border-box',
          width: '100%',
          height: '100%',
          maxHeight: '100%',
          flex: '1 1 auto',
          minHeight: 0,
          overflowY: 'auto',
          overscrollBehavior: 'contain',
          color: 'var(--dsw-alias-label-primary)',
          display: 'flex',
          flexDirection: 'column',
          gap: 18,
        },
      },
      h('div', null,
        h('div', { style: { fontSize: 18, fontWeight: 600 } }, strings.assistantNav),
        h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', marginTop: 4 } }, strings.assistantIntro)),
      h('div', null,
        h(RowLabel, null, strings.personaTitle),
        h('textarea', {
          rows: 6,
          value: profile.persona,
          style: field,
          onChange: (event) => setProfile({ ...profile, persona: event.target.value }),
        }),
        h('div', { style: hint }, strings.personaHint)),
      h('div', null,
        h(RowLabel, null, strings.addressTitle),
        h('input', {
          type: 'text',
          value: profile.address,
          style: field,
          onChange: (event) => setProfile({ ...profile, address: event.target.value }),
        }),
        h('div', { style: hint }, strings.addressHint)),
      h('div', null,
        h(RowLabel, null, strings.correctionsTitle),
        h('textarea', {
          rows: 5,
          value: profile.corrections,
          style: field,
          onChange: (event) => setProfile({ ...profile, corrections: event.target.value }),
        }),
        h('div', { style: hint }, strings.correctionsHint)),
      h('div', null,
        h(RowLabel, null, strings.factsTitle),
        h('textarea', {
          rows: 5,
          value: profile.facts,
          style: field,
          onChange: (event) => setProfile({ ...profile, facts: event.target.value }),
        }),
        h('div', { style: hint }, strings.factsHint)),
      h('div', null,
        h(RowLabel, null, strings.scopeTitle),
        h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
          h(Choice, {
            label: strings.scopeAll,
            selected: profile.scope === 'all',
            onClick: () => setProfile({ ...profile, scope: 'all' }),
          }),
          h(Choice, {
            label: strings.scopeAssistant,
            selected: profile.scope === 'assistant',
            onClick: () => setProfile({ ...profile, scope: 'assistant' }),
          }),
          h(Choice, {
            label: strings.scopeOff,
            selected: profile.scope === 'off',
            onClick: () => setProfile({ ...profile, scope: 'off' }),
          })),
        h('div', { style: hint }, strings.scopeHint)),
      h('div', { style: { display: 'flex', gap: 10, alignItems: 'center' } },
        h('button', {
          type: 'button',
          onClick: () => { void save() },
          style: { ...buttonBase, padding: '7px 14px', fontSize: 12 },
        }, strings.saveProfile),
        status !== '' ? h('span', {
          style: {
            fontSize: 11,
            color: status === strings.profileSaved
              ? 'var(--dsw-alias-state-success-primary)'
              : 'var(--dsw-alias-state-error-primary)',
          },
        }, status) : null),
      h('div', { style: { borderTop: '1px solid var(--dsw-alias-border-l1)', paddingTop: 14 } },
        h('div', { style: { fontSize: 15, fontWeight: 600, marginBottom: 10 } }, strings.voiceSectionTitle),
        h(VoiceSettings, { controller })))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const controller = createController()
        controller.setStrings(stringsFor(ctx.locale.getLocale().active))
        ctx.effect(() => {
          controller.setStrings(stringsFor(ctx.locale.getLocale().active))
          return ctx.locale.subscribe(() => {
            controller.setStrings(stringsFor(ctx.locale.getLocale().active))
          })
        })
        ctx.effect(() => () => { void controller.stopAll() })

        // Кодовое слово: раз в секунду проверяем, можно ли снова слушать микрофон.
        // Сам проход идемпотентен и запускается только когда диалог выключен.
        // Проверяем чаще: после ответа микрофон должен снова слушать почти сразу,
        // иначе первое «Валера» пропадает в «глухую» секунду.
        const wakeTick = setInterval(() => { void controller.ensureWake() }, 400)
        const stuckTick = controller.watchdog()
        // Ожидающие подтверждения: опрос раз в две секунды и тиканье плашки,
        // чтобы остаток времени уменьшался, а истёкшее действие гасло само.
        // Пока вкладка скрыта, опрос не идёт — это проверяет сам refreshPending.
        const pendingTick = setInterval(() => { void controller.refreshPending() }, PENDING_POLL_MS)
        const approvalTick = setInterval(() => {
          if (liveApprovals(controller.store.get()).length === 0) return
          controller.store.set({ approvalNow: Date.now() })
        }, 1000)
        // Вернулись во вкладку — перечитываем сразу, не ждём тика.
        const stopVisibility = watchVisibility(() => { void controller.refreshPending() })
        // Жест пользователя снимает блокировку автовоспроизведения с аудиоконтекста.
        const resumeAudio = () => { controller.resumeAudio() }
        window.addEventListener('pointerdown', resumeAudio, { once: true })
        window.addEventListener('keydown', resumeAudio, { once: true })
        ctx.effect(() => () => {
          clearInterval(wakeTick)
          clearInterval(stuckTick)
          clearInterval(pendingTick)
          clearInterval(approvalTick)
          stopVisibility()
          window.removeEventListener('pointerdown', resumeAudio)
          window.removeEventListener('keydown', resumeAudio)
          void controller.stopWake()
        })

        // Первый опрос — без ожидания тика: если действие уже ждёт, вопрос
        // виден сразу после загрузки страницы.
        void controller.refreshPending()

        // Оформление кнопок (focus-visible, hover, индикатор активности):
        // один <style> на страницу, снимается вместе с плагином.
        ctx.effect(() => installUiStyles())

        // Горячая клавиша Ctrl+Alt+V: включить/выключить микрофон, не трогая мышь.
        // Штатный путь — команда платформы: она видна в справке DSH, переназначается
        // и получает детект конфликтов. Регистрация бросает при дубле id или
        // пересечении дефолтов, поэтому при любой ошибке остаётся локальный
        // обработчик, и работает ровно один из двух путей (иначе — двойное
        // срабатывание на одно нажатие). Глобальных клавиш вне окна DSH нет:
        // оба пути живут, пока окно в фокусе.
        const hotkey = (event) => {
          if (!event.ctrlKey || !event.altKey || event.code !== 'KeyV') return
          event.preventDefault()
          try { controller.toggleMic() } catch { /* гонка состояний не критична */ }
        }
        ctx.effect(() => {
          let disposeCommand
          try {
            const shortcuts = typeof ctx.get === 'function' ? ctx.get('shortcuts') : undefined
            disposeCommand = shortcuts?.register({
              id: 'voice-dialog.toggle-mic',
              label: () => controller.store.get().strings.shortcutMic,
              aliases: ['voice', 'microphone', 'mic', 'assistant'],
              defaults: {
                'desktop:macos': { code: 'KeyV', modifiers: ['primary', 'alt'] },
                'desktop:windows': { code: 'KeyV', modifiers: ['primary', 'alt'] },
                'desktop:linux': { code: 'KeyV', modifiers: ['primary', 'alt'] },
                'web:macos': { code: 'KeyV', modifiers: ['primary', 'alt'] },
                'web:windows': { code: 'KeyV', modifiers: ['primary', 'alt'] },
                'web:linux': { code: 'KeyV', modifiers: ['primary', 'alt'] },
              },
              // Работает и в поле ввода: Ctrl+Alt+V не занят набором текста.
              regions: ['page', 'editable'],
              // В открытом модальном окне не перехватываем клавишу.
              modals: [],
              resolve: () => ({
                status: 'handled',
                run: () => { try { controller.toggleMic() } catch { /* гонка состояний */ } },
              }),
            })
          } catch { disposeCommand = undefined }
          if (typeof disposeCommand === 'function') return disposeCommand
          // Сервиса нет или команда отклонена: локальный обработчик, ровно один.
          window.addEventListener('keydown', hotkey)
          return () => { window.removeEventListener('keydown', hotkey) }
        })

        // Стоп-кран Ctrl+Alt+Esc: та же штатная команда платформы, что и у
        // микрофона, поэтому она видна в справке DSH и переназначается. При
        // отказе регистрации остаётся локальный обработчик — ровно один.
        const stopHotkey = (event) => {
          if (!event.ctrlKey || !event.altKey || event.code !== 'Escape') return
          event.preventDefault()
          void controller.stopCran('key')
        }
        ctx.effect(() => {
          let disposeCommand
          try {
            const shortcuts = typeof ctx.get === 'function' ? ctx.get('shortcuts') : undefined
            disposeCommand = shortcuts?.register({
              id: 'voice-dialog.stop-cran',
              label: () => controller.store.get().strings.shortcutStop,
              aliases: ['voice', 'stop', 'assistant', 'cancel'],
              defaults: {
                'desktop:macos': { code: 'Escape', modifiers: ['primary', 'alt'] },
                'desktop:windows': { code: 'Escape', modifiers: ['primary', 'alt'] },
                'desktop:linux': { code: 'Escape', modifiers: ['primary', 'alt'] },
                'web:macos': { code: 'Escape', modifiers: ['primary', 'alt'] },
                'web:windows': { code: 'Escape', modifiers: ['primary', 'alt'] },
                'web:linux': { code: 'Escape', modifiers: ['primary', 'alt'] },
              },
              // В поле ввода и на странице: остановить нужно успеть всегда.
              regions: ['page', 'editable'],
              modals: [],
              resolve: () => ({
                status: 'handled',
                run: () => { void controller.stopCran('key') },
              }),
            })
          } catch { disposeCommand = undefined }
          if (typeof disposeCommand === 'function') return disposeCommand
          window.addEventListener('keydown', stopHotkey)
          return () => { window.removeEventListener('keydown', stopHotkey) }
        })

        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left', id: 'voice-dialog-mic', order: 4,
          inject: () => ({ controller }),
        }, MicButton))

        // Динамик справа от микрофона: голос или текст в ответах.
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left', id: 'voice-dialog-speaker', order: 5,
          inject: () => ({ controller }),
        }, SpeakerButton))

        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock', id: 'voice-dialog-notice', order: 10,
          inject: () => ({ controller }),
        }, VoiceNotice))

        // Транзиентная плашка состояния: «Записываю», «Распознаю», «Думаю»,
        // «Говорю», «Услышал: …», ошибки и кнопка «Стоп» при чтении.
        // shell.overlay — штатный слой платформы для таких поверхностей: он
        // лежит над колонками, не прокручивается вместе с чатом и по умолчанию
        // пропускает клики сквозь себя.
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: 'voice-dialog-hud', order: 30,
          inject: () => ({ controller }),
        }, AssistantHud))

        // Левая колонка: отдельный пункт «Ассистент» рядом с плагинами,
        // автоматизациями и памятью. Настройки больше не привязаны к сессии.
        ctx.slots.inject('main', () => ctx.slots.inject('sidebar.panellist', () => {
          const stopMain = ctx.slots.register({
            name: 'main',
            key: 'voice-assistant',
            inject: () => ({ controller }),
          }, AssistantPanel)
          const stopIcon = ctx.slots.register({
            name: 'sidebar.panellist',
            id: 'voice-assistant',
            order: 40,
            label: () => controller.store.get().strings.assistantNav,
          }, AssistantIcon)
          return () => {
            stopIcon?.()
            stopMain?.()
          }
        }))

        // Рукопожатие прогреваем сразу, но без ожидания: рендер плагина от него
        // не зависит, а первый же запрос к хосту застаёт токен готовым.
        void ensureToken()
        void controller.refreshEngine()
        // Report the hosting surface once per module load: the Desktop shell and
        // the served Web page reach these routes through different carriers.
        try {
          void apiFetch(`${BASE}/client-info`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              protocol: location.protocol,
              origin: location.origin,
              userAgent: navigator.userAgent,
            }),
          }).catch(() => undefined)
        } catch { /* diagnostics are best effort */ }
        // Диагностика: раз в 3 секунды отдаём состояние в /status (поле origin).
        // По ней видно, слушает ли клиент имя и что его блокирует.
        const pushDiag = () => {
          try {
            void apiFetch(`${BASE}/client-info`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                protocol: location.protocol,
                origin: `diag ${controller.diagnose()}`,
                userAgent: navigator.userAgent,
              }),
            }).catch(() => undefined)
          } catch { /* best effort */ }
        }
        const diagTimer = setInterval(pushDiag, 3000)
        ctx.effect(() => () => { clearInterval(diagTimer) })
      },
    }
  },
})


// end of voice dialog client bundle
