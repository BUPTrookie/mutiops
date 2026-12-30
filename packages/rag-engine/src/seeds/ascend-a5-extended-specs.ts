import type { RagDocument } from '@multiops/contracts';

const SEED_TIMESTAMP = '2026-01-01T00:00:00.000Z';

/**
 * 10 curated Ascend C / CANN 8.5–9.3 / Ascend 910B & 950DT (dav-3510)
 * operator-agnostic static engineering specifications, trimmed to the
 * high-value A2/A5 practices retained after the 2026-12 seed review.
 */
export const ASCEND_EXTENDED_STATIC_SPECS: readonly RagDocument[] = [
  // =========================================================================
  // 1. A5 / dav-3510 & CANN 9.3 工程与编译规范 (4 条)
  // =========================================================================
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
  // 2. UB 内存与对齐搬运 (2 条)
  // =========================================================================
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

  // =========================================================================
  // 3. Vector 计算与归约 (4 条)
  // =========================================================================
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

];

/**
 * 2 curated Ascend C / CANN common engineering anti-patterns retained after
 * the 2026-12 seed review.
 * Seeded directly into the `anti_patterns` collection so Stage 2 agents
 * can proactively avoid known correctness, precision, and performance traps.
 */
export const ASCEND_SEED_ANTI_PATTERNS: readonly RagDocument[] = [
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
