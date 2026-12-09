import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DAEMON_URL = 'http://127.0.0.1:4210';
const DEV_RENDERER_URL = 'http://127.0.0.1:5173';

let mainWindow: BrowserWindow | null = null;
let spawnedDaemon: ChildProcess | null = null;

function resolveTargetDaemonUrl(): string {
  const configured = process.env.MULTIOPS_DAEMON_URL?.trim();
  return configured && configured.length > 0 ? configured.replace(/\/+$/, '') : DEFAULT_DAEMON_URL;
}

function isLocalDaemonUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  } catch {
    return false;
  }
}

function probeDaemonHealth(daemonUrl: string, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    let target: URL;
    try {
      target = new URL('/health', daemonUrl);
    } catch {
      resolve(false);
      return;
    }

    const req = http.get(target, { timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300);
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => {
      resolve(false);
    });
  });
}

async function waitForDaemonReady(daemonUrl: string, maxWaitMs = 5000): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (await probeDaemonHealth(daemonUrl, 600)) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

async function ensureLocalDaemonIfNeeded(daemonUrl: string): Promise<void> {
  if (process.env.MULTIOPS_AUTO_SPAWN_DAEMON === '0') {
    return;
  }
  if (!isLocalDaemonUrl(daemonUrl)) {
    return;
  }
  if (await probeDaemonHealth(daemonUrl, 800)) {
    return;
  }

  const daemonCliPath = path.resolve(__dirname, '../../../daemon/dist/cli.js');
  if (!fs.existsSync(daemonCliPath)) {
    return;
  }

  const parsed = new URL(daemonUrl);
  const host = parsed.hostname || '127.0.0.1';
  const port = parsed.port || '4210';
  const args = [daemonCliPath, 'serve', '--host', host, '--port', port];
  if (process.env.MULTIOPS_DEMO === '1') {
    args.push('--demo', '--demo-delay', process.env.MULTIOPS_DEMO_DELAY ?? '250');
  }

  const nodeBin = process.env.MULTIOPS_NODE_BIN?.trim();
  const execBin = nodeBin && nodeBin.length > 0 ? nodeBin : process.execPath;
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  if (!nodeBin) {
    childEnv.ELECTRON_RUN_AS_NODE = '1';
  }

  const child = spawn(execBin, args, {
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  child.on('exit', () => {
    if (spawnedDaemon === child) {
      spawnedDaemon = null;
    }
  });

  spawnedDaemon = child;
  await waitForDaemonReady(daemonUrl, 6000);
}

function terminateSpawnedDaemon(): void {
  const child = spawnedDaemon;
  if (!child || child.killed) {
    spawnedDaemon = null;
    return;
  }
  spawnedDaemon = null;
  try {
    child.kill('SIGTERM');
  } catch {
    // Ignore errors when daemon already exited
  }
  const forceTimer = setTimeout(() => {
    try {
      if (!child.killed) {
        child.kill('SIGKILL');
      }
    } catch {
      // Ignore force-kill failure
    }
  }, 1500);
  forceTimer.unref();
}

function registerIpcHandlers(): void {
  ipcMain.handle('clipboard:write', (_event, text: unknown) => {
    clipboard.writeText(typeof text === 'string' ? text : String(text ?? ''));
    return true;
  });

  ipcMain.handle('dialog:selectDirectory', async (_event, defaultPath: unknown) => {
    const window = mainWindow;
    const options = {
      properties: ['openDirectory', 'createDirectory'] as const,
      ...(typeof defaultPath === 'string' && defaultPath.trim().length > 0
        ? { defaultPath: defaultPath.trim() }
        : {}),
    };
    const result = window
      ? await dialog.showOpenDialog(window, { ...options, properties: [...options.properties] })
      : await dialog.showOpenDialog({ ...options, properties: [...options.properties] });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });

  ipcMain.handle('shell:openPath', async (_event, targetPath: unknown) => {
    if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
      return 'Target path must be a non-empty string';
    }
    return shell.openPath(targetPath);
  });
}

async function createMainWindow(daemonUrl: string): Promise<BrowserWindow> {
  const preloadPath = path.join(__dirname, '../preload/index.js');
  const rendererHtmlPath = path.resolve(__dirname, '../../renderer/index.html');

  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#ffffff',
    title: 'MultiOps — Ascend NPU Operator Workbench',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      additionalArguments: [`--multiops-daemon-url=${daemonUrl}`],
    },
  });

  win.once('ready-to-show', () => {
    win.show();
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL?.trim();
  const useDevServer =
    Boolean(devUrl) ||
    (!app.isPackaged && (process.env.MULTIOPS_DEV === '1' || !fs.existsSync(rendererHtmlPath)));

  if (useDevServer) {
    await win.loadURL(devUrl && devUrl.length > 0 ? devUrl : DEV_RENDERER_URL);
  } else {
    await win.loadFile(rendererHtmlPath);
  }

  return win;
}

void app.whenReady().then(async () => {
  const daemonUrl = resolveTargetDaemonUrl();
  registerIpcHandlers();
  await ensureLocalDaemonIfNeeded(daemonUrl);
  mainWindow = await createMainWindow(daemonUrl);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createMainWindow(daemonUrl).then((win) => {
        mainWindow = win;
      });
    }
  });
});

app.on('before-quit', () => {
  terminateSpawnedDaemon();
});

app.on('window-all-closed', () => {
  terminateSpawnedDaemon();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
