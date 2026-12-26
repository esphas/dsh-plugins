window.__ModuleLoader__.load({
  id: 'multiverse',
  factory(require) {
    const React = require('react')
    const { createElement: h, useEffect, useRef, useState } = React
    const kind = 'multiverse'
    const strings = {
      zh: {
        title: '隔离桌面', settings: '设置', projects: '运行项目', preview: '实时预览',
        on: '默认隔离已开启', off: '默认隔离已关闭', unknown: '隔离状态未知', unconfirmed: '更改未确认，请核对当前开关状态。',
        policy: '本会话默认隔离', retry: '重新连接', pending: '正在确认…',
        detail: '后续本地 pwsh（含子 Agent）每次使用新桌面，最长 1 小时。重启后重置。',
        warning: '只读模式下拒绝执行。仅隔离窗口，文件、网络、剪贴板、声音和键鼠仍共享。',
        inherited: '已继承主会话的默认隔离，请在主会话中关闭。', busy: '正在更新画面…',
        start: '查看', stop: '停止预览', viewing: '预览中', none: '本会话暂无运行项目。',
        hint: '运行 desktop_exec，或开启默认隔离后运行本地 pwsh。', choose: '选择一个项目查看窗口',
        privacy: '仅完整访问模式可查看本会话的受管窗口。停止预览不会终止任务。',
        restricted: '当前权限不支持预览', waiting: '等待可预览窗口…', ended: '本次运行已结束。',
        unavailable: '暂时无法取图。部分 GPU 窗口不支持预览。', black: '窗口返回黑帧，请以应用截图为准。',
        frame: '隔离窗口实时画面', failed: '无法确认隔离状态。请先重连，再运行测试。',
      },
      en: {
        title: 'Private desktop', settings: 'Settings', projects: 'Running projects', preview: 'Live preview',
        on: 'Default isolation is on', off: 'Default isolation is off', unknown: 'Isolation status unknown', unconfirmed: 'Change not confirmed. Check the current switch setting.',
        policy: 'Isolate this session by default', retry: 'Reconnect', pending: 'Checking…',
        detail: 'Each new local pwsh call, including subagents, gets a fresh desktop for up to one hour. Resets on restart.',
        warning: 'Only windows are isolated. Files, network, clipboard, audio and input are shared. Read-only sessions cannot run isolated commands.',
        inherited: 'Inherited from the main session. Turn it off there.', busy: 'Updating preview…',
        start: 'View', stop: 'Stop preview', viewing: 'Viewing', none: 'No projects running in this session.',
        hint: 'Run desktop_exec, or enable isolation and run local pwsh.', choose: 'Select a project to preview its window',
        privacy: 'Full access only. Shows managed windows in this session. Stopping preview does not stop the job.',
        restricted: 'Preview unavailable with these permissions', waiting: 'Waiting for a window…', ended: 'Run finished.',
        unavailable: 'Cannot get a frame. Some GPU windows do not support preview.', black: 'Black frame. Check the app’s own screenshots.',
        frame: 'Live private window', failed: 'Cannot confirm isolation. Reconnect before testing.',
      },
    }
    const codec = typeSymbol => ({ mode: 'strict', typeSymbol, create: () => ({ parse: value => value }), decode: value => value })
    const remote = { package: kind, descriptors: [{
      id: 'multiverse#multiverse.control', namespace: kind, method: 'control', service: kind,
      invocation: { kind: 'direct' }, cancellation: { parameter: 'signal' },
      parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('DesktopRequest') }],
      result: codec('DesktopState'),
    }] }
    // Compact ghost controls, shared by independently mounted toolbar and tab slots.
    const controlCss = `
      .mv-button {
        box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;flex:none;
        height:28px;padding:0 10px;border:0;border-radius:8px;background:transparent;
        color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px;cursor:pointer;
      }
      @media (hover:hover) {
        .mv-button:hover:not(:disabled) {background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2))}
      }
      .mv-button:active:not(:disabled) {background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-border-l1))}
      .mv-button:focus-visible,.mv-switch:focus-visible {
        outline:2px solid var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary));outline-offset:2px;
      }
    `
    const buttonCss = controlCss + `
      .mv-open {position:relative}
      .mv-icon {display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px}
      .mv-open[data-on=true]::after {content:'';position:absolute;right:4px;top:3px;width:6px;height:6px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-state-success-primary);box-shadow:0 0 0 1px var(--dsw-alias-bg-base)}
      .mv-open[data-unknown=true]::after {content:'?';position:absolute;right:2px;top:1px;font-size:11px;line-height:1;color:var(--dsw-alias-state-warn-primary)}
      .mv-tip {
        position:fixed;inset:auto;margin:0;z-index:1100;pointer-events:none;box-sizing:border-box;
        width:max-content;max-width:min(360px,calc(100vw - 24px));max-height:calc(100vh - 24px);overflow:auto;
        padding:3px 7px;border:0;border-radius:8px;font-size:13px;line-height:20px;white-space:pre-line;overflow-wrap:anywhere;
        background:var(--dsw-alias-tooltip-bg,var(--dsw-alias-label-primary));
        color:var(--dsw-alias-toast-label,var(--dsw-alias-tooltip-label,var(--dsw-alias-bg-base)));
      }
    `
    const panelCss = controlCss + `
      .mv-panel {box-sizing:border-box;height:100%;min-width:0;overflow:auto;overscroll-behavior:contain;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;overflow-wrap:anywhere;container-type:inline-size}
      .mv-panel section {padding:14px 16px;border-bottom:1px solid var(--dsw-alias-border-l1)}
      .mv-panel section:last-child {border:0}
      .mv-panel h3 {margin:0;font-size:14px;line-height:22px;font-weight:600}
      .mv-panel p {margin:6px 0 0}
      .mv-panel p,.mv-count,.mv-panel code,.mv-sub {font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
      .mv-row {display:flex;align-items:center;justify-content:space-between;gap:8px}
      .mv-setting {margin-top:8px;min-height:28px}
      .mv-switch {flex:none;box-sizing:border-box;width:36px;height:20px;border:0;border-radius:999px;corner-shape:round;padding:2px;background:var(--dsw-alias-border-l3,var(--dsw-alias-label-secondary));cursor:pointer}
      .mv-switch:disabled,.mv-switch[aria-disabled=true] {cursor:default;opacity:.4}
      .mv-switch::before {content:'';display:block;width:16px;height:16px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-switch-thumb,var(--dsw-alias-bg-base))}
      @media (prefers-reduced-motion:no-preference) {.mv-switch::before {transition:transform 120ms ease}}
      .mv-switch[aria-checked=true] {background:var(--dsw-alias-brand-primary)}
      .mv-switch[aria-checked=true]::before {transform:translateX(16px);background:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-bg-base))}
      .mv-count {display:inline-block;font-weight:400;margin-inline-start:6px;font-variant-numeric:tabular-nums}
      .mv-list {display:grid;gap:4px;max-height:min(32dvh,320px);overflow:auto;margin:8px 0 0;padding:0;list-style:none}
      .mv-project {padding:8px 6px 8px 10px;border-radius:8px;background:var(--dsw-alias-bg-layer-1)}
      .mv-project[data-active=true] {background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-bg-layer-2))}
      .mv-viewing {display:inline-flex;align-items:center;gap:5px;padding:0 10px;min-height:28px;flex:none}
      .mv-viewing::before {content:'';width:6px;height:6px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-state-idle-primary,var(--dsw-alias-label-secondary))}
      .mv-viewing[data-live=true]::before {background:var(--dsw-alias-state-success-primary)}
      .mv-info {min-width:0;flex:1}
      .mv-info code {display:block;user-select:text;margin-top:2px}
      .mv-preview-head {flex-wrap:wrap;min-height:28px}
      .mv-display {display:grid;place-items:center;margin-top:8px;min-height:126px;background:var(--dsw-alias-bg-layer-1);border-radius:8px;overflow:hidden}
      .mv-display[data-active=true] {min-height:clamp(126px,calc(56.25cqi - 18px),65dvh)}
      .mv-display[data-image=true] {aspect-ratio:16/9;max-height:65dvh;width:100%;grid-template-rows:minmax(0,1fr);grid-template-columns:minmax(0,1fr)}
      .mv-display img {display:block;width:100%;height:100%;object-fit:contain}
      .mv-empty {display:grid;justify-items:center;gap:8px;text-align:center;padding:18px;color:var(--dsw-alias-label-secondary)}
      .mv-panel progress {display:block;width:100%;height:4px;accent-color:var(--dsw-alias-brand-primary)}
      .mv-alert {padding:16px}
      .mv-panel [role=alert] {color:var(--dsw-alias-state-error-primary)}
      @container (width < 260px) {.mv-panel section {padding:10px}.mv-project {flex-wrap:wrap}.mv-info {flex-basis:100%}}
    `

    function Monitor({ size = 16 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('rect', { x: 3, y: 4, width: 18, height: 13, rx: 2.5 }), h('path', { d: 'M8 21h8M12 17v4M8 8l3 2.5L8 13m5 0h3' }))
    }

    function Tip({ anchor, text }) {
      const bubble = useRef(null)
      React.useLayoutEffect(() => {
        const node = bubble.current, win = node.ownerDocument.defaultView
        function place() {
          const box = anchor.current?.getBoundingClientRect()
          if (!box) return
          const x = box.left + (box.width - node.offsetWidth) / 2
          node.style.left = `${Math.max(12, Math.min(x, win.innerWidth - node.offsetWidth - 12))}px`
          node.style.top = `${box.top >= node.offsetHeight + 18 ? box.top - node.offsetHeight - 6 : box.bottom + 6}px`
        }
        place()
        win.addEventListener('resize', place)
        win.addEventListener('scroll', place, true)
        return () => { win.removeEventListener('resize', place); win.removeEventListener('scroll', place, true) }
      }, [anchor, text])
      return h('span', { ref: bubble, className: 'mv-tip', role: 'tooltip' }, text)
    }

    async function control(api, sessionId, request, signal) {
      const reply = await api.control({ sessionId, ...request }, AbortSignal.any([signal, AbortSignal.timeout(5000)]))
      signal.throwIfAborted()
      if (!reply.ok) throw reply.error
      return reply.value
    }

    function Launcher({ sessionId, api, sidebar, Portal, indicators, t }) {
      const anchor = useRef(null)
      const [tip, show] = useState(null), [enabled, setEnabled] = useState(undefined)
      // Keep a quick pass across the toolbar quiet; keyboard focus has no delay.
      useEffect(() => {
        if (tip !== 'pending') return
        const timer = setTimeout(() => show(value => value === 'pending' ? 'hover' : value), 350)
        return () => clearTimeout(timer)
      }, [tip])
      // Only a policy bit reaches the toolbar. Never retain a project list or JPEG here.
      useEffect(() => {
        const doc = anchor.current.ownerDocument
        let pending, timer
        function stop() { clearTimeout(timer); pending?.abort() }
        function receive(owner, value) {
          if (owner !== sessionId) return
          stop()
          setEnabled(value)
          if (!doc.hidden) timer = setTimeout(check, 15000)
        }
        async function check() {
          stop()
          if (doc.hidden) { show(null); return }
          const cancel = pending = new AbortController()
          try {
            const value = await control(api, sessionId, { action: 'status' }, cancel.signal)
            if (!cancel.signal.aborted) receive(sessionId, value.enabled)
          } catch { if (!cancel.signal.aborted) receive(sessionId, null) }
        }
        indicators.add(receive)
        doc.addEventListener('visibilitychange', check)
        void check()
        return () => { stop(); indicators.delete(receive); doc.removeEventListener('visibilitychange', check) }
      }, [api, sessionId, indicators])
      const title = t('title')
      return h(React.Fragment, null,
        h('style', null, buttonCss),
        h('button', { type: 'button', className: 'mv-button mv-open', ref: anchor, 'data-on': enabled === true, 'data-unknown': enabled === null,
          'aria-label': title, 'aria-description': t(enabled == null ? 'unknown' : enabled ? 'on' : 'off'),
          onPointerEnter: e => { if (e.pointerType !== 'touch') show(value => value ?? 'pending') },
          onPointerLeave: () => show(value => value === 'focus' ? value : null),
          onPointerDown: () => show(null),
          onFocus: e => { if (e.currentTarget.matches(':focus-visible')) show('focus') }, onBlur: () => show(null),
          onClick: () => {
            show(null)
            if (sidebar.mounted.getSnapshot() === sessionId) sidebar.openTab(kind)
          },
        }, h('span', { className: 'mv-icon' }, h(Monitor))),
        tip && h(Portal, { onKeyDownCapture: e => {
          if (e.key !== 'Escape') return
          if (tip === 'focus') { e.preventDefault(); e.stopPropagation() }
          show(null)
        } }, tip !== 'pending' && h(Tip, { anchor, text: title })))
    }

    function Desktop({ api, sessionId, t, indicators, lifetime }) {
      const panel = useRef(null), mutation = useRef(null)
      const previewSection = useRef(null), returnTo = useRef(null)
      const [unconfirmed, warn] = useState(false)
      const [visible, setVisible] = useState(false), [saving, save] = useState(false)
      const [state, update] = useState(null), [failed, fail] = useState(false)
      const [selected, select] = useState(null), [message, notify] = useState(null)
      const [revision, refresh] = useState(0)
      const labelId = React.useId()
      useEffect(() => {
        const doc = panel.current.ownerDocument
        function visibility() {
          setVisible(!doc.hidden)
          if (doc.hidden) { returnTo.current = null; select(null); update(null); notify(null) }
        }
        visibility()
        doc.addEventListener('visibilitychange', visibility)
        return () => { mutation.current?.abort(); doc.removeEventListener('visibilitychange', visibility) }
      }, [])
      function report(value) {
        for (const listener of indicators) listener(sessionId, value)
      }
      useEffect(() => {
        if (!visible || saving) return
        const cancel = new AbortController()
        const signal = AbortSignal.any([cancel.signal, lifetime])
        let timer
        async function tick() {
          if (signal.aborted) return
          try {
            const action = selected ? { action: 'frame', runId: selected } : { action: 'status' }
            const value = await control(api, sessionId, action, signal)
            if (signal.aborted || mutation.current || panel.current?.ownerDocument.hidden) return
            fail(false)
            report(value.enabled)
            update({ ...value, runId: selected })
            if (['ended', 'restricted'].includes(value.status)) { returnTo.current = null; notify(value.status); select(null) }
          } catch {
            if (signal.aborted || mutation.current) return
            if (selected) { notify('unavailable'); select(null); update(null) }
            else { update(null); fail(true); report(null) }
          }
          timer = setTimeout(tick, selected ? 550 : 1600)
        }
        void tick()
        return () => { clearTimeout(timer); cancel.abort() }
      }, [api, sessionId, selected, saving, visible, revision, lifetime, indicators])
      async function change(enabled) {
        if (mutation.current) return
        const cancel = mutation.current = new AbortController()
        warn(false)
        save(true)
        try {
          const value = await control(api, sessionId, { action: 'set', enabled }, AbortSignal.any([cancel.signal, lifetime]))
          if (!cancel.signal.aborted) { update(value); report(value.enabled) }
        } catch {
          if (!cancel.signal.aborted) { update(null); fail(true); warn(true); select(null); report(null) }
        } finally {
          mutation.current = null
          if (!cancel.signal.aborted) save(false)
        }
      }
      React.useLayoutEffect(() => {
        if (selected) {
          previewSection.current?.querySelector('button')?.focus({ preventScroll: true })
          previewSection.current?.scrollIntoView({ block: 'nearest' })
        } else if (returnTo.current) {
          returnTo.current.querySelector('button')?.focus()
          returnTo.current = null
        }
      }, [selected])
      function choose(id, trigger) {
        // The keyed row survives while its View button becomes a status label.
        if (trigger) returnTo.current = trigger.closest('li')
        notify(null)
        select(id)
        update({ enabled: state.enabled, inherited: state.inherited, runs: state.runs })
      }
      const progress = key => h('progress', { 'aria-label': t(key) })
      const action = (key, click, label) => h('button', { type: 'button', className: 'mv-button', 'aria-label': label, onClick: click }, t(key))
      const settings = state && h('section', null,
        h('h3', null, t('settings')),
        h('div', { className: 'mv-row mv-setting' }, h('span', { id: labelId }, t('policy')),
          h('button', { type: 'button', className: 'mv-switch', role: 'switch', 'aria-labelledby': labelId,
            'aria-checked': state.enabled, disabled: state.inherited, 'aria-disabled': saving || !!state.inherited,
            onClick: () => { if (!saving && !state.inherited) void change(!state.enabled) } })),
        unconfirmed && h('p', { role: 'alert' }, t('unconfirmed')),
        saving && progress('pending'), h('p', null, t(state.inherited ? 'inherited' : 'detail')), h('p', null, t('warning')))
      const current = state?.runs.find(run => run.id === selected)
      const image = !!current?.preview && state.runId === selected && state.status === 'frame'
      const projects = state && h('section', null,
        h('h3', null, t('projects'), h('span', { className: 'mv-count' }, state.runs.length)),
        state.runs.length ? h('ul', { className: 'mv-list' }, state.runs.map(run => {
          const active = selected === run.id
          return h('li', { key: run.id, className: 'mv-row mv-project', 'data-active': active },
            h('div', { className: 'mv-info' }, h('bdi', null, run.label),
              h('code', null, run.id.slice(0, 8), run.job && ` · ${run.job}`),
              !run.preview && h('span', { className: 'mv-sub' }, t('restricted'))),
            run.preview && (active ? h('span', { className: 'mv-sub mv-viewing', 'data-live': image }, t('viewing')) :
              action('start', event => choose(run.id, event.currentTarget), `${t('start')} ${run.label} ${run.id.slice(0, 8)}`)))
        })) : h('p', null, t('none'), ' ', t('hint')))
      const status = current ? (['black', 'unavailable', 'busy'].includes(state.status) ? state.status : 'waiting') : message || 'choose'
      const preview = state && h('section', { ref: previewSection },
        h('div', { className: 'mv-row mv-preview-head' }, h('h3', null, t('preview'), current && h('span', { className: 'mv-count' }, selected.slice(0, 8))),
          selected && action('stop', () => choose(null))),
        h('div', { className: 'mv-display', 'data-active': !!current, 'data-image': image }, image ?
          h('img', { src: `data:image/jpeg;base64,${state.jpeg}`, alt: t('frame'), draggable: false }) :
          h('div', { role: 'status', className: 'mv-empty' }, h(Monitor, { size: 28 }), t(status), current && progress('preview'))),
        h('p', null, t('privacy')))
      return h('div', { className: 'mv-panel', ref: panel, role: 'region', 'aria-label': t('title') },
        h('style', null, panelCss), failed ? h('div', { className: 'mv-alert', role: 'alert' }, t('failed'), ' ', action('retry', () => refresh(n => n + 1))) :
          !state ? progress('pending') : h(React.Fragment, null, settings, projects, preview))
    }

    return {
      inject: ['remote', 'slots', 'locale', 'sidebarRight', 'sidebarRightTabs'],
      async apply(ctx) {
        if (ctx.remote.$host.isLoopback !== true) return
        ctx.effect(() => ctx.locale.register(kind, strings))
        const t = ctx.locale.bind(kind)
        const release = await ctx.remote.$mount(remote)
        ctx.effect(() => release)
        ctx.inject(['remote.multiverse', 'slots', 'sidebarRight', 'sidebarRightTabs'], inner => {
          const api = inner.remote.multiverse, sidebar = inner.sidebarRight
          const subscribe = listener => sidebar.mounted.subscribe(listener)
          const mountedId = () => sidebar.mounted.getSnapshot()
          const indicators = new Set()
          const title = () => t('title')
          inner.effect(() => inner.sidebarRightTabs.register({ id: kind, kind, title, keepMounted: false }))
          inner.slots.inject('sidebar.right.pane.tab.title', () => inner.slots.register({
            name: 'sidebar.right.pane.tab.title', key: kind,
          }, () => title()))
          inner.slots.inject('sidebar.right.pane.tab', () => inner.slots.register({
            name: 'sidebar.right.pane.tab', key: kind,
          }, ({ sessionId, useAccess, useTabInfo }) => {
            const { tab } = useTabInfo()
            const allowed = useAccess('multiverse/control')
            if (!tab.visible) return null
            if (!allowed) return h('p', { role: 'status' }, t('restricted'))
            return h(Desktop, { key: sessionId, api, sessionId, t, indicators, lifetime: tab.signal })
          }))
          inner.slots.inject('conversation.input.left', () => inner.slots.register({
            name: 'conversation.input.left', id: kind, order: 35, label: title,
          }, ({ sessionId, useAccess, useDocumentPortal }) => {
            const Portal = useDocumentPortal()
            const mounted = React.useSyncExternalStore(subscribe, mountedId)
            return useAccess('multiverse/control') && mounted === sessionId ?
              h(Launcher, { key: sessionId, sessionId, api, sidebar, Portal, indicators, t }) : null
          }))
        })
      },
    }
  },
})
