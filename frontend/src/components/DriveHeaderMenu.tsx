/**
 * The Files header's Google Drive button: Sign in with Google (in the browser — the organization's
 * single sign-on happens there as usual), Add from Google Drive (Google's picker, also in the
 * browser), the account, and "Connect Google Drive": signing in, the organization's domain, and —
 * only when this build doesn't come with one — the Google Cloud client Deck Edit signs in with
 * (the setup guide: help/googleDriveSetup.md, shown in the app from the dialog's "How to set up…").
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { BookOpen, ChevronRight, Cloud, FileUp, LogIn, LogOut, Plus, Settings2 } from 'lucide-react'
import { openHelp } from './HelpDoc'
import { DriveProgressIcon, progressTitle } from './DriveProgressIcon'
import clsx from 'clsx'
import { driveApi } from '../api/drive'
import type { GoogleStatus } from '../api/types'
import { DRIVE_DIR, useDrive } from '../store/driveStore'
import { useApp } from '../store/appStore'

export function DriveHeaderMenu() {
  const pid = useApp((s) => s.projectId)
  const google = useDrive((s) => s.google)
  const setupOpen = useDrive((s) => s.setupOpen)
  const progress = useDrive((s) => s.progress[DRIVE_DIR])
  const uploading = useDrive((s) => s.busy[DRIVE_DIR]) ?? (progress && progressTitle(progress))
  const [open, setOpen] = useState(false)
  const btn = useRef<HTMLButtonElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: 0, top: 0 })
  useLayoutEffect(() => {
    const r = btn.current?.getBoundingClientRect()
    if (open && r) setPos({ left: Math.max(8, Math.min(window.innerWidth - 288, r.left - 120)), top: r.bottom + 4 })
  }, [open])
  useEffect(() => {
    if (!open) return
    const down = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setOpen(false) }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    window.addEventListener('mousedown', down, true)
    window.addEventListener('keydown', key, true)
    return () => {
      window.removeEventListener('mousedown', down, true)
      window.removeEventListener('keydown', key, true)
    }
  }, [open])
  const d = useDrive.getState()
  const row = (label: string, icon: typeof Cloud, f: () => void, data: string, primary = false) => {
    const I = icon
    return (
      <button
        data-drive-header={data}
        className={clsx('flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px]', primary ? 'font-medium text-accent hover:bg-accent-soft' : 'hover:bg-black/5')}
        onClick={() => { setOpen(false); f() }}
      >
        <I size={14} className="shrink-0" /> {label}
      </button>
    )
  }
  const signedIn = !!google?.signedIn
  const configured = !!google?.configured
  return (
    <>
      <button
        ref={btn}
        className={clsx('icon-btn', signedIn && 'text-sky-700')}
        title={uploading ?? (signedIn ? `Google Drive — signed in as ${google?.email ?? ''}` : 'Google Drive — sign in, add files from Drive')}
        aria-label="Google Drive"
        data-drive-button=""
        disabled={!pid}
        onClick={() => setOpen((o) => !o)}
      >
        {uploading ? <DriveProgressIcon progress={progress} /> : <Cloud size={14} />}
      </button>
      {open && pid &&
        createPortal(
          <div ref={box} data-drive-header-menu="" className="fixed z-[80] w-[280px] rounded-lg border border-hair bg-white p-1.5 text-ink shadow-xl" style={{ left: pos.left, top: pos.top }}>
            {signedIn ? (
              <>
                {row('Add from Google Drive…', Plus, () => d.addFromDrive(pid), 'add', true)}
                <div className="my-1 border-t border-hair" />
                <div className="truncate px-2 py-1 text-xs text-ink-3" title={google?.email ?? ''}>
                  Signed in as <span className="text-ink-2">{google?.email || google?.name || 'your Google account'}</span>
                </div>
                {row('Sign out of Google', LogOut, () => void driveApi.signOut().then(() => d.loadStatus()), 'signout')}
              </>
            ) : configured ? (
              <>
                {row('Sign in with Google…', LogIn, () => d.signIn(), 'signin', true)}
                <div className="px-2 pb-1 text-[11px] leading-snug text-ink-3">
                  Opens your browser{google?.domain ? ` at ${google.domain}’s sign-in` : ''} — your organization’s single sign-on works as usual. Then come back here.
                </div>
                {row('Add from Google Drive…', Plus, () => d.addFromDrive(pid), 'add')}
              </>
            ) : (
              row('Connect Google Drive…', Cloud, () => d.setSetupOpen(true), 'connect', true)
            )}
            {configured && !google?.builtIn && (
              <>
                <div className="my-1 border-t border-hair" />
                {row('Google sign-in setup…', Settings2, () => d.setSetupOpen(true), 'setup')}
              </>
            )}
            {configured && google?.builtIn && (
              <>
                <div className="my-1 border-t border-hair" />
                {row('Sign-in settings…', Settings2, () => d.setSetupOpen(true), 'setup')}
              </>
            )}
          </div>,
          document.body,
        )}
      {/* (In the page body: the Files header's caps and letter spacing would apply inside it.) */}
      {setupOpen && createPortal(<ConnectDriveDialog status={google} onClose={() => d.setSetupOpen(false)} />, document.body)}
    </>
  )
}

