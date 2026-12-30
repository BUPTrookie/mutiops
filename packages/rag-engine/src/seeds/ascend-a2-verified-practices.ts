import type { HardwareMechanismEntry, RagDocument } from '@multiops/contracts';

const CREATED_AT = '2026-12-30T00:00:00.000Z';
const PROBE_EXECUTED_AT = '2026-12-30T00:00:00.000Z';

function a2Metadata(
  topic: string,
  measuredEvidence: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    kernelLanguage: 'ascendc',
    topic,
    verifiedOnSilicon: true,
    verifiedSoc: 'Ascend910B3',
    verifiedCannVersion: '9.2.0',
    measuredEvidence,
    ...extra,
  };
}

const A2_SOURCE = 'Ascend A2 silicon-verified probes (Ascend910B3 / CANN 9.2.0)';

/**
 * Ascend A2 (Ascend910B3 / dav-c220 / CANN 9.2.0) silicon-verified static
 * specifications. Only probe items that passed compile, numeric verification
 * and their pre-declared benefit gate are included here.
 */
export const ASCEND_A2_VERIFIED_STATIC_SPECS: readonly RagDocument[] = [
  {
    id: 'ascend-a2-tpipe-global-pointer-scalar',
    collection: 'cann_static_specs',
    title: '[A2实测/标量开销] 将 TPipe 声明在 __global__ 局部并经指针传入子结构可显著降低 aiv_scalar_time',
    content:
      '规范: 在 Ascend C 内核中，优先在 __global__ 函数体内声明 TPipe 局部对象，将其指针传入队列/缓冲初始化辅助结构，而不是把 TPipe 作为类成员随对象构造。\n实测数据: Ascend910B3 / CANN 9.2.0，同一 64MB GM→UB→Vector Add 流程（4096 次 tile、双缓冲队列），A（TPipe 作为类成员）与 B（__global__ 局部 TPipe 指针传入）数值输出完全一致；msprof op 三次稳态中位数：aiv_scalar_time 381.13 us → 299.98 us（下降 21.29%），Task Duration 747.32 us → 747.88 us（基本持平，+0.08%），aiv_vec_time 与 aiv_mte2_time 基本不变。\n适用与边界: 标量发射、循环控制或结构体构造开销占比较高的向量/搬运流水内核；total duration 由 MTE2 主导时收益主要体现在标量侧，不会自动转化为端到端加速。',
    operatorCategory: 'general',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'balanced',
    targetSoc: 'Ascend910B3',
    cannVersion: '9.2.0',
    tags: ['A2实测', 'Ascend910B3', 'TPipe', 'scalar_time', 'AscendC', '标量开销'],
    source: A2_SOURCE,
    createdAt: CREATED_AT,
    metadata: a2Metadata(
      'a2_tpipe_global_pointer_scalar',
      'P1 A/B n=3 msprof op medians on Ascend910B3 CANN 9.2.0: aiv_scalar_time 381.13 -> 299.98 us (-21.29%), Task Duration 747.32 -> 747.88 us (+0.08%, flat), outputs identical hash 0a2ad77bc8dfe383, verify=true.',
    ),
  },
  {
    id: 'ascend-a2-datacopy-chunk-saturation',
    collection: 'cann_static_specs',
    title: '[A2实测/memory_gm_ub] 64MB GM→UB 流式搬运需使用 16KB–32KB 大块 DataCopy，2KB 小块带宽严重不足',
    content:
      '规范: 连续 64MB GM→UB 流式搬运时，单次 DataCopy 传输块应尽量增大到 16KB–32KB；本机实测 2KB 块仅能达到约 11.7–12.2 GB/s，4KB/8KB/16KB 分别为约 20.7/38.7/62.5 GB/s，32KB 达到约 96.7 GB/s 饱和平台。\n实测数据: 固定读取 65536KB，A2 910B3 / CANN 9.2.0 三次稳态中位数：2KB 耗时 5332.92 us、4KB 3020.84 us、8KB 1616.16 us、16KB 1000.60 us、32KB 647.08 us；32KB 相比 2KB 耗时下降 87.87%（8.24 倍），aiv_gm_to_ub_bw 由 11.72 GB/s 提升至 96.67 GB/s（+724.7%），远超 15% 门槛。\n适用与边界: 大块连续搬运或可合并为连续块的高维张量；小块搬运受每次 MTE2 发射/同步开销限制。若数据布局本身离散，应按可用连续长度与 UB 预算选取最大块，并确认 32B 对齐与队列缓冲容量。',
    operatorCategory: 'general',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'memory_gm_ub',
    targetSoc: 'Ascend910B3',
    cannVersion: '9.2.0',
    tags: ['A2实测', 'Ascend910B3', 'DataCopy', 'MTE2', 'chunk', '带宽饱和', 'memory_gm_ub'],
    source: A2_SOURCE,
    createdAt: CREATED_AT,
    metadata: a2Metadata(
      'a2_datacopy_chunk_saturation',
      'P4 n=3 msprof op medians on Ascend910B3 CANN 9.2.0, fixed 65536KB GM->UB: Task Duration 2KB=5332.92us, 4KB=3020.84us, 8KB=1616.16us, 16KB=1000.60us, 32KB=647.08us; 32KB vs 2KB -87.87% (8.24x), aiv_gm_to_ub_bw 11.72->96.67 GB/s (+724.7%); all chunk variants verify=true.',
    ),
  },
  {
    id: 'ascend-a2-strided-datacopyparams-scalar',
    collection: 'cann_static_specs',
    title: '[A2实测/memory_gm_ub] 二维跨步小行批量搬运使用单个 DataCopyParams 替代 16 次循环 DataCopy 降低标量开销 35.7%',
    content:
      '规范: 当需要搬运多行、每行连续 2KB、行间存在固定间隔的数据时，使用单个 DataCopy 配合 DataCopyParams{blockCount=16, blockLen=64, srcStride=448, dstStride=0} 一次发射，替代在循环中调用 16 次 DataCopy 逐行搬运。\n实测数据: Ascend910B3 / CANN 9.2.0，128 个 batch、每 batch 16 行×2KB；A（16 次循环 DataCopy）与 B（单次 strided DataCopyParams）输出完全一致（hash d4b893014c5a2383）。三次稳态中位数：aiv_scalar_time 16.28 us → 10.47 us（下降 35.68%，达到 ≥30% 门槛），Task Duration 42.92 us → 43.48 us（+1.31%，基本持平略慢），aiv_mte2_active_bw 95.28 → 94.71 GB/s。\n适用与边界: 行宽是 32B block 整数倍、行间跨步固定且可放入 16-bit DataCopyParams 字段范围的批量搬运；该优化主要减少标量发射开销而非提升持续带宽，MTE2 已成为唯一瓶颈时端到端 duration 可能基本不变。',
    operatorCategory: 'general',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'memory_gm_ub',
    targetSoc: 'Ascend910B3',
    cannVersion: '9.2.0',
    tags: ['A2实测', 'Ascend910B3', 'DataCopyParams', 'strided', 'scalar_time', 'AscendC', 'memory_gm_ub'],
    source: A2_SOURCE,
    createdAt: CREATED_AT,
    metadata: a2Metadata(
      'a2_strided_datacopyparams_scalar',
      'P5 A(loop16) vs B(single strided DataCopyParams) n=3 msprof op medians on Ascend910B3 CANN 9.2.0: aiv_scalar_time 16.28 -> 10.47 us (-35.68%, meets >=30% gate), Task Duration 42.92 -> 43.48 us (+1.31%, flat), outputs identical hash d4b893014c5a2383, verify=true.',
    ),
  },
  {
    id: 'ascend-a2-counter-vector-mask-tail',
    collection: 'cann_static_specs',
    title: '[A2实测/compute_vector] SetMaskCount + SetVectorMask COUNTER 处理非整块尾长，15000 half 单条 Add 耗时下降 7.6%',
    content:
      '规范: 处理非 128B/256B 整块长度的向量运算（如 15000 个 half、总缓冲 15008 个 half）时，可使用 SetMaskCount() 配合 SetVectorMask<half, MaskMode::COUNTER>(0, 15000)，以单条带 MASK_PLACEHOLDER 的 Add 覆盖全部有效元素，避免将 15000 拆成 117 个完整 block 加 24 元素尾块两条指令；结束后调用 SetMaskNorm() 与 ResetMask() 恢复默认掩码模式。\n实测数据: Ascend910B3 / CANN 9.2.0，15000 half 有效元素、100 轮 Add。三次稳态中位数：Task Duration 18.86 us → 17.42 us（下降 7.64%，达到 ≥5% 门槛），aiv_vec_time 16.63 us → 15.42 us（下降 7.30%），aiv_time 18.34 us → 16.88 us（下降 7.94%）；结果 active 部分 half 位模式 0x5A48、tail 填充部分 0x3C00，两版本完全一致。\n适用与边界: 向量元素数量不能整除向量寄存器宽度且尾块处理会导致额外指令/分支的场景；需确认未激活 lane 不被误写（本探针验证 tail 保持原值），并在退出该段前恢复 MaskNorm 与 ResetMask 以免影响后续指令。',
    operatorCategory: 'general',
    dtypes: ['FP16', 'BF16', 'FP32'],
    bottleneckType: 'compute_vector',
    targetSoc: 'Ascend910B3',
    cannVersion: '9.2.0',
    tags: ['A2实测', 'Ascend910B3', 'SetMaskCount', 'SetVectorMask', 'MaskMode::COUNTER', '尾块', 'compute_vector'],
    source: A2_SOURCE,
    createdAt: CREATED_AT,
    metadata: a2Metadata(
      'a2_counter_vector_mask_tail',
      'P7 A(normal 117 blocks + 24 tail split) vs B(SetMaskCount + SetVectorMask<half,COUNTER>(0,15000)) n=3 msprof op medians on Ascend910B3 CANN 9.2.0: Task Duration 18.86 -> 17.42 us (-7.64%), aiv_vec_time 16.63 -> 15.42 us (-7.30%), active bits 0x5A48 and tail bits 0x3C00 identical, verify=true.',
    ),
  },
  {
    id: 'ascend-a2-cann92-bt-fixpipe-api',
    collection: 'cann_static_specs',
    title: '[A2实测/API审计] CANN 9.2 dav-c220 的 BT/Fixpipe Buffer 路由、Fixpipe 参数与 cmatrixInitVal 归属',
    content:
      '规范: 基于 CANN 9.2.0 dav-c220 头文件核对：TPosition::C2 映射到 Hardware::BIAS（BiasTable/BT），TPosition::C2PIPE2GM 映射到 Hardware::FIXBUF（Fixpipe Buffer），并不存在独立的“FP Buffer”。LocalTensor 的 DataCopy 提供 L1(C1)→BT(C2) 的 DataCopyL12BTImpl/copy_cbuf_to_bt（非 3510 上 BT blockLen 以 64B 为单位，目的 64B 对齐、源 32B 对齐）以及 L1(A1/B1/C1)→FB(C2PIPE2GM) 的 DataCopyL12FBImpl/copy_cbuf_to_fbuf（blockLen 以 128B 为单位，目的 128B 对齐、源 32B 对齐）；LocalTensor DataCopy 路径中没有直接从 GM 搬运到 BT/FB 的通路。\nFixpipe 签名: dav-c220 当前公开接口使用 FixpipeParamsV220（字段包括 nSize、mSize、srcStride、dstStride、quantPre、deqScalar、ndNum、srcNdStride、dstNdStride、reluEn、unitFlag、isChannelSplit 等），提供 L0C→L1 与 L0C→GM 的 Fixpipe 模板重载及带 LocalTensor<uint64_t> cbufWorkspace 的反量化重载；SetFixPipeConfig 支持传入位于 FIXBUF（C2PIPE2GM）或 L0C 的预量化/ReLU 数据。FixpipeParamsV220 中没有 cmatrixInitVal 字段；cmatrixInitVal 与 cmatrixSource 属于 MmadParams，分别控制 L0C 累加初值是否清零与 C 矩阵是否来自 bias table，Mmad 接口为 Mmad(dst, fm, filter, mmadParams) 及其 bias 重载。\n适用与边界: Ascend 910B3 / dav-c220 / CANN 9.2.0；FixpipeParamsArch3510 为 3510 架构参数（含 preReluMode、dualDstCtl 等），FixpipeParamsM300/M310 是 FixpipeParamsV220 的别名。移植到其他架构时须按对应头文件重新确认字段与单位。',
    operatorCategory: 'general',
    dtypes: ['FP16', 'BF16', 'FP32'],
    bottleneckType: 'balanced',
    targetSoc: 'Ascend910B3',
    cannVersion: '9.2.0',
    tags: ['A2实测', 'Ascend910B3', 'CANN9.2', 'TPosition::C2', 'C2PIPE2GM', 'FIXBUF', 'FixpipeParamsV220', 'MmadParams', 'cmatrixInitVal'],
    source: A2_SOURCE,
    createdAt: CREATED_AT,
    metadata: a2Metadata(
      'a2_cann92_bt_fixpipe_api',
      'P9d CANN 9.2.0 dav-c220 header audit compiled in probe build on Ascend910B3: C2 maps to Hardware::BIAS/BT, C2PIPE2GM maps to Hardware::FIXBUF/Fixpipe Buffer; LocalTensor DataCopy routes L1->BT (64B blockLen unit) and L1->FB (128B unit), no GM->BT/FB direct route; FixpipeParamsV220 has no cmatrixInitVal, which belongs to MmadParams along with cmatrixSource; verify=true.',
    ),
  },
  {
    id: 'ascend-a2-compact-tilingdata-behavior',
    collection: 'cann_static_specs',
    title: '[A2实测/tiling] 紧凑同宽分组 TilingData 结构将 sizeof 从 40B 降至 32B，且核内指针重赋值与 GM 写回行为已实测',
    content:
      '规范: 设计 TilingData 时集中同宽度字段（uint64_t 字段放一起、uint32_t 字段放一起、uint8_t 字段放一起），避免宽窄字段交替引入填充字节。实测松散结构 {uint32_t blockDim; uint8_t mode; uint64_t workspaceSize; uint32_t m; uint8_t flags; uint64_t n; uint32_t k} 的 sizeof 为 40B，而紧凑结构 {uint64_t workspaceSize; uint64_t n; uint32_t m; uint32_t k; uint8_t mode; uint8_t flags} 的 sizeof 为 32B，减少 8B（20%）。\n核内行为: Ascend910B3 / CANN 9.2.0 下，__global__ 内核形参中的 __gm__ TilingData* 可以重新赋值给另一段 GM 地址并正常读取新字段（重赋值后读到 blockDim=8、m=1024）；内核直接写 __gm__ TilingData 字段（td->k=999）在内核结束后对 Host 可见并持久化；仅在 LocalTiling 局部副本上修改（workspaceSize+1234）不会自动写回输入 GM 结构，输入结构保持原值（4096 保持不变）。\n适用与边界: 减少 TilingData 体积、改善默认寄存器/栈布局；若需内核修改 tiling 并让 Host 看到结果，必须显式写回 GM 同一地址。P3 的 512B 偏移探针未通过收益门槛，因此本条目不包含任何基于 512B 地址对齐的性能结论。',
    operatorCategory: 'general',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'balanced',
    targetSoc: 'Ascend910B3',
    cannVersion: '9.2.0',
    tags: ['A2实测', 'Ascend910B3', 'TilingData', 'sizeof', '对齐', 'GM可见性', '指针重赋值'],
    source: A2_SOURCE,
    createdAt: CREATED_AT,
    metadata: a2Metadata(
      'a2_compact_tilingdata_behavior',
      'P10 probe on Ascend910B3 CANN 9.2.0: sizeof(LooseTiling)=40B vs sizeof(CompactTiling)=32B (-8B, 20%); pointer reassignment read blockDim=8/m=1024; GM td->k=999 persisted and visible; local copy workspaceSize=5330 not visible in GM compact tiling (4096 unchanged); verify=true.',
    ),
  },
];

