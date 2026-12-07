/**
 * Dragging files out of the Files list to other apps (the desktop app): Finder copies them, a browser
 * or Slack uploads them, an app opens them. A page can't start such a drag itself, so when a row is
 * pressed and moved it asks the app (backend drag_out.rs), which starts a native drag of the files
 * in the project folder (rows aren't the page's draggables then: a page drag started first, even if
 * cancelled, leaves WebKit mid-drag — drops elsewhere did nothing). Back over the window the native drag is
 * an ordinary file drag to the page, so the file tree recognises it as its own (`activeDragOut`) and
 * still moves or compares, rather than copying the files in. In a browser there's no native drag:
 * the tree drags as it always has.
 */

import { create } from 'zustand'
import { api } from '../api/client'

/** Ask once whether native drags are available (call at startup). */
export async function loadDragOut() {
  let native = false
  try {
    native = (await api.dragOutAvailable()).native
  } catch {
    /* a browser */
  }
  useDragOut.setState({ native })
}

interface DragOutState {
  /** Native drags are available (the desktop app). Then rows aren't the page's draggables: a press
   *  and a move start the native drag (FileTree) — a page drag started and cancelled first would
   *  leave WebKit mid-drag, deaf to the native one. */
  native: boolean
  /** The paths of the native drag under way (null: none). Kept a moment after it ends, so a drop on
   *  the page that arrives after the end is still recognised. */
  paths: string[] | null
  set(paths: string[] | null): void
}
export const useDragOut = create<DragOutState>((set) => ({ native: false, paths: null, set: (paths) => set({ paths }) }))

/** The native drag under way, if any (its paths). */
export const activeDragOut = () => useDragOut.getState().paths

let endTimer: ReturnType<typeof setTimeout> | undefined
function ended() {
  clearTimeout(endTimer)
  endTimer = setTimeout(() => useDragOut.getState().set(null), 500)
}
// The desktop app tells the page when the native drag ends (dropped anywhere, or cancelled).
;(globalThis as { __deckeditDragOutEnded?: (how: string) => void }).__deckeditDragOutEnded = ended

/**
 * Start a native drag of these files, if the app can (true: started — cancel the page's own drag).
 * `label`: what the drag's picture says (the file's name, or "3 items").
 */
export function startDragOut(pid: string, paths: string[], label: string): boolean {
  if (!useDragOut.getState().native || !paths.length) return false
  clearTimeout(endTimer)
  useDragOut.getState().set(paths)
  api.dragOut(pid, paths, dragPicture(label, paths.length)).catch(() => {
    // Not this time (and not again this session): the next drag is the page's own.
    useDragOut.setState({ native: false, paths: null })
  })
  return true
}

/** The drag's picture: a small chip with a file icon and the name (or the number of items). */
function dragPicture(label: string, count: number): string {
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')!
  const font = '500 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
  ctx.font = font
  const text = label.length > 48 ? `${label.slice(0, 22)}…${label.slice(-22)}` : label
  const w = Math.ceil(Math.min(360, ctx.measureText(text).width + 44 + (count > 1 ? 26 : 0)))
  const h = 28
  canvas.width = w
  canvas.height = h
  ctx.font = font
  // The chip.
  ctx.fillStyle = 'rgba(255,255,255,0.96)'
  ctx.strokeStyle = 'rgba(0,0,0,0.18)'
  ctx.beginPath()
  ctx.roundRect(0.5, 0.5, w - 1, h - 1, 6)
  ctx.fill()
  ctx.stroke()
  // A page icon.
  ctx.fillStyle = '#eef1f8'
  ctx.strokeStyle = '#6b7280'
  ctx.beginPath()
  ctx.roundRect(10.5, 6.5, 12, 15, 2)
  ctx.fill()
  ctx.stroke()
  // The name.
  ctx.fillStyle = '#1f2328'
  ctx.textBaseline = 'middle'
  ctx.fillText(text, 30, h / 2 + 0.5)
  // How many.
  if (count > 1) {
    ctx.fillStyle = '#3d63dd'
    ctx.beginPath()
    ctx.arc(w - 15, h / 2, 9, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = '#fff'
    ctx.font = '600 11px -apple-system, BlinkMacSystemFont, sans-serif'
    ctx.textAlign = 'center'
    ctx.fillText(String(count), w - 15, h / 2 + 0.5)
  }
  return canvas.toDataURL('image/png')
}
