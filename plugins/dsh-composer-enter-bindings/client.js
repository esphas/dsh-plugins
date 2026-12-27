/**
 * Composer Enter bindings — browser half.
 *
 * Standard mode is a no-op: the built-in composer already sends on plain
 * Enter, uses the complementary delivery on Ctrl/Cmd+Enter, and inserts a
 * line on Shift+Enter.
 *
 * Swapped mode replaces those three physical gestures with the built-in ones:
 *   plain Enter      -> Shift+Enter (line break)
 *   Ctrl/Cmd+Enter   -> plain Enter    (send)
 *   Shift+Enter      -> Ctrl/Cmd+Enter (other delivery)
 *
 * The physical event is cancelled during document capture, then a synthetic
 * keydown is dispatched to the same composer editor. The built-in Lexical
 * keymap therefore keeps ownership of menus, IME guarantees, upload guards,
 * empty-draft Steer, and submission policy.
 */
window.__ModuleLoader__.load({
  id: 'dsh-composer-enter-bindings',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'composerEnterBindings'
    const ENTRY_ID = 'composer-enter-bindings'
    const FIELD = 'enterMode'
    const SEND = 'send'
    const NEWLINE = 'newline'

    const EN = {
      title: 'Composer Enter shortcuts',
      descSend: 'Enter sends · Shift+Enter adds a line · Ctrl/Cmd+Enter uses the other delivery when available',
      descNewline: 'Enter adds a line · Ctrl/Cmd+Enter sends · Shift+Enter uses the other delivery when available',
      send: 'Send',
      newline: 'New line',
      busyNote: '“Send behavior while busy” still determines whether to Queue or Steer.',
      shortcutNote: 'Shortcut reference labels stay standard. “Send behavior while busy” still determines whether to Queue or Steer.',
      saveFailed: 'Could not save this preference. The previous mapping is still active.',
    }
    const ZH = {
      title: '输入框 Enter 快捷键',
      descSend: 'Enter 发送 · Shift+Enter 换行 · 可用时 Ctrl/Cmd+Enter 以另一方式发送',
      descNewline: 'Enter 换行 · Ctrl/Cmd+Enter 发送 · 可用时 Shift+Enter 以另一方式发送',
      send: '发送',
      newline: '换行',
      busyNote: '「繁忙时的发送行为」仍决定忙碌时排队或插话。',
      shortcutNote: '快捷键参考仍显示标准键位；「繁忙时的发送行为」仍决定忙碌时排队或插话。',
      saveFailed: '设置未能保存，仍使用之前的键位。',
    }

    const CSS = `
.dsh-ceb-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 16px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.dsh-ceb-copy {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-right: 48px;
}
.dsh-ceb-title {
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  font-weight: 400;
  line-height: 22px;
}
.dsh-ceb-desc {
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  font-weight: 400;
  line-height: 18px;
}
.dsh-ceb-note {
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  line-height: 16px;
}
.dsh-ceb-error {
  color: var(--dsw-alias-state-error-primary);
  font-size: 12px;
  line-height: 18px;
}
.dsh-ceb-group {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 2px;
  height: 36px;
  padding: 2px;
  box-sizing: border-box;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
}
.dsh-ceb-option {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 14px;
  line-height: 22px;
  height: 32px;
  padding: 0 12px;
  border-radius: calc(var(--dsw-radius-md) - 2px);
  cursor: pointer;
  white-space: nowrap;
}
.dsh-ceb-option[aria-pressed="true"] {
  background: var(--dsw-alias-bg-overlay);
  color: var(--dsw-alias-label-primary);
}
@media (hover: hover) {
  .dsh-ceb-option:not(:disabled):hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}
.dsh-ceb-option:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 2px;
}
.dsh-ceb-option:disabled {
  cursor: default;
  opacity: 0.55;
}
@media (max-width: 767px) {
  .dsh-ceb-copy { padding-right: 16px; }
}
`
    const COMPOSITION_GRACE_MS = 10
    const COMPOSITION_GRACE_UNTIL = new WeakMap()
    const SWAPPED_EVENT = new WeakSet()

    /**
     * Whether the running browser reports an Apple platform.
     * @returns {boolean} true for macOS and iOS.
     */
    function applePlatform() {
      if (typeof navigator === 'undefined') return false
      return /Mac|iPod|iPhone|iPad/.test(navigator.platform || '')
    }

    /**
     * Translate one physical Enter gesture into the built-in gesture it should
     * perform in swapped mode.
     * @param {KeyboardEvent} event - physical keydown.
     * @param {boolean} apple - whether to use Command for the accelerated chord.
     * @returns {{shiftKey: boolean, ctrlKey: boolean, metaKey: boolean} | null}
     *   modifier state for the replacement event, or null to leave the event alone.
     */
    function planSwap(event, apple) {
      if (event.key !== 'Enter' || event.altKey) return null
      if (typeof event.getModifierState === 'function' && event.getModifierState('AltGraph')) return null
      if ((event.ctrlKey && event.metaKey) || (event.shiftKey && (event.ctrlKey || event.metaKey))) return null
      const plain = !event.ctrlKey && !event.metaKey && !event.shiftKey
      if (plain) return { shiftKey: true, ctrlKey: false, metaKey: false }
      if (!event.shiftKey && (event.ctrlKey || event.metaKey)) {
        return { shiftKey: false, ctrlKey: false, metaKey: false }
      }
      if (event.shiftKey) {
        return apple
          ? { shiftKey: false, ctrlKey: false, metaKey: true }
          : { shiftKey: false, ctrlKey: true, metaKey: false }
      }
      return null
    }

    /**
     * Find the composer editor containing an event target.
     * @param {EventTarget | null} target - physical event target.
     * @returns {Element | null} the editor root, or null outside a composer.
     */
    function composerEditorOf(target) {
      if (target === null || typeof target !== 'object' || typeof target.closest !== 'function') return null
      return target.closest('[data-composer-input]')
    }

    /**
     * Whether an editor is inside the composer's IME composition window.
     * @param {Element} editor - composer editor root.
     * @returns {boolean} true while composition should own Enter.
     */
    function composingEditor(editor) {
      return editor.closest('[data-composer-composing]') !== null
    }

    /**
     * Whether a slash/reference trigger menu is currently open. The built-in
     * keymap settles the highlighted item on Enter; mapped plain Enter is
     * allowed through so that menu selection keeps its usual gesture.
     * @returns {boolean} true while a trigger menu is mounted.
     */
    function triggerMenuOpen() {
      return typeof document !== 'undefined' && document.querySelector('[data-trigger-menu]') !== null
    }

    /**
     * Cancel one physical event and hand the equivalent built-in gesture to
     * the same editor.
     * @param {KeyboardEvent} event - physical event being replaced.
     * @param {{shiftKey: boolean, ctrlKey: boolean, metaKey: boolean}} plan - target modifiers.
     */
    function dispatchReplacement(event, plan) {
      event.preventDefault()
      event.stopImmediatePropagation()
      const replacement = new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        location: 0,
        bubbles: true,
        cancelable: true,
        composed: true,
        altKey: false,
        shiftKey: plan.shiftKey,
        ctrlKey: plan.ctrlKey,
        metaKey: plan.metaKey,
        repeat: event.repeat,
      })
      for (const [name, value] of [['keyCode', 13], ['which', 13]]) {
        try {
          Object.defineProperty(replacement, name, { configurable: true, get: () => value })
        } catch (_error) {
          // Some engines expose a non-configurable legacy getter; the built-in
          // keymap only reads key/modifier flags.
        }
      }
      SWAPPED_EVENT.add(replacement)
      try {
        event.target.dispatchEvent(replacement)
      } finally {
        SWAPPED_EVENT.delete(replacement)
      }
    }

    /**
     * Render the General Settings row.
     * @param {object} props - slot props and the injected form face.
     * @returns {object} React element.
     */
    function SettingsRow({ useEnterMode, setEnterMode, t }) {
      const snapshot = useEnterMode(value => value)
      const [failed, setFailed] = React.useState(false)
      const mode = snapshot.value?.[FIELD] === NEWLINE ? NEWLINE : SEND
      const disabled = snapshot.status !== 'ready' || !snapshot.writable
      const choose = (next) => {
        if (next === mode || disabled) return
        setFailed(false)
        try {
          Promise.resolve(setEnterMode(next)).then(
            (accepted) => { if (!accepted) setFailed(true) },
            () => { setFailed(true) },
          )
        } catch (_error) {
          setFailed(true)
        }
      }
      return h('div', { className: 'dsh-ceb-row' },
        h('style', null, CSS),
        h('div', { className: 'dsh-ceb-copy' },
          h('div', { className: 'dsh-ceb-title' }, t('title')),
          h('div', { className: 'dsh-ceb-desc' }, t(mode === SEND ? 'descSend' : 'descNewline')),
          h('div', { className: 'dsh-ceb-note' }, t(mode === NEWLINE ? 'shortcutNote' : 'busyNote')),
          failed ? h('div', { className: 'dsh-ceb-error', role: 'status' }, t('saveFailed')) : null,
        ),
        h('div', { className: 'dsh-ceb-group', role: 'group', 'aria-label': t('title') },
          h('button', {
            type: 'button',
            className: 'dsh-ceb-option',
            'aria-pressed': mode === SEND,
            disabled,
            onClick: () => { choose(SEND) },
          }, t('send')),
          h('button', {
            type: 'button',
            className: 'dsh-ceb-option',
            'aria-pressed': mode === NEWLINE,
            disabled,
            onClick: () => { choose(NEWLINE) },
          }, t('newline')),
        ),
      )
    }

    /**
     * Install the document-capture remapper and follow the durable preference.
     * @param {object} ctx - browser plugin context.
     * @param {object} form - config form for this bundle's Loader row.
     */
    function installRemapper(ctx, form) {
      let mode = SEND
      const sync = () => {
        const value = form.getSnapshot().value
        mode = value?.[FIELD] === NEWLINE ? NEWLINE : SEND
      }
      sync()
      ctx.effect(() => {
        const off = form.subscribe(sync)
        return () => { off() }
      }, 'composer enter bindings: preference')

      ctx.effect(() => {
        const onCompositionStart = (event) => {
          const editor = composerEditorOf(event.target)
          if (editor !== null) COMPOSITION_GRACE_UNTIL.delete(editor)
        }
        const onCompositionEnd = (event) => {
          const editor = composerEditorOf(event.target)
          if (editor !== null) COMPOSITION_GRACE_UNTIL.set(editor, Date.now() + COMPOSITION_GRACE_MS)
        }
        const onKeyDown = (event) => {
          if (SWAPPED_EVENT.has(event) || mode !== NEWLINE || event.defaultPrevented) return
          const editor = composerEditorOf(event.target)
          if (editor === null) return
          const graceUntil = COMPOSITION_GRACE_UNTIL.get(editor) ?? 0
          if (event.isComposing || event.keyCode === 229 || Date.now() < graceUntil || composingEditor(editor)) return
          // Let plain Enter settle an open trigger menu through the built-in
          // arbitration; every other gesture keeps its swapped meaning.
          const plain = !event.ctrlKey && !event.metaKey && !event.shiftKey
          if (plain && triggerMenuOpen()) return
          const plan = planSwap(event, applePlatform())
          if (plan === null) return
          dispatchReplacement(event, plan)
        }
        document.addEventListener('compositionstart', onCompositionStart, true)
        document.addEventListener('compositionend', onCompositionEnd, true)
        document.addEventListener('keydown', onKeyDown, true)
        return () => {
          document.removeEventListener('compositionstart', onCompositionStart, true)
          document.removeEventListener('compositionend', onCompositionEnd, true)
          document.removeEventListener('keydown', onKeyDown, true)
        }
      }, 'composer enter bindings: keydown')
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en: EN, zh: ZH }))
        const form = ctx.configForms.get(ENTRY_ID)
        installRemapper(ctx, form)
        const face = () => ({
          hooks: { enterMode: form },
          setEnterMode: mode => form.set(FIELD, mode),
        })
        ctx.effect(() => ctx.configForms.whileServed([ENTRY_ID], () => ctx.slots.inject(
          'settings.general.item',
          () => ctx.slots.register({
            name: 'settings.general.item',
            id: ENTRY_ID,
            order: 21,
            locale: NS,
            inject: face,
          }, SettingsRow),
        )), 'composer enter bindings: settings row')
      },
      __test: {
        planSwap,
        constants: { SEND, NEWLINE, FIELD, ENTRY_ID },
      },
    }
  },
})
