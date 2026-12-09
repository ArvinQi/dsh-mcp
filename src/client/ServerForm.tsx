import { useEffect, useRef, useState, type ReactNode } from 'react'
import type {
  McpManagerFailure, McpOAuthStartRequest, McpOAuthStatus, McpServerId, McpServerView,
} from './types.ts'
import type {
  McpDraft, McpTestOutcome,
} from './mcp-store.ts'
import { parseArgs } from './mcp-store.ts'
import type { McpSettingsLocaleKey } from './locales.ts'
import controls from './controls.module.css'
import css from './ServerForm.module.css'

/** Poll interval of the authorization status while a flow is pending. */
export const OAUTH_POLL_MS = 5000

/** The Remote verbs the editor needs; structurally the section's inject face. */
export interface McpServerFormRemote {
  save: (draft: McpDraft) => Promise<McpManagerFailure | null>
  remove: (id: McpServerId) => Promise<McpManagerFailure | null>
  test: (draft: McpDraft) => Promise<McpTestOutcome>
  list: () => Promise<readonly McpServerView[]>
  /** Start (or reuse) an OAuth flow; the list row's button drives it. */
  oauthStart: (request: McpOAuthStartRequest) => Promise<string>
  /** Poll one server's authorization state (the editor uses this for its status line). */
  oauthStatus: (serverName: string) => Promise<McpOAuthStatus>
}

/** Store actions the editor drives. */
export interface McpServerFormActions {
  updateDraft: (patch: Partial<McpDraft>) => void
  cancelEdit: () => void
  setBusy: (busy: 'save' | 'remove' | null) => void
  setTestRunning: (running: boolean) => void
  setTest: (test: McpTestOutcome | null) => void
  setServers: (servers: readonly McpServerView[]) => void
}

/** Full editor props assembled by the section. */
export interface McpServerFormProps {
  draft: McpDraft
  busy: 'save' | 'remove' | null
  testRunning: boolean
  test: McpTestOutcome | null
  t: (key: McpSettingsLocaleKey) => string
  actions: McpServerFormActions
  injected: McpServerFormRemote
  /**
   * Called after a successful save, before the editor closes. Carries the
   * server name (the draft is nulled by `cancelEdit`, so reading it back from
   * the store here threw a TypeError and lost the post-save refresh) and an
   * optional advisory: a connection failure already observed for this draft.
   */
  onSaved?: (serverName: string, warning?: string) => void
}

/**
 * Heuristic: does the raw header text declare an `Authorization` header?
 *
 * The Host ignores that header whenever OAuth is on (the MCP SDK would
 * otherwise let it shadow the provider's token), so the form warns instead of
 * letting the user believe the pasted token still applies.
 */
function hasAuthorizationHeader(text: string): boolean {
  return text.split(/\r?\n/).some((line) => {
    const colon = line.indexOf(':')
    const equals = line.indexOf('=')
    const cut = colon === -1 ? equals : equals === -1 ? colon : Math.min(colon, equals)
    if (cut <= 0) return false
    return line.slice(0, cut).trim().toLowerCase() === 'authorization'
  })
}

