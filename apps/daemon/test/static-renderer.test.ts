import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getDefaultDaemonConfig, startDaemonServer } from '../src/index.js';

const dirs: string[] = [];
const servers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close().catch(() => undefined);
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(
      () => undefined,
    );
  }
});

async function startWithRenderer(rendererDir: string) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-static-home-'));
  dirs.push(home);
  const started = await startDaemonServer({
    config: getDefaultDaemonConfig({
      homeDir: home,
      host: '127.0.0.1',
      port: 0,
      toolchainMode: 'mock',
      demoMode: true,
      npuDeviceIds: [0],
    }),
    rendererDir,
  });
  servers.push(started.server);
  return started.address.httpUrl;
}

function rawGet(baseUrl: string, requestPath: string): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}> {
  const target = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: requestPath,
        method: 'GET',
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('daemon static renderer hosting', () => {
  it('serves the built UI, SPA routes and assets while leaving health/rpc untouched', async () => {
    const rendererDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-static-ui-'));
    dirs.push(rendererDir);
    await fs.mkdir(path.join(rendererDir, 'assets'), { recursive: true });
    await fs.writeFile(
      path.join(rendererDir, 'index.html'),
      '<!doctype html><div id="root">multiops-ui</div>',
      'utf8',
    );
    await fs.writeFile(
      path.join(rendererDir, 'assets', 'app.js'),
      'console.log("multiops");',
      'utf8',
    );

    const baseUrl = await startWithRenderer(rendererDir);

    const root = await rawGet(baseUrl, '/');
    expect(root.status).toBe(200);
    expect(root.headers['content-type']).toContain('text/html');
    expect(root.body).toContain('multiops-ui');

    const asset = await rawGet(baseUrl, '/assets/app.js');
    expect(asset.status).toBe(200);
    expect(asset.headers['content-type']).toContain('text/javascript');
    expect(asset.body).toContain('multiops');

    const spaRoute = await rawGet(baseUrl, '/tasks/task-demo/details');
    expect(spaRoute.status).toBe(200);
    expect(spaRoute.body).toContain('multiops-ui');

    const missingAsset = await rawGet(baseUrl, '/assets/missing.js');
    expect(missingAsset.status).toBe(404);

    const traversal = await rawGet(baseUrl, '/..%2f..%2foutside.txt');
    expect(traversal.status).toBe(403);

    const health = await rawGet(baseUrl, '/health');
    expect(health.status).toBe(200);
    expect(health.headers['content-type']).toContain('application/json');
    expect(health.body).not.toContain('multiops-ui');

    const rpcGet = await rawGet(baseUrl, '/rpc');
    expect(rpcGet.status).toBe(405);
    expect(rpcGet.headers.allow).toContain('POST');
  }, 30_000);

  it('keeps the JSON 404 when no built renderer exists', async () => {
    const emptyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-static-empty-'));
    dirs.push(emptyDir);
    const baseUrl = await startWithRenderer(emptyDir);

    const root = await rawGet(baseUrl, '/');
    expect(root.status).toBe(404);
    expect(root.body).toContain('Not Found');

    const health = await rawGet(baseUrl, '/health');
    expect(health.status).toBe(200);
  }, 30_000);
});
