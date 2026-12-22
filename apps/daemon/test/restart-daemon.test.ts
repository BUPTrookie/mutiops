import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PORT,
  ensureServePort,
  extractDaemonServeArgs,
  extractIndexAsset,
  findServePort,
  isMultiOpsCliToken,
  parseRestartArgs,
} from '../../../scripts/restart-daemon.mjs';

describe('restart-daemon: command line detection', () => {
  it('extracts serve args from Windows and POSIX daemon command lines', () => {
    expect(
      extractDaemonServeArgs(
        '"C:\\Program Files\\nodejs\\node.exe" apps/daemon/dist/cli.js serve --port 4210',
      ),
    ).toEqual(['serve', '--port', '4210']);

    expect(
      extractDaemonServeArgs(
        'C:\\Program Files\\nodejs\\node.exe apps\\daemon\\dist\\cli.js serve --port 4210',
      ),
    ).toEqual(['serve', '--port', '4210']);

    expect(
      extractDaemonServeArgs('/usr/bin/node /home/dev/multi_ops/apps/daemon/dist/cli.js serve --port 4210'),
    ).toEqual(['serve', '--port', '4210']);
  });

  it('keeps demo and ssh-cann launch flags verbatim', () => {
    expect(
      extractDaemonServeArgs(
        '"C:\\Program Files\\nodejs\\node.exe" "D:\\sample repo\\apps\\daemon\\dist\\cli.js" serve --demo --toolchain mock --port 4210',
      ),
    ).toEqual(['serve', '--demo', '--toolchain', 'mock', '--port', '4210']);

    expect(
      extractDaemonServeArgs(
        '/opt/my app/node "/work/my repo/apps/daemon/dist/cli.js" serve --toolchain ssh-cann --npu-devices 4 --port 4210',
      ),
    ).toEqual(['serve', '--toolchain', 'ssh-cann', '--npu-devices', '4', '--port', '4210']);
  });

  it('recognizes cli.js tokens across separators and casing only on exact path boundaries', () => {
    expect(isMultiOpsCliToken('apps/daemon/dist/cli.js')).toBe(true);
    expect(isMultiOpsCliToken('apps\\daemon\\dist\\cli.js')).toBe(true);
    expect(isMultiOpsCliToken('D:/repo/MultiOps/APPS/DAEMON/DIST/CLI.JS')).toBe(true);
    expect(isMultiOpsCliToken('apps/daemon/dist/cli.js.bak')).toBe(false);
    expect(isMultiOpsCliToken('notapps/daemon/dist/cli.js')).toBe(false);
  });

  it('rejects unrelated processes such as vite or other node servers', () => {
    expect(
      extractDaemonServeArgs('node D:\\repo\\node_modules\\vite\\bin\\vite.js --port 4210'),
    ).toBeNull();
    expect(extractDaemonServeArgs('node server.js --port 4210')).toBeNull();
    expect(extractDaemonServeArgs('/usr/bin/python3 -m http.server 4210')).toBeNull();
    expect(extractDaemonServeArgs('')).toBeNull();
    expect(extractDaemonServeArgs(undefined)).toBeNull();
  });

  it('treats MultiOps CLI invocations without the serve subcommand as non-daemon', () => {
    expect(extractDaemonServeArgs('node apps/daemon/dist/cli.js team roster --json')).toBeNull();
    expect(extractDaemonServeArgs('node apps/daemon/dist/cli.js --help')).toBeNull();
  });
});

describe('restart-daemon: port normalization', () => {
  it('appends --port when the inherited args omit it', () => {
    expect(ensureServePort(['serve'], 4210)).toEqual(['serve', '--port', '4210']);
    expect(ensureServePort(['serve', '--demo', '--toolchain', 'mock'], 4210)).toEqual([
      'serve',
      '--demo',
      '--toolchain',
      'mock',
      '--port',
      '4210',
    ]);
  });

  it('keeps the target port when already present and rewrites stale values', () => {
    const inherited = ['serve', '--demo', '--toolchain', 'mock', '--port', '4210'];
    expect(ensureServePort(inherited, 4210)).toEqual(inherited);
    expect(ensureServePort(inherited, 4300)).toEqual([
      'serve',
      '--demo',
      '--toolchain',
      'mock',
      '--port',
      '4300',
    ]);
    expect(ensureServePort(['serve', '--port=4210'], 4210)).toEqual(['serve', '--port=4210']);
    expect(ensureServePort(['serve', '--port=4210'], 4300)).toEqual(['serve', '--port=4300']);
  });

  it('reads the effective port and parses script arguments', () => {
    expect(DEFAULT_PORT).toBe(4210);
    expect(findServePort(['serve', '--toolchain', 'ssh-cann', '--npu-devices', '4'])).toBeNull();
    expect(findServePort(['serve', '--toolchain', 'ssh-cann', '--npu-devices', '4', '--port', '4210'])).toBe(4210);
    expect(findServePort(['serve', '--port=4222'])).toBe(4222);

    expect(parseRestartArgs([])).toEqual({ port: 4210, explicitArgs: null });
    expect(parseRestartArgs(['--port', '4211', '--', 'serve', '--demo', '--port', '4211'])).toEqual({
      port: 4211,
      explicitArgs: ['serve', '--demo', '--port', '4211'],
    });
    expect(parseRestartArgs(['--', 'serve', '--demo', '--port', '4321'])).toEqual({
      port: 4321,
      explicitArgs: ['serve', '--demo', '--port', '4321'],
    });
    expect(() => parseRestartArgs(['--port', 'abc'])).toThrow(/Invalid --port/);
    expect(() => parseRestartArgs(['--bogus'])).toThrow(/Unknown argument/);
  });
});

describe('restart-daemon: renderer bundle detection', () => {
  it('extracts the hashed index bundle from vite-built HTML in any src form', () => {
    const builtHtml = `<!doctype html>
<html lang="zh-CN">
  <head>
    <script type="module" crossorigin src="./assets/index-_9D38fgM.js"></script>
    <link rel="stylesheet" crossorigin href="./assets/index-aFv3xlvx.css">
  </head>
  <body><div id="root"></div></body>
</html>`;
    expect(extractIndexAsset(builtHtml)).toBe('/assets/index-_9D38fgM.js');
    expect(
      extractIndexAsset('<script type="module" src="/assets/index-abc123.js"></script>'),
    ).toBe('/assets/index-abc123.js');
    expect(extractIndexAsset("<script src='assets/index-def456.js'></script>")).toBe(
      '/assets/index-def456.js',
    );
  });

  it('picks the newest index bundle and ignores unrelated scripts and styles', () => {
    const html = [
      '<script src="/other/vendor.js"></script>',
      '<script type="module" src="/assets/index-old111.js"></script>',
      '<link rel="stylesheet" href="/assets/index-style.css">',
      '<script type="module" crossorigin src="/assets/index-new222.js"></script>',
    ].join('\n');
    expect(extractIndexAsset(html)).toBe('/assets/index-new222.js');
  });

  it('returns null when no index bundle is referenced', () => {
    expect(extractIndexAsset('<div id="root">multiops-ui</div>')).toBeNull();
    expect(extractIndexAsset('<script src="/assets/app.js"></script>')).toBeNull();
    expect(extractIndexAsset('<script src="/assets/index-main.css"></script>')).toBeNull();
    expect(extractIndexAsset('')).toBeNull();
  });
});