/**
 * Ascend A2 silicon-verified refactoring experiences retained only when
 * their measured gain passed the probe threshold.
 */
export const ASCEND_A2_VERIFIED_EXPERIENCES: readonly RagDocument[] = [
  {
    id: 'ascend-a2-exp-block-whole-reduce',
    collection: 'refactor_experiences',
    title: '[A2实测/compute_vector] 256 元素 FP32 连续归约：BlockReduceSum(4×64)+WholeReduceSum 明显快于纯 Whole 与三重 Block',
    content:
      '模式: 对 256 个连续 FP32 元素做行内归约时，先用 BlockReduceSum<float>(t0, src, 4, 64, 1, 1, 8) 将 256 个元素按 4 个 block 归约到中间缓冲，再对 32 个中间结果执行 WholeReduceSum<float> 得到标量，比两级 WholeReduceSum 或三级 BlockReduceSum 更快。\n初始瓶颈: compute_vector 归约指令发射与中间结果整理占主导，1000 轮重复归约场景标量与向量流水均受限。\n重构动作: 选择 BlockReduceSum(4×64) + WholeReduceSum(32) 的两级归约树，并在每级之间加入必要的 PIPE_V 依赖同步；避免纯 WholeReduceSum 两级串联与 3 级 BlockReduceSum 的额外指令/屏障成本。\n实测数据: Ascend910B3 / CANN 9.2.0，256 个 FP32、1000 轮。三次稳态中位数：A（BlockReduceSum+WholeReduceSum）Task Duration 45.10 us；B（2×WholeReduceSum）62.52 us；C（3×BlockReduceSum）60.28 us。A 比 B 快 27.86%、比 C 快 25.18%（均超过 ≥10% 冠军门槛）；三者每个 round 的规约结果均为 32896.0，verify=true。\n注意事项: 归约指令对中间 buffer 宽度、mask 与重复参数敏感，未激活 lane 不应作为有效结果；该结论针对 256 元素单行 FP32 归约，其他长度应先实测归约树层级。',
    operatorCategory: 'reduction',
    dtypes: ['FP32'],
    bottleneckType: 'compute_vector',
    targetSoc: 'Ascend910B3',
    cannVersion: '9.2.0',
    tags: ['refactor', 'A2实测', 'Ascend910B3', 'BlockReduceSum', 'WholeReduceSum', 'reduction', 'compute_vector'],
    source: A2_SOURCE,
    createdAt: CREATED_AT,
    metadata: a2Metadata(
      'a2_block_whole_reduce_tree',
      'P8 n=3 msprof op medians on Ascend910B3 CANN 9.2.0, 256 FP32 x 1000 rounds: A(BlockReduceSum 4x64 + WholeReduceSum 32)=45.10us, B(2xWholeReduceSum)=62.52us (+38.6%), C(3xBlockReduceSum)=60.28us (+33.7%); champion A 27.86% faster than B and 25.18% faster than C; all rounds=32896.0, verify=true.',
      {
        refactorAction: '采用 BlockReduceSum(4×64) + WholeReduceSum(32) 两级归约树替代纯 Whole 两级或三重 Block 方案。',
        architectureSummary: '单 AIV Vector 流水，中间结果驻留 UB。',
        inputShapeSummary: '256 FP32 连续元素 × 1000 轮',
      },
    ),
  },
  {
    id: 'ascend-a2-exp-cfg-mdl-cube',
    collection: 'refactor_experiences',
    title: '[A2实测/compute_cube] 2048³ FP16→FP32 Cube 矩阵乘使用 CFG_MDL 较 CFG_NORM 耗时下降 10.6%',
    content:
      '模式: 在 Ascend 910B3 单 AIC 上执行 M=N=K=2048 的 FP16 输入、FP32 输出矩阵乘时，MatmulImpl 使用 CFG_MDL 模板配置相比 CFG_NORM 获得更低的总耗时与更高的 Cube 利用率。\n初始瓶颈: compute_cube 流水与 Fixpipe 写回占比高，CFG_NORM 下 aic_cube_ratio 约 0.779、aic_fixpipe_ratio 约 0.206。\n重构动作: 将 MatmulImpl 模板配置由 CFG_NORM 切换为 CFG_MDL，并保持相同 Host Tiling（M=N=K=2048、单核、baseM/N/K=128/256/64、depthB1=4）与相同的 GM 输出写回流程。\n实测数据: 三次稳态中位数：CFG_NORM Task Duration 1599.92 us，CFG_MDL 1430.04 us（下降 10.62%）；aic_cube_ratio 0.779 → 0.832，aic_fixpipe_ratio 0.206 → 0.074，GM_to_L1_datas 188928KB → 196608KB（+4.06%）。两种配置输出均与 2048.0 完全一致（max_abs_diff=0、mismatches=0、verify=true）。\n注意事项: 仅覆盖单 AIC、2048³ FP16→FP32 场景；切换配置前应确认输出数值与溢出行为一致，多核/其他 shape 需重新实测。',
    operatorCategory: 'matmul',
    dtypes: ['FP16', 'FP32'],
    bottleneckType: 'compute_cube',
    targetSoc: 'Ascend910B3',
    cannVersion: '9.2.0',
    tags: ['refactor', 'A2实测', 'Ascend910B3', 'CFG_MDL', 'CFG_NORM', 'MatmulImpl', 'compute_cube'],
    source: A2_SOURCE,
    createdAt: CREATED_AT,
    metadata: a2Metadata(
      'a2_cfg_mdl_cube',
      'P9a n=3 msprof op medians on Ascend910B3 CANN 9.2.0, single AIC M=N=K=2048 FP16->FP32: CFG_NORM Task Duration 1599.92us vs CFG_MDL 1430.04us (-10.62%); aic_cube_ratio 0.779->0.832; aic_fixpipe_ratio 0.206->0.074; max_abs_diff=0, mismatches=0, verify=true.',
      {
        refactorAction: '将 MatmulImpl 配置从 CFG_NORM 切换为 CFG_MDL，保持相同 Tiling 与精度验证。',
        architectureSummary: '单 AIC Cube 流水，FP16 输入 FP32 输出。',
        inputShapeSummary: '[2048, 2048] x [2048, 2048] FP16 -> FP32',
      },
    ),
  },
];

