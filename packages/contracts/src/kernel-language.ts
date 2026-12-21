import { z } from 'zod';

/** Invocation mechanism shared by candidates, sealed references, and baselines. */
export const KernelInvocationAdapterSchema = z.enum(['abi-so', 'python-callable']);
export type KernelInvocationAdapter = z.infer<typeof KernelInvocationAdapterSchema>;

export const ExecutionPlanSchema = z.object({
  planVersion: z.literal(1),
  language: z.object({
    id: z.string().min(1),
    revision: z.string().min(1),
  }),
  invocation: z.object({
    adapter: KernelInvocationAdapterSchema,
    protocolVersion: z.number().int().positive(),
    entryPoint: z.string().min(1),
  }),
  sanitizer: z.object({
    mode: z.enum(['required', 'unavailable']),
    capabilityRevision: z.string().min(1),
    reason: z.string().optional(),
  }),
  sealing: z.object({
    mode: z.enum(['abi-so', 'source-bundle', 'unavailable']),
  }),
});

export type ExecutionPlan = z.infer<typeof ExecutionPlanSchema>;

/** Legacy contracts (schemaVersion 1.0 without executionPlan) keep Ascend C semantics. */
export const LEGACY_EXECUTION_PLAN: ExecutionPlan = {
  planVersion: 1,
  language: { id: 'ascendc', revision: 'legacy' },
  invocation: { adapter: 'abi-so', protocolVersion: 2, entryPoint: 'launch_op' },
  sanitizer: {
    mode: 'required',
    capabilityRevision: 'legacy',
  },
  sealing: { mode: 'abi-so' },
};
