/**
 * Google Drive in the app: who is signed in, and the current project's files linked to Drive files
 * (backend drive_links.rs) — how each differs from Drive, and the actions on them:
 *
 * - Add from Drive: Google's file picker opens in the system browser (signing in first if needed);
 *   picked files land in `GoogleDrive/` and the tree shows them with a Drive badge.
 * - Get Drive's version (when only Drive changed), Send to Drive (when only this copy did),
 *   Review Drive's changes (both did): the deck comparison with Drive's version as the deck to
 *   take changes from and your file as the one Apply writes — Apply records that Drive's version
 *   is now taken in, and the merged file shows as ready to send.
 * - Drive's version (now or an older one from its history) downloaded read-only, to open or compare.
 */

import { create } from 'zustand'
import { ApiError } from '../api/client'
import { driveApi, type DriveLinks } from '../api/drive'
import type { DriveLinkView, DriveRevision, GoogleStatus } from '../api/types'
import { onServerEvent } from '../api/events'
import { useApp, docKind } from './appStore'
import { isDriveCopy } from './editGuard'
import { deckKey, flushDeckSaves, useDecks } from '../deck/deckStore'
import { useCompare } from '../deck/compareStore'
import { openMdCompare } from '../viewers/mdCompareStore'
import { flushTextSaves } from '../viewers/textEdits'

interface DriveCopy {
  /** The linked local file it's Drive's version of. */
  local: string
  /** Drive's content marker of that version ('' for an older version from the history). */
  marker: string
  label: string
}

/** A file to upload to Drive (dropped on GoogleDrive/): its name and how to read it. */
export interface UploadItem {
  name: string
  read(): Promise<Blob>
}

/** A transfer under way: what's happening and how much of the whole action is done (0 – 1). */
export interface DriveProgress {
  label: string
  value: number
}

interface DriveState {
  /** Files dropped on GoogleDrive/, waiting for the Upload dialog's answer. */
  uploadAsk: UploadItem[] | null
  setUploadAsk(items: UploadItem[] | null): void
  /** Upload new files to Drive — My Drive's top level, or a folder picked in Google's picker (in the browser). */
  uploadToDrive(pid: string, items: UploadItem[], where: 'root' | 'folder', convert: boolean): Promise<void>
  google: GoogleStatus | null
  /** The project `links` belong to. */
  pid: string | null
  /** The project's linked files, by local path. */
  links: Record<string, DriveLinkView>
  /** Local path → what's under way ("Getting…", "Sending…"). */
  busy: Record<string, string>
  /** Transfers under way, as the server reports them: by local path, or DRIVE_DIR for files being added / uploaded. */
  progress: Record<string, DriveProgress>
  /** Drive copies downloaded this session (GoogleDrive/.drive/…), by their path. */
  copies: Record<string, DriveCopy>
  setupOpen: boolean
  setSetupOpen(v: boolean): void
  loadStatus(): Promise<void>
  load(pid: string): Promise<void>
  /** Ask Drive now (quiet: no error toasts). */
  check(pid: string, quiet?: boolean): Promise<void>
  /** Google's file picker, in the browser (or the setup first). */
  addFromDrive(pid: string): void
  signIn(): void
  get(pid: string, path: string, force?: boolean): Promise<void>
  /** `replace`: a native Google Slides deck — Google re-imports the whole deck from the .pptx. */
  send(pid: string, path: string, replace?: boolean): Promise<void>
  /**
   * Compare two versions of a linked file: each your copy ('local') or a version from Drive's
   * history (its id); `older` is the base, `newer` the one shown.
   */
  compareVersions(pid: string, path: string, older: string, newer: string): Promise<void>
  /** Download Drive's version (now, or `revisionId`) and open it, read-only. */
  openCopy(pid: string, path: string, revisionId?: string): Promise<void>
  /** Your file, with Drive's version (now, or `revisionId`) as the version it's compared with. */
  compareWithDrive(pid: string, path: string, revisionId?: string): Promise<void>
  /** Drive's version as the deck to take changes from; Apply writes them into your file. */
  reviewDriveChanges(pid: string, path: string): Promise<void>
  revisions(pid: string, path: string): Promise<DriveRevision[]>
  unlink(pid: string, path: string): Promise<void>
}

/**
 * Where files from Drive land. It holds only those (linked to Drive): nothing new is added or moved
 * in by hand, and its files are copied — not moved — out (backend drive_links.rs `drive_dir_refusal`).
 */
