import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { McpInjectionConfig } from '@multiops/contracts';
import { isInjectableHttpMcpUrl, type ScopedMcpEndpoint } from '@multiops/stage2-spi';

export interface AcpMcpServerSpec {
  name: string;
  type: 'http';
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export interface PrepareMcpInjectionOptions {
  profileId: string;
  config?: McpInjectionConfig;
  endpoints?: readonly ScopedMcpEndpoint[];
  dispatchId: string;
  tempDir?: string;
  preferCliOverrides?: boolean;
}

export interface PreparedMcpInjection {
  cliArgs: string[];
  env: Record<string, string>;
  acpMcpServers: AcpMcpServerSpec[];
  /** Fully-qualified `mcp__<serverKey>__<tool>` names for CLI permission allowlists. */
  allowedTools: string[];
  writtenFilePath?: string;
  cleanup(): Promise<void>;
}

export class McpInjectionUnsupportedError extends Error {
  readonly profileId: string;
  readonly endpointCount: number;

  constructor(profileId: string, endpointCount: number) {
    super(
      `Fail-closed MCP injection error: profile "${profileId}" uses mode "unsupported" and cannot accept ${endpointCount} scoped MCP endpoint(s).`,
    );
    this.name = 'McpInjectionUnsupportedError';
    this.profileId = profileId;
    this.endpointCount = endpointCount;
  }
}

function sanitizeServerKey(endpointId: string, index: number): string {
  const cleaned = endpointId.replace(/[^a-zA-Z0-9_]/g, '_');
  return cleaned ? `multiops_${cleaned}` : `multiops_relay_${index}`;
}

function sanitizeFilePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * Prepare scoped MCP relay endpoints for injection into a child runtime.
 * Enforces fail-closed semantics: never silently drops endpoints when mode is 'unsupported'.
 */
export async function prepareMcpInjection(
  options: PrepareMcpInjectionOptions,
): Promise<PreparedMcpInjection> {
  // Placeholder in-process endpoints are not valid child-runtime MCP servers. Filter them
  // before mode validation, CLI args, ACP servers or any temp config file is created.
  const endpoints = (options.endpoints ?? []).filter((ep) =>
    isInjectableHttpMcpUrl(ep.url),
  );
  if (endpoints.length === 0) {
    return {
      cliArgs: [],
      env: {},
      acpMcpServers: [],
      allowedTools: [],
      cleanup: async () => {},
    };
  }

  const mode = options.config?.mode ?? 'unsupported';
  if (mode === 'unsupported') {
    throw new McpInjectionUnsupportedError(options.profileId, endpoints.length);
  }

  if (mode === 'acp-session-servers') {
    const acpMcpServers: AcpMcpServerSpec[] = endpoints.map((ep, idx) => ({
      name: sanitizeServerKey(ep.endpointId, idx),
      type: 'http',
      url: ep.url,
      headers: [
        {
          name: 'Authorization',
          value: `Bearer ${ep.bearerToken}`,
        },
      ],
    }));
    return {
      cliArgs: [],
      env: {},
      acpMcpServers,
      allowedTools: [],
      cleanup: async () => {},
    };
  }

  const baseDir = options.tempDir ?? os.tmpdir();
  await fs.mkdir(baseDir, { recursive: true });

  if (mode === 'cli-json-file') {
    const mcpServers: Record<
      string,
      { type: 'http'; url: string; headers: Record<string, string> }
    > = {};
    endpoints.forEach((ep, idx) => {
      const key = sanitizeServerKey(ep.endpointId, idx);
      mcpServers[key] = {
        type: 'http',
        url: ep.url,
        headers: {
          Authorization: `Bearer ${ep.bearerToken}`,
        },
      };
    });

    const jsonPath = path.join(
      baseDir,
      `multiops-mcp-${sanitizeFilePart(options.dispatchId)}.json`,
    );
    await fs.writeFile(jsonPath, JSON.stringify({ mcpServers }, null, 2), 'utf8');

    const cliArgs = [options.config?.flag ?? '--mcp-config', jsonPath];
    if (options.config?.strictFlag) {
      cliArgs.push(options.config.strictFlag);
    }

    const allowedTools: string[] = [];
    endpoints.forEach((ep, idx) => {
      const key = sanitizeServerKey(ep.endpointId, idx);
      for (const tool of ep.allowedTools ?? []) {
        allowedTools.push(`mcp__${key}__${tool}`);
      }
    });

    return {
      cliArgs,
      env: {},
      acpMcpServers: [],
      allowedTools,
      writtenFilePath: jsonPath,
      cleanup: async () => {
        await fs.rm(jsonPath, { force: true });
      },
    };
  }

  // 'home-config-toml': prefer CLI -c overrides for Codex so CODEX_HOME is NOT isolated
  // and `codex resume` remains natively visible in the user's real Codex home directory.
  const useCliOverrides =
    options.preferCliOverrides ?? Boolean(options.config?.flag);
  if (useCliOverrides) {
    const overrideFlag = options.config?.flag ?? '-c';
    const cliArgs: string[] = [];
    const env: Record<string, string> = {};

    endpoints.forEach((ep, idx) => {
      const key = sanitizeServerKey(ep.endpointId, idx);
      const tokenVar = `MULTIOPS_MCP_TOKEN_${sanitizeFilePart(options.dispatchId)}_${idx}`;
      env[tokenVar] = ep.bearerToken;
      cliArgs.push(
        overrideFlag,
        `mcp_servers.${key}.url=${JSON.stringify(ep.url)}`,
        overrideFlag,
        `mcp_servers.${key}.bearer_token_env_var=${JSON.stringify(tokenVar)}`,
        overrideFlag,
        `mcp_servers.${key}.enabled=true`,
      );
    });

    return {
      cliArgs,
      env,
      acpMcpServers: [],
      allowedTools: [],
      cleanup: async () => {},
    };
  }

  // Fallback for tools without CLI -c override support: isolated temp home config.toml
  const homeDir = path.join(
    baseDir,
    `multiops-home-${sanitizeFilePart(options.dispatchId)}`,
  );
  await fs.mkdir(homeDir, { recursive: true });
  const tomlPath = path.join(homeDir, 'config.toml');
  const env: Record<string, string> = {
    [options.config?.homeEnvVar ?? 'CODEX_HOME']: homeDir,
  };

  const tomlBlocks: string[] = [];
  endpoints.forEach((ep, idx) => {
    const key = sanitizeServerKey(ep.endpointId, idx);
    const tokenVar = `MULTIOPS_MCP_TOKEN_${sanitizeFilePart(options.dispatchId)}_${idx}`;
    env[tokenVar] = ep.bearerToken;
    tomlBlocks.push(
      [
        `[mcp_servers.${key}]`,
        `url = ${JSON.stringify(ep.url)}`,
        `bearer_token_env_var = ${JSON.stringify(tokenVar)}`,
        `enabled = true`,
      ].join('\n'),
    );
  });

  await fs.writeFile(tomlPath, `${tomlBlocks.join('\n\n')}\n`, 'utf8');

  return {
    cliArgs: [],
    env,
    acpMcpServers: [],
    allowedTools: [],
    writtenFilePath: tomlPath,
    cleanup: async () => {
      await fs.rm(homeDir, { recursive: true, force: true });
    },
  };
}