const FIELDS: { key: 'clientId' | 'clientSecret' | 'apiKey' | 'appId'; label: string; hint: string }[] = [
  { key: 'clientId', label: 'OAuth client ID', hint: 'Desktop app client, like 1234-abc.apps.googleusercontent.com' },
  { key: 'clientSecret', label: 'OAuth client secret', hint: 'Shown with the client ID (GOCSPX-…)' },
  { key: 'apiKey', label: 'API key', hint: 'For Google’s file picker (AIza…)' },
  { key: 'appId', label: 'App ID (Cloud project number)', hint: 'Digits only, from the Cloud project’s dashboard' },
]

/**
 * Connect Google Drive: sign in (and an optional organization domain). The Google Cloud client is
 * folded away under "Advanced" — open when this build has none yet, absent when it comes built in.
 */
function ConnectDriveDialog({ status, onClose }: { status: GoogleStatus | null; onClose(): void }) {
  const configured = !!status?.configured
  const builtIn = !!status?.builtIn
  const [values, setValues] = useState({ clientId: status?.clientId ?? '', clientSecret: '', apiKey: status?.apiKey ?? '', appId: status?.appId ?? '' })
  const [domain, setDomain] = useState(status?.domain ?? '')
  const [access, setAccess] = useState<'file' | 'full'>(status?.access ?? 'file')
  const [advanced, setAdvanced] = useState(!configured && !builtIn)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  /** The organization's setup file: its values go into Deck Edit's data folder (nothing to type). */
  const applySetupFile = async (f: File) => {
    setError(null)
    try {
      const s = await driveApi.useSetupFile(await f.text())
      useDrive.setState({ google: s })
      setDomain(s.domain)
      setAdvanced(false)
      if (!s.configured) setError(`The setup file is missing: ${s.missing.map((m) => FIELDS.find((x) => x.key === m)?.label ?? m).join(', ')}.`)
    } catch (e) {
      setError((e as Error).message)
    }
  }
  useEffect(() => {
    // (A help page open over it closes first.)
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('[data-help-doc]')) onClose() }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [onClose])
  const save = async (thenSignIn: boolean) => {
    setSaving(true)
    setError(null)
    try {
      const body: Record<string, string> = { domain }
      if (advanced && !builtIn) {
        Object.assign(body, { clientId: values.clientId, apiKey: values.apiKey, appId: values.appId, access })
        if (values.clientSecret.trim()) body.clientSecret = values.clientSecret
      }
      const s = await driveApi.saveConfig(body)
      useDrive.setState({ google: s })
      if (thenSignIn) {
        if (!s.configured) {
          setAdvanced(true)
          return setError(`Still missing: ${s.missing.map((m) => FIELDS.find((f) => f.key === m)?.label ?? m).join(', ')}.`)
        }
        useDrive.getState().signIn()
      }
      onClose()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/30" onMouseDown={onClose}>
      <div data-drive-setup="" className="max-h-[calc(100vh-48px)] w-[480px] max-w-[calc(100vw-32px)] overflow-y-auto rounded-xl bg-white p-5 shadow-2xl" onMouseDown={(e) => e.stopPropagation()}>
        <div className="mb-2 flex items-center gap-2 text-sm font-semibold"><Cloud size={16} className="text-sky-700" /> Connect Google Drive</div>
        {status?.signedIn ? (
          <p className="text-[13px] text-ink-2">Signed in as <b>{status.email}</b>.</p>
        ) : configured ? (
          <p className="text-[13px] text-ink-2">
            Sign in with your Google account in your browser — if your organization uses single sign-on, you’ll get its usual sign-in page. Then come back here.
          </p>
        ) : (
          <p className="text-[13px] text-ink-2" data-drive-not-setup="">
            Google sign-in isn’t set up here yet. It’s set up <b>once for your organization</b>: whoever manages Deck Edit makes a small
            setup file (<code>google-client.env</code>) and hands it out — use it here, then just sign in.
          </p>
        )}
        {/* An organization's own sign-in (its setup file) — instead of Deck Edit's own, when this build has one. */}
        {status?.source !== 'setup' && (
          <div className="mt-2 flex items-center gap-2">
            <button
              className={clsx('flex items-center gap-1.5 rounded-md py-1.5 text-[13px]', configured ? 'text-accent hover:underline' : 'btn-primary px-2.5')}
              data-drive-setup-file=""
              onClick={() => fileInput.current?.click()}
            >
              <FileUp size={13} />
              {!configured ? 'Use your organization’s setup file…' : status?.source === 'file' ? 'Replace the setup file…' : 'Use your organization’s own Google sign-in (setup file)…'}
            </button>
            {status?.source === 'file' && <span className="text-xs text-ink-3">Using your organization’s setup file.</span>}
            <input
              ref={fileInput}
              type="file"
              className="hidden"
              data-drive-setup-file-input=""
              onChange={(e) => {
                const f = e.target.files?.[0]
                e.target.value = ''
                if (f) void applySetupFile(f)
              }}
            />
          </div>
        )}
        <button className="mt-1.5 flex items-center gap-1 text-xs text-accent hover:underline" data-drive-howto="" onClick={() => openHelp('google-drive-setup')}>
          <BookOpen size={12} /> How to set up Google sign-in for your organization
        </button>
        <label className="mt-3 block">
          <span className="text-xs font-medium text-ink-2">Your organization’s Google domain <span className="font-normal text-ink-3">(optional)</span></span>
          <input
            data-field="domain"
            className="mt-0.5 w-full rounded-md border border-hair px-2 py-1.5 text-[13px] outline-none focus:border-accent"
            placeholder="yourcompany.com — goes straight to your company’s sign-in"
            value={domain}
            onChange={(e) => setDomain(e.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
        </label>
        {!builtIn && (
          <div className="mt-3 rounded-lg border border-hair">
            <button className="flex w-full items-center gap-1 px-3 py-2 text-left text-xs font-medium text-ink-2" onClick={() => setAdvanced(!advanced)} data-drive-advanced="">
              <ChevronRight size={13} className={clsx('transition-transform', advanced && 'rotate-90')} /> Advanced: Google Cloud client
              {configured && <span className="ml-auto font-normal text-ink-3">set</span>}
            </button>
            {advanced && (
              <div className="space-y-2.5 px-3 pb-3">
                {FIELDS.map((f) => (
                  <label key={f.key} className="block">
                    <span className="text-xs font-medium text-ink-2">{f.label}</span>
                    <input
                      data-field={f.key}
                      type={f.key === 'clientSecret' ? 'password' : 'text'}
                      className="mt-0.5 w-full rounded-md border border-hair px-2 py-1.5 text-[13px] outline-none focus:border-accent"
                      placeholder={f.key === 'clientSecret' && status?.secretSet ? '•••••• saved — leave empty to keep' : f.hint}
                      value={values[f.key]}
                      onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
                      spellCheck={false}
                      autoComplete="off"
                    />
                  </label>
                ))}
                <label className="block">
                  <span className="text-xs font-medium text-ink-2">Access</span>
                  <select data-field="access" className="mt-0.5 w-full rounded-md border border-hair px-2 py-1.5 text-[13px]" value={access} onChange={(e) => setAccess(e.target.value as 'file' | 'full')}>
                    <option value="file">Picked files only (recommended — no Google review needed)</option>
                    <option value="full">Whole Drive (company-internal apps only)</option>
                  </select>
                </label>
                {status?.signedIn && <p className="text-[11px] text-ink-3">Changing the client ID or access signs you out.</p>}
              </div>
            )}
          </div>
        )}
        {error && <p className="mt-2 text-xs text-red-700">{error}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <button className="btn-ghost" onClick={onClose}>Cancel</button>
          {status?.signedIn ? (
            <button className="btn-primary" disabled={saving} onClick={() => void save(false)}>Save</button>
          ) : (
            <button className="btn-primary flex items-center gap-1.5" disabled={saving} data-drive-save-signin="" onClick={() => void save(true)}>
              <LogIn size={13} /> Sign in with Google
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
