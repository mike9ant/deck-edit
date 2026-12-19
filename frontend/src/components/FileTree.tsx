/**
 * The project folder as a tree, Finder-style:
 * - click selects (a file also opens, as a preview tab); double-click opens and
 *   keeps its tab; ⌘-click / ⇧-click select several; ↑/↓ move the selection;
 * - rename in place: click the selected item again after a pause, or Enter / F2;
 * - drag items onto a folder (or the empty space below, for the top level) to
 *   move them; images can also be dragged onto slides; a deck dragged onto the
 *   right half of another deck's row compares the two (left half: move);
 * - new folder, and delete (⌫ — after a confirmation; files go to the Trash,
 *   folders only when empty) from the header or the keyboard;
 * - files dragged in from Finder are copied in — onto a folder row to land in
 *   that folder — never overwriting (a taken name gets " (2)");
 * - long names are shortened in the middle, keeping their end and extension;
 * - files from Google Drive (in GoogleDrive/) carry a Drive badge, and a "☁ Drive version" row
 *   while Drive has a newer version (DriveLinkBadge.tsx); the cloud button adds them.
 */

import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronRight, Clock, Cloud, CloudUpload, File, FileImage, FileSpreadsheet, FileText, Folder, FolderPlus, Loader2, PanelLeftClose, Presentation, RefreshCw, FileType2, Trash2, Upload, GitCompareArrows,
} from 'lucide-react'
import clsx from 'clsx'
import type { TreeNode } from '../api/types'
import { docKind, useApp } from '../store/appStore'
import { collectDropped, isOsFileDrag, uploadDropped } from './fileDrop'
import { baseName, deletePaths, joinPath, movePaths, newFolder, parentOf, planMove } from './fileOps'
import { MiddleEllipsis } from './MiddleEllipsis'
import { NoteCountBadge } from '../notes/NoteCountBadge'
import { useCompare } from '../deck/compareStore'
import { openMdCompare } from '../viewers/mdCompareStore'
import { ageLabel, changedTitle } from './fileAge'
import { activeDragOut, startDragOut, useDragOut } from './dragOut'
import { api } from '../api/client'
import { DriveCloudRow, DriveLinkBadge } from './DriveLinkBadge'
import { DRIVE_DIR, DRIVE_DIR_ONLY, inDriveDir, useDrive, useDriveLink } from '../store/driveStore'
import { DriveUploadDialog } from './DriveUploadDialog'
import { askConfirm } from './confirmDialog'
import { DriveHeaderMenu } from './DriveHeaderMenu'

const MOVE_TYPE = 'application/x-deckedit-paths'
const TIMES_KEY = 'deckedit-tree-times'
/** A project's open folders, kept between runs. */
const openFoldersKey = (pid: string) => `deckedit-tree-open-${pid}`
function savedOpenFolders(pid: string): string[] | null {
  try {
    const v = JSON.parse(localStorage.getItem(openFoldersKey(pid)) ?? 'null')
    return Array.isArray(v) ? v.filter((p): p is string => typeof p === 'string') : null
  } catch {
    return null
  }
}
/** A second click on the selected item between these delays renames it (a faster one is a double-click). */
const RENAME_CLICK_MIN_MS = 450
const RENAME_CLICK_MAX_MS = 1600

const icon = (path: string) => {
  switch (docKind(path)) {
    case 'pptx': return <Presentation size={14} className="text-orange-600" />
    case 'pdf': return <FileType2 size={14} className="text-red-600" />
    case 'markdown':
    case 'text': return <FileText size={14} className="text-ink-3" />
    case 'image': return <FileImage size={14} className="text-emerald-600" />
    case 'sheet': return <FileSpreadsheet size={14} className="text-green-700" />
    default: return <File size={14} className="text-ink-3" />
  }
}

/** The folder a drop at this element lands in: a folder row's own path, a file row's folder, else the root. */
function dropDirAt(target: EventTarget | null): string {
  const el = (target as HTMLElement | null)?.closest?.('[data-drop-dir]')
  return el?.getAttribute('data-drop-dir') ?? ''
}

/** Visible rows, top to bottom (for ⇧-click ranges and arrow keys). */
function visible(nodes: TreeNode[], open: Set<string>, out: TreeNode[] = []): TreeNode[] {
  for (const n of nodes) {
    out.push(n)
    if (n.kind === 'dir' && open.has(n.path) && n.children) visible(n.children, open, out)
  }
  return out
}

const isDeck = (p: string) => /\.pptx$/i.test(p)
const isMd = (p: string) => /\.(md|markdown)$/i.test(p)
/** Two files that can be compared: two decks, or two Markdown files. */
const comparable = (a: string, b: string) => a !== b && ((isDeck(a) && isDeck(b)) || (isMd(a) && isMd(b)))
/** Half-width (px) of the dead band around a row's middle, where Move / Compare doesn't switch. */
const ZONE_BAND = 14

/** A deck dragged over another deck's row: the left half moves it (into that folder), the right half compares the two. */
type DeckHover = { path: string; zone: 'move' | 'compare'; from: string }