/**
 * Ascend A2 silicon-verified anti-patterns. Only configurations that
 * demonstrably regressed in a passing probe are recorded.
 */
export const ASCEND_A2_VERIFIED_ANTI_PATTERNS: readonly RagDocument[] = [
  {
    id: 'ascend-a2-ap-basic-block-128x128x128',
    collection: 'anti_patterns',
    title: '[反模式/compute_cube] A2 910B3 单核 2048³ Cube 矩阵乘使用 [128,128,128] 基本块导致耗时与 L1 搬运量显著上升',
    content:
      '症状: 2048×2048×2048 FP16→FP32 单 AIC 矩阵乘，将 Cube 基本块从默认 [128,256,64] 改为 [128,128,128] 后，Task Duration 由 1620.04 us 恶化到 1981.06 us（+22.29%），GM_to_L1_datas 由 188928KB 增加到 246784KB（+30.62%），aic_cube_ratio 由 0.762 降至 0.633。\n尝试改动: 通过 Host Tiling SetFixSplit(128,128,128) 强制 baseM=128、baseN=128、baseK=128（对应 depthA1=8），期望更均衡的基本块带来更高 Cube 利用率。\n根因分析: [128,128,128] 相比 [128,256,64] 降低单次 L1→L0A/L0B 分块复用度，depthA1 从 16 降到 8，导致 A/B 矩阵从 GM 重新加载到 L1 的次数增加（GM_to_L1_datas +30.62%），MTE2/MTE1 与 Fixpipe 流水无法掩盖额外搬运，最终端到端耗时回退。\n修复建议: 在 Ascend 910B3 2048³ 场景优先保留 [128,256,64]（或与工作集匹配的 M/N 大块 + 较小 K），通过实测 GM_to_L1_datas 与 aic_cube_ratio 再决定是否调整分块；不要仅凭直觉把三轴改成相同边长。',
    operatorCategory: 'matmul',
    dtypes: ['FP16', 'FP32'],
    bottleneckType: 'compute_cube',
    failureClass: 'perf_regression',
    targetSoc: 'Ascend910B3',
    cannVersion: '9.2.0',
    remediation: '回退到 [128,256,64] 或基于实测 GM→L1 搬运量重新选择 basic block。',
    tags: ['反模式', 'A2实测', 'Ascend910B3', 'SetFixSplit', 'basic_block', 'compute_cube', 'perf_regression'],
    source: A2_SOURCE,
    createdAt: CREATED_AT,
    metadata: a2Metadata(
      'a2_basic_block_128x128x128_regression',
      'P9b n=3 msprof op medians on Ascend910B3 CANN 9.2.0, single AIC M=N=2048 K=2048 FP16->FP32: [128,256,64] Task Duration 1620.04us vs [128,128,128] 1981.06us (+22.29%); GM_to_L1_datas 188928KB -> 246784KB (+30.62%); aic_cube_ratio 0.762 -> 0.633; depthA1 16 vs 8; both verify=true (max_abs_diff=0, mismatches=0).',
    ),
  },
];

