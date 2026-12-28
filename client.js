/**
 * Голосовой плагин Валеры — тонкий клиент DSH.
 *
 * Весь голос, настройки, память и чат Валеры теперь живут в отдельном окне
 * (web/valera.html). В общем интерфейсе DSH остаётся только вход в это окно:
 * пункт «Валера» в боковой панели без микрофона, озвучки и настроек.
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-voice-dialog',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState } = React
    const BASE = '/voice-dialog'
    let apiToken = ''
    let handshakePending
    let capybaraMaskSeq = 0

    const STRINGS = {
      ru: {
        nav: 'Валера',
        eyebrow: 'Личное окно',
        title: 'Валера переехала в своё окно',
        lead: 'Голос, микрофон, настройки, память и маленькая капибара теперь только там. В общем чате DSH её больше нет.',
        where: 'Откройте окно Валеры — она сама предложит включить голос, когда вы будете готовы.',
        button: 'Открыть окно Валеры',
        opening: 'Открываю…',
        opened: 'Окно открыто',
        noBrowser: 'Не нашлись Edge или Chrome — окно не запустить.',
        failed: 'Не удалось открыть окно Валеры.',
        again: 'Попробовать снова',
      },
      en: {
        nav: 'Valera',
        eyebrow: 'Personal window',
        title: 'Valera has moved to her own window',
        lead: 'Voice, microphone, settings, memory and the little capybara live there now. They are no longer in the DSH chat.',
        where: 'Open Valera\'s window to enable voice when you are ready.',
        button: 'Open Valera\'s window',
        opening: 'Opening…',
        opened: 'Window opened',
        noBrowser: 'Edge or Chrome was not found, so the window cannot start.',
        failed: 'Could not open Valera\'s window.',
        again: 'Try again',
      },
    }
    function stringsFor(locale) {
      return String(locale || '').toLowerCase().startsWith('ru') ? STRINGS.ru : STRINGS.en
    }

    async function ensureToken() {
      if (apiToken !== '') return true
      if (handshakePending) return handshakePending
      handshakePending = fetch(BASE + '/handshake', { signal: AbortSignal.timeout(8000) })
        .then((response) => (response.ok ? response.json() : undefined))
        .then((value) => {
          const token = typeof value?.token === 'string' ? value.token : ''
          if (token !== '') apiToken = token
          return token !== ''
        })
        .catch(() => false)
        .finally(() => { handshakePending = undefined })
      return handshakePending
    }

    async function apiFetch(path, init) {
      const send = (token) => {
        const headers = new Headers(init?.headers ?? undefined)
        if (token !== '') headers.set('x-voice-token', token)
        return fetch(path, { ...init, headers })
      }
      if (!(await ensureToken())) return { ok: false, status: 0, json: async () => ({}) }
      let response = await send(apiToken)
      if (response.status === 401) {
        apiToken = ''
        if (await ensureToken()) response = await send(apiToken)
      }
      return response
    }

    function CapybaraIcon({ size = 18 }) {
      const maskRef = useRef(undefined)
      if (!maskRef.current) {
        capybaraMaskSeq += 1
        maskRef.current = 'voice-dialog-launcher-capybara-' + capybaraMaskSeq
      }
      const maskId = maskRef.current
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
        h('defs', null,
          h('mask', { id: maskId, maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: 24, height: 24 },
            h('rect', { x: 0, y: 0, width: 24, height: 24, fill: '#fff' }),
            h('circle', { cx: 5.5, cy: 6.3, r: 1.8, fill: '#000' }),
            h('circle', { cx: 18.5, cy: 6.3, r: 1.8, fill: '#000' }))),
        h('g', { mask: 'url(#' + maskId + ')' },
          h('path', {
            d: 'M12 5.8C14.6 5.45 16.6 6.05 18 7.4C20.4 9.4 21.7 12 22 14.8C22.3 17.9 21.1 21 18.7 22.2C16.7 23.1 14.3 23.35 12 23.35C9.7 23.35 7.3 23.1 5.3 22.2C2.9 21 1.7 17.9 2 14.8C2.3 12 3.6 9.4 6 7.4C7.4 6.05 9.4 5.45 12 5.8Z',
            stroke: 'currentColor', strokeWidth: 1.5, strokeLinejoin: 'round',
          })),
        h('circle', { cx: 5.5, cy: 6.3, r: 1.9, stroke: 'currentColor', strokeWidth: 1.5 }),
        h('circle', { cx: 18.5, cy: 6.3, r: 1.9, stroke: 'currentColor', strokeWidth: 1.5 }),
        h('path', { d: 'M11.55 6.05L11.95 5.15M12.45 6.05L12.05 5.15', stroke: 'currentColor', strokeWidth: 1.15, strokeLinecap: 'round' }),
        h('path', { d: 'M7.3 12.77Q8.8 13.83 10.3 12.77', stroke: 'currentColor', strokeWidth: 1.45, strokeLinecap: 'round' }),
        h('path', { d: 'M13.7 12.77Q15.2 13.83 16.7 12.77', stroke: 'currentColor', strokeWidth: 1.45, strokeLinecap: 'round' }),
        h('ellipse', { cx: 10.85, cy: 15.33, rx: 0.27, ry: 0.43, fill: 'currentColor' }),
        h('ellipse', { cx: 13.15, cy: 15.33, rx: 0.27, ry: 0.43, fill: 'currentColor' }),
        h('path', { d: 'M12 15.6V18.9M12 18.9l-.38.3M12 18.9l.38.3', stroke: 'currentColor', strokeWidth: 1, strokeLinecap: 'round' }))
    }

    function Launcher({ strings }) {
      const [busy, setBusy] = useState(false)
      const [status, setStatus] = useState(null)

      const openWindow = async () => {
        if (busy) return
        setBusy(true)
        setStatus(null)
        try {
          const response = await apiFetch(BASE + '/assistant/window/open', {
            method: 'POST',
            signal: AbortSignal.timeout(20000),
          })
          const value = await response.json().catch(() => null)
          if (!response.ok) throw new Error(String(response.status))
          if (value && value.launched === false) {
            setStatus({ tone: 'error', text: strings.noBrowser + (value.reason ? ' (' + String(value.reason) + ')' : '') })
          } else {
            setStatus({ tone: 'ok', text: strings.opened })
          }
        } catch (_) {
          setStatus({ tone: 'error', text: strings.failed })
        } finally { setBusy(false) }
      }

      const button = {
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 8,
        alignSelf: 'flex-start', padding: '10px 17px', borderRadius: 11, cursor: busy ? 'default' : 'pointer',
        border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)', fontSize: 13, fontWeight: 600, opacity: busy ? 0.62 : 1,
      }
      return h('div', {
        style: { display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 720, padding: '26px 28px 36px', color: 'var(--dsw-alias-label-primary)' },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 12 } },
        h('div', {
          'aria-hidden': true,
          style: {
            display: 'flex', alignItems: 'center', justifyContent: 'center', width: 54, height: 54, flex: '0 0 auto',
            borderRadius: 16, color: '#fff8e7', background: 'linear-gradient(145deg, #2b796f, #15515c)',
          },
        }, h(CapybaraIcon, { size: 36 })),
        h('div', null,
          h('div', { style: { fontSize: 11, opacity: 0.65, letterSpacing: '0.1em', textTransform: 'uppercase', marginBottom: 4 } }, strings.eyebrow),
          h('h1', { style: { margin: 0, fontSize: 24, lineHeight: 1.2, fontWeight: 650 } }, strings.title))),
      h('p', { style: { margin: 0, fontSize: 14, lineHeight: 1.6, maxWidth: 620, opacity: 0.88 } }, strings.lead),
      h('p', { style: { margin: 0, fontSize: 12.5, lineHeight: 1.55, opacity: 0.62 } }, strings.where),
      h('div', { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 12, marginTop: 2 } },
        h('button', { type: 'button', disabled: busy, onClick: () => { void openWindow() }, style: button },
          h(CapybaraIcon, { size: 20 }), busy ? strings.opening : strings.button),
        status ? h('span', {
          role: 'status',
          style: {
            fontSize: 12, color: status.tone === 'ok'
              ? 'var(--dsw-alias-state-success-primary, #6fcf97)'
              : 'var(--dsw-alias-state-error-primary, #d98c8c)',
          },
        }, status.text) : null))
    }

    function SidebarIcon({ size = 18 }) {
      return h('span', {
        style: { display: 'inline-flex' },
        'data-dsh-plugin': 'dsh-plugin-voice-dialog',
        'data-dsh-part': 'sidebar-icon',
      }, h(CapybaraIcon, { size: Math.round(size * 1.1) }))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        let strings = STRINGS.ru
        try { strings = stringsFor(ctx.locale.getLocale?.().active) } catch (_) { /* остаёмся по-русски */ }
        ctx.effect(() => {
          if (typeof ctx.locale.getLocale === 'function' && typeof ctx.locale.subscribe === 'function') {
            const refresh = () => { try { strings = stringsFor(ctx.locale.getLocale().active) } catch (_) {} }
            const stop = ctx.locale.subscribe(refresh)
            return typeof stop === 'function' ? stop : undefined
          }
          return undefined
        })
        // При перезагрузке плагина токен прошлого экземпляра больше не нужен.
        ctx.effect(() => () => { apiToken = '' })
        // В общем чате DSH больше нет ни микрофона, ни динамика, ни плашек,
        // ни настроек Валеры. Остался единственный пункт-лончер в сайдбаре.
        ctx.slots.inject('main', () => ctx.slots.inject('sidebar.panellist', () => {
          const stopMain = ctx.slots.register({ name: 'main', key: 'voice-assistant' }, () => h(Launcher, { strings }))
          const stopIcon = ctx.slots.register({ name: 'sidebar.panellist', id: 'voice-assistant', order: 40, label: () => strings.nav }, SidebarIcon)
          return () => {
            stopIcon?.()
            stopMain?.()
          }
        }))
      },
    }
  },
})
