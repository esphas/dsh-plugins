import { remote } from './protocol.js'
import en from './locale/en.json' with { type: 'json' }
import zh from './locale/zh.json' with { type: 'json' }

const ns = 'sessionDeletion'
const endpoint = 'sessionDeletion/deleteSession'

function install(ctx, Overlay) {
  const t = ctx.locale.bind(ns)
  const listeners = new Set()
  let current = null
  const dialog = {
    getSnapshot: () => current,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
  }
  function show(value) {
    current = value
    for (const fn of listeners) fn()
  }
  function cancel(target) {
    if (target === current && !target.busy) show(null)
  }
  async function confirm(target) {
    if (target !== current || target.busy) return
    const workspace = ctx.workspaces.list.getSnapshot().items.find(item => item.sessionIds.includes(target.sessionId))
    const pending = { ...target, busy: true }
    show(pending)
    let result, message
    try {
      result = await ctx.remote.sessionDeletion.deleteSession(target.sessionId)
      if (current !== pending) return
      await ctx.sessions.refresh()
      if (current !== pending) return
      message = 'failed'
      if (result.ok) {
        message = ctx.sessions.list.getSnapshot().ids.includes(target.sessionId) ? 'syncFailed' : 'deleted'
        if (result.value.some(id => ctx.sessions.retainInfo(id).getSnapshot().retainedBy.mainView > 0)) {
          ctx.uiWorkspace.startSession(workspace?.workspaceId)
        }
      }
    } catch {
      message = result?.ok ? 'syncFailed' : 'failed'
    }
    if (current !== pending) return
    show(null)
    ctx.contextMenus.notify(t(message), message === 'deleted')
  }

  const removeOverlay = ctx.slots.register({
    name: 'shell.overlay', id: 'session-deletion.confirm', locale: ns,
    inject: () => ({ hooks: { deletionDialog: dialog }, cancel, confirm }),
  }, Overlay)
  const removeMenu = ctx.contextMenus.register({
    id: 'session.delete', target: 'session', order: 601,
    observe: () => [ctx.locale],
    resolve: ({ sessionId, displayTitle }) => [{
      id: 'delete', label: t('delete'), icon: { key: 'workspace.delete' }, danger: true, afterContent: true,
      run() { if (!current) show({ sessionId, title: displayTitle?.trim() || sessionId }) },
    }],
  })
  return () => { current = null; removeMenu(); removeOverlay() }
}

window.__ModuleLoader__.load({
  id: remote.package,
  factory(require) {
    function Overlay({ useDeletionDialog, t, cancel, confirm }) {
      const React = require('react')
      const h = React.createElement
      const target = useDeletionDialog(value => value)
      const open = target !== null
      const ref = React.useRef(null)
      const status = React.useRef(null)
      const id = React.useId()
      React.useLayoutEffect(() => {
        if (!open) return
        const element = ref.current
        element.showModal() // Native focus containment; the first button is Cancel.
        return () => element.close()
      }, [open])
      React.useLayoutEffect(() => { status.current?.focus() }, [target?.busy])
      if (!open) return null
      return h('dialog', {
        ref, className: 'dsh-session-delete', 'aria-labelledby': id, 'aria-describedby': `${id}-body`,
        onCancel(event) { event.preventDefault(); cancel(target) },
      },
      h('style', null, styles),
      h('h2', { id }, t('title')),
      h('div', { id: `${id}-body` }, h('p', { dir: 'auto' }, target.title), t('warning')),
      target.busy
        ? h('footer', { role: 'status', ref: status, tabIndex: -1 }, t('deleting'), h('progress', { 'aria-label': t('deleting') }))
        : h('footer', null,
          h('button', { type: 'button', onClick: () => cancel(target) }, t('cancel')),
          h('button', { type: 'button', onClick: () => confirm(target) }, t('confirm'))))
    }
    return {
      inject: ['remote', 'remoteAccess', 'sessions', 'workspaces', 'uiWorkspace', 'locale', 'contextMenus', 'slots'],
      async apply(ctx) {
        const { meta: enMeta, ...english } = en
        const { meta: zhMeta, ...chinese } = zh
        ctx.effect(() => ctx.locale.register(ns, { en: english, zh: chinese }))
        await ctx.remote.$mount(remote)
        // The namespace is provided by $mount, so it cannot be a startup dependency.
        ctx.inject(['remote:sessionDeletion'], inner => {
          inner.effect(() => inner.remoteAccess.whenAccess(endpoint, () =>
            inner.slots.inject('shell.overlay', () => install(inner, Overlay))))
        })
      },
    }
  },
})

const styles = `
.dsh-session-delete{pointer-events:auto;box-sizing:border-box;width:420px;max-width:calc(100vw - 32px);max-height:calc(100dvh - 32px);overflow:auto;margin:auto;padding:24px;border-radius:16px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-secondary);font:inherit;font-size:14px;line-height:22px}
.dsh-session-delete::backdrop{background:color-mix(in srgb,var(--dsw-alias-label-primary) 24%,transparent)}
.dsh-session-delete h2{font-size:18px;line-height:26px;font-weight:600;margin:0 0 12px;color:var(--dsw-alias-label-primary)}
.dsh-session-delete p{overflow-wrap:anywhere;max-height:22vh;overflow:auto;margin:0 0 8px;color:var(--dsw-alias-label-primary)}
.dsh-session-delete footer{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:8px;margin-top:24px;min-height:36px}
.dsh-session-delete button{padding:6px 16px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer}
.dsh-session-delete button:last-child{color:var(--dsw-alias-state-error-primary)}
.dsh-session-delete button:hover{background:color-mix(in srgb,currentColor 8%,transparent)}
.dsh-session-delete button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.dsh-session-delete progress{height:5px;accent-color:var(--dsw-alias-brand-primary)}
`
