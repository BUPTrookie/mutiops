---
name: ascend-dual-track-profiling
description: >-
  Run parallel Ascend on-device msprof op profiling and CPU cycle-accurate
  msprof op simulator analysis, then condense raw hardware counters and
  instruction traces into a compact JSON report with an ASCII steady-state
  pipeline Gantt chart. Use when profiling Ascend C operators, diagnosing
  pipeline bubbles, UB bank conflicts, L2/HBM bottlenecks, core load imbalance,
  or quantifying theoretical optimization headroom on Ascend NPUs.
---

# Ascend 双轨算子性能分析（真机 Profiling + CPU 周期仿真并行采集）

通过**真机硬件采集（NPU）**与**周期精确仿真（CPU）**的**并行双轨执行**，一次拿到“真实物理账本 + 核内指令级流水排布”，避免仅看真机聚合占比盲猜空泡来源。

- **真机 `msprof op`（NPU 轨）**：提供真实物理数值——端到端与核执行时长、多核负载均衡、真实 HBM/UB 带宽、UB Bank 冲突率、L2 命中率、真实 GM 流量放大倍数、官方 Roofline 诊断。
- **仿真 `msprof op simulator`（CPU 轨）**：提供核内周期级显微镜——各 Pipe（`SCALAR`/`VECTOR`/`CUBE`/`MTE1`/`MTE2`/`MTE3`）真实重叠率、Prologue / 稳态中段 / Epilogue 拆解、48 列 ASCII 稳态流水甘特图、Top-10 指令/同步停顿热点及（开启 `-g` 时的）源码行级热点。
- **为什么可以并行**：真机采集消耗 NPU，周期仿真消耗 CPU，两者硬件正交；只要隔离输出目录，后台并行启动可将总耗时从 `T_dev + T_sim` 压缩到 `max(T_dev, T_sim)`。

---

## 核心原则：仿真小 Tile 缩维规则（必读）

直接把超大 shape（如 `[8192, 4096]`）送进 CPU 仿真会耗时数十分钟。必须遵循**“只缩外层、绝不缩内层”**原则：

1. **只缩外层独立循环维**（`rows` / `batch` / 核数）：缩到单核能跑 **4–6 个完整迭代**（例如 `[8192, 4096]` → `[6, 4096]`）。第 1 次迭代覆盖 Prologue，中间 2–5 次复刻真实稳态循环，最后 1 次覆盖 Epilogue。
2. **严禁缩内层 Tile 维与 1D 权重**（`cols`、`K`、UB/L1/L0 切分尺寸、`weight[cols]` 必须 100% 保持原样），否则向量 repeat 次数、归约树深度和计算/搬运比会失真。
3. 可直接用辅助脚本自动生成缩减用例 JSON：
   ```bash
   python3 ./scripts/reduce_sim_shape.py \
     --input test_cases.json \
     --output /dev/shm/op_profile/sim_cases.json \
     --max-outer-rows 6
   ```

---

## 一键并行采集与解析

使用 [run_dual_track_profile.sh](./scripts/run_dual_track_profile.sh) 并行拉起真机 `msprof op` 与 CPU `msprof op simulator`，自动调用 [parse_dual_track_profile.py](./scripts/parse_dual_track_profile.py) 输出紧凑结构化 JSON 并清理大体积原始 dump：

```bash
bash ./scripts/run_dual_track_profile.sh \
  --cann-env /path/to/ascend-toolkit/set_env.sh \
  --soc-version Ascend910B3 \
  --device-id 0 \
  --core-id 0 \
  --work-root /dev/shm/op_profile \
  --app ./build/op_bench \
  --app-args "--warmup 1 --repeat 1 --case main" \
  --sim-app ./build_sim/op_bench \
  --sim-app-args "--warmup 0 --repeat 1 --cases /dev/shm/op_profile/sim_cases.json" \
  --min-bytes 134234112 \
  --ops 134250496 \
  --b-peak 1.6e12 \
  --p-peak 3.2e14 \
  --output-json /dev/shm/op_profile/dual_track_report.json
```

### 关键参数说明