interface TreeCtxValue {
  hover: DeckHover | null
  selected: string[]
  editing: string | null
  open: Set<string>
  dropDir: string | null
  /** A drop at `dropDir` isn't allowed (into GoogleDrive/): its highlight is red. */
  dropRefused: boolean
  justAdded: Set<string>
  activePath: string | null
  /** The time "changed … ago" is counted from (refreshed every half minute); null when hidden. */
  now: number | null
  /** Native file drags (desktop): rows aren't the page's draggables; a press and a move start one. */
  nativeOut: boolean
  onRowPointerDown(n: TreeNode, e: React.PointerEvent): void
  onRowClick(n: TreeNode, e: React.MouseEvent, onName: boolean): void
  onRowDoubleClick(n: TreeNode): void
  toggle(path: string): void
  onDragStart(n: TreeNode, e: React.DragEvent): void
  finishRename(n: TreeNode, name: string | null): void
}
const TreeCtx = createContext<TreeCtxValue>(null as never)

export function FileTree() {
  const { tree, treeError, refreshTree, projectId, openFile, keepTab, toast, activePath, setFilesCollapsed } = useApp()
  const [selected, setSelected] = useState<string[]>([])
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  const [editing, setEditing] = useState<string | null>(null)
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [confirm, setConfirm] = useState<string[] | null>(null)
  const [dropDir, setDropDir] = useState<string | null>(null)
  const [dropKind, setDropKind] = useState<'copy' | 'move'>('copy')
  const [uploading, setUploading] = useState<{ done: number; total: number } | null>(null)
  const [justAdded, setJustAdded] = useState<Set<string>>(new Set())
  // When each file last changed, at the end of its row (toggled from the header; remembered).
  const [showTimes, setShowTimesState] = useState(() => localStorage.getItem(TIMES_KEY) !== 'off')
  const setShowTimes = (v: boolean) => {
    localStorage.setItem(TIMES_KEY, v ? 'on' : 'off')
    setShowTimesState(v)
  }
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!showTimes) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [showTimes, tree])
  /** The rows being dragged within the tree (drag events don't tell what they carry until the drop). */
  const dragging = useRef<string[]>([])
  const [hover, setHover] = useState<DeckHover | null>(null)
  /** A deck being dragged: our own copy of its row follows the pointer, saying what a drop does now. */
  const [ghost, setGhost] = useState<string | null>(null)
  /** A native drag (desktop: dragOut.ts) is under way: its own picture shows the name; ours only the action. */
  const [nativeDrag, setNativeDrag] = useState(false)
  // A native drag gives the page no dragend: when the app says it's over (dropped elsewhere, or cancelled), tidy up.
  const dragOutPaths = useDragOut((s) => s.paths)
  useEffect(() => {
    if (dragOutPaths || !nativeDrag) return
    dragging.current = []
    setNativeDrag(false)
    setHover(null)
    setDropDir(null)
    setGhost(null)
  }, [dragOutPaths, nativeDrag])
  const anchor = useRef<string | null>(null)
  const lastClick = useRef<{ path: string; t: number } | null>(null)
  const listRef = useRef<HTMLDivElement>(null)

  // The folders open when the project was last open (kept per project); at first, the top-level ones.
  const initFor = useRef<string | null>(null)
  useEffect(() => {
    if (!projectId || initFor.current === projectId || !tree.length) return
    initFor.current = projectId
    const saved = savedOpenFolders(projectId)
    setOpen(new Set(saved ?? tree.filter((n) => n.kind === 'dir').map((n) => n.path)))
    setSelected([])
  }, [projectId, tree])
  // Remember them (only folders that are still there). Runs when `open` changes — the project's own
  // set, once it has been restored above.
  useEffect(() => {
    if (!projectId || initFor.current !== projectId || !tree.length) return
    const dirs = new Set<string>()
    const walk = (nodes: TreeNode[]) => { for (const n of nodes) if (n.kind === 'dir') { dirs.add(n.path); if (n.children) walk(n.children) } }
    walk(tree)
    localStorage.setItem(openFoldersKey(projectId), JSON.stringify([...open].filter((p) => dirs.has(p))))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  // The file in view (switching tabs) is selected here too: its folders open, its row scrolled into view.
  // The panel may have been collapsed meanwhile — this runs again when it reopens.
  useEffect(() => {
    if (!activePath || !tree.length) return
    const parts = activePath.split('/')
    const dirs = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'))
    if (dirs.some((d) => !open.has(d))) setOpen((o) => new Set([...o, ...dirs]))
    setSelected((sel) => (sel.length === 1 && sel[0] === activePath) || sel.includes(activePath) ? sel : [activePath])
    requestAnimationFrame(() => {
      const row = listRef.current?.querySelector(`[title="${CSS.escape(activePath)}"][draggable]`)
      row?.scrollIntoView({ block: 'nearest' })
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePath, tree])

  const rows = useMemo(() => visible(tree, open), [tree, open])
  const byPath = useMemo(() => new Map(rows.map((n) => [n.path, n])), [rows])
  const toggle = (path: string) => setOpen((o) => { const n = new Set(o); if (n.has(path)) n.delete(path); else n.add(path); return n })
  const select = (paths: string[]) => { setSelected(paths); listRef.current?.focus({ preventScroll: true }) }

  const onRowClick = (n: TreeNode, e: React.MouseEvent, onName: boolean) => {
    if (editing === n.path) return
    const now = Date.now()
    if (e.metaKey || e.ctrlKey) {
      select(selected.includes(n.path) ? selected.filter((p) => p !== n.path) : [...selected, n.path])
      anchor.current = n.path
      return
    }
    if (e.shiftKey && anchor.current) {
      const a = rows.findIndex((r) => r.path === anchor.current)
      const b = rows.findIndex((r) => r.path === n.path)
      if (a >= 0 && b >= 0) select(rows.slice(Math.min(a, b), Math.max(a, b) + 1).map((r) => r.path))
      return
    }
    // A second, unhurried click on the (only) selected item's name: rename.
    const prev = lastClick.current
    if (onName && selected.length === 1 && selected[0] === n.path && prev?.path === n.path && now - prev.t > RENAME_CLICK_MIN_MS && now - prev.t < RENAME_CLICK_MAX_MS) {
      lastClick.current = null
      setEditing(n.path)
      return
    }
    const quickRepeat = prev?.path === n.path && now - prev.t <= RENAME_CLICK_MIN_MS
    lastClick.current = { path: n.path, t: now }
    select([n.path])
    anchor.current = n.path
    if (quickRepeat) return // the second click of a double-click
    if (n.kind === 'dir') toggle(n.path)
    else openFile(n.path)
  }

  const onRowDoubleClick = (n: TreeNode) => {
    if (n.kind === 'file' && projectId) {
      openFile(n.path)
      keepTab(projectId, n.path)
    }
  }

  const finishRename = async (n: TreeNode, name: string | null) => {
    setEditing(null)
    listRef.current?.focus({ preventScroll: true })
    if (!projectId || name === null) return
    const t = name.trim()
    if (!t || t === n.name) return
    if (/[/\\]/.test(t) || t.startsWith('.')) return toast('A name can’t contain “/” or start with “.”.', 'error')
    const done = await movePaths(projectId, [[n.path, joinPath(parentOf(n.path), t)]])
    if (done.length) setSelected([done[0][1]])
  }

  const onDragStart = (n: TreeNode, e: React.DragEvent) => {
    const paths = selected.includes(n.path) ? selected : [n.path]
    if (!selected.includes(n.path)) setSelected([n.path])
    e.dataTransfer.setData(MOVE_TYPE, JSON.stringify(paths))
    // A browser (Chrome): a single file dragged to the desktop downloads it.
    const one = byPath.get(paths[0])
    if (projectId && paths.length === 1 && one?.kind === 'file') {
      e.dataTransfer.setData('DownloadURL', `application/octet-stream:${one.name}:${location.origin}${api.fileUrl(projectId, one.path)}`)
    }
    dragging.current = paths
    // One deck: the browser's picture of the row is a snapshot (it can't show the drop's action, and
    // it covers the row under it) — show our own instead (DragGhost), with the action in it.
    if (paths.length === 1 && (isDeck(paths[0]) || isMd(paths[0]))) {
      e.dataTransfer.setDragImage(BLANK_DRAG_IMAGE, 0, 0)
      setGhost(paths[0])
    }
    // A single image can also be dropped onto a slide.
    if (paths.length === 1 && docKind(paths[0]) === 'image') e.dataTransfer.setData('application/x-deckedit-path', paths[0])
    e.dataTransfer.effectAllowed = 'copyMove'
  }

  // The desktop app: rows aren't the page's draggables — a press and a move start a native file drag
  // (to Finder, a browser, Slack, another app), which the tree still treats as its own back over the
  // window (dragOut.ts): moving into folders, comparing.
  const nativeOut = useDragOut((s) => s.native)
  const pressed = useRef<{ node: TreeNode; x: number; y: number } | null>(null)
  const onRowPointerDown = (n: TreeNode, e: React.PointerEvent) => {
    if (!nativeOut || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || editing === n.path) return
    pressed.current = { node: n, x: e.clientX, y: e.clientY }
  }
  useEffect(() => {
    if (!nativeOut) return
    const move = (e: PointerEvent) => {
      const p = pressed.current
      if (!p) return
      if (!(e.buttons & 1)) return void (pressed.current = null)
      if (Math.hypot(e.clientX - p.x, e.clientY - p.y) < 5) return
      pressed.current = null
      const paths = selectedRef.current.includes(p.node.path) ? selectedRef.current : [p.node.path]
      if (!selectedRef.current.includes(p.node.path)) setSelected([p.node.path])
      if (!projectId || !startDragOut(projectId, paths, paths.length === 1 ? baseName(paths[0]) : `${paths.length} items`)) return
      dragging.current = paths
      setNativeDrag(true)
      if (paths.length === 1 && (isDeck(paths[0]) || isMd(paths[0]))) setGhost(paths[0])
    }
    const up = () => { pressed.current = null }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
  }, [nativeOut, projectId])

  const createFolder = async () => {
    if (!projectId) return
    const one = selected.length === 1 ? byPath.get(selected[0]) : undefined
    const dir = one ? (one.kind === 'dir' ? one.path : parentOf(one.path)) : ''
    if (inDriveDir(dir)) return toast(DRIVE_DIR_ONLY, 'error')
    const path = await newFolder(projectId, dir)
    if (!path) return
    if (dir) setOpen((o) => new Set(o).add(dir))
    setSelected([path])
    setEditing(path)
  }

  const doDelete = async (paths: string[]) => {
    setConfirm(null)
    listRef.current?.focus({ preventScroll: true })
    if (!projectId) return
    const deleted = await deletePaths(projectId, paths)
    if (deleted.length) {
      setSelected([])
      toast(`Moved ${deleted.length === 1 ? `“${baseName(deleted[0])}”` : `${deleted.length} items`} to the Trash.`)
    }
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (editing || confirm) return
    if ((e.key === 'Enter' || e.key === 'F2') && selected.length === 1) {
      e.preventDefault()
      setEditing(selected[0])
    } else if ((e.key === 'Backspace' || e.key === 'Delete') && selected.length) {
      e.preventDefault()
      setConfirm(selected)
    } else if (e.key === 'Escape') {
      setSelected([])
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const i = rows.findIndex((r) => r.path === (selected[selected.length - 1] ?? ''))
      const next = rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))]
      if (!next) return
      select([next.path])
      anchor.current = next.path
      if (next.kind === 'file') openFile(next.path)
    }
  }

  const onDrop = (e: React.DragEvent) => {
    if (!projectId) return
    const dir = dropDirAt(e.target)
    setDropDir(null)
    const compareWith = hover?.zone === 'compare' ? hover : null
    setHover(null)
    setGhost(null)
    dragging.current = []
    // The tree's own drag: the page's (MOVE_TYPE), or a native one back over the window (dragOut.ts).
    const native = activeDragOut()
    const own = e.dataTransfer.getData(MOVE_TYPE) || (native ? JSON.stringify(native) : '')
    if (native) {
      useDragOut.getState().set(null)
      setNativeDrag(false)
    }
    // A deck dropped on the right half of another deck (a Markdown file on another): compare the two.
    if (compareWith && own) {
      e.preventDefault()
      if (isMd(compareWith.path)) void openMdCompare(projectId, compareWith.path, { kind: 'file', path: compareWith.from })
      else void useCompare.getState().openFiles(projectId, compareWith.from, compareWith.path)
      return
    }
    // Rows dragged within the tree: move them.
    const moving = own
    if (moving) {
      e.preventDefault()
      const sources = JSON.parse(moving) as string[]
      // GoogleDrive/ holds only files from Drive: files dropped on it are uploaded to Drive (asked
      // where first), their linked copies landing there; its files are copied out, not moved.
      if (inDriveDir(dir) && sources.some((p) => !inDriveDir(p))) {
        if (sources.some((p) => !inDriveDir(p) && byPath.get(p)?.kind === 'dir')) return toast(`Folders can't be uploaded to Google Drive yet — drop the files.`, 'error')
        const pid = projectId
        useDrive.getState().setUploadAsk(
          sources.filter((p) => !inDriveDir(p)).map((p) => ({ name: baseName(p), read: async () => new Blob([(await api.readFile(pid, p)).bytes]) })),
        )
        return
      }
      if (!inDriveDir(dir) && sources.some(inDriveDir)) return void copyOutOfDrive(sources, dir)
      const plan = planMove(sources, dir)
      if (!plan.length) return
      void movePaths(projectId, plan).then((done) => {
        if (!done.length) return
        if (dir) setOpen((o) => new Set(o).add(dir))
        setSelected(done.map(([, to]) => to))
        toast(`Moved ${done.length === 1 ? `“${baseName(done[0][0])}”` : `${done.length} items`} into ${dir || 'the project folder'}.`)
      })
      return
    }
    if (!isOsFileDrag(e.dataTransfer)) return
    e.preventDefault()
    // Entries must be read synchronously inside the drop handler.
    const collecting = collectDropped(e.dataTransfer)
    void (async () => {
      const files = await collecting
      if (!files.length) return
      // From Finder onto GoogleDrive/: uploaded to Drive (asked where first); folders aren't.
      if (inDriveDir(dir)) {
        const loose = files.filter((f) => !f.rel.includes('/'))
        if (loose.length < files.length) toast(`Folders can't be uploaded to Google Drive yet — only the files dropped on their own are.`, 'error')
        if (loose.length) useDrive.getState().setUploadAsk(loose.map((f) => ({ name: f.rel, read: async () => f.file })))
        return
      }
      setUploading({ done: 0, total: files.length })
      try {
        const written = await uploadDropped(projectId, dir, files, (done, total) => setUploading({ done, total }))
        await refreshTree()
        setJustAdded(new Set(written))
        setTimeout(() => setJustAdded(new Set()), 5000)
        const renamed = written.filter((w, i) => w !== (dir ? `${dir}/${files[i].rel}` : files[i].rel)).length
        toast(
          `Copied ${written.length} file${written.length > 1 ? 's' : ''} into ${dir || 'the project folder'}` +
            (renamed ? ` (${renamed} renamed to avoid overwriting)` : ''),
        )
        // A single deck/document opens right away.
        if (written.length === 1 && docKind(written[0]) !== 'other') openFile(written[0])
      } catch (err) {
        toast(`Couldn't copy the files: ${(err as Error).message}`, 'error')
      } finally {
        setUploading(null)
      }
    })()
  }

  /**
   * What dropping the rows being dragged (`internal`), or files from Finder, into `dir` does — the
   * pointer, the label following it and the banner all say this: files dropped on GoogleDrive/ are
   * uploaded to Drive (folders aren't), and its own files are copied out, not moved.
   */
  const dropActionAt = (dir: string, internal: boolean): 'move' | 'copy' | 'upload' | 'refused' => {
    const src = dragging.current
    if (!internal) return inDriveDir(dir) ? 'upload' : 'copy'
    if (inDriveDir(dir) && src.some((p) => !inDriveDir(p))) return src.some((p) => !inDriveDir(p) && byPath.get(p)?.kind === 'dir') ? 'refused' : 'upload'
    if (!inDriveDir(dir) && src.some(inDriveDir)) return 'copy'
    return 'move'
  }
  const dragOverQuiet = useRef<ReturnType<typeof setTimeout>>(undefined)

  /**
   * Files from GoogleDrive/ dropped elsewhere: copies there (after asking), not moves — the files in
   * GoogleDrive/ stay linked to Drive. Other files dragged along are moved as usual.
   */
  const copyOutOfDrive = async (sources: string[], dir: string) => {
    if (!projectId) return
    const fromDrive = sources.filter(inDriveDir)
    if (fromDrive.some((p) => byPath.get(p)?.kind === 'dir')) return toast(`The ${DRIVE_DIR} folder can't be moved — its files are linked to Google Drive.`, 'error')
    const where = dir || 'the project folder'
    const what = fromDrive.length === 1 ? `“${baseName(fromDrive[0])}”` : `${fromDrive.length} files`
    if (!(await askConfirm(`${what} from Google Drive stay${fromDrive.length === 1 ? 's' : ''} in ${DRIVE_DIR}/, linked to Drive. Make a copy in ${where} instead? (The copy isn’t linked to Drive.)`, 'Make a copy'))) return
    const made: string[] = []
    try {
      for (const p of fromDrive) {
        const { bytes } = await api.readFile(projectId, p)
        made.push((await api.upload(projectId, joinPath(dir, baseName(p)), new Blob([bytes]))).path)
      }
    } catch (err) {
      toast(`Couldn't copy: ${(err as Error).message}`, 'error')
    }
    const others = sources.filter((p) => !inDriveDir(p))
    const moved = others.length ? await movePaths(projectId, planMove(others, dir)) : []
    await refreshTree()
    if (dir) setOpen((o) => new Set(o).add(dir))
    setSelected([...made, ...moved.map(([, to]) => to)])
    if (made.length) toast(`Copied ${made.length === 1 ? `“${baseName(made[0])}”` : `${made.length} files`} into ${where}.`)
  }

  const ctx: TreeCtxValue = { hover, selected, editing, open, dropDir, dropRefused: dropDir !== null && dropActionAt(dropDir, dropKind === 'move') === 'refused', justAdded, activePath, now: showTimes ? now : null, nativeOut, onRowPointerDown, onRowClick, onRowDoubleClick, toggle, onDragStart, finishRename: (n, name) => void finishRename(n, name) }

  return (
    <div
      className="relative flex h-full min-h-0 flex-col bg-paper"
      onDragOver={(e) => {
        if (!projectId) return
        const internal = e.dataTransfer.types.includes(MOVE_TYPE) || !!activeDragOut()
        if (!internal && !isOsFileDrag(e.dataTransfer)) return
        e.preventDefault()
        // One deck over another deck's row: its right half compares them.
        const row = (e.target as HTMLElement | null)?.closest?.('[data-tree-path]') as HTMLElement | null
        const over = row?.getAttribute('data-tree-path') ?? ''
        const from = dragging.current.length === 1 ? dragging.current[0] : ''
        if (internal && from && row?.getAttribute('data-kind') === 'file' && comparable(from, over)) {
          // Halves with a dead band around the middle: the side switches only when the pointer
          // clearly crosses over, never back and forth while it rests near the line.
          const r = row.getBoundingClientRect()
          const mid = r.left + r.width / 2
          const was = hover?.path === over ? hover.zone : null
          const zone: DeckHover['zone'] =
            was === 'compare' ? (e.clientX < mid - ZONE_BAND ? 'move' : 'compare')
              : was === 'move' ? (e.clientX > mid + ZONE_BAND ? 'compare' : 'move')
                : e.clientX > mid ? 'compare' : 'move'
          if (hover?.path !== over || hover.zone !== zone) setHover({ path: over, zone, from })
          if (zone === 'compare') {
            e.dataTransfer.dropEffect = 'copy'
            setDropDir(null)
            return
          }
        } else if (hover) setHover(null)
        const dir = dropDirAt(e.target)
        // The pointer says what a drop does here: move, copy (out of GoogleDrive/), or nothing (into it).
        const act = dropActionAt(dir, internal)
        e.dataTransfer.dropEffect = act === 'refused' ? 'none' : act === 'upload' ? 'copy' : act
        setDropKind(internal ? 'move' : 'copy')
        setDropDir(dir)
        // A refused drop fires no drop event (and a drag from Finder no dragend here): once the
        // dragover stream stops, the highlight and the banner go. (A resting pointer still gets one
        // every ~350 ms, up to ~550 — the wait is well past that.)
        clearTimeout(dragOverQuiet.current)
        dragOverQuiet.current = setTimeout(() => {
          setDropDir(null)
          setHover(null)
        }, 1000)
      }}
      onDragLeave={(e) => {
        // Only when the drag really leaves the panel: moving between the rows' own elements fires
        // dragleave too, often without a relatedTarget (Chrome, WebKit), which read as leaving.
        const r = e.currentTarget.getBoundingClientRect()
        const inside = e.clientX > r.left && e.clientX < r.right && e.clientY > r.top && e.clientY < r.bottom
        if (!inside && !e.currentTarget.contains(e.relatedTarget as Node)) {
          setDropDir(null)
          setHover(null)
        }
      }}
      onDragEnd={() => {
        dragging.current = []
        setHover(null)
        setDropDir(null)
        setGhost(null)
      }}
      onDrop={onDrop}
    >
      <div className="flex h-9 shrink-0 items-center justify-between pl-3 pr-1 text-[11px] font-semibold uppercase tracking-wide text-ink-3">
        Files
        <span className="flex items-center">
          {uploading && (
            <span className="mr-1 flex items-center gap-1 font-normal normal-case tracking-normal">
              <Loader2 size={12} className="animate-spin" /> {uploading.done}/{uploading.total}
            </span>
          )}
          <DriveHeaderMenu />
          <button className="icon-btn" title="New folder" disabled={!projectId} onClick={() => void createFolder()}><FolderPlus size={14} /></button>
          <button className="icon-btn" title="Delete… (⌫) — files go to the Trash; folders only when empty" disabled={!selected.length} onClick={() => setConfirm(selected)}><Trash2 size={13} /></button>
          <button
            className={clsx('icon-btn', showTimes && 'text-accent')}
            title={showTimes ? 'Hide when each file was last changed' : 'Show when each file was last changed'}
            aria-pressed={showTimes}
            onClick={() => setShowTimes(!showTimes)}
          >
            <Clock size={13} />
          </button>
          <button className="icon-btn" title="Refresh" onClick={() => void refreshTree()}><RefreshCw size={13} /></button>
          <button className="icon-btn" title="Hide the files panel" onClick={() => setFilesCollapsed(true)}><PanelLeftClose size={14} /></button>
        </span>
      </div>
      <TreeCtx.Provider value={ctx}>
        <div
          ref={listRef}
          tabIndex={0}
          onKeyDown={onKeyDown}
          className={clsx('tree-list min-h-0 flex-1 overflow-y-auto pb-4 text-[13px] outline-none', dropDir === '' &&'bg-accent-soft/60 ring-2 ring-inset ring-accent/40')}
          onMouseDown={(e) => { if (e.target === e.currentTarget) setSelected([]) }}
        >
          {!projectId && <div className="px-3 text-ink-3">No project selected.</div>}
          {treeError && <div className="px-3 text-red-700">{treeError}</div>}
          {projectId && !treeError && tree.length === 0 && <div className="px-3 text-ink-3">This folder is empty — drop files here.</div>}
          {tree.map((n) => <Row key={n.path} node={n} depth={0} siblings={namesOf(tree)} />)}
        </div>
      </TreeCtx.Provider>
      {ghost && (
        <DragGhost
          path={ghost}
          action={
            hover?.path && hover.zone === 'compare' ? 'compare'
              : dropDir === null ? null
                : dropActionAt(dropDir, dropKind === 'move') !== 'move' ? dropActionAt(dropDir, dropKind === 'move')
                  : dropDir !== parentOf(ghost) ? 'move' : null
          }
          bare={nativeDrag}
        />
      )}
      {hover?.zone === 'compare' ? (
        <div className="pointer-events-none absolute inset-x-2 bottom-2 flex items-center justify-center gap-1.5 rounded-md bg-amber-600/95 px-2 py-1.5 text-xs text-white">
          <GitCompareArrows size={13} /> Compare {baseName(hover.from)} with {baseName(hover.path)}
        </div>
      ) : dropDir !== null && dropActionAt(dropDir, dropKind === 'move') === 'refused' ? (
        <div data-drop-refused="" className="pointer-events-none absolute inset-x-2 bottom-2 flex items-center justify-center gap-1.5 rounded-md bg-red-700/95 px-2 py-1.5 text-center text-xs text-white">
          Folders can't be uploaded to Google Drive yet
        </div>
      ) : dropDir !== null && dropActionAt(dropDir, dropKind === 'move') === 'upload' ? (
        <div data-drop-upload="" className="pointer-events-none absolute inset-x-2 bottom-2 flex items-center justify-center gap-1.5 rounded-md bg-sky-700/95 px-2 py-1.5 text-center text-xs text-white">
          <CloudUpload size={13} /> Upload to Google Drive… (you choose where)
        </div>
      ) : dropDir !== null && (
        <div className="pointer-events-none absolute inset-x-2 bottom-2 flex items-center justify-center gap-1.5 rounded-md bg-ink/85 px-2 py-1.5 text-xs text-white">
          <Upload size={13} />
          {dropKind === 'move' && dropActionAt(dropDir, true) === 'copy'
            ? `Copy into ${dropDir || 'the project folder'} (Drive files stay in ${DRIVE_DIR}/)`
            : `${dropKind === 'move' ? 'Move into' : 'Copy into'} ${dropDir || 'the project folder'}`}
        </div>
      )}
      {confirm && <ConfirmDelete paths={confirm} onCancel={() => { setConfirm(null); listRef.current?.focus() }} onConfirm={() => void doDelete(confirm)} />}
      <DriveUploadDialog />
    </div>
  )
}

