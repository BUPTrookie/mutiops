import { describe, expect, it } from 'vitest';
import { SshCannOptionsSchema } from '../src/config.js';
import { collectLanguageRuntimes } from '../src/cli.js';

describe('ssh-cann language runtime configuration', () => {
  it('merges repeatable runtime flags into per-profile configs', () => {
    const runtimes = collectLanguageRuntimes({
      'language-runtime': ['tilelang=/home/u/tilelang-venv/bin/python'],
      'language-runtime-env': ['tilelang=/home/u/tilelang-venv/env.sh'],
      'language-runtime-path': ['tilelang=/home/u/kernels', 'tilelang=/home/u/ops'],
    });
    expect(runtimes).toEqual({
      tilelang: {
        pythonBin: '/home/u/tilelang-venv/bin/python',
        envScript: '/home/u/tilelang-venv/env.sh',
        extraPythonPath: ['/home/u/kernels', '/home/u/ops'],
      },
    });
  });

  it('returns undefined when no runtime flag is given', () => {
    expect(collectLanguageRuntimes({})).toBeUndefined();
  });

  it('rejects entries without a runtime id or value', () => {
    expect(() => collectLanguageRuntimes({ 'language-runtime': ['tilelang'] })).toThrow(
      /tilelang/,
    );
    expect(() => collectLanguageRuntimes({ 'language-runtime-env': ['=x'] })).toThrow(/=x/);
  });

  it('accepts languageRuntimes through the daemon ssh-cann options schema', () => {
    const parsed = SshCannOptionsSchema.parse({
      sshTarget: 'u@a5',
      languageRuntimes: {
        tilelang: { pythonBin: '/venv/bin/python', env: { TILELANG_CACHE: '/tmp/tl' } },
      },
    });
    expect(parsed.languageRuntimes?.tilelang?.pythonBin).toBe('/venv/bin/python');
    expect(parsed.languageRuntimes?.tilelang?.env).toEqual({ TILELANG_CACHE: '/tmp/tl' });
  });
});
