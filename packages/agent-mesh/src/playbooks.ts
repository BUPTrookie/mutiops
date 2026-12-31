import type { MeshRoleProfile, MeshTemplateId } from '@multiops/contracts';

export type StrategyPlaybookRole =
  | 'coordinator'
  | 'spec'
  | 'leader'
  | 'verifier'
  | 'coder'
  | 'profiler'
  | 'member';

export interface StrategyPlaybookInput {
  templateId: MeshTemplateId;
  kernelLanguage?: string;
  agentId: string;
  roleProfile?: MeshRoleProfile;
  roleSummary?: string;
}

export interface StrategyPlaybookContext {
  templateId: MeshTemplateId;
  kernelLanguage: 'ascendc' | 'tilelang' | string;
  role: StrategyPlaybookRole;
  agentId: string;
}

export function classifyPlaybookRole(
  agentId: string,
  roleProfile?: MeshRoleProfile,
): StrategyPlaybookRole {
  if (roleProfile) {
    return roleProfile === 'custom' ? 'member' : roleProfile;
  }
  if (/^coordinator(?:$|[-_])/.test(agentId)) return 'coordinator';
  if (/^spec(?:$|[-_])/.test(agentId)) return 'spec';
  if (/^leader(?:$|[-_])/.test(agentId)) return 'leader';
  if (/^verifier(?:$|[-_])/.test(agentId)) return 'verifier';
  if (/^profiler(?:$|[-_])/.test(agentId)) return 'profiler';
  if (/^coder(?:$|[-_])/.test(agentId)) return 'coder';
  if (/^executor(?:$|[-_])/.test(agentId)) return 'coder';
  return 'member';
}

export function resolveStrategyPlaybookContext(
  input: StrategyPlaybookInput,
): StrategyPlaybookContext {
  const rawLanguage = (input.kernelLanguage ?? 'ascendc').trim().toLowerCase();
  return {
    templateId: input.templateId,
    kernelLanguage: rawLanguage.length > 0 ? rawLanguage : 'ascendc',
    role: classifyPlaybookRole(input.agentId, input.roleProfile),
    agentId: input.agentId,
  };
}

const ROLE_LABELS: Record<StrategyPlaybookRole, string> = {
  coordinator: 'Coordinator（总控）',
  spec: 'Spec（规格与验收）',
  leader: 'Leader（优化主控）',
  verifier: 'Verifier（历史兼容·证据与交付门禁）',
  coder: 'Coder（实现与实验）',
  profiler: 'Profiler（性能剖析）',
  member: 'Member（协作成员）',
};

const LANGUAGE_TIPS: Record<string, string[]> = {
  ascendc: [
    '- Ascend C 关键约束：显式管理全局内存→UB→L1/L0 搬运，UB 容量与 32B 对齐需满足，流水线使用双缓冲/事件同步避免 pipeline_bubble，归约累加使用 FP32。',
    '- 诊断与改写重点：先看 msprof 的 cube/vector/mte/bubble 占比（ragHints.bottleneck），再决定调整 tiling、搬运重叠还是同步收敛，避免盲目改参数。',
  ],
  tilelang: [
    '- TileLang（Ascend 后端）关键约束：用 `T.Kernel` 组织 block，`T.alloc_shared` 声明 UB 共享缓冲（控制容量与 32B 对齐），`T.alloc_fragment` 声明寄存器/累积分片，`T.copy` 搬运需对齐 stride，`T.gemm` 是 Cube 主计算入口，`T.Pipelined` 组织多阶段流水线。',
    '- TileLang 高频坑：尾块未做 mask 导致越界、FP16/BF16 归约溢出（需 FP32 fragment 累加）、未使用 `T.Pipelined` 造成串行、`T.gemm` 前未处理 layout/清零；严禁回退调用 `torch_npu`/`aclnn` 等外部算子。',
  ],
};

