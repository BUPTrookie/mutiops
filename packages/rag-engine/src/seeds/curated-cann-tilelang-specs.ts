import type { RagDocument } from '@multiops/contracts';

const SEED_TIMESTAMP = '2026-12-22T00:00:00.000Z';

/**
 * 24 curated static engineering specifications retained after the 2026-12
 * seed review:
 * - 11 Ascend C / CANN specs (metadata.kernelLanguage = 'ascendc')
 * - 13 TileLang Ascend specs (metadata.kernelLanguage = 'tilelang')
 * Cross-checked against first-party Ascend architecture references, TileLang
 * Ascend source code, and real Ascend kernel implementations.
 */
export const CURATED_CANN_TILELANG_STATIC_SPECS: readonly RagDocument[] = [
  // =========================================================================
  // Ascend C / CANN (11)
  // =========================================================================
  {
    id: 'curated-ascendc-tilingdata-abi',
    collection: 'cann_static_specs',
    title: 'Ascend C TilingData 结构体布局、Host/Device ABI 与 TilingKey 分发规范',
    content:
      '【核心规范】HostTiling 负责根据输入 Shape、dtype 与运行时查询到的核数/容量计算分块参数，并通过 TilingData 结构体传入 Kernel。TilingData 只能包含定宽整型（uint32_t/uint64_t/int32_t/float）等平凡可复制字段，禁止包含指针、虚函数、STL 容器或依赖平台对齐差异的布局；结构体总大小与内部成员需按 8B/32B 自然对齐，并用 static_assert(sizeof(TilingData) % 8 == 0) 守护。Host 与 Device 必须共享同一份结构体定义，字段顺序与类型严格一致。对于对齐/非对齐、不同 dtype 或大小 shape，可通过 SetTilingKey 选择特化模板，减少 Kernel 内分支开销；但 Kernel 侧禁止使用 TILING_KEY_IS 宏，模板参数注册不要包含算子数据类型，避免 TilingKey 爆炸。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32', 'INT64'],
    bottleneckType: 'balanced',
    tags: ['ascendc', 'TilingData', 'HostTiling', 'TilingKey', 'ABI', 'Host-Device', 'SetTilingKey', '结构体对齐'],
    source: 'CANN Ascend C Programming Guide §Host-Tiling & asc-devkit ABI Rules',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'ascendc',
      topic: 'tilingdata_abi',
      targetSoc: 'Ascend 910B / 950DT (dav-c220 / dav-3510)',
      cannVersion: '8.5+',
    },
  },
  {
    id: 'curated-ascendc-cv-mix-template',
    collection: 'cann_static_specs',
    title: 'Ascend C CV 分离 MIX 模板：核类型守卫、队列归属与 InitBuffer 位置',
    content:
      '【核心规范】MIX 融合算子通过 KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_MIX_AIC_1_1 / MIX_AIC_1_2) 声明核配比；同一份 __global__ __aicore__ 代码会在 AIC 与 AIV 上执行，必须用编译期宏 if ASCEND_IS_AIC { ... } 与 if ASCEND_IS_AIV { ... } 隔离职责（宏自带括号，不要再加 ()）。队列归属严格区分：TQue<TPosition::A1/B1/A2/B2/CO1, N> 属于 AIC，TBuf<TPosition::VECCALC/VECIN/VECOUT> 属于 AIV；在错误核类型上执行 InitBuffer/AllocTensor 或访问专属 buffer 会导致 100% 空转或死锁。InitBuffer 必须与使用该 buffer 的代码处于同一核类型守卫内，并在循环外一次性调用，不能在循环内反复调用重置队列状态。逻辑核号换算：AIC 用 GetBlockIdx()，AIV 在 1:2 下用 GetBlockIdx()/GetSubBlockNum() 或按 AIC*2+lane 推导。AIC 与 AIV 两侧的 SyncAll<false>() 调用次数与顺序必须严格一致。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'sync_overhead',
    tags: ['ascendc', 'MIX', 'CV分离', 'ASCEND_IS_AIC', 'ASCEND_IS_AIV', 'KERNEL_TYPE_MIX', 'InitBuffer', 'TPosition', 'SyncAll'],
    source: 'CANN Ascend C MIX Kernel Guide & First-Party CV Fusion Notes',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'ascendc',
      topic: 'cv_mix_template',
      targetSoc: 'Ascend 910B / 950DT (dav-c220 / dav-3510)',
      cannVersion: '8.5+',
    },
  },
  {
    id: 'curated-ascendc-tensor-queue-lifecycle',
    collection: 'cann_static_specs',
    title: 'Ascend C Tensor / TQue / TBuf 生命周期与 AllocTensor-FreeTensor 闭环规范',
    content:
      '【核心规范】TQue 管理的标准三段流水为 CopyIn(AllocTensor→DataCopyPad→EnQue) → Compute(DeQue→计算→EnQue) → CopyOut(DeQue→DataCopyPad→FreeTensor)。AllocTensor 与 FreeTensor 必须在所有可达路径上严格配对：提前 return、break、continue 或异常分支前都要先释放已申请的 Tensor，否则会耗尽队列槽位导致后续 AllocTensor 永久阻塞（Hang）或触发 msSanitizer memory_leak。TBuf<TPosition::VECCALC> 适合生命周期不重叠的中间缓冲复用，但同一 TBuf 同时 Get 出的两个 Tensor 会共享重叠内存，产生未定义行为；复用同一内存区前必须确认前序使用完成，同流水内重叠区域需 PipeBarrier<PIPE_V>。EnQue/DeQue 数量同样要匹配：CopyIn 执行 EnQue 后，Compute 必须在所有路径 DeQue；条件跳过时队列会填满死锁。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'sync_overhead',
    failureClass: 'timeout',
    tags: ['ascendc', 'TQue', 'TBuf', 'AllocTensor', 'FreeTensor', 'EnQue', 'DeQue', '生命周期', '死锁'],
    source: 'CANN Ascend C Pipeline & Memory Management Guide',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'ascendc',
      topic: 'tensor_queue_lifecycle',
      targetSoc: 'Ascend 910B / 950DT (dav-c220 / dav-3510)',
      cannVersion: '8.5+',
    },
  },
  {
    id: 'curated-ascendc-kernel-coding-rules',
    collection: 'cann_static_specs',
    title: 'Ascend C Kernel 侧编码规范：DataCopyPad、队列配对、VF 与硬件参数查询',
    content:
      '【编码规范】KERNEL-1：新增 GM↔UB 搬运统一使用 DataCopyPad（blockLen 单位为字节，自动处理对齐与尾块 padding），DataCopy 要求严格 32B 对齐且 blockLen 单位为 32B 块数，非对齐调用属正确性缺陷。KERNEL-2：AllocTensor/FreeTensor 所有路径配对。KERNEL-3：向量指令 repeatTime 不超过 255。KERNEL-4：CrossCoreSetFlag/CrossCoreWaitFlag 必须配对对称。KERNEL-5：禁止写死硬件参数（核数、UB 容量等），统一运行时查询。KERNEL-6/7：TilingKey 模板参数注册不要包含算子数据类型，Kernel 代码禁止使用 TILING_KEY_IS 宏。KERNEL-9/10：核内同步优先使用 Lock/Unlock 或 TQue 隐式同步，手动 SetFlag/WaitFlag 必须成对。KERNEL-11：禁止在热循环滥用 PipeBarrier<PIPE_ALL>。KERNEL-12：禁止使用 __VEC_SCOPE__，VF 任务必须以具名 __simd_vf__ / __simt_vf__ 函数配合 asc_vf_call/VF_CALL 实现。KERNEL-13：向量级 VF 函数内部禁止 if 分支判断，改用掩码/选择指令。KERNEL-14：静态 Tensor 编程在核函数入口调用 InitSocState。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'balanced',
    tags: ['ascendc', 'Kernel规范', 'DataCopyPad', 'repeatTime', 'TILING_KEY_IS', '__VEC_SCOPE__', 'asc_vf_call', 'InitSocState', 'Lock/Unlock'],
    source: 'cannbot-skills ascendc-code-review Kernel Coding Rules',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'ascendc',
      topic: 'kernel_coding_rules',
      targetSoc: 'Ascend 910B / 950DT (dav-c220 / dav-3510)',
      cannVersion: '8.5+',
    },
  },
  {
    id: 'curated-ascendc-crosscore-sync-api',
    collection: 'cann_static_specs',
    title: 'Ascend C 跨核同步 API：modeId、flagId 硬件规则与 950 模板 Wait 语义',
    content:
      '【API 规范】CrossCoreSetFlag<modeId, pipe>(flagId) 与 CrossCoreWaitFlag(flagId) 用于 AIC↔AIV 同步。modeId：0 为同类核间同步，1 为同组两个 AIV 间同步，2 为同核 AIC 与所有 AIV 间同步，4（INTRA_MODE）仅 950 且 MIX_AIC_1_2 可用。每个核在模式 0/1/2 下仅有 16 个 flagId（0-15），超出会被硬件截断低 4 位；禁止用 tile 索引等无界值直接当 flagId。SyncAll 内部保留 flagId [11,14]，Matmul 高阶 API 使用 mode 4 并占用 [0, 2N-1]，自定义 flagId 应避让。Set 侧 pipe 必须覆盖数据产出路径（Fixpipe 用 PIPE_FIX，MTE3 用 PIPE_MTE3），Wait 侧 pipe 覆盖消费路径。平台差异：A3/910B 上模板参数不生效，Wait 阻塞全部流水；950 上模板形态只阻塞指定 pipe，不阻塞标量流，无模板形态阻塞标量指令流——若 Wait 后有标量流发起的通信/控制操作必须用无模板形态。连续 CrossCoreSetFlag 不保证执行顺序，应使用计数式配对而非依赖先后次序。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'sync_overhead',
    failureClass: 'timeout',
    tags: ['ascendc', 'CrossCoreSetFlag', 'CrossCoreWaitFlag', 'SyncAll', 'flagId', 'mode4', 'INTRA_MODE', 'PIPE_FIX', 'PIPE_MTE3'],
    source: 'CANN Ascend C Block Sync API Reference & First-Party Cross-Core Notes',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'ascendc',
      topic: 'crosscore_sync_api',
      targetSoc: 'Ascend 910B / 950DT (dav-c220 / dav-3510)',
      cannVersion: '8.5+',
    },
  },
  {
    id: 'curated-ascendc-fixpipe-1c2v',
    collection: 'cann_static_specs',
    title: 'Ascend C Fixpipe 三条通路与 1C:2V 双 AIV 分发规范（dav-3510）',
    content:
      '【API 规范】DAV_3510 的 Fixpipe 依据 dst 类型与 FixpipeConfig.isToUB 编译期分派三条通路：GlobalTensor 走 L0C→GM；LocalTensor 且 isToUB=false 走 L0C→L1；LocalTensor 且 isToUB=true 走 L0C→UB。isToUB 成员仅 3510/5102 存在，跨代复用到 A2/A3 会被静默丢弃并退化为写 L1。Fixpipe 只在 AIC 侧执行，AIV 侧调用是静默空操作。参数要点：srcStride 单位是 16 元素（BLOCK_CUBE），取值为 CeilAlign(baseM,16)，不是 M/16，且描述完整 L0C 物理几何；ROW_MAJOR（NZ2ND）的 dstStride 单位是元素/行，写紧凑 UB 时等于对齐后的 nSize；非 GM 目的且 ROW_MAJOR 时 nSize×sizeof(DstT) 必须 32B 对齐；L0C→UB 要求 isChannelSplit=false。1C:2V 分发：可用两条 Fixpipe 配合 bool subBlockId（false=AIV0，true=AIV1）分别写两个 lane，或用 dualDstCtl=0b01 SplitM（mSize 偶数，每 lane 拿 M/2×N，目的偏移按 >>1 折算）或 0b10 SplitN（nSize%32==0）。双目标模式强制 NoQuant、reluEn=false、非 COLUMN_MAJOR。设备侧默认不执行运行时参数断言，参数错误会静默算错或越界写坏相邻 UB。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'memory_gm_ub',
    tags: ['ascendc', 'Fixpipe', 'L0C', 'isToUB', 'FixpipeParamsArch3510', 'srcStride', 'dualDstCtl', 'SplitM', 'SplitN', 'subBlockId', '1C2V'],
    source: 'CANN Ascend C Fixpipe API & First-Party 1C:2V Verification Notes',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'ascendc',
      topic: 'fixpipe_1c2v',
      targetSoc: 'Ascend 950DT / 950PR (dav-3510)',
      cannVersion: '9.2+',
    },
  },
  {
    id: 'curated-ascendc-simt-model-tiling',
    collection: 'cann_static_specs',
    title: 'Ascend C SIMT 编程模型与切分：Warp、LAUNCH_BOUND、DCache 与 SetScheduleMode',
    content:
      '【SIMT 规范】SIMT 编程采用三级线程层次：Block 数量由 tiling 侧 SetBlockDim 设置，单核线程数在 kernel 侧以编译期常量（LAUNCH_BOUND(N) 与 Simt::Dim3(N) 必须同一 constexpr）确定，最大 2048、默认 1024；硬件按 32 线程组成 Warp，每 AIV 有 4 个 Warp Scheduler。分支发散会串行执行各路径，应减少同 Warp 分支差异。内存空间分为线程私有寄存器/栈、核内共享 UB（__ubuf__）与全局 GM（__gm__）。SIMT 可直接读写 GM，但经 Data Cache 以 128B 扇区传输，细粒度随机读存在 128B/有效字节 的读放大；仅当复用工作集超过 DCache 或被流式访问驱逐时显式搬入 UB。UB 总量 256KB，SIMT 需预留至少 32KB DCache（32KB~128KB 可配），用户可用 UB 约 216KB，超限会编译报错或运行时栈踩踏。切分上按元素总量估算需求核数 = ceil(输出元素数 / 每核元素数)，每核元素数至少约 1024 并对齐 warp 32，下发 blockDim 封顶物理核数；线程数按数据量自适应收缩，但不得超过 LAUNCH_BOUND。若 kernel 使用 SyncAll()，tiling 必须 SetScheduleMode(1) 避免多流死锁；SIMT 的 VF_CALL 之间只保证 block 内串行，不保证全核同步。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32', 'INT64'],
    bottleneckType: 'compute_vector',
    tags: ['ascendc', 'SIMT', 'LAUNCH_BOUND', 'Simt::Dim3', 'VF_CALL', 'Warp', 'DCache', '216KB', 'SetScheduleMode', 'SyncAll'],
    source: 'cannbot-skills ascendc-simt-best-practices & ascendc-simt-tiling-design',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'ascendc',
      topic: 'simt_model_tiling',
      targetSoc: 'Ascend 950DT (dav-3510)',
      cannVersion: '9.2+',
    },
  },
  {
    id: 'curated-ascendc-regbase-architecture',
    collection: 'cann_static_specs',
    title: 'Ascend C Vector 单元三代架构与 RegBase 编程约束',
    content:
      '【架构规范】Vector 单元存在三种形态：SIMD-Membase（DAV_2201 / 910B，LocalTensor + block/repeat + stride 参数）、SIMD-Regbase（Kirin 端侧 DAV_3003/3113）、SIMD-Regbase + SIMT（DAV_3510 / 950）。RegBase 将数据先加载进向量寄存器（RegTensor、MaskReg 等），在寄存器内计算后写回，减少 UB 访问带宽，并支持 OOO 指令双发与 LB 非 32B 对齐数据；代码形态从 block/repeat 变为显式 for-loop。RegBase 平台上 MemBase 风格公开 API 会被实现层包装为“加载→寄存器计算→写回”，功能可用但性能敏感路径应直接使用 RegBase 编程。常见陷阱：把整个 kernel 写成一个大 VF；在 Process 中混写 GM/UB copy 与寄存器数学；编造 Reg::* 签名或混淆 MemBase/RegBase API；tail 在 copy 层处理但 VF store 无 mask；UpdateMask 推进变量后又手工递减造成 double-decrement；fp16/bf16 未说明是否升 fp32 累加；用 SyncAll 修本地 stage 顺序。优化优先级：融合 VF 链减少中间 UB 写回、短生命周期中间值留在寄存器、避免过度分配 UB、减少碎片非对齐 copy、删除无依据 barrier。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'compute_vector',
    tags: ['ascendc', 'RegBase', 'RegTensor', 'MaskReg', 'asc_vf_call', '__simd_vf__', 'SIMD', 'OOO', 'UpdateMask', 'VF'],
    source: 'cannbot-skills ascendc-regbase-best-practice & npu-arch Guide',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'ascendc',
      topic: 'regbase_architecture',
      targetSoc: 'Ascend 950DT (dav-3510) / Kirin (dav-3003/3113)',
      cannVersion: '9.2+',
    },
  },
  {
    id: 'curated-ascendc-sync-audit-checklist',
    collection: 'cann_static_specs',
    title: 'Ascend C 同步审计 14 条检查清单（SYNC-01 至 SYNC-14）',
    content:
      '【审计清单】SYNC-01 红线：同核同 eventID/flag 的 Wait 先于 Set 会死等。SYNC-02 红线：跨流水数据依赖缺同步——MTE2 搬入→V、V→MTE3、下一轮复用 buffer 前等上一轮 MTE3、MMAD→Fixpipe 的 L0C 变化、RegBase V 内 store→load 需 LocalMemBar。SYNC-03 红线：核间同步必须对称，所有能到达 Wait 的路径都要 Set；单核或合并核场景残留 CrossCoreWaitFlag 必须删除。SYNC-04 红线：Set/Wait 个数一致且 eventID/flag 匹配。SYNC-05 红线：HardEvent 方向必须与数据流一致（如 V→MTE3 不能写 MTE3_V）。SYNC-06 红线：跨 PIPE 依赖不得用 PipeBarrier<PIPE_V> 替代事件。SYNC-07 红线：flagId 复用不超过 15 次且不得与 Matmul 高阶 API 混用。SYNC-08 红线：提前 return/break 不得跳过 SetFlag。SYNC-09 性能：PipeBarrier<PIPE_ALL> 过粗，连续 barrier 应审查。SYNC-10 高：双缓冲 (loop-1)%N 在 loop=0 时下溢。SYNC-11 性能：EnQue/DeQue 已同步处又加 Flag 属冗余。SYNC-12 高：SyncAll 全核同步必要性与 <false> 语义；分支不对称会导致部分核死等。SYNC-13 红线：同流水内 AtomicAdd 语义顺序需 PipeBarrier 保证。SYNC-14 红线：同步信号与 buffer 索引/producer-consumer 区域必须一致。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'sync_overhead',
    failureClass: 'timeout',
    tags: ['ascendc', 'SYNC-01', 'SYNC-14', '同步审计', 'sync', 'SetFlag', 'WaitFlag', 'HardEvent', 'PipeBarrier', '死锁', 'CrossCore'],
    source: 'cannbot-skills ascendc-sync-audit Sync Checklist',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'ascendc',
      topic: 'sync_audit_checklist',
      targetSoc: 'Ascend 910B / 950DT (dav-c220 / dav-3510)',
      cannVersion: '8.5+',
    },
  },
  {
    id: 'curated-ascendc-arch-generations-compile',
    collection: 'cann_static_specs',
    title: 'Ascend NPU 架构代际映射、编译目标与运行时资源探测规范',
    content:
      '【架构规范】产品映射：Ascend910 为 DAV_1001；Ascend310P 为 DAV_2002；Ascend910B 系列与 Ascend910_93（常称 910C）为 DAV_2201（arch22 / dav-c220）；Ascend310B 为 DAV_3002；Ascend950DT/950PR 为 DAV_3510（arch35）；KirinX90 为 DAV_3003、Kirin9030 为 DAV_3113。A2/A3 指 ASCEND910B（DAV_2201），A5 指 ASCEND950（DAV_3510）。运行时通过 GetCurNpuArch/GetSocVersion 判断架构代际，通过 PlatformAscendC 的 GetCoreNumAic/GetCoreNumAiv 与 GetCoreMemSize 获取核数和 UB/L1/L0A/L0B/L0C/L2/BT 容量；AIV 核数在 CubeCore+VectorCore 型架构上为 AIC 的 2 倍，但具体 SKU 可能裁剪。编译时 Ascend 950 使用 --npu-arch=dav-3510（或兼容 --cce-aicore-arch），910B 使用 dav-c220 系列；用架构宏或 TilingKey 隔离代际差异，禁止把 dav-c220 产物直接加载到 950 或反向使用。Cube 算力理论峰值 = M×K×N×核数×频率×2/10^6；FP16/BF16 的 MKN 为 16×16×16，FP8 为 16×32×16，INT4/MXFP4 为 16×64×16。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'balanced',
    tags: ['ascendc', 'DAV_2201', 'DAV_3510', 'dav-c220', 'dav-3510', 'arch22', 'arch35', 'Ascend910B', 'Ascend950DT', '--npu-arch', 'PlatformAscendC'],
    source: 'cannbot-skills npu-arch & TileLang Ascend Architecture References',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'ascendc',
      topic: 'arch_generations_compile',
      targetSoc: 'Ascend 910B / 950DT (dav-c220 / dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },
  {
    id: 'curated-ascendc-hardware-resource-discovery',
    collection: 'cann_static_specs',
    title: 'Ascend 硬件资源发现与 950 新特性：NDDMA、SSBuffer、BufferID、CCU',
    content:
      '【硬件资源规范】算子不得硬编码硬件参数，必须通过 PlatformAscendC::GetCoreNumAic/GetCoreNumAiv、GetCoreMemSize(UB/L1/L0_A/L0_B/L0_C/L2/BT) 以及 ACL 侧 aclrtGetDeviceInfo 获取实际值；典型值（910B2 24/48 核、L2 192MB；950PR 28/32 核、L2 112/128MB）仅作参考，同架构不同 SKU 与 vNPU 可能裁剪。DAV_3510 关键变化：1) NDDMA 支持最多 5 维重排后直接写入 UB，内置缓存将多元素读合并为 128B 读，适合 last-axis 长度不足 128B 的转置/离散搬运；2) SSBuffer 提供 CV 间消息通路；3) BufferID 同步以 get_buf/rel_buf 表达加锁/解锁语义，减少 set/wait 强制配对；4) Cube 支持 FP8/MXFP8/MXFP4/HiF8，不再支持 4:2 稀疏；5) CCU 通算融合引擎仅 950 提供，通信不占用 AI Core 算力；6) 删除 L1→GM 与 GM→L0A/L0B 通路，需改走 L1→UB→GM 或 GM→L1→L0。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8'],
    bottleneckType: 'memory_gm_ub',
    tags: ['ascendc', 'PlatformAscendC', 'GetCoreMemSize', 'NDDMA', 'SSBuffer', 'BufferID', 'CCU', 'Ascend950', '硬件参数', '运行时查询'],
    source: 'cannbot-skills npu-arch Guide & Ascend 950 Architecture Whitepaper Notes',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'ascendc',
      topic: 'hardware_resource_discovery',
      targetSoc: 'Ascend 910B / 950DT (dav-c220 / dav-3510)',
      cannVersion: '8.5-9.3',
    },
  },

  // =========================================================================
  // TileLang Ascend (13)
  // =========================================================================
  {
    id: 'curated-tilelang-programming-modes',
    collection: 'cann_static_specs',
    title: 'TileLang Ascend 编程模式：Developer / Expert / Hybrid 与 pass_configs',
    content:
      '【核心 API】TileLang Ascend 提供三种编程方式：Developer 模式用 T.alloc_shared/T.alloc_fragment 分配内存、T.Parallel + 符号运算表达计算，由编译器自动分离 Cube/Vector 并插入同步；Expert 模式用 T.alloc_L1/T.alloc_ub/T.alloc_L0A/T.alloc_L0B/T.alloc_L0C 显式分配、T.tile.xxx 触发底层指令、with T.Scope("C"/"V") 标注执行域并手写同步；Hybrid 模式以 Developer 为主并混用少量 T.tile.*。Developer/Hybrid 常用 pass_configs：TL_ASCEND_AUTO_SYNC（自动核内同步）、TL_ASCEND_MEMORY_PLANNING（自动内存复用）、TL_ASCEND_AUTO_CV_COMBINE（自动 CV 分离）、TL_ASCEND_AUTO_CV_SYNC（自动跨核同步）；纯 Vector 或纯 Cube 通常只需前两个，存在 CV workspace 交互时再开启 AUTO_CV_COMBINE/AUTO_CV_SYNC。T.Kernel 在 Ascend 上只接受一维 block 网格：Developer 写法为 with T.Kernel(block_num, threads=2, is_npu=True) as cid，Expert 写法为 with T.Kernel(block_num, is_npu=True) as (cid, vid)；threads 只能为 1 或 2。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'balanced',
    tags: ['tilelang', 'Developer', 'Expert', 'Hybrid', 'pass_configs', 'TL_ASCEND_AUTO_SYNC', 'TL_ASCEND_AUTO_CV_COMBINE', 'T.Kernel', 'T.Scope'],
    source: 'TileLang Ascend Programming Model Guide & tilelang/language/kernel.py',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'tilelang',
      topic: 'programming_modes',
      targetSoc: 'Ascend 910B / 950DT (dav-2201 / dav-3510)',
      cannVersion: '8.5+',
    },
  },
  {
    id: 'curated-tilelang-memory-allocation-scopes',
    collection: 'cann_static_specs',
    title: 'TileLang Ascend 内存分配与 scope 映射：alloc_shared / alloc_ub / alloc_L1 / L0A-C',
    content:
      '【核心 API】TileLang 源码定义：T.alloc_shared(shape, dtype, scope="shared") 默认动态 shared，由 InferAllocScope 根据上下文推断为 shared.l1（L1）或 shared.ub（UB）；T.alloc_fragment(shape, dtype, scope="local.fragment") 对应 L0 累加器/片段；Expert 显式 API 为 T.alloc_ub → shared.ub（UB）、T.alloc_L1 → shared.l1（L1）、T.alloc_L0A → wmma.matrix_a（L0A）、T.alloc_L0B → wmma.matrix_b（L0B）、T.alloc_L0C → wmma.accumulator（L0C）；T.alloc_var(dtype, init, scope="local.var") 分配标量变量。对齐要求：GM 无要求，UB 与 L1 32B 对齐，L0A/L0B 512B 对齐，L0C 64B 对齐。典型容量：Ascend910B L0A/L0B 64KB、L0C 128KB、L1 512KB、UB 192KB；Ascend950DT L0C 256KB、UB 248KB（SIMT 216KB）。注意 TileLang 新世代（tilelang.ascend.language，TileKernels 实际使用）使用小写 alloc_shared（默认 shared.dyn 即 UB）、alloc_l1、alloc_l0a/alloc_l0b/alloc_l0c，以及 T.annotate_buffer_versions 做多版本缓冲；与旧版 tilelang.language 的 alloc_L1/alloc_L0A 命名不同。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'memory_gm_ub',
    tags: ['tilelang', 'T.alloc_shared', 'T.alloc_fragment', 'T.alloc_ub', 'T.alloc_L1', 'T.alloc_L0A', 'T.alloc_L0B', 'T.alloc_L0C', 'shared.ub', 'shared.l1', 'wmma', '32B对齐'],
    source: 'tilelang/language/allocate.py & TileLang Ascend API References',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'tilelang',
      topic: 'memory_allocation_scopes',
      targetSoc: 'Ascend 910B / 950DT (dav-2201 / dav-3510)',
      cannVersion: '8.5+',
    },
  },
  {
    id: 'curated-tilelang-copy-semantics',
    collection: 'cann_static_specs',
    title: 'TileLang T.copy 搬运路径、尾块 BufferRegion 与列方向 strided 限制',
    content:
      '【核心 API】T.copy(src, dst) 支持 GM→L1、L1→L0A/L0B、L0C→GM、GM→UB、UB→GM、UB→UB 等路径，底层 lowering 为 Ascend 的 DataCopy/DataCopyPad。旧版文档称 UB 与 L1 需经 GM workspace 中转；但源码 tilelang/language/copy_op.py 的 npu_copy_v2 对跨 CV 拷贝（UB→L1、L0C→UB）有专门处理：允许 shape 有一个维度相差 2 倍，UB→L1 在 A5 上需传 tmp 用于 ND→NZ 转换，另支持 pad_value（UB 未用区填充，默认 0）、transpose、enable_relu、unit_flag（L0C→GM 与 mma 融合）、real_k/real_n（运行时有效 K/N）、scale（L0C→GM 随路量化，仅允许 float32→int8/uint8、int32→int8/uint8、int32→float16 等组合，scale≥0）。尾块处理：使用 BufferRegion 显式切片 GM 与 UB 两侧的 valid extent（如 T.min(block_M, M - m_start)），输出侧同样限制 valid extent，避免不同尾块写重叠。重要限制：DataCopyPad 模型是行内连续、行间可 gap，不支持列方向（行内）strided 访问；当切片列维（最后一个 extent≠1 的维度）不是 buffer 最内维且其后还有 shape>1 的维度时，会产生静默数据错位，需降维到 3D 或调整布局。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'memory_gm_ub',
    failureClass: 'memory_violation',
    tags: ['tilelang', 'T.copy', 'npu_copy_v2', 'DataCopyPad', 'BufferRegion', '尾块', 'pad_value', 'strided', '跨CV', 'unit_flag'],
    source: 'tilelang/language/copy_op.py & TileLang Ascend Memory Guide',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'tilelang',
      topic: 'copy_semantics',
      targetSoc: 'Ascend 910B / 950DT (dav-2201 / dav-3510)',
      cannVersion: '8.5+',
    },
  },
  {
    id: 'curated-tilelang-gemm-v0-fractal',
    collection: 'cann_static_specs',
    title: 'TileLang T.gemm_v0 / T.mma 矩阵乘、分形维度与累加器初始化规范',
    content:
      '【核心 API】Ascend 后端使用 T.gemm_v0(A, B, C, transpose_A=False, transpose_B=False, init=False, kL0Size=128, n_actual=None, use_hf32=False)：A/B 位于 L1（T.alloc_L1 / alloc_shared 推断为 L1），C 位于 L0C（T.alloc_L0C / alloc_fragment），内部处理 L1→L0A/L0B 搬运；支持 float16、bfloat16、float32、int8，C 为 float32（FP 输入）或 int32（INT8 输入）。init=True 时先清零 C，之后 K 维子块使用 init=False 累加；首个有效 K 子 tile 清零 fp32 L0C，后续累加。kL0Size 必须是 16 的倍数且 ≤4095，默认 128；L0C 利用率低或需 L0 双缓冲时可调小。n_actual 仅 transpose_B 路径有效且为 16 的倍数；use_hf32 仅对 fp32 输入有意义，以 10-bit 尾数换吞吐。最小分形约束：L0A 16×(32B/sizeof)、L0B (32B/sizeof)×16（均 512B），L0C 固定 16×16（256 元素）；FP16/BF16 要求 M≥16、K≥16、N≥16，INT8 要求 K≥32，FP32 要求 K≥8。更低层的 T.mma(A, B, C, init=False) 不支持 transpose_A/transpose_B，需配合 T.alloc_L0A/L0B 与 T.annotate_layout 的 ZN 布局。注意旧版 T.gemm 是 GPU 风格通用接口（warp policy），Ascend 后端应以 T.gemm_v0 为准；TileLang 新世代（tilelang.ascend.language）的 T.gemm 支持 clear_accum/unit_flag_ctrl 并可作用于 L0 区域。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8'],
    bottleneckType: 'compute_cube',
    failureClass: 'systematic_accuracy',
    tags: ['tilelang', 'T.gemm_v0', 'T.mma', 'T.alloc_L1', 'T.alloc_L0C', '分形', '16x16', 'transpose_B', 'init', 'kL0Size', 'use_hf32'],
    source: 'tilelang/language/ascend.py & tilelang/language/allocate.py',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'tilelang',
      topic: 'gemm_v0_fractal',
      targetSoc: 'Ascend 910B / 950DT (dav-2201 / dav-3510)',
      cannVersion: '8.5+',
    },
  },
  {
    id: 'curated-tilelang-pipelined-persistent',
    collection: 'cann_static_specs',
    title: 'TileLang T.Pipelined 软件流水与 T.Persistent 多轴任务映射规范',
    content:
      '【核心 API】T.Pipelined(start, stop=None, num_stages=0, order=None, stage=None, sync=None, group=None, cross_interval=1) 将循环拆分为 Prologue/Steady/Epilogue 并自动多级缓冲，num_stages 表示生产-消费之间使用的最大 buffer 版本数，0 表示不启用；cross_interval 控制跨核同步间隔（1 为每轮同步）。常用 num_stages=2（或 3），需按版本数核算 UB/L1 占用；循环次数必须静态可确定，不支持依赖 tensor 值的动态边界。核内流水线与核间流水线不能同时开启；启用核间流水线需开启 tl.ascend_auto_cv_combine 与 tl.ascend_auto_cross_core_sync。T.Persistent(domain, wave_size, index, group_size=8) 将多维任务域按 wave 映射到核，使相邻任务尽量落在同一核或相邻 wave 以提升 L2 局部性；group_size 对最后一维分组，最后一维 extent 需被 min(group_size, extent) 整除。注意 T.Persistent 在 TileLang 新世代中还支持 num_stages 参数并与 T.annotate_buffer_versions 配合（TileKernels 实际用法）。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'pipeline_bubble',
    tags: ['tilelang', 'T.Pipelined', 'num_stages', 'T.Persistent', 'wave_size', 'group_size', 'cross_interval', '软件流水', '多级缓冲', 'L2局部性'],
    source: 'tilelang/language/pipeline.py & tilelang/language/persistent.py',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'tilelang',
      topic: 'pipelined_persistent',
      targetSoc: 'Ascend 910B / 950DT (dav-2201 / dav-3510)',
      cannVersion: '8.5+',
    },
  },
  {
    id: 'curated-tilelang-sync-primitives',
    collection: 'cann_static_specs',
    title: 'TileLang Ascend 核内与跨核同步原语：set_flag / wait_flag / cross_flag / barrier',
    content:
      '【核心 API】核内同步：T.set_flag(src, dst, eventId) 与 T.wait_flag(src, dst, eventId) 标记与等待流水线事件，pipe 名称字符串为 "fix"、"mte1"、"mte2"、"mte3"、"m"、"v"；T.barrier_all() 为所有管线全局屏障；T.pipe_barrier(pipe) 为特定管线屏障（如 "MTE3"、"V"）；T.sync_all() 为全局同步。手动同步必须保护完整 ownership 生命周期：READY 在 producer 异步写完成后交给 consumer，consumer 持有直到最后一次读取完成；Set/Wait 必须完整配对（含初始与最终归还 token），未配对事件可能影响后续调用；store 之前的 barrier 不保护 store 之后的下一轮复用。eventId 的身份包含有向 (src_pipe, dst_pipe) pair，反向 pair 是独立编号空间。跨核同步：T.set_cross_flag(pipe, flag, mode=2) 与 T.wait_cross_flag(flag)；Vector 核数据产出使用 "MTE3"，Cube 核使用 "FIX"（在 Vector 逻辑中使用 "FIX" 会触发非法指令）。mode 控制同步范围：0 所有 AIC/AIV 之间，1 同组 AIV 之间，2 同组 AIC 与 AIV 之间。新世代 API 对应 T.ascend_set_flag(hard_event, event_id) / T.ascend_wait_flag / T.ascend_pipe_barrier(pipe_t)，其中 hard_event 使用方向字符串（如 "MTE3_MTE2"、"V_MTE2"、"MTE2_V"），与旧版 (src, dst) 分离参数形式不同。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'sync_overhead',
    failureClass: 'timeout',
    tags: ['tilelang', 'T.set_flag', 'T.wait_flag', 'T.barrier_all', 'T.pipe_barrier', 'T.set_cross_flag', 'T.wait_cross_flag', 'MTE3', 'FIX', 'eventId', '跨核同步'],
    source: 'tilelang/language/ascend.py & tilelang/language/ascend_tile.py',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'tilelang',
      topic: 'sync_primitives',
      targetSoc: 'Ascend 910B / 950DT (dav-2201 / dav-3510)',
      cannVersion: '8.5+',
    },
  },
  {
    id: 'curated-tilelang-parallel-tile-ops',
    collection: 'cann_static_specs',
    title: 'TileLang T.Parallel 与 T.tile.* 元素级指令支持边界与约束',
    content:
      '【核心 API】T.Parallel 在 Ascend 上被 lowering 为 T.tile.xxx Buffer 级 SIMD 指令，支持 1D 与 2D 并行及 serial+parallel 组合，不支持 3D 及以上；循环边界必须是编译期常量（IntImm），不支持动态变量。支持简单赋值、算术、标量运算、1D→2D 广播与复合表达式分解；不支持 if-else 条件分支与 T.if_then_else（SIMD 无元素级条件，应改用 T.tile.compare + T.tile.select）、tir.reinterpret（用 T.reinterpretcast）、T.int8 显式转换（用 T.tile.cast）、非线性索引与动态 shift。T.tile.* 提供 add/sub/mul/div/max/min、exp/ln/abs/reciprocal/sqrt/rsqrt/relu、axpy/leaky_relu/sin/cos/silu/mul_add_dst、bitwise_*、compare/select、gather_mask、cast、fill、createvecindex、arith_progression、transpose、atomic_add、sort/merge_sort/topk 等。约束：T.tile.compare 要求数据总量 256B 对齐；int32 只有 EQ 有效，LT/LE/GT/GE 会被退化为 vcmpv_eq，推荐先 cast 到 fp32；所有 compare 模式遇 NaN 返回 False（可用 EQ(x,x) 检测 NaN）；select 的 VSEL_CMPMASK_SPR 模式上限 64 元素且 int32 不可用，超过 64 元素会静默错误，应按 N 与 dtype 选择 VSEL_TENSOR_TENSOR_MODE。T.tile.transpose 硬件加速仅支持 2/4 字节类型（fp16/int16/uint16/fp32/int32），bf16/int8/int64 会回退标量路径。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'compute_vector',
    failureClass: 'compile_error',
    tags: ['tilelang', 'T.Parallel', 'T.tile', 'T.tile.compare', 'T.tile.select', 'T.tile.cast', 'T.tile.transpose', 'VSEL_CMPMASK_SPR', 'NaN', '256B'],
    source: 'tilelang/language/ascend_tile.py & TileLang Ascend Language Reference',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'tilelang',
      topic: 'parallel_tile_ops',
      targetSoc: 'Ascend 910B / 950DT (dav-2201 / dav-3510)',
      cannVersion: '8.5+',
    },
  },
  {
    id: 'curated-tilelang-ascend-constraints',
    collection: 'cann_static_specs',
    title: 'TileLang Ascend 后端硬性约束：一维 Kernel、静态循环、Host 零物理拷贝',
    content:
      '【强制约束】1) T.Kernel 只接受一维 block 网格，多维任务需折叠后用 cid 解码或使用 block_metadata；2) threads 只支持 1 或 2，不支持 128 等大值；3) 循环次数不能依赖 tensor 值（如 T.Pipelined(batch_sizes[bz]) 报错），动态批次应改用静态最大迭代 + 条件判断；4) 部分 CUDA/GPU 专用 API（如通用 T.gemm）在 Ascend 后端不可直接使用，应查当前源码与 examples 确认 Ascend API；5) Ascend910 L0C 为 128KB（float32 累加时 block_M×block_N ≤ 16384），950 为 256KB，超出会导致编译失败或运行时异常；6) T.copy 不支持列方向 strided 切片；7) Host 侧禁止改动 NPU 张量 buffer 内容或触发隐式 aclnn：.contiguous()、非连续张量的 reshape（隐式 contiguous）、torch.nn.functional.pad/cat/interpolate、torch.cat/stack、.to(dtype)（aclnnCast）、.clone()/.copy_()、输出侧切片后再 reshape 均属违规；只允许证明仅修改 stride/shape metadata 的 view/reshape/transpose/permute/expand。非连续输入可把 stride/shape 作为 JIT 编译期常量传入 kernel（避免 GM tensor 搬运），kernel 内用 T.alloc_var 累加偏移并逐行连续 T.copy。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'balanced',
    failureClass: 'audit_rejected',
    tags: ['tilelang', '约束', '一维Kernel', 'threads', '静态循环', 'L0C', 'aclnn', 'host拷贝', 'stride', 'T.alloc_var', 'reshape'],
    source: 'cannbot-skills tilelang-op-design Ascend Constraints & TileLang Source',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'tilelang',
      topic: 'ascend_constraints',
      targetSoc: 'Ascend 910B / 950DT (dav-2201 / dav-3510)',
      cannVersion: '8.5+',
    },
  },
  {
    id: 'curated-tilelang-cv-fusion-workspace',
    collection: 'cann_static_specs',
    title: 'TileLang CV 融合：1:2 核配比、workspace/vid 与 threads=2 消除范式',
    content:
      '【工程规范】Ascend NPU 每个 AI Core 有 1 个 Cube 核与 2 个 Vector 核（1:2），Expert 模式下 with T.Kernel(block_num, is_npu=True) as (cid, vid) 中 vid 取 0 或 1，两个 V 核默认执行相同代码，必须用 vid 让二者分担任务（按行切分 block_M_2 = block_M // 2，或按任务切分 task_id = cid*VEC_NUM + vid），并保证读写索引逻辑一致（同一数据在不同阶段使用同一索引公式）。Cube 侧不涉及 vid，读取完整 block。Cube 与 Vector 之间的数据传递：旧版常用 GM workspace（@tilelang.jit(workspace_idx=[...]) + 签名中的 workspace 参数），路径为 L0C→workspace→UB 与 UB→workspace→L1；Developer 模式推荐用 threads=2 + T.Kernel(...) as cid 由编译器自动并行两个 V 核并消除 vid 与 workspace，将两跳搬运合并为片上 T.copy（注意：编译器可能仍生成 GM 中转，不能把该写法解释为硬件片上直连）。同时应开启 TL_ASCEND_AUTO_CV_COMBINE 与 TL_ASCEND_AUTO_CV_SYNC 处理自动分离与跨核同步。跨核同步使用 T.set_cross_flag("MTE3"/"FIX", flag) 与 T.wait_cross_flag(flag)，Vector 侧用 MTE3，Cube 侧用 FIX。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'sync_overhead',
    tags: ['tilelang', 'CV融合', 'workspace', 'vid', 'VEC_NUM', 'threads=2', 'T.set_cross_flag', 'T.wait_cross_flag', 'MTE3', 'FIX', 'AIC', 'AIV'],
    source: 'TileLang Ascend Programming Model Guide & tilelang/language/ascend.py',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'tilelang',
      topic: 'cv_fusion_workspace',
      targetSoc: 'Ascend 910B / 950DT (dav-2201 / dav-3510)',
      cannVersion: '8.5+',
    },
  },
  {
    id: 'curated-tilelang-debug-diagnostics',
    collection: 'cann_static_specs',
    title: 'TileLang Ascend 调试与错误诊断：printf、dump_tensor、生成源码与 IR 检查',
    content:
      '【调试规范】设备端调试可用 T.printf(format_str, *args)（支持 %d/%i/%f/%x/%s/%p，Buffer 参数自动转换为访问指针）与 T.dump_tensor(tensor, desc, dump_size, shape_info=())（支持 ub/l1/l0c/global buffer，desc 为自定义 uint32 标记，shape_info 可格式化输出）；两者在调试完成后应移除以免影响性能。编译期可通过 kernel.get_kernel_source() 查看生成的 AscendC 代码，使用 @tilelang.jit(debug_root_path=...) 保留生成产物；Pass 层问题可在 engine/lower.py 的 lower() 中打印 IR 或对比修复前后 IR。常见错误定位：Cube 与 Vec 循环 extent 不匹配（Vec loop times is not enough）；跨核同步点自动插入的 set_cross_flag/wait_flag 死锁或数据竞争；workspace 张量切片越界；T.Pipelined num_stages 读写重叠冲突；Core Dump 可用 GDB 查看 C++ 堆栈；编译报错可检查生成源码中的 API/语法错误。性能分析使用 msprof op 或 msprof op simulator，观察计算/内存热力图、Roofline、Cache 热力图与流水图。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'balanced',
    tags: ['tilelang', 'T.printf', 'T.dump_tensor', 'get_kernel_source', 'debug_root_path', 'IR', 'msprof', 'Troubleshooting', '调试'],
    source: 'tilelang/language/ascend.py & TileLang Error Fixer Skill',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'tilelang',
      topic: 'debug_diagnostics',
      targetSoc: 'Ascend 910B / 950DT (dav-2201 / dav-3510)',
      cannVersion: '8.5+',
    },
  },
  {
    id: 'curated-tilelang-perf-optimization',
    collection: 'cann_static_specs',
    title: 'TileLang Ascend 性能优化：多级流水、UB 版本预算、尾块合并与任务映射',
    content:
      '【优化规范】性能分析以逐 case kernel latency 与 profiling 证据为准，先还原每个 case 的 dispatch 分支、tile 与执行域，再按语义路径、dtype、瓶颈特征分组。瓶颈分类：计算受限、搬运受限、标量/调度受限、并行度受限（独立任务少于可用核或核间尾差大）、launch 受限与混合瓶颈。常用优化：1) 多级流水——T.Pipelined(num_stages=2/3) 与 T.annotate_buffer_versions 建立跨迭代 buffer 版本，必须核算所有存活 buffer 的 footprint（含版本数、对齐 padding、常驻数据与安全余量），以生成代码和 latency/overlap 验证是否真正生效；2) T.Persistent 多轴任务映射保持 L2 局部性，避免热循环中不必要的扁平索引解码；3) 尾块并入主 T.Pipelined 循环，用 T.copy 的 pad_value 填充 gap 并配合尾块 mask pass，避免 host padding 与分离 tail 分支和双缓冲跟踪冲突；4) 规则逐元素用 T.Parallel 或 T.tile.*，离散索引/复杂分支/原子操作用 SIMT；5) 归约轴放 UB、广播参数常驻 UB、fp32 统计量；6) 小任务核数不超过独立任务数，避免空核；7) 只消费一次的流式数据可用 l2_cache_ctrl="NOTALLOC_KEEP" 避免污染 L2（新世代 API）。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'pipeline_bubble',
    tags: ['tilelang', '性能优化', 'T.Pipelined', 'num_stages', 'annotate_buffer_versions', 'T.Persistent', '尾块合并', 'pad_value', 'L2', 'msprof', 'bound'],
    source: 'cannbot-skills tilelang-perf-optimization & tilelang-performance-best-practices',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'tilelang',
      topic: 'perf_optimization',
      targetSoc: 'Ascend 910B / 950DT (dav-2201 / dav-3510)',
      cannVersion: '8.5+',
    },
  },
  {
    id: 'curated-tilelang-newgen-tilekernels-api',
    collection: 'cann_static_specs',
    title: 'TileLang 新世代 Ascend 方言（TileKernels 实测）：SimdVF / SimtVF / macro / dynamic',
    content:
      '【实测 API】真实 Ascend 算子代码（TileKernels 的 *_asc.py）使用 from tilelang.ascend import language as T 与 from tilelang.ascend.language import simd as S，与旧版 tilelang.language 存在 API 代差，编写新算子时必须按实际导入版本核对。核心形态：T.prim_func + T.Tensor 声明张量，T.dynamic("name") 声明动态维度，T.StridedTensor(shape, strides, dtype) 支持跨步输入；T.Kernel(num_vec_cores) as core_id 为一维核网格（无 threads 参数，线程域在 VF 内声明）；@T.macro 复用代码片段；with T.SimdVF() 启动寄存器级 SIMD 向量函数（S.vld/vsts/vcvt/vdup/vmull/vmula/vadd/vsub/vmul/vgather2/vscatter/vcmps/vsel/vxor/alloc_local/alloc_var 等），with T.SimtVF(threads=N) 启动 SIMT 线程函数（可用 T.Parallel、T.alloc_fragment、T.alloc_reducer/reducer_init/reducer_update/finalize_reducer）；T.Persistent(domain, wave_size, index, group_size=..., num_stages=...) 做持久化任务映射；T.annotate_buffer_versions({buf: versions}) 声明多版本缓冲；同步使用 T.ascend_set_flag(hard_event, event_id)、T.ascend_wait_flag、T.ascend_pipe_barrier(pipe_t)，方向字符串如 "MTE3_MTE2"、"V_MTE2"、"MTE2_V"、"V_MTE3"；T.copy 支持 pad_value 与 l2_cache_ctrl（如 "NOTALLOC_KEEP"）；T.view 做零拷贝类型视图，T.make_tensor 从指针构造张量，T.const 声明编译期常量。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32', 'INT64'],
    bottleneckType: 'balanced',
    tags: ['tilelang', 'TileKernels', 'tilelang.ascend.language', 'T.SimdVF', 'T.SimtVF', 'T.macro', 'T.dynamic', 'T.StridedTensor', 'T.annotate_buffer_versions', 'S.vld', 'T.ascend_set_flag', 'l2_cache_ctrl'],
    source: 'TileKernels *_asc.py Cross-Checked Against TileLang Ascend Dialect Source',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'tilelang',
      topic: 'newgen_tilekernels_api',
      targetSoc: 'Ascend 950DT / 950PR (dav-3510)',
      cannVersion: '9.2+',
    },
  },
  {
    id: 'curated-tilelang-ub-budget-alignment',
    collection: 'cann_static_specs',
    title: 'TileLang Ascend UB 容量预算、32B 对齐与多版本缓冲占用核算',
    content:
      '【容量规范】TileLang 将 Ascend 的 L1（shared.l1）与 UB（shared.ub）统一抽象为 shared 层级，Developer 模式由编译器根据上下文推断。UB 物理与用户可用容量：Ascend 910B 每 AIV 192KB；Ascend 950 每 AIV 物理 256KB、用户可用 248KB，启用 SIMT 时因 DCache 至少预留 32KB 可用约 216KB（DCache 可配 32-128KB）。UB 对齐要求 32B；L1 32B；L0A/L0B 512B；L0C 64B。容量预算公式：总占用 = Σ(每个 buffer 的 padded 元素数 × dtype 字节数 × versions) + 常驻数据 + 对齐 padding + 安全余量，必须 ≤ 用户可用容量。开启 T.Pipelined(num_stages=N) 或 T.annotate_buffer_versions 会按版本数倍增对应 buffer 占用；T.alloc_shared 同时分配过多缓冲或 tile 过大，会在编译期触发 UB overflow/shared memory limit，或运行时越界。优化时可复用输入缓冲作输出（reuse_input，前提 dtype 一致且依赖满足）、用 T.annotate_buffer_versions 显式控制版本、在预算紧张时优先降低缓冲版本数而非过度缩小 tile，并用 msSanitizer 与生成代码检查 UB 分配总量。',
    dtypes: ['FP16', 'BF16', 'FP32', 'INT8', 'INT32'],
    bottleneckType: 'memory_gm_ub',
    failureClass: 'compile_error',
    tags: ['tilelang', 'UB', 'T.alloc_shared', 'T.alloc_ub', '32B对齐', 'num_stages', 'annotate_buffer_versions', 'UB溢出', '容量预算', '248KB', '216KB', '192KB'],
    source: 'TileLang Ascend Memory Guide & TileKernels UB Budgeting Practice',
    createdAt: SEED_TIMESTAMP,
    metadata: {
      kernelLanguage: 'tilelang',
      topic: 'ub_budget_alignment',
      targetSoc: 'Ascend 910B / 950DT (dav-2201 / dav-3510)',
      cannVersion: '8.5+',
    },
  },
];
