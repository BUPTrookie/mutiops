import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getDefaultDaemonConfig,
  RPC_METHODS,
  startDaemonServer,
} from '../src/index.js';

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

describe('hardware mechanism KB RPC', () => {
  it('lists seeded mechanisms and allows a human override', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-hwkb-rpc-'));
    dirs.push(home);
    const { server } = await startDaemonServer({
      config: getDefaultDaemonConfig({
        homeDir: home,
        host: '127.0.0.1',
        port: 0,
        toolchainMode: 'mock',
        demoMode: true,
        npuDeviceIds: [0],
      }),
    });
    servers.push(server);

    const listed = (await server.invokeMethod(RPC_METHODS.RAG_MECHANISMS_LIST, {})) as {
      mechanisms: Array<{ id: string; status: string }>;
    };
    expect(listed.mechanisms.length).toBeGreaterThanOrEqual(5);
    const target = listed.mechanisms.find((entry) => entry.status === 'certified')!;
    expect(target).toBeDefined();

    const overridden = (await server.invokeMethod(RPC_METHODS.RAG_MECHANISMS_OVERRIDE, {
      id: target.id,
      status: 'quarantined',
      reason: 'manual review quarantine',
      reviewer: 'human',
    })) as { mechanism: { id: string; status: string; review?: { reason?: string } } };
    expect(overridden.mechanism).toMatchObject({
      id: target.id,
      status: 'quarantined',
      review: { reason: 'manual review quarantine' },
    });

    const quarantined = (await server.invokeMethod(RPC_METHODS.RAG_MECHANISMS_LIST, {
      status: 'quarantined',
    })) as { mechanisms: Array<{ id: string }> };
    expect(quarantined.mechanisms.map((entry) => entry.id)).toContain(target.id);
  }, 30_000);
});
