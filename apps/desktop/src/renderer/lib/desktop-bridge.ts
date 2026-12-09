export interface MultiOpsDesktopBridge {
  readonly isElectron: boolean;
  readonly defaultDaemonUrl: string;
  copyText(text: string): Promise<boolean>;
  openPath(targetPath: string): Promise<string>;
  selectDirectory?(defaultPath?: string): Promise<string | null>;
}

declare global {
  interface Window {
    multiopsDesktop?: MultiOpsDesktopBridge;
  }
}

export function isElectronEnv(): boolean {
  return Boolean(window.multiopsDesktop?.isElectron);
}

export function getInitialDaemonUrl(): string {
  const stored = window.localStorage.getItem('multiops.daemonUrl');
  if (stored && stored.trim().length > 0) {
    return stored.trim();
  }
  if (window.multiopsDesktop?.defaultDaemonUrl) {
    return window.multiopsDesktop.defaultDaemonUrl;
  }
  // The daemon serves the built renderer itself outside Vite's dev port.
  const origin = window.location?.origin;
  if (origin) {
    try {
      const parsed = new URL(origin);
      if (
        (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
        parsed.port !== '5173'
      ) {
        return origin;
      }
    } catch {
      // Fall through to the standard daemon port.
    }
  }
  return 'http://127.0.0.1:4210';
}

export async function copyToClipboard(text: string): Promise<boolean> {
  if (window.multiopsDesktop) {
    return window.multiopsDesktop.copyText(text);
  }
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    await navigator.clipboard.writeText(text);
    return true;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  const ok = document.execCommand('copy');
  document.body.removeChild(textarea);
  return ok;
}

export async function selectDirectoryWithBridge(
  defaultPath?: string,
): Promise<string | null | undefined> {
  const bridge = window.multiopsDesktop;
  if (!bridge?.selectDirectory) {
    return undefined;
  }
  return bridge.selectDirectory(defaultPath);
}

export async function openLocalPath(targetPath: string): Promise<string> {
  if (window.multiopsDesktop) {
    return window.multiopsDesktop.openPath(targetPath);
  }
  return 'Browser preview mode cannot open local file explorer directly.';
}
