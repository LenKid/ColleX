# AGENTS.md — ColleX

## What this is

Electron desktop app that turns X (Twitter) bookmarks into a visual local library. No bundler, no TypeScript, no tests, no CI. Plain JS with Electron.

## Quick start

```bash
npm install
npm start          # launches Electron
```

## Key commands

| Command | What it does |
|---|---|
| `npm start` | Run app in Electron (dev mode) |
| `npm run start:server` | Standalone Node.js server on port 3000 |
| `npm run build` | Build macOS DMG (electron-builder) |
| `npm run build:win` | Build Windows installer |
| `npm run pack` | Package to `dist/` directory (no installer) |
| `npm test` | Run offline unit/integration tests (`test/run-tests.js`) — no network or credentials needed |

There are no lint, typecheck, or format commands.

## Architecture

**Two processes, one HTTP server:**

- **Main process** (`main.js`): Electron windows, auth flow, auto-update, IPC handlers
- **Renderer** (`app.js` + `src/renderer/*.js`): Browser UI, loaded via `index.html`
- **HTTP server** (`server.js`): Static files, video/image proxy, OG fetch, sync SSE endpoint, bookmark remove

**Module systems differ:**
- `main.js`, `server.js`, `src/` main-process files → **CommonJS** (`require`/`module.exports`)
- Outbound Node `https` calls (in `src/twitter.js` and `server.js`) go through `src/proxy.js` (`withProxyOptions`) when `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`/`COLLEX_PROXY` are set (`NO_PROXY` honored; `HttpsProxyAgent` via HTTP CONNECT). Chromium login window uses OS proxy settings.
- `app.js`, `src/renderer/*.js` → **ES modules** (`import`/`export`), loaded via `<script type="module">`

**No bundler.** Renderer dependencies (`plyr`, `motion`, `jszip`) are loaded from `node_modules/` via `<script>` tags in `index.html`.

## Data storage

All data lives in `~/Library/Application Support/ColleX/`:
- `credentials.json` — X auth tokens (bearer, ct0, auth_token, queryId). Never commit.
- `bookmarks-data.json` — user's bookmark library
- `video-cache/` — LRU video cache (500MB cap)

In dev mode (`isDev`), `DATA_DIR` falls back to `__dirname` (project root), so `credentials.json` and `bookmarks-data.json` appear in the repo root. `.gitignore` covers these.

## Auth flow

The app intercepts X GraphQL API requests in Electron's session to capture auth credentials:
1. Opens `login.html` → user navigates to X login
2. `onBeforeSendHeaders` interceptor captures `Bearer`, `ct0`, `auth_token`, and `queryId` from the first `Bookmarks` GraphQL request
3. Optionally auto-logins via Chrome cookies (macOS only, `src/browser-cookies.js`)
4. Credentials saved to `credentials.json`

**Query IDs are dynamic** — not hardcoded. The app captures them at runtime. Exception: `DeleteBookmark` queryId is also captured separately.

## Quirks worth knowing

- **CHROME_MAJOR** in `src/twitter.js:15` is hardcoded to `146`. Bump periodically to match current stable Chrome.
- **Sync is rate-limited** to once per hour. Server enforces this; client shows countdown.
- **CSP in `index.html`**: `script-src 'self'` — no inline scripts. If you add new scripts, they must be separate files.
- **Video proxy** (`/proxy-video`): Supports Range requests, streams + caches to disk, LRU eviction at 500MB.
- **Image proxy** (`/proxy-image`): Required because CSP blocks direct fetch to `pbs.twimg.com`.
- **No hot reload** in Electron dev — restart `npm start` after main process changes. Renderer changes need a browser reload (View > Reload in the app menu).
- `bookmarks-data.json` format: `{ bookmarks: [...], folders: [...] }` or plain array (legacy).
- `preload.js` exposes `electronAPI` to renderer via `contextBridge`. This is the only bridge between main and renderer.

## File map

| Path | Role |
|---|---|
| `main.js` | Electron main process entry |
| `app.js` | Renderer entry (ES module) |
| `server.js` | HTTP server (proxy, static, sync, remove) |
| `preload.js` | Context bridge (electronAPI) |
| `index.html` | Main window HTML |
| `login.html` | X login flow page |
| `style.css` | All styles |
| `src/twitter.js` | X GraphQL API calls (sync, remove, thread fetch), verified Bookmarks/delete queryId resolution, `viewerQuery` user info |
| `src/auth-capture.js` | Pure helpers for X GraphQL URL/header token capture and x-web ESM chunk queryId extraction |
| `src/proxy.js` | HTTP/HTTPS proxy agent resolution (`HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`/`COLLEX_PROXY` + `NO_PROXY`) |
| `test/*.test.js` | Offline test suites run by `npm test` (async `await` required) |
| `src/credentials.js` | Load/save/clear credentials.json |
| `src/browser-cookies.js` | Chrome cookie extraction (macOS only) |
| `src/renderer/state.js` | Shared renderer state + localStorage persistence |
| `src/renderer/grid.js` | Grid rendering (masonry/card/list) |
| `src/renderer/controls.js` | UI controls (search, filters, sort, export, theme) |
| `src/renderer/lightbox.js` | Media lightbox overlay |
| `src/renderer/sync.js` | SSE-based bookmark sync (Electron only) |
| `src/renderer/downloads.js` | Bulk media download + ZIP |
| `src/renderer/card.js` | Bookmark card component |
| `src/renderer/media.js` | Media rendering helpers |
| `src/renderer/select.js` | Bulk selection logic |
| `src/renderer/video-queue.js` | Video prefetch queue |
| `src/renderer/helpers.js` | Shared utilities |
| `build/entitlements.mac.plist` | macOS notarization entitlements |
| `assets/` | App icons and preview images |
