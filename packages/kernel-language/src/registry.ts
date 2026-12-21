import type { z } from 'zod';
import { BUILTIN_KERNEL_LANGUAGES } from './builtins.js';
import type { KernelLanguageDescriptor } from './types.js';

const registry = new Map<string, KernelLanguageDescriptor>();

export function registerKernelLanguage(
  descriptor: KernelLanguageDescriptor,
  options?: { replace?: boolean },
): void {
  if (registry.has(descriptor.id) && !options?.replace) {
    throw new Error(`Kernel language "${descriptor.id}" is already registered`);
  }
  registry.set(descriptor.id, descriptor);
}

export function getKernelLanguage(languageId: string): KernelLanguageDescriptor {
  const descriptor = registry.get(languageId);
  if (!descriptor) {
    const available = [...registry.keys()].sort().join(', ');
    throw new Error(`Unknown kernel language "${languageId}" (available: ${available})`);
  }
  return descriptor;
}

export function hasKernelLanguage(languageId: string): boolean {
  return registry.has(languageId);
}

export function listKernelLanguages(): KernelLanguageDescriptor[] {
  return [...registry.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function validateKernelLanguageOptions(
  languageId: string,
  options: unknown,
): Record<string, unknown> | undefined {
  const descriptor = getKernelLanguage(languageId);
  const merged =
    options === undefined
      ? descriptor.defaultOptions
      : {
          ...(descriptor.defaultOptions ?? {}),
          ...(options as Record<string, unknown>),
        };
  if (merged === undefined) {
    return undefined;
  }
  if (!descriptor.optionsSchema) {
    return merged as Record<string, unknown>;
  }
  const parsed = (descriptor.optionsSchema as z.ZodTypeAny).safeParse(merged);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid options for kernel language "${languageId}": ${detail}`);
  }
  return parsed.data as Record<string, unknown>;
}

export function resolveKernelLanguage(
  languageId: string | undefined,
  legacyOperatorName?: string,
): KernelLanguageDescriptor {
  if (languageId && hasKernelLanguage(languageId)) {
    return getKernelLanguage(languageId);
  }
  if (!languageId && legacyOperatorName !== undefined) {
    return getKernelLanguage('ascendc');
  }
  return getKernelLanguage(languageId ?? 'ascendc');
}

/** Reset user-registered languages back to built-ins (test helper). */
export function resetKernelLanguageRegistry(): void {
  registry.clear();
  registerBuiltinKernelLanguages();
}

function registerBuiltinKernelLanguages(): void {
  for (const descriptor of BUILTIN_KERNEL_LANGUAGES) {
    registry.set(descriptor.id, descriptor);
  }
}

registerBuiltinKernelLanguages();