export const DRIVE_DIR = 'GoogleDrive'
export const inDriveDir = (p: string) => p === DRIVE_DIR || p.startsWith(`${DRIVE_DIR}/`)
export const DRIVE_DIR_ONLY = `${DRIVE_DIR}/ only holds files added from Google Drive — add them with the cloud button above the files.`

const toast = (text: string, kind?: 'info' | 'error') => useApp.getState().toast(text, kind)
const base = (p: string) => p.split('/').pop() ?? p
/** Kinds the app compares: decks (with review) and Markdown. */
export const comparable = (path: string) => docKind(path) === 'pptx' || docKind(path) === 'markdown'

/** Open windows go to the system browser in the desktop app (Google's pages need the user's session there). */
function openInBrowser(url: string) {
  window.open(url, '_blank', 'noopener')
}

async function saveOpenFiles() {
  await flushDeckSaves()
  await flushTextSaves()
}

/** Reload a tab showing `path`, if any (the app ignores its own writes' notices; copies are hidden from the watcher). */
async function reloadIfOpen(pid: string, path: string) {
  const k = deckKey(pid, path)
  if (useDecks.getState().sessions[k]) await useDecks.getState().reload(k, true)
}

/** Local path → which part of its action the download under way is (two versions fetched to compare). */
const progressPart: Record<string, [number, number]> = {}

