import { afterEach, describe, expect, it, vi } from 'vitest';
import { getInitialDaemonUrl } from '../src/renderer/lib/desktop-bridge.js';

function stubBrowser(origin: string, stored: string | null = null): void {
  vi.stubGlobal('window', {
    location: { origin },
    localStorage: {
      getItem: (key: string) => (key === 'multiops.daemonUrl' ? stored : null),
    },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('initial daemon URL', () => {
  it('uses the current origin when the daemon serves the built UI on port 4210', () => {
    stubBrowser('http://127.0.0.1:4210');
    expect(getInitialDaemonUrl()).toBe('http://127.0.0.1:4210');
  });

  it('keeps pointing at the daemon when browsing through the Vite dev server', () => {
    stubBrowser('http://127.0.0.1:5173');
    expect(getInitialDaemonUrl()).toBe('http://127.0.0.1:4210');
  });

  it('prefers an explicitly stored daemon URL', () => {
    stubBrowser('http://127.0.0.1:4210', 'http://127.0.0.1:9999');
    expect(getInitialDaemonUrl()).toBe('http://127.0.0.1:9999');
  });

  it('prefers the Electron bridge default in the desktop app', () => {
    stubBrowser('file:///app/index.html');
    (window as unknown as { multiopsDesktop?: { defaultDaemonUrl: string } }).multiopsDesktop = {
      defaultDaemonUrl: 'http://127.0.0.1:4321',
    };
    expect(getInitialDaemonUrl()).toBe('http://127.0.0.1:4321');
  });
});
