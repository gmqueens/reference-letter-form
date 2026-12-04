# Reference letter request form

Students fill in one web page, upload their CV and transcript, and answer questions that help write their reference letter. Each request is saved to Dropbox, appears in Obsidian as a note with a to-do, and (soon) puts its deadlines on the calendar.

| Part | Folder | Runs on |
| --- | --- | --- |
| Form page students open | `site/` | GitHub Pages |
| Backend that saves to Dropbox | `worker/` | Cloudflare Workers (free plan) |
| Imports requests into the vault | `obsidian-plugin/` | Obsidian (desktop and mobile) |

The form page holds no keys or student data. Keys live only as Cloudflare secrets.

## What one request creates

- `Dropbox/Apps/<app name>/Requests/2027-01-15 Student Name/`: CV, transcript, optional extra file, `answers.md`
- A note in the vault folder `Reference letters/` with the answers and `- [ ] Write reference letter for … 📅 <one week before first deadline>`
- A task under `## Master List` in `00 Tasks/Tasks.md`: `- [ ] Write reference letter for … #students 📅 <write-by date> [[…|request]]`
- `_attachments/<request>.ics` with an all-day event for each deadline and for the write-by date (reminder 2 days before). Open it to import into Outlook, renCal or any calendar.

## Setup

### 1. Dropbox app (5 minutes)

1. Go to <https://www.dropbox.com/developers/apps> and choose **Create app**: Scoped access, **App folder**, name it e.g. `Reference letters`.
2. On the **Permissions** tab, tick `files.content.write` and `files.content.read`, then **Submit**.
3. On the **Settings** tab, note the **App key** and **App secret**.
4. Get a refresh token: open this address in your browser (put in your app key):
   `https://www.dropbox.com/oauth2/authorize?client_id=APP_KEY&response_type=code&token_access_type=offline`
   Approve it and copy the code shown. Then run:
   ```
   curl https://api.dropbox.com/oauth2/token -d code=THE_CODE -d grant_type=authorization_code -u APP_KEY:APP_SECRET
   ```
   Copy `refresh_token` from the answer.

### 2. Cloudflare Worker (5 minutes)

```
cd worker
npx wrangler login
npx wrangler secret put DROPBOX_APP_KEY
npx wrangler secret put DROPBOX_APP_SECRET
npx wrangler secret put DROPBOX_REFRESH_TOKEN
npx wrangler secret put PLUGIN_KEY        # any long random string; also goes in the Obsidian plugin
npx wrangler deploy
```

`wrangler deploy` prints the Worker address, e.g. `https://reference-letter-form.<you>.workers.dev`. Edit `OWNER_NAME` in `wrangler.toml` to how students address you.

### 3. GitHub Pages

1. In `site/index.html`, set `const WORKER_URL = "https://reference-letter-form.<you>.workers.dev";`
2. Repository **Settings → Pages**: set **Source** to **GitHub Actions**. The included workflow (`.github/workflows/pages.yml`) publishes the `site/` folder on every push to `main`.
3. The form is at `https://gmqueens.github.io/reference-letter-form/`.

Pages on a private repository needs GitHub Pro (free for teachers via GitHub Education), or make the repository public. It contains no secrets.

With `WORKER_URL` empty the page runs in demo mode: it shows what would be created and sends nothing.

### 4. Obsidian plugin

1. In your vault, create `.obsidian/plugins/reference-letter-inbox/` and copy `manifest.json` and `main.js` into it.
2. Obsidian → Settings → Community plugins → enable **Reference Letter Inbox**.
3. In its settings, enter the Worker address and the `PLUGIN_KEY`.

It checks for new requests when Obsidian opens and every 30 minutes, or run **Import reference letter requests** from the command palette. For a request note imported before version 0.2, open it and run **Add task and calendar file for this request note**. The task list note, heading, tag and .ics folder are in the plugin's settings. Imported notes move to `Obsidian inbox/imported/` in Dropbox. Obsidian Sync carries the notes to your other devices.

## Before sending to students

Transcripts are student records. Check your university's rules on where they may be stored.
