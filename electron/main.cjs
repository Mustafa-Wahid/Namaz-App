/**
 * main.cjs — Electron main process for Salah Shutdown.
 *
 * Responsibilities: window lifecycle, system tray, native notifications,
 * Windows startup registration and strictly validated IPC handlers that
 * delegate every privileged action to shutdownManager.cjs.
 */
const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, shell, nativeImage, dialog } = require("electron");
const path = require("path");
const fs = require("fs");

const shutdownManager = require("./shutdownManager.cjs");

const isDev = !app.isPackaged;
const DEV_URL = process.env.ELECTRON_START_URL || "http://localhost:8080";

let mainWindow = null;
let tray = null;
let quitting = false;
let minimizeToTray = true;

/* ------------------------------------------------------------------ window */

function resolveProductionEntry() {
  const candidates = [
    path.join(__dirname, "..", ".output", "public", "index.html"),
    path.join(__dirname, "..", "dist", "client", "index.html"),
    path.join(__dirname, "..", "dist", "index.html"),
  ];
  return candidates.find((file) => fs.existsSync(file)) || null;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 380,
    minHeight: 600,
    show: false,
    backgroundColor: "#0b1512",
    title: "Salah Shutdown",
    icon: appIcon(),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  mainWindow.once("ready-to-show", () => mainWindow.show());

  if (isDev) {
    mainWindow.loadURL(DEV_URL);
  } else {
    const entry = resolveProductionEntry();
    if (entry) {
      mainWindow.loadFile(entry);
    } else {
      mainWindow.loadURL(
        "data:text/html,<h2 style='font-family:sans-serif;padding:32px'>Build output not found. Run <code>npm run build</code> first.</h2>",
      );
    }
  }

  // Never let the app navigate itself to untrusted content.
  const allowedOrigins = new Set([new URL(DEV_URL).origin]);
  mainWindow.webContents.on("will-navigate", (event, url) => {
    const isLocalFile = url.startsWith("file://");
    let origin = null;
    try {
      origin = new URL(url).origin;
    } catch {
      /* malformed URL */
    }
    if (!isLocalFile && !(isDev && origin && allowedOrigins.has(origin))) {
      event.preventDefault();
    }
  });

  // External links open in the user's browser; no new Electron windows.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });

  mainWindow.webContents.session.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === "notifications");
  });

  mainWindow.on("close", (event) => {
    if (!quitting && minimizeToTray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

/* -------------------------------------------------------------------- tray */

function appIcon() {
  const iconPath = [
    path.join(__dirname, "..", "public", "favicon.ico"),
    path.join(process.resourcesPath || "", "public", "favicon.ico"),
  ].find((file) => file && fs.existsSync(file));
  return iconPath ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
}

function buildTrayMenu() {
  const status = shutdownManager.getStatus();
  const statusLabel = status.scheduled
    ? `Scheduled: ${status.prayer} at ${status.prayerTime}`
    : status.cancelled
      ? "Shutdown status: Cancelled"
      : "Shutdown status: Not scheduled";

  return Menu.buildFromTemplate([
    { label: "Open Salah Shutdown", click: showWindow },
    {
      label: "Cancel shutdown",
      enabled: status.scheduled,
      click: async () => {
        await shutdownManager.cancelShutdown();
        mainWindow?.webContents.send("tray:cancel-shutdown");
        notify("Salah Shutdown", "Shutdown cancelled.");
      },
    },
    { label: statusLabel, enabled: false },
    { type: "separator" },
    {
      label: "Exit",
      click: () => {
        quitting = true;
        app.quit();
      },
    },
  ]);
}

function refreshTray() {
  if (!tray) return;
  const status = shutdownManager.getStatus();
  tray.setToolTip(status.scheduled ? `Salah Shutdown — ${status.prayer} shutdown scheduled` : "Salah Shutdown");
  tray.setContextMenu(buildTrayMenu());
}

function createTray() {
  try {
    tray = new Tray(appIcon());
    tray.on("double-click", showWindow);
    refreshTray();
  } catch (error) {
    console.error("[salah-shutdown] tray unavailable:", error.message);
  }
}

function showWindow() {
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/* ----------------------------------------------------------- notifications */

function notify(title, body) {
  if (!Notification.isSupported()) return false;
  try {
    new Notification({ title: String(title).slice(0, 120), body: String(body).slice(0, 300), icon: appIcon() }).show();
    return true;
  } catch (error) {
    console.error("[salah-shutdown] notification failed:", error.message);
    return false;
  }
}

/* ---------------------------------------------------------------- IPC layer */

function registerIpc() {
  ipcMain.handle("shutdown:schedule", async (event, payload) => {
    if (!isTrustedSender(event)) return { ok: false, error: "UNTRUSTED_SENDER" };
    const result = await shutdownManager.scheduleShutdown(payload || {});
    if (result.ok) {
      notify("Salah Shutdown", `${payload.prayer} — shutdown scheduled.`);
    }
    refreshTray();
    return result;
  });

  ipcMain.handle("shutdown:cancel", async (event) => {
    if (!isTrustedSender(event)) return { ok: false, error: "UNTRUSTED_SENDER" };
    const result = await shutdownManager.cancelShutdown();
    if (result.ok && result.wasScheduled) notify("Salah Shutdown", "Shutdown cancelled.");
    refreshTray();
    return result;
  });

  ipcMain.handle("shutdown:status", (event) =>
    isTrustedSender(event) ? shutdownManager.getStatus() : { scheduled: false, supported: false },
  );

  ipcMain.handle("shutdown:test", (event, payload) => {
    if (!isTrustedSender(event)) return { ok: false, error: "UNTRUSTED_SENDER" };
    const seconds = Number(payload?.seconds);
    const valid =
      Number.isInteger(seconds) &&
      seconds >= shutdownManager.MIN_DELAY_SECONDS &&
      seconds <= shutdownManager.MAX_DELAY_SECONDS;
    return { ok: valid, dryRun: true, seconds, platform: process.platform, error: valid ? null : "INVALID_DELAY" };
  });

  ipcMain.handle("app:notify", (event, payload) => {
    if (!isTrustedSender(event)) return false;
    return notify(payload?.title ?? "Salah Shutdown", payload?.body ?? "");
  });

  ipcMain.handle("app:set-startup", (event, payload) => {
    if (!isTrustedSender(event)) return false;
    const enabled = Boolean(payload?.enabled);
    if (process.platform === "win32" || process.platform === "darwin") {
      app.setLoginItemSettings({ openAtLogin: enabled, args: ["--hidden"] });
    }
    return app.getLoginItemSettings().openAtLogin;
  });

  ipcMain.handle("app:get-startup", (event) =>
    isTrustedSender(event) ? app.getLoginItemSettings().openAtLogin : false,
  );

  ipcMain.handle("app:set-minimize-to-tray", (event, payload) => {
    if (!isTrustedSender(event)) return minimizeToTray;
    minimizeToTray = Boolean(payload?.enabled);
    return minimizeToTray;
  });
}

/** Only our own window may call privileged IPC. */
function isTrustedSender(event) {
  return Boolean(mainWindow) && event.sender === mainWindow.webContents;
}

/* -------------------------------------------------------------- app startup */

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", showWindow);

  app.whenReady().then(() => {
    shutdownManager.setStatePath(app.getPath("userData"));
    shutdownManager.onChange(() => {
      refreshTray();
      mainWindow?.webContents.send("shutdown:status-changed", shutdownManager.getStatus());
    });

    registerIpc();
    createWindow();
    createTray();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin" && !minimizeToTray) app.quit();
  });

  app.on("before-quit", () => {
    quitting = true;
  });

  process.on("uncaughtException", (error) => {
    console.error("[salah-shutdown] uncaught exception:", error.message);
    if (mainWindow) {
      dialog.showErrorBox("Salah Shutdown", "An unexpected error occurred. No shutdown was scheduled.");
    }
  });
}
