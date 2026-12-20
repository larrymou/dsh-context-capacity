/**
 * Browser half: the context-length input on this bundle's Plugins detail page.
 *
 * The field is the Host plugin's volatile `contextWindow` Config value. The
 * shared settings form writes it to the active profile and refreshes the
 * snapshot; the Host plugin re-caps the models from the new value.
 */

window.__ModuleLoader__.load({
  id: 'dsh-context-capacity',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'dshContextCapacity'
    const SETTINGS_NS = 'context-capacity'
    const SLOT_KEY = 'dsh-context-capacity'
    const DEFAULT_LIMIT = 450000

    const en = {
      title: 'Context length',
      description: 'Cap every pi-ai model at a working context length. Lowering the limit also scales maxTokens to match.',
      label: 'Working context length (tokens)',
      hint: 'A whole number of tokens. Default: {default}.',
      current: 'Current limit: {value} tokens.',
      apply: 'Apply',
      applying: 'Applying…',
      loading: 'Loading the current context length…',
      unavailable: 'This setting is unavailable. The context-capacity plugin may not be running.',
      readOnly: 'This configuration is read-only, so the context length cannot be changed here.',
      invalid: 'Enter a whole number of at least 1.',
      success: 'Applied. Active model limits are being updated.',
      failure: 'Could not apply that value. Check the current limit and try again.',
    }

    const zh = {
      title: '上下文长度',
      description: '为每个 pi-ai 模型设置工作上下文长度上限。降低上限时也会按比例缩放 maxTokens。',
      label: '上下文长度上限（token）',
      hint: '请输入整数 token 数。默认值：{default}。',
      current: '当前上限：{value} token。',
      apply: '应用',
      applying: '应用中…',
      loading: '正在读取当前上下文长度…',
      unavailable: '当前无法使用此设置；context-capacity 插件可能尚未运行。',
      readOnly: '当前配置为只读，无法在这里修改上下文长度。',
      invalid: '请输入大于等于 1 的整数。',
      success: '已应用，正在更新活动模型的上下文上限。',
      failure: '未能应用该数值；请检查当前上限后重试。',
    }

    const STYLES = `
.dsh-context-capacity-config { display: flex; flex-direction: column; gap: 12px; max-width: 780px; }
.dsh-context-capacity-config h2 { margin: 0; color: var(--dsw-alias-label-primary); font-size: 18px; font-weight: 600; line-height: 1.35; }
.dsh-context-capacity-description { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 1.6; }
.dsh-context-capacity-field { display: flex; flex-direction: column; gap: 7px; }
.dsh-context-capacity-label { color: var(--dsw-alias-label-primary); font-size: 13px; font-weight: 500; }
.dsh-context-capacity-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dsh-context-capacity-input { box-sizing: border-box; width: 190px; padding: 6px 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; font-variant-numeric: tabular-nums; }
.dsh-context-capacity-input:focus-visible, .dsh-context-capacity-button:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dsh-context-capacity-input[aria-invalid='true'] { border-color: var(--dsw-alias-state-error-primary); }
.dsh-context-capacity-button { min-height: 32px; padding: 0 14px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-brand-primary); color: var(--dsw-alias-label-primary-foreground); font: inherit; font-weight: 500; cursor: pointer; }
.dsh-context-capacity-button:disabled, .dsh-context-capacity-button[aria-disabled='true'], .dsh-context-capacity-input:disabled { cursor: not-allowed; opacity: 0.45; }
.dsh-context-capacity-hint { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.5; }
.dsh-context-capacity-message { margin: 0; font-size: 12px; line-height: 1.5; }
.dsh-context-capacity-message[data-tone='error'] { color: var(--dsw-alias-state-error-primary); }
.dsh-context-capacity-message[data-tone='success'] { color: var(--dsw-alias-state-success-primary); }
.dsh-context-capacity-status { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 1.5; }
`

    /** Parse the numeric draft without accepting zero, fractions, or unsafe integers. */
    function parseLimit(text) {
      const trimmed = text.trim()
      if (trimmed === '') return undefined
      const value = Number(trimmed)
      return Number.isSafeInteger(value) && value >= 1 ? value : undefined
    }

    /**
     * Render the editable context length from the shared settings form.
     * @param props - the slot's locale seat plus the form bound by apply().
     */
    function ContextCapacityConfig({ form, t }) {
      const subscribe = React.useCallback(listener => form.subscribe(listener), [form])
      const getSnapshot = React.useCallback(() => form.getSnapshot(), [form])
      const snapshot = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
      const id = React.useId()
      const hintId = `${id}-hint`
      const messageId = `${id}-message`

      const value = snapshot.status === 'ready' && snapshot.value
        && Number.isInteger(snapshot.value.contextWindow) ? snapshot.value.contextWindow : undefined
      const ready = value !== undefined
      const writable = snapshot.writable === true
      const [draft, setDraft] = React.useState(() => ready ? String(value) : '')
      const [touched, setTouched] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState(undefined)

      React.useEffect(() => {
        if (ready) setDraft(String(value))
      }, [ready, value])

      const parsed = parseLimit(draft)
      const invalid = parsed === undefined
      const showInvalid = touched && invalid
      const unchanged = ready && parsed === value
      const disabled = !ready || !writable || busy
      const canSubmit = !disabled && !invalid && !unchanged

      const edit = (event) => {
        setDraft(event.target.value)
        setTouched(true)
        setNotice(undefined)
      }

      const submit = (event) => {
        event.preventDefault()
        setTouched(true)
        if (!canSubmit) return
        setBusy(true)
        setNotice(undefined)
        void form.mutate([{ op: 'set', path: ['contextWindow'], value: parsed }])
          .then((accepted) => {
            setNotice(accepted ? 'success' : 'failure')
          }, () => {
            setNotice('failure')
          })
          .finally(() => setBusy(false))
      }

      let status
      if (!ready) {
        status = snapshot.status === 'ready' ? 'unavailable' : snapshot.status
      } else if (!writable) {
        status = 'readOnly'
      }

      const message = showInvalid
        ? { text: t('invalid'), tone: 'error' }
        : notice === 'success'
          ? { text: t('success'), tone: 'success' }
          : notice === 'failure'
            ? { text: t('failure'), tone: 'error' }
            : undefined

      return h('div', { className: 'dsh-context-capacity-config' },
        h('style', null, STYLES),
        h('h2', null, t('title')),
        h('p', { className: 'dsh-context-capacity-description' }, t('description')),
        h('form', { onSubmit: submit, noValidate: true },
          h('div', { className: 'dsh-context-capacity-field' },
            h('label', { className: 'dsh-context-capacity-label', htmlFor: id }, t('label')),
            h('div', { className: 'dsh-context-capacity-row' },
              h('input', {
                id,
                className: 'dsh-context-capacity-input',
                name: 'contextWindow',
                type: 'number',
                min: 1,
                step: 1,
                inputMode: 'numeric',
                autoComplete: 'off',
                value: draft,
                onChange: edit,
                disabled,
                'aria-invalid': showInvalid ? true : undefined,
                'aria-describedby': message ? `${hintId} ${messageId}` : hintId,
              }),
              h('button', {
                className: 'dsh-context-capacity-button',
                type: 'submit',
                // Keep keyboard focus on the button while busy or invalid.
                disabled: !ready || !writable,
                'aria-disabled': !canSubmit || undefined,
              }, busy ? t('applying') : t('apply')),
            ),
            h('p', { id: hintId, className: 'dsh-context-capacity-hint' },
              ready ? `${t('hint', { default: DEFAULT_LIMIT })} ${t('current', { value })}` : ''),
            status === 'loading'
              ? h('p', { className: 'dsh-context-capacity-status', role: 'status' }, t('loading'))
              : status === 'unavailable' || status === 'readOnly'
                ? h('p', { className: 'dsh-context-capacity-status', role: 'status' }, t(status))
                : null,
            message
              ? h('p', {
                id: messageId,
                className: 'dsh-context-capacity-message',
                'data-tone': message.tone,
                role: message.tone === 'error' ? 'alert' : 'status',
              }, message.text)
              : null,
          ),
        ),
      )
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'context-capacity: dictionaries')
        const form = ctx.configForms.get(SETTINGS_NS)
        ctx.effect(
          () => ctx.configForms.whileServed([SETTINGS_NS], () =>
            ctx.slots.inject('plugins.bundle.config', () =>
              ctx.slots.register({
                name: 'plugins.bundle.config',
                key: SLOT_KEY,
                locale: NS,
              }, props => h(ContextCapacityConfig, { ...props, form }))),
          ),
          'context-capacity: detail page configuration',
        )
      },
    }
  },
})