export const useDrive = create<DriveState>((set, get) => {
  const apply = (pid: string, r: DriveLinks) => {
    if (useApp.getState().projectId !== pid) return
    set({ pid, links: Object.fromEntries(r.links.map((l) => [l.path, l])) })
    const g = get().google
    if (g && g.signedIn !== r.signedIn) void get().loadStatus()
  }
  /** Run an action on one file: busy label meanwhile, errors as toasts (sign-in trouble offers to sign in). */
  const run = async <T>(path: string, label: string, f: () => Promise<T>): Promise<T | undefined> => {
    set({ busy: { ...get().busy, [path]: label } })
    try {
      return await f()
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        void get().loadStatus()
        toast(`${e.message} Use “Sign in” in the Drive menu (cloud button above the files).`, 'error')
      } else toast((e as Error).message, 'error')
      return undefined
    } finally {
      const { [path]: _done, ...rest } = get().busy
      set({ busy: rest })
    }
  }
  /** `part`: this download is the i-th of n of one action (its progress is that part of the whole). */
  const fetchCopy = async (pid: string, path: string, revisionId?: string, part: [number, number] = [0, 1]) => {
    progressPart[path] = part
    const c = await driveApi.copy(pid, path, revisionId).finally(() => delete progressPart[path])
    set({ copies: { ...get().copies, [c.path]: { local: path, marker: c.marker, label: c.label } } })
    await reloadIfOpen(pid, c.path)
    return c
  }

  return {
    uploadAsk: null,
    setUploadAsk: (items) => set({ uploadAsk: items }),

    async uploadToDrive(pid, items, where, convert) {
      set({ uploadAsk: null })
      const g = get().google
      if (!g?.configured) return set({ setupOpen: true })
      await saveOpenFiles()
      const batch = crypto.randomUUID()
      const label = items.length === 1 ? `“${items[0].name}”` : `${items.length} files`
      set({ busy: { ...get().busy, [DRIVE_DIR]: `Uploading ${label}…` } })
      try {
        for (const it of items) await driveApi.stage(pid, batch, it.name, await it.read())
        if (where === 'folder') {
          openInBrowser(driveApi.uploadPickerUrl(pid, batch, convert))
          toast(`Pick the Drive folder for ${label} in your browser — they upload once you pick it.`)
          return
        }
        if (!g.signedIn) {
          // Sign in first; the picker page then offers "Upload to My Drive (top level)".
          openInBrowser(driveApi.uploadPickerUrl(pid, batch, convert))
          toast('Sign in to Google in your browser — then choose where to upload.')
          return
        }
        const r = await driveApi.commitUpload(pid, batch, null, convert)
        if (r.skipped.length) toast(`Not uploaded: ${r.skipped.map((s) => `${s.name} (${s.why})`).join('; ')}`, 'error')
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) void get().loadStatus()
        toast(`Couldn’t upload: ${(e as Error).message}`, 'error')
      } finally {
        const { [DRIVE_DIR]: _done, ...rest } = get().busy
        set({ busy: rest })
      }
    },

    google: null,
    pid: null,
    links: {},
    busy: {},
    progress: {},
    copies: {},
    setupOpen: false,
    setSetupOpen: (v) => set({ setupOpen: v }),

    async loadStatus() {
      try {
        set({ google: await driveApi.status() })
      } catch {
        /* the server's gone: keep what we had */
      }
    },

    async load(pid) {
      if (get().pid !== pid) set({ pid, links: {} })
      try {
        apply(pid, await driveApi.links(pid))
      } catch {
        /* */
      }
    },

    async check(pid, quiet = false) {
      try {
        apply(pid, await driveApi.check(pid))
      } catch (e) {
        if (!quiet) toast((e as Error).message, 'error')
      }
    },

    addFromDrive(pid) {
      const g = get().google
      if (!g?.configured) return set({ setupOpen: true })
      openInBrowser(driveApi.pickerUrl(pid))
      toast('Google Drive opens in your browser — pick the files there, then come back here.')
    },

    signIn() {
      openInBrowser(driveApi.signInUrl())
      toast('Sign in to Google in your browser, then come back here.')
    },

    async get(pid, path, force = false) {
      await saveOpenFiles()
      const r = await run(path, 'Getting Drive’s version…', () => driveApi.pull(pid, path, force))
      if (!r) return
      apply(pid, r) // (an open tab reloads on the file's change notice)
      toast(`${base(path)} now has Google Drive’s version.`)
    },

    async send(pid, path, replace = false) {
      await saveOpenFiles()
      const r = await run(path, replace ? 'Replacing the Google Slides deck…' : 'Sending to Drive…', () => driveApi.send(pid, path, replace))
      if (!r) return
      apply(pid, r)
      useDecks.getState().clearChangeMarks(deckKey(pid, path)) // what the agent changed has been sent
      toast(replace
        ? r.tookIn
          ? `The Google Slides deck is replaced, and ${base(path)} here is now Google’s version of it — both the same.`
          : `The Google Slides deck is replaced. ${base(path)} here stays as you sent it, not Google’s converted version.`
        : `Sent ${base(path)} to Google Drive — it's the file's newest version there.`)
    },

    async compareVersions(pid, path, older, newer) {
      await saveOpenFiles()
      // Your copy in either place: it's the deck shown (live), the Drive version its base.
      if (older === 'local' || newer === 'local') {
        const other = older === 'local' ? newer : older
        if (other === 'local') return
        return get().compareWithDrive(pid, path, other)
      }
      const copies = await run(path, 'Downloading both versions…', async () => [await fetchCopy(pid, path, older, [0, 2]), await fetchCopy(pid, path, newer, [1, 2])])
      if (!copies) return
      const [a, b] = copies
      // The newer one shown, the older one as what it's compared with.
      if (docKind(path) === 'markdown') await openMdCompare(pid, b.path, { kind: 'file', path: a.path })
      else await useCompare.getState().open(pid, b.path, { kind: 'file', path: a.path })
    },

    async openCopy(pid, path, revisionId) {
      const c = await run(path, 'Downloading Drive’s version…', () => fetchCopy(pid, path, revisionId))
      if (!c) return
      useApp.getState().openFile(c.path)
      useApp.getState().keepTab(pid, c.path)
    },

    async compareWithDrive(pid, path, revisionId) {
      await saveOpenFiles()
      const c = await run(path, 'Downloading Drive’s version…', () => fetchCopy(pid, path, revisionId))
      if (!c) return
      if (docKind(path) === 'markdown') await openMdCompare(pid, path, { kind: 'file', path: c.path })
      else await useCompare.getState().open(pid, path, { kind: 'file', path: c.path })
    },

    async reviewDriveChanges(pid, path) {
      await saveOpenFiles()
      const got = await run(path, 'Downloading Drive’s version…', async () => {
        const c = await fetchCopy(pid, path)
        // The version both started from: with it, each difference is placed as Drive's or yours.
        const base = await driveApi.base(pid, path).catch((e: Error) => {
          toast(`Merging without the version you both started from — ${e.message} Every difference is left for you to decide.`, 'error')
          return null
        })
        return { c, base }
      })
      if (!got) return
      const { c, base } = got
      // Drive's version is the deck shown (its changes are the review's items); your file is the
      // one Apply writes them into.
      const key = deckKey(pid, c.path)
      await useCompare.getState().open(pid, c.path, { kind: 'file', path }, base ? { path: base.path, label: base.label } : undefined)
      if (useCompare.getState().compares[key]?.error) return
      await useCompare.getState().startReview(key)
      toast(base
        ? 'Drive’s changes are taken and yours kept; only conflicts (you both changed the same thing) are left to decide. Check, then Apply → over your file, then send it.'
        : 'Drive’s changes are marked on its version. Accept the ones to take, then Apply → over your file. Changes that are yours show here too — reject those.')
    },

    async revisions(pid, path) {
      return (await run(path, 'Reading Drive’s history…', () => driveApi.revisions(pid, path)))?.revisions ?? []
    },

    async unlink(pid, path) {
      const r = await run(path, 'Unlinking…', () => driveApi.unlink(pid, path))
      if (r) {
        apply(pid, r)
        toast(`${base(path)} is no longer linked to Google Drive (both copies stay as they are).`)
      }
    },
  }
})

