---
name: ascend-stage2-kernel
description: Implement and tune Ascend C kernels with correct GM/UB movement, tiling, core partitioning, alignment and tail handling.
---

# Ascend Stage 2 Kernel Work

- Re-read the frozen contract before changing a kernel; never silently alter shapes, dtypes or accuracy rules.
- Track GM/UB traffic, tile sizes and core partitioning; keep UB usage within the device budget.
- Handle 32-byte alignment, tail blocks and boundary cases explicitly rather than relying on padded garbage.
- Use the existing build, double-golden accuracy and on-device profiling tools as the only evidence.
- Prefer small, reviewable kernel changes; keep the candidate source free of build artifacts and local skill copies.

Profile and sanitizer output decide whether a change is real. Extend this template from the project's actual CANN version and target NPU.
