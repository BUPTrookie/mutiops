import type { RagDocument } from '@multiops/contracts';

const SEED_TIMESTAMP = '2026-01-01T00:00:00.000Z';

/**
 * 30 curated Ascend C / CANN 8.5–9.3 / Ascend 910B & 950DT (dav-3510)
 * operator-agnostic static engineering specifications.
 * Deduplicated against CANN_8_5_STATIC_SPECS in cann-8.5-specs.ts.
 */
export const ASCEND_EXTENDED_STATIC_SPECS: readonly RagDocument[] = [
  // =========================================================================
  // 1. A5 / dav-3510 & CANN 9.3 工程与编译规范 (6 条)
  // =========================================================================
  {
    id: 'ascend-a5-arch-compile-flags',
    collection: 'cann_static_specs',
    title: 'Ascend 950DT (dav-3510) 与 CANN 9.2/9.3 架构编译目标规范',
    content:
      '【硬件/工具链事实】Ascend 950PR/950DT 采用第三代 DaVinci 架构（NPU 架构代号 dav-3510），需配合 CANN 9.2.0+ / 9.3 工具链使用；Ascend 910B 对应 dav-c220。编译 Ascend C 算子时必须在 CMake / bisheng 参数中显式指定 --npu-arch=dav-3510（或兼容参数 --cce-aicore-arch=dav-3510），并通过架构宏隔离 910B 与 950DT 的 UB 容量、指令集与 Cube/Vector 比例差异。【失效边界】将 dav-c220 编译产物直接加载到 950DT 或在 950DT 启用未适配的旧架构标志会导致核函数指令解码异常或新特性（如 SIMD/SIMT 混合模式、NDDMA）无法使能。【验证手段】检查构建日志中的 bisheng 目标架构参数，并在目标 NPU 上执行冒烟用例与 msSanitizer 校验。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'balanced',
    tags: ['dav-3510', 'Ascend950DT', 'CANN9.3', '--npu-arch', 'bisheng', '架构编译', 'A5'],
    source: 'CANN 9.3 Ascend C Compiler & Ascend 950 Architecture Whitepaper §4.1',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'arch_compile_flags',
      targetSoc: 'Ascend 950DT (dav-3510) / Ascend 910B (dav-c220)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'ascend-a5-64bit-offset-addressing',
    collection: 'cann_static_specs',
    title: '64-bit uint64_t 全局地址偏移防大张量溢出规范',
    content:
      '【硬件/工程事实】当张量元素总数或字节偏移超过 2^31-1（约 2GB）时，使用 int32_t 计算 GlobalTensor 的偏移量（如 blockIdx * tileLen * sizeof(T)）会发生有符号整数溢出并回绕为负数或错误正偏移。【失效边界】在大 batch、长序列（如 LLM 32K/128K 上下文）或大权重矩阵场景下，int32_t 偏移会静默读写错误 GM 地址，触发 msSanitizer illegal_read/illegal_write 或产生隐蔽精度错误。【验证手段】Host Tiling 与 Kernel 内所有涉及全局内存偏移、总元素数、步长乘积的变量统一使用 uint64_t / int64_t（至少在乘法前显式强转 static_cast<uint64_t>(idx) * stride），并构造 >4GB 元素偏移的边界单测验证。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32', 'INT64'],
    bottleneckType: 'memory_gm_ub',
    tags: ['uint64_t', 'int64_t', '地址溢出', 'SetGlobalBuffer', '大张量', '偏移计算'],
    source: 'CANN 9.3 Ascend C Programming Guide §64-bit-Addressing',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: '64bit_offset',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'ascend-a5-aicore-addr-space-args',
    collection: 'cann_static_specs',
    title: '__aicore__ 地址空间限定符与 Host/Device 传参对齐规范',
    content:
      '【硬件事实】Ascend C 严格区分异构地址空间：GM 指针须标注 __gm__，片上存储分别对应 __ubuf__ (UB)、__cbuf__ (L1)、__ca__ (L0A)、__cb__ (L0B)、__cc__ (L0C)。核函数入口参数指针必须为 GM_ADDR（即 __gm__ uint8_t*），TilingData 结构体在 Host 侧构造后经常量/参数区传入 Device，结构体总大小及内部成员必须按 8B/32B 自然对齐且禁止包含指针、虚函数或 STL 容器。【失效边界】混淆片上/片外指针或 TilingData 结构体存在未对齐填充（padding）差异时，会导致 Host/Device 解析字段错位、标量读取异常或编译期地址空间检查报错。【验证手段】TilingData 使用定宽整型（uint32_t/uint64_t/float）显式对齐布局，并用 static_assert(sizeof(TilingData) % 8 == 0) 守护。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    tags: ['__aicore__', '__gm__', '__ubuf__', 'GM_ADDR', 'TilingData', '地址空间', 'Host-Device'],
    source: 'CANN 9.3 Ascend C Kernel Interface Specification',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'aicore_addr_space',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'ascend-a5-simt-simd-hybrid-ub',
    collection: 'cann_static_specs',
    title: 'Ascend 950 SIMD/SIMT 混合编程模式 UB 预算与 1:2 核配比规范',
    content:
      '【硬件事实】Ascend 950 (dav-3510) 每个 AI 子系统包含 1 个 Cube Core (AIC) 与 2 个 Vector Core (AIV)，纯 Vector 算子可用核数为 cube_core_num * 2，Mix 融合算子以 AIC 数量调度。Vector Core 支持传统 SIMD 与 SIMD/SIMT 混合编程：物理 UB 总量 256KB，纯 SIMD 模式下可用 UB 上限约 248KB（预留 8KB 系统区），而启用 SIMT 模式时因需额外保留线程栈与状态空间，单核可用 UB 上限收紧至约 216KB。【失效边界】按 256KB 满额分配 UB 或在 SIMT 模式下按 248KB 核算，将导致编译期 UB 溢出或运行时栈踩踏。【验证手段】在 HostTiling 中依据是否启用 SIMT 动态选取 maxUbBytes（216KB vs 248KB，910B 为 192KB）作为 tileLength 上界约束。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'memory_gm_ub',
    tags: ['Ascend950', 'dav-3510', 'SIMT', 'SIMD', 'UB上限', '216KB', '248KB', '1:2核配比'],
    source: 'Ascend 950 NPU Architecture Whitepaper §4.1.2-4.1.3 & TileKernels Config',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'simt_simd_ub_budget',
      targetSoc: 'Ascend 950DT (dav-3510)',
      cannVersion: '9.2-9.3',
    },
  },
  {
    id: 'ascend-a5-nddma-stride-layout',
    collection: 'cann_static_specs',
    title: 'Ascend 950 NDDMA 多维张量搬运与硬件地址生成规范',
    content:
      '【硬件事实】Ascend 950 引入 NDDMA（N-Dimensional DMA）硬件能力，支持在 GM 与片上存储（UB/L1）之间直接完成多维跨步（strided）搬运、转置重排与硬件地址生成，无需在 Scalar 单元内通过嵌套循环逐行发起 DataCopy。【失效边界】在高维切片、非连续转置或小步长多行搬运中若仍依赖 Scalar 循环发射大量细碎 DataCopy，会导致 scalarRatio 与 MTE2 指令发射开销剧增，甚至触发流水线饥饿。【验证手段】对规则多维切片优先使用带 blockCount/blockLen/srcStride/dstStride 的多维 DataCopyParams 或 NDDMA 接口一次发射，通过 msprof 观测 scalarRatio 与 mte2 指令数下降。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8'],
    bottleneckType: 'memory_gm_ub',
    tags: ['NDDMA', 'DataCopyParams', '多维搬运', 'stride', 'Ascend950', 'MTE2'],
    source: 'Ascend 950 NPU Architecture Whitepaper §4.1.5',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'nddma_stride_layout',
      targetSoc: 'Ascend 950DT (dav-3510)',
      cannVersion: '9.2-9.3',
    },
  },
  {
    id: 'ascend-a5-deterministic-kernel-mode',
    collection: 'cann_static_specs',
    title: '确定性（Deterministic）算子设计与跨核归约顺序固定规范',
    content:
      '【硬件/数值事实】浮点加法不满足严格结合律。当多核通过 SetAtomicAdd 并发向同一 GM 地址累加时，硬件仲裁顺序随执行时序波动，导致同一输入多次运行出现末位精度漂移，无法满足训练确定性要求。【失效边界】开启确定性模式（如 torch.use_deterministic_algorithms）时，非确定性原子加会破坏可复现性并在双标杆对比中产生随机误差波动。【验证手段】确定性路径下禁止无序多核 AtomicAdd，改为各核将局部结果写入按 blockIdx 索引的独立 Workspace 槽位，再由固定顺序的二次归约阶段合并；可通过 TilingKey 区分确定性与非确定性快速路径，并用连续两次运行结果按位一致性（max_diff == 0.0）验证。',
    dtypes: ['FP16', 'BF16', 'FP32'],
    bottleneckType: 'sync_overhead',
    tags: ['确定性', 'Deterministic', 'SetAtomicAdd', 'Workspace', '归约顺序', '可复现'],
    source: 'CANN 9.3 Deterministic Computing Best Practices',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'deterministic_kernel',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },

  // =========================================================================
  // 2. UB 内存与对齐搬运 (6 条)
  // =========================================================================
  {
    id: 'ascend-ub-budget-accounting-256k',
    collection: 'cann_static_specs',
    title: 'UB 片上内存预算精确核算与安全余量规范',
    content:
      '【硬件事实】片上 Unified Buffer (UB) 为稀缺高速 SRAM（Ascend 910B 为 192KB，Ascend 950 SIMD 约 248KB / SIMT 约 216KB）。总占用量 = sum(TQue_i.slotBytes * BUFFER_NUM) + sum(TBuf_j.alignedBytes)，其中每个槽位与临时缓冲区均须按 32B 向上对齐核算，且当输入为 FP16/BF16 但需 Cast 至 FP32 计算时，UB 须同时容纳 FP16 输入/输出槽位与 FP32 中间 TBuf。【失效边界】忽略 BUFFER_NUM=2 的双倍乘数或 FP32 升精度缓冲膨胀，会导致编译期报 UB overflow 或运行时内存分配失败。【验证手段】在 HostTiling 中建立显式公式 bytesPerElem * tileLength * factor <= ubLimitBytes * 0.9，预留至少 10% 余量给临时归约缓冲与对齐补齐。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'memory_gm_ub',
    tags: ['UB预算', '192KB', '248KB', '256KB', 'BUFFER_NUM', 'TBuf', 'TQue', 'OOM'],
    source: 'CANN 9.3 Ascend C Memory Management Guide',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'ub_budget_accounting',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'ascend-ub-datacopy-fastpath-vs-pad',
    collection: 'cann_static_specs',
    title: '32B 对齐 DataCopy 快路径与非对齐尾块 DataCopyPad 分离规范',
    content:
      '【硬件事实】DataCopy 按 32B Block 粒度以硬件最高突发带宽执行 GM<->UB 搬运；DataCopyPad 支持任意字节长度并可自动填充，但硬件需执行额外的字节掩码与非对齐拆分处理，发射开销与有效带宽显著劣于 32B 对齐的 DataCopy。【失效边界】为图省事在整张量的主循环中无差别调用 DataCopyPad，会导致 MTE2/MTE3 有效带宽大幅下降（实测可降幅达 30%–50%）。【验证手段】主循环与对齐维度严格走 DataCopy 快路径，仅对末尾非 32B 对齐的 lastTileLength 或非对齐小行维度通过模板/分支调用 DataCopyPad，并用 msprof 对比 mte2_bandwidth 与算子耗时。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'memory_gm_ub',
    tags: ['DataCopy', 'DataCopyPad', '快路径', '32B对齐', 'MTE2带宽', '尾块'],
    source: 'CANN 9.3 Ascend C DataCopy Performance Tuning Guide',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'datacopy_fastpath_vs_pad',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'ascend-ub-row-prefetch-double-buffer',
    collection: 'cann_static_specs',
    title: '小行流式算子的多行合并搬运与行预取双缓冲规范',
    content:
      '【硬件事实】对于二维/高维张量按最后维（row）处理的算子（如 Norm/Softmax/Quant），若每行长度较小（例如 128–1024 字节），单次仅搬运 1 行会因 MTE2 事务启动延迟（latency）与硬件同步开销远大于有效传输时间，导致流水线严重空转。【失效边界】单行单次 CopyIn/Compute/CopyOut 在短行宽场景下无法吃满 HBM/UB 带宽，mteRatio 虚高但实测带宽极低。【验证手段】在 UB 容量允许范围内，按 rowsPerTile = min(remainRows, maxRowsInUb) 一次搬入多行连续数据（满足每行 32B 对齐或使用带 stride 的二维 DataCopy），并结合 BUFFER_NUM=2 实现“批处理行预取双缓冲”，同时注意 Vector 计算时按行步长正确隔离各行归约结果。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8'],
    bottleneckType: 'pipeline_bubble',
    tags: ['行预取', '多行合并', 'rowsPerTile', '双缓冲', 'MTE2延迟', '短行优化'],
    source: 'CANN 9.3 Ascend C Vector Operator Optimization Guide',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'row_prefetch_double_buffer',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'ascend-ub-tbuf-slice-reuse',
    collection: 'cann_static_specs',
    title: 'TBuf 临时内存池生命周期错峰复用规范',
    content:
      '【硬件事实】TBuf<TPosition::VECCALC> 用于分配不跨流水线队列传递的片上中间变量。若为每个中间步骤（如 expBuf、sumBuf、castBuf、tmpBuf）各自独立 InitBuffer，会线性叠加 UB 峰值占用，挤压可用于增大 tileLength 或开启双缓冲的宝贵空间。【失效边界】多段中间变量同时申请独立 TBuf 极易触发 UB 容量上限，迫使缩小 tileLength 进而引发频繁小块搬运与性能退化。【验证手段】梳理中间张量的活跃生命周期（Liveness），对互不重叠的阶段通过同一块大 TBuf 的 Get<T>(byteOffset)（确保偏移按 32B 对齐）或复用同一 LocalTensor 内存区完成就地/错峰计算，注意同一流水内复用需配合 PipeBarrier<PIPE_V>() 消除 WAW/WAR 冒险。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT32'],
    bottleneckType: 'memory_gm_ub',
    tags: ['TBuf', '内存复用', 'Liveness', '32B偏移', 'PipeBarrier', 'UB优化'],
    source: 'CANN 9.3 Ascend C Memory Reuse Patterns',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'tbuf_slice_reuse',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'ascend-ub-datacopy-pad-zero-fill',
    collection: 'cann_static_specs',
    title: 'DataCopyPad 硬件自动补零（paddingValue）与精确字节截断规范',
    content:
      '【硬件事实】DataCopyExtParams 结构体通过 blockCount 与 blockLen（单位为 Byte，而非 32B block 数）精确描述非对齐有效数据长度；配合 DataCopyPadExtParams{isPad=true, leftPadding=0, rightPadding=padElem, paddingValue=0}，MTE2 可在搬入 UB 时由硬件自动将 32B 对齐边界内的尾部无效元素填零。【失效边界】若误将 blockLen 当作 32B block 个数传入，或未开启 isPad 导致 UB 尾部残留上一轮计算的脏数据/NaN，将在后续 Vector 归约或写回中引入随机错误。【验证手段】核对 DataCopyExtParams.blockLen == validElemCount * sizeof(T)，写回 CopyOut 使用 DataCopyPad 时关闭 padding 仅写回精确 validElemCount * sizeof(T) 字节，并用 msSanitizer 与非对齐奇素数 Shape（如 N=17, 129, 1023）验证。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'memory_gm_ub',
    tags: ['DataCopyPad', 'DataCopyExtParams', 'DataCopyPadExtParams', 'paddingValue', 'blockLen', '非对齐'],
    source: 'CANN 9.3 Ascend C API Reference §DataCopyPad',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'datacopy_pad_zero_fill',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'ascend-ub-gm-workspace-spill',
    collection: 'cann_static_specs',
    title: '超大归约轴无法单次驻留 UB 时的多Pass分块与 Workspace 规范',
    content:
      '【硬件事实】当归约维度（如词表大小 V=151936 的 Softmax/RMSNorm/CrossEntropy）的 FP32 中间态需求超出单核 UB 上限（192KB/248KB）时，无法一次性将整行搬入 UB 完成计算。【失效边界】强行在 HostTiling 中按整行分配 UB 会直接触发 UB OOM；若为每步中间结果单独启动多次小核函数则会带来巨大的 GM 往返与核启动开销。【验证手段】采用多 Pass 流式分块（如 Online Softmax 的 2-Pass/3-Pass 切分，每次处理 ubTileLen 个元素并在 UB 寄存器/标量中维护全局 max 与 sum），或仅在必要时通过 context->GetWorkspaceSizes(1) 申请临时 GM Workspace 配合 SyncAll/多核归约完成，确保任意大轴长不 OOM 且精度达标。',
    dtypes: ['FP16', 'BF16', 'FP32'],
    bottleneckType: 'memory_gm_ub',
    tags: ['大轴归约', 'Multi-Pass', 'Workspace', 'GetWorkspaceSizes', 'OnlineSoftmax', 'UB溢出'],
    source: 'CANN 9.3 Ascend C Large-Shape Reduction Guide',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'gm_workspace_spill',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },

  // =========================================================================
  // 3. Vector 计算与归约 (6 条)
  // =========================================================================
  {
    id: 'ascend-vec-reduce-fp32-cast-norm',
    collection: 'cann_static_specs',
    title: '归一化与指数类算子（Norm/Softmax）FP32 数值稳定流水规范',
    content:
      '【硬件/数值事实】LayerNorm、RMSNorm、Softmax 等算子包含平方求和、倒数开方（Rsqrt）或 Exp/Div 复合运算。FP16 最大正数为 65504，Exp(>11.09) 即上溢为 Inf；BF16 尾数仅 7-bit，大维求和极易产生显著截断误差。【失效边界】在 FP16/BF16 上直接执行 Mul/ReduceSum/Exp 会导致 Inf/NaN 溢出或 ErrorBalance/RMSE 超出双标杆门禁。【验证手段】统一在 UB 内将输入 Cast 至 FP32（RoundMode::CAST_NONE），Softmax 严格执行 x - max(x) 后再算 Exp，Norm 严格在 FP32 上完成 Sum(x^2)/N + eps 与 Rsqrt/Sqrt 运算，最终结果使用 Cast(..., RoundMode::CAST_RINT/CAST_ROUND) 转回目标低精度。',
    operatorCategory: 'norm',
    dtypes: ['FP16', 'BF16', 'FP32'],
    bottleneckType: 'compute_vector',
    tags: ['RmsNorm', 'LayerNorm', 'Softmax', 'FP32累加', '数值稳定', 'Exp溢出', 'Cast'],
    source: 'CANN 9.3 Ascend C Normalization & Softmax Implementation Guide',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'norm_softmax_fp32',
      dominantUnit: 'vector',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'ascend-vec-whole-block-reduce-buf',
    collection: 'cann_static_specs',
    title: 'WholeReduce / BlockReduce 硬件归约原语与工作缓冲规范',
    content:
      '【硬件事实】Ascend C 提供 BlockReduceSum/Max/Min（每个 32B block 内部归约，每 256B repeat 输出 8 个结果）与 WholeReduceSum/Max/Min（单个 repeat 内所有有效元素直接归约为 1 个标量，同时支持输出索引）硬件加速指令。调用 ReduceSum/ReduceMax 高阶 API 时需传入 workLocal 临时缓冲，其大小至少等于单次归约输出对齐后的元素数。【失效边界】若 workLocal 与 srcLocal/dstLocal 指针重叠，或 workLocal 空间不足 32B 对齐最小粒度，会导致归约结果被覆写或触发 UB 越界。【验证手段】为 workLocal 分配独立或错峰对齐的 TBuf 切片（至少 32B 对齐），对于二维小行归约优先组合 BlockReduce + WholeReduce 两级归约，避免标量循环累加。',
    operatorCategory: 'reduction',
    dtypes: ['FP16', 'FP32', 'INT32'],
    bottleneckType: 'compute_vector',
    tags: ['WholeReduceSum', 'BlockReduceSum', 'ReduceMax', 'workLocal', '两级归约', 'Vector'],
    source: 'CANN 9.3 Ascend C Vector Reduction API Reference',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'whole_block_reduce',
      dominantUnit: 'vector',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'ascend-vec-tail-mask-zero-poison',
    collection: 'cann_static_specs',
    title: '非整除尾块归约前无效填充区掩码与中性元初始化规范',
    content:
      '【硬件事实】UB 内存由各核与各轮次复用，非 32B/256B 对齐尾块之外的填充槽位可能残留上一轮计算的数值、极大值或 NaN。Vector 归约指令（如 WholeReduceSum/Max）若按对齐后的长度发射，会将填充槽位一并纳入计算。【失效边界】对 ReduceSum 未清零填充区、或对 ReduceMax 未将填充区置为类型最小值（-Inf/-FLT_MAX），只要尾块存在非零残值或 NaN，就会直接污染整行归约结果。【验证手段】在执行归约前，通过 Duplicate 将缓冲区预置为归约中性元（Sum 置 0、Max 置 -FLT_MAX、Min 置 +FLT_MAX），或使用 DataCopyPad(isPad=true, paddingValue=中性元) 搬入，再配合有效元素长度 count 与 SetVectorMask 精确屏蔽尾部无效 lane。',
    operatorCategory: 'reduction',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT32'],
    bottleneckType: 'compute_vector',
    tags: ['尾块掩码', '中性元', 'NaN污染', 'Duplicate', 'SetVectorMask', 'ReduceSum', 'ReduceMax'],
    source: 'CANN 9.3 Ascend C Reduction Safety Guidelines',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'tail_mask_zero_poison',
      dominantUnit: 'vector',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'ascend-vec-repeat-mask-stride',
    collection: 'cann_static_specs',
    title: 'Vector 指令 repeatTimes 上限 (255) 与 32B Stride 分段规范',
    content:
      '【硬件事实】DaVinci Vector 指令每次发射最多处理 256B（如 FP32 为 64 元素、FP16 为 128 元素）作为一个 repeat，硬件指令字段约束单次调用的 repeatTimes 最大值为 255（即单条指令最多连续覆盖 255 * 256B ≈ 63.75KB）。且 srcRepStride / dstRepStride 的单位为 32B block（连续紧凑访问时一般为 8，即 8 * 32B = 256B）。【失效边界】当单次 tileLength 超过 255 个 repeat 且直接传入底层高阶/指令级接口未做分段循环时，会触发参数校验断言失败或截断计算导致尾部数据漏算。【验证手段】优先使用 Ascend C 已封装自动分段的连续接口（如 Add(dst, src0, src1, count)）；若使用带 UnaryRepeatParams/BinaryRepeatParams 的低阶接口，必须在 count > 255 * elemsPerRepeat 时外层按 255 repeat 步长循环分段，并在尾段重设 mask。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT32'],
    bottleneckType: 'compute_vector',
    tags: ['repeatTimes', '255', 'RepStride', '256B', 'VectorMask', '分段循环'],
    source: 'CANN 9.3 Ascend C Vector Instruction Parameters Spec',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'vec_repeat_mask_stride',
      dominantUnit: 'vector',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'ascend-vec-brcb-broadcast-pattern',
    collection: 'cann_static_specs',
    title: '标量/行向量向二维块广播的 Brcb 与 Broadcast 原语规范',
    content:
      '【硬件事实】在归一化、偏置加（BiasAdd）或注意力缩放场景中，常需将归约得到的标量（如每行的 mean/rstd）或一维向量广播至二维块。Ascend C 提供 Brcb（按 32B block 广播）与 Broadcast 高阶原语，可直接在 Vector 流水线内以硬件向量吞吐完成扩展。【失效边界】若在 Kernel 内通过 Scalar 循环逐行调用 Duplicate 或逐元素 SetValue 写入 UB，会导致 scalarRatio 急剧攀升并阻塞 Vector 发射。【验证手段】对单标量广播整块直接用 Duplicate(dst, scalarVal, count)；对每行一个标量广播至 [rows, cols] 块时，将行标量集合先按每 32B block 组织后调用 Brcb 或 Broadcast<T, 2, 1>，并通过 msprof 确认无高 scalarRatio。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT32'],
    bottleneckType: 'compute_vector',
    tags: ['Brcb', 'Broadcast', 'Duplicate', '广播', 'scalarRatio', 'Vector'],
    source: 'CANN 9.3 Ascend C Broadcast API Guide',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'brcb_broadcast',
      dominantUnit: 'vector',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'ascend-vec-gather-scatter-vs-contiguous',
    collection: 'cann_static_specs',
    title: '规则连续向量计算与 Gather/Scatter 离散访存分离规范',
    content:
      '【硬件事实】DaVinci Vector 单元对连续内存（stride=1）具有最高吞吐，而 Gather / GatherMask / Scatter 等离散索引操作受限于 UB Bank 冲突与索引地址生成，吞吐显著低于规则算术指令。【失效边界】将索引查表（如 Embedding、MoE Token 路由重排）与重度逐元素计算混杂在逐索引循环中，会拖累整体向量流水线效率。【验证手段】采用“先 Gather 聚合至连续 UB 缓冲 -> 连续批量 Vector 计算 ->（如需）Scatter 写回”的两段式结构，或利用 GatherMask 硬件掩码压缩有效元素后再做连续向量化运算。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT32'],
    bottleneckType: 'compute_vector',
    tags: ['Gather', 'GatherMask', 'Scatter', '离散访存', '连续向量化', 'MoE'],
    source: 'Ascend 950 Architecture Whitepaper §4.1.2 & CANN 9.3 Gather API',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'gather_scatter_separation',
      dominantUnit: 'vector',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },

  // =========================================================================
  // 4. Cube 矩阵与融合算子 (6 条)
  // =========================================================================
  {
    id: 'ascend-cube-nd2nz-zn-layout',
    collection: 'cann_static_specs',
    title: 'MatMul ND→NZ / ZN 分形随路转换与分形步长规范',
    content:
      '【硬件事实】Cube 矩阵乘要求 L0A 为 FRACTAL_Z（row-major 分形 ZZ）、L0B 为 FRACTAL_ZN（col-major 分形 ZN），而外部张量通常为 ND 格式。CANN 8.5+/9.3 支持在 GM->L1（通过 Nd2NzParams）或 L1->L0A/L0B（LoadData2DParams / LoadDataWithTranspose）阶段由硬件随路完成分形重排，无需额外的纯 Vector 转置核函数。【失效边界】手动用 Vector 在 UB 内做大矩阵转置再写回 GM，会额外引入 1–2 倍 GM 读写（memoryAmplification > 2.0）；而 Nd2NzParams 中 ndNum/nValue/dValue/srcNdMatrixStride 配置错误则会引发矩阵分块错位。【验证手段】使用 Matmul<MatmulType<TPosition::GM, CubeFormat::ND, ...>> 自动随路转换或严格校验 Nd2NzParams 对齐 16x16（INT8 为 16x32）分形边界，并用 msprof 检查无多余 Vector 转置耗时。',
    operatorCategory: 'matmul',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8'],
    bottleneckType: 'compute_cube',
    tags: ['ND2NZ', 'FRACTAL_NZ', 'FRACTAL_Z', 'LoadData', 'Cube', '分形转换'],
    source: 'CANN 9.3 Ascend C Cube Data Movement Guide',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'cube_nd2nz_zn',
      dominantUnit: 'cube',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'ascend-cube-vector-cv-overlap',
    collection: 'cann_static_specs',
    title: '分离式 AIC/AIV 架构 Cube-Vector 流水重叠（CV-Overlap）规范',
    content:
      '【硬件事实】Ascend 910B 与 950DT 均采用 AIC (Cube) 与 AIV (Vector) 分离协同架构（950DT 为 1 AIC : 2 AIV 且支持核内直接数据交换）。在 Mix 融合算子中，AIC 负责 MatMul 并通过 Fixpipe 输出，AIV 负责后处理（如 Softmax/RMSNorm/Quant），二者通过双缓冲队列/Workspace 异步交叠执行（CV-Overlap）。【失效边界】若在每个小块上强同步等待 AIC 完成后再启动 AIV、或 AIV 完成前阻塞下一轮 AIC，会使总耗时退化为 T_cube + T_vector 串行之和，cubeUtil 与 vectorUtil 同时偏低。【验证手段】按 Ping-Pong 多块组织 AIC 与 AIV 间握手（如 CrossCoreSetFlag / CrossCoreWaitFlag 配合双槽位），使第 k 块的 Vector 处理与第 k+1 块的 Cube 计算并行，通过 msprof Timeline 观察 AIC 与 AIV 轨线高度重叠。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8'],
    bottleneckType: 'pipeline_bubble',
    tags: ['CV-Overlap', 'AIC', 'AIV', 'Mix算子', 'CrossCoreSetFlag', '流水重叠'],
    source: 'Ascend 950 Architecture Whitepaper §4.1.4 & CANN 9.3 Mix Kernel Guide',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'cube_vector_cv_overlap',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'ascend-cube-flash-attention-online-softmax',
    collection: 'cann_static_specs',
    title: 'FlashAttention 在线 Softmax 分块与 UB/L1 驻留规范',
    content:
      '【硬件事实】长序列 Attention 若将完整 [S_q, S_kv] 注意力得分矩阵落盘 GM，会产生 O(S^2) HBM 带宽瓶颈。利用 Ascend 融合算子将 Q 分块驻留、K/V 沿 S_kv 维循环分块流式搬入，在 AIC 完成 QK^T 后，AIV 在 UB 内按 FP32 执行 Online Softmax（动态更新局部 m_new = max(m_old, rowmax(S_cur))、校正因子 exp(m_old - m_new) 与累加分母 l_new），再将 P_cur 送入 AIC 计算 PV 并缩放累加至 O。【失效边界】若 S_kv 分块过大导致中间 S/P 矩阵超出 UB 容量，或 Online Softmax 校正因子未用 FP32 维护，会导致 UB 溢出或长序列下精度显著退化。【验证手段】按 UB 容量与 2 个 AIV 协同切分 B_r x B_c 分块（通常 64x64 或 128x128 的 16 倍数），全程 FP32 维护 m/l/O 累加态，最终写回前 Cast 降精度，并通过长序列双标杆验证。',
    operatorCategory: 'attention',
    dtypes: ['FP16', 'BF16', 'FP32'],
    bottleneckType: 'memory_gm_ub',
    tags: ['FlashAttention', 'OnlineSoftmax', 'CV融合', 'S^2消除', 'UB驻留', 'Attention'],
    source: 'Ascend 950 Architecture Whitepaper §4.1.4 & CANN 9.3 FlashAttention Design',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'flash_attention_online_softmax',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'ascend-cube-multi-op-fusion-gm-elim',
    collection: 'cann_static_specs',
    title: '多算子片上融合消除 GM 往返（memoryAmplification <= 1.1）规范',
    content:
      '【硬件事实】HBM/GM 带宽远低于片上 UB/L1 带宽。将连续的访存密集型算子（如 RMSNorm + Linear 输入量化、SwiGLU + FP8/INT8 Per-Token Quant、MatMul + Bias + GELU）拆分为多个独立 Kernel 时，中间张量每次写回再读出 GM 会成倍放大访存流量（memoryAmplification >= 2.0）。【失效边界】盲目拆分小算子导致算术强度跌破 Roofline 拐点，算子受限于 memory_gm_ub 而无法发挥算力峰值。【验证手段】将前驱输出直接保留在 UB/TBuf 或 Fixpipe 随路输出供后继阶段消费，确保中间张量零 GM 落盘，并通过 msprof 验证 memoryAmplification 接近 1.0 且总耗时显著低于独立算子之和。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8'],
    bottleneckType: 'memory_gm_ub',
    tags: ['算子融合', 'memoryAmplification', 'GM往返消除', 'SwiGLU', 'RMSNorm+Quant', 'Roofline'],
    source: 'CANN 9.3 Operator Fusion Best Practices',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'multi_op_fusion_gm_elim',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'ascend-cube-splitk-workspace-reduce',
    collection: 'cann_static_specs',
    title: '窄 M/N 大 K 矩阵乘 Split-K 并行切分与核间归约规范',
    content:
      '【硬件事实】当矩阵乘 M 与 N 较小（如 Decode 阶段 M=1..32）而 K 很大时，仅按 (M, N) 维切分产生的总块数远少于物理 AIC 核数（如 24/32/36 核），导致大量 AIC 核空闲。【失效边界】未启用 Split-K 时核利用率不足 20%，成为明显的长尾瓶颈。【验证手段】在 HostTiling 中识别 activeMNBlocks < coreNumAic 且 K 足够大时，启用 Split-K 将 K 维均匀拆分为 kSplitFactor 份分配给空闲 AIC 核并行计算部分和；各分片输出至 Workspace 或通过 FP32 SetAtomicAdd 累加（非确定性路径），确定性路径则由第二阶段 Vector 核按固定顺序归约 Workspace 并完成最终降精度写回。',
    operatorCategory: 'matmul',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8'],
    bottleneckType: 'compute_cube',
    tags: ['Split-K', 'MatMul', 'Decode', '窄矩阵', 'AIC利用率', 'Workspace'],
    source: 'CANN 9.3 Ascend C MatMul Split-K Tuning Guide',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'cube_splitk_reduce',
      dominantUnit: 'cube',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'ascend-cube-l1-reuse-swizzle',
    collection: 'cann_static_specs',
    title: 'MatMul L1 缓存复用与 M/N 维 Swizzle 分块调度规范',
    content:
      '【硬件事实】多核并行执行大矩阵乘时，若各 AIC 核按简单行优先顺序遍历 (mTile, nTile)，同一时刻所有核可能请求不同的 B 矩阵块导致 L2 Cache 颠簸与 HBM 重复读取。【失效边界】缺乏 L1 驻留复用与 Swizzle 调度会导致 MTE2 带宽成为瓶颈，cubeUtil 受制于数据供给而无法接近峰值。【验证手段】在 HostTiling 中配置合适的 L1 Ping-Pong 分块（使 A1/B1 在 L1 中被多个 K/N/M 子块复用），并对核间网格遍历采用蛇形/Z-order Swizzle（以 swizzleGroupSize 为组长），提高相邻核共享 L2 数据的命中率。',
    operatorCategory: 'matmul',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8'],
    bottleneckType: 'memory_gm_ub',
    tags: ['Swizzle', 'L1复用', 'L2缓存', 'Z-order', 'MatMul', 'MTE2'],
    source: 'CANN 9.3 Ascend C MatMul L1/L2 Locality Guide',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'cube_l1_reuse_swizzle',
      dominantUnit: 'cube',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },

  // =========================================================================
  // 5. 同步与 msprof 瓶颈处置映射 (6 条)
  // =========================================================================
  {
    id: 'ascend-sync-minimal-event-pairing',
    collection: 'cann_static_specs',
    title: '硬事件槽位资源管理（AllocEventID/ReleaseEventID）与最小化同步规范',
    content:
      '【硬件事实】Ascend AI Core 硬件硬事件（HardEvent，如 MTE2_V、V_MTE3、MTE3_MTE2）的可用 eventID 数量有限（典型为 8 个槽位：0–7）。每次 SetFlag 占用对应事件状态直到配对的 WaitFlag 消费完成。【失效边界】硬编码固定 eventID 导致多缓冲槽位互相覆盖、跨条件分支遗漏 WaitFlag、或同时申请超过硬件上限的事件 ID，均会造成硬件流水线永久挂起（Hang）或不可预测的数据竞争。【验证手段】严禁写死 magic number，统一通过 TPipe::AllocEventID<HardEvent::...>() 动态申请并在结束后 ReleaseEventID；优先使用 TQue 封装内置同步，仅在手动管理 TBuf 跨流水线依赖时使用精确配对的硬事件，并通过多轮压力运行与 msSanitizer 竞态检测验证零死锁。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'sync_overhead',
    tags: ['AllocEventID', 'ReleaseEventID', 'HardEvent', 'SetFlag', 'WaitFlag', '死锁', '事件槽位'],
    source: 'CANN 9.3 Ascend C Synchronization & Event Management Guide',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'minimal_event_pairing',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'ascend-msprof-memory-gm-ub-refactor',
    collection: 'cann_static_specs',
    title: 'msprof 瓶颈映射：memory_gm_ub（MTE 搬运墙）可执行重构手法',
    content:
      '【诊断特征】msprof 显示 mteRatio > 0.65、cubeUtil/vectorUtil 偏低，或 Roofline 处于内存带宽受限区且 memoryAmplification > 1.2。【可执行重构清单】1) 增大单次 UB tileLength 逼近安全上限（192KB/216KB/248KB 的 90%）以摊薄搬运次数；2) 合并短行多次小搬运为多行连续批搬运，消除 MTE2 启动延迟；3) 检查主路径是否误用 DataCopyPad，切回 32B 对齐 DataCopy 快路径；4) 将中间结果驻留 UB/TBuf 或 Fixpipe 融合，消除冗余 GM 写回与 Cast 往返；5) 核间采用 Swizzle 提升 L2 命中率。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8'],
    bottleneckType: 'memory_gm_ub',
    tags: ['msprof', 'memory_gm_ub', 'MTE搬运墙', '重构映射', 'Roofline', '带宽优化'],
    source: 'CANN 9.3 msprof Bottleneck-to-Action Playbook',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'msprof_memory_gm_ub',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'ascend-msprof-compute-vector-refactor',
    collection: 'cann_static_specs',
    title: 'msprof 瓶颈映射：compute_vector（向量算力受限）可执行重构手法',
    content:
      '【诊断特征】msprof 显示 vectorUtil 高位运行（或因 Bank 冲突虚高）、mteRatio 较低，算子耗时主要集中在 PIPE_V 阶段。【可执行重构清单】1) 排查 UB 缓冲区是否因偶数 32B block 跨度或同址读写引发 Bank Conflict，增加 32B padding 或错开 TBuf 偏移；2) 用 WholeReduceSum/BlockReduceSum/Brcb 等硬件归约/广播原语替换低效循环或标量操作；3) 减少冗余类型转换（如合并多次 Cast，仅在入口升 FP32、出口降精度）；4) 对可等价简化的数学表达式（如 Mul+Add 合并为 FMA/Muls+Adds、除法转倒数乘法）减少 Vector 指令发射数。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT32'],
    bottleneckType: 'compute_vector',
    tags: ['msprof', 'compute_vector', 'BankConflict', 'PIPE_V', '重构映射', '向量优化'],
    source: 'CANN 9.3 msprof Bottleneck-to-Action Playbook',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'msprof_compute_vector',
      dominantUnit: 'vector',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'ascend-msprof-compute-cube-refactor',
    collection: 'cann_static_specs',
    title: 'msprof 瓶颈映射：compute_cube（矩阵计算受限）可执行重构手法',
    content:
      '【诊断特征】msprof 显示 cubeUtil 接近平台上限或因分形未满载导致有效 FLOPS 低于预期，且算子以 MatMul/Conv 为主导。【可执行重构清单】1) 校准 TCubeTiling 中 baseM/baseN/baseK 为 16（INT8 为 16/32）的整数倍，尽量填满 L0A/L0B(64KB) 与 L0C(128KB/256KB) 提升单次分形计算密度；2) 开启 L1 Ping-Pong 双缓冲避免 Cube 等待 L0 数据装载；3) 对窄 M/N 场景启用 Split-K 消除 AIC 空闲核；4) 将 BiasAdd/激活/量化通过 Fixpipe 随路融合，避免额外计算周期。',
    operatorCategory: 'matmul',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8'],
    bottleneckType: 'compute_cube',
    tags: ['msprof', 'compute_cube', 'TCubeTiling', 'L0A', 'L0B', 'Split-K', '重构映射'],
    source: 'CANN 9.3 msprof Bottleneck-to-Action Playbook',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'msprof_compute_cube',
      dominantUnit: 'cube',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'ascend-msprof-sync-overhead-refactor',
    collection: 'cann_static_specs',
    title: 'msprof 瓶颈映射：sync_overhead（同步等待过重）可执行重构手法',
    content:
      '【诊断特征】msprof 显示流水线存在大量 wait/barrier 停顿、bubbleRatio 偏高且各单元（MTE2/Vector/Cube/MTE3）利用率均未打满。【可执行重构清单】1) 全量审计并删除冗余的 PipeBarrier<PIPE_ALL>()，仅在同流水线真正存在 RAW/WAW 依赖的指令之间保留精确的 PipeBarrier<PIPE_V>()；2) 检查是否在使用 TQue EnQue/DeQue（已内置硬事件）的同时叠加了重复的 SetFlag/WaitFlag；3) 在 CV-Overlap 场景扩大单次握手粒度，避免每计算一个极小分块就触发核间同步；4) 确认 BUFFER_NUM=2 已正确生效，使同步等待被计算时间完全掩盖。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'sync_overhead',
    tags: ['msprof', 'sync_overhead', 'PipeBarrier', 'PIPE_ALL', '流水气泡', '重构映射'],
    source: 'CANN 9.3 msprof Bottleneck-to-Action Playbook',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'msprof_sync_overhead',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'ascend-msprof-scalar-bound-refactor',
    collection: 'cann_static_specs',
    title: 'msprof 瓶颈映射：scalarRatio 过高（标量受限）可执行重构手法',
    content:
      '【诊断特征】msprof 显示 scalarRatio 显著偏高（如 > 0.15–0.20），Scalar 单元成为发射瓶颈，导致后续 Vector/MTE2 指令无法及时下发。【可执行重构清单】1) 将所有基于 shape 的除法、取模、核间切分逻辑全部下沉至 HostTiling 预计算并通过 TilingData 传入；2) 将内循环中不变的指针基址与跨度步长计算提取到循环外，改用增量偏移（offset += stride）代替乘法索引；3) 用 Vector 批量指令（如 Duplicate/Brcb/Add）替代核内标量 for 循环逐元素赋值；4) 使用 TilingKey 编译期特化模板消除热路径上的多分支 if/else 判断。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'pipeline_bubble',
    tags: ['msprof', 'scalarRatio', 'scalar_bound', 'HostTiling', 'TilingKey', '标量瓶颈', '重构映射'],
    source: 'CANN 9.3 msprof Bottleneck-to-Action Playbook',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      topic: 'msprof_scalar_bound',
      targetSoc: 'Ascend 910B / 950DT (dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
];

