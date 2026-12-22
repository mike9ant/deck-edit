/** Google sign-in and the project's Drive-linked files (backend google_auth.rs, drive_links.rs). */

import { ApiError } from './client'
import type { DriveLinkView, DriveRevision, GoogleStatus } from './types'

async function json<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${url}`, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!res.ok) {
    let msg = res.statusText
    try {
      msg = (await res.json()).error ?? msg
    } catch {
      /* not json */
    }
    throw new ApiError(res.status, msg)
  }
  return res.json() as Promise<T>
}

export interface DriveLinks {
  signedIn: boolean
  links: DriveLinkView[]
  /** After replacing a Google Slides deck: the local file is now what Google made of it. */
  tookIn?: boolean
}

export const driveApi = {
  status: () => json<GoogleStatus>('GET', '/google/status'),
  saveConfig: (c: Partial<{ clientId: string; clientSecret: string; apiKey: string; appId: string; access: 'file' | 'full'; domain: string }>) =>
    json<GoogleStatus>('PUT', '/google/config', c),
  /** Use the organization's setup file (its text): copied into Deck Edit's data folder. */
  useSetupFile: (text: string) => json<GoogleStatus>('PUT', '/google/setup-file', { text }),
  signOut: () => json<GoogleStatus>('POST', '/google/signout'),
  /** Opened in the system browser (the desktop app sends new windows there). */
  signInUrl: () => '/api/google/signin',
  pickerUrl: (pid: string) => `/api/google/picker?project=${encodeURIComponent(pid)}`,

  links: (pid: string) => json<DriveLinks>('GET', `/projects/${pid}/drive`),
  check: (pid: string) => json<DriveLinks>('POST', `/projects/${pid}/drive/check`),
  pull: (pid: string, path: string, force = false) => json<DriveLinks>('POST', `/projects/${pid}/drive/pull`, { path, force }),
  /** `replace`: a native Google Slides deck — re-import the whole deck from the .pptx. */
  send: (pid: string, path: string, replace = false) => json<DriveLinks>('POST', `/projects/${pid}/drive/send`, { path, replace }),
  /** Download Drive's version (now, or an older one) into GoogleDrive/.drive/. */
  copy: (pid: string, path: string, revisionId?: string) =>
    json<{ path: string; label: string; marker: string }>('POST', `/projects/${pid}/drive/copy`, { path, revisionId }),
  /** The version both sides started from (the last sync point's), into GoogleDrive/.drive/ — for a three-way merge. */
  base: (pid: string, path: string) => json<{ path: string; label: string; marker: string }>('POST', `/projects/${pid}/drive/copy`, { path, base: true }),
  revisions: (pid: string, path: string) =>
    json<{ revisions: DriveRevision[]; native: boolean }>('GET', `/projects/${pid}/drive/revisions?path=${encodeURIComponent(path)}`),
  /** The local file now includes Drive's version `marker` (a review took its changes in). */
  merged: (pid: string, path: string, marker: string) => json<DriveLinks>('POST', `/projects/${pid}/drive/merged`, { path, marker }),
  unlink: (pid: string, path: string) => json<DriveLinks>('POST', `/projects/${pid}/drive/unlink`, { path }),

  /** Keep a file to upload to Drive (part of `batch`; backend drive_upload.rs). */
  async stage(pid: string, batch: string, name: string, data: Blob): Promise<void> {
    const res = await fetch(`/api/projects/${pid}/drive/stage?batch=${encodeURIComponent(batch)}&name=${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: data,
    })
    if (!res.ok) throw new ApiError(res.status, (await res.json().catch(() => ({}))).error ?? res.statusText)
  },
  /** Create the batch's files in Drive (`folderId` null: My Drive's top level); decks converted to Google Slides if `convert`. */
  commitUpload: (pid: string, batch: string, folderId: string | null, convert: boolean) =>
    json<{ added: string[]; skipped: { name: string; why: string }[]; summary: string }>('POST', '/google/upload-commit', { projectId: pid, batch, folderId, convert }),
  /** Google's picker in folder mode, to upload the batch into the folder picked. */
  uploadPickerUrl: (pid: string, batch: string, convert: boolean) =>
    `/api/google/picker?project=${encodeURIComponent(pid)}&upload=${encodeURIComponent(batch)}&convert=${convert ? 1 : 0}`,
}
