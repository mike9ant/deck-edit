/**
 * A text file (Markdown) being compared with another version of it — the backup from before an
 * agent turn, or another file — while it's open: its other version's text, and which of Changes /
 * Edit is on. In the Markdown tab both can be on (edit with the changes marked, see TextEditor's
 * `original`); in the Formatted view Changes is read-only (MarkdownDiff.tsx).
 */

import { create } from 'zustand'
import { api } from '../api/client'
import { useApp } from '../store/appStore'

export interface MdCompare {
  /** The other version's text. */
  base: string
  /** What it is: "before turn 3 of “Fix the intro”", "notes v2.md". */
  label: string
  changes: boolean
  edit: boolean
}

export type MdCompareSource =
  | { kind: 'snapshot'; snapshotId: string; path: string; label: string }
  | { kind: 'file'; path: string }

interface State {
  compares: Record<string, MdCompare>
  setView(key: string, view: { changes: boolean; edit: boolean }): void
  close(key: string): void
}

export const mdCompareKey = (pid: string, path: string) => `${pid}:${path}`

export const useMdCompare = create<State>((set) => ({
  compares: {},
  setView: (key, view) => set((s) => (s.compares[key] ? { compares: { ...s.compares, [key]: { ...s.compares[key], ...view } } } : s)),
  close: (key) => set((s) => {
    const next = { ...s.compares }
    delete next[key]
    return { compares: next }
  }),
}))

/** Open `path` compared with `source` (Changes on). */
export async function openMdCompare(pid: string, path: string, source: MdCompareSource): Promise<void> {
  try {
    const { bytes } = source.kind === 'snapshot' ? await api.readSnapshotFile(pid, source.snapshotId, source.path) : await api.readFile(pid, source.path)
    const base = new TextDecoder().decode(bytes)
    const label = source.kind === 'snapshot' ? source.label : (source.path.split('/').pop() ?? source.path)
    useMdCompare.setState((s) => ({ compares: { ...s.compares, [mdCompareKey(pid, path)]: { base, label, changes: true, edit: false } } }))
    useApp.getState().openFile(path)
  } catch (e) {
    useApp.getState().toast(`Couldn't open the other version: ${(e as Error).message}`, 'error')
  }
}