/**
 * 14 curated Ascend C / CANN common engineering anti-patterns.
 * Seeded directly into the `anti_patterns` collection so Stage 2 agents
 * can proactively avoid known correctness, precision, and performance traps.
 */
export const ASCEND_SEED_ANTI_PATTERNS: readonly RagDocument[] = [
  {
    id: 'ascend-ap-ub-oob-unaligned-sanitizer',
    collection: 'anti_patterns',
    title: '[反模式/memory_gm_ub] UB 越界或未 32B 对齐搬运触发 msSanitizer 报错',
    content:
      '症状: msSanitizer 报 illegal_read、illegal_write、out_of_bounds 或 misaligned_access 异常。\n尝试改动: 在非整除尾块或手动 UB 切片偏移时直接使用对齐后的 tileLength 调用 DataCopy，未校验剩余有效长度及 32B 地址对齐（offset * sizeof(T) % 32 == 0）。\n根因分析: DataCopy 要求源/目的地址与搬运字节数严格 32B 对齐且按对齐长度访问 GM，越界读取/写回会踩踏相邻张量或触发硬件对齐异常。应按有效长度截断并改用 DataCopyPad，或确保切片偏移为 32B 倍数。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'memory_gm_ub',
    tags: ['反模式', 'msSanitizer', 'illegal_read', 'misaligned_access', '32B对齐', 'DataCopyPad'],
    source: 'Ascend C Engineering Anti-Pattern Seed #1',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'ub_oob_unaligned', cannVersion: '8.5-9.3' },
  },
  {
    id: 'ascend-ap-fp16-large-reduce-eb-drift',
    collection: 'anti_patterns',
    title: '[反模式/compute_vector] FP16/BF16 直接做大维归约导致 EB 偏置或 RMSE 超标',
    content:
      '症状: 双标杆精度验证失败，出现大数吃小数、ErrorBalance (EB) 系统性偏置、RMSE 超标或 Softmax Exp 溢出产生 NaN/Inf。\n尝试改动: 为节省 UB 空间，直接在 FP16/BF16 LocalTensor 上执行长序列 ReduceSum、均值方差计算或 Softmax 指数归一化。\n根因分析: FP16 仅 10-bit 尾数（最大正数 65504）、BF16 仅 7-bit 尾数，连续累加和指数运算精度严重不足。必须在 UB 内 Cast 至 FP32 完成所有中间归约与归一化运算，仅在写回前 Cast 转回低精度。',
    dtypes: ['FP16', 'BF16'],
    bottleneckType: 'compute_vector',
    tags: ['反模式', 'FP16', 'BF16', 'FP32', 'ErrorBalance', 'RMSE', '精度漂移', 'ReduceSum'],
    source: 'Ascend C Engineering Anti-Pattern Seed #2',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'fp16_reduce_drift', cannVersion: '8.5-9.3' },
  },
  {
    id: 'ascend-ap-tail-unzeroed-reduce-poison',
    collection: 'anti_patterns',
    title: '[反模式/compute_vector] 非整除尾块未清零填充区导致 ReduceSum/ReduceMax 污染',
    content:
      '症状: 输入维度为 32B 对齐倍数时精度正确，但输入奇素数或非对齐长度时输出偶发错误甚至出现 NaN。\n尝试改动: 分配 32B 对齐的 UB 缓冲后，仅将有效元素搬入或未初始化尾部填充区，直接按对齐长度调用 WholeReduceSum / ReduceMax。\n根因分析: UB 缓冲可能残留上一轮计算的脏数据或 NaN，Vector 归约指令按对齐块读取时会将填充区纳入累加/求极值。必须在搬入前用中性元初始化（Sum 置 0、Max 置 -FLT_MAX）或使用 DataCopyPad 自动填中性元，并配合有效长度掩码。',
    operatorCategory: 'reduction',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT32'],
    bottleneckType: 'compute_vector',
    tags: ['反模式', '尾块污染', 'NaN', 'WholeReduceSum', 'ReduceMax', '中性元', '填充区'],
    source: 'Ascend C Engineering Anti-Pattern Seed #3',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'tail_unzeroed_poison', cannVersion: '8.5-9.3' },
  },
  {
    id: 'ascend-ap-blind-buffer-num-ub-oom',
    collection: 'anti_patterns',
    title: '[反模式/memory_gm_ub] 盲目增大 BUFFER_NUM 引发 UB OOM 编译或运行时失败',
    content:
      '症状: 编译报 Unified Buffer overflow，或运行时核函数初始化/执行失败。\n尝试改动: 试图通过将 TQue 的 BUFFER_NUM 设为 3 或 4，或同时放大 tileLength 与多个独立 TBuf 来强行隐藏延迟。\n根因分析: 单核 UB 总量严格受限（910B 为 192KB，950DT SIMD 约 248KB / SIMT 约 216KB），BUFFER_NUM 成倍放大所有输入/输出队列占用。通常 BUFFER_NUM=2 即足以掩盖 MTE2/MTE3 延迟，且必须在 HostTiling 中按实际对齐公式严格校核总 UB 占用 <= 安全上限。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'memory_gm_ub',
    tags: ['反模式', 'BUFFER_NUM', 'UB_OOM', '双缓冲', '192KB', '216KB', '248KB'],
    source: 'Ascend C Engineering Anti-Pattern Seed #4',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'blind_buffer_num_oom', cannVersion: '8.5-9.3' },
  },
  {
    id: 'ascend-ap-frequent-pipe-barrier-all',
    collection: 'anti_patterns',
    title: '[反模式/sync_overhead] 核内频繁 PipeBarrier<PIPE_ALL>() 导致流水线气泡暴增',
    content:
      '症状: 功能与精度均正确，但 msprof 显示 bubbleRatio 极高、cubeUtil/vectorUtil/mteRatio 全部低迷，性能远低于理论上限。\n尝试改动: 为排查或规避数据竞争，在核内循环每一步操作后无差别插入 PipeBarrier<PIPE_ALL>()。\n根因分析: PipeBarrier<PIPE_ALL>() 会强制排空并阻塞所有硬件流水线（MTE2/V/M/MTE3/S），彻底破坏异步并行与双缓冲重叠。应移除全局屏障，仅在同流水线内部存在依赖时使用 PipeBarrier<PIPE_V>()，跨流水线依赖交由 TQue 或精确的 SetFlag/WaitFlag 处理。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'sync_overhead',
    tags: ['反模式', 'PipeBarrier', 'PIPE_ALL', '流水线气泡', 'sync_overhead', '性能退化'],
    source: 'Ascend C Engineering Anti-Pattern Seed #5',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'frequent_pipe_barrier_all', cannVersion: '8.5-9.3' },
  },
  {
    id: 'ascend-ap-int32-offset-wraparound',
    collection: 'anti_patterns',
    title: '[反模式/memory_gm_ub] Host Tiling 与 Kernel 偏移使用 int32_t 导致大张量地址回绕',
    content:
      '症状: 小 Shape 测试全部通过，但大 Shape（总元素或字节偏移超过 2^31-1）时发生严重精度错误或 NPU 访存越界异常。\n尝试改动: 在 TilingData 字段及 Kernel 内计算 gmTensor[blockIdx * tileLength] 偏移时使用 int / int32_t 类型。\n根因分析: 两个 int32_t 相乘或累加超过 2GB 边界时会发生有符号溢出回绕，传入 SetGlobalBuffer 后指向非法或错误地址。所有全局偏移、步长乘积与元素总数必须统一采用 uint64_t / int64_t。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'memory_gm_ub',
    tags: ['反模式', 'int32_t溢出', 'uint64_t', '大张量', '地址回绕', 'HostTiling'],
    source: 'Ascend C Engineering Anti-Pattern Seed #6',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'int32_offset_wraparound', cannVersion: '8.5-9.3' },
  },
  {
    id: 'ascend-ap-aclnn-torchnpu-cheat-bypass',
    collection: 'anti_patterns',
    title: '[反模式/balanced] 调用 aclnn* 或 torch_npu 高层算子作弊绕过核实现',
    content:
      '症状: 自定义算子工程看似快速通过功能验证，但未真正实现 op_kernel Ascend C 算子逻辑或融合优化目标。\n尝试改动: 在算子执行路径或测试封装中直接转发调用现有的 aclnn* 两段式库函数或 torch_npu 高层算子拼接代替自研核函数。\n根因分析: 该做法属于绕过核实现的作弊行为，不仅无法实现算子融合消除 GM 往返（memoryAmplification 仍高），且违反自定义算子独立编译与硬件级调优交付规范。所有目标计算逻辑必须在 op_kernel Ascend C 代码中完成。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8'],
    bottleneckType: 'balanced',
    tags: ['反模式', 'aclnn作弊', 'torch_npu', '绕过核实现', 'op_kernel'],
    source: 'Ascend C Engineering Anti-Pattern Seed #7',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'aclnn_cheat_bypass', cannVersion: '8.5-9.3' },
  },
  {
    id: 'ascend-ap-datacopypad-mainpath-half-bw',
    collection: 'anti_patterns',
    title: '[反模式/memory_gm_ub] DataCopyPad 误用于整行 32B 对齐主路径导致 MTE2 带宽腰斩',
    content:
      '症状: 算子功能与 msSanitizer 均正常，但 msprof 显示 MTE2 带宽利用率远低于理论峰值，整体耗时偏慢 30%–50%。\n尝试改动: 为统一代码路径，在所有对齐与非对齐场景下全部使用 DataCopyPad 替代 DataCopy。\n根因分析: DataCopyPad 走非对齐字节掩码硬件通路，发射与传输效率显著低于 32B 突发对齐的 DataCopy 快路径。应将主路径（32B 对齐块）与尾块（非对齐部分）分离，主路径坚持使用 DataCopy。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'memory_gm_ub',
    tags: ['反模式', 'DataCopyPad', 'DataCopy', 'MTE2带宽', '快路径退化'],
    source: 'Ascend C Engineering Anti-Pattern Seed #8',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'datacopypad_mainpath_bw', cannVersion: '8.5-9.3' },
  },
  {
    id: 'ascend-ap-tque-missing-freetensor-deadlock',
    collection: 'anti_patterns',
    title: '[反模式/sync_overhead] TQue AllocTensor/DeQue 后遗漏 FreeTensor 导致队列死锁',
    content:
      '症状: 小数据量（tileNum <= BUFFER_NUM）时正常，一旦循环轮次增加或开启多核压力测试即出现核函数卡死（Hang）或 msSanitizer memory_leak。\n尝试改动: 在 Compute 或 CopyOut 阶段提前 return/continue，或忘记对已 DeQue 的 LocalTensor 调用 FreeTensor。\n根因分析: TQue 槽位有限，未归还的 Tensor 会耗尽队列深度，导致后续 AllocTensor 永久阻塞等待空闲槽位。必须保证每个 AllocTensor->EnQue->DeQue->FreeTensor 在所有分支上严格成对闭环。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'sync_overhead',
    tags: ['反模式', 'TQue', 'FreeTensor', '队列死锁', 'memory_leak', 'Hang'],
    source: 'Ascend C Engineering Anti-Pattern Seed #9',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'tque_missing_freetensor', cannVersion: '8.5-9.3' },
  },
  {
    id: 'ascend-ap-hardevent-mismatch-hang',
    collection: 'anti_patterns',
    title: '[反模式/sync_overhead] SetFlag/WaitFlag 硬事件不配对或槽位冲突导致硬件卡死',
    content:
      '症状: 算子执行超时卡死（NPU Hang），或高并发下偶发数据错乱。\n尝试改动: 手动管理 TBuf 同步时写死 eventID、在条件分支内仅执行了 SetFlag 而漏掉对应的 WaitFlag，或双缓冲两侧共用了同一 eventID。\n根因分析: 硬件事件槽位有限且要求严格一一对应，未消费的 SetFlag 会阻塞后续复用，而未触发的 WaitFlag 会无限期挂起流水线。必须使用 AllocEventID/ReleaseEventID 动态管理并确保双缓冲各槽位拥有独立事件 ID 与对称配对。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'sync_overhead',
    tags: ['反模式', 'SetFlag', 'WaitFlag', 'HardEvent', 'AllocEventID', '死锁'],
    source: 'Ascend C Engineering Anti-Pattern Seed #10',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'hardevent_mismatch_hang', cannVersion: '8.5-9.3' },
  },
  {
    id: 'ascend-ap-multicore-write-race',
    collection: 'anti_patterns',
    title: '[反模式/sync_overhead] 多核并发写回同一 GM 地址引发竞态踩踏',
    content:
      '症状: 单核结果正确，多核并行时输出随机波动，msSanitizer 报 race_or_core_overwrite。\n尝试改动: 多个 AI Core 同时对 GM 输出张量的重叠区域或同一归约目标地址执行非原子 DataCopy 写回。\n根因分析: 核间 MTE3 写回无自动互斥，直接覆盖会丢失其他核的更新。应通过 HostTiling 保证各核输出区间严格互不重叠（或至少按 32B 边界隔离），跨核归约则显式使用 SetAtomicAdd 或独立 Workspace 槽位二次归约。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT32'],
    bottleneckType: 'sync_overhead',
    tags: ['反模式', '多核踩踏', 'race_or_core_overwrite', 'SetAtomicAdd', 'msSanitizer'],
    source: 'Ascend C Engineering Anti-Pattern Seed #11',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'multicore_write_race', cannVersion: '8.5-9.3' },
  },
  {
    id: 'ascend-ap-scalar-loop-in-aicore',
    collection: 'anti_patterns',
    title: '[反模式/pipeline_bubble] 核内热循环使用标量逐元素读写或整型除法导致 scalarRatio 飙升',
    content:
      '症状: msprof 显示 scalarRatio > 0.25，Vector 与 MTE2 利用率均低，算子耗时与标量指令数成正比。\n尝试改动: 在 Kernel 内使用 for (int i = 0; i < len; ++i) 逐个通过 GetValue/SetValue 读写 UB，或在每轮内循环执行坐标除法与取模。\n根因分析: DaVinci 标量单元（PIPE_S）吞吐远低于 Vector（每拍 256B），逐元素标量操作与除法会严重阻塞向量指令下发。应将坐标除法下沉至 HostTiling，并将核内计算全部向量化（Add/Mul/Duplicate/Brcb/GatherMask）。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT32'],
    bottleneckType: 'pipeline_bubble',
    tags: ['反模式', 'scalarRatio', '标量循环', 'GetValue', 'SetValue', '整型除法'],
    source: 'Ascend C Engineering Anti-Pattern Seed #12',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'scalar_loop_aicore', cannVersion: '8.5-9.3' },
  },
  {
    id: 'ascend-ap-cube-unaligned-fractal-waste',
    collection: 'anti_patterns',
    title: '[反模式/compute_cube] MatMul 分块未对齐 16x16 分形或 L0C 非 FP32 累加导致算力与精度双输',
    content:
      '症状: MatMul 算子 cubeUtil 远低于预期，或大 K 累加时出现显著精度误差。\n尝试改动: TCubeTiling 的 baseM/baseN/baseK 设置为非 16 倍数（如 10/24），或尝试降低 L0C 累加精度。\n根因分析: Cube 单元硬件以 16x16（INT8 为 16x32）分形为基本计算粒度，非对齐分块会导致硬件填充无效计算且 L0A/L0B 空间利用率下降；同时 L0C 必须保持 FP32/INT32 累加并在 Fixpipe 阶段统一降精度写回。',
    operatorCategory: 'matmul',
    dtypes: ['FP16', 'BF16', 'INT8'],
    bottleneckType: 'compute_cube',
    tags: ['反模式', 'Cube', '分形对齐', '16x16', 'L0C', 'TCubeTiling'],
    source: 'Ascend C Engineering Anti-Pattern Seed #13',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'cube_unaligned_fractal', dominantUnit: 'cube', cannVersion: '8.5-9.3' },
  },
  {
    id: 'ascend-ap-bank-conflict-even-stride',
    collection: 'anti_patterns',
    title: '[反模式/compute_vector] UB 偶数 32B 跨度与同 Bank 原位操作引发严重 Bank Conflict',
    content:
      '症状: msprof 显示 vectorUtil 接近 100%，但实际算子吞吐远低于理论 Vector 峰值，存在大量硬件 stall。\n尝试改动: 二维小行跨度恰好为偶数个 32B block，或同一条 Vector 指令的 src0/src1/dst 起始地址落在相同的 UB Memory Bank 组内。\n根因分析: DaVinci Vector 单元并发访问多个 32B UB Bank，步长或基址落入同 Bank 组会引发串行化访存冲突（Bank Conflict）。应对二维行跨度增加 32B padding 对齐为奇数个 block，并在 TBuf 中错开操作数的 Bank 偏移。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT32'],
    bottleneckType: 'compute_vector',
    tags: ['反模式', 'BankConflict', '32B_Bank', 'vectorUtil虚高', 'UB布局', 'padding'],
    source: 'Ascend C Engineering Anti-Pattern Seed #14',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'bank_conflict_even_stride', dominantUnit: 'vector', cannVersion: '8.5-9.3' },
  },
];
