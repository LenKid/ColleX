const { app, BrowserWindow, session, shell, ipcMain, dialog, Menu } = require("electron");

// Disable WebAuthn / Passkeys / Windows Hello prompts
app.commandLine.appendSwitch("disable-features", "WebAuthentication");
const net = require("net");
const path = require("path");
const { autoUpdater } = require("electron-updater");
const { loadCredentials, readRawCredentials, saveCredentials, clearCredentials } = require("./src/credentials");
const { tryExtractChromeCookies } = require("./src/browser-cookies");
const { fetchUserInfo, resolveBookmarksQueryId, FALLBACK_BEARER, BOOKMARKS_QUERY_ID_CANDIDATES } = require("./src/twitter");
const {
  GRAPHQL_URL_PATTERNS,
  parseGraphQlRequestUrl,
  isXHost,
  extractTokensFromHeaders,
  mergeCapturedTokens,
  isBookmarksOperation,
  isDeleteBookmarkOperation,
} = require("./src/auth-capture");

const isDev = !app.isPackaged;
const DATA_DIR = isDev ? __dirname : app.getPath("userData");

// In dev, isolate Chromium's profile (cookies, localStorage, IndexedDB) from the
// packaged app's profile so a leftover lock/corrupt DB from the installed
// version can't break the dev session (sqlite_open returned null errors).
if (isDev) {
  app.setPath("userData", path.join(app.getPath("appData"), "ColleX-dev"));
}

let mainWindow = null;
let loginWindow = null;
let serverPort = null;
let loginInterceptorGeneration = 0;

// --- Port discovery ---

function findFreePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// --- Window management ---

function openMainWindow(port) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.focus();
    return;
  }
  const isWin = process.platform === "win32";
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 800,
    minHeight: 600,
    titleBarStyle: isWin ? "default" : "hiddenInset",
    icon: path.join(__dirname, "assets/AppIcon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      autoplayPolicy: "no-user-gesture-required",
    },
  });

  // External links → system browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });

  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith(`http://localhost:${port}`)) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  mainWindow.loadURL(`http://localhost:${port}`);
  mainWindow.on("closed", () => { mainWindow = null; });
}

async function readSessionAuthCookies(ses) {
  const pick = async (name) => {
    try {
      const all = await ses.cookies.get({ name });
      const match = all.find((c) =>
        c.domain && isXHost(c.domain.replace(/^\./, "")) && c.value
      ) || all.find((c) => c.domain && (c.domain.endsWith("x.com") || c.domain.endsWith("twitter.com")) && c.value);
      return match?.value || "";
    } catch {
      return "";
    }
  };
  const [authToken, ct0] = await Promise.all([pick("auth_token"), pick("ct0")]);
  return { authToken, ct0 };
}

function sendLoginStatus(win, message, type = "info") {
  try {
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send("auth-status", { message, type });
    }
  } catch {}
}

