---
name: ascend-stage1-spec
description: Design Ascend NPU operator contracts with explicit shapes, dtypes, layouts, boundary cases and accuracy thresholds.
---

# Ascend Stage 1 Specification

- Pin every input/output shape, dtype, layout and attribute; reject ambiguous or non-ND tensors early.
- Use an FP64 golden reference and a separate baseline when the operator is accuracy sensitive. `compute_golden` receives CPU tensors in the original contract dtype (FP16/BF16 included), so upcast inside the function to `torch.float64` and return `torch.float64`/`torch.float32`; returning low-precision FP16/BF16 from a floating operator is rejected.
- Cover tail blocks, odd dimensions, single-element and extreme overflow-adjacent cases in the frozen cases.
- State the accuracy formula and thresholds explicitly so later stages compare against the same contract.
- Prefer the project's existing contract fields over inventing new ones; keep the design dispatchable.

The frozen contract is the single source of truth for all later stages. Extend this template from the project's actual CANN version and target NPU.