function a2HwEntry(input: {
  id: string;
  title: string;
  mechanism: string;
  applicability: string[];
  triggerSymptoms: string[];
  minimalExample: string;
  limitations: string[];
  tags: string[];
  probeId: string;
  command: string;
  metrics: Record<string, number>;
  logExcerpt: string;
  measuredEvidence: {
    metric: string;
    before: number;
    after: number;
  };
}): HardwareMechanismEntry {
  return {
    id: input.id,
    arch: 'dav-c220',
    soc: 'Ascend910B3',
    cannVersion: '9.2.0',
    title: input.title,
    mechanism: input.mechanism,
    applicability: input.applicability,
    triggerSymptoms: input.triggerSymptoms,
    minimalExample: input.minimalExample,
    limitations: input.limitations,
    measuredEvidence: {
      metric: input.measuredEvidence.metric,
      before: input.measuredEvidence.before,
      after: input.measuredEvidence.after,
      device: 'Ascend910B3',
      command: input.command,
    },
    probeResult: {
      probeId: input.probeId,
      passed: true,
      command: input.command,
      device: 'Ascend910B3',
      cannVersion: '9.2.0',
      metrics: input.metrics,
      logExcerpt: input.logExcerpt,
      executedAt: PROBE_EXECUTED_AT,
    },
    status: 'certified',
    lintWarnings: [],
    review: {
      reviewer: 'human',
      verdict: 'certified',
      operatorAgnostic: true,
      zeroSourceLeak: true,
      evidenceSufficient: true,
      reason:
        'Operator-agnostic dav-c220 mechanism verified by three-launch msprof op medians on Ascend910B3 with CANN 9.2.0.',
      reviewedAt: CREATED_AT,
    },
    provenance: { derivedFrom: 'human', author: 'multiops-curated-kb' },
    tags: ['mechanism', 'hw-kb', 'a2-verified', 'Ascend910B3', 'dav-c220', ...input.tags],
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
  };
}