/** Render the editor for one server draft. */
export function McpServerForm(props: McpServerFormProps): ReactNode {
  const { draft, busy, testRunning, test, t, actions, injected, onSaved } = props
  const [saveError, setSaveError] = useState<string | null>(null)
  /**
   * Authorization state of the current draft. The editor has no button of its
   * own — the list row's "OAuth 授权" button starts the flow — it only reports
   * "authorizing…" and "authorization complete" while polling `oauthStatus`.
   */
  const [oauthPhase, setOauthPhase] = useState<'idle' | 'waiting' | 'authorized'>('idle')
  // The section re-creates the injected object on every render; keep the latest
  // one in a ref so the 5s poller below is not restarted by unrelated renders.
  const injectedRef = useRef(injected)
  injectedRef.current = injected

  const [nameTouched, setNameTouched] = useState(false)
  // Switching between "new" and a concrete server is a different form.
  useEffect(() => {
    setNameTouched(false)
  }, [draft.id])

  const update = (patch: Partial<McpDraft>): void => {
    setSaveError(null)
    actions.updateDraft(patch)
  }

  // Authorization is keyed by serverName: a different server (or a renamed
  // draft) starts from a clean state.
  useEffect(() => {
    setOauthPhase('idle')
  }, [draft.id, draft.serverName])

  // Poll the authorization status every 5s while a flow is pending — never
  // report a failure before the user authorized; a failed poll just waits on.
  useEffect(() => {
    if (oauthPhase !== 'waiting') return
    const serverName = draft.serverName.trim()
    if (serverName.length === 0) return
    let cancelled = false
    const tick = async (): Promise<void> => {
      try {
        const status = await injectedRef.current.oauthStatus(serverName)
        if (cancelled) return
        if (status.authorized) setOauthPhase('authorized')
        // No listener and no tokens: the flow is gone, stop promising to wait.
        else if (!status.pending) setOauthPhase('idle')
      } catch (error) {
        console.error('[dsh-mcp] oauthStatus failed:', error)
      }
    }
    void tick()
    const timer = window.setInterval(() => { void tick() }, OAUTH_POLL_MS)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [oauthPhase, draft.serverName])

  const errorText = (error: unknown): string =>
    error instanceof Error ? error.message : String(error)

  const runTest = async (): Promise<void> => {
    setSaveError(null)
    actions.setTestRunning(true)
    try {
      const outcome = await injected.test(draft)
      actions.setTest(outcome)
      // The probe only reached the authorization step: the host already keeps
      // the callback listener open, so wait for the user instead of showing a
      // pre-authorization failure.
      if (outcome.probe.ok === false && outcome.probe.oauthRequired === true) setOauthPhase('waiting')
    } catch (error) {
      console.error('[dsh-mcp] test failed:', error)
      actions.setTest(null)
      setSaveError(errorText(error))
    } finally {
      actions.setTestRunning(false)
    }
  }

  const submit = async (): Promise<void> => {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(draft.serverName.trim())) {
      setNameTouched(true)
      setSaveError(null)
      return
    }
    setSaveError(null)
    actions.setBusy('save')
    try {
      // Saving never runs a mandatory probe: the Host is the authority on the
      // spec, and a server that is temporarily unreachable (or still
      // authorizing) must still be savable. A connection failure the user
      // already observed in this editor is passed along as an advisory so the
      // page can warn instead of silently pretending everything is healthy.
      const observed = test?.probe
      const warning = observed !== undefined && observed.ok === false && observed.oauthRequired !== true
        ? `${t('testFail')}: ${observed.message}`
        : undefined
      const failure = await injected.save(draft)
      if (failure !== null) {
        setSaveError(`${failure.code}: ${failure.message}`)
        return
      }
      if (!await refresh()) return
      onSaved?.(draft.serverName.trim(), warning)
      actions.cancelEdit()
    } catch (error) {
      console.error('[dsh-mcp] save failed:', error)
      setSaveError(errorText(error))
    } finally {
      actions.setBusy(null)
    }
  }

  const removeServer = async (): Promise<void> => {
    if (draft.id === null || !window.confirm(t('removeConfirm'))) return
    setSaveError(null)
    actions.setBusy('remove')
    try {
      const failure = await injected.remove(draft.id)
      if (failure !== null) {
        setSaveError(`${failure.code}: ${failure.message}`)
        return
      }
      if (!await refresh()) return
      actions.cancelEdit()
    } catch (error) {
      console.error('[dsh-mcp] remove failed:', error)
      setSaveError(errorText(error))
    } finally {
      actions.setBusy(null)
    }
  }

  const refresh = async (): Promise<boolean> => {
    try {
      actions.setServers(await injected.list())
      return true
    } catch (error) {
      console.error('[dsh-mcp] refresh failed:', error)
      setSaveError(errorText(error))
      return false
    }
  }

  // The Host enforces this pattern anyway; checking it here turns a failed
  // save into an immediate hint under the field. The hint only turns red once
  // the field was edited or Save was pressed — an untouched new form is not an
  // error state.
  const nameValid = /^[A-Za-z0-9_-]{1,32}$/.test(draft.serverName.trim())
  const stdio = draft.transport === 'stdio'
  const probe = test?.probe
  return (
    // `noValidate` keeps the browser's native constraint validation out of the
    // way: `type="url"` rejected values the Host accepts (e.g. a bare
    // `host:port`), and the blocked submit produced no error line at all —
    // "保存没有触发即便格式合法". The Host validates the spec and reports
    // `MCP_INVALID_SPEC` with a localized message.
    <form className={css.form} noValidate onSubmit={(event) => { event.preventDefault(); void submit() }}>
      <div className={css.titleRow}>
        <h3 className={css.title}>
          {draft.id === null ? t('newTitle') : t('editTitle')}
          {draft.id === null || draft.serverName.trim().length === 0
            ? null
            : <span className={css.titleName}> · {draft.serverName}</span>}
        </h3>
      </div>

      {saveError !== null ? <p className={css.error} role="alert">{saveError}</p> : null}

      <div className={css.grid2}>
        <label className={css.field}>
          <span>{t('serverName')}</span>
          <input
            type="text"
            className={controls.control}
            value={draft.serverName}
            placeholder={t('serverNamePlaceholder')}
            autoFocus={draft.id === null}
            aria-invalid={nameTouched && !nameValid}
            onChange={(event) => {
              setNameTouched(true)
              update({ serverName: event.currentTarget.value })
            }}
          />
          <span className={nameTouched && !nameValid ? css.fieldError : css.muted}>{t('serverNameHint')}</span>
        </label>

        <label className={css.field}>
          <span>{t('transport')}</span>
          <select
            className={controls.control}
            value={draft.transport}
            onChange={(event) => update({ transport: event.currentTarget.value as McpDraft['transport'] })}
          >
            <option value="stdio">{t('transportStdio')}</option>
            <option value="streamable-http">{t('transportHttp')}</option>
          </select>
        </label>
      </div>

      {stdio ? (
        <>
          <label className={css.field}>
            <span>{t('command')}</span>
            <input
              type="text"
              className={controls.control}
              value={draft.command}
              placeholder={t('commandPlaceholder')}
              onChange={(event) => update({ command: event.currentTarget.value })}
            />
          </label>
          <label className={css.field}>
            <span>{t('args')}</span>
            <textarea
              className={controls.control}
              rows={3}
              value={draft.argsText}
              placeholder={t('argsPlaceholder')}
              onChange={(event) => update({ argsText: event.currentTarget.value })}
            />
            {(() => {
              const parsed = parseArgs(draft.argsText)
              if (parsed.length === 0) return <span className={css.muted}>{t('argsPreviewEmpty')}</span>
              const shown = parsed.map(arg => arg.length > 48 ? `${arg.slice(0, 45)}…` : arg).join(' | ')
              return <span className={css.muted}>{t('argsPreview')}: {parsed.length} · {shown}</span>
            })()}
          </label>
          <label className={css.field}>
            <span>{t('cwd')}</span>
            <input
              type="text"
              className={controls.control}
              value={draft.cwd}
              placeholder={t('cwdPlaceholder')}
              onChange={(event) => update({ cwd: event.currentTarget.value })}
            />
            <span className={css.muted}>{t('cwdHint')}</span>
          </label>
        </>
      ) : (
        <>
          <label className={css.field}>
            <span>{t('url')}</span>
            <input
              type="url"
              className={controls.control}
              value={draft.url}
              placeholder={t('urlPlaceholder')}
              onChange={(event) => update({ url: event.currentTarget.value })}
            />
          </label>
          <label className={css.field}>
            <span>{t('headers')}</span>
            <textarea
              className={controls.control}
              rows={2}
              value={draft.headersText}
              placeholder={t('headersPlaceholder')}
              onChange={(event) => update({ headersText: event.currentTarget.value })}
            />
          </label>
        </>
      )}


      <div className={css.options}>
        <span className={css.optionsTitle}>{t('optionsTitle')}</span>
        <label className={css.checkRow}>
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(event) => update({ enabled: event.currentTarget.checked })}
          />
          {t('enabled')}
        </label>
        <label className={css.checkRow}>
          <input
            type="checkbox"
            checked={draft.failOnStartupError}
            onChange={(event) => update({ failOnStartupError: event.currentTarget.checked })}
          />
          {t('failOnStartupError')}
        </label>
        <label className={css.checkRow}>
          <input
            type="checkbox"
            checked={draft.oauth}
            onChange={(event) => update({ oauth: event.currentTarget.checked })}
          />
          {t('oauthAuth')}
        </label>
        <p className={css.hint}>{t('oauthAuthHint')}</p>
        {draft.oauth && !stdio && hasAuthorizationHeader(draft.headersText) ? (
          <p className={css.warn} role="status">{t('oauthIgnoresAuthorization')}</p>
        ) : null}

        {draft.oauth && !stdio && oauthPhase !== 'idle' ? (
          <p className={oauthPhase === 'authorized' ? css.oauthOk : css.oauthWaiting} role="status">
            {oauthPhase === 'authorized' ? t('oauthAuthorized') : t('oauthWaiting')}
          </p>
        ) : null}
      </div>

      {test !== null ? (
        probe !== undefined && !probe.ok && probe.oauthRequired === true ? (
          // Pending authorization is a waiting state, not a failure; once
          // authorized the panel above reports success and this clears.
          oauthPhase === 'authorized' ? null : <p className={css.oauthRequired} role="status">{t('oauthRequired')}</p>
        ) : (
          <p className={`${css.testResult} ${probe !== undefined && probe.ok ? css.testOk : css.testFail}`} role="status">
            {probe !== undefined && probe.ok
              ? `${t('testOk')} (${probe.tools.length} ${t('toolCount')}, ${test.elapsedMs}ms)`
              : probe !== undefined && !probe.ok
                ? `${t('testFail')}: ${probe.message}`
                : t('testUnknown')}
          </p>
        )
      ) : null}

      {testRunning && draft.transport === 'streamable-http' ? (
        <p className={css.muted} role="status">{t('testBrowserHint')}</p>
      ) : null}

      <div className={css.grid2}>
        <label className={css.field}>
          <span>{t('toolCallTimeoutMs')}</span>
          <input
            type="number"
            className={controls.control}
            min={1}
            value={draft.toolCallTimeoutMs}
            onChange={(event) => update({ toolCallTimeoutMs: event.currentTarget.value })}
          />
        </label>
      </div>

      <div className={css.actions}>
        {draft.id === null ? null : (
          <button
            type="button"
            className={`${controls.button} ${css.danger} ${css.deleteAction}`}
            disabled={busy !== null}
            onClick={() => void removeServer()}
          >
            {busy === 'remove' ? t('removing') : t('remove')}
          </button>
        )}
        <button type="button" className={controls.button} disabled={testRunning || busy !== null} onClick={() => void runTest()}>
          {testRunning ? t('testRunning') : t('test')}
        </button>
        <button type="submit" className={`${controls.button} ${controls.primary}`} disabled={busy !== null || testRunning}>
          {busy === 'save' ? t('saving') : t('save')}
        </button>
        <button type="button" className={controls.button} disabled={busy !== null} onClick={() => actions.cancelEdit()}>{t('cancel')}</button>
      </div>
    </form>
  )
}