/** A transparent image, to hide the browser's own picture of a dragged row. */
const BLANK_DRAG_IMAGE = (() => {
  if (typeof Image === 'undefined') return undefined as unknown as HTMLImageElement
  const img = new Image()
  img.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
  return img
})()

/**
 * The dragged deck's row, following the pointer: its name, then what dropping it now does —
 * "Compare" (on another deck's right half), "Move here" (into another folder), or nothing.
 */
const GHOST_ACTION = {
  compare: { label: 'Compare', cls: 'bg-amber-600' },
  move: { label: 'Move here', cls: 'bg-ink' },
  copy: { label: 'Copy here', cls: 'bg-sky-700' },
  upload: { label: 'Upload to Drive', cls: 'bg-sky-700' },
  refused: { label: 'Not here', cls: 'bg-red-700' },
} as const

function DragGhost({ path, action, bare }: { path: string; action: keyof typeof GHOST_ACTION | null; bare?: boolean }) {
  const el = useRef<HTMLDivElement>(null)
  const below = useRef(0)
  below.current = bare ? 30 : 6 // under the native drag's own picture
  useEffect(() => {
    const at = (e: DragEvent) => {
      const g = el.current
      if (!g) return
      // Leaving the window, the browser reports (0, 0): hide until the pointer is back.
      const out = e.clientX === 0 && e.clientY === 0
      g.style.visibility = out ? 'hidden' : 'visible'
      g.style.transform = `translate(${e.clientX + 12}px, ${e.clientY + below.current}px)`
    }
    window.addEventListener('dragover', at)
    window.addEventListener('dragleave', at)
    return () => {
      window.removeEventListener('dragover', at)
      window.removeEventListener('dragleave', at)
    }
  }, [])
  return (
    <div
      ref={el}
      className={clsx('pointer-events-none fixed left-0 top-0 z-50 flex max-w-[320px] items-center gap-1.5 text-[13px]', !bare && 'rounded-md border border-hair bg-white/95 px-2 py-1 shadow-lg', bare && !action && 'hidden')}
      style={{ visibility: 'hidden' }}
    >
      {/* (A native drag — desktop — has its own picture with the name: just the action here, below it.) */}
      {!bare && <span className="shrink-0">{icon(path)}</span>}
      {!bare && <span className="flex min-w-0"><MiddleEllipsis name={baseName(path)} /></span>}
      {action && (
        <span data-ghost-action={action} className={clsx('shrink-0 rounded px-1.5 py-px text-[11px] font-semibold text-white', GHOST_ACTION[action].cls)}>
          {GHOST_ACTION[action].label}
        </span>
      )}
    </div>
  )
}