/**
 * Ascend A2 (Ascend910B3 / dav-c220 / CANN 9.2.0) hardware mechanisms
 * certified from silicon probes that passed their benefit gates.
 */
export const ASCEND_A2_VERIFIED_HW_MECHANISMS: readonly HardwareMechanismEntry[] = [
  a2HwEntry({
    id: 'hw-a2-mte2-datacopy-chunk-saturation',
    title: 'Ascend 910B3（dav-c220）MTE2 GM→UB 搬运块粒度与带宽饱和机制',
    mechanism:
      'Ascend 910B3 的 AIV MTE2 通过 GM→UB 数据搬运通路读取流式数据。单次 DataCopy 传输块过小时，每次搬运的发射/同步与突发效率受限：固定 64MB 流量下，2KB 块仅约 11.7 GB/s，随块增大到 4/8/16KB 分别约 20.7/38.7/62.5 GB/s，32KB 达到约 96.7 GB/s。块大小达到 32KB 时接近该搬运模式的带宽平台，相比 2KB 块耗时从 5332.92 us 降到 647.08 us（8.24 倍），证明该通路的主要瓶颈是单次搬运块粒度而非总数据量。',
    applicability: [
      '连续或可合并的大块 GM→UB 流式搬运',
      'Vector 内核单次 tile 搬运尺寸选择',
      'MTE2 带宽利用率偏低的 memory_gm_ub 场景',
    ],
    triggerSymptoms: [
      'aiv_mte2_ratio 接近 100% 但 aiv_gm_to_ub_bw 远低于峰值',
      '小 tile 循环导致 aiv_scalar_time 与搬运发射开销升高',
      '增大 DataCopy 单次长度后总耗时显著下降',
    ],
    minimalExample: [
      '#include "kernel_operator.h"',
      'using namespace AscendC;',
      '',
      '__global__ __aicore__ void stream_copy_kernel(GM_ADDR xAddr) {',
      '    KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);',
      '    if (GetBlockIdx() != 0) return;',
      '    TPipe pipe;',
      '    TBuf<TPosition::VECCALC> buf;',
      '    pipe.InitBuffer(buf, 32768);',
      '    LocalTensor<float> ub = buf.Get<float>();',
      '    GlobalTensor<float> xGm;',
      '    xGm.SetGlobalBuffer((__gm__ float*)xAddr);',
      '    constexpr int32_t CHUNK_FLOATS = 8192;',
      '    for (int32_t off = 0; off < 64 * 1024 * 256; off += CHUNK_FLOATS) {',
      '        DataCopy(ub, xGm[off], CHUNK_FLOATS);',
      '    }',
      '}',
    ].join('\n'),
    limitations: [
      '结论基于 64MB 连续流式搬运，离散布局或超小工作集需重新实测',
      '单块尺寸受 UB 容量与队列深度限制，32KB 块需保证 UB 预算充足',
      '跨架构或不同 SKU 的 MTE2 带宽平台可能不同',
    ],
    tags: ['MTE2', 'DataCopy', 'GM_to_UB', 'bandwidth', 'chunk', 'memory_gm_ub'],
    probeId: 'a2-p4-mte2-chunk-saturation',
    command:
      'msprof op --aic-metrics=PipeUtilization,Memory,MemoryL0,ArithmeticUtilization --warm-up=2 --launch-count=3 p4 <chunk_kb>',
    metrics: {
      duration_2kb_us: 5332.92,
      duration_4kb_us: 3020.84,
      duration_8kb_us: 1616.16,
      duration_16kb_us: 1000.6,
      duration_32kb_us: 647.08,
      gm_to_ub_bw_2kb_gbs: 11.72,
      gm_to_ub_bw_32kb_gbs: 96.67,
      duration_drop_pct: 87.87,
      speedup_x: 8.24,
    },
    logExcerpt:
      'verify=true for 2/4/8/16/32KB chunks; fixed 65536KB GM->UB; 32KB median 647.08us, 96.67 GB/s.',
    measuredEvidence: {
      metric: 'Task Duration(us)',
      before: 5332.92,
      after: 647.08,
    },
  }),
  a2HwEntry({
    id: 'hw-a2-vector-counter-mask-tail',
    title: 'Ascend 910B3（dav-c220）Vector COUNTER 模式掩码处理非整块长度',
    mechanism:
      'Ascend 910B3 的 Vector 单元支持 MaskMode::COUNTER 掩码计数模式。通过 SetMaskCount 与 SetVectorMask<half, MaskMode::COUNTER>(0, 15000)，一条向量 Add 即可处理 15000 个有效 half，仅让前 15000 个 lane 参与运算且不覆盖尾部填充区。相比将 15000 拆成 117 个 128 元素完整 block 加一个 24 元素尾块的两条指令方案，100 轮重复运算的 Task Duration 由 18.86 us 降至 17.42 us（-7.64%），aiv_vec_time 由 16.63 us 降至 15.42 us（-7.30%），active/tail 位模式完全一致。',
    applicability: [
      '元素数量不是向量寄存器宽度整数倍的 Vector 运算',
      '需要单条指令覆盖有效区间并保护尾部填充的尾块处理',
      'HBM/UB 间的 elementwise 或初始化类内核',
    ],
    triggerSymptoms: [
      '尾块被拆成完整 block 循环加小尾块两条指令',
      '非整除长度导致向量指令发射数偏多、aiv_vec_time 偏高',
      '需要避免尾部填充元素被算术操作改写',
    ],
    minimalExample: [
      '#include "kernel_operator.h"',
      'using namespace AscendC;',
      '',
      '__global__ __aicore__ void masked_add_kernel(uint32_t activeCount) {',
      '    KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);',
      '    if (GetBlockIdx() != 0) return;',
      '    TPipe pipe;',
      '    TBuf<TPosition::VECCALC> buf;',
      '    pipe.InitBuffer(buf, 32768);',
      '    LocalTensor<half> dst = buf.Get<half>();',
      '    Duplicate(dst, (half)1.0f, 15008);',
      '    PipeBarrier<PIPE_V>();',
      '    SetMaskCount();',
      '    SetVectorMask<half, MaskMode::COUNTER>(0, activeCount);',
      '    Add<half, false>(dst, dst, dst, MASK_PLACEHOLDER, 1, BinaryRepeatParams());',
      '    SetMaskNorm();',
      '    ResetMask();',
      '}',
    ].join('\n'),
    limitations: [
      '使用后必须恢复 SetMaskNorm 与 ResetMask，避免污染后续向量指令',
      '仅对单条向量指令有效长度受硬件可编程 mask 范围约束',
      '未激活 lane 的保留行为需结合具体初始化内容验证',
    ],
    tags: ['Vector', 'SetMaskCount', 'SetVectorMask', 'COUNTER', 'tail', 'compute_vector'],
    probeId: 'a2-p7-counter-vector-mask-tail',
    command:
      'msprof op --aic-metrics=PipeUtilization,Memory,MemoryL0,ArithmeticUtilization --warm-up=2 --launch-count=3 p7 1',
    metrics: {
      duration_normal_us: 18.86,
      duration_counter_us: 17.42,
      vec_time_normal_us: 16.63,
      vec_time_counter_us: 15.42,
      duration_drop_pct: 7.64,
      vec_time_drop_pct: 7.3,
      active_count: 15000,
    },
    logExcerpt:
      'verify=true; active half bits 0x5A48 and tail bits 0x3C00 match normal split and counter mask variants.',
    measuredEvidence: {
      metric: 'Task Duration(us)',
      before: 18.86,
      after: 17.42,
    },
  }),
  a2HwEntry({
    id: 'hw-a2-vector-reduce-tree',
    title: 'Ascend 910B3（dav-c220）Vector 归约原语组合成本：BlockReduceSum 后接 WholeReduceSum 的两级树',
    mechanism:
      'Ascend 910B3 的 Vector 归约可通过 BlockReduceSum 与 WholeReduceSum 组合完成。对 256 个连续 FP32 元素，先用 BlockReduceSum 将 4 个 64 元素 block 分别归约，再用 WholeReduceSum 合并 32 个中间值，1000 轮重复执行的总耗时为 45.10 us；而两级 WholeReduceSum 为 62.52 us，三级 BlockReduceSum 为 60.28 us。中间方案（Block 后接 Whole）比另外两种组合快 27.86% 与 25.18%，说明归约层级与指令组合成本存在明显差异，并非层级越少或越多都更快。',
    applicability: [
      '长度可分解为若干向量 block 的连续元素归约',
      '需要重复执行行内归约的 Vector 内核',
      'compute_vector 瓶颈下选择归约指令组合',
    ],
    triggerSymptoms: [
      '标量/向量时间主要耗在归约指令序列',
      '多级归约组合中 aiv_vec_time 明显偏高',
      '不确定 BlockReduceSum 与 WholeReduceSum 的组合收益',
    ],
    minimalExample: [
      '#include "kernel_operator.h"',
      'using namespace AscendC;',
      '',
      '__global__ __aicore__ void reduce_tree_kernel(GM_ADDR srcAddr, GM_ADDR outAddr) {',
      '    KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);',
      '    if (GetBlockIdx() != 0) return;',
      '    TPipe pipe;',
      '    TBuf<TPosition::VECCALC> srcBuf;',
      '    TBuf<TPosition::VECCALC> tmpBuf;',
      '    TBuf<TPosition::VECCALC> outBuf;',
      '    pipe.InitBuffer(srcBuf, 1024);',
      '    pipe.InitBuffer(tmpBuf, 1024);',
      '    pipe.InitBuffer(outBuf, 32);',
      '    LocalTensor<float> src = srcBuf.Get<float>();',
      '    LocalTensor<float> tmp = tmpBuf.Get<float>();',
      '    LocalTensor<float> dst = outBuf.Get<float>();',
      '    BlockReduceSum<float>(tmp, src, 4, 64, 1, 1, 8);',
      '    PipeBarrier<PIPE_V>();',
      '    WholeReduceSum<float>(dst, tmp, 32, 1, 1, 1, 8);',
      '}',
    ].join('\n'),
    limitations: [
      '结论仅针对 256 个 FP32 元素且重复 1000 轮的场景',
      '不同长度可能需要不同层数的归约树，须以实测耗时为准',
      '归约中间结果的 mask、宽度与同步方式会影响最优组合',
    ],
    tags: ['Vector', 'BlockReduceSum', 'WholeReduceSum', 'reduction', 'compute_vector'],
    probeId: 'a2-p8-vector-reduce-tree',
    command:
      'msprof op --aic-metrics=PipeUtilization,Memory,MemoryL0,ArithmeticUtilization --warm-up=2 --launch-count=3 p8 <mode>',
    metrics: {
      duration_block_whole_us: 45.1,
      duration_whole_x2_us: 62.52,
      duration_block_x3_us: 60.28,
      champion_vs_whole_x2_pct_faster: 27.86,
      champion_vs_block_x3_pct_faster: 25.18,
      rounds: 1000,
    },
    logExcerpt:
      'verify=true for all 3 variants; every round produced 32896.0; 256 FP32 elements x 1000 rounds.',
    measuredEvidence: {
      metric: 'Task Duration(us)',
      before: 62.52,
      after: 45.1,
    },
  }),
];
