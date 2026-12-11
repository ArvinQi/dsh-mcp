/**
 * Composer-side MCP scope picker.
 *
 * Typing `/mcp only <server>` worked but nobody remembers the command, so the
 * same decision is offered where the decision is made: the composer tool row of
 * the current Session. The button reads `MCP 3/6` (this Session's servers /
 * globally enabled ones) and the popover is a plain checklist.
 *
 * Slot contract notes:
 *
 * - `conversation.input.left` is a *session* list slot and hands the component
 *   its `sessionId`, which is exactly what `sessionScopeSet` needs.
 * - The slot description warns that fixed overlays must portal to
 *   `document.body`, because the docked composer clips them.
 * - The shell passes no custom props, so both the remote face and the copy
 *   arrive through a module-level reader installed by the plugin (the same
 *   pattern as the rail badge icon, for the same reason).
 */
import { createPortal } from 'react-dom'
import { useCallback, useEffect, useRef, useState, type JSX } from 'react'

import controls from './controls.module.css'
import css from './McpComposerScope.module.css'

/** One MCP server as the picker needs it. */
export interface ScopeServer {
  readonly serverName: string
  readonly enabled: boolean
  readonly toolCount: number
}

/** The remote face and copy the picker uses (installed by the plugin). */
export interface ComposerScopeApi {
  readonly servers: () => Promise<readonly ScopeServer[]>
  readonly scopeOf: (sessionId: string) => Promise<readonly string[] | null>
  readonly setScope: (sessionId: string, servers: readonly string[]) => Promise<readonly string[] | null>
  readonly text: (key: 'label' | 'all' | 'close' | 'empty', values?: { count?: number; total?: number }) => string
}

let api: ComposerScopeApi | null = null

/** Install the remote face used by the picker (idempotent). */
export function setComposerScopeApi(next: ComposerScopeApi | null): void {
  api = next
}

/** Popover width in pixels, kept in step with the stylesheet. */
const PANEL_WIDTH = 260

/**
 * Render the composer scope control.
 * @param props - `sessionId` comes from the owning slot.
 */
export function McpComposerScope(props: { sessionId?: string }): JSX.Element | null {
  const sessionId = props.sessionId
  const [servers, setServers] = useState<readonly ScopeServer[]>([])
  const [scoped, setScoped] = useState<readonly string[] | null>(null)
  const [open, setOpen] = useState(false)
  const [anchor, setAnchor] = useState<{ left: number; bottom: number } | null>(null)
  const button = useRef<HTMLButtonElement | null>(null)

  const read = useCallback(async (): Promise<void> => {
    const face = api
    if (face === null || sessionId === undefined) return
    const [nextServers, nextScope] = await Promise.all([
      face.servers().catch(() => []),
      face.scopeOf(sessionId).catch(() => null),
    ])
    setServers(nextServers)
    setScoped(nextScope)
  }, [sessionId])

  useEffect(() => {
    void read()
    const timer = window.setInterval(() => { void read() }, 30_000)
    return () => window.clearInterval(timer)
  }, [read])

  // The shell may hide the composer without a Session; the slot then has none.
  if (sessionId === undefined || api === null) return null

  const face = api
  const enabled = servers.filter((server) => server.enabled)
  const active = scoped === null ? enabled.map((server) => server.serverName) : [...scoped]
  const total = enabled.length

  const place = (): void => {
    const rect = button.current?.getBoundingClientRect()
    if (rect === undefined) return
    setAnchor({
      left: Math.max(8, Math.min(rect.left, window.innerWidth - PANEL_WIDTH - 8)),
      bottom: window.innerHeight - rect.top + 6,
    })
  }

  /** Write the checked set; the Host drops unknown names and never stores empty. */
  const apply = (next: readonly string[]): void => {
    setScoped(next)
    void face.setScope(sessionId, next).then(
      (saved) => setScoped(saved),
      () => { void read() },
    )
  }

  const toggle = (name: string): void => {
    const next = active.includes(name) ? active.filter((entry) => entry !== name) : [...active, name]
    if (next.length === 0) return
    apply(next)
  }

  return (
    <>
      <button
        ref={button}
        type="button"
        className={`${controls.button} ${css.trigger}`}
        data-open={open ? 'true' : undefined}
        title={face.text('label', { count: active.length, total })}
        onClick={() => {
          place()
          setOpen((value) => !value)
        }}
      >
        MCP <span className={css.count}>{active.length}/{total}</span>
      </button>
      {open && anchor !== null
        ? createPortal(
            <div className={css.panel} style={{ left: anchor.left, bottom: anchor.bottom }}>
              <div className={css.panelTitle}>{face.text('label', { count: active.length, total })}</div>
              <div className={css.panelList}>
                {enabled.length === 0
                  ? <div className={css.panelEmpty}>{face.text('empty')}</div>
                  : enabled.map((server) => (
                      <label key={server.serverName} className={css.row}>
                        <input
                          type="checkbox"
                          checked={active.includes(server.serverName)}
                          onChange={() => toggle(server.serverName)}
                        />
                        <span className={css.rowName}>{server.serverName}</span>
                        <span className={css.rowCount}>{server.toolCount}</span>
                      </label>
                    ))}
              </div>
              <div className={css.panelFooter}>
                <button
                  type="button"
                  className={`${controls.button} ${css.action}`}
                  onClick={() => apply(enabled.map((server) => server.serverName))}
                >
                  {face.text('all')}
                </button>
                <button type="button" className={`${controls.button} ${css.action}`} onClick={() => setOpen(false)}>
                  {face.text('close')}
                </button>
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  )
}
