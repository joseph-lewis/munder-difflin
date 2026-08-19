---
tags: [project-doc, munder-difflin, meeting, oauth, calendar, email]
date: 2026-08-19
status: complete
---
# Sign in with Google / Microsoft — free OAuth setup

This app links your **Gmail / Google Calendar** and **Outlook mail / calendar** with a
real "Sign in with …" button that opens your default browser, logs you in, and keeps you
connected (auto-refreshing) — no more pasting a token that dies in an hour.

To make those buttons light up you create **one free OAuth "app"** per provider (Google
and/or Microsoft) and drop its **client ID** into an environment variable. There is **no
cost** and **no client secret** (both providers treat a desktop app as a "public client"
that uses PKCE instead of a secret).

You only need to do the provider(s) you actually use. Do Google if you use Gmail/Google
Calendar; do Microsoft if you use Outlook/Teams calendars.

---

## What you'll end up with

Two environment variables (either or both):

```bash
export MD_GOOGLE_OAUTH_CLIENT_ID="1234567890-abcdefg.apps.googleusercontent.com"
export MD_MS_OAUTH_CLIENT_ID="00000000-0000-0000-0000-000000000000"
```

The app reads these at launch. When set, the matching "Sign in with …" button in
**Settings → Meetings → Connected accounts** becomes clickable. That's the whole
integration — click it, log in in the browser, done.

Where to put them:
- Quick test: `export …` in the terminal, then launch the app from that terminal.
- Permanent: add the two lines to `~/.zshrc` (then `source ~/.zshrc`).

---

## A) Google (Gmail + Google Calendar) — ~5 minutes, free

You need a Google account. All of this is in the free **Google Cloud Console**.

### 1. Create a project
1. Go to <https://console.cloud.google.com/>.
2. Top bar → project dropdown → **New Project**. Name it e.g. `munder-difflin`. Create,
   then select it.

### 2. Enable the two APIs
1. Left menu → **APIs & Services → Library**.
2. Search **Gmail API** → open → **Enable**.
3. Back to Library, search **Google Calendar API** → open → **Enable**.

### 3. Configure the consent screen
1. **APIs & Services → OAuth consent screen**.
2. User type: **External** → Create. (Internal is only for Google Workspace orgs.)
3. Fill the required fields (App name `Munder Difflin`, your email for support +
   developer contact). Save and continue.
4. **Scopes** step: you can leave it empty here (the app requests scopes at sign-in
   time) → Save and continue.
5. **Test users** step: click **+ Add users** and add **your own Google email**. Save.
   > While the app is in "Testing", Google issues refresh tokens that expire after
   > **7 days** for accounts NOT listed here — so add yourself. For indefinite tokens,
   > later click **Publish app** (a personal-use app doesn't need Google's full
   > verification unless you distribute it widely).

### 4. Create the OAuth client (Desktop)
1. **APIs & Services → Credentials → + Create credentials → OAuth client ID**.
2. Application type: **Desktop app**. Name it `munder-difflin-desktop`. Create.
3. Copy the **Client ID** (looks like `…apps.googleusercontent.com`). You do **not**
   need the client secret — leave it, we don't use it (PKCE public client).

### 5. Set the env var
```bash
export MD_GOOGLE_OAUTH_CLIENT_ID="PASTE_THE_CLIENT_ID_HERE"
```
Relaunch the app → **Sign in with Google** is now enabled.

> The app uses a loopback redirect (`http://127.0.0.1:<random-port>`), which Google's
> "Desktop app" client type allows automatically — you do **not** need to register a
> redirect URI.

---

## B) Microsoft (Outlook mail + calendar) — ~5 minutes, free

You need any Microsoft account (personal @outlook.com/@hotmail, or a work/school account).
This uses the free **Microsoft Entra (Azure AD) app registration** portal.

### 1. Register an app
1. Go to <https://entra.microsoft.com/> (or <https://portal.azure.com/> → *App
   registrations*).
