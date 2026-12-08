/**
 * Left-sidebar rail icon for the MCP panel (a plug: connector + prongs) with a
 * health badge.
 *
 * Two constraints decided this shape:
 *
 * 1. The shell renders rail icons as plain functions, not as components with
 *    their own fiber — any hook here throws "Invalid hook call" and the whole
 *    rail cell silently goes inactive (that is exactly how this icon once
 *    disappeared). So the glyph and the badge are pure: they read a module-level
 *    snapshot that the plugin refreshes.
 * 2. The snapshot therefore lives outside React; `setHealthSnapshot` is called
 *    by the plugin's poller, which also re-registers the rail cell so the shell
 *    renders the new dot.
 */

/** Servers not serving tools right now. */
export interface HealthBadge {
  readonly down: number
  readonly needsAuth: number
}

/** Last known badge state (module scope on purpose: see the header notes). */
let badge: HealthBadge = { down: 0, needsAuth: 0 }

/** Replace the badge state. The caller re-registers the rail cell afterwards. */
export function setHealthSnapshot(next: HealthBadge): void {
  badge = {
    down: Math.max(0, Math.trunc(next.down)),
    needsAuth: Math.max(0, Math.trunc(next.needsAuth)),
  }
}

/** Whether the badge would render a dot (lets the caller skip a re-render). */
export function hasHealthBadge(): boolean {
  return badge.down > 0 || badge.needsAuth > 0
}

/**
 * Render the panel glyph in `currentColor`, with a dot when servers are down.
 * @param props - `size` is the requested edge in pixels; `active` marks the selected panel.
 */
export function McpIcon(props: { size?: number; active?: boolean }): JSX.Element {
  const size = props.size ?? 16
  // Opening the panel means the user is looking at the live status: no dot.
  const hasAlarm = props.active !== true && (badge.down > 0 || badge.needsAuth > 0)
  const title = hasAlarm
    ? [
        badge.down > 0 ? `${badge.down} server(s) not serving tools` : null,
        badge.needsAuth > 0 ? `${badge.needsAuth} server(s) need authorization` : null,
      ].filter(Boolean).join(' · ')
    : undefined

  return (
    <span style={{ position: 'relative', display: 'inline-flex', width: size, height: size }} title={title}>
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
        <path d="M5.5 1.5v3M10.5 1.5v3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        <rect x="3.2" y="4.5" width="9.6" height="5.2" rx="1.6" stroke="currentColor" strokeWidth="1.2" />
        <path d="M8 9.7v2.1a2 2 0 0 0 2 2h1.4" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
      </svg>
      {hasAlarm ? (
        <span
          aria-hidden="true"
          style={{
            position: 'absolute',
            top: -1,
            right: -2,
            width: 6,
            height: 6,
            borderRadius: '50%',
            // An expiring credential is the user's action; a dead server is not.
            background: badge.needsAuth > 0 ? '#e8a317' : '#d92d20',
            boxShadow: '0 0 0 1.5px var(--dsw-alias-bg-layer-3, #fff)',
          }}
        />
      ) : null}
    </span>
  )
}
