/**
 * A Drive action under way: a spinning circle with a pie inside that fills as the bytes move
 * (backend drive_progress.rs). Before there's anything to show, just the circle.
 */

import type { DriveProgress } from '../store/driveStore'

/** "Uploading… 42%", for a tooltip. */
export const progressTitle = (p: DriveProgress) => `${p.label} ${Math.round(p.value * 100)}%`

export function DriveProgressIcon({ progress, size = 15 }: { progress?: DriveProgress; size?: number }) {
  const value = Math.max(0, Math.min(1, progress?.value ?? 0))
  // The pie: a circle whose stroke is as thick as it is wide, drawn for `value` of its length.
  const r = 2.4
  const around = 2 * Math.PI * r
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" data-drive-progress={value.toFixed(2)} role="progressbar" aria-valuenow={Math.round(value * 100)}>
      <circle cx="8" cy="8" r="6.9" fill="none" stroke="currentColor" strokeWidth="1.3" opacity="0.25" />
      <g className="animate-spin" style={{ transformOrigin: '8px 8px' }}>
        <path d="M8 1.1 A6.9 6.9 0 0 1 14.9 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </g>
      <circle
        cx="8" cy="8" r={r} fill="none" stroke="currentColor" strokeWidth={2 * r}
        strokeDasharray={`${around * value} ${around}`} transform="rotate(-90 8 8)"
        style={{ transition: 'stroke-dasharray 150ms linear' }}
      />
    </svg>
  )
}
