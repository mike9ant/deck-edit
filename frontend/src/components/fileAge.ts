/** How long ago a file changed, compactly ("30 min", "3.5 h", "2.3 d"), and the full date for a tooltip. */

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

/** One decimal while it's small (3.5 h), whole numbers from 10 up (14 h). */
const amount = (x: number) => (x < 10 ? String(Math.floor(x * 10) / 10) : String(Math.floor(x)))

export function ageLabel(modified: number, now: number): string {
  const d = Math.max(0, now - modified)
  if (d < MIN) return 'now'
  if (d < HOUR) return `${Math.floor(d / MIN)} min`
  if (d < DAY) return `${amount(d / HOUR)} h`
  if (d < 30 * DAY) return `${amount(d / DAY)} d`
  if (d < 365 * DAY) return `${Math.floor(d / (30 * DAY))} mo`
  return `${amount(d / (365 * DAY))} y`
}

/** "Changed Sun, Dec 7, 2026, 3:42 PM" */
export function changedTitle(modified: number): string {
  const when = new Date(modified).toLocaleString(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  return `Changed ${when}`
}