/** GoogleDrive/: a folder with a cloud — its files are linked to Google Drive. */
function DriveFolderIcon() {
  return (
    <span className="relative inline-flex" data-drive-folder-icon="" title="Files from Google Drive, linked to their Drive files">
      <Folder size={14} className="text-sky-700" />
      <Cloud size={9} strokeWidth={2.6} className="absolute -bottom-[3px] -right-[4px] fill-white text-sky-700" />
    </span>
  )
}

/** A native Google Slides deck in Drive (here as an exported .pptx): the deck icon in Slides' yellow. */
function SlidesDeckIcon() {
  return (
    <span className="inline-flex" data-slides-deck-icon="" title="A Google Slides deck in Drive — here as an exported .pptx">
      <Presentation size={14} className="fill-amber-100 text-amber-500" />
    </span>
  )
}

function RenameBox({ node }: { node: TreeNode }) {
  const { finishRename } = useContext(TreeCtx)
  const [value, setValue] = useState(node.name)
  const ref = useRef<HTMLInputElement>(null)
  const done = useRef(false)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    // Select the name without its extension, as Finder does.
    const dot = node.kind === 'file' ? node.name.lastIndexOf('.') : -1
    el.setSelectionRange(0, dot > 0 ? dot : node.name.length)
  }, [node])
  const end = (name: string | null) => {
    if (done.current) return
    done.current = true
    finishRename(node, name)
  }
  return (
    <input
      ref={ref}
      className="min-w-0 flex-1 rounded border border-accent bg-white px-1 py-0 text-[13px] text-ink outline-none"
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Enter') end(value)
        if (e.key === 'Escape') end(null)
      }}
      onBlur={() => end(value)}
      draggable={false}
      onDragStart={(e) => e.preventDefault()}
    />
  )
}

