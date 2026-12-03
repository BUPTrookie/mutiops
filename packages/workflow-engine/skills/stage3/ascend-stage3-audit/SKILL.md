---
name: ascend-stage3-audit
description: Perform a read-only semantic audit of an Ascend operator candidate against its frozen specification and real evidence.
---

# Ascend Stage 3 Read-Only Audit

- Compare the actual kernel code with the frozen contract: shapes, dtypes, layouts, attributes and edge cases.
- Check the mathematical semantics and precision behavior, including tail and extreme inputs.
- Look for high-level API bypass, hardcoded outputs or silently skipped computation.
- Use the supplied accuracy, sanitizer and profiling evidence; do not trust comments over code.
- Return a structured verdict that cites concrete files and evidence, and keep the audit strictly read-only.

Only reject for a candidate-caused defect; tooling failures are reported separately. Extend this template from the project's actual CANN version and target NPU.