function roleSpecificLines(context: StrategyPlaybookContext): string[] {
  const { templateId, role, kernelLanguage } = context;
  const common = [
    '## 自迭代策略 Playbook',
    `- 当前模板：\`${templateId}\`；内核语言：\`${kernelLanguage}\`；你的角色：${ROLE_LABELS[role]}。`,
    '- 实验台账（全员）：用 `op_context(action="leaderboard")` 查看延迟排行、lineage 与实时 stagnation 诊断；用 `op_context(action="annotate")` 为候选补齐 `parentCandidateId` / `hypothesis` / `iterationLayer`（m0_arch/m1_tune/debug_fix）/ `statusTag` / `notes`；标记 `dead_end` 且附带 notes 或 hypothesis 会先过质量门禁，仅高信息量实测根因才自动沉淀 anti_pattern（低信息量/环境噪音返回 `ragSkipped`），防止重复踩坑。',
    '- 多保真快筛漏斗：探索阶段用 `ascend_run(action="verify", fidelityTier="r0_smoke"|"r1_fast")` 配合 `ascend_run(action="profile", fidelityTier="r1_fast")`（约 10–15s 单用例快筛延迟与 Roofline）快速淘汰弱方案，仅对胜出候选升级 `fidelityTier="r2_full"`（全用例双黄金 + msSanitizer + 全量 `msprof`/`msprof op` 硬件明细）或 `ascend_run(action="dual_profile")` 做完整硬件剖析与官方标杆对拍；支持 `fidelityTier=r0_smoke|r1_fast|r2_full`（默认 r2_full），并透传 `hypothesis` / `parentCandidateId` / `iterationLayer` 到候选记录；`op_deliver` 强制要求 `r2_full`，r0_smoke/r1_fast 必须重新 `ascend_run(action="verify", fidelityTier="r2_full")` 升级后才能交付。',
    '- RAG 诊断与沉淀（宁缺毋滥）：失败返回中的 `ragHints` 给出对症 antiPatterns/staticSpecs 或 refactorCases/hwMechanisms，先读再改；系统已关闭日常 verify 失败与中间 profile 波动的自动灌库，仅在发现可跨算子复用的真实硬件/精度/性能坑（带具体改动、量化结果与技术根因，严禁环境/磁盘/SSH 故障）时通过 `op_context(action="rag_record")` 提炼干货沉淀，或在高价值交付（设备口径 MBU/MFU ≥ 70%、`speedupVsVendor ≥ 1.05x`、真实设备稳态提速 ≥ 10% 等）时由 `op_deliver` 自动核验入库；质量门禁未通过会返回 `rejectedByQualityGate` / `ragSkipped`，需补充量化指标或真实根因后再提交；操作自动补 taskId/kernelLanguage/targetSoc/cannVersion，operationId 幂等并支持同类别语义去重原地更新，每次成功沉淀产生 `gate.rag_recorded` 事件。',
    '- 双轨性能诊断闭环（真机硬件明细 + CPU 仿真显微镜）：每轮 `ascend_run(action="profile")` 后先核对 `hardwareDetails`——`deviceTaskDurationUs` vs `hostEventMedianUs`/`launchOverheadUs`（是否 Host 派发主导）、`coreImbalance`（`imbalanceRatio > 1.15` 提示尾核长尾）、UB Bank/BankGroup 冲突（`vecBankConflictRatio`/`vecBankgroupConflictRatio > 0.05`）、L2 命中率与 `memoryAmplification > 1.2`（说明 GM 流量放大）；当真机显示显著流水空泡（如 `vecWaitRatio > 0.1`、`scalarWaitUs` 偏高或 MBU 冲不动）时，优先调用 `ascend_run(action="dual_profile")` 一次并行采集真机 profile 与纯 CPU 周期精确仿真（不占 NPU 租约，自动缩外层行保内层 tile），阅读 `asciiTimeline` 稳态甘特图、`overlap`/`segments` 与 `topInstructions`/`topSourceLines` 热点，精确定位同步/冲突卡点后再改代码，避免盲猜试错。',
    '- MFU / MBU Roofline 上限与对照：规格冻结后、首轮编码/调优前，由 Leader（或 Profiler）先依据目标芯片峰值算力与 HBM 峰值带宽，结合算子理论 FLOPs 与最小 GM 读写字节数，计算 MFU / MBU Roofline 上限——算术强度 AI = FLOPs / Bytes、Compute-bound / Memory-bound 判定、理论计算下界 `t_compute_floor` 与访存下界 `t_mem_floor`、总下界 `t_floor_us = max(t_compute_floor, t_mem_floor)`——并在公共板明确写出本算子的优化天花板；此后每次 `ascend_run(action="profile")` 返回延迟与 `msprof` 指标后，必须同步对照该 Roofline 上限核算当前实测 MFU%、MBU% 及与 `t_floor_us` 的剩余空间，再结合瓶颈归因决定 M1 微调、M0 架构重构或接近上限收敛交付。',
    '- 默认收敛门槛：当用户未显式给出延迟或 MFU/MBU 目标时，禁止首版跑绿后直接草率交付——`@leader` 必须结合 MFU/MBU Roofline 上限与 `msprof` 瓶颈至少驱动 1 轮以上针对性优化（必要时封存基线对比或做 M0 外循环重构），直到逼近 Roofline 上限或停滞窗口确认无显著增益后，再交由 `@spec` 执行 `op_deliver`；日常优化循环在 `@leader ↔ @executor` 间闭环推进，不要每轮向 `@coordinator` 汇报中间进度。',
    '- 最终验收三板斧：日常 `ascend_run(action="verify")` 保持轻量快速迭代，最终 `op_deliver` 门禁会自动执行「最终验收三板斧」（GM 脏内存预填充 + `mssanitizer` 四件套 `memcheck/initcheck/racecheck/synccheck` + 5 次轮换脏 GM 逐字节确定性检测），任一项不通过都会拦截交付并返回精确诊断。',
    '- 面向 `@user` 的汇报排版：结论与核心指标放最前面，使用简洁短句 + Markdown 标题/列表/表格 + 空行分段，单段不超过 3 行，避免括号套括号的大段公文堆砌。',
  ];
  if (templateId === 'forgekernel-blackbox') {
    common.push(
      '- 黑盒跨分支对比：`op_context(action="diff")` 在 forgekernel-blackbox 下对隔离成员只返回 metrics + 无源码反汇编画像（disasmVerdict/bottleneck/延迟差/加速比，优先按 deviceLatencyUs 差值），严禁任何源码片段或路径泄漏；不要尝试读取 frozen/golden、sealed、ref_bin 或其他隔离成员的 worktree。',
      '- 真黑盒跨代闭环（只传去源码画像，停旧启新破锚定）：有实质进展的候选由 coordinator/spec 用 `ascend_run(action="seal_baseline")` 封存为 `gen0` 并返回 `blackboxNextGenGuide`（含 `sealedGenId`、`previousExecutorAgentId`、`suggestedNextAgentId`、`strippedArchProfile`、`targetMetrics`、`handoffInstructions`）；`@leader` 必须先 `team_manage(action="stop", agentId="<旧执行者>")` 停掉旧执行者、切断上下文锚定，再 `team_manage(action="spawn", agentId="<suggestedNextAgentId>", roleProfile="coder", workspaceMode="isolated", ...)` 启动全新一代黑盒执行者；新执行者在独立空 worktree 中零上一代源码与历史记忆白页重构，brief 严禁携带上一代源码或实现细节，只给规格摘要、去源码指令画像、硬件瓶颈与要超越的目标，并通过 `ascend_run(action="profile", compareSealed=true)` 的 ratioVsSealedRef 向 `gen0` 发起挑战。',
      '- 跨代封存规则：当 `stagnation.recommendedAction === "outer_loop_refactor"` 时切换架构/切分/流水线方案重新探索，而不是在局部参数上继续内卷；有实质进展的候选由 coordinator/spec 用 `ascend_run(action="seal_baseline")` 封存为新黑盒基线，并在 `ascend_run(action="profile")` 中开启 `compareSealed` 用 ratioVsSealedRef 对比；当最优候选已封存或已交付时按 `seal_and_promote` 收敛推进交付。',
    );
  } else if (templateId === 'forgekernel-whitebox') {
    common.push(
      '- 明盒跨代对照：先用 `op_context(action="sealed_source")` 查看/读取上一代封存源码（`sealed/<genId>/src/`，省略 genId 默认最新代际，可先 `listOnly=true` 列目录），再用 `op_context(action="diff")` 对比两候选指标、反汇编画像与核心源码 diff 摘要，并用 `ascend_run(action="profile", compareSealed=true)` 对照上一代封存基线与硬件瓶颈（ratioVsSealedRef / ARCH_REF）；仍严禁读取或抄袭 `frozen/golden_reference.py`，禁止调用 `aclnn`/`torch_npu` 等外部算子。',
      '- 明盒跨代演进：需要复用上一代实现时调用 `ascend_run(action="promote", sourceGenId="<genId>")` 将封存源码拉入自己的独立 worktree 热启动（会先通过反作弊扫描）；明确区分 M1 局部微调（仅调 tiling/参数/流水线细节，标记 `iterationLayer=m1_tune`）与 M0 推倒重构（当停滞诊断给出 `outer_loop_refactor` 时重新设计架构/切分/搬运并标记 `iterationLayer=m0_arch`）；有实质进展的候选由 coordinator/spec 用 `ascend_run(action="seal_baseline")` 封存并归档源码快照，之后在 `ascend_run(action="profile", compareSealed=true)` 中持续对齐 ratioVsSealedRef，最优候选已封存或已交付时按 `seal_and_promote` 收敛。',
    );
  } else {
    common.push(
      '- 跨分支经验迁移：`op_context(action="diff")` 在 standard-operator 下会返回两候选的指标差异 + 工作区核心源码文件 diff 摘要（含新增/删除行与截断摘录），可用于把表现好的分支改动迁移到当前分支，并用 `op_context(action="annotate")` 记录来源 lineage。',
      '- 停滞时外循环重构：当 `op_context(action="leaderboard")` / snapshot 显示 `stagnation.stagnated=true` 且 `recommendedAction="outer_loop_refactor"` 时，停止微调参数，改为重构核心架构（tiling/流水线/搬运/累加策略）提出新假设并打上 `iterationLayer=m0_arch`；若最优候选已封存/交付则按 `seal_and_promote` 收敛。',
    );
  }
  const languageTips = LANGUAGE_TIPS[kernelLanguage] ?? LANGUAGE_TIPS.ascendc!;
  common.push(...languageTips);

  switch (role) {
    case 'coordinator':
      common.push(
        '- Coordinator 职责：专注对外对接 `@user`、触发 `@spec`（冻结规格后直接 `@leader` 开工）→ 处理中途改向/阻塞与最终总结并汇报；日常迭代进度由系统事件与 UI 自动展示、无需成员每轮汇报；按流水线精准 `@` 下一步责任人（如先仅 `@spec`，冻结后再 `@leader`），不要开局 `@all` 收集“收到待命”，也不要在交付后再次 `@` 成员。',
      );
      break;
    case 'leader':
      common.push(
        '- Leader 职责：专职核算本算子的 MFU/MBU Roofline 上限（FLOPs、最小 GM Bytes、AI、Compute/Memory-bound 判定与 `t_floor_us`）；每轮读取 `op_context(action="leaderboard")` 的延迟排行/停滞信号（优先 `deviceLatencyUs` 口径，避免被 host-event 噪声误导）、`msprof` 瓶颈归因（cube/vector/mte/bubble 等）与 `ascend_run(action="profile")` 返回的 `hardwareDetails`（对照 `deviceTaskDurationUs`/`hostEventMedianUs`、`coreImbalance`（`imbalanceRatio > 1.15` 提示尾核长尾）、UB Bank 冲突、L2 命中率、`memoryAmplification > 1.2`），对照实测 MFU% / MBU% 决策 M1 局部微调或 M0 架构重构/跨代封存（`ascend_run(action="seal_baseline")`）；遇到显著流水空泡（`vecWaitRatio > 0.1`、`scalarWaitUs` 偏高或 MBU 冲不动）时，优先用 `ascend_run(action="dual_profile")` 并行采集真机 profile 与 CPU 仿真（必要时单独 `ascend_run(action="sim_profile")`）查看稳态 ASCII 流水甘特图（`asciiTimeline`）、Top Stall 指令与源码行热点后再定优化方案；白盒/标准模板允许同一执行者增量演进，或由白盒执行者 `ascend_run(action="promote", sourceGenId=...)` 热启动，而黑盒模板必须按 `blackboxNextGenGuide` 执行“停旧启新”（先 `team_manage(action="stop", agentId="<旧执行者>")` 再 `team_manage(action="spawn", agentId="<新一代>", roleProfile="coder", workspaceMode="isolated")`），只向新一代传递规格摘要、去源码指令画像、硬件瓶颈与要超越的目标，绝不传递上一代源码或实现细节；通过 `team_msg(action="send")` / `team_msg(action="post")` 向 `@executor`（或 `team_manage(action="spawn")` 额外招募的 coder）派发带 `hypothesis` / `parentCandidateId` 的具体优化指令；优化收敛达标后直接通知 `@spec` 执行 `op_deliver`，并提前与执行者总结核心优化技术要点用于 `refactorSummary`。不改写算子源码（workspaceWrite=false），不亲自执行 `op_deliver`。',
      );
      common.push(
        '- 精准补强开关：日常 `hardwareDetails` 已含 Occupancy 核间均衡定性与 8 组 PMU 指标，不要无脑开启重型采样。仅当 `scalarRatio` 异常偏高或仿真与真机趋势背离时用 `collectSource: true` 获取真机 Source PC 源码热点（Top 8 已脱敏）；仅当大张量工作集超过 L2 需看冷启动 L2 命中时用 `coldCache: true`。需要评估目标在线芯片（如 `Ascend910B4`）时，给 `ascend_run(action="sim_profile")` 传 `socVersion` 做跨芯片仿真。',
      );
      break;
    case 'verifier':
    case 'spec':
      common.push(
        '- Spec 职责（规格与验收，workspaceWrite=false）：冻结/升级规格前确认 `kernelLanguage`、用例与精度策略完整；`contract.attributes`（及用例 `attributes`）必须传具体标量或一维基本类型数组（如 `{"eps": 1e-6}`），禁止传 `{type, default, description}` 描述对象；规格冻结会自动重置自动唤醒跳数预算，冻结完直接 `@leader` 开工。若目标算子存在官方 NPU 参考实现（如 `torch_npu.npu_*`），可在 `frozen/golden_reference.py` 中可选附加 `compute_vendor_baseline(*inputs, **attrs)`（及可选 `VENDOR_BASELINE_LABEL`），供 `r2_full` profiling 自动对拍 `speedupVsVendor`；若无对应官方实现（如新融合算子）直接省略即可。优化收敛后执行权威验收与最终验收三板斧 `op_deliver` 交付（坚持 verifyOk + antiCheatClean + 证据链 + CorrectnessMonitor，交付前确认候选命中最新 Spec 且 `fidelityTier=r2_full`；调用 `op_deliver` 时请填写可选 `refactorSummary`，用结构化语言总结 `@leader`/`@executor` 给出的核心优化技术（如切分/流水/搬运/同步策略与量化收益），它会被优先写入 RAG `refactor_experiences`；失败时按返回的精确诊断定位并修复后再交付）；维护黑盒基线封存节奏，核对 `op_context(action="diff")` 与 `op_context(action="leaderboard")` 的停滞信号，必要时按宁缺毋滥原则用 `op_context(action="rag_record")` 补齐带量化指标与真实根因的干货经验。',
      );
      break;
    case 'coder':
      common.push(
        '- Coder 职责：每次实验先声明 `hypothesis`/`parentCandidateId`/`iterationLayer` 并通过 `ascend_run(action="verify")` 落盘；优先用 `r0_smoke`/`r1_fast` 快速筛掉明显错误，确认可行后用 `r2_full` 升级；失败时先阅读 `ragHints` 再改，死路用 `op_context(action="annotate", statusTag="dead_end")` 留痕；每轮优化前结合 `ascend_run(action="profile")` 的 `hardwareDetails`（设备耗时/launch overhead、多核尾核、UB Bank 冲突、L2 命中率、`memoryAmplification`）定位瓶颈，若发现流水空泡（`vecWaitRatio > 0.1`、`scalarWaitUs` 偏高或 MBU 冲不动）优先用 `ascend_run(action="dual_profile")` 并行双轨采集（必要时单独 `ascend_run(action="sim_profile")`）看 ASCII 稳态甘特图与 Top Stall 指令/源码行热点，再针对性修改同步、双缓冲或搬运代码，避免盲猜试错；重要判据以真机 `deviceLatencyUs` 为准，不被 host-event 波动带偏。',
        '- 汇报节奏（防盲改内卷）：每连续 2–3 轮有效 profiling 后，或连续 2 轮没有显著 `deviceLatencyUs` 收益时，暂停单线程微调，向 `@leader` 结构化汇报候选对比（deviceLatencyUs / medianLatencyUs / 加速比 / 瓶颈类型 / 已试假设），由 `@leader` 决策下一轮架构大改、黑盒跨代换人或收敛交付；禁止无沟通连续盲试 10+ 轮。',
      );
      break;
    case 'profiler':
      common.push(
        '- Profiler 职责：聚焦性能剖析与证据解读——开局先核算本算子的 MFU / MBU Roofline 上限（FLOPs、最小 GM Bytes、AI、Compute/Memory-bound 判定与 `t_floor_us`），每轮 `ascend_run(action="profile")` 后同步给出实测 MFU% / MBU% 及其与 `t_floor_us` 的差距，并细读 `hardwareDetails`：`deviceTaskDurationUs` vs `hostEventMedianUs`/`launchOverheadUs` 判断是否 Host 派发主导，`coreImbalance.imbalanceRatio > 1.15` 查尾核长尾，UB Bank/BankGroup 冲突率 > 0.05 查地址错峰，L2 命中率与 `memoryAmplification > 1.2` 查 GM 流量放大；当出现显著流水空泡（`vecWaitRatio > 0.1`、`scalarWaitUs` 偏高或 MBU 冲不动）时调用 `ascend_run(action="dual_profile")` 并行采集真机 profile 与 CPU 仿真（纯 CPU 仿真不占 NPU 租约，自动缩外层行保内层 tile）读取 `asciiTimeline` 稳态甘特图、`overlap`/`segments` 与 `topInstructions`/`topSourceLines` 热点，精确区分 `WAIT_FLAG`/`BAR`/数据搬运卡点后再给出改动建议；优先用 `ascend_run(action="profile")`（`r1_fast` 快速定位、`r2_full` 出权威延迟与 Roofline）读出瓶颈类型（cube/vector/mte/bubble 等），结合 `op_context(action="leaderboard")` 与 `op_context(action="diff")` 对比候选延迟/加速比/反汇编画像；用 `op_context(action="annotate")` 标注假设与 `dead_end`，按宁缺毋滥原则用 `op_context(action="rag_record")` 沉淀带具体改动、量化指标与技术根因的高价值重构经验或反模式（低信息量/环境噪音会被质量门禁拒绝）；不改写实现工作区（workspaceWrite=false），把结构化剖析结论通过 `team_msg(action="post")` / `team_msg(action="send")` 交给 coder 与 coordinator。',
      );
      break;
    default:
      common.push(
        '- Member 职责：围绕当前 stagnation 诊断与 RAG 提示协作，不重复已证伪 dead_end 方向；通过 `op_context(action="diff")`（遵守模板隔离）交流有效改动并沉淀经验。',
      );
      break;
  }
  return common;
}

export function buildStrategyPlaybook(input: StrategyPlaybookInput): string {
  const context = resolveStrategyPlaybookContext(input);
  return roleSpecificLines(context).join('\n');
}