/** A folder's children's names, one array per children list (MiddleEllipsis caches by it). */
const childNames = new WeakMap<TreeNode[], string[]>()
function namesOf(nodes: TreeNode[]): string[] {
  let names = childNames.get(nodes)
  if (!names) childNames.set(nodes, (names = nodes.map((n) => n.name)))
  return names
}

/** `siblings`: the names in its folder — names are shortened to keep what sets them apart. */
function Row({ node, depth, siblings }: { node: TreeNode; depth: number; siblings: readonly string[] }) {
  const c = useContext(TreeCtx)
  const isDir = node.kind === 'dir'
  const isOpen = isDir && (c.open.has(node.path) || [...c.justAdded].some((p) => p.startsWith(`${node.path}/`)))
  const isSelected = c.selected.includes(node.path)
  const isEditing = c.editing === node.path
  const target = isDir && c.dropDir === node.path
  // A deck dragged over this deck's row, on its right half (Compare): the row lights up.
  const deckHover = !isDir && c.hover?.path === node.path ? c.hover : null
  const link = useDriveLink(node.path)
  const linked = !!link
  const row = (
    <div
      data-drop-dir={isDir ? node.path : parentOf(node.path)}
      data-tree-path={node.path}
      data-kind={node.kind}
      className={clsx(
        'relative flex w-full cursor-default select-none items-center gap-1.5 py-[3px] pr-2',
        !isDir && 'tree-file',
        isSelected ? 'bg-accent-soft' : 'hover:bg-black/5',
        !isDir && c.activePath === node.path && 'font-medium text-accent',
        c.justAdded.has(node.path) && 'bg-emerald-50 font-medium text-emerald-800',
        deckHover?.zone === 'compare' && 'bg-amber-100 ring-2 ring-inset ring-amber-400',
      )}
      style={{ paddingLeft: 8 + depth * 14 + (isDir ? 0 : 17) }}
      title={node.path}
      draggable={!isEditing && !c.nativeOut}
      onDragStart={(e) => c.onDragStart(node, e)}
      onPointerDown={(e) => c.onRowPointerDown(node, e)}
      onClick={(e) => c.onRowClick(node, e, !!(e.target as HTMLElement).closest('[data-name]'))}
      onDoubleClick={() => c.onRowDoubleClick(node)}
    >
      {isDir && (
        <span className="-my-1 shrink-0 py-1" onClick={(e) => { e.stopPropagation(); c.toggle(node.path) }} title={isOpen ? 'Collapse' : 'Expand'}>
          <ChevronRight size={13} className={clsx('text-ink-3 transition-transform', isOpen && 'rotate-90')} />
        </span>
      )}
      <span className="shrink-0">{isDir ? (node.path === DRIVE_DIR ? <DriveFolderIcon /> : <Folder size={14} className="text-sky-700" />) : link?.native ? <SlidesDeckIcon /> : icon(node.path)}</span>
      {isEditing ? <RenameBox node={node} /> : <span data-name className="flex min-w-0"><MiddleEllipsis name={node.name} siblings={siblings} /></span>}
      {!isDir && !isEditing && <NoteCountBadge path={node.path} />}
      {/* At the row's end (the time, when shown, right after it). */}
      {!isDir && !isEditing && <DriveLinkBadge path={node.path} className="ml-auto" />}
      {!isDir && !isEditing && c.now != null && node.modified != null && (
        <span data-age className={clsx('tree-age shrink-0 pl-1 text-[11px] font-normal tabular-nums text-ink-3/80', !linked && 'ml-auto')} title={changedTitle(node.modified)}>
          {ageLabel(node.modified, c.now)}
        </span>
      )}
    </div>
  )
  if (!isDir) return <>{row}<DriveCloudRow path={node.path} depth={depth} /></>
  return (
    <div data-drop-dir={node.path} className={clsx(target && (c.dropRefused ? 'bg-red-50 ring-2 ring-inset ring-red-400/60' : 'bg-accent-soft/70 ring-2 ring-inset ring-accent/40'))}>
      {row}
      {isOpen && node.children?.map((ch) => <Row key={ch.path} node={ch} depth={depth + 1} siblings={namesOf(node.children!)} />)}
    </div>
  )
}

