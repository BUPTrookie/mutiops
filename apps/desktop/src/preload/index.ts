import { contextBridge, ipcRenderer } from 'electron';

export interface MultiOpsDesktopBridge {
  readonly isElectron: boolean;
  readonly defaultDaemonUrl: string;
  copyText(text: string): Promise<boolean>;
  openPath(targetPath: string): Promise<string>;
  selectDirectory(defaultPath?: string): Promise<string | null>;
}

function resolveDefaultDaemonUrl(): string {
  const argPrefix = '--multiops-daemon-url=';
  for (const arg of process.argv) {
    if (arg.startsWith(argPrefix)) {
      const value = arg.slice(argPrefix.length).trim();
      if (value.length > 0) {
        return value;
      }
    }
  }
  const envUrl = process.env.MULTIOPS_DAEMON_URL?.trim();
  return envUrl && envUrl.length > 0 ? envUrl : 'http://127.0.0.1:4210';
}

const bridge: MultiOpsDesktopBridge = {
  isElectron: true,
  defaultDaemonUrl: resolveDefaultDaemonUrl(),
  async copyText(text: string): Promise<boolean> {
    return (await ipcRenderer.invoke('clipboard:write', text)) as boolean;
  },
  async openPath(targetPath: string): Promise<string> {
    return (await ipcRenderer.invoke('shell:openPath', targetPath)) as string;
  },
  async selectDirectory(defaultPath?: string): Promise<string | null> {
    return (await ipcRenderer.invoke(
      'dialog:selectDirectory',
      defaultPath,
    )) as string | null;
  },
};

contextBridge.exposeInMainWorld('multiopsDesktop', bridge);