function openLoginWindow(port, autoLogin = false) {
  const ses = session.defaultSession;
  const gen = ++loginInterceptorGeneration;

  // If a previous login window is still open (e.g. from re-login), close it cleanly
  // without triggering its "Connection cancelled" flow (handled via generation).
  if (loginWindow && !loginWindow.isDestroyed()) {
    try { loginWindow.destroy(); } catch {}
  }

  const win = new BrowserWindow({
    width: 1000,
    height: 720,
    title: "Connect Your X Account",
    icon: path.join(__dirname, "assets/AppIcon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  loginWindow = win;

  win.webContents.session.setDevicePermissionHandler(() => false);
  win.webContents.session.setPermissionRequestHandler((webContents, permission, callback) => {
    if (permission === "media" || permission === "notifications" || permission === "clipboard-read") {
      callback(true);
    } else {
      callback(false);
    }
  });

  let loginCompleted = false;
  let windowClosed = false;
  let finishPromise = null;
  let capturedTokens = { bearerToken: "", ct0: "", authToken: "" };
  let browserBookmarksQueryId = "";
  let navTimer = null;
  let cookieFallbackTimer = null;
  let closeTimer = null;

  const isCurrent = () => !windowClosed && loginInterceptorGeneration === gen;

  async function mergeWithSessionCookies(partial) {
    const fromSession = await readSessionAuthCookies(ses);
    const merged = mergeCapturedTokens(capturedTokens, mergeCapturedTokens(partial, fromSession));
    // Prefer non-empty captured bearer, then session/header, never empty
    if (!merged.bearerToken && merged.ct0 && merged.authToken) {
      merged.bearerToken = FALLBACK_BEARER;
    }
    capturedTokens = merged;
    return merged;
  }

  async function tryFinishLogin() {
    if (!isCurrent() || loginCompleted) return;
    if (finishPromise) return finishPromise;

    finishPromise = (async () => {
      try {
        const tokens = await mergeWithSessionCookies({});
        if (!tokens.ct0 || !tokens.authToken) return; // not logged in yet

        sendLoginStatus(win, "Signed in to X — verifying bookmark access…");

        const base = {
          ...readRawCredentials(DATA_DIR),
          bearerToken: tokens.bearerToken || FALLBACK_BEARER,
          ct0: tokens.ct0,
          authToken: tokens.authToken,
          capturedAt: new Date().toISOString(),
        };

        // Resolve a verified Bookmarks queryId. Never store another operation's
        // queryId (that causes 404 {"message":"Query not found"} on /Bookmarks).
        let verifiedQueryId = null;
        try {
          verifiedQueryId = await resolveBookmarksQueryId(base, DATA_DIR, {
            preferredQueryId: browserBookmarksQueryId || null,
            allowDiscovery: false,
            timeoutMs: 8000,
          });
        } catch (err) {
          console.warn("[login] Bookmarks queryId verification warning:", err.message);
        }

        const fallbackQueryId =
          browserBookmarksQueryId ||
          base.queryIds?.Bookmarks ||
          base.queryId ||
          BOOKMARKS_QUERY_ID_CANDIDATES[0];
        const queryId = verifiedQueryId || fallbackQueryId;

        const userInfo = await Promise.race([
          fetchUserInfo(base).catch(() => ({})),
          new Promise((resolve) => setTimeout(() => resolve({}), 8000)),
        ]);

        const finalCreds = {
          ...base,
          ...readRawCredentials(DATA_DIR),
          bearerToken: base.bearerToken,
          ct0: base.ct0,
          authToken: base.authToken,
          queryId,
          queryIds: { ...(base.queryIds || {}), ...(readRawCredentials(DATA_DIR).queryIds || {}), Bookmarks: queryId },
          ...(userInfo.userHandle ? userInfo : {}),
        };
        saveCredentials(DATA_DIR, finalCreds);

        loginCompleted = true;
        if (navTimer) { clearTimeout(navTimer); navTimer = null; }
        if (cookieFallbackTimer) { clearTimeout(cookieFallbackTimer); cookieFallbackTimer = null; }

        if (userInfo.userHandle) console.log("✓ Logged in as @" + userInfo.userHandle);
        console.log("✓ Credentials captured and saved, Bookmarks queryId:", queryId);
        sendLoginStatus(win, "Connected! Opening your library…", "success");

        // Open the main window before closing the login window so the app never
        // hits window-all-closed (which quits on Windows/Linux).
        openMainWindow(port);

        closeTimer = setTimeout(() => {
          if (!windowClosed && win && !win.isDestroyed()) {
            win.close();
          }
        }, 600);
      } catch (err) {
        console.error("[login] Error finishing login:", err?.message || err);
        sendLoginStatus(
          win,
          "Couldn't finish connecting automatically. You are still signed in on X — click Retry or refresh.",
          "error"
        );
      } finally {
        finishPromise = null;
      }
    })();

    return finishPromise;
  }

  function scheduleCookieFallbackCapture(delayMs = 6000) {
    if (!isCurrent() || loginCompleted) return;
    if (cookieFallbackTimer) return;
    cookieFallbackTimer = setTimeout(() => {
      cookieFallbackTimer = null;
      if (!isCurrent() || loginCompleted || finishPromise) return;
      // Complete from session cookies + verified Bookmarks queryId even if the
      // page never called GraphQL or never called Bookmarks.
      mergeWithSessionCookies({}).then((tokens) => {
        if (tokens.ct0 && tokens.authToken) tryFinishLogin();
      }).catch(() => {});
    }, delayMs);
  }

  // Intercept all X GraphQL traffic (both x.com/i/api/graphql and api.x.com/graphql,
  // legacy and Relay operation names). Never block or delay X's own requests.
  try { ses.webRequest.onBeforeSendHeaders(null); } catch {}
  ses.webRequest.onBeforeSendHeaders(
    { urls: GRAPHQL_URL_PATTERNS },
    (details, callback) => {
      // Always pass through immediately
      callback({ requestHeaders: details.requestHeaders });

      if (!isCurrent()) return;
      // CORS preflight OPTIONS requests never carry Authorization or Cookie
      // headers (verified on Electron 31) — skip them and wait for the real GET/POST.
      if (details.method === "OPTIONS") return;

      try {
        const parsed = parseGraphQlRequestUrl(details.url);
        if (!parsed) return;
        const { queryId, operation } = parsed;

        if (isDeleteBookmarkOperation(operation)) {
          const existing = readRawCredentials(DATA_DIR);
          saveCredentials(DATA_DIR, {
            ...existing,
            deleteBookmarkQueryId: queryId,
            deleteBookmarkOperation: operation,
            queryIds: { ...(existing.queryIds || {}), [operation]: queryId },
          });
        }

        if (isBookmarksOperation(operation)) {
          browserBookmarksQueryId = queryId;
        }

        if (loginCompleted) return;

        const headerTokens = extractTokensFromHeaders(details.requestHeaders);
        capturedTokens = mergeCapturedTokens(capturedTokens, headerTokens);

        if (capturedTokens.bearerToken && capturedTokens.ct0 && capturedTokens.authToken) {
          tryFinishLogin();
        } else if (capturedTokens.ct0 || headerTokens.bearerToken) {
          // Cookie header may be omitted by Chromium in webRequest — read from jar
          mergeWithSessionCookies(headerTokens).then((tokens) => {
            if (tokens.ct0 && tokens.authToken) tryFinishLogin();
          }).catch(() => {});
        }
      } catch (err) {
        console.warn("[login] Header capture handler error:", err?.message || err);
      }
    }
  );

  const onCookieChanged = (_event, cookie) => {
    if (!isCurrent() || loginCompleted) return;
    if (!cookie || cookie.removed || cookie.name !== "auth_token") return;
    if (!cookie.domain || (!cookie.domain.includes("x.com") && !cookie.domain.includes("twitter.com"))) return;

    // Session is now authenticated. Navigate to a page that triggers X's app shell
    // and GraphQL calls, and also arm a cookie-based fallback so login can't hang.
    scheduleCookieFallbackCapture(7000);
    if (navTimer) clearTimeout(navTimer);
    navTimer = setTimeout(() => {
      navTimer = null;
      if (!isCurrent() || loginCompleted) return;
      try {
        const current = win.webContents.getURL() || "";
        if (current.startsWith("file://") || /\/i\/flow\//.test(current)) {
          win.loadURL("https://x.com/i/bookmarks");
        }
      } catch {}
    }, 1500);
  };
  ses.cookies.on("changed", onCookieChanged);

  // If user is already signed into X in this session and lands on any X page
  // (home, /saved, /i/history, /i/bookmarks), ensure capture completes.
  const onDidNavigate = () => {
    if (!isCurrent() || loginCompleted) return;
    readSessionAuthCookies(ses).then((cookies) => {
      if (cookies.authToken && isCurrent() && !loginCompleted) {
        scheduleCookieFallbackCapture(6000);
      }
    }).catch(() => {});
  };
  win.webContents.on("did-navigate", onDidNavigate);
  win.webContents.on("did-navigate-in-page", onDidNavigate);

  win.on("closed", () => {
    windowClosed = true;
    if (navTimer) clearTimeout(navTimer);
    if (cookieFallbackTimer) clearTimeout(cookieFallbackTimer);
    if (closeTimer) clearTimeout(closeTimer);
    try { ses.cookies.removeListener("changed", onCookieChanged); } catch {}
    try { win.webContents.removeListener("did-navigate", onDidNavigate); } catch {}
    try { win.webContents.removeListener("did-navigate-in-page", onDidNavigate); } catch {}

    if (loginInterceptorGeneration === gen) {
      try { ses.webRequest.onBeforeSendHeaders(null); } catch {}
      if (loginWindow === win) loginWindow = null;
    }

    // If closed before capture and no main window, quit
    if (!mainWindow && !loginCompleted && loginInterceptorGeneration === gen) {
      dialog.showErrorBox(
        "Connection cancelled",
        "You closed the login window before connecting. Reopen the app to try again."
      );
      app.quit();
    }
  });

  if (autoLogin) {
    // Cookies were pre-injected into the session; going straight to bookmarks
    // triggers GraphQL requests that the interceptor above captures.
    scheduleCookieFallbackCapture(8000);
    win.loadURL("https://x.com/i/bookmarks");
  } else {
    // If session already has auth_token (e.g. cookies persisted in dev profile),
    // skip straight to capturing instead of asking the user to log in again.
    readSessionAuthCookies(ses).then((cookies) => {
      if (!isCurrent()) return;
      if (cookies.authToken) {
        scheduleCookieFallbackCapture(6000);
        win.loadURL("https://x.com/i/bookmarks");
      } else {
        win.loadFile(path.join(__dirname, "login.html"));
      }
    }).catch(() => {
      if (isCurrent()) win.loadFile(path.join(__dirname, "login.html"));
    });
  }
}

async function injectChromeCookies({ ct0, authToken }) {
  const ses = session.defaultSession;
  await ses.cookies.set({
    url: "https://x.com/",
    name: "ct0",
    value: ct0,
    domain: ".x.com",
    path: "/",
    secure: true,
    sameSite: "lax",
  });
  await ses.cookies.set({
    url: "https://x.com/",
    name: "auth_token",
    value: authToken,
    domain: ".x.com",
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "lax",
  });
}

// Show a native dialog offering to reuse the user's Chrome session.
// Returns true if the user accepted, false if they want manual login.
function promptUseChromeSession() {
  const choice = dialog.showMessageBoxSync(null, {
    type: "question",
    title: "Chrome session detected",
    message: "We found an active X session in Chrome",
    detail:
      "Would you like to sign in automatically using your Chrome session? " +
      "Otherwise you can sign in manually in the next window.",
    buttons: ["Use Chrome session", "Sign in manually"],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });
  return choice === 0;
}

// Start the correct window flow when no credentials are stored:
// offer the Chrome session shortcut if one exists, otherwise open the
// manual login window.
async function beginAuthFlow() {
  const chromeCookies = tryExtractChromeCookies();
  if (chromeCookies && promptUseChromeSession()) {
    await injectChromeCookies(chromeCookies);
    openLoginWindow(serverPort, /*autoLogin=*/ true);
  } else {
    openLoginWindow(serverPort);
  }
}

// --- IPC handlers ---

ipcMain.handle("re-login", async () => {
  clearCredentials(DATA_DIR);
  try {
    await session.defaultSession.clearStorageData({
      storages: ["cookies", "localstorage", "indexdb", "websql", "cache"],
    });
  } catch (err) {
    console.error("Failed to clear session storage during re-login:", err);
  }
  // Open the login window before closing mainWindow so window-all-closed never
  // fires mid-transition on Windows/Linux.
  await beginAuthFlow();
  if (mainWindow) { mainWindow.close(); mainWindow = null; }
});

ipcMain.handle("app-version", () => app.getVersion());

ipcMain.handle("check-for-updates", () => {
  checkForUpdatesManually();
});

// Open URL in the user's default browser. Routed through IPC because
// `shell` is not available in sandboxed preload (Electron 20+ default).
ipcMain.handle("open-external", (_event, url) => {
  if (typeof url !== "string") return;
  if (!/^https?:\/\//i.test(url)) return;
  return shell.openExternal(url);
});

// Pop up the native macOS share sheet (AirDrop, Messages, Mail, Notes, etc.)
// anchored to the mouse position. macOS-only; returns false on other platforms
// so the renderer can fall back to clipboard copy.
ipcMain.handle("share-url", (event, { url, title, text }) => {
  if (process.platform !== "darwin") return false;

  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return false;

  const sharingItem = { urls: [url] };
  // Bundle title + text as a single text payload so Messages/Notes include it
  const combined = [title, text].filter(Boolean).join("\n").trim();
  if (combined) sharingItem.texts = [combined];

  const menu = Menu.buildFromTemplate([
    { label: "Share…", role: "shareMenu", sharingItem },
  ]);
  menu.popup({ window: win });
  return true;
});

// --- Auto-update ---

function setupAutoUpdater() {
  if (isDev) {
    console.log("[updater] Skipped in development mode");
    return;
  }

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on("error", (err) => {
    console.error("[updater] error:", err?.message || err);
  });

  autoUpdater.on("checking-for-update", () => {
    console.log("[updater] Checking for updates...");
  });

  autoUpdater.on("update-available", (info) => {
    console.log("[updater] update available:", info.version);
    dialog.showMessageBox({
      type: "info",
      title: "Update Available",
      message: `A new version ${info.version} is available!`,
      detail: "The update will be downloaded in the background. You'll be notified when it's ready to install.",
      buttons: ["OK"],
    });
  });

  autoUpdater.on("update-not-available", (info) => {
    console.log("[updater] up to date:", info.version);
  });

  autoUpdater.on("download-progress", (progress) => {
    console.log(`[updater] Download progress: ${Math.round(progress.percent)}%`);
  });

  autoUpdater.on("update-downloaded", (info) => {
    console.log("[updater] downloaded:", info.version);
    const response = dialog.showMessageBoxSync({
      type: "info",
      title: "Update Ready",
      message: `Version ${info.version} has been downloaded.`,
      detail: "The update will be installed when you quit the app. Would you like to restart now?",
      buttons: ["Restart Now", "Later"],
      defaultId: 0,
      cancelId: 1,
    });

    if (response === 0) {
      autoUpdater.quitAndInstall(false, true);
    }
  });

  // Check for updates on startup
  setTimeout(() => {
    autoUpdater.checkForUpdates().catch((err) => {
      console.error("[updater] Failed to check for updates:", err);
    });
  }, 3000);
}

// Show custom About dialog
function showAboutDialog() {
  const version = app.getVersion();

  dialog.showMessageBox({
    type: "info",
    title: `About ${app.name}`,
    message: `${app.name}`,
    detail: `Version ${version}\n\nBrowse your X bookmarks in a beautiful visual desktop library.\n\n© 2026 Hasan Aydın`,
    buttons: ["OK"],
    icon: path.join(__dirname, "assets/AppIcon.png"),
  });
}

// Manual update check
function checkForUpdatesManually() {
  if (isDev) {
    dialog.showMessageBox({
      type: "info",
      title: "Development Mode",
      message: "Auto-update is disabled in development mode.",
      buttons: ["OK"],
    });
    return;
  }

  autoUpdater.checkForUpdates().then((result) => {
    if (!result || !result.updateInfo) {
      dialog.showMessageBox({
        type: "info",
        title: "No Updates",
        message: "You're already running the latest version!",
        buttons: ["OK"],
      });
    }
  }).catch((err) => {
    dialog.showErrorBox("Update Check Failed", `Could not check for updates: ${err?.message || err}`);
  });
}

// --- Menu setup ---

function createAppMenu() {
  const isMac = process.platform === "darwin";

  const template = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        {
          label: `About ${app.name}`,
          click: () => showAboutDialog(),
        },
        { type: "separator" },
        {
          label: "Check for Updates...",
          click: () => checkForUpdatesManually(),
        },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    }] : []),
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        ...(isMac ? [
          { role: "pasteAndMatchStyle" },
          { role: "delete" },
          { role: "selectAll" },
        ] : [
          { role: "delete" },
          { type: "separator" },
          { role: "selectAll" },
        ]),
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Window",
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        ...(isMac ? [
          { type: "separator" },
          { role: "front" },
          { type: "separator" },
          { role: "window" },
        ] : [
          { role: "close" },
        ]),
      ],
    },
    ...(!isMac ? [{
      label: "Help",
      submenu: [
        {
          label: `About ${app.name}`,
          click: () => showAboutDialog(),
        },
        { type: "separator" },
        {
          label: "Check for Updates...",
          click: () => checkForUpdatesManually(),
        },
      ],
    }] : []),
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

// --- App startup ---

app.whenReady().then(async () => {
  // Align Node's proxy usage with the OS/Chromium proxy before any outbound calls.
  await require("./src/proxy").disableUnreachableLoopbackProxy();

  serverPort = await findFreePort();

  // Start HTTP server (OG proxy, video proxy, static files, /sync SSE)
  const { createServer } = require("./server");
  createServer(serverPort, DATA_DIR);

  // Setup application menu
  createAppMenu();

  const creds = loadCredentials(DATA_DIR);
  if (creds) {
    openMainWindow(serverPort);
  } else {
    await beginAuthFlow();
  }

  setupAutoUpdater();
});

app.on("window-all-closed", () => {
  // On macOS, keep app running unless explicitly quit
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", async () => {
  if (!mainWindow && !loginWindow && serverPort) {
    const creds = loadCredentials(DATA_DIR);
    if (creds) openMainWindow(serverPort);
    else await beginAuthFlow();
  }
});