function ConfirmDelete({ paths, onCancel, onConfirm }: { paths: string[]; onCancel(): void; onConfirm(): void }) {
  const ok = useRef<HTMLButtonElement>(null)
  useEffect(() => ok.current?.focus(), [])
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30" onMouseDown={onCancel} onKeyDown={(e) => e.key === 'Escape' && onCancel()}>
      <div className="w-[380px] rounded-xl bg-white p-4 shadow-2xl" onMouseDown={(e) => e.stopPropagation()}>
        <div className="mb-2 text-sm font-semibold">
          Move {paths.length === 1 ? `“${baseName(paths[0])}”` : `${paths.length} items`} to the Trash?
        </div>
        {paths.length > 1 && (
          <ul className="mb-2 max-h-40 overflow-y-auto text-xs text-ink-2">
            {paths.slice(0, 12).map((p) => <li key={p} className="truncate">• {p}</li>)}
            {paths.length > 12 && <li>…and {paths.length - 12} more</li>}
          </ul>
        )}
        <p className="text-xs text-ink-3">You can restore files from the Trash. Folders are deleted only when empty.</p>
        <div className="mt-3 flex justify-end gap-2">
          <button className="btn-ghost" onClick={onCancel}>Cancel</button>
          <button ref={ok} className="btn-primary bg-red-600 hover:bg-red-700" onClick={onConfirm}>Move to Trash</button>
        </div>
      </div>
    </div>
  )
}