- `--mode both|device|sim`：默认 `both`（真机 + 仿真后台并行）；可按需单跑某一轨。
- `--sim-app` / `--sim-app-args`：可选；省略 `--sim-app` 时复用 `--app` 二进制（`msprof op simulator` 支持直接对真机 `.so` 做 Binary Simulation）。若希望解析出 `topSourceLines` 源码行级热点，建议仿真专用构建在编译参数中追加 `-g`（不影响正式 release 产物）。
- `--work-root`：建议指向空间充足的内存盘或高速盘（如 `/dev/shm/op_profile`）；脚本自动设置 `TMPDIR/TEMP/TMP=<work-root>/.tmp`，避免系统 `/tmp` 写满导致失败。
- `--keep-raw`：默认解析完自动删除原始 `OPPROF_*` 大目录；调试需要保留原始 CSV/`trace.json` 时加此开关。
- 单独解析已有采集目录：
  ```bash
  python3 ./scripts/parse_dual_track_profile.py \
    --dev-dir /path/to/OPPROF_dev \
    --sim-dir /path/to/OPPROF_sim \
    --core-id 0 \
    --min-bytes 134234112 \
    --ops 134250496 \
    --b-peak 1.6e12 \
    --p-peak 3.2e14
  ```

---

## 双轨结果联合诊断矩阵

拿到 `dual_track_report.json` 后，按以下顺序定位真瓶颈并决定优化动作：

| 观察信号（真机 + 仿真） | 根因定位 | 优先优化动作 |
| --- | --- | --- |
| `device.launchOverheadUs >> device.deviceTaskDurationUs` | **Host 派发/小 shape 主导（Latency-bound）** | 勿盲调带宽；优先算子融合、减小核初始化/TQue 标量开销或放大测试 shape |
| `device.coreImbalance.imbalanceRatio > 1.15` | **多核负载不均 / 尾核长尾** | 检查 `blockDim` 是否吃满全部物理核（勿硬编码 32）、改均衡分块或动态切分 |
| `device.memoryDetails.memoryAmplification > 1.2` | **GM 流量放大（重复读写）** | 合并多 pass 归约、减少中间回写 GM、常驻小权重到 UB / 提升 L2 命中 |
| `device.resourceConflict.vecBankConflictRatio > 0.05` 或 `vecBankgroupConflictRatio > 0.05` | **UB Bank / BankGroup 冲突** | 调整 UB 缓冲起始偏移（32B/256B 对齐错峰）、拆分或重排向量读写地址 |
| `device.resourceConflict.vecWaitRatio > 0.10` 且 `sim.segments.steadyStateBubbleRatio > 0.12` | **核内流水同步空泡** | 看 `sim.asciiTimeline` 与 `sim.topInstructions` / `sim.topSourceLines`：若热点在 `WAIT_FLAG(MTE2→V)` 则加深预取队列 / 提升在途字节（MLP）；若在 `V→S` 则做双缓冲软件流水隐藏标量延迟；若在 `BAR` 则合并冗余 `PipeBarrier` |
| `sim.overlap.concurrencyRatio` 高、空泡低，但真机 MBU 仍低于预期 | **多核并发 HBM 争用或 L2 抖动**（单核仿真不可见） | 调整跨核访存局部性、合并连续长 burst `DataCopy`、增加每核在途访存深度逼近 HBM 带宽时延积（BDP） |
| `device.roofline.mbuPct >= 80%` 且 `sim.segments.steadyStateBubbleRatio < 0.08` | **已逼近硬件物理天花板** | 边际收益极小，核对精度与内存安全后即可收敛交付 |

---

## 验证清单

执行完脚本后，快速核对以下 4 项确认采集有效：

1. `status.deviceExitCode == 0` 且 `device.deviceTaskDurationUs > 0`、`device.coreImbalance.activeBlocks > 0`；
2. `status.simExitCode == 0` 且 `simulator.totalCycles > 0`、`simulator.asciiTimeline` 非空；
3. `simulator.segments.steadyStateCycles > 0`（若过小或全被 Prologue 占满，适当把 `--max-outer-rows` 从 4 调大到 6–8）；
4. 若 `simulator.debugSymbolsAvailable == false` 且需要精确源码行号，使用带 `-g` 编译的独立副本传给 `--sim-app` 后重跑 `--mode sim`。
