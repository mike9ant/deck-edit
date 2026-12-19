# Google Drive: setting up Deck Edit's Google sign-in

Deck Edit reaches Google Drive as the person using it: each user clicks **Sign in with Google** and
allows Deck Edit to use the files they pick. For that, Deck Edit needs an identity at Google — an
**OAuth client** in a Google Cloud project. Someone creates it **once** (for a company: an admin, in
the company's Google Workspace); everyone else only signs in.

Single sign-on needs nothing extra: Google sends a company account to the organization's own
sign-in page during "Sign in with Google", in the browser.

You end up with four values, which you put in a small **setup file** and hand out (step 6) — each
person uses it once in Deck Edit and from then on only sees "Sign in with Google". (Alternatively
someone types them in under **Files → cloud button → Connect Google Drive → Advanced**.)

| Value | Looks like | Used for |
|---|---|---|
| OAuth client ID | `1234…-abc….apps.googleusercontent.com` | signing in |
| OAuth client secret | `GOCSPX-…` | signing in (for a desktop app it isn't truly secret, but keep it out of public places) |
| API key | `AIza…` | Google's file picker |
| App ID | the Cloud project **number**, digits only | lets Deck Edit open the files picked in the picker |

## 1. A Google Cloud project

1. Go to <https://console.cloud.google.com/> **signed in with your company Google account** (so the
   project belongs to your company's organization).
2. Project picker (top bar) → **New project** → name it "Deck Edit" → Create.
3. On the project's **Dashboard**, note the **Project number** — that's the **App ID**.

## 2. Turn on the APIs

**APIs & Services → Library**, enable:
- **Google Drive API**
- **Google Picker API**

## 3. The consent screen (who may sign in)

**APIs & Services → OAuth consent screen** (or **Google Auth Platform → Branding / Audience**):

- **User type / Audience: Internal** — anyone in your Google Workspace can sign in; no Google review,
  no user limit, no "unverified app" warning. (Only offered when the project belongs to a Workspace
  organization.)
- External is for apps used outside your company: in "Testing" only listed test users (max 100) can
  sign in and sign-ins expire after 7 days; "In production" needs Google's verification.
- App name "Deck Edit", a support email, your domain.
- **Data access / Scopes**: add `.../auth/drive.file` ("See, edit, create and delete only the
  specific Google Drive files you use with this app"), plus `openid`, `email`, `profile`.
  `drive.file` is a non-sensitive scope: Deck Edit only ever sees files the user picks in Google's
  picker (or that Deck Edit uploaded itself).

## 4. The OAuth client

**APIs & Services → Credentials → Create credentials → OAuth client ID**:
- Application type: **Desktop app**, name "Deck Edit".
- Copy the **Client ID** and **Client secret**.

(Desktop clients may sign in through `http://127.0.0.1:<any port>` — Deck Edit's own local server
receives Google's answer there; nothing else to register.)

## 5. The API key (for the picker)

**Credentials → Create credentials → API key**, then **Edit API key**:
- API restrictions: **Restrict key** → Google Picker API (and Google Drive API).
- Application restrictions: leave **None**, or **Websites** with `http://127.0.0.1/*` and
  `http://localhost/*` (the picker page is served by Deck Edit on this machine).

## 6. The setup file

Make a text file named `google-client.env`:

```
DECKEDIT_GOOGLE_CLIENT_ID=1234-abc.apps.googleusercontent.com
DECKEDIT_GOOGLE_CLIENT_SECRET=GOCSPX-…
DECKEDIT_GOOGLE_API_KEY=AIza…
DECKEDIT_GOOGLE_APP_ID=123456789012
# Optional: your organization's Google domain — sign-in goes straight to its single sign-on page.
DECKEDIT_GOOGLE_DOMAIN=yourcompany.com
```

Hand it out the way you share internal things (a shared drive, Slack, email — it's for your
organization only; keep it out of public places). No rebuild of Deck Edit is involved.

## 7. Each person, once

Files panel → **cloud button → Connect Google Drive…** → **Use your organization's setup file…** →
pick `google-client.env` → **Sign in with Google**. Your browser opens; your organization's usual
single sign-on page appears (Okta, Azure AD… — whatever Google Workspace is set up with); allow
Deck Edit; come back. Then **cloud button → Add from Google Drive…** opens Google's file picker in
the browser; the files you pick appear in the project's `GoogleDrive/` folder.

Deck Edit copies the file into its data folder (`~/.deck-edit/google-client.env`, readable only by
you) — dropping the file there yourself works too, and a new version of it applies the next time
you sign in, without restarting.

If your Workspace admin restricts third-party apps (Admin console → Security → Access and data
control → **API controls**), they mark "Deck Edit" (its client ID) as **Trusted** once.

## Other ways to give Deck Edit the values

- The same `DECKEDIT_GOOGLE_…` names as environment variables when Deck Edit starts.
- Built into a build — for **Deck Edit's own registration only**, never an organization's: the same
  lines in `google-deckedit-client.env` next to `run.sh` (git-ignored) are read by `./run.sh` when it
  builds, so that build needs no setup file.
- Typed in: Connect Google Drive → **Advanced** (these win over the others).

`DECKEDIT_GOOGLE_ACCESS=full` asks for the whole Drive (`drive` scope) instead of picked files only —
for an Internal app that will later watch folders or search Drive itself.

## What Deck Edit keeps

- `~/.deck-edit/google-client.env` — your organization's setup file, as used (readable only by you).
- `~/.deck-edit/google_client.json` — values typed in under Advanced, and the domain (readable only by you).
- `~/.deck-edit/google_account.json` — the signed-in account's refresh token (readable only by you).
  **Sign out of Google** (cloud button) revokes it at Google and deletes it.
- `~/.deck-edit/drive/<project>.json` — which project files are linked to which Drive files.