/** The link of a file in the current project (undefined: not linked). */
export const useDriveLink = (path: string): DriveLinkView | undefined => useDrive((s) => s.links[path])

// ─── wiring ──────────────────────────────────────────────────────────────────

let started = false
let lastFocusCheck = 0

/** Load and follow the Drive state (once, at startup). */
export function startDrive() {
  if (started) return
  started = true
  void useDrive.getState().loadStatus()
  const pidNow = () => useApp.getState().projectId
  const loadCurrent = () => {
    const pid = pidNow()
    if (pid) void useDrive.getState().load(pid)
  }
  loadCurrent()
  useApp.subscribe((s, prev) => {
    if (s.projectId !== prev.projectId) loadCurrent()
  })
  // A linked file saved (by you, the agent, another app): its badge is worked out again (↑ changed here).
  let fileTimer: ReturnType<typeof setTimeout> | undefined
  onServerEvent((ev) => {
    if (ev.type === 'file') {
      if (ev.projectId !== pidNow() || !useDrive.getState().links[ev.path]) return
      clearTimeout(fileTimer)
      fileTimer = setTimeout(() => void useDrive.getState().load(ev.projectId), 400)
    } else if (ev.type === 'driveProgress') {
      if (ev.projectId !== pidNow()) return
      const { [ev.path]: _was, ...rest } = useDrive.getState().progress
      const [i, n] = progressPart[ev.path] ?? [0, 1]
      useDrive.setState({ progress: ev.done ? rest : { ...rest, [ev.path]: { label: ev.label ?? '', value: (i + (ev.value ?? 0)) / n } } })
    } else if (ev.type === 'googleAuth') {
      void useDrive.getState().loadStatus()
      loadCurrent()
    } else if (ev.type === 'drive' && ev.projectId === pidNow()) {
      void useDrive.getState().load(ev.projectId)
      if (ev.added?.length) {
        void useApp.getState().refreshTree().then(() => {
          const what = ev.added!.length === 1 ? base(ev.added![0]) : `${ev.added!.length} files`
          toast(ev.uploaded ? `Uploaded ${what} to Google Drive — linked in ${DRIVE_DIR}/.` : `Added ${what} from Google Drive.`)
          if (ev.added!.length === 1 && docKind(ev.added![0]) !== 'other') useApp.getState().openFile(ev.added![0])
        })
      }
    } else if (ev.type === 'hello' || ev.type === 'resync') {
      useDrive.setState({ progress: {} }) // (a transfer's end may have been missed)
      void useDrive.getState().loadStatus()
      loadCurrent()
    }
  })
  // Back in the app (from the browser, say): ask Drive (at most every 20 s).
  window.addEventListener('focus', () => {
    const pid = pidNow()
    const d = useDrive.getState()
    if (!pid || !d.google?.signedIn || !Object.keys(d.links).length || Date.now() - lastFocusCheck < 20_000) return
    lastFocusCheck = Date.now()
    void d.check(pid, true)
  })
  // A review of Drive's changes, applied over the local file: that file now has Drive's version in it.
  const recorded = new Set<string>()
  useCompare.subscribe((s) => {
    for (const c of Object.values(s.compares)) {
      const a = c.review?.applied
      if (!a?.overwrote || !isDriveCopy(c.path) || c.base.kind !== 'file' || a.path !== c.base.path) continue
      const id = `${c.pid}:${c.path}:${a.at}`
      if (recorded.has(id)) continue
      recorded.add(id)
      const copy = useDrive.getState().copies[c.path]
      if (!copy?.marker || copy.local !== a.path) continue
      void driveApi
        .merged(c.pid, a.path, copy.marker)
        .then(() => useDrive.getState().load(c.pid))
        .then(() => toast(`${base(a.path)} now includes Drive’s changes — Send to Drive when it's ready.`))
        .catch((e) => toast((e as Error).message, 'error'))
    }
  })
}
