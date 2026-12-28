'use strict';

const origConsoleError = console.error.bind(console);
const origConsoleLog = console.log.bind(console);

const { app, BrowserWindow, dialog, shell } = require('electron');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const START_PORT = 3000;
const MAX_PORT_ATTEMPTS = 50;
const SERVER_HOST = '127.0.0.1';
const SERVER_BIND_HOST = '0.0.0.0';
const SERVER_READY_TIMEOUT_MS = 25000;

const LOG_DIR = process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, 'PC Health Monitor')
  : path.join(os.homedir(), 'PC Health Monitor');
const LOG_FILE = path.join(LOG_DIR, 'app.log');

let mainWindow = null;
let serverStarted = false;

function toMessage(value) {
  if (value instanceof Error) return value.stack || value.message || String(value);
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value); } catch { return String(value); }
}

function logToFile(level, message) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} [${level}] ${message}\n`);
  } catch { /* logging must never crash the app */ }
}

function log(...args) {
  const message = args.map(toMessage).join(' ');
  origConsoleLog(message);
  logToFile('INFO', message);
}

function logError(...args) {
  const message = args.map(toMessage).join(' ');
  origConsoleError(message);
  logToFile('ERROR', message);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

function getStandalonePaths() {
  const candidates = [];
  if (app.isPackaged) candidates.push(path.join(process.resourcesPath, 'standalone'));
  candidates.push(
    path.join(process.resourcesPath || '', 'standalone'),
    path.join(__dirname, '..', '.next', 'standalone'),
  );

  const seen = new Set();
  for (const dir of candidates) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    const serverPath = path.join(dir, 'server.js');
    if (fs.existsSync(serverPath)) {
      const ps1Candidates = [
        path.join(process.resourcesPath || '', 'pc-scan.ps1'),
        path.join(dir, '..', 'pc-scan.ps1'),
        path.join(__dirname, '..', 'public', 'pc-scan.ps1'),
      ];
      const ps1Path = ps1Candidates.find((p) => p && fs.existsSync(p)) || '';
      return { standaloneDir: dir, serverPath, ps1Path };
    }
  }

  throw new Error(
    `Standalone server not found. Looked in:\n${candidates.join('\n')}\n\nRun "npm run electron:build" first so the standalone build is packaged.`,
  );
}

function isPortAvailable(port) {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once('error', () => resolve(false));
    tester.once('listening', () => {
      tester.close(() => resolve(true));
    });
    tester.listen(port, SERVER_HOST);
  });
}

async function findAvailablePort(startPort = START_PORT) {
  for (let offset = 0; offset < MAX_PORT_ATTEMPTS; offset += 1) {
    const port = startPort + offset;
    if (await isPortAvailable(port)) return port;
  }
  throw new Error(`No available localhost port found starting at ${startPort}`);
}

function waitForServer(url, timeoutMs = SERVER_READY_TIMEOUT_MS) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      if (Date.now() - startedAt > timeoutMs) {
        reject(new Error(`Timed out waiting for local server at ${url}`));
        return;
      }
      const req = http.get(url, (res) => {
        res.resume();
        resolve();
      });
      req.setTimeout(1500, () => {
        req.destroy();
      });
      req.on('error', () => {
        setTimeout(check, 150);
      });
    };
    check();
  });
}

function startEmbeddedNextServer(port) {
  if (serverStarted) return;
  const { standaloneDir, serverPath, ps1Path } = getStandalonePaths();

  log(`Starting embedded Next.js server on ${SERVER_HOST}:${port}`);
  log(`  standaloneDir: ${standaloneDir}`);
  log(`  serverPath: ${serverPath}`);
  log(`  ps1Path: ${ps1Path || '(none)'}`);

  if (!fs.existsSync(serverPath)) {
    throw new Error(
      `Standalone server not found at:\n${serverPath}\n\nRun "npm run build" or "npm run electron:build" first.`,
    );
  }

  const nextModulePath = path.join(standaloneDir, 'node_modules', 'next');
  if (!fs.existsSync(nextModulePath)) {
    throw new Error(
      `Bundled Next.js module not found at:\n${nextModulePath}\n\nRebuild with "npm run electron:build" so standalone/node_modules is packaged.`,
    );
  }

  process.env.PORT = String(port);
  process.env.HOSTNAME = SERVER_BIND_HOST;
  process.env.NODE_ENV = 'production';
  process.env.NEXT_TELEMETRY_DISABLED = '1';
  process.env.PC_SCAN_SCRIPT = ps1Path;
  process.env.PC_SCAN_PS1_PATH = ps1Path;

  try {
    process.chdir(standaloneDir);
    require(serverPath);
    serverStarted = true;
    log('Embedded Next.js server module loaded; waiting for it to accept connections...');
  } catch (err) {
    logError('Failed to start embedded Next.js standalone server:', err);
    throw err;
  }
}

async function createWindow() {
  const port = await findAvailablePort(START_PORT);
  const url = `http://${SERVER_HOST}:${port}`;
  log(`Resolved local URL: ${url}`);

  const origExit = process.exit;
  process.exit = (code) => {
    logError(`Embedded server called process.exit(${code}); showing startup error and quitting.`);
    dialog.showErrorBox(
      'PC Health Monitor — Startup Error',
      `The bundled server exited unexpectedly (code ${code}).\n\nDetails: ${LOG_FILE}`,
    );
    app.quit();
  };
  console.error = (...args) => logError(...args);
  console.log = (...args) => log(...args);

  try {
    startEmbeddedNextServer(port);
    await waitForServer(url);
    log(`Embedded server is ready at ${url}`);
  } catch (err) {
    logError('Startup failed while preparing/starting the embedded server:', err);
    throw err;
  } finally {
    process.exit = origExit;
    console.error = origConsoleError;
    console.log = origConsoleLog;
  }

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#060911',
    autoHideMenuBar: true,
    show: false,
    title: 'PC Health Monitor',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  log('Main window created');

  mainWindow.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    if (targetUrl.startsWith('http://') || targetUrl.startsWith('https://')) {
      void shell.openExternal(targetUrl);
    }
    return { action: 'deny' };
  });

  mainWindow.once('ready-to-show', () => {
    if (mainWindow) mainWindow.show();
    log('Window ready-to-show');
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  await mainWindow.loadURL(url);
  log(`Window loaded ${url}`);
}

app.whenReady().then(async () => {
  if (!gotLock) return;
  log(`PC Health Monitor starting (platform=${process.platform}, arch=${process.arch}, packaged=${app.isPackaged})`);
  log(`Log file: ${LOG_FILE}`);
  try {
    await createWindow();
  } catch (err) {
    const details = err instanceof Error ? err.stack || err.message : String(err);
    logError('Startup error:', details);
    dialog.showErrorBox('PC Health Monitor — Startup Error', `${details}\n\nDetails: ${LOG_FILE}`);
    app.quit();
  }
});

function stopTelemetryWorkers() {
  if (typeof globalThis.__drumTelemetryCleanup === 'function') {
    try {
      globalThis.__drumTelemetryCleanup();
    } catch {
      // Ignore cleanup errors during shutdown.
    }
  }
}

app.on('before-quit', () => {
  stopTelemetryWorkers();
});

app.on('window-all-closed', () => {
  stopTelemetryWorkers();
  if (process.platform !== 'darwin') {
    app.quit();
    process.exit(0);
  }
});
