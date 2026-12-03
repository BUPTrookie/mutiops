import type { RagDocument } from '@multiops/contracts';

const SEED_TIMESTAMP = '2026-01-01T00:00:00.000Z';

/**
 * 12 curated CANN 8.5+ / Ascend C static specification records covering
 * DaVinci memory alignment, pipelining, tiling, Cube Matmul, synchronization,
 * precision casting, bank conflicts, msSanitizer, msprof, multi-core balance,
 * ACLNN/InferShape registration, and bisheng/ccache compilation.
 */
export const CANN_8_5_STATIC_SPECS: readonly RagDocument[] = [
  {
    id: 'cann-spec-ub-32b-align',
    collection: 'cann_static_specs',
    title: 'DaVinci UB 32B 对齐约束与 DataCopy / DataCopyPad 规范',
    content:
      '昇腾 DaVinci 架构中 Global Memory (GM) 与 Unified Buffer (UB) 之间的 MTE2/MTE3 DataCopy 搬运要求起始地址与单次搬运长度严格满足 32 Byte（32B / 256-bit）对齐：FP16 需按 16 个元素对齐，FP32 需按 8 个元素对齐，INT8 需按 32 个元素对齐。UB 上通过 AllocTensor 分配的 LocalTensor 默认按 32B 边界对齐，若手动切片偏移地址需保证 offset * sizeof(T) % 32 == 0。对于非 32B 对齐的尾块或小张量，CANN 8.5+ 应优先使用 DataCopyPad（配合 DataCopyExtParams 与 DataCopyPadExtParams 指定精确有效字节数与 padValue），或按 UB_ALIGN_32B 向上取整分配并配合有效长度掩码计算，严禁直接越界 DataCopy 写回 GM 覆盖相邻张量或触发 msSanitizer misaligned_access 异常。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'memory_gm_ub',
    tags: ['UB', '32B', 'UB_ALIGN_32B', 'DataCopy', 'DataCopyPad', 'AllocTensor', '对齐', 'MTE2'],
    source: 'CANN 8.5 Ascend C Programming Guide §Memory-Alignment',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'memory_alignment', cannVersion: '8.5+' },
  },
  {
    id: 'cann-spec-tque-double-buffer',
    collection: 'cann_static_specs',
    title: 'TQue / TBuf 双缓冲（BUFFER_NUM=2）与三级流水 CopyIn/Compute/CopyOut',
    content:
      'Ascend C 矢量算子标准采用 TPipe 管理片上资源，围绕 CopyIn (MTE2) -> Compute (Vector) -> CopyOut (MTE3) 三级流水线组织计算。使用 TQue<QuePosition::VECIN, 2> 与 TQue<QuePosition::VECOUT, 2> 将 BUFFER_NUM 设为 2 开启 Ping-Pong 双缓冲，使下一块的 GM->UB 搬入与当前块的 Vector 计算及上一块的 UB->GM 写回重叠掩盖访存延迟。中间临时变量应通过 TBuf<TPosition::VECCALC> 分配并跨轮次复用，控制总 UB 占用不超过硬件上限（通常 192KB/256KB）并留足双缓冲空间。队列操作必须严格成对：AllocTensor -> EnQue -> DeQue -> FreeTensor，禁止漏释放导致 queue full 死锁。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'pipeline_bubble',
    tags: ['TQue', 'TBuf', 'TPipe', 'BUFFER_NUM', 'CopyIn', 'Compute', 'CopyOut', '双缓冲', '三级流水'],
    source: 'CANN 8.5 Ascend C Programming Guide §Pipeline-DoubleBuffer',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'pipeline_double_buffer', cannVersion: '8.5+' },
  },
  {
    id: 'cann-spec-host-tiling-tail',
    collection: 'cann_static_specs',
    title: '非整除尾块 Host Tiling 设计与 TilingData 参数规范',
    content:
      '面对任意输入 Shape 与非整除尾块（unaligned tail block），切分逻辑必须下沉至 Host 侧 HostTiling 函数计算并封装为 8-byte/32-byte 对齐的 TilingData 结构体传入 Kernel，禁止在 Kernel 内硬编码 Shape 或重复执行复杂除法。典型均衡切分字段包含 totalLength、formerNum、tailNum、formerLength、tailLength、tileNum、tileLength、lastTileLength 与 blockDim。Kernel 内通过 GetBlockIdx() 判定当前核属于前核（formerLength）还是尾核（tailLength），并对末尾 lastTileLength 按 ALIGN_UP(lastTileLength, alignElements) 补齐 UB 分配长度，同时在 Vector 计算或写回阶段依据真实有效长度截断，确保尾块精度零误差且多核不重叠写。对常规对齐与非对齐场景可通过 SetTilingKey 分发特化模板消除分支开销。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    tags: ['HostTiling', 'TilingData', 'TilingKey', 'GetBlockIdx', '尾块', '非整除', 'formerNum', 'tailLength'],
    source: 'CANN 8.5 Ascend C Programming Guide §Host-Tiling',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'host_tiling', cannVersion: '8.5+' },
  },
  {
    id: 'cann-spec-cube-matmul-l0',
    collection: 'cann_static_specs',
    title: 'Cube Matmul L0A/L0B/L0C 分块与 Fixpipe 融合规范',
    content:
      '昇腾 DaVinci Cube 单元以 16x16 分形矩阵（FRACTAL_NZ / FRACTAL_Z）为基本计算粒度。矩阵乘算子需遵循 GM -> L1 (A1/B1) -> L0A/L0B -> L0C (FP32 累加) -> Fixpipe -> GM/L1/UB 的多级存储分块路径。使用 Ascend C Matmul<MatmulType<...>> 原语或自定义分块时，Host 侧 TCubeTiling 需合理配置 singleCoreM/N/K 与 baseM/baseN/baseK（均为 16 的倍数），保证 L0A (64KB)、L0B (64KB) 与 L0C (128KB/256KB) 不溢出且尽可能在 L1 复用 A1/B1 减少 MTE2 重复搬运。L0C 累加结果必须保持 FP32/INT32 精度，通过 Fixpipe 随路完成 BiasAdd、Cast 降精度或 ReLU/GELU 后处理写回，避免额外 UB 往返。',
    operatorCategory: 'matmul',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8'],
    bottleneckType: 'compute_cube',
    tags: ['Cube', 'Matmul', 'L0A', 'L0B', 'L0C', 'L1', 'FRACTAL_NZ', 'Fixpipe', 'TCubeTiling', '分块'],
    source: 'CANN 8.5 Ascend C Matmul API Reference',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'cube_matmul', dominantUnit: 'cube', cannVersion: '8.5+' },
  },
  {
    id: 'cann-spec-pipe-sync-events',
    collection: 'cann_static_specs',
    title: '核内 PipeBarrier / SetFlag / WaitFlag 流水同步原语规范',
    content:
      'Ascend C 硬件流水线（PIPE_MTE2、PIPE_V、PIPE_M、PIPE_MTE3、PIPE_S、PIPE_FIX）之间默认异步并行执行。当同一流水线内部存在 RAW/WAW 数据依赖（如同一块 UB 连续两次 Vector 指令读写）时，使用 PipeBarrier<PIPE_V>() 确保顺序执行，非必要严禁滥用 PipeBarrier<PIPE_ALL>() 导致全流水线停顿。跨流水线直接操作 TBuf 或原始 LocalTensor 时，必须使用硬事件同步原语 SetFlag<HardEvent::MTE2_V>(eventId) 与 WaitFlag<HardEvent::MTE2_V>(eventId) 配对（以及 V_MTE3、MTE3_MTE2 等），且 eventId 需在 AllocEventID/ReleaseEventID 允许范围内严格配对避免硬件死锁。使用 TQue 的 EnQue/DeQue 已内置跨队列硬事件同步，切勿在同一张量上重复叠加冗余同步造成 sync_overhead。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'sync_overhead',
    tags: ['PipeBarrier', 'SetFlag', 'WaitFlag', 'HardEvent', 'PIPE_V', 'PIPE_ALL', 'MTE2_V', '同步', '死锁'],
    source: 'CANN 8.5 Ascend C Programming Guide §Synchronization',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'pipeline_sync', cannVersion: '8.5+' },
  },
  {
    id: 'cann-spec-fp16-bf16-fp32-acc',
    collection: 'cann_static_specs',
    title: 'FP16 / BF16 计算转 FP32 累加满足双标杆精度规范',
    content:
      'FP16（尾数 10-bit、最大正数 65504）与 BF16（尾数 7-bit）在长序列归约（ReduceSum/Softmax/LayerNorm/RMSNorm）、Exp/Pow/Div 复合激活及大矩阵累加场景极易出现大数吃小数、累加漂移或中间溢出 NaN。实现高精度 Ascend C 算子时，应在 UB 内通过 Cast(dstFp32, srcHalf, RoundMode::CAST_NONE, count) 升精度至 FP32，所有中间乘加、求均值方差、指数归一化均在 FP32 上完成，仅在最终写回输出前使用 Cast(..., RoundMode::CAST_RINT 或 CAST_ROUND) 转回 FP16/BF16。如此可稳定满足双标杆精度门禁（FP64/FP32 Golden 与同精度 Baseline 对比的逐元素相对误差、RMSE 与 ErrorBalance 无偏性）。',
    dtypes: ['FP16', 'BF16'],
    bottleneckType: 'compute_vector',
    tags: ['FP16', 'BF16', 'FP32', 'Cast', 'CAST_NONE', 'CAST_RINT', '双标杆', '精度', '累加', 'RMSE', 'ErrorBalance'],
    source: 'CANN 8.5 Ascend C Precision Best Practices',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'precision_fp32_acc', cannVersion: '8.5+' },
  },
  {
    id: 'cann-spec-vector-bank-conflict',
    collection: 'cann_static_specs',
    title: 'Vector Bank Conflict 规避与 UB 访存布局优化',
    content:
      'DaVinci Vector 单元按多个 32B 宽度的 UB Memory Bank 并发读取操作数（每拍可读取 256B）。若同一个 Vector 指令的源操作数或同一操作数的多次重复迭代（repeat）按步长落入相同的 Bank 组，或转置/归约过程中 dst 与 src 起始地址同 Bank 冲突，会引发流水线硬件 stall 导致 vectorUtil 虚高而有效吞吐下降。规避策略包括：1) 源/目的 LocalTensor 在 TBuf/TQue 中错开 Bank 偏移或对行跨度增加 32B padding（如将偶数列对齐为奇数个 32B block）；2) 对二维小行归约/广播优先利用 WholeReduceSum / BlockReduceSum 与连续 stride=1 的向量化访问，避免高频标量循环或大 stride 跨步读写；3) 合并同一 UB 缓冲区内的逐元素操作提升算术强度。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT32'],
    bottleneckType: 'compute_vector',
    tags: ['BankConflict', 'Vector', 'UB', '32B', 'WholeReduceSum', 'BlockReduceSum', 'padding', '访存布局'],
    source: 'CANN 8.5 Ascend C Performance Tuning Guide §Vector-BankConflict',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'vector_bank_conflict', dominantUnit: 'vector', cannVersion: '8.5+' },
  },
  {
    id: 'cann-spec-mssanitizer-debug',
    collection: 'cann_static_specs',
    title: 'msSanitizer 常见内存越界、非对齐与多核踩踏排错指南',
    content:
      'msSanitizer 是 CANN 8.5+ 强制的 NPU 核函数内存与竞争安全检测工具。常见四类致命报错及修复方式：1) illegal_read / illegal_write / out_of_bounds：多因 GM 偏移 offset + tileLength 超过张量总元素数（尤其尾核或非对齐尾块），需在 CopyIn/CopyOut 严格按单核有效长度 min(tileLength, remainLen) 截断并配合 DataCopyPad；2) misaligned_access：GM 或 UB 地址及 DataCopy 长度未满足 32B 对齐，改用 32B 对齐偏移或 DataCopyPad；3) race_or_core_overwrite：多核并发写入同一 GM 地址（如归约未分核累加或原子加缺失），应改为每核写独立输出槽位或 SetAtomicAdd；4) memory_leak：TQue AllocTensor/DeQue 后未配对 FreeTensor。交付门禁要求 msSanitizer 零异常通过。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32', 'INT64'],
    tags: ['msSanitizer', 'illegal_read', 'illegal_write', 'out_of_bounds', 'misaligned_access', 'race_or_core_overwrite', 'memory_leak', '越界', '排错'],
    source: 'CANN 8.5 msSanitizer User Guide',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'mssanitizer', cannVersion: '8.5+' },
  },
  {
    id: 'cann-spec-msprof-mte-bubble',
    collection: 'cann_static_specs',
    title: 'msprof MTE 搬运墙、流水气泡与 Roofline 瓶颈诊断策略',
    content:
      '利用 msprof 采集 AI Core 硬件指标（cubeUtil、vectorUtil、mteRatio、scalarRatio、bubbleRatio、memoryAmplification）识别算子性能瓶颈：1) memory_gm_ub（MTE 搬运墙）：当 mteRatio > 0.65 且算力利用率偏低、memoryAmplification > 1.2 时，说明存在冗余 GM-UB 往返，应通过增大单次 UB tileLength 充分利用片上空间、将多步中间结果驻留 UB/TBuf 算子融合、或在 Matmul 中复用 L1 数据块减少重复 MTE2；2) pipeline_bubble（流水气泡）：bubbleRatio 过高通常源于单缓冲无重叠或 Copy/Compute 耗时严重失衡，应开启 BUFFER_NUM=2 并重调 tileLength 平衡各级流水；3) scalarRatio 过高时需将地址偏移/循环边界计算移出内循环或下沉至 HostTiling。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8'],
    bottleneckType: 'memory_gm_ub',
    tags: ['msprof', 'MTE', 'MTE2', 'MTE3', '搬运墙', '流水气泡', 'bubbleRatio', 'mteRatio', 'Roofline', 'eta_hw'],
    source: 'CANN 8.5 msprof Performance Analysis Guide',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'msprof_bottleneck', cannVersion: '8.5+' },
  },
  {
    id: 'cann-spec-multicore-load-balance',
    collection: 'cann_static_specs',
    title: '多核负载均衡切分与核数适配原则',
    content:
      '昇腾 NPU AI Core 核数因芯片型号（如 Ascend 910B AIV/AIC 核数）而异，HostTiling 必须通过 platformInfo.GetCoreNumAiv() / GetCoreNumAic() 动态查询可用核数，严禁写死固定核数。分配工作量时应遵循：1) 对齐基数：先以 32B 元素数（或分形 16x16 块）为单位计算总块数 totalBlocks，再按 totalBlocks / coreNum 整除与余数 formerNum = totalBlocks % coreNum 均匀分配给前 formerNum 个核多处理 1 个块，确保各核负载差不超过 1 个基本块，消除长尾核阻塞；2) 避免过小核任务：当总数据量较小（如不足每个核分配 1 个完整 32B 块或 tile）时，主动缩减 blockDim = min(coreNum, activeBlocks) 避免空核启动与无效同步开销。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'balanced',
    tags: ['多核', '负载均衡', 'blockDim', 'GetCoreNumAiv', 'GetCoreNumAic', 'formerNum', 'HostTiling', '长尾'],
    source: 'CANN 8.5 Ascend C Multi-Core Scheduling Guide',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'multicore_balance', cannVersion: '8.5+' },
  },
  {
    id: 'cann-spec-aclnn-infershape',
    collection: 'cann_static_specs',
    title: 'ACLNN 两段式接口封装与 OpDef InferShape 注册规范',
    content:
      'CANN 8.5+ 自定义算子工程分为 op_host 与 op_kernel 两部分。在 op_host 的 OpDef 派生类中必须完整声明 Input/Output（包含支持的 Format 如 ND/FRACTAL_NZ 与 DataType 组合）、Attr 默认值，并通过 this->SetInferShape(InferShape) 与 this->SetInferDataType(InferDataType) 注册静态/动态形状与类型推导函数，以及 this->AICore().SetTiling(TilingFunc) 绑定 HostTiling。若需要额外 workspace，需在 HostTiling 内通过 context->GetWorkspaceSizes(1) 申请。编译部署生成的 OPP 包暴露标准化两段式 C API：aclnn<OpName>GetWorkspaceSize 与 aclnn<OpName>，供 PyTorch torch_npu 插件或独立测速/双标杆验证程序在指定 ACL Stream 上异步调用。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32', 'BOOL'],
    tags: ['ACLNN', 'aclnn', 'OpDef', 'InferShape', 'InferDataType', 'SetTiling', 'op_host', 'op_kernel', 'torch_npu'],
    source: 'CANN 8.5 Custom Operator Development Guide §ACLNN',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'aclnn_infershape', cannVersion: '8.5+' },
  },
  {
    id: 'cann-spec-bisheng-ccache',
    collection: 'cann_static_specs',
    title: 'bisheng 编译器选项、架构目标与 ccache 并行构建规范',
    content:
      'Ascend C 核函数由毕昇编译器（bisheng）完成 Host/Device 异构编译。关键选项与排错要点：1) 架构匹配：针对 Ascend 910B 需确认正确配置 --cce-aicore-arch（如 dav-c220-vec / dav-c220-cube / dav-c220），避免指令集不匹配导致编不过或向量/矩阵指令退化；2) 优化与调试：发布构建使用 -O2 并关闭冗余调试宏，排错核内同步竞态时可临时对比开启 --cce-auto-sync 观察现象，但最终交付必须手写精确硬事件同步；3) 模板实例化：若核函数按 TilingKey/Dtype 模板化，需在 .cpp 中显式管理分发避免未实例化符号错误；4) 加速与纯净复验：Stage 2 多分支并行探索可通过 CMAKE_CXX_COMPILER_LAUNCHER=ccache 共享编译缓存提速，Stage 3 Clean Build 门禁必须禁用共享中间目录与缓存以保证 100% 确定性复现。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    tags: ['bisheng', 'ccache', 'dav-c220', '--cce-aicore-arch', '--cce-auto-sync', '编译', 'CleanBuild'],
    source: 'CANN 8.5 BiSheng Compiler & Build System Guide',
    createdAt: SEED_TIMESTAMP,
    metadata: { topic: 'bisheng_build', cannVersion: '8.5+' },
  },
];