2. **Applications → App registrations → + New registration**.
3. Name: `Munder Difflin`.
4. **Supported account types**: choose
   **"Accounts in any organizational directory and personal Microsoft accounts"**
   (this is the `common` audience — works for both personal and work accounts).
5. **Redirect URI**: platform **"Mobile and desktop applications"**, value
   **`http://localhost`** (exactly this — the ROOT path, no trailing path segment).
   Microsoft ignores the **port** for `localhost` redirects but MATCHES the **path**, so
   the app supplies the port at runtime and always redirects to the root path (`/`) to
   match this registration. Do **not** register `http://localhost/something`.
6. **Register**.

### 2. Enable public-client flows
1. In the app → **Authentication**.
2. Scroll to **Advanced settings → Allow public client flows** → set to **Yes** → Save.
   (This lets the desktop PKCE flow work without a client secret.)
3. Confirm under **Platform configurations** that **Mobile and desktop applications**
   lists `http://localhost` (add it if missing).

### 3. (Usually automatic) API permissions
1. **API permissions** — you should see delegated Microsoft Graph `User.Read`.
2. Click **+ Add a permission → Microsoft Graph → Delegated permissions** and add
   **`Mail.Read`** and **`Calendars.Read`** if they aren't already listed. (The app also
   requests them at sign-in; adding them here makes the consent screen cleaner.)
   `offline_access` is requested automatically for refresh tokens.

### 4. Copy the client ID + set the env var
1. App **Overview** → copy the **Application (client) ID** (a GUID).
```bash
export MD_MS_OAUTH_CLIENT_ID="PASTE_THE_APPLICATION_CLIENT_ID_HERE"
```
Relaunch the app → **Sign in with Microsoft** is now enabled.

---

## Using it

1. **Settings → Meetings → Connected accounts** → click **Sign in with Google** /
   **Sign in with Microsoft**. Your browser opens; approve the read-only access.
2. The account shows **connected ✓**. It stays connected — the app refreshes the token
   silently. If it ever says **needs sign-in** (you revoked access, or a work admin
   expired it), click **Re-sign in**.
3. **Calendar**: tick **Read my calendar**, then tick which linked accounts to poll.
   Upcoming meetings appear in the panel (and drive auto-arm if you enable it).
4. **Email**: enable Gmail/Outlook cross-reference in the same settings — the office will
   use the connected account (read-only) to avoid duplicate TODOs.

## What access is requested (read-only)

| Provider | Scopes | Means |
|---|---|---|
| Google | `gmail.readonly`, `calendar.events.readonly`, `calendar.calendarlist.readonly` | Read (never send/modify) mail + calendar |
| Microsoft | `Mail.Read`, `Calendars.Read`, `offline_access` | Read (never send/modify) mail + calendar; refresh token |

Tokens are stored **encrypted** on your Mac (Electron `safeStorage`), never in
`config.json`, never logged, and by default are **main-process only** (office worker
agents do not get your mailbox unless you explicitly flip "let agents use this account").

## Troubleshooting

- **Button greyed out** → the env var isn't set / app wasn't launched from a shell that
  has it. Check `echo $MD_GOOGLE_OAUTH_CLIENT_ID`.
- **"no refresh token returned"** (Google) → you unticked offline access, or the app is
  still "Testing" and you aren't a test user. Add yourself as a test user (step A3.5) and
  retry; the app forces `prompt=consent` so a retry re-issues the refresh token.
- **Microsoft "AADSTS7000218 / invalid_client"** → "Allow public client flows" is still
  **No** (step B2), or the redirect URI isn't `http://localhost`.
- **Work account blocked** → your employer's admin may require admin consent for
  `Mail.Read`/`Calendars.Read`. Use a personal account or ask your admin.

## Advanced: bring your own build-time ids

If you fork/distribute, set the same env vars in your build environment, or wire your own
ids into `src/main/meeting/oauthProviders.ts`. The ids are **identifiers, not secrets** —
safe to embed in a build. Only ever ship PKCE public-client ids (no client secret).
