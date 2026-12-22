# 实施进度（按模块）— 可扩展内核语言（TileLang 优先）+ 竞品基线

> 最后更新：2026-12-22 12:15（每完成一个模块改动就追加「更新日志」并改状态，避免上下文丢失）
> 协作约定见 `agents.md` 第四节：**每次跑完测试必须更新本文档**。
> 方案来源：本仓库既有设计与阶段性评审记录（不复写本机绝对路径）
> 工作范围：Phase M1 / M2 / M3 / M4 / M5 已全部完成并提交到 `main`（分支 `main`）

## 状态图例

- ✅ 完成（已实现 + 通过本地校验）
- 🟡 部分完成（主链路可用，仍有明确缺口）
- ⬜ 未开始

## 模块总览

| # | 模块 | 状态 | 关键文件 | 备注 |
|---|------|------|----------|------|
| 1 | Contracts 扩展 | ✅ | `packages/contracts/src/{kernel-language.ts,baselines.ts,metrics.ts,payloads.ts,task.ts,forgekernel.ts,collaboration.ts}` | `ExecutionPlanSchema`、`Baseline*Schema`、evidence 新增字段、`schemaVersion 1.0/1.1`、`SealedRef.sealKind`；新增 Stage 2 协作 v2 契约（run/assignment/dispatch/session/message/delivery/receipt/turn/gate/artifact 等） |
| 2 | 内核语言注册表 | 🟡 | `packages/kernel-language/src/{types,registry,builtins,profiles,index}.ts` | 内建 `ascendc` / `tilelang`；Stage 1 冻结与 daemon 已读取描述子；stage2/3 的 prompt/RAG/anti-cheat 描述子尚未被消费 |
| 3 | python-callable 执行层 | 🟡 | `packages/ascend-toolchain/src/{python-invocation.ts,python-baseline-harness.ts,ssh-cann-runner.ts}` | worker/verify/benchmark/paired 脚本生成 + SSH 调度 + 运行时指纹可用；缺针对生成脚本与证据协议的单测 |
| 4 | Mock 运行器等价性 | ✅ | `packages/ascend-toolchain/src/mock-runner.ts` | init/build/verify/profile/clean-build/sealing/inspect 均支持 python；竞品基线 mock 结果（recorded + paired）已实现 |
| 5 | Sealing 泛化（source-bundle） | 🟡 | `python-baseline-harness.ts`、`ssh-cann-runner.ts`、`mock-runner.ts` | source-bundle 封印与 `inspectArtifact` 豁免已实现；campaign 跨代 promoted 走 `.so` 假设的分支需复核 |
| 6 | 竞品基线存储 | ⬜ | 计划 `packages/workspace-manager/src/baseline-store.ts` | 尚未创建；`RuntimeBaselineSpec` 契约与 runner 侧参数已就绪 |
| 7 | Stage 1 冻结写 1.1 | 🟡 | `packages/stage1-design/src/design-runner.ts`、`packages/workflow-engine/src/orchestrator.ts` | 冻结链路已按 `task.config.kernelLanguage` 解析注册表并写 `schemaVersion 1.1 + executionPlan`（模型草稿仍只能出 1.0，无法改语言）；stage1 prompt / brief 尚未按描述子参数化 |
| 8 | Stage 2 后端自适应 | ⬜ | `packages/stage2-strategies/src/**`、`packages/stage2-spi/**` | prompts / 文件路径 / M0 审计 / RAG 查询仍硬编码 Ascend C；competitorBaselines 未透传 |
| 9 | Stage 3 证据门 + 审计 | 🟡 | `packages/stage3-verify/src/verify-runner.ts` | `evaluateVerificationEvidence` 已按计划分支：python-callable 走 backend/adapter/artifactKind/runtimeFingerprint + source-set 身份，豁免 `.so`/ABI 检查，`sanitizer.mode==='unavailable'` 才接受 `not_applicable`；1.0 老计划逻辑原样保留。审计报告竞品表仍未做 |
| 10 | Daemon 运行时配置 | ✅ | `apps/daemon/src/config.ts`、`apps/daemon/src/cli.ts` | `sshCannOptions.languageRuntimes`（envScript / pythonBin / env / extraPythonPath / workerIsolationCommand）+ CLI `--language-runtime[-env|-path] id=value`（可重复），透传给 `SshRemoteCannToolchainRunner` |
| 11 | Daemon/Desktop 任务创建 UI | 🟡 | `apps/daemon/src/{rpc-protocol,server}.ts`、`apps/desktop/src/renderer/**` | `system.info.kernelLanguages`、`task.create` 的 `kernelLanguage/kernelLanguageOptions/competitorBaselines`（含未知语言 → INVALID_PARAMS）已就绪并有测试；桌面端启动/暂停/冻结/修订/Steer 按钮已全部删除，改为对话驱动控制；创建表单已移除预算输入，并已接入 `executionMode`（默认 `mesh`）、`meshTemplate` 与 `kernelLanguage`（`ascendc`/`tilelang`）选择器；Token 消耗在 TopBar / CoordinatorPanel 展示并随 `SESSION_STREAM` 实时累加；竞品录入行与竞品对比展示仍未开始 |
| 12 | 测试补齐 | 🟡 | 见「验证记录」章节 | 新增 18 例：Stage 1 语言冻结 3、Stage 3 计划感知证据门 6、daemon 运行时参数 4、task.create/system.info 语言链路 5；2026-12-17 新增 coordinator briefing 非阻塞回归 2 例、idle session 对话控制（修订/冻结/ESC 暂停与恢复）2 例、SessionStore token 聚合 1 例；2026-12-18 新增 Stage 2 直接通信/结构化报告 2 例、MCP 降级 2 例、workflow-engine 真协作端口集成 1 例、协作 v2 契约 19 例 + 协作持久化 store 29 例、协作 daemon RPC/event 6 例 + Desktop Inbox 纯逻辑 10 例（并扩展 Stage 2 UI 接线断言）；2026-12-18 16:51 阶段 2 执行链切换新增 `collaboration-v2-adapter.test.ts` 12 例（真 SQLite：落盘/幂等重放/ack 时序/终态/降级栅栏/重启）与策略切换 7 例（planWave 顺序、派发失败、重放、降级、claim 失败、异常收尾、v1 兜底）+ 引擎装配 1 例（注入真 store 跑完整 S1→S7：attempt 按当前 epoch settle、dispatch delivery acked 而 report/worker_done 投递从不被 ack、汇报 artifact 可读、提示词回灌 mailbox 汇报、v1 JSONL 不再写 v2 派发）；预算停止相关 6 处断言已改为被动上限语义；2026-12-18 17:29 新增 daemon `task.list` 瞬态 checkpoint 读失败回归 1 例（全量 620 tests），并把 S7 断言改为带上限轮询；python/mock worker 脚本与证据协议、竞品基线存储、阶段 3 邮箱操作入口用例仍缺；2026-12-18 20:51 新增阶段 3 执行链 9 例（park / Leader 专用回答回合 / 同派发恢复 / 未回答回队 / abort 关闭 / 人类闸门 / override 由闸门持有 steering / steer 精确寻址与重放去重 / 重启重放 / 持久化失败显式降级），全量 639 tests；2026-12-21 15:47 新增控制面 RPC/事件投影端到端用例 1 例（daemon `collaboration-rpc` 6→7：interactions 过滤、闸门绑定问题拒绝回答、人类回答投递/重放/Leader 收件箱 ack、闸门 override/abort/resume 与过期 `expectedVersion`/`already_resolved` 重放、steering 精确寻址与同 `requestId` 重放/冲突、`params.gate`/`params.dispatch` 事件补齐、session provider 不被改写、四个新 RPC 的 `-32003 legacyFallback` 回退）与 Desktop Inbox 纯逻辑 6 例（10→16：interaction 去重排序/过滤、闸门快照合并拒绝旧版本、待办筛选、闸门绑定问题识别、三个写请求构造、事件相关性）+ `tier2-ui` 更新断言；全量 65 files / 646 tests（3 例并行负载超时单跑通过，见验证记录） |
| 13 | Stage 2 协作 v2 基础设施（阶段 1） | ✅ | `packages/contracts/src/collaboration.ts`、`packages/workspace-manager/src/{collaboration-store.ts,task-store.ts,index.ts}`、`apps/daemon/src/{rpc-protocol.ts,collaboration-service.ts,server.ts,index.ts}`、`apps/desktop/src/renderer/{App.tsx,components/AgentCommsPanel.tsx,lib/rpc-client.ts,lib/collaboration-inbox.ts,styles.css}` | 契约、每任务 SQLite store、daemon snapshot/list/send/artifact RPC、`event.collaboration`/兼容 `event.agent_message`、旧 JSONL 幂等导入及 Desktop 真实 Inbox 挂载均已完成并通过定向验证；执行链切换见第 14 行；question/gate/人工接管执行链见第 15 行，控制面 RPC/事件投影与 Desktop Inbox 操作入口见第 16 行；仍待真实 Electron 运行时 `node:sqlite` 冒烟 |
| 14 | Stage 2 协作 v2 阶段 2（执行链切换） | ✅ | `packages/workflow-engine/src/{collaboration-v2-adapter.ts,host-context-factory.ts,orchestrator.ts}`、`packages/stage2-spi/src/host-context.ts`、`packages/stage2-strategies/src/leader-subagent/{strategy.ts,subagent-runner.ts,prompts.ts}`、`packages/workspace-manager/src/collaboration-store.ts` | 每个真实 Leader 派发（主简报/兄弟分支/debug 续跑/并行波次）都先 `planWave` 落 assignment+attempt+dispatch message+delivery+artifact 引用再启动 harness；Student 回合走 claim/begin → 持久化汇报产物 → `completeTurn` ack；重启按确定性 ID 幂等重放、绝不重复执行；汇报提交失败显式降级为 `unknown` 栅栏并暂停回合。question/gate/人工接管/跨轮 steer 消费见第 15 行；真实 Electron `node:sqlite` 冒烟待授权 |
| 15 | Stage 2 协作 v2 阶段 3（question / 人工闸门 / 持久 steer 执行链） | ✅ | `packages/stage2-strategies/src/leader-subagent/{strategy.ts,subagent-runner.ts,prompts.ts}`、`packages/stage2-spi/src/host-context.ts`、`packages/workflow-engine/src/collaboration-v2-adapter.ts`、`packages/contracts/src/payloads.ts` | `needs_input` 汇报不再被当成完成回合：`submitQuestion` 落 durable question 并把派发 park 成 `waiting_reply`（Leader 目标）或 `waiting_gate`（人类目标），跳过宿主评测与 `worker_done`；Leader 用**专用**结构化回答回合（`LeaderQuestionAnswerTurnSchema`）认领问题、`deliverAnswerToDispatch` 幂等投递后按 `continuation+1` 在**同一 dispatch/同一 provider session** 上恢复；人类闸门只由人决议（abort → `closeParkedDispatch(cancelled)`，override → 由邮箱在决议时自己落 steering，策略不得二次注入）；持久 steer 必须精确寻址 Leader 或「分支/派发」，读取永不 ack；重启按 checkpoint `parked` 重放，不重复派发也不重复回答；daemon RPC/事件投影与 Desktop Inbox 操作入口见第 16 行。剩余缺口：真实 Electron `node:sqlite` 冒烟、实时人类协助唤醒（`assistanceResolved:true`）端到端用例 |
| 16 | Stage 2 协作 v2 阶段 3 后段（控制面 RPC/事件投影 + Desktop Inbox 操作入口） | ✅ | `apps/daemon/src/{rpc-protocol.ts,collaboration-service.ts,server.ts}`、`packages/workflow-engine/src/collaboration-v2-adapter.ts`、`packages/stage2-strategies/src/leader-subagent/strategy.ts`、`apps/desktop/src/renderer/{App.tsx,components/AgentCommsPanel.tsx,styles.css,lib/rpc-client.ts,lib/collaboration-inbox.ts}` | 新增 4 个 RPC `task.collaboration.{interactions,answerQuestion,resolveGate,postSteering}`（Zod + superRefine：override 需非空 instruction、steering 非空且 student 目标必须给 `branchId`）；daemon 每调用复用 `CollaborationV2Adapter`（注入既有 session provider，不改写 provider）；`resolveGate` CAS/重放/离线 adopt、abort 后 dispatch 停驻由策略关闭、`pendingAssistance` 按 gateId 桥接实时等待并返回 `assistanceResolved`/广播 `EVENT_ASSISTANCE_RESOLVED`；`event.collaboration` 补齐 `params.gate`/`params.dispatch`；Desktop Inbox v2 待办卡片（问题回答、闸门 resume/override/abort、按分支 steering）与 `collaboration-inbox.ts` 纯逻辑。决策：`messageToSubagent` 保持精确分支寻址不广播；闸门绑定问题只能经 `resolveGate`；interaction 去重键 `kind:messageId??gateId??seq`；人类回答非闸门问题补 ack Leader 收件箱。缺口：真实 Electron `node:sqlite` 冒烟、`assistanceResolved:true` 端到端用例、v1 artifact 元数据投影、真实浏览器手工点击 |
| 17 | MultiOps Agent Mesh Phase M1（核心底座 + 双通道通信 + 反应式唤醒） | ✅ | `packages/contracts/src/mesh.ts`、`packages/workspace-manager/src/mesh-store.ts`、`packages/agent-mesh/src/{defaults,tools,router,mesh,types,index}.ts`、`apps/daemon/src/{mesh-service.ts,rpc-protocol.ts,server.ts,cli.ts}` | 架构转向 Orca 式 Agent Mesh：契约、每任务 SQLite `MeshStore`、默认 4 成员班底、`team_*` 工具与 HTTP MCP 挂载、反应式唤醒路由（跳数熔断/并发上限/单成员串行合并回合/pause-resume）、daemon `mesh.*` RPC + `event.mesh` 广播 + `/team-api/:projectId` + `multiops team` CLI 兜底、新任务默认 `executionMode:'mesh'` 并播种 4 成员（`workflow` 保留兼容）；新增 20 例测试，全量 build/typecheck/test 全绿；缺口：Desktop Mesh 视图、真实 harness 端到端冒烟、旧 workflow 退役（待 M2+） |
| 18 | MultiOps Agent Mesh Phase M2（权威算子门禁工具 + 双团队模板 + M1 复核收口） | ✅ | `packages/contracts/src/{mesh.ts,task.ts}`、`packages/workspace-manager/src/{mesh-store.ts,sealed-store.ts}`、`packages/agent-mesh/src/{operator-tools.ts,templates.ts,router.ts,mesh.ts,tools.ts,defaults.ts,types.ts,index.ts}`、`apps/daemon/src/{mesh-service.ts,rpc-protocol.ts,server.ts,cli.ts}`、`packages/stage3-verify/src/verify-runner.ts` | 把 Ascend C（`ascendc`）与 TileLang（`tilelang`）及 ForgeKernel 的权威工程门禁下沉为按角色授权的原生 MCP 工具（`op_spec_get/op_spec_freeze/op_init_workspace/ascend_build/ascend_verify/ascend_profile/op_seal_baseline/op_rag_query/op_hw_kb_submit/op_deliver`），新增 `standard-operator` 与 `forgekernel-blackbox` 双模板（黑盒隔离 + 动态招募继承 + 反作弊/交付扫描跳过宿主目录）；M1 复核 3 项收口（默认成员继承 `roleBindings` 的 `presetId/model/reasoningEffort`、`DynamicTaskHarnessRegistry.instantiateBinding` 实测动态 harness、`onAgentStreamEvent` 转发与静默回合 `@user` 代发兜底）；新增 `operator-gates.test.ts` 6 例、`mesh-rpc.test.ts` 扩至 8 例，全量 build/typecheck/test 全绿 |
| 19 | MultiOps Agent Mesh Phase M3（Orca 式三栏工作台 UI + 新建弹窗接入 Mesh/语言/模板） | ✅ | `apps/daemon/src/{rpc-protocol.ts,server.ts}`、`apps/desktop/src/renderer/{App.tsx,styles.css}`、`apps/desktop/src/renderer/lib/{rpc-client.ts,mesh-workbench.ts,task-create-payload.ts}`、`apps/desktop/src/renderer/components/{CreateTaskModal.tsx,TaskSidebar.tsx,MeshWorkbench.tsx,MeshSpawnModal.tsx}`、`apps/desktop/test/{mesh-workbench.test.ts,tier2-ui.test.ts}` | `TaskSummarySchema` 补齐 `executionMode/meshTemplate/kernelLanguage`；`CreateTaskModal` 默认 `executionMode:'mesh'`，支持 `standard-operator`/`forgekernel-blackbox` 模板、`ascendc`/`tilelang` 内核语言与 4 成员角色绑定（同时保留 `workflow` 切换）；左侧栏集成项目列表 + `# 公共留言板` + 成员花名册 + `+ 添加成员` + 全局暂停/恢复；中间栏支持公共留言板（`@mention` 高亮、快捷 `@` 按钮、`@user` 待回复置顶卡、权威门禁消息徽章）与单成员详情（消息流/实时执行流切换 + 停止成员）；右侧栏展示项目概况、冻结规格版本、权威候选榜单与最快延迟；新增 `mesh-workbench.test.ts` 18 例、`tier2-ui.test.ts` 扩至 29 例，全量 70 files / 700 tests 全绿；缺口：真实浏览器手工联调与真实 harness/A5 端到端冒烟 |
| 20 | 本地 Daemon 自动重启脚本（`npm run restart:daemon`） | ✅ | `scripts/restart-daemon.mjs`、`package.json`、`apps/daemon/test/restart-daemon.test.ts`、`AGENTS.md` | 探测占用目标端口（默认 4210）的进程并继承 MultiOps daemon 原始 `serve` 参数；非 MultiOps 进程报错拒绝误杀；Windows `taskkill /T /F` 兜底 `process.kill`、POSIX SIGTERM→SIGKILL 并等待端口释放（≤10s）；仓库根目录 detached 启动新构建、日志写入系统临时目录（不落工作区）；原生 `http.get` 直连校验 `/health` `ready` 与 `/` 的 `assets/index-*.js`，stdout 输出 JSON 摘要；`AGENTS.md` 新增第五节强制规范；新增 11 例单测；4210 已由旧 PID 8888 重启为新 PID 46996 并验证 Agent Mesh M1–M3 生效 |
| 21 | MultiOps Agent Mesh Phase M4（策略 + RAG 自迭代闭环 + Desktop 可视化） | ✅ | `packages/contracts/src/{mesh.ts,rag.ts,task.ts}`、`packages/workspace-manager/src/mesh-store.ts`、`packages/rag-engine/src/{rag-engine.ts,hw-kb.ts,seeds/tilelang-specs.ts}`、`packages/agent-mesh/src/{operator-tools.ts,playbooks.ts,templates.ts,router.ts,tools.ts,mesh.ts,index.ts}`、`apps/daemon/src/{server.ts,mesh-service.ts,rpc-protocol.ts,cli.ts}`、`apps/desktop/src/renderer/{components/MeshWorkbench.tsx,lib/mesh-workbench.ts,lib/rpc-client.ts,styles.css}` | daemon `operatorRuntimeFactory` 真实接线独立只读硬件评审 harness（`stage3_verify→stage2_leader→coordinator`，无 reviewer 一律隔离）、受控 shell-free 探针执行器（static/mock/本地受限 `execFile`）与基于候选 `verificationEvidence` + 冻结用例的 `CorrectnessMonitor` 交付门禁（Alarm 阻断交付且不写报告）；RAG TileLang 知识补齐（8 static specs + 6 anti-patterns，总计 50/20）与 `kernelLanguage` 过滤/权重；verify 失败、profile 瓶颈主动诊断 `ragHints` 与自动/手动沉淀（`op_rag_record` / 自动 anti_pattern 与 refactor_experience，幂等 `operationId`，`gate.rag_recorded`，尊重 `enableRag` 与 `engine.enabled`）；结构化策略工具箱（`op_leaderboard` / `op_experiment_annotate` / `op_candidate_diff` / `op_rag_record`，总计 22 个 MCP 工具）、多保真 `r0_smoke|r1_fast|r2_full` 交付门禁、可插拔 `playbooks.ts` 与 `noteProgress` 按进展重置跳数；snapshot/Desktop 右栏自迭代状态条、候选 lineage/保真/死路标签与 RAG 经验沉淀列表；新增 `self-iteration-m4.test.ts` 12 例与 `tilelang-rag.test.ts` 3 例，全量 73 files / 727 tests 全绿 |
| 22 | MultiOps Agent Mesh Phase M5（多 Agent 协作灵活性升级：显式能力集 / 对称隔离 / 动态控制 / 实时状态） | ✅ | `packages/contracts/src/mesh.ts`、`packages/agent-mesh/src/{defaults,templates,playbooks,operator-tools,router,mesh,tools,types}.ts`、`packages/workspace-manager/src/{mesh-store,index}.ts`、`apps/daemon/src/{mesh-service,rpc-protocol,server,cli}.ts`、`apps/desktop/src/renderer/{App.tsx,lib/rpc-client.ts,lib/mesh-workbench.ts,components/MeshSpawnModal.tsx,components/MeshWorkbench.tsx,components/TaskSidebar.tsx,styles.css}` | 显式 `roleProfile`/`workspaceMode`/`isolationLevel` 与 M5 能力位（`canInitWorkspace/canBuildVerify/canSealBaseline/canRecordRag/workspaceWrite`），`ROLE_PROFILE_DEFAULTS` + `resolveMemberCapabilities` 按角色档案解析并兼容历史前缀/旧记录（`MeshStore` 幂等迁移）；取消前缀硬编码，任意 ID（`@profiler-a`、`@tiling-guru`）可授权，新增 profiler Playbook 与角色优先分类；默认 `@coder-1` 播种独立 worktree/branch，唤醒 `permissionMode` 由 `workspaceWrite` 推导（coordinator/spec/verifier/profiler 为 `read_only`，coder/隔离 worker 为 `workspace_write`）；新增 `op_branch_promote` 跨分支受控源码迁移（排除 `.git/node_modules/build/dist/frozen/sealed/ref_bin/stage*/delivery/mesh/.multiops-*`、拒绝 symlink/越界，黑盒隔离校验反作弊与 denied 边界）；`updateMemberConfig` 动态切换 Harness/模型/思考强度/角色/权限/工作区（working 冲突、非用户需 `canSpawn`、禁止自我提权、Harness 变更清 session），MCP `team_switch_model` + `/team-api switch_model` + CLI `multiops team switch-model` + daemon `mesh.member.update`；`extendHops` 重置跳数熔断并恢复唤醒（`router.progress_reset` + 系统板「自动唤醒已恢复」）；per-turn prompt 注入 `## 当前项目实时状态`（冻结规格/最佳/Top3/停滞/dead_end/RAG）；Desktop 新增角色/工作区/权限选择器、成员配置切换条、状态徽章与熔断横幅「继续 +8 跳」。新增 `flexibility-m5.test.ts` 6 例，扩展 daemon/desktop 测试，全量 74 files / 737 tests 全绿 |

### Stage 2 Leader ↔ Student 直接通信与结构化产物（2026-12-18）

- **真实直连消息 + 产物**：新增 `Stage2CollaborationPort`（`stage2-spi`），`workflow-engine` 宿主实现 mailbox 落盘 + 协作产物目录 `stage2/collaboration/artifacts/<kind>/`，并接入 `onAgentMessage` 事件；`orchestrator` 移除 Stage 2 通用占位直连 brief/report，只保留真实策略消息。
- **Leader 派发**：Leader 决策可携带 `messageToSubagent` / `designDocument`（`taskBrief.leaderMessage` / `leaderMessage` 同步支持）；策略将其持久化为 `leader_dispatch` Markdown 产物并向 `stage2_leader -> stage2_subagent` 邮箱发布 `brief` 消息，随后把原文直接注入 Student 当轮提示词；Leader 未填写时由策略合成兜底派发消息与设计文档。
- **Student 汇报**：Student 提示词要求只输出结构化 JSON 汇报（`leaderReport` 面向 Leader，细节留在产物）；宿主宽松解析 JSON/代码块/平衡括号并在失败时文本兜底，持久化 `student_report` JSON 产物（含完整结构化报告/rawOutput/parseStatus），发送 `stage2_subagent -> stage2_leader` 的 `report` 邮箱消息，并把摘要注入下一轮 Leader 提示词的 `## Direct Reports from Student`。
- **Leader 角色边界**：Leader harness 权限由 `read_only` 改为 `workspace_write`（冻结目录仍保持只读），提示词明确 Leader 负责诊断/架构/派发/收敛但不得亲自改内核源码。
- **MCP 可靠性策略**：harness `supportsMcpInjection === false` 时不签发中继；签发异常捕获并降级为本地工作区 + 宿主权威评测；`finally` 尽力回收中继。已签发的 `ScopedMcpEndpoint` 始终传入 harness（包括未挂载 HTTP relay 时的 `mcp://local-relay/...`，其 `invokeTool` 仍可直接调用），提示词仅在 URL 为可注入 HTTP 时宣称 MCP 可用，保留无 MCP 降级文案。
- **决策记录**：Leader 硬只读限制属有意移除（断言改 `workspace_write` + 提示词角色约束）；Stage 2 通用占位直连消息有意删除；MCP 不可用/签发失败不再中断 Student 回合。

### Stage 2 协作 v2 基础设施（阶段 1，2026-12-18）

- **范围**：只实现后端基础（contracts + workspace-manager + 测试 + 本文档）；**未改动** Stage 2 策略执行链路、orchestrator、daemon、desktop，v1 `agent_messages.jsonl` 写入/读取路径保持原样，下一步由集成 subagent 接 daemon/Desktop Inbox 与策略切换。
- **持久化选型（决策）**：采用 Node 内置 `node:sqlite`（`DatabaseSync`），每个任务一个 SQLite 文件 `tasks/<taskId>/stage2/collaboration/collaboration.sqlite`（`TaskWorkspaceLayout` 新增 `collaborationDir` / `collaborationDbFile` / `collaborationArtifactsDir`）。选择理由：同步 ACID 事务 + 唯一约束 + `BEGIN IMMEDIATE` 能直接满足消息/投递/收据/闸门原子提交、幂等去重与并发写入，零新增依赖。风险与缓解：
  - 当前环境 Node v22.23.5 实测 `node:sqlite` 可用（`@types/node` 已含 `sqlite.d.ts`），但会打印 `ExperimentalWarning`；根 `engines.node >=22.0.0` 低版本（22.0–22.4）没有该模块 → store 通过 `createRequire(import.meta.url)` **延迟加载** `node:sqlite`，不可用时抛 `CollaborationUnavailableError` 并提供 `isCollaborationSqliteAvailable()` 探测，导入 `@multiops/workspace-manager` 不会在旧运行时启动即崩溃；旧运行时/capability probe 失败时仍可走 v1 路径（设计要求 daemon 运行时 >=22.13）。
  - Electron 45.5.0 包元数据声明 `engines.node >=22.12.0`，但本地 `node_modules/electron/dist/electron.exe` 未下载，**未能实测 Electron 内置 Node 的 `node:sqlite`**；后续 wiring 阶段须在真实 Electron/daemon（`ELECTRON_RUN_AS_NODE=1` 或 `MULTIOPS_NODE_BIN`）做 capability 探测/冒烟，确认 Node/Electron 运行时版本 >= 22.13。
  - 连接设置 `busy_timeout=5000`、`foreign_keys=ON`、`synchronous=FULL`；Windows 下删除任务目录前必须 `close()` store（测试 afterEach 已按此清理）。
- **契约（`packages/contracts/src/collaboration.ts`，从 index 导出）**：`CollaborationRun` / `CollaborationAssignment` / `CollaborationDispatchAttempt` / `CollaborationAgentSession` / `CollaborationSessionBinding` / `CollaborationMessage` / `CollaborationDelivery` / `CollaborationCommandReceipt` / `CollaborationTurn` / `CollaborationGate` / `CollaborationArtifact` / `CollaborationArtifactRef` / `CollaborationEvent` + 状态/类型枚举 + Send/Read/LegacyImport/ReceiptQuery/ArtifactRead 请求响应 schema。typed payload 复用既有 `TaskBriefSchema` / `StudentStructuredReportSchema` / `RunSummarySchema`（`schemaId` 判别联合 + `generic` 兜底），既有导出未破坏（仅给 `CollaborationReadRequest` 增补 `CollaborationReadRequestInput`）。决策：`legacy_import` 消息豁免 v2 的 dispatch 绑定/回复约束（v1 历史记录没有 assignment/dispatch/branch 绑定），但强制 `historyOnly:true` + `legacySeq`。
- **Store 能力（`CollaborationStore`）**：
  - Run 生命周期：`ensureRun`（按 `(taskId, stageRevision)` 幂等，重复 create 返回原 run；`runId`/`epoch` 不一致显式 `CONFLICT`，`taskId` 不匹配 `VALIDATION`，不同 revision 隔离）、`pauseRun` / `resumeRun`（恢复时 `epoch+1` 栅栏）、`closeRun`（幂等；取消 pending/claimed 投递、abort open turn、取消 pending gate 并记录原因）。
  - Assignment / Session / Dispatch：`recordAssignment`（`(runId, strategyStepId, slot)` 幂等，brief hash/planIndex/branchId 变化抛冲突）；`ensureAgentSession`（逻辑 session 与 providerSessionId 分离，ownership/ownershipEpoch）；`bindSessionDispatch`；`updateSessionOwnership`；`createDispatchAttempt`（`attemptNo` 单调，同分支同 epoch 单活跃租约，旧 epoch 尝试不再阻塞新 epoch，`retryOf` 校验）、`startDispatch` / `heartbeatDispatch` / `settleDispatch`（需 `ownerEpoch === attempt.ownerEpoch === run.epoch`，终态需 outcome+settledAt，同结果 settle 幂等）。
  - 消息/投递：`appendMessage`（宿主校验 `verifiedBy==='host'`、session/dispatch 身份校验、目标 `leader`/`student`/`dispatch`/`user`/`role` 解析为稳定 `recipientKey`，`seq` 按 run 单调递增，每条消息生成一条 `pending` 投递；`student` 分支目标在未显式指定 dispatch 时自动绑定当前活跃/匹配 assignment 的 dispatch attempt 以补齐 `assignmentId/dispatchId/branchId`）；`sendMessage`（见幂等收据）；`listMessages` / `listDeliveries` / `listEvents` 支持 `afterSeq`+`limit` 分页与过滤；`read()` 视图（messages/deliveries/inbox/events）**不改变**任何投递状态（无隐式 ack）。
  - 投递状态机：`pending → claimed/cancelled`；`claimed → acked/failed/cancelled/unknown/pending`（回队）；`unknown → acked/failed/cancelled`；终态不可再迁移。Turn：`beginTurn`（每 session 同时仅一个 open turn；认领 `session:<id>`/`dispatch:<id>` 的 pending 投递；显式 deliveryIds 需属于该 session 收件域），`finishTurn`（completed→acked、failed→failed(reason=turn_failed)、aborted→pending 回队、unknown→unknown，可显式覆盖 deliveryUpdates）。
  - 幂等收据：`runIdempotentCommand(key, request, syncTx)` 与 `sendMessage` 共用 `(runId, actor, operation, requestId)` 唯一收据表；请求用规范化 JSON SHA-256 哈希，同哈希重放返回原结果（`replayed:true`），同 key 不同内容抛 `CONFLICT`；回调必须同步，返回 Promise 或抛错整体回滚（消息/投递/收据/闸门零半写）。`sendMessage` 的 `expectedStageRevision` 先于收据校验。`resolveGate` 也支持可选 `(actor, requestId)` 幂等包装。
  - Gates：`createGate` / `getGate` / `listGates` / `resolveGate`（`allowedResponders` 鉴权、`expectedVersion` CAS、递增 version；可原子生成回复消息+投递，默认继承原消息 thread/ref）。
  - 旧邮箱导入：`importLegacyMessages(runId, { legacyFilePath? })` 读取 `tasks/<taskId>/agent_messages.jsonl`（override 路径限制在 taskDir 内）；缺失文件返回全 0；逐行容错（坏的 JSON/schema 行计入 `skippedInvalid`，其他 stageRevision 计入 `skippedOtherRevision`，不同 taskId 计入 invalid）；保留 `messageId`，**原 seq 存入 `legacySeq` 并在空闲时沿用为 run `seq`**（与 native 消息冲突时用 `max(seq)+1` 重排，支持新旧混排且 native 继续单调）；标记 `origin:'legacy_import'`、`historyOnly:true`、`from.verifiedBy:'legacy_import'`、`to:{kind:'role'}`；**不创建 delivery**，因此不会被 `beginTurn`/执行链重新注入；重复导入幂等（`alreadyPresent`），同 messageId 内容不一致或被 native 占用则抛 `CONFLICT` 并整批回滚。
  - Artifacts：`saveArtifact`（受控根目录 `stage2/collaboration/artifacts` + 内容寻址 blob `objects/<artifactId>-<sha16>.blob`，sha256/bytes/mime/kind/name 校验，默认上限 16 MiB 可配；`artifactId`/`kind` 安全标识符校验，拒绝路径分隔符/`..`；重复同内容幂等、不同内容冲突；先写 blob 再 DB 事务，失败清理孤儿 blob）、`readArtifact` / `readArtifactText`（run 归属校验 + 可选 assignmentId/dispatchId 约束 + 词法/realpath 双重目录逃逸拦截 + bytes/sha256 完整性校验，缺失或篡改抛 `CORRUPTED`）、`readLegacyArtifact`（仅允许受控 artifact 根目录内真实文件，供 v1 产物路径读取；**限制：尚未把 v1 产物元数据批量投影进 `collab_artifacts` 表**）。决策：现有 `SealedArtifactStore` 只服务 `.so` 封印代际、无通用协作产物 store，故新增通用 store 并复用 `atomic-fs.ts` 的 `writeFileAtomic`，不改动 `SealedArtifactStore`。
  - 事件/审计：`collab_events` 自增 `streamSeq` 记录 run/assignment/dispatch/session/message/delivery/turn/gate/artifact/receipt 变更，`listEvents`/`read(view:'events')` 支持增量读取。
- **错误模型**：`CollaborationStoreError`（`code`: `CONFLICT | NOT_FOUND | VALIDATION | FORBIDDEN | UNAVAILABLE | CORRUPTED`）及子类 `CollaborationConflictError` / `CollaborationNotFoundError` / `CollaborationValidationError` / `CollaborationAccessError` / `CollaborationUnavailableError`；存储行反序列化经 Zod 校验，损坏数据抛 `CORRUPTED`。

### Stage 2 协作 v2 阶段 1 后段：daemon RPC/事件接线 + Desktop 真实 Inbox（2026-12-18 15:20）

- **本轮边界**：只完成 daemon/Desktop 接线与旧链路兼容；**没有**切换 Stage 2 策略、`planWave` / `collectWave` / `worker_done`、question、gate、人工接管或执行协议。v1 指令通道仍是 Stage 2 执行权威，Desktop v2 Inbox 本轮有意为只读。
- **daemon 服务与生命周期**：新增 `apps/daemon/src/collaboration-service.ts` 并接入 `server.ts`：
  - 按 `taskId` 惰性创建/缓存 `CollaborationStore`，同一任务的 snapshot/list/send/artifact 操作经 per-task 串行队列执行，避免并发 store 访问；daemon shutdown 时关闭全部连接。
  - run 按当前或显式 `stageRevision` 惰性 `ensureRun`；显式 `runId` 只解析已有 run 并校验 revision，artifact 读取不会隐式创建 run。
  - `system.info.collaboration` 返回 `{ v2, mode, sqlite, legacyImport, artifacts, execution:'v1', reason? }`。Node 运行时缺 `node:sqlite` 时 capability 为 legacy，四个 v2 RPC 抛可识别 `UNAVAILABLE`，但 daemon 启动、旧邮箱和既有任务流程不受影响。
- **RPC**：`rpc-protocol.ts` 注册：
  - `task.collaboration.snapshot`：返回当前 run/capability、messages、deliveries、events，以及彼此独立的 `nextSeq` / `deliveryNextSeq` / `eventNextSeq` 与 `hasMore` / `deliveriesHasMore` / `eventsHasMore`；默认按 task/current revision 解析，可传 `runId`、消息/投递过滤。
  - `task.collaboration.list`：支持 `messages` / `deliveries` / `inbox` / `events` read view，全部复用 store 的非隐式 ack 读语义。
  - `task.collaboration.send`：宿主默认 sender 为 `{ role:'user', userId:actor, verifiedBy:'host' }`，支持 `requestId` 幂等收据、`expectedStageRevision`、thread/reply/typed payload/artifact refs，并返回 `replayed` 与投递集合。
  - `task.collaboration.artifact`：校验 artifact ID，解析已有 run，按 assignment/dispatch binding 授权读取；文本 MIME 自动返回 `utf8`，二进制返回 `base64`。
  - `CollaborationStoreError` 统一映射 JSON-RPC code/data；`UNAVAILABLE` 使用 `-32003` 且带 `data.legacyFallback:true`，客户端可据此回退。
- **旧邮箱与事件兼容**：
  - snapshot/list/send 默认对目标 revision 自动导入 `agent_messages.jsonl`；导入结果标记 `origin:'legacy_import'`、`historyOnly:true`，保留 `legacySeq`，不生成 delivery。冲突内容返回 `legacyImportError` 而不中断 v2 读取；重复导入幂等。
  - 保留原 `task.comms.list/send` RPC 与 JSONL 写入路径。legacy 写入会随 v2 snapshot 自动导入；v2 原生消息不会反向写 JSONL。
  - store 新增事件按 task/run cursor 增量 drain，并广播 `event.collaboration`；payload 按事件类型补充完整 message/deliveries/delivery/artifact。仅 committed `origin:'v2'` 的 message event 额外投影为既有 `event.agent_message`，legacy import 不冒充新邮箱事件。读取 RPC 永不把 pending 投递改成 ack。
- **Desktop 接线**：`rpc-client.ts` 增加四个 typed RPC 方法与 notification 类型；`App.tsx` 在 Stage 2 tab 的 `Stage2WorkbenchPanel` 下方重新挂载真实 `AgentCommsPanel`，传入 capability、snapshot/artifact bridge、`event.collaboration` 订阅和旧 `task.comms.list/send` 回调。重连、任务刷新会递增 refresh token。
- **增量视图纯逻辑**：新增 `lib/collaboration-inbox.ts`，集中实现并可单测：
  - 独立 `afterSeq` / `deliveriesAfterSeq` / `eventsAfterSeq` cursor 与 snapshot 请求构造；task、run 或 stageRevision 不一致时自动全量重取，避免陈旧游标。
  - snapshot 分页合并、跨 run reset、message ID 去重、delivery ID + `updatedAt`/状态权重 upsert、event `streamSeq` 去重及乱序补齐。
  - notification 处理：任务/run 不匹配、缺 run、event gap、run 切换返回 catch-up；旧事件仍合并，重复事件忽略。原始 `delivery.updated` payload 也可更新已显示 delivery，解决 delivery `seq` 不随状态变化而导致的增量漏更新。
  - thread 分组、reply parent、origin/kind/branch/dispatch 过滤、sender/target/status 中文标签、UTF-8/Base64 artifact 解码与 legacy mailbox merge。
- **UI 与兼容策略**：capability `v2=true` 且 helper 判定可用时显示 v2 混合 Inbox；capability 缺失/false、服务 `UNAVAILABLE` 或错误带 `legacyFallback` 时标记 v2 blocked 并回退旧列表。其他错误保留面板错误并允许重试，不误判成旧 daemon。v2 模式展示 revision/run、全部/原生/旧导入筛选、thread/reply、sender→target、kind、branch/dispatch、delivery 状态、artifact 元数据及 preview/download；旧模式保留原角色、简报/裁定/回复和 steering 发送表单。重连时 v2 从 snapshot cursor 增量追平；WS notification gap 或 run switch 会触发有界 catch-up。
- **有意决策（反转旧记录）**：此前「`App.tsx` 不再挂载 `AgentCommsPanel`，只保留 RPC 接口」是阶段 1 后端未接线时的临时状态；现因 daemon RPC/event 已落地，**明确重新挂载并作为 Stage 2 真实 Inbox**。`tier2-ui.test.ts` 已同步断言新挂载、bridge、v2 helper 和 fallback。Stage 2 执行仍走 v1 不是遗漏，而是本轮范围决策。
- **当前缺口**：真实 Electron/daemon 运行时 `node:sqlite` 尚未实测；v2 写入口、问题/门禁/人工接管交互、策略执行链路切到 CollaborationStore 均属阶段 2；v1 历史 artifact 元数据也尚未批量投影到 v2 artifact 表。

### Stage 2 协作 v2 阶段 2：执行链切换 + 崩溃可靠语义（2026-12-18 16:51）

- **范围**：把 Leader↔Student 的真实执行链切到持久化 v2 邮箱（`CollaborationStore`），并补齐中断/重启/提交失败的可靠语义。**未**做 question、gate 决议、人工接管、跨轮 steer 消费，也**未**改 UI（Inbox 仍只读、执行权威仍兼容 v1）；阶段 3 再启用操作入口。
- **宿主端口与装配**：SPI 新增 `Stage2CollaborationV2Port`（`packages/stage2-spi/src/host-context.ts`：`version/ensureRun/planWave/collectWave/beginTurn/completeTurn/failTurn/recordWorkerDone/recordValidation/readReports`），`HostCapabilities.collaborationV2` 标记可用；`packages/workflow-engine/src/collaboration-v2-adapter.ts` 的 `CollaborationV2Adapter` 是唯一实现，由 `host-context-factory.ts` 在「有 store 句柄且 `task.config.collaborationV2Enabled !== false`」时构造，否则端口缺失 → 策略自动落回 v1 JSONL 路径。daemon 通过 `collaborationStoreProvider(taskId)`（`apps/daemon/src/server.ts:791`，带 `storeUnavailable` 回退）+ `orchestrator.ts` 的 `collaborationStore/collaborationV2Enabled` 透传，因此 daemon/CLI 与测试共用同一装配。
- **派发即落盘（plan-before-execute）**：所有真实 Leader 派发（主简报、兄弟分支、debug 续跑、`parallelBranches>1` 并行波次）都归到一个策略步 `stage2.r<revision>.round<N>`，先 `planWave` 写入 assignment（`(runId, strategyStepId, slot)` 唯一）+ dispatch attempt（`attemptNo`/`retryOf`/`ownerEpoch`）+ `task_brief` dispatch message + delivery + `leader_dispatch`/design artifact 引用，成功之后才允许启动 Student harness。`requestId = stage2|wave|<taskId>|<stepId>`（brief/retry 各自带 `stage2|brief|…` / `stage2|retry|…`）配合 `runIdempotentCommand` 与确定性 ID（`sha256(taskId|stageRevision|logical)`）保证重放返回原批次、重启不产生第二条派发；`planWave` 抛错时该轮记为 `{kind:'failed'}` → 存 checkpoint → `interrupted`，**不启动任何 harness、不计评测**。
- **汇报即幂等 ack（collect-then-ack）**：Student 回合 `beginTurn` 认领 dispatch delivery（认领失败 → `COLLABORATION_DISPATCH_CLAIM_FAILED`，同样零评测、零 harness）；harness 输出先落成内容寻址 artifact（结构化报告 + 文本兜底 + `run_summary`），再写 `worker_done` 与 `student_structured_report` message，最后 `completeTurn` 做 `finishTurn(completed)` + delivery ack。因此「报告已持久化但未 ack」是可重放的中间态，而 ack 只在汇报 durable 之后发生；`readReports()` 与 daemon/Desktop 读取路径复用 store 的只读视图，绝不隐式 ack。
- **业务失败与技术终态分离**：语义审计不过、评测退化、验证 reject 都是 `completed` 的 worker 结果，另由 `recordValidation` 记 `accepted/rejected/inconclusive`；只有异常/中断/取消才写 `failed/cancelled/unknown` 的 attempt 与 turn 终态。波次重放时已 settle 的 attempt 走 `collectWave` 重投影（`settled:true`），不重跑 Student。
- **本轮修的产品缺陷**：
  1. `completeTurn` 在 DB 已关闭/不可用时把 `database is not open` 直接抛穿策略（违反 SPI 文档承诺的 `committed:false` 降级语义）→ 身份解析改在受保护块内完成，失败走 `degradeUnreachable`：返回 `{state:'unknown', committed:false, deliveryUnacked:true, error}`，绝不抛错、绝不留下「已认领但无回执」的悬挂 attempt。
  2. 汇报提交中途失败原本可能留下 running 态悬挂派发 → 新增 `reconcileDegradedCommit`：受保护地重投影 attempt、按 durable 汇报消息判定是否其实已提交，若仍开放则用 `settleAttempt(unknown)` + 二次 `reconcileAttempt` 把 attempt/turn/已认领 delivery 一起栅栏为 `unknown`（不回队、不重放执行）。重启后同一 `planWave` 返回 `settled:true`、`beginTurn` 以 `/already (running|unknown)/` 拒绝再次执行。
  3. store 整段不可用时无法当场栅栏 → 适配器记入 `unresolvedTurns`，下一次健康调用（`planWave` 重放 / `beginTurn`）由 `resolveUnresolved` 补栅栏，保证「跑过但没落盘」的派发永不被重复执行。
  4. `leader-subagent/prompts.ts` 里 v2 `mailboxReports` 计算出来却没渲染（真实汇报对 Leader 不可见，属功能缺陷）→ 现按 `branch|round` 归并进 `## Direct Reports from Student`，mailbox 汇报为权威、checkpoint 汇报仅作 v1 兜底且只补 mailbox 未覆盖的轮次（同轮不重复）。
  5. `subagent-runner.ts` 中 Student harness 抛异常时已认领的 turn 无人收尾 → 包一层 try/catch，按 `abortSignal/options.isAborted` 调 `failTurn(outcome:'cancelled'|'failed')`（reason 截断 500 字符）后重抛原错误，异常本身不再吞掉技术终态。
- **有意调整的测试断言（含判定理由）**：
  1. `collaboration-v2-adapter.test.ts` 的 `restart()` 原先把已 `close()` 的旧 store 句柄传给新适配器（测试助手缺陷，与「重启」语义不符）→ 改为传 `layout` 并用 `openStoreHandle()` 在同一持久 DB 上开第二个连接，重启用 adapter 仍复用同一 adapter 代码路径。
  2. `ensureRun().epoch` 原断言 `>= 1` 与已交付且已被 `collaboration-store.test.ts:164`（`first.run.epoch === 0`）钉死的 store 约定冲突；改产品会连带破坏 `ownerEpoch === run.epoch` 栅栏 → 断言改为「整数且 ≥0」+ 同参数重放返回同一 run/epoch，并加注释说明 epoch 由 pause/resume 递增（`ensureRun` 本身不加 epoch 是设计）。
  3. 中断提交用例不再在读回断言前假设可读（读取在 store 关闭时抛错是允许的，调用方已 try/catch）→ 改为重新开句柄断言持久状态：attempt 仍 `running`、仅 1 条消息、无半写 ack。
- **新增测试**：适配器层 12 例（含「栅栏化提交失败的派发不被重跑」「重启后栅栏丢失的汇报提交」「同分支第二轮产生 `retryOf` 关联的新 attempt」）；策略层 `Stage 2 v2 execution switching` 7 例（用 `createFakeCollaborationV2` + 共享 `callLog` 断言 planWave 严格早于 Student harness、失败/重放/降级/异常收尾/v1 兜底五类分支）；引擎级装配 1 例（`workflow-engine.test.ts` 注入真 `CollaborationStore` 跑完整 S1→S7）：断言 round 波次 assignment 每分支一 slot 共用策略步、attempt 全部以当前 `epoch` settle、dispatch delivery `acked` 而 report/worker_done 投递**从不**被 ack（读取不隐式确认）、汇报 artifact 可经 `readArtifactText` 校验、Student 提示词含 `## Mailbox Identity`、下一轮 Leader 提示词含 mailbox 汇报与 `Mailbox: dispatch` 引用、v1 JSONL 不再出现 v2 派发，且第二个连接读到完全一致的落盘状态。
- **测试脚手架补充**：`createHarnessEnv` 增加 `collaborationV2` 开关（提供 `collaborationStoreProvider` + `collaborationV2Enabled`）与 `collaborationStore/openCollaborationStore` 句柄访问；临时目录清理改为**先同步关闭全部 store 句柄**（Windows 上 SQLite 文件句柄未释放会 `EBUSY`）并对 `rm` 加 EBUSY/EPERM 重试，避免 v2 用例在本地误红。
- **保持不变**：Stage 2 波次顺序、策略 checkpoint 语义、候选校验/晋升/budget 记账/commit 等价性、v1 `agent_messages.jsonl` 写入与读取路径、阶段 3 与 UI 代码。

### Stage 2 协作 v2 阶段 3：park / answer / resume / gate / steering 接入真实执行链（2026-12-18 20:51）

- **范围**：把阶段 3 已交付的持久控制面 API（`submitQuestion / readPendingInteractions / claimInteraction / releaseInteraction / deliverAnswerToDispatch / createHumanGate / readHumanGates / resolveHumanGate / postSteering / claimSteering / releaseSteering / closeParkedDispatch`）真正接进 Stage 2 Leader↔Student 执行链。**未**触碰 daemon RPC/事件投影与 Desktop Inbox 写入口（见模块 16）。
- **park 语义（核心决策）**：Student 报 `needs_input` 时 `subagent-runner` 在宿主评测**之前**调 `submitQuestion`；提交成功即返回 `questionPark`，该回合以「产生了问题」收尾，但**不写 report/worker_done、不做宿主评测、不 settle 派发**，派发留在 `waiting_reply`（Leader 目标）或 `waiting_gate`（人类目标）。细节仍在 durable 产物里，摘要走 question body。
- **回答与恢复**：策略在每轮波次后 `drainParkedInteractions`（上限 `MAX_DRAIN_PASSES=4`）：先用 `claimInteraction` 认领 Leader 目标的开放问题，再开**独立的** `LeaderQuestionAnswerTurnSchema` 回合（`dispatchId` 前缀 `leader-answer-`，不动常规轮次契约与提示词缓存）；`deliverAnswerToDispatch` 成功后才把该 claim `releaseInteraction(acked)`，投递异常回队 `pending` 重试；`decision:'abort_dispatch'` 则 `cancelled` 该问题并 `closeParkedDispatch(cancelled)`。恢复走 `collectWave({stepId})` 取回**原 slot/brief**（绝不新建派发），以 `continuation+1` + `resumeSessionId` 重跑同一 attempt，再经正常波次路径 settle；上限 `MAX_QUESTION_RESUMES=2`、`MAX_CONTINUATION=3`，超限栅栏为 `unknown`。
- **人工闸门归属**：人类目标问题只创建 `createHumanGate` 并由人决议——策略发 `human.assistance_requested` 事件（requestId=gateId）后经 `requestHumanAssistance` 等待，再 `resolveHumanGate`（带 `stage2|resolve_gate|<gateId>|<decision>` 幂等 requestId）。`abort` → 关闭派发且绝不排队后续工作；`override_instruction` → 邮箱在决议时**自己**把指令落成持久 Leader steering，策略不再二次注入（避免同一指令出现两次）。Leader 永远不能认领或回答人类闸门问题。
- **持久 steer 精确寻址（决策）**：`onHumanSteering` 带 `branchId` 时以 `targetRole:'student'` + `requestId = stage2|steering|<messageId>` 落 `postSteering`，只允许命中该分支/该派发的收件箱，**不广播**；无对应 mailbox session（分支尚无派发）时抛错并回落 v1 队列。Student 回合在 `beginTurn` 之前 `claimSteering` 自己那条 note，注入 → settle → `releaseSteering(acked)`；未启动回队 `pending`，启动但被打断记 `unknown`。读取路径（`readPendingInteractions/readHumanGates/readReports`）一律不 ack。
- **本轮修的执行链缺陷（产品）**：
  1. park 既不推进 `currentRound` 也不计轮次 → Leader 主循环可对同一分支无限重派（全量跑直接 JS heap OOM）。现改为：`recordParkedDispatch` 推进逻辑轮次、park 所在分支从新波次候选中剔除（含并行波次兄弟与兜底选支）、无可跑分支且未达上限时存 checkpoint 返回 `interrupted`（`lastFeedback = Waiting for durable answers on: …`）。
  2. `closeParkedDispatch` 原本不消耗轮次预算 → 「park → abort → 重新派发 → 再 park」在 `maxTotalRounds` 内无界循环（vitest 用例表现为一整轮 await 永不归还、`--test-timeout` 也无法中断）。现每次关闭 park 记 `roundsInRevision += 1`：关闭代表一次真实 Student 尝试 + 一次 Leader 回合已被花掉而不产出候选。
  3. Leader 回答后未释放自己认领的 question delivery（只在 `deliverAnswerToDispatch` 内部被 ack）→ 认领/释放不再配对，改为投递成功后显式 `releaseInteraction(acked)`。
- **有意调整的测试断言（含判定理由）**：
  1. 「未回答重新排队」用例原期望「park 之后又派发一个新 dispatch」——与 park 阻塞分支的新语义矛盾；改为断言 `outcome.interrupted`、只跑过 1 个 Student 回合、问题仍 `pending`（从未被 ack）、park 记录保留。
  2. 「人类闸门」用例原在 `execute()` 之后断言派发处于 `waiting_gate`（终态已被 abort 改成 `cancelled`，属时序误用）；改为在 `humanAssistanceHandler` 内采样，断言人类被询问的那一刻确实是 `waiting_gate`。
  3. steer 去重用例原断言 `postSteering` 调用条数，而 fake 之前把「重放」与「被拒绝的无 session 分支」也记成同名调用；现 fake 只在真正写入时记 `postSteering:<role>:<branch>`，重放记 `:replayed`、未知分支记 `postSteering:rejected`（对齐真适配器：失败的写不留痕），断言改为 1 次写入 + 1 次重放，并把「只有被寻址的派发能认领」放宽为「所有 student 认领都指向 arch-0」（具体注入次数仍由提示词断言钉住）。
  4. 多处硬编码 `dlv-q-1` 投递 ID 不成立（fake 的全局 seq 会被 plan/report 产物消耗）→ 统一从 `mailbox.questions.get(questionId).deliveryId` 取。
  5. 测试假端口 `resolveHumanGate` 里 `question` 变量声明在 `if (reply === undefined)` 块内却在块外使用（ReferenceError 被策略的 catch 静默成 degrade），已把查找上提修复——这是中断遗留的真实缺陷。
- **新增测试**：`stage2-strategies.test.ts` 的 `Stage 3 durable park, answer, resume, gate and steering` 9 例（park 不落评测不 ack、Leader 专用回答回合 + 同派发恢复且兄弟分支不受影响、未回答回队、Leader abort 关闭派发、人类闸门 Leader 不可答、人类 override 由闸门决议持有 steering、持久 steer 精确寻址与重放去重、重启重放 park 不重复派发/不重复回答、question 持久化失败时显式降级为 `interrupted` 而非报成功）；真 SQLite 侧由 `packages/workflow-engine/test/collaboration-v2-interactions.test.ts` 覆盖同一语义。

### Stage 2 协作 v2 阶段 3 后段：控制面 RPC/事件投影 + Desktop Inbox 操作入口（2026-12-21 15:47）

- **范围**：把阶段 3 的持久控制面（question / human gate / steering）暴露为 daemon RPC 与 `event.collaboration` 投影，并让 Desktop Inbox 从只读升级为可操作；**未 commit**，保留全部前序未提交改动。
- **daemon RPC（`apps/daemon/src/{rpc-protocol.ts,collaboration-service.ts,server.ts}`）**：
  - 新增 `task.collaboration.interactions`（默认过滤已关闭项，`includeClosed` 可取回已决议闸门；`role` / `branchId` / `dispatchId` / `kinds` 过滤）、`task.collaboration.answerQuestion`、`task.collaboration.resolveGate`、`task.collaboration.postSteering`；参数统一由 `RPC_METHOD_SCHEMAS[method].params.parse` 校验，`resolveGate` 的 `override_instruction` 必须带非空 `instruction`，`postSteering` 指令非空且 `targetRole:'student'` 必须显式 `branchId`（绝不广播）。
  - 复用 `CollaborationV2Adapter`：`controlPlaneAdapter` 每次调用新建适配器，但把 `store.listAgentSessions(run.runId)` 的既有 provider 传进去，保证不会用默认 provider 改写 `stage2_leader`/`stage2_subagent` 会话，也不带 `onActivity`/`workingDir`。
  - `answerQuestion`：人类闸门绑定的问题直接拒绝（CONFLICT `-32002`，提示改用 `resolveGate`）；非闸门绑定的 Leader 问题投递固定 `replyMessageId = idFor('msg', `${questionMessageId}|answer`)`，返回 `questionAcked:true`、`resumed:false`、`state:'waiting_reply'`（RPC 路径不恢复/不 settle 派发，恢复由策略 `collectWave` 负责）；适配器对 `answeredBy:'human'` 且非闸门绑定的问题补写 Leader 收件箱 ack，因此 `readPendingInteractions` 不再返回该问题。同 `requestId` 重放返回 `replayed:true` 且 `replyMessageId` 不变。
  - `resolveGate`：CAS `expectedVersion`；返回 `{status:'resolved'|'already_resolved', won, decision, responder, version, replyMessageId?, dispatchId?, resumed:false, replayed}`；override 由适配器在决议时落 Leader steering（`stage2|steering|gate|${gateId}`）；abort 写 Leader `status` 消息（`stage2|gate_abort|${gateId}`）并保持 dispatch 停驻（`waiting_gate`），由策略 `closeParkedDispatch(cancelled)` 收尾；人类问题的投递在 resume/override 时 `acked`、abort 时 `cancelled`；决议本身不直接 resume/settle。`assistanceResolved` 来自 server 的 `pendingAssistance` 映射（key 为 gateId）：命中则 `resolvePendingAssistanceFromGate` 唤醒正在等待 `requestHumanAssistance` 的实时策略并广播 `EVENT_ASSISTANCE_RESOLVED`；离线决议不唤醒（`assistanceResolved:false`），由策略下一轮/重放时 adopt 已决议闸门。
  - `postSteering`：Leader 默认目标为 Leader 逻辑 session（可带 `branchId`/`dispatchId` 归因）；Student 必须指定分支，只投给该分支当前/最后活跃派发的 session（无显式 `dispatchId` 时自动归因）；未知分支 NOT_FOUND、分支与 `dispatchId` 不匹配 CONFLICT、未知 `dispatchId`/无 session NOT_FOUND；同 `requestId` 同内容重放 `replayed:true`，同 `requestId` 不同内容 CONFLICT（`same requestId conflict`）。修复适配器重放分支：重放时 `targetRole` 由 `existing.to.kind` 推导（原先按 `existing.branchId` 推导，会把带分支归因的 Leader steering 误报为 student）。
  - 事件补齐：`event.collaboration` 的 `params` 对 `gate.*` 附 `params.gate`，对 `dispatch.*` 附 `params.dispatch`；message 事件携带 `message`/`deliveries`/`delivery`，artifact 事件携带 `artifact`。
  - 错误映射沿用 store 错误模型：`CONFLICT → -32002`、`NOT_FOUND → -32001`、`VALIDATION/Zod → -32602`、`FORBIDDEN → -32005`、`UNAVAILABLE → -32003`（`legacyFallback:true`），旧 daemon 上四个新方法都会得到可识别的 UNAVAILABLE。
- **决策记录**：
  1. **`messageToSubagent` 保持精确分支寻址，不广播**（回答阶段 2 遗留待决项）：并行波次只有 Leader 实际寻址的分支收到原文，兄弟分支继续拿到策略合成兜底简报（`objective + rationale`）；若需要广播应显式建模为多条定向派发，而不是把一条寻址消息扇出。
  2. **人类闸门绑定的问题只能经 `resolveGate` 决议**：`answerQuestion` 对这类问题返回 CONFLICT，避免人类同时走「回答」与「闸门决议」两条写路径破坏 CAS/归属。
  3. **interaction 去重键 `kind:messageId??gateId??seq`，排序按 `seq` 再 `createdAt`**：人类目标问题会同时产生 `question`（目标是 `user:human`，metadata 带 gateId）与 `gate` 两条 interaction，去重不能只按 messageId。
  4. **RPC 回答/决议只写控制面，不直接 resume/settle 派发**：`resumed:false` 恒成立；实时等待中的策略经 `pendingAssistance` 桥接被唤醒后自行 adopt/继续，离线策略在下一轮执行或重放中继续。
  5. **每调用构造 `controlPlaneAdapter` 必须注入现有 session providers**：否则适配器会以默认 provider 重写已有逻辑 session 的 provider 字段。
- **Desktop Inbox 写入口（`apps/desktop/src/renderer/**`）**：
  - `lib/collaboration-inbox.ts` 新增可单测纯逻辑：interaction 合并/去重/排序与过滤（`mergeCollaborationInteractions` / `applyCollaborationInteractionsResult` / `sortCollaborationInteractions` / `collaborationInteractionKey`）、闸门快照合并（`applyCollaborationGateSnapshot`，按 gateId 且拒绝旧版本，防止过期响应覆盖新状态）、待办筛选（`pendingHumanGateEntries` / `answerableQuestionEntries`）、闸门绑定问题识别（`isHumanGateBoundQuestion`）、事件相关性判定（`eventAffectsCollaborationInteractions`）、三个写入口请求构造（`buildCollaborationAnswerQuestionParams` / `buildCollaborationResolveGateParams`（带 `expectedVersion` 与 override 指令）/ `buildCollaborationPostSteeringParams`（leader 或指定分支 student））。
  - `rpc-client.ts` 新增四个 typed 方法：`collaborationInteractions` / `collaborationAnswerQuestion` / `collaborationResolveGate` / `collaborationPostSteering` 及结果类型。
  - `AgentCommsPanel.tsx` + `App.tsx`：v2 模式新增待办交互区——问题卡片（非闸门绑定可提交回答；闸门绑定只显示提示并引导去闸门卡片）、闸门卡片（resume / override（输入指令）/ abort，提交带 `expectedVersion`）、steering 表单（Leader 或指定分支）；写操作经 App 传入的 bridge 调 RPC，成功后刷新 interactions 与 snapshot；`event.collaboration` 事件实时补丁待办列表并去抖刷新。
  - `styles.css`：新增交互卡片/表单样式。
- **测试**：
  - `apps/daemon/test/collaboration-rpc.test.ts`：新增 1 个 30s 端到端用例，用真 `CollaborationStore` + `CollaborationV2Adapter` 预置 4 个分支（1 个 Leader 问题 + 3 个人类闸门问题），经 daemon WebSocket RPC 覆盖 interactions 全量/过滤、`answerQuestion` 拒绝闸门绑定问题与 NOT_FOUND、人类回答投递/单收件人/`question_answer` typed payload/重放/Leader 收件箱 ack、`resolveGate` 校验错误码、override 决议与 `params.gate`/reply/steering 事件、过期 `expectedVersion`（CONFLICT）与用不同决议的 `already_resolved` 重放、abort 的 status 消息与派发保持停驻、resume 的 reply payload、steering 校验/未知分支/分支派发不匹配、Leader/Student steering 精确寻址与同 `requestId` 重放/冲突、独立新连接验证 5 个 session provider 未被改写、3 个闸门决议、投递 ack/cancel 状态与 steering 消息目标。旧 daemon 回退用例扩展为四个新 RPC 均返回 `-32003 legacyFallback:true`。
  - `packages/workflow-engine/test/collaboration-v2-interactions.test.ts`：适配器重放修复后 10/10 保持通过，现有用例断言未改。
  - `apps/desktop/test/collaboration-inbox.test.ts` 10→16 例（新逻辑），`tier2-ui.test.ts` 26 例断言同步更新到新 Inbox 接线。
- **已知缺口**：真实 Electron/daemon 运行时 `node:sqlite` 冒烟仍未做；`assistanceResolved:true`（策略真实在内存中等待 `requestHumanAssistance` 时被 RPC 决议唤醒）没有 RPC 端到端用例（实时路径由策略层 fake 覆盖，RPC 用例只断言离线 `false` 分支）；v1 历史 artifact 元数据尚未批量投影到 `collab_artifacts`；未在真实浏览器手工点击 Inbox（由纯逻辑/接线断言 + build 覆盖）。

## MultiOps Agent Mesh（Phase M1，2026-12-21）

### 架构转向决策（用户已拍板）

- 停止在旧硬编排状态机上继续叠 `coordinator.feedback / escalated_to_coordinator` 补丁；转向 Orca 式「项目内 Agent 互相看见 + 自由通信（Agent Mesh）」。
- 默认 4 成员班底：`@coordinator`（总控）、`@spec`（规格设计）、`@coder-1`（算子实现）、`@verifier`（验收审计）；建项目与运行中均可动态增删成员。
- 新建项目默认 `executionMode: 'mesh'` 并自动播种默认班底；旧 `executionMode: 'workflow'` 编排模式保留以兼容历史任务与既有全部测试，待 Mesh 跑稳后再退役。
- Step 0 已先行提交 checkpoint `caa1434`（保留 12-16～12-21 全部协作 v2 改动、`.qoder/` 加入 `.gitignore`、重写 `AGENTS.md`、敏感信息清理），Phase M1 在此基础上施工。

### Phase M1 实现（已提交 `main`）

- **契约（`packages/contracts/src/mesh.ts`）**：`ProjectExecutionModeSchema`（`mesh | workflow`）、成员/权限/状态、公共板与定向消息（`MeshMessage` + `refs` + `hopCount` + `requiresHumanReply`）、投递 `MeshDelivery`、路由配置 `MeshRouterConfig`（`maxConcurrentAgents=4`、`maxAutoHops=16`、`paused=false`）、`MeshEvent` 判别联合（成员增删改、消息发布、唤醒排队/开始/完成、跳数熔断、暂停/恢复）；`TaskConfig.executionMode` 默认 `'workflow'` 保持既有契约兼容。
- **持久化（`packages/workspace-manager/src/mesh-store.ts`）**：每任务 SQLite（`tasks/<taskId>/mesh/mesh.sqlite`，`node:sqlite`），显式事务 + 事务内事件缓冲（回滚丢弃）、成员 CRUD 与状态/会话持久化、消息单调 `seq`、`@mention` / `@all` / `@user` 公共板路由、定向消息校验收件人、回复继承 `hopCount+1`、投递生命周期 `pending → delivered → acked`（不隐式 ack、读操作不改状态）、路由暂停/限额与事件日志、重启恢复。
- **`packages/agent-mesh`**：
  - `defaults.ts`：`DEFAULT_MESH_MEMBERS` 四人班底及权限（coordinator 全权；spec 可冻结规格；coder-1 无特权；verifier 可交付），预设按角色绑定构造（coordinator/spec → `claude-code`，coder-1 → `qoder`，verifier → `workbuddy`）。
  - `tools.ts`：8 个原生协作工具 `team_roster / team_post / team_send / team_read / team_status / team_ask_human / team_spawn / team_stop`；按 `canSpawn` 鉴权；`team_post` / `team_send` 默认使用当前回合的 outbound hop；`team_ask_human` 发 `requiresHumanReply` 定向消息并把成员置为等待。
  - `router.ts`：`ReactiveAgentRouter` 反应式唤醒——人类消息重置 hop 并优先排队；Agent 消息达到 `maxAutoHops` 触发跳数熔断（不再唤醒目标，仅发 `@user` 系统告警并记录 `router.hop_limit_reached`）；系统消息不唤醒任何 Agent；并发上限 `maxConcurrentAgents`；单成员严格串行且运行期间的未读消息合并到下一回合；回合成功后才 ack 投递；`pauseAll` 中止运行中会话并保留未读，`resumeAll` 重扫未读继续执行；每回合注入静态身份简报 + 最新花名册 + 未读消息 + MCP 端点/环境变量（`MULTIOPS_DAEMON_URL / PROJECT_ID / AGENT_ID / AGENT_TOKEN / TEAM_MCP_URL`）。
  - `mesh.ts`：`ProjectAgentMesh` 门面组合 store/router/toolset/每成员 Bearer token 与 HTTP MCP 端点（`mountToolSet`）；`spawnMember` 校验 agentId/brief/权限并默认分配 `mesh/<projectId>/<agentId>` 分支与 worktree；`stopMember/removeMember` 中止回合并吊销 token/端点。
- **daemon（`apps/daemon/src/{mesh-service.ts,rpc-protocol.ts,server.ts,cli.ts}`）**：
  - `DaemonMeshService` 按任务惰性缓存 mesh；`executionMode:'mesh'` 且成员为空时自动播种默认 4 成员；按成员 `harnessPresetId`/角色绑定/回退链解析 harness；`MeshStoreError` 统一映射 JSON-RPC 错误码（NOT_FOUND `-32001`、CONFLICT `-32002`、UNAVAILABLE `-32003`、FORBIDDEN `-32005`、INVALID_PARAMS `-32602` 等，`data.kind='mesh'`）。
  - 新增 RPC：`mesh.snapshot / mesh.roster / mesh.post / mesh.member.spawn / mesh.member.stop / mesh.pause / mesh.resume`；事件通过 `event.mesh`（`params:{projectId,event}`）广播所有 WS 客户端。
  - `task.create` 接受可选 `executionMode`，默认 `'mesh'`。
  - `POST /team-api/:projectId`：按成员 Bearer token 鉴权（缺失/无效 401，`X-MultiOps-Agent-Id` 与 token 身份不符 403），JSON 体校验（400），`GET` 405（`Allow: POST, OPTIONS`），未知项目 404；动作 `roster/status/post/send/read/spawn/stop/ask-human`。
  - `multiops team <action>` CLI 兜底（`runTeamCommand`）：通过 `MULTIOPS_DAEMON_URL / PROJECT_ID / AGENT_ID / AGENT_TOKEN` 调 `/team-api`，支持 `--json` 与人类可读输出。
  - `HttpMcpRelayServer.mountToolSet` 通用工具集挂载（`/mcp/<endpointId>`，Bearer 鉴权，`tools/list` + `tools/call`）。
- **测试（新增 3 个文件，共 20 例）**：
  - `packages/workspace-manager/test/mesh-store.test.ts`（8 例）：mention 路由、成员 CRUD/事件、投递状态机与不隐式 ack、hop/回复继承、事务回滚无半写、暂停/限额、重启恢复。
  - `packages/agent-mesh/test/agent-mesh.test.ts`（6 例）：经 HTTP MCP 工具的 4 成员端到端反应式编排（含 hop 递增、会话续接与 token 复用）、动态招募/权限/提问人工/自停、并发上限、单成员串行合并回合、`maxAutoHops` 跳数熔断与人工回复重置 hop、pause/关闭重启/resume 恢复。
  - `apps/daemon/test/mesh-rpc.test.ts`（6 例）：MCP 挂载与 Bearer 鉴权、`task.create` 默认 mesh 播种与 `workflow` 兼容、`mesh.*` RPC 与 `event.mesh` 推送、spawn/stop 权限、`mesh.pause/resume`、`/team-api` 鉴权与错误映射、`multiops team` CLI 全动作链路。
- **已知缺口 / 下一步（M2+）**：Desktop 端 Mesh 视图（成员花名册/公共板/消息流/暂停恢复/招募停止）尚未接入；真实 harness（claude-code/qoder/workbuddy）下 Mesh 回合端到端冒烟未跑；旧 `workflow` 编排模式暂未退役；生命周期结束后是否保留/回收 worktree 待后续决策。
- **有意调整的测试断言（决策）**：`packages/workspace-manager/test/workspace-manager.test.ts` 的 `createSampleTaskMeta` 补上显式 `executionMode: 'workflow'`。原因：`TaskConfigSchema.executionMode` 新增默认值 `'workflow'` 以兼容历史任务，读回时会被规范化；测试原断言直接与未带该字段的原始对象 `toEqual`。不改契约默认值，补测试数据以反映规范化后的权威 meta。

## MultiOps Agent Mesh（Phase M2，2026-12-21）

### 目标与范围

- 把昇腾算子（Ascend C & TileLang）与 ForgeKernel 的权威工程门禁下沉为按角色授权的原生工具，让自由协作的 Mesh 团队完整走通「定规格 → 写算子 → 真验证/封存 → 权威交付」闭环，同时保持既有 `team_*` 自由通信。
- 同轮收口 M1 代码复核 3 项：默认成员模型配置继承、动态招募 harness 真实实例化、Agent 流事件转发与静默回合兜底；以及 `team_spawn` 在黑盒模板下的隔离继承。

### 契约与持久化

- `packages/contracts/src/mesh.ts`：新增 `MeshTemplateIdSchema`（`standard-operator | forgekernel-blackbox`）、`MeshCandidateRecordSchema`、`MeshSpecVersionSummarySchema`；`MeshEventSchema` 增补 `gate.spec_frozen` / `gate.verified` / `gate.sealed` / `gate.delivered`。
- `packages/contracts/src/task.ts`：`TaskConfigSchema.meshTemplate` 默认 `standard-operator`。
- `packages/workspace-manager/src/mesh-store.ts`：新增 `mesh_spec_versions` / `mesh_candidates` 表与 `recordSpecVersion` / `getLatestSpecVersion` / `listSpecVersions` / `recordCandidate` / `getCandidate` / `listCandidates` / `getBestCandidate` / `markCandidateSealed`，仍走每任务 `mesh.sqlite` 显式事务。
- `packages/workspace-manager/src/sealed-store.ts` / `packages/stage3-verify/src/verify-runner.ts`：沿用并补齐 M2 封存与证据门禁所需字段/兼容路径。

### 权威算子门禁工具（`packages/agent-mesh/src/operator-tools.ts`）

- `TeamMcpToolset` 在同一 HTTP MCP 端点按成员权限暴露 `team_*` + `op_*` / `ascend_*`；`ProjectAgentMesh` 在注入 operator runtime 时挂载 `OperatorToolService`，daemon `/team-api` 与 CLI 同样按工具名路由。`packages/agent-mesh` 新增依赖 `@multiops/ascend-toolchain`、`@multiops/kernel-language`、`@multiops/rag-engine`、`@multiops/stage3-verify`（项目引用与 vitest alias 同步补齐，依赖图无环）。
- 工具清单与权限：
  - `op_spec_get`（全员；对隔离成员隐藏 `frozenFiles` / `caseIds` 与 golden 相关信息）；
  - `op_spec_freeze`（`canFreezeSpec`；输出 1.1 契约 + `executionPlan`，归档旧版到 `frozen/versions/vN`，写 `mesh_spec_versions`，发 `gate.spec_frozen`）；
  - `op_init_workspace`（coder/coordinator；黑盒 coder `skeletonOnly`）；
  - `ascend_build` / `ascend_profile` / `ascend_verify`（coder/verifier/coordinator；verify 执行反作弊扫描 + 双精度黄金 + msSanitizer + 证据门禁，写候选并触发 `gate.verified`；profile 支持计时/Roofline 与可选 `compareSealed` 配对基线）；
  - `op_seal_baseline`（coordinator/verifier/`canDeliver`；`buildSealedRelease` + `inspectArtifact` + `SealedArtifactStore`，发 `gate.sealed`，播报不含源码摘要）；
  - `op_rag_query`（全员）、`op_hw_kb_submit`（coordinator/verifier/coder）；
  - `op_deliver`（`canDeliver`；强校验最新 Spec 版本 / `verifyOk` / `antiCheatClean` / 证据链 / 可选 CorrectnessMonitor，写 `delivery/` 与 `workspaceDir` 导出，发 `gate.delivered` 并 `@user` 汇报）。
- 反作弊与交付复制统一跳过宿主管理目录（`frozen/sealed/ref_bin/stage1/stage2/stage3/delivery/mesh`），避免共享 `taskDir` 下冻结标记触发误报或污染交付源码。

### 双团队模板（`packages/agent-mesh/src/templates.ts`）

- `resolveMeshTemplate` 支持 `standard-operator`（默认）与 `forgekernel-blackbox`。
- 黑盒模板对 `@coder-*`（含动态 `team_spawn` 的新 coder）注入 `deniedReadPaths: [frozenDir, sealedDir]` 与 `deniedGlobs: ['**/sealed/**','**/frozen/golden_reference.py','**/ref_bin/**']`；当 `strategyOptions.referenceMode === 'blackbox'` 时同样施加到 coordinator/spec。
- 模板简报追加 ForgeKernel 指引；`ProjectAgentMesh.spawnMember` 通过 `applyTemplateToPermissions` 保证动态成员权限/隔离继承。

### M1 复核三项收口

1. **默认成员继承 `roleBindings`**：daemon `DaemonMeshService` 建 mesh 时按角色读取 binding 的 `presetId`、`model`、`reasoningEffort` 传入 `createDefaultMeshMembers`；`mesh.snapshot.members` 可见。
2. **动态 harness 真实实例化**：`resolveHarness(meta, member)` 优先走动态构建（`DynamicTaskHarnessRegistry.instantiateBinding`，按 member 的 `harnessPresetId/model/reasoningEffort` 构造运行时 profile 并复用 `resolveHarnessExecutable`），失败再回退静态 registry 链。
3. **流事件与静默回合兜底**：`ReactiveAgentRouter` 新增 `onAgentStreamEvent(agentId, dispatchId, event)` 并发消费 `handle.events`（daemon 接入 `SessionStore` 持久化 + `EVENT_SESSION_STREAM` 广播，回合结束后最多等待 250ms）；对 `@user` 直接唤醒且回合 `completed`、`outputText` 非空但未调用任何 `team_post/team_send/team_ask_human` 的静默回合，路由器自动将输出（上限 4000 字符，超出追加截断标记）代发回原通道（公共板 `subject:'成员回复'` 且正文带 `@user`，或 `@user` 私信）；显式 `team_*` 回复后不再重复代发，Agent 来源的招募唤醒不触发兜底（`TeamMcpToolset` 成功回复后调用 `noteAgentReply`）。

### daemon / CLI 接线

- `rpc-protocol.ts`：`task.create` 接受 `meshTemplate?`；`mesh.snapshot` 返回 `templateId`、`latestSpecVersion`、`candidates`、`bestCandidate`。
- `server.ts`：`task.create` 持久化 `meshTemplate`（默认 `standard-operator`）；`DynamicTaskHarnessRegistry.instantiateBinding`；mesh 事件流接入 session stream 持久化/广播。
- `mesh-service.ts`：模板解析、模型/推理强度继承、operator runtime 组装、`onAgentStreamEvent` 转发；`mapTeamAction` 支持 `isOperatorToolName` 与 `args` 合并。
- `cli.ts`：`multiops team` 支持 `op_*` / `ascend_*` 动作（JSON 对象参数、`op_rag_query --query` 等）。

### 测试与决策

- 新增 `packages/agent-mesh/test/operator-gates.test.ts` 6 例（真 SQLite + Mock Toolchain + Mock Harness）：`standard-operator` 权威闭环（v1 freeze → init/build/verify/profile → v2 升级 → 旧 v1 deliver 被拒 → v2 re-verify → verifier deliver 写 `delivery/` 与导出）、黑盒隔离与反作弊/封存（动态 `team_spawn` coder-2 继承隔离、`op_seal_baseline` 产出 `SealedRef` 与 SASS 摘要、配对 profile 比率）、TileLang 流程（1.1 + `python-callable` + `ASM-WAIVED` source-bundle + deliver）、`onAgentStreamEvent` 事件顺序、静默回合 `@user` 回复及显式回复抑制兜底、RAG 查询与硬件知识库提交。
- 扩展 `apps/daemon/test/mesh-rpc.test.ts` 6→8 例：`tools/list` 18 工具；`task.create` 的 `meshTemplate:'forgekernel-blackbox'` 与 `roleBindings` 的 `model`/`reasoningEffort` 继承到 `mesh.snapshot.members`；`/team-api` 与 `mesh.snapshot` 返回 `latestSpecVersion`/`candidates`/`bestCandidate`、权限拦截（coder 冻结/交付 403）、`op_spec_freeze` → build/verify/profile → deliver 与 `gate.*` 事件、`multiops team op_spec_get --json` CLI。
- 决策/修正记录：
  1. `operator-tools.ts` 中 `toolchain.buildSealedRelease` 与 `benchmarkAgainstSealed` 必须以方法形式调用（`this.runtime.toolchain.xxx(...)`），不能解构/裸传引用，否则 Mock runner 丢失 `this` 报 `undefined build`；
  2. 共享 `taskDir` 作为 worktree 时，反作弊扫描与交付源码复制跳过宿主管理目录（`frozen/sealed/ref_bin/stage1/stage2/stage3/delivery/mesh`），避免冻结黄金文件被误判为作弊或复制进交付物；
  3. 静默回合兜底仅针对人类直接唤醒（board/direct），避免 Agent 自动招募回合产生重复播报，且已有显式 `team_*` 回复时不重复代发；
  4. `workspace-manager.test.ts` 的 `createSampleTaskMeta` 补显式 `meshTemplate:'standard-operator'`，与上轮 `executionMode:'workflow'` 同理，适配 `TaskConfigSchema` 新默认值导致读回规范化；
  5. daemon 继承用例显式传 `stage2StrategyId:'forge-ascend-loop'` 才能同时验证 `strategyOptions.referenceMode:'blackbox'`（默认 `leader-subagent-dual-loop` 不接受该选项）。

### 已知缺口 / 下一步（M2 后）

- Desktop 端 Mesh 视图（成员花名册/公共板/算子门禁状态/暂停恢复/招募停止）与门禁候选/规格版本展示尚未接入桌面 UI；当前通过 daemon RPC / `/team-api` / `multiops team` CLI 操作。
- 真实 harness（claude-code / qoder / workbuddy）下 Mesh 完整闭环冒烟未跑（`operator-gates.test.ts` 使用 Mock toolchain 与 Mock harness）。
- 旧 `workflow` 编排模式仍保留兼容；生命周期结束后 worktree 保留/回收策略待定。

## MultiOps Agent Mesh（Phase M4，2026-12-22）

### 目标与范围

- 在 M1–M3（核心 Mesh / 权威门禁 / 三栏工作台）之上打通「策略 + RAG 自迭代闭环」：daemon 真实接线独立硬件评审、受控探针与交付前独立正确性监控；RAG 补齐 TileLang 知识并形成「失败诊断/瓶颈诊断 → 执行 → 自动沉淀 → 后续检索」双向飞轮；Mesh 增加策略工具箱、候选谱系/停滞诊断、多保真交付门禁、策略 Playbook 与按进展重置跳数；Desktop 右栏可视化自迭代状态、候选语义与 RAG 沉淀。

### 4.1 daemon 真实接线补齐（`apps/daemon/src/server.ts`）

- **独立只读 `hwLlmReviewer`**：`operatorRuntimeFactory` 注入 `createDaemonHwReviewer`；`resolveMeshReviewerHarness` 按 `stage3_verify → stage2_leader → coordinator` 解析，构造只读独立评审信封（`role:'stage3_verify'`、`permissionMode:'read_only'`、`readOnlyPaths:[layout.frozenDir]`、`workingDirectory: layout.taskDir`、静态简报 `You are an independent hardware mechanism reviewer. Return strict JSON only.`、30s `AbortController`），用 `buildHardwareMechanismReviewPrompt(entry)` 生成提示并以 `parseHardwareMechanismReviewOutput(result.outputText)` 严格 JSON 解析；无可用 reviewer harness 时返回 `{verdict:'quarantined', operatorAgnostic:false, zeroSourceLeak:false, evidenceSufficient:false, reason:'no independent reviewer harness is available'}`，绝不默认放行。
- **受控 `hwProbeRunner`**：`createDaemonHwProbeRunner` 在无 `probeCommand` 时返回通过的静态探针（仍继续 lint + 独立 LLM 评审）；`mock`/`mock-probe` 命令走 mock 探针；真实命令超过 1024 字符、含 shell 元字符（`;&|<>` 等）或引号非法时直接 `passed:false`（`metrics.rejected:1`，不启动进程）；合法命令由 `splitProbeCommand` 做无 shell 引号分词后经 `execFile` 在 `layout.taskDir` 下执行（10s 超时、256KB 输出上限、`windowsHide`），返回 `{probeId, passed, command, metrics:{durationMs, exitCode}, logExcerpt, executedAt}`。
- **真实 `CorrectnessMonitor` 交付门禁**：`createEvidenceCorrectnessObserver` 读取候选最新原始 `verificationEvidence`（含嵌套 `correctness/accuracy/sanitizer/profiles`）与冻结用例形状（`loadFrozenCaseShapes`），正常证据生成确定性 checksum（`Info`），发现 accuracy/sanitizer 失败、显式 `forceAlarm|alarm|failed:true`、NaN/Inf、常量输出、非确定性或形状失配则抛出 observer 错误，由 `CorrectnessMonitor` 形成 `Alarm`；`op_deliver` 在写 `verification_report.json`/交付目录之前执行监控，`verdict==='Alarm'` 时抛 `MeshValidationError` 拒绝交付（日志落 `stage2/correctness_monitor.jsonl`，不产生交付报告）。

### 4.2 RAG 双向自迭代飞轮 + TileLang 知识补齐

- **TileLang 内建种子**（`packages/rag-engine/src/seeds/tilelang-specs.ts`）：新增 8 条 TileLang 静态规范（`T.Kernel`、`T.alloc_shared`、`T.alloc_fragment`、`T.copy`、`T.gemm`、`T.Pipelined`、UB 预算/32B 对齐、尾块 mask、FP32 累加、禁止 `torch_npu`/`aclnn` 等）与 6 条 TileLang 反模式，统一 `tags:['tilelang', ...]` 与 `metadata.kernelLanguage:'tilelang'`；`initialize({seedDefaultSpecs:true})` 同时播种，静态规范总计 50、反模式总计 20，既有 Ascend C 种子不变。
- **`kernelLanguage` 过滤/权重**（`packages/contracts/src/rag.ts`、`rag-engine.ts`）：`queryStaticSpecs` / `queryRefactorCases` / `queryAntiPatterns` 支持可选 `kernelLanguage`，按元数据过滤并加权，未传时保持原有无过滤行为；写回（`recordRefactorExperience` / `recordAntiPattern`）补齐 `kernelLanguage` 标签与元数据，按 `operationId` 幂等 upsert。
- **主动诊断 `ragHints`**（`packages/agent-mesh/src/operator-tools.ts`）：`ascend_verify` 失败先归类 `failureClass`，按 `kernelLanguage/targetSoc/cannVersion` 查询 Top-3 `antiPatterns` 与 `staticSpecs`，返回 `{querySummary, failureClass, antiPatterns, staticSpecs}`；`ascend_profile` 按瓶颈查询 Top-3 `refactorCases` 与 `hwMechanisms`，返回 `{querySummary, bottleneck, refactorCases, hwMechanisms}`；查询异常 best-effort 不影响主流程，`ragEngine.enabled===false` 或 `enableRag===false` 时不返回 hints/不写回。
- **自动/手动写回**：新增 `op_rag_record`（`kind:'refactor_experience'|'anti_pattern'`，自动填充 `taskId/kernelLanguage/targetSoc/cannVersion`，手写 operationId `mesh|manual|<projectId>|<collection>|<sha256(core)[:16]>`）；verify 失败自动写 anti-pattern（operationId `mesh|anti|<projectId>|<candidateId>|<failureClass>`，reason `verify_failure:<failureClass>`）；profile 显著提速（`speedupVsBase >= 1.1` 或相对既有最佳提升 ≥10%）自动写 refactor experience（`mesh|refactor|<projectId>|<candidateId>|profile_speedup`）；权威 `op_deliver` 成功自动写 refactor experience（`...|deliver`）；`op_experiment_annotate` 将 `dead_end` 且带 notes/hypothesis 的候选自动写 anti-pattern（`mesh|anti-deadend|<projectId>|<candidateId>`，failureClass `perf_regression`）；每次新写回发 `gate.rag_recorded` 事件（`{collection,docId,title,reason,agentId,candidateId?}`），写回前经 `ragAvailable()` 统一校验 `enableRag !== false && engine.enabled !== false`。
- **降级兜底决策**：内置 `ASCEND_A5_HARDWARE_MECHANISMS` 的 `soc/cannVersion` 为 `Ascend950DT/9.3.0`，且 `mechanismMatchesQuery` 严格执行精确匹配；为让 `ascend_profile` 在测试/其他环境（如 `Ascend950DT_9582/8.5.0`）仍能返回硬件机理提示，`buildProfileRagHints` 采用逐级放宽查询（严格 soc+cann+symptom → 仅 symptom → 仅 topK），命中即停止，结果仍截断 Top-3。

### 4.3 Mesh 结构化策略工具箱 + Playbook + 按进展重置跳数

- **契约与存储**（`packages/contracts/src/mesh.ts`、`task.ts`、`packages/workspace-manager/src/mesh-store.ts`）：`MeshCandidateRecordSchema` 增加 `parentCandidateId?/hypothesis?/iterationLayer?/fidelityTier?/bottleneckType?/statusTag?/notes?`；新增 `MeshStagnationSummarySchema`、`MeshRecentRagEventSchema`；`MeshEventSchema` 增加 `gate.rag_recorded` 与 `router.progress_reset`；`MeshStore` 迁移新列并提供 `updateCandidate` / `getStagnationSummary` / `listRecentRagEvents` 等；`TaskConfigSchema` 增加 `enableRag`（默认 true）与 `stagnationWindowW`（默认 3）。
- **新增策略工具**：`op_leaderboard`（全员只读：按延迟升序排行榜含 `rank/isBest/lineage`、`falsified/deadEnds`、实时 `stagnation` 与 counts）；`op_experiment_annotate`（更新谱系/状态/notes，空补丁与非法状态拒绝，`dead_end` 自动沉淀反模式）；`op_candidate_diff`（A/B 指标差值与标准算子核心源码 diff；`forgekernel-blackbox` 隔离成员 `diffScope:'metrics_and_disasm_only'`、`sourceDiff.included:false`、摘要省略 lineage 且不泄露源码/路径/假设）；`op_rag_record` 见 4.2。Mesh 工具总计 22 个（8 `team_*` + 14 算子工具）。
- **多保真交付门禁**：`ascend_verify`/`ascend_profile` 接收可选 `fidelityTier`（默认 `r2_full`）并持久化谱系/假设/迭代层；非法值报 `fidelityTier must be one of r0_smoke|r1_fast|r2_full`；`op_deliver` 硬拒绝 `r0_smoke`/`r1_fast`，仅接受 `r2_full`；以既有候选重新 `r2_full` 验证时保留未覆写的谱系字段。
- **停滞诊断算法**：`getStagnationSummary` 按创建顺序遍历已验证候选：未超过当前最佳 ≥3% 则 `roundsWithoutGain+1`，延迟 ≤ 当前最佳则刷新最佳；`stagnated = roundsWithoutGain >= windowW`；`recommendedAction` 依次为 `explore_initial`（无候选）→ `continue_tune`（未停滞）→ `seal_and_promote`（已停滞且最佳已封存/交付）→ `outer_loop_refactor`（其余停滞）。
- **策略 Playbook**（`packages/agent-mesh/src/playbooks.ts`）：`buildStrategyPlaybook` 按模板（standard/blackbox）、角色（Coordinator/Verifier/Spec/Coder/Member）与内核语言（Ascend C/TileLang）生成 `## 自迭代策略 Playbook`，`ProjectAgentMesh` 追加到成员静态简报（模板简报之后），覆盖工具用法、多保真、跨分支迁移/黑盒对比、TileLang 约束等。
- **按进展重置跳数**（`packages/agent-mesh/src/router.ts`）：`ReactiveAgentRouter.noteProgress(reason, agentId?)` 支持全局（下一次唤醒一次性消费）或按成员的重置，下一次唤醒 `outboundHop` 从 1 重新计数并发出 `router.progress_reset`；自动触发点包括 `op_spec_freeze`（`spec_freeze:v<version>`）、`ascend_verify` 首个有效候选（`verify_first_valid:<candidateId>`）、`ascend_profile` 刷新当前最佳延迟（提升 ≥3% 或首个最佳，`profile_new_best:<candidateId>`）、`op_seal_baseline`（`seal_baseline:<genId>`）；无进展闲聊仍受 `maxAutoHops` 熔断（`router.hop_limit_reached` + `@user` 系统告警）。

### 4.4 Daemon Snapshot 投影与 Desktop Mesh 工作台可视化

- `MeshSnapshotResultSchema` / `ProjectAgentMesh.snapshot()` 增加可选 `stagnation` 与 `recentRagEvents`；daemon `mesh.snapshot` 投影同步透出。
- Desktop `lib/mesh-workbench.ts` 的 `applyMeshEvent` 新增 `gate.rag_recorded` 增量追加（按 `eventSeq` 去重排序，不整包替换 snapshot，保留既有 `gate.verified`/`gate.sealed` 等字段）。
- `MeshWorkbench.tsx` 右栏新增自迭代状态条（连续无进展轮数/停滞状态/推荐动作中文标签 `探索初始候选|继续调优|外层循环重构|封存并推进交付`）；候选卡片展示 `iterationLayer`、`fidelityTier`、父候选谱系、`hypothesis`、`bottleneckType`、`dead_end`/`promising`/`delivered` 标签；新增紧凑「RAG 经验沉淀」列表（反模式/重构经验、来源成员、候选与原因）。

### 测试与决策

- 新增 `packages/agent-mesh/test/self-iteration-m4.test.ts` 12 例（含真 SQLite、真 seeded RAG、Mock toolchain/harness 与真 daemon 接线）：verify failure RAG hints + 两类失败的自动 anti-pattern 幂等与 `recentRagEvents`；profile hints（含 hwMechanisms 3 条）+ `OPT: DOUBLE_BUFFER` 显著提速自动 refactor + replay 幂等 + deliver 自动 refactor 与事件去重；手动 `op_rag_record` 元数据自动填充/幂等 + `enableRag:false` 与 `engine.enabled:false` 禁用；排行榜/停滞窗口 `continue_tune→outer_loop_refactor→seal_and_promote`、`dead_end` 自动反模式与封存；standard 源码 diff 与 blackbox 无源码隔离（无秘密 token/路径/假设泄漏）；multi-fidelity r0/r1 拒绝交付、非法 tier 校验、r2_full 升级保留谱系；router 自动 progress_reset（freeze/verify-first/profile-best/seal）、maxAutoHops 闲聊熔断、agent-specific 与 global one-shot 重置；TileLang Playbook 追加到静态简报；daemon 独立只读 reviewer 信封/无探针/ mock 探针/ shell 注入拒绝/无 reviewer 隔离；CorrectnessMonitor Info 交付报告/日志与 Alarm 阻断交付且无报告。
- 新增 `packages/rag-engine/test/tilelang-rag.test.ts` 3 例：TileLang 种子与 metadata 校验、`kernelLanguage` 过滤/未传不过滤、refactor/anti 写回幂等与跨语言过滤；更新 `rag-engine.test.ts`（17 例，种子总数断言）、`mesh-rpc.test.ts`（8 例，22 工具与新增动作）、`mesh-workbench.test.ts`（19 例，新增 `gate.rag_recorded` 投影/RAG 展示）、`tier2-ui.test.ts`（29 例，右栏自迭代展示断言）。
- 决策记录：① 探针执行严格 shell-free，`execFile` + 引号分词 + 超时/输出上限 + 元字符拒绝，不调用 shell；② 无 reviewer harness 一律 `quarantined`，不能降级为同进程默认通过；③ 正确性监控以候选原始 `verificationEvidence` 为唯一证据源，observer 错误映射为 Alarm 并阻断交付；④ `fidelityTier` 默认 `r2_full` 避免破坏既有调用，重验证未传谱系字段时保留旧值；⑤ RAG hints/写回统一走 `ragAvailable()`，关闭引擎或任务 `enableRag:false` 均无副作用；⑥ hardware mechanisms 采用逐级放宽查询以兼容精确匹配语义；⑦ Desktop 事件增量按 `eventSeq` 去重追加，避免依赖完整 snapshot 覆盖。

### 已知缺口 / 下一步（M4 后）

- 真实 harness（claude-code/qoder/workbuddy）与昇腾 A5 真机端到端冒烟仍未跑（本轮以 Mock toolchain/harness + 真 SQLite / 真 seeded RAG 覆盖）。
- 真实浏览器手工联调右侧自迭代状态条、RAG 经验沉淀列表与新策略工具交互尚未做（由纯逻辑/组件源码断言 + 构建覆盖）。
- 旧 `workflow` 编排模式继续保留兼容；生命周期结束后的 worktree 回收策略仍待定。

## MultiOps Agent Mesh（Phase M5，2026-12-22）

### 目标与范围

- 在 M1–M4 之上将 Agent Mesh 从「固定 4 角色 + 前缀约定」升级为可灵活编排的多 Agent 协作：显式能力集与角色档案、对称工作区隔离与跨分支迁移、运行时动态控制与跳数恢复、实时项目状态注入，以及 Desktop 工作台对应交互；历史 `workflow` 任务与既有 SQLite 数据保持无缝兼容。

### 5.1 显式能力集与角色档案

- **契约**（`packages/contracts/src/mesh.ts`）：新增 `MeshRoleProfileSchema`（`coordinator|spec|coder|verifier|profiler|custom`）、`MeshWorkspaceModeSchema`（`inherit|isolated`）、`MeshIsolationLevelSchema`（`trusted|blackbox`）；`ProjectMemberPermissionsSchema` 增加可选 `canInitWorkspace/canBuildVerify/canSealBaseline/canRecordRag/workspaceWrite/isolationLevel`；`ProjectMemberSchema`/`ProjectMemberInputSchema` 增加可选 `roleProfile/workspaceMode`。
- **默认能力与解析**（`packages/agent-mesh/src/defaults.ts`）：新增 `ROLE_PROFILE_DEFAULTS`、`inferRoleProfileFromAgentId`、`resolveRoleProfile`、`resolveMemberCapabilities`、`resolveWorkspaceModeForProfile`、`buildMemberPermissions`；显式 `permissions` 优先于角色默认值，历史缺少新能力位的成员按 `roleProfile`（缺失时按 agentId 前缀）补齐；历史未知 worker 推断为 `blackbox` + `workspaceWrite:true` + `workspaceMode:'isolated'`，保持 M1/M2 行为。
- **去前缀硬编码**：`templates.ts` 的 `isIsolatedWorkerAgent` 重载为同时接受旧字符串签名与成员对象/`roleProfile`，显式 `isolationLevel`/`roleProfile` 优先；模板隔离边界（`deniedReadPaths/deniedGlobs`）经 `applyTemplateToPermissions` 不可剥离地合并。`operator-tools.ts` 授权统一走 `resolveMemberCapabilities(member)`，任意成员 ID（如 `@profiler-a`、`@tiling-guru`）可按能力获得工具；`playbooks.ts` 按 `roleProfile` 优先分类（`custom` 回退 member）并新增 profiler Playbook（`Profiler 职责`）。
- **持久化**（`packages/workspace-manager/src/mesh-store.ts`）：`mesh_members` 通过 `PRAGMA table_info` 幂等补列，持久化/读取 `roleProfile/workspaceMode` 与扩展 permissions；兼容旧库无新列记录。`ProjectAgentMesh.spawnMember` 放宽任意 ID 校验为 `/^[A-Za-z0-9][A-Za-z0-9_-]*$/`，支持 `roleProfile/workspaceMode/permissions` 并按需分配隔离 worktree/branch。

### 5.2 对称工作区隔离 + 跨分支迁移 `op_branch_promote`

- **默认隔离**：`createDefaultMeshMembers` 支持 `isolatedWorktreeByAgent`；`DaemonMeshService` 为新 Mesh 项目默认把 `@coder-1` 播种到 `.multiops-mesh/worktrees/coder-1`（分支 `mesh/<projectId>/coder-1`），其余默认成员继承任务目录（`inherit`）。`spawnMember` 未显式指定 `workspaceMode` 时按角色解析（`coder` 默认 `isolated`，其余 `inherit`）。
- **权限驱动只读/读写**：`ReactiveAgentRouter.executeWakeup` 的 harness `permissionMode` 由 `workspaceWrite` 推导（false → `read_only`，true → `workspace_write`）；coordinator/spec/verifier/profiler 默认 `workspaceWrite:false`（只读），coder/隔离 worker 默认 `workspaceWrite:true`。
- **`op_branch_promote`**：MCP 工具 + `/team-api` + CLI 支持将受控 operator 候选源文件从来源成员分支迁移到目标成员工作区；复制时排除 `.git`、`node_modules`、`build`、`dist`、`frozen`、`sealed`、`ref_bin`、`stage*`、`delivery`、`mesh`、`.multiops-*`，拒绝 symlink 与路径越界（`escapes`），返回排序后的 `copiedFiles` 与 `skippedCount` 并写公共板系统消息 `分支迁移完成`。`forgekernel-blackbox` 下隔离调用方必须满足来源候选 `antiCheatClean === true`，否则 `FORBIDDEN`；命中隔离边界/denied 路径同样 `FORBIDDEN`。

### 5.3 动态控制 + 实时状态快照

- **成员配置动态切换**：`MeshStore.updateMemberConfig` 与 `ProjectAgentMesh.updateMemberConfig(agentId, patch, actorAgentId?)` 支持 Harness、模型、思考强度、角色、工作区与权限更新；成员 `working` 时拒绝（`MeshConflictError` / RPC `CONFLICT`）；非 `user` 调用者需要 `canSpawn`；成员不得修改自身 `roleProfile/workspaceMode/permissions`（`FORBIDDEN`）；`roleProfile` 切换未显式给权限时按新角色重新推导并保留既有 `deniedReadPaths/deniedGlobs`；Harness 变更清空 `providerSessionId`（模型/思考强度可置空），同 Harness 仅改模型/思考强度保留 session。MCP `team_switch_model`、HTTP `/team-api` `switch_model`、CLI `multiops team switch-model`（输出 `已切换 @...`）与 daemon RPC `mesh.member.update` 共用该逻辑。
- **路由恢复与跳数扩展**：daemon 新增 `mesh.router.extend`；`ReactiveAgentRouter.extendHops` 增加 `maxAutoHops` 预算、解除暂停与跳数熔断、发出 `router.progress_reset`、写公共板系统消息 `自动唤醒已恢复`（含 `新增 N 跳预算` 与原因），并立即重新唤醒所有有未读消息的成员。
- **实时项目状态注入**：`buildMeshPerTurnPrompt(roster, messages, store?)` 在花名册前注入 `## 当前项目实时状态`，包含冻结规格版本、最佳候选、Top-1/2/3 候选、停滞诊断（`roundsWithoutGain`/`recommendedAction`/已停滞状态）、最多 3 条 `dead_end` 方向与近期 RAG 沉淀计数/最近标题；`MeshStore` 作为可选数据源，旧调用不传 store 时行为兼容。

### 5.4 Desktop 灵活性接线

- `rpc-client.ts` 新增 `MESH_MEMBER_UPDATE` / `MESH_ROUTER_EXTEND` 及 `meshUpdateMember` / `meshExtendRouter`；`mesh.member.spawn` 参数补齐 `roleProfile/workspaceMode/permissions`。
- `MeshSpawnModal` 新增角色档案下拉（含 `profiler · 性能剖析`）、工作区模式下拉与权限复选框（`canInitWorkspace/canBuildVerify/canSealBaseline/canRecordRag/workspaceWrite/isolationLevel`），切换角色时同步默认权限。
- `MeshWorkbench` 与 `TaskSidebar` 展示 `roleProfile/workspaceMode/branchId` 徽章；成员面板新增 Harness/模型/思考强度切换条（调用 `mesh.member.update`，`working` 时禁用并提示「成员工作中，请等待当前轮次结束后再切换配置」）；公共板顶部基于纯函数 `hasActiveHopFuseAlert(messages)` 展示熔断横幅与「继续 +8 跳」按钮（调用 `mesh.router.extend`，恢复中禁用）。`App.tsx` 接线 `handleMeshUpdateMember` 与 `handleMeshExtendRouter`。

### 测试与决策

- 新增 `packages/agent-mesh/test/flexibility-m5.test.ts` 6 例：角色档案与能力解耦（`@profiler-a`/`@tiling-guru`、`isIsolatedWorkerAgent` 新旧签名、历史成员兜底、profiler Playbook）与 `workspaceWrite → permissionMode`；标准模式 `op_branch_promote`（排除目录/排序/越界拒绝/系统板消息）；黑盒模式反作弊与隔离边界拒绝；`team_switch_model`/`updateMemberConfig`（working 冲突、自我提权/无 `canSpawn` 拒绝、Harness 清 session、角色切换重算并保留 deniedGlobs）；`extendHops`（熔断解除、恢复事件、未读成员立即唤醒）；实时状态 prompt 注入与实时数据验证。
- 扩展 `apps/daemon/test/mesh-rpc.test.ts`（默认 `coder-1` 隔离 worktree/branch 与权限；`mesh.member.spawn` 显式 `roleProfile/workspaceMode`；`mesh.member.update`/`/team-api switch_model`/CLI `switch-model`/冲突 `CONFLICT`/禁止自我提权与跨成员越权；`mesh.router.extend` 解除暂停并唤醒未读成员）、`apps/desktop/test/mesh-workbench.test.ts`（新增 1 例覆盖 `hasActiveHopFuseAlert` 全部清除/保持分支）、`apps/desktop/test/tier2-ui.test.ts`（新增 M5 弹窗/workbench/App/RPC/daemon schema/CSS 源码接线断言）。
- 决策记录：① coordinator/verifier（以及 spec/profiler）默认 `workspaceWrite:false`，唤醒 `permissionMode` 由 M4 的固定 `workspace_write` 调整为 `read_only`，同步更新 `packages/agent-mesh/test/agent-mesh.test.ts` 中 coordinator 断言；② 因 `op_branch_promote` 要求 `(canInitWorkspace || canBuildVerify) && workspaceWrite !== false`，coordinator 的 MCP `tools/list` 仅新增 `team_switch_model` 而不含 `op_branch_promote`（由具备隔离工作区写权限的 coder/worker 调用）；③ 历史未知 worker 无 `roleProfile` 时保持 `blackbox`/`workspaceWrite:true`/`isolated` 兜底以免破坏旧任务；④ `updateMemberConfig` 对 working 冲突与权限拒绝同步抛出，RPC 层映射为 JSON-RPC 错误并在 `data` 保留 `kind:'mesh', meshCode`；⑤ 为保持既有 M3 UI 断言，`App.tsx` 保留 `import { MeshWorkbench } from './components/MeshWorkbench';` 单行导入，类型导入独立一行。

### 已知缺口 / 下一步（M5 后）

- 真实 harness（claude-code/qoder/workbuddy）与昇腾 A5 真机下的 M5 能力切换、跨分支迁移、黑盒隔离端到端冒烟尚未执行。
- 真实浏览器手工联调新增的角色/隔离选择器、成员配置切换条、熔断恢复横幅与实时状态展示尚未做（当前以纯逻辑/组件源码断言与构建覆盖）。
- 隔离 worktree 生命周期回收与跨项目配额策略仍待定；旧 `workflow` 模式继续保留兼容。

## 本轮（2026-12-16）已完成的具体改动

1. `mock-runner.ts`
   - `parseOptimizationSignals(files, comment)` 支持 `#` 注释标记，Ascend C 仍用 `//`。
   - 新增 `benchmarkPythonMock()`：与 C++ 路径同构的 roofline / samples / `achievedRung`，但
     `timing.protocolVersion = 'python-callable-1'`、`method = 'mock_host_sync'`，证据带
     `backendId / invocationAdapter / artifactKind / runtimeFingerprint / sourceSha256 / measurementMethod`。
   - 新增 `mockBaselineBenchmarks()`：`recorded` → `confirmed:false`+`evidenceKind:'recorded'`；
     可运行基线 → 由 `revisionId` 派生确定性延迟、`confirmed:true`+`evidenceKind:'paired'`，读取 `baselineAccuracyCache`。
   - `benchmarkAndProfile()`（C++ 路径）与 `runCleanBuildVerification()` 现在透传 `competitorBaselines` /
     `baselineAccuracyCache`，并把 `contract` 传给内部 `build()`，使 python 契约走 `buildPythonMock`。
   - 修正 `buildPythonSealedBundleFromDir` 的导入来源（`python-baseline-harness.js`）。
2. 测试断言修复
   - `packages/ascend-toolchain/test/real-cann-and-http-mcp.test.ts`：A5 脚手架改为 `--npu-soc=Ascend950DT_9582`。
   - `packages/contracts/test/contracts.test.ts`：`VerificationStatusSchema.options` 加入 `not_applicable`。
   - `packages/stage2-strategies/test/{stage2-strategies,forge-ascend}.test.ts`：profile opts 含 `timeoutMs: 600_000`。
   - `packages/workspace-manager/test/workspace-manager.test.ts`：`TaskConfig` 回读带默认值 `kernelLanguage: 'ascendc'`。
3. `apps/daemon/src/rpc-protocol.ts`
   - 全量类型检查报 `TS7056`（`RPC_METHOD_SCHEMAS` 推断类型过大，契约新增字段累积触发）。
   - 改为显式 `export interface RpcMethodSchemaMap { 'method': { params: typeof XSchema; result: typeof YSchema } }`
     并用它标注该常量（46 个方法，`typeof` 引用可压缩 `.d.ts` 序列化长度），`desktop` 仍从 `@multiops/daemon` 取类型。
4. 阻塞点 ①：Stage 1 冻结写 1.1 + 执行计划
   - `packages/stage1-design/src/design-runner.ts`：`ConfirmAndFreezeInput` 新增 `kernelLanguage` /
     `kernelLanguageOptions`；`confirmAndFreeze` 先 `resolveKernelLanguage()` + `validateKernelLanguageOptions()`，
     再用 `buildExecutionPlanFromDescriptor(descriptor, operatorName)` 生成计划，冻结契约写
     `schemaVersion: '1.1'` + `executionPlan`。未知语言在写目录前抛错；模型草稿仍是 `z.literal('1.0')`，
     即**语言/计划只能由任务配置决定，模型无法改写**。默认 `DEFAULT_KERNEL_LANGUAGE = 'ascendc'`。
   - `packages/workflow-engine/src/orchestrator.ts:confirmAndFreezeSpec`：读取 `taskMeta.config` 并透传
     `kernelLanguage` / `kernelLanguageOptions`。
5. 阻塞点 ②：Stage 3 计划感知证据门（`packages/stage3-verify/src/verify-runner.ts`）
   - `evaluateVerificationEvidence` 新增 `plan` 参数（调用点传 `frozenContract.executionPlan`），
     `python-callable` 计划下：跳过 `.so` 候选/零字节/artifactSha/ABI 版本检查，改为逐阶段校验
     `invocationAdapter==='python-callable'`、`artifactKind==='python-source'`、
     `backendId===plan.language.id`、`runtimeFingerprint` 非空且跨阶段一致，出现 `abiVersion` 直接拒绝；
     source-set 指纹改用 `computePythonSourceSha256`（只哈希 `op_kernel/**/*.py`，与 runner 侧一致，
     否则会因 `op_kernel` 里的非 .py 文件误判）。
   - sanitizer：仅当计划 `sanitizer.mode==='unavailable'` 且证据 `status==='not_applicable'` +
     `applicability==='unavailable'` + 无 toolFailure 时才豁免退出码/完成摘要/用例覆盖检查（仍要求写明原因）；
     计划要求 sanitizer 时 `not_applicable` 一律拒绝。1.0 无计划契约行为完全不变。
6. 阻塞点 ③：daemon 运行时配置
   - `apps/daemon/src/config.ts`：新增 `LanguageRuntimeConfigSchema`（`envScript/pythonBin/env/extraPythonPath/workerIsolationCommand`），
     `SshCannOptionsSchema.languageRuntimes: Record<profileId, ...>`，`createToolchainPortFromConfig` 原样透传给
     `SshRemoteCannToolchainRunner`（runner 侧按 `runtimeProfileId` → 语言 id 查表）。
   - `apps/daemon/src/cli.ts`：`serve` / `benchmark` 新增可重复参数
     `--language-runtime id=pythonBin`、`--language-runtime-env id=script`、`--language-runtime-path id=dir`
     （解析入口 `collectLanguageRuntimes`，非法条目直接报错），并写进 usage。
7. 任务创建链路的语言入口（原「下一步 5」的一半）
   - `apps/daemon/src/rpc-protocol.ts`：`TaskCreateParamsSchema` 新增 `kernelLanguage` /
     `kernelLanguageOptions` / `competitorBaselines`；新增 `KernelLanguageInfoSchema`，
     `SystemInfoResultSchema.kernelLanguages`（默认 `[]`，老客户端不受影响）。
   - `apps/daemon/src/server.ts`：`TASK_CREATE` 先用注册表校验语言与选项（未知语言 → `INVALID_PARAMS`），
     再把三者写入 `taskMeta.config`；`SYSTEM_INFO` 返回描述子摘要（`isDefault` 指向 `ascendc`）。
   - 桌面端 `CreateTaskModal` 仍**没有**语言选择器与竞品录入行：当前只能用 RPC/脚本创建 tilelang 任务。

## 2026-12-17 修复：task.interrupt 45s 超时 + 原始需求不可见

1. **`task.interrupt` 超时根因**：`task-attn_prologue-e79328` 的事件日志显示，`06:37:21.420 error.recorded` 之后直到 `06:38:12.380` 才写入 `state.transitioned (S4_INTERRUPTED)`，中间约 51 秒是 daemon `createCoordinatedWorkspaceManager` 在 `appendEvent` 代理里**同步等待** `coordinatorReporter.handleLifecycleTransition()` 调 Claude 生成 anomaly briefing（且发生在 `state.transitioned` 落盘前，briefing 读到的 checkpoint 还是 S3）。`interruptTask` 又等待 `active.completionPromise` 收尾 → 中断链路总耗时 >45s → 桌面 `RpcClient` 45s 超时。`TASK_STAGE1_RUN/REVISE/FREEZE` 与 `COORDINATOR_REQUEST_BRIEFING` 同样在 RPC 里同步等 briefing / 持有 per-task 事件锁。
2. **修复（`apps/daemon/src/server.ts`）**：`appendEvent` 代理改为先写事件并 publish，再通过 `scheduleMilestoneBriefing()` 在后台 `setImmediate` 生成 milestone briefing（含 `outer_loop.triggered`）；新增 `waitForCheckpointState()`（最多等 3s）让 checkpoint 反映新状态后再生成，保证 briefing 快照与 `state.transitioned` 一致。stage1 run/revise/freeze 的自动 briefing 改为 fire-and-forget；`COORDINATOR_REQUEST_BRIEFING`（用户主动提问）仍同步返回，但不再占用事件序列化锁。事件 seq 仍由 workspace-manager 自带 per-task event lock 保证单调。
3. **原始需求不可见**：commit d71067e 把 `requirementPrompt` 输入框移到 Stage 1 初始表单（仅 `!draft && state==='S1_SPEC_DESIGNING'` 时渲染），有 draft / 冻结后全界面不再展示原始输入。`Stage1SpecPanel.tsx` 新增只读「原始需求」区块（显示 `task.meta.requirementPrompt`）。
4. **测试调整**：因 briefing 改为异步，`apps/daemon/test/daemon.test.ts` 的 briefing 断言改为 `waitForBriefings()` 轮询等待；新增 `apps/daemon/test/coordinator-briefing-async.test.ts` 2 例（slow briefing 下 `task.interrupt` / `task.stage1.run` 快速返回且 briefing 最终落盘）；`apps/desktop/test/tier2-ui.test.ts` 增加 `原始需求` 断言。

## 2026-12-17 16:36 改造：删除启动/暂停/冻结按钮，全部改为 Agent 对话驱动 + Esc 暂停

1. **桌面端按钮全部删除**：
   - `Stage1SpecPanel.tsx` 移除运行 Stage 1、重新生成、冻结规格、修订意见表单及「输入算子需求」textarea，仅保留状态条提示、原始需求、公式与参数范围展示；规格有无改为由 Agent 对话控制。
   - `Stage2WorkbenchPanel.tsx` 移除启动/继续、暂停、断点恢复、Steer 表单与对应 props，只保留状态条提示（例如「在下方对话中发送「开始」启动演进流程」「按 Esc 停止当前运行」）。
   - `StageAgentChat.tsx` 移除停止按钮（不再渲染 `Square` 图标/「停止」文案），输入框在运行中提示「（Esc 停止）」；Enter/发送仍遵循原逻辑。
2. **对话驱动控制**：
   - 无 session 时（Stage 1 首次设计、Stage 2 首次启动/恢复、总控/Stage 3 提问）由 `App.tsx` 新增的 `StageAgentChatFallbackSubmit`（`handleStage1ChatSubmit` / `handleStage2ChatSubmit` / `handleRequestCoordinatorBriefing`）直接触发对应 RPC，并在本地 `fallbackLog` 中回显用户消息与 Agent 回复；Stage 1 未开始也可直接粘贴需求开始设计。
   - 有 idle session 时由 daemon `tryHandleIdleSessionControl` 在 `session.sendMessage` 中拦截并执行控制指令（返回 `mode: 'control_command'`，写入 transcript 的 `assistant_text.meta.controlCommand`）：Stage 1 需求/修订/重新生成/`冻结规格`，冻结后或 Stage 2 的 `开始`/`继续`/调整指令（透传 `engine.steerActiveStage2`），S4_INTERRUPTED 的恢复。消息是否属于控制指令用正则启发式（`matchesFreezeIntent` / `matchesRegenerateIntent` / `matchesStartIntent` / `isPureStartCommand` / `looksLikeQuestion`）判定，疑问句留给 harness 回答。
3. **Esc 停止 = 真暂停**：
   - `StageAgentChat.tsx` 用全局 `keydown` 监听 Escape（仅在 `isRunning && activeSession` 且未被 UI 层 `defaultPrevented` 时触发 `onAbortSession`）；`CodeWorkbenchOverlay.tsx` 与 `TopBar.tsx` 消费 Escape 关闭浮层时调用 `e.preventDefault()`，避免误停 Agent。
   - daemon `SESSION_ABORT` 现在除 abort 当前 handle 外，若 session 角色为 `stage1_design` / `stage2_leader` / `stage2_subagent` 且 `engine.isTaskActive(taskId)`（`DurableWorkflowEngine` 新增公开方法 `isTaskActive`），并行调用 `engine.interruptTask(taskId, reason)`，把工作流真正持久化为 `S4_INTERRUPTED`；后台 `runStage1` 被中断同样落 S4。之后在对话发送「继续」会调用 `recoverInterruptedTask`，S1 无 draft 且已有 `requirementPrompt` 时自动重启 Stage 1 设计，Stage 2 可执行状态则重新挂后台演进。
4. **测试与断言调整**：
   - 新增 `apps/daemon/test/session-chat-control.test.ts` 2 例：① Stage 1 idle session 发送修订意见（control_command + 草案变化）再发送「冻结规格」到 `S2_SPEC_FROZEN` 并校验 transcript 控制命令记录；② demo 模式下 Stage 2 运行中 `session.abort`（模拟 Esc）→ `S4_INTERRUPTED` 且 `isActive=false` → 同 session 发送「继续」恢复并重新运行。
   - `tier2-ui.test.ts` 重写 Stage 1/Stage 2 按钮删除断言：新增「原始需求」「在下方对话框直接输入算子需求」「在下方对话中发送「开始」启动演进流程」、`pickDirectory`/`handleStage1ChatSubmit`/`handleStage2ChatSubmit`/`fallbackSubmit={chatFallbackSubmit}` 断言，移除过时的「输入算子需求与数学规格」和「断点恢复」子串断言（新提示文案「从断点恢复演进」会误命中，按钮/处理函数已由其他断言覆盖）；新增 Esc 消费层 `preventDefault` 断言。
5. **验证**：`npm run typecheck` ✅；定向测试 28 例 ✅（tier2-ui 22、session-chat-control 2、coordinator-briefing-async 2、agent-comms 2）；`daemon.test.ts` 16 例 ✅；`npm -w @multiops/desktop run build` ✅（产物 `assets/index-Tpv_P5Gv.js`）；全量 `npx vitest run` ✅ **59 files / 525 tests 全部通过**。

## 2026-12-17 17:48 改造：移除宿主预算停止，保留 Token 消耗遥测

用户决策：**「可以展示消耗了多少 token，但不能因为控制了预算而停止工作。」** 宿主侧预算上限全部降级为被动遥测，不再中断任务；旧契约/枚举为冻结 1.0 兼容保留。

1. **宿主预算不再强制停止**：
   - `packages/ascend-toolchain/src/budget.ts`：`BudgetTracker` 改为被动计数（`consumeEval` 只做参数校验并累加，`hasEvalBudget` / `hasBranchBudget` 恒为 true，`signal` / `wallClockSignal` 不再 abort，`getSnapshot` 保留旧结构并固定 `exhausted: false`、无 `exhaustedReason`；旧 `BudgetExhaustedError` 类仅导出保留，不再由 tracker 抛出）。
   - `packages/ascend-toolchain/src/metered-toolchain.ts`、`mcp-relay.ts`：移除本地评测配额拒绝与构建墙钟超时抛错；保留 `localEvalsUsed` / `localReserved` 审计与旧错误码映射（`LOCAL_QUOTA_EXCEEDED` / `GLOBAL_BUDGET_EXHAUSTED` / `QUOTA_EXCEEDED`），`getQuotaStatus` 剩余额度按 0 截断。
   - `packages/workflow-engine/src/orchestrator.ts`：宿主不再转入 `S8_BUDGET_STOP`；`budget_exhausted` 策略结果若已有最佳候选则交给 `S6_VERIFYING` 验证交付，否则落 `S4_INTERRUPTED`；`handleRejectedRework` 始终重新派发 `S3_SELF_ITERATING`，不受预算门控；`host-context-factory.ts` 直接使用 `deps.abortSignal` 或永不中止的新 signal。
   - `packages/stage2-strategies/src/**`（leader-subagent / forge-ascend / multi-fidelity / host-helpers）与 `stage2-spi`：移除宿主预算门控；`maxBranchesK`、`maxTotalRounds` 仅作为策略/Agent 自身收敛与分支上限；`forge-ascend` 内层残留的 `budget_before_verify` / `budget_before_profile` 分支因 multi-fidelity 不再产生该阶段而不可达，类型仅为兼容保留。`budget_optimal` 交付文案为自动优化。
   - `packages/workflow-engine/src/campaign-runner.ts`：移除 `spentEvals` / `spentWallClock` 预算停止，按 `campaignBudget.maxGenerations` 跑完每一代（缺封印/基准时仅按 `paired_benchmark_unavailable` 停）。
2. **Token 消耗展示（新增）**：
   - `packages/agent-harness` / demo harness 已有 `usage.updated` 事件 → transcript `kind:'usage'`（`meta.inputTokens/outputTokens/cachedTokens`）。
   - `apps/daemon/src/session-store.ts` 新增 `aggregateTaskTokenUsage(taskId)`：汇总 `tasks/<taskId>/sessions/*.jsonl` 所有 usage 记录（非法 JSONL 文件跳过，忽略缺省/非数值），`totalTokens = inputTokens + outputTokens`，cached 单独统计。
   - `apps/daemon/src/rpc-protocol.ts` 新增 `TokenUsageSchema`，`TASK_GET` 返回 `tokenUsage`；`apps/daemon/src/server.ts` 在 `TASK_CREATE` 仍兼容旧客户端 `budgetLimit.maxBranchesK` → 映射为 `strategyOptions.maxBranchesK`（仅在未显式提供时），不覆盖其他预算字段；daemon 默认预算仅存元数据。
   - 桌面端：`formatters.ts` 新增 `formatTokenCount`（`—` / `950` / `1.5k` / `2.34M`）；`TopBar.tsx` 显示总 token（title 含 input/output/cached 明细）；`CoordinatorPanel.tsx` 新增「Token 消耗」区块（total/input/output/cached）；`App.tsx` 在 `SESSION_STREAM` 收到选中任务的 `entry.kind === 'usage'` 时按增量实时更新 token 数字；`TASK_GET` 返回聚合真值。
3. **任务创建表单**：
   - `CreateTaskModal.tsx` 移除评测次数上限 / 超时(s) 等预算输入，区块改名「策略配置」，交付模式选项显示「自动优化（默认）」（保留底层值 `budget_optimal`），「专家与消融开关」保留 `K_max`（`maxBranchesK` 默认 4）。
   - `task-create-payload.ts` 移除 `maxEvals` / `maxWallClockSec` / `budgetLimit`，仅传 `strategyOptions.maxBranchesK`；`task-form-defaults.ts` 删除预算表单 helper（`BudgetFormValues` / `BudgetDefaults` / `budgetFromDefaults`）与旧 `applyLateSystemInfo`，保留角色与 stage-skill 合并。
4. **里程碑简报竞态修复**：
   - `apps/daemon/src/server.ts`：`scheduleMilestoneBriefing` 改为等待 checkpoint `lastSeq >= 触发事件 seq`（`waitForCheckpointSeq`，最多 3s），替代原先轮询瞬态 `state === S5_REJECTED_REWORK`；因为返工现在会立刻把 S5 转回 S3，精确状态轮询会超时漏掉 anomaly briefing。修复后 `daemon.test.ts` 的 anomaly briefing 用例稳定通过。
5. **有意调整的测试断言（决策记录）**：
   - `packages/ascend-toolchain/test/{ascend-toolchain,budget-admission,real-cann-and-http-mcp}.test.ts`：超出 `maxEvals` 不再抛 `BudgetExhaustedError` / 不 abort signal，后续 `ascend_verify` 仍成功，快照 `exhausted:false`；本地 MCP 配额计费审计仍验证。
   - `packages/workflow-engine/test/workflow-engine.test.ts`：两处预算阻塞测试改为「超过 advisory maxEvals 仍完成返工/重新派发并最终 `S7_DELIVERED`，不产生 `budget_stop_summary.json`，状态不经过 `S8_BUDGET_STOP`」；`campaign-runner.test.ts` 超预算用例改为三代会全部运行且 `stopReason=max_generations_reached`。
   - `apps/desktop/test/task-form-defaults.test.ts` 重写为仅测角色合并/技能刷新（预设变更时 reasoningEffort 清空）；`tier2-ui.test.ts` 断言预算控件消失、Token 展示存在、`buildTaskCreateParams` 不含 `budgetLimit` 且 `strategyOptions.maxBranchesK=4`。
   - `apps/daemon/test/native-transcript.test.ts` 新增 1 例验证跨 session usage 聚合、忽略非 usage 条目/损坏 JSONL/其他任务、缺目录返回全 0。
6. **保留的遗留契约**：`S8_BUDGET_STOP` 状态与转移、`budget_exhausted` / `budget_reached` 结果字面量、`budget_before_verify` / `budget_before_profile` 类型、`BudgetStopSummary`、`QUOTA_EXCEEDED` 等错误码映射、旧任务 `budget_stop_summary.json` 读取展示均保留以兼容冻结 1.0 契约与历史任务，仅不再由新运行触发。

## 验证记录

- 2026-12-22 12:15 — **MultiOps Agent Mesh Phase M5 全量验证通过**：
  - 定向：`npx vitest run packages/agent-mesh/test/flexibility-m5.test.ts packages/agent-mesh/test/agent-mesh.test.ts apps/daemon/test/mesh-rpc.test.ts apps/desktop/test/mesh-workbench.test.ts apps/desktop/test/tier2-ui.test.ts --maxWorkers=2` ✅ **5 files / 72 tests 全部通过**（flexibility-m5 6、agent-mesh 6、mesh-rpc 10、mesh-workbench 20、tier2-ui 30）；首跑暴露的 6 处均为测试期望/兼容细节（App 单行导入保持、coordinator 工具表仅新增 `team_switch_model`、Modal 选项断言、CLI 输出捕获作用域、历史未知 worker 需推断 `isolated`、`updateMemberConfig` 同步抛错断言），修正后重跑全绿。
  - `npm run typecheck` ✅（`tsc -b` + desktop main/renderer 零报错）；`npm run build` ✅（`tsc -b` + desktop main + vite renderer，`assets/index-CFvW2YKX.js` 496.25 kB、`assets/index-CDKbNpnb.css` 77.24 kB，2220 modules）。
  - `npm test` ✅ **74 files / 737 tests 全部通过**（212.16s，零失败/零超时；较 M4 73 files / 727 tests 净增 +1 file / +10 tests，含新增 `flexibility-m5.test.ts` 6 例、daemon mesh-rpc +2 例、desktop mesh-workbench +1 例、tier2-ui +1 例）。
  - `npm run restart:daemon` ✅：`oldPid: 3144 → newPid: 16436`，继承 args `["apps/daemon/dist/cli.js","serve","--port","4210"]`；`GET /health` ✅ `ok:true, status:"ready", toolchainMode:"ssh-cann"`（直连二次复核一致）；`GET /` 返回 `assets/index-CFvW2YKX.js`（与最新构建一致）；日志写入系统临时目录 `multiops-daemon-4210.log`（不落工作区）。
  - `git diff --check` ✅（仅既有 LF/CRLF 提示，无空白错误）；敏感信息扫描（工作区改动与新增文件）✅ 零命中（无工号、内网 IP、本机绝对路径）。
  - 环境：Node v26（`node:sqlite` 打印 `ExperimentalWarning`）；真实 harness/A5 与真实浏览器手工联调仍待安排。

- 2026-12-22 11:42 — **MultiOps Agent Mesh Phase M4 全量验证通过**：
  - 定向：`npx vitest run packages/agent-mesh/test/self-iteration-m4.test.ts` ✅ **12/12**（全量中 15.39s：verify failure ragHints/anti_pattern 幂等、profile hints/refactor 写回与 deliver 幂等、手动 `op_rag_record` 与禁用开关、leaderboard/annotate/stagnation/seal、standard/blackbox candidate diff、multi-fidelity、router progress reset/fuse、playbook、daemon hw reviewer/probe、CorrectnessMonitor Info/Alarm）；`packages/rag-engine/test/tilelang-rag.test.ts` ✅ **3/3**（全量中 0.39s）。
  - `npm run typecheck` ✅（`tsc -b` + desktop main/renderer 零报错）；`npm run build` ✅（`tsc -b` + desktop main + vite renderer，`assets/index-BPjOE9-K.js` 486.54 kB、`assets/index-fkKI_8HZ.css` 75.72 kB）。
  - `npm test` 首次 4 worker 并行：73 files / 727 tests 中 725 通过、2 例 `apps/daemon/test/daemon.test.ts` 20s WS 通知超时（anomaly_alert 与 `task.fs/stage2.fileDiff`，同文件相邻用例耗时亦逼近 20s）；单跑 `npx vitest run apps/daemon/test/daemon.test.ts` ✅ **17/17**（84.20s）；随后 `npm test -- --maxWorkers=3` ✅ **73 files / 727 tests 全部通过**（288.13s，零失败/零超时；较 M3 70 files / 700 tests +3 files / +27 tests，含重启脚本 11 例、M4 新增 15 例、desktop mesh-workbench +1 例）。
  - `npm run restart:daemon` ✅：`oldPid: 46996 → newPid: 3144`，继承 args `["apps/daemon/dist/cli.js","serve","--port","4210"]`；`GET /health` ✅ `ok:true, status:"ready", toolchainMode:"ssh-cann"`；`GET /` 返回 `assets/index-BPjOE9-K.js` 与 `assets/index-fkKI_8HZ.css`，新 JS 资源 HTTP 200（与最新构建一致）；日志写入系统临时目录 `multiops-daemon-4210.log`（不落工作区）。
  - `git diff --check` ✅（仅既有 LF/CRLF 提示，无空白错误）；敏感信息扫描（diff、新增文件与本文档）✅ 零命中（无工号、内网 IP、本机绝对路径）。

- 2026-12-22 10:26 — **本地 Daemon 自动重启脚本落地 + 4210 实测重启成功**：
  - 定向：`npx vitest run apps/daemon/test/restart-daemon.test.ts apps/daemon/test/mesh-rpc.test.ts` ✅ **2 files / 19 tests**（新增 `restart-daemon.test.ts` 11 例：Windows/POSIX 命令行识别与引号/空格路径、demo/ssh-cann 参数原样继承、vite/其他 node 进程拒绝、`--port` 补齐/保留/改写、根页面 `assets/index-*.js` 提取；`mesh-rpc.test.ts` 8/8 回归通过）。
  - `npm run build` ✅（`index-_9D38fgM.js` 482.68 kB、`index-aFv3xlvx.css` 73.03 kB）；`npm run typecheck` ✅。
  - `npm run restart:daemon` ✅：`oldPid: 8888` → `newPid: 46996`，继承 args `["apps/daemon/dist/cli.js","serve","--port","4210"]`；`GET /health` ✅ `ok:true, status:"ready", toolchainMode:"ssh-cann"`（保持不变）；`GET /` 返回 `./assets/index-_9D38fgM.js` 且资源 200（content-length 482683 字节，与构建产物一致）。
  - RPC 验证：`system.info` ✅ `kernelLanguages = [ascendc, tilelang]`、`collaboration = {v2:true, mode:"v2", sqlite:true, legacyImport:true, artifacts:true, execution:"v2"}`；`task.list` ✅ 7 个任务全部带 `executionMode` 字段（既有任务为 `workflow`，`meshTemplate:"standard-operator"`）；`mesh.snapshot` 探针返回 `-32001 NOT_FOUND (data.kind:"mesh")`，证明 Agent Mesh M1–M3 RPC 已在新进程注册可用。
  - `git diff --check` ✅；敏感信息扫描（新增/修改文件 + 本文档）✅ 零命中。
- 2026-12-21 19:14 — **MultiOps Agent Mesh Phase M3 全量验证通过**：
  - 定向：`mesh-workbench.test.ts` ✅ **18/18**（事件折叠、视图过滤、消息载荷、待办人机问答、执行流分组）；`tier2-ui.test.ts` ✅ **29/29**（新建弹窗 Mesh/模板/语言开关、Orca 三栏组件与 RPC 接线断言）；`task-form-defaults.test.ts` ✅ **8/8**；`mesh-rpc.test.ts` ✅ **8/8**（4 files / 63 tests 全绿）。
  - `npm run typecheck` ✅（`tsc -b` + desktop main/renderer 零报错）；`npm run build` ✅（`tsc -b` + desktop main + vite renderer，`index-_9D38fgM.js` 482.68 kB、`index-aFv3xlvx.css` 73.03 kB）。
  - `npm test` ✅ **70 files / 700 tests 全部通过**（226.17s，较 M2 69 files / 679 tests 净增 +1 file / +21 tests，零失败、零超时）。
  - `git diff --check` ✅ 无空白错误；敏感信息扫描（变更/新增文件 + 文档）✅ 零命中。
  - 环境：Node v26（`node:sqlite` 打印 `ExperimentalWarning`）；待重启本地 daemon 后进行真实浏览器手工体验与真实 harness/A5 端到端冒烟。
- 2026-12-21 18:43 — **MultiOps Agent Mesh Phase M2 全量验证通过**：
  - 定向：`operator-gates.test.ts` ✅ **6/6**（权威闭环/v2 交付门禁、黑盒隔离与反作弊/封存、TileLang、流事件、静默回合兜底、RAG/硬件知识库）；`mesh-rpc.test.ts` ✅ **8/8**（含模板/模型继承与 `/team-api` 门禁工具链路）；`workspace-manager.test.ts` ✅ **10/10**。
  - `npm run build` ✅（`tsc -b` + desktop main + vite renderer，`index-bp4agDqa.js` 442.64 kB、`index-B6xp9XzA.css` 57.16 kB，2217 modules）；`npm run typecheck` ✅（`tsc -b` + desktop main/renderer）。
  - `npm test`：首跑 69 files / 679 tests 中 678 通过、1 失败（`workspace-manager.test.ts` 严格 `toEqual` 未含 `TaskConfigSchema.meshTemplate` 新默认值 `'standard-operator'`）；在 `createSampleTaskMeta` 补显式 `meshTemplate` 后该文件 ✅ 10/10，全量重跑 ✅ **69 files / 679 tests 全部通过**（231.31s，新增 `operator-gates.test.ts` 6 例 + `mesh-rpc.test.ts` +2 例）。
  - `git diff --check` ✅ 无空白错误；敏感信息扫描（变更/新增文件 + 文档）✅ 零命中（无工号、内网 IP、本机绝对路径；仅保留既有的环回地址帮助文本 `http://127.0.0.1:4210`）。
  - 环境：Node v26（`node:sqlite` 打印 `ExperimentalWarning`）；真实 Electron / 真实 harness 冒烟未做。
- 2026-12-21 18:03 — **MultiOps Agent Mesh Phase M1 全量验证通过**：
  - 定向：`mesh-store.test.ts` ✅ **8/8**；`agent-mesh.test.ts` ✅ **6/6**；`mesh-rpc.test.ts` ✅ **6/6**。
  - `npm run build` ✅（`tsc -b` + desktop main + vite renderer，`assets/index-bp4agDqa.js` 442.64 kB、`index-B6xp9XzA.css` 57.16 kB，2217 modules）。
  - `npm run typecheck` ✅（`tsc -b` + desktop main/renderer）。
  - `npm test`：首跑 68 files / 671 tests 中 670 通过、1 失败（`workspace-manager.test.ts` 因 `executionMode` 默认值规范化导致 `toEqual` 差一字段）；补测试数据 `executionMode:'workflow'` 后该文件 ✅ 10/10，全量重跑 ✅ **68 files / 671 tests 全部通过**（新增 3 files / +20 tests）。
  - 环境：Node v26（`node:sqlite` 打印 `ExperimentalWarning`）；真实 Electron/harness 冒烟未做。
- 2026-12-21 17:54 — **MultiOps Agent Mesh Phase M1 定向测试通过（全量验证待跑）**：
  - `npx vitest run packages/workspace-manager/test/mesh-store.test.ts` ✅ **8/8**。
  - `npx vitest run packages/agent-mesh/test/agent-mesh.test.ts` ✅ **6/6**。
  - `npx vitest run apps/daemon/test/mesh-rpc.test.ts` ✅ **6/6**。
  - 环境：Node v26（`node:sqlite` 打印 `ExperimentalWarning`）；改动基于 `caa1434`，尚未提交。
- 2026-12-21 15:47 — **Stage 2 协作 v2 阶段 3 后段（控制面 RPC/事件投影 + Desktop Inbox 操作入口）验证通过**：
  - `npx vitest run apps/daemon/test/collaboration-rpc.test.ts` ✅ **7/7**（新增端到端控制面用例覆盖 interactions/answerQuestion/resolveGate/postSteering + CAS/重放/事件补齐，旧 daemon 回退用例扩展四个新 RPC `-32003`）。
  - `npx vitest run packages/workflow-engine/test/collaboration-v2-interactions.test.ts` ✅ **10/10**（含 `postSteering` 重放 `targetRole` 推导修复后回归）。
  - `npx vitest run apps/desktop/test/collaboration-inbox.test.ts apps/desktop/test/tier2-ui.test.ts` ✅ **2 files / 42 tests**（collaboration-inbox 16、tier2-ui 26）。
  - `npm run typecheck` ✅（`tsc -b` + desktop main/renderer）；`npm run build` ✅（desktop main 编译 + vite renderer `dist/renderer/assets/index-CE3mHOCN.js` 439.33 kB、`index-C8FvSbyf.css` 57.06 kB，2217 modules）。
  - `npm test` ⚠️ **65 files / 646 tests**：643 通过、3 例超时失败（`apps/daemon/test/daemon.test.ts` 的 batch benchmark 60s 超时与 anomaly_alert WS 20s 超时、`packages/stage3-verify/test/stage3-verify.test.ts` 的 RAG static specs 30s 超时），均为 4 worker 并行负载下的超时且不在本轮改动路径；单独重跑 `npx vitest run apps/daemon/test/daemon.test.ts packages/stage3-verify/test/stage3-verify.test.ts` ✅ **2 files / 27 tests**（daemon 17 含 benchmark 43.5s、anomaly_alert 10.4s；stage3-verify 10），判定为并行负载偶发而非回归；本轮相关测试全部通过。
  - 环境：Node v26（`node:sqlite` 可用并打印 `ExperimentalWarning`）；真实 Electron 运行时 `node:sqlite` 冒烟仍未做；live `assistanceResolved:true` 路径未做 RPC 端到端用例；本轮改动**未 commit**。

- 2026-12-18 20:51 — **Stage 2 协作 v2 阶段 3（park/answer/resume/gate/steering 执行链）验证通过**：
  - `npx vitest run packages/stage2-strategies/test/stage2-strategies.test.ts -t "Stage 3 durable" --no-file-parallelism` ✅ **9 passed / 34 skipped**（此前 `closes the parked dispatch when the Leader aborts it` 因无界 park→abort→重派循环整轮不归还，现已 1ms 通过）。
  - `npx vitest run packages/stage2-strategies --no-file-parallelism` ✅ **4 files / 68 tests**（`stage2-strategies` 43、`forge-ascend` 16/4/5）。
  - `npx vitest run packages/workflow-engine --no-file-parallelism` ✅ **8 files / 64 tests**（含真 SQLite 的 `collaboration-v2-adapter` 12 例与 `collaboration-v2-interactions` 阶段 3 用例）。
  - `npm test` ✅ **65 files / 639 tests**（较 17:29 记录 620 → 639，+19，无回归）；`npm run typecheck` ✅（`tsc -b` + desktop main/renderer）；`npm run build` ✅（renderer `assets/index-DbZ59IBg.js`）。
  - 环境：本 shell 为 Node v26（`node:sqlite` 可用并打印 `ExperimentalWarning`）；真实 Electron 运行时 `node:sqlite` 仍未实测；本轮改动**未 commit**。

- 2026-12-18 17:59 — **发现并修掉另一处阶段 2 全量偶发失败（与上面 daemon 问题无关）**：跑最终全量 `npm test` 时 `packages/workflow-engine/test/workflow-engine.test.ts > runs the Stage 2 Leader/Student loop on the durable collaboration v2 mailbox` 连续两次红（第 1930 行 `expect(studentPrompt).toContain('V2-MAILBOX-DISPATCH')`），单跑该文件 4 次里也红 2 次，即约 50% 概率，不是 16:51 交付后「运气好通过」。探针取证（临时日志，已删）显示该用例首波 `parallelBranches: 2` 会启动两个 Student，**只有 Leader 本轮实际寻址的那个分支拿到原文 `messageToSubagent`，兄弟分支拿到策略合成的兜底简报**（`leader-subagent/strategy.ts:237` `brief.leaderMessage ?? objective + rationale`），而两个 Student 谁先入 `envelopes[]` 取决于调度顺序 → `envelopes[0]` 断言本身是顺序假设。处理：仅改测试断言为「任一 Student 提示词含 `V2-MAILBOX-DISPATCH`」+ 保留 `envelopes[0]` 的 `## Mailbox Identity (durable dispatch)` 断言，**未改任何阶段 2 产品语义**。待督察判定：并行波次里 Leader 原文只投给一个分支是否符合设计（若应广播给全波次，则是阶段 2 派发缺陷，需要产品修复与对应用例）。验证：该文件 ✅ **20/20 连续 5 次**。

- 2026-12-18 17:29 — **阶段 2 后 `daemon.test.ts` 偶发 `task.list` 无 S7 的根因定位与加固验证通过**：
  - **取证**：临时探针（验证后已删除）在 `WorkflowEventHub.publish` 内同步 `readFileSync` 该任务的 `checkpoint.json`，得到 `[{"to":"S2_SPEC_FROZEN","onDisk":"S1_SPEC_DESIGNING"} ×2]`。原因在写序：`commitStateTransition`（`packages/workflow-engine/src/orchestrator.ts:2389`）先 `emitEvent` 落 `events.jsonl` 并 `eventHub.publish`（且 daemon `createCoordinatedWorkspaceManager` 的 `appendEvent` 代理在 `apps/daemon/src/server.ts:2998` 就已抢先 publish），**之后**才 `saveCheckpoint`；因此订阅者一收到 `state.transitioned` 就去读 `task.list` 时，读到的是「上一次投影写」，窗口正好是一次 `writeJsonAtomic`（open+fsync+rename，Windows 上还要走 EPERM 重试）。并行 `npm test`（`maxWorkers: 4`）+ 杀软把该窗口放大到足以翻转断言，单跑/单文件跑几乎必不触发——即报告中的现象。
  - **判定**：这是**有意的事件日志权威 + checkpoint 投影最终一致**设计（daemon 自身的 `waitForCheckpointSeq` 就是按「checkpoint 落后事件」写的），不存在「已发 S7 但 `task.list` 永久不一致」或阶段 2 执行链逻辑失败；失败点之后的 `task.get`/branches/diff 断言在该次运行里根本没跑到，重跑即全绿，符合「同一时刻磁盘投影尚未刷新」而不是执行链出错。
  - **测试改动**（`apps/daemon/test/daemon.test.ts`）：新增带上限轮询 `waitForTaskState(client, taskId, state, timeoutMs = 5_000)`（复用 `waitForBriefings` 的 50ms 步进轮询风格，非裸 sleep），原 `expect(...some(state==='S7_DELIVERED')).toBe(true)` 改为轮询后 `expect(listed?.state).toBe('S7_DELIVERED')`，超时会输出最后一次列表便于定位。
  - **产品加固**（`apps/daemon/src/server.ts`）：per-task 投影读取拆为 `readTaskSummary()`，对 `EBUSY/EPERM/EACCES/EMFILE/ENFILE` 做最多 3 次带上限退避重试后才跳过（`ENOENT` 仍按「目录不完整/非任务」立即跳过），消除「一次瞬态读失败 → 在役任务从 `task.list` 凭空消失」这类真实瞬态漏报；新增用例 `keeps a task in task.list when a checkpoint read fails transiently` 覆盖一次 transient false（注入单次 `EBUSY` 并断言注入命中且行仍在）。
  - **有意不改的部分**：不把 publish 挪到 `saveCheckpoint` 之后。那要求同时改 daemon 的 `lastPublishedSeqByTask` 单调去重栅栏（`apps/daemon/src/server.ts:652`），否则在 `saveCheckpoint` 的 I/O await 期间并发追加的更高 `seq` 事件会把 transition 通知整条丢弃，UI 反而永久看不到状态变更；风险大于收益。阶段 2/3 协作语义零改动。另：本轮最终验证期间发现一处**与本项无关**的阶段 2 偶发失败（`workflow-engine.test.ts` 的 v2 邮箱闭环用例），见下面 17:59 记录。
  - **结果**：最终工作树 `npx vitest run apps/daemon/test/daemon.test.ts` 连续 3 次 ✅ **17/17**（原 16 例 + 新增 1 例；本轮该命令累计 5 次全绿）；全量 `npm test` ✅ **64 files / 620 tests**；`npm run typecheck` ✅（`tsc -b` + desktop main/renderer）。未 commit。

- 2026-12-18 17:03 — **Stage 2 协作 v2 阶段 2（执行链切换）验证通过**：按要求顺序执行 —
  - `npx vitest run packages/workflow-engine/test/collaboration-v2-adapter.test.ts` ✅ **12/12**（真 `node:sqlite`，含本轮新增的降级栅栏/重启用例；中断前失败的 3 例全绿）。
  - `npx vitest run packages/stage2-strategies/test packages/workflow-engine/test tests/m1-e2e.test.ts` ✅ **12 files / 117 tests**（stage2-strategies 目录 59：`stage2-strategies` 34 含新增 7 例 + `forge-ascend` 16/4/5；workflow-engine 目录 54：`workflow-engine` 20 含新增引擎级 v2 闭环 1 例、`collaboration-v2-adapter` 12、`stage-skills` 12、其余 10；`tests/m1-e2e.test.ts` 4）。
  - `npm test` ✅ **64 files / 619 tests**（较 15:20 记录 +5 files/+86 tests，无回归）；`npm run typecheck` ✅（`tsc -b` + desktop main/renderer）；`npm run build` ✅（main 编译 + renderer `dist/renderer/assets/index-DbZ59IBg.js`，2217 modules）。
  - 环境：本 shell 为 Node v26（`node:sqlite` 可用，打印 `ExperimentalWarning`）。真实 Electron 运行时 `node:sqlite` 仍未实测；未 commit。
- 2026-12-18 15:20 — **Stage 2 协作 v2 阶段 1 后段（daemon RPC/event + Desktop Inbox）定向验证通过**：`npx vitest run apps/daemon/test apps/desktop/test packages/contracts/test packages/workspace-manager/test` ✅ **29 files / 236 tests 全部通过**（本轮协作相关：daemon collaboration 6 + agent-comms 2、desktop collaboration-inbox 10 + tier2-ui 26、contracts collaboration 19、workspace-manager collaboration-store 29；长耗时 demo/benchmark/daemon E2E 无回归）；清理增量 notification 合并中的不可达分支后再次运行 desktop 36 例 ✅；`npm run typecheck` ✅（`tsc -b` + desktop main/renderer）；`npm -w @multiops/desktop run build` ✅（renderer `assets/index-DbZ59IBg.js`，main 编译通过）。当前测试环境为 Node + Vitest；本地 Electron 二进制仍未实测 `node:sqlite`。按任务边界未运行全量 `npm test`，未 commit。
- 2026-12-18 14:57 — **Stage 2 协作 v2 阶段 1（contracts + workspace-manager）定向验证通过**：`npx vitest run packages/contracts/test packages/workspace-manager/test` ✅ **5 files / 90 tests 全部通过**（新增 `packages/contracts/test/collaboration.test.ts` 19 例、`packages/workspace-manager/test/collaboration-store.test.ts` 29 例；原有 contracts 30 / workspace-manager 10 / sealed-store 2 例无回归）；`npm run typecheck` ✅（`tsc -b` + desktop main/renderer）。按任务边界**未运行**全量 `npm test` 与完整 build（留给后续集成阶段）。环境：Node v22.23.5，`node:sqlite` 可用并输出 `ExperimentalWarning`；本地 Electron 二进制缺失，未实测 Electron 运行时 `node:sqlite`。未提交 commit。
- 2026-12-18 11:55 — **Stage 2 Leader/Student 直接通信改造全量验证通过**：`npm test` ✅ **59 files / 533 tests 全部通过**（新增 Stage 2 结构化直连/兜底 2 例、MCP 不支持/签发失败降级 2 例、workflow-engine 真实协作产物与邮箱集成 1 例；修复 MCP 本地中继端点传递后 `tests/m1-e2e.test.ts` 4 例恢复通过）；`npm run typecheck` ✅；`npm run build` ✅（desktop renderer `index-CfUJpzz-.js`）。未做真实浏览器手工点击验证，未重启 daemon。
- 2026-12-17 17:48 — **全量回归通过**：`npx vitest run` ✅ **59 files / 528 tests 全部通过**（159.19s；含新增 token 聚合用例）；`npm run typecheck` ✅（`tsc -b` + desktop main/renderer）；`npm -w @multiops/desktop run build` ✅（产物 `dist/renderer/assets/index-CfUJpzz-.js`）；本地 daemon 已重启为 PID 8888（`serve --port 4210`，`/health` = ready，toolchainMode=ssh-cann、demoMode=false），根页面已返回新 bundle。未做浏览器手工点击验证（UI 断言由 `tier2-ui.test.ts` 源码/helper 测试覆盖）。
- 2026-12-17 17:44 — 定向验证：`apps/daemon/test/native-transcript.test.ts` ✅ 7 tests（含新增 token 聚合）。
- 2026-12-17 16:40 — 全量回归 `npx vitest run`：✅ **59 files / 525 tests 全部通过**（含新增 `session-chat-control.test.ts` 2 例）。确认 Esc 暂停/对话控制改动无回归。
- 2026-12-17 16:36 — 对话驱动控制 + Esc 暂停改造验证：`npm run typecheck` ✅；`npx vitest run` 定向 ✅ 28 tests（`tier2-ui.test.ts` 22、`session-chat-control.test.ts` 2、`coordinator-briefing-async.test.ts` 2、`agent-comms.test.ts` 2）；`apps/daemon/test/daemon.test.ts` ✅ 16 tests；`npm -w @multiops/desktop run build` ✅（`dist/renderer/assets/index-Tpv_P5Gv.js`）。
- 2026-12-17 15:10 — 重新构建桌面端（`npm -w @multiops/desktop run build`：main + vite renderer，产物 `assets/index-D_iJJIH2.js`），daemon 静态服务已确认新 bundle 含「原始需求」；`tier2-ui.test.ts` 21 例 ✅、`npm run typecheck` ✅。此前 `apps/desktop/dist/renderer` 还是 12-15 的旧包，所以之前的「原始需求」改动未在界面生效；`CoordinatorPanel`（默认「总控」tab）顶部新增默认展开的「原始需求」区块（`<details open>`，显示字符数与 `task.meta.requirementPrompt` 全文）。
- 2026-12-17 14:49 — `npx vitest run`（全量）：✅ **58 files / 522 tests 全部通过**；`npm run typecheck` ✅。
- 2026-12-17 14:46 — 定向验证：`coordinator-briefing-async.test.ts` 2 通过、`daemon.test.ts` 16 通过、`tier2-ui.test.ts` 通过（首跑新测试 2 例失败仅因 spy 断言早于后台 briefing 启动，已改为等待 briefing 落盘后再断言）。
- 2026-12-17 14:50 — 本地 daemon 已用新 `dist` 重启在 `127.0.0.1:4210`（ssh-cann、device 4、未带 TileLang runtime flags），`system.health` = ready。
- `npm run typecheck`：✅ 通过（含 `tsc -b` 声明产出与 desktop typecheck）。
- `npx vitest run`（全量）：✅ **57 files / 520 tests 全部通过**（2026-12-16 17:28）。
- 上一轮全量：55 files / 502 tests（2026-12-16 16:51）。本轮新增 18 例（Stage 1 冻结 3、Stage 3 证据门 6、daemon 运行时参数 4、task.create/system.info 语言链路 5）。
- 分模块抽查：`packages/{contracts,stage2-strategies,workspace-manager,ascend-toolchain}/test` 227 通过、`apps/desktop/test` 54 通过。
- 真机 TileLang 冒烟：⬜ 未跑（需授权服务器 device 4）。启动命令模板：

  ```sh
  node apps/daemon/dist/cli.js serve --toolchain ssh-cann --npu-devices 4 \
    --ssh-target <user@a5-host> --cann-env /usr/local/Ascend/.../set_env.sh \
    --language-runtime     tilelang=/home/<user>/tilelang-venv/bin/python \
    --language-runtime-env tilelang=/home/<user>/tilelang-venv/env.sh
  ```

  任务侧创建时需带 `kernelLanguage: 'tilelang'`（`task.create` 已支持该字段；桌面表单还没有选择器，
  先用 RPC/脚本创建）。

### 桌面端旧 UI 删除的判定（已确认：有意删除）

用户确认工作树里更早的未提交 UI 改动是**有意移除**，因此同步调整了
`apps/desktop/test/tier2-ui.test.ts` 的源码字符串快照断言，而不是恢复旧接线：

- `App.tsx` 曾不再挂载 `AgentCommsPanel`（组件与 `rpc-client` 的 `listAgentComms/sendAgentComms/EVENT_AGENT_MESSAGE` 保留）→ 当时断言改为校验 RPC 客户端仍暴露邮箱接口。**2026-12-18 15:20 决策反转**：daemon v2 RPC/event 与 capability fallback 已接线，`AgentCommsPanel` 重新挂载到 Stage 2 tab；旧 legacy 接口继续保留，断言同步改为同时校验 v2 bridge 与 legacy fallback。
- `Stage2WorkbenchPanel.tsx` 的「ForgeKernel 证据与跨代进化 / 跨代进化 / M0 硬冻结与审计 / Ascend SASS 反汇编画像 / Correctness Monitor」区块已删除 → 删除这 5 条断言，该用例只保留 `CreateTaskModal` 的 ForgeKernel 控件断言并重命名为 `renders the ForgeKernel controls in the task creation modal source`。
- `CoordinatorPanel.tsx`：`coordinator-perf-panel` → `coordinator-perf-rail`；紧凑里程碑改为 `briefing-line` + 标签「里程碑汇报」（`isCompactMilestone/briefing-item-compact/阶段已完成` 已不存在）→ 断言随之更新。

## 下一步（建议顺序）

- **MultiOps Agent Mesh Phase M5 已完成并全量验证**（显式能力集/角色档案、对称工作区隔离与 `op_branch_promote`、动态配置切换与跳数恢复、实时状态注入、Desktop 灵活性交互）：真实 harness/A5 真机冒烟与真实浏览器手工联调新增交互仍待安排；后续需定隔离 worktree 回收与配额策略。
- **MultiOps Agent Mesh Phase M4 已完成并全量验证**（策略 + RAG 自迭代闭环 + Desktop 可视化）：真实 harness / 昇腾 A5 端到端冒烟与真实浏览器手工联调右侧自迭代/RAG 面板仍待安排；后续可在真机上复核硬件机理逐级放宽查询与受控本地探针策略。
0. **Stage 2 协作 v2 阶段 3 执行链 + 控制面（RPC/事件/Desktop Inbox 写入口）均已完成**：执行链在 2026-12-18 16:51 切到 v2（plan-before-execute、durable 汇报、幂等 ack、重启重放、提交失败显式 `unknown` 栅栏），2026-12-18 20:51 接上 question / 人工闸门 / 持久 steer，2026-12-21 15:47 补齐 daemon 四个控制面 RPC、`event.collaboration` 的 `gate`/`dispatch` 投影、实时 `pendingAssistance` 协助桥接与 Desktop Inbox 待办操作入口。剩余待办：① 真实 Electron/daemon（Node/Electron >= 22.13）`node:sqlite` capability 冒烟（旧运行时继续走 v1 邮箱）；② 为 live `assistanceResolved:true` 补一条端到端用例（真实策略等待 `requestHumanAssistance` 时 RPC 决议唤醒）；③ v1 历史 artifact 元数据投影到 `collab_artifacts`；④ 真实浏览器手工点击 Inbox 待办（问题回答/闸门决议/steering）。`messageToSubagent` 不广播已作为决策记录（保持精确分支寻址）。
1. **真机 TileLang 冒烟（需授权）**：按上面命令模板起 daemon（device 4）→ `task.create` 带
   `kernelLanguage: 'tilelang'` → Stage1 冻结应写 1.1 计划 → Stage2 生成 `.py` → Stage3 计划感知证据门。
2. Stage 2：host wrapper 透传 `competitorBaselines` + 冻结计划；prompts / 文件路径 / M0 审计 / RAG 查询按描述子参数化；工具名保持 `ascend_build/verify/profile`。
3. `packages/workspace-manager/src/baseline-store.ts`：staging 校验（拒绝 symlink/越界/特殊文件）、内容寻址修订目录、`recorded` 仅存元数据。
4. Stage 3 收尾：审计与只读信封按后端裁剪；交付报告加竞品对比表（`RunSummaryMetrics.competitorComparisons`）。
5. Desktop：`CreateTaskModal` 语言选择器（读 `system.info.kernelLanguages`）+ 竞品录入行 + 竞品对比展示；`task-create-payload.ts` 带上 `kernelLanguage/kernelLanguageOptions/competitorBaselines`。
6. 补测试（计划 §验证 2 剩余清单：python worker/benchmark/paired 脚本生成、证据协议、基线存储）。

## 更新日志

- 2026-12-22 12:15 — **完成 MultiOps Agent Mesh Phase M5（多 Agent 协作灵活性升级）并全量验证通过（提交 `main`，不 push）**：新增 `packages/agent-mesh/test/flexibility-m5.test.ts`（6 例）；契约增加 `roleProfile/workspaceMode/isolationLevel` 与能力位；agent-mesh 实现 `ROLE_PROFILE_DEFAULTS`/`resolveMemberCapabilities`/`buildMemberPermissions`、`isIsolatedWorkerAgent` 重载与模板隔离不可剥离、按能力授权与 profiler Playbook、`spawnMember` 任意 ID 与显式角色/工作区、`updateMemberConfig`/`extendHops`、`op_branch_promote`（受控复制 + 黑盒反作弊/隔离边界 `FORBIDDEN`）、唤醒 `permissionMode` 由 `workspaceWrite` 推导、`buildMeshPerTurnPrompt` 注入 `## 当前项目实时状态`；workspace-manager 幂等迁移成员表并持久化新字段与配置更新；daemon 默认把 `@coder-1` 播种到隔离 worktree/分支，新增 `mesh.member.update`/`mesh.router.extend`、`mesh.member.spawn` 扩展参数、`team_switch_model`/`/team-api switch_model`/CLI `multiops team switch-model`；desktop 新增角色/隔离/权限选择器、成员配置切换条与 working 禁用提示、`roleProfile/workspaceMode/branchId` 徽章、`hasActiveHopFuseAlert` 纯逻辑与熔断横幅「继续 +8 跳」。关键决策：coordinator/verifier/spec/profiler 默认 `workspaceWrite:false`，唤醒改为 `read_only` 并同步更新 `agent-mesh.test.ts` 断言；coordinator 工具表因写权限约束仅新增 `team_switch_model`（不含 `op_branch_promote`）；历史未知 worker 保持 `blackbox`/`workspaceWrite:true`/`isolated`；`updateMemberConfig` 同步抛冲突/权限错误并在 RPC 映射 `kind:'mesh'`；Harness 变更清 `providerSessionId`，仅改模型/思考强度保留 session；角色切换重算默认能力并保留 denied paths/globs。验证：定向 5 files / 72 tests ✅，`npm run typecheck` ✅、`npm run build` ✅（`index-CFvW2YKX.js` / `index-CDKbNpnb.css`）、全量 `npm test` ✅ **74 files / 737 tests 全部通过**、`npm run restart:daemon` ✅（PID 3144→16436，4210 `/health` ready，`/` 返回最新 `index-CFvW2YKX.js`）、`git diff --check` ✅、敏感信息扫描 ✅ 零命中。下一步：真实 harness/A5 端到端冒烟、真实浏览器手工联调新增灵活性交互、隔离 worktree 回收策略。
- 2026-12-22 11:42 — **完成 MultiOps Agent Mesh Phase M4（策略 + RAG 自迭代闭环 + Desktop 可视化）并全量验证通过（提交 `main`，不 push）**：新增 `packages/agent-mesh/src/playbooks.ts`、`packages/rag-engine/src/seeds/tilelang-specs.ts`、`packages/agent-mesh/test/self-iteration-m4.test.ts`（12 例）与 `packages/rag-engine/test/tilelang-rag.test.ts`（3 例），扩展 contracts（候选谱系/停滞摘要/RAG 最近事件/新事件）、workspace-manager（store 迁移/updateCandidate/getStagnationSummary/listRecentRagEvents）、rag-engine（8 TileLang static specs + 6 anti-patterns、`kernelLanguage` 过滤/权重、幂等写回）、agent-mesh（`op_leaderboard`/`op_experiment_annotate`/`op_candidate_diff`/`op_rag_record`、verify/profile 主动 `ragHints` 与自动写回、多保真 `fidelityTier` 交付门禁、`noteProgress` 按进展重置跳数与 `router.progress_reset`、Playbook 追加成员简报）、daemon（`createDaemonHwReviewer` 独立只读评审、`createDaemonHwProbeRunner` shell-free 受控探针、`createEvidenceCorrectnessObserver` + `CorrectnessMonitor` 交付门禁）与 desktop（snapshot `stagnation/recentRagEvents`、`gate.rag_recorded` 增量投影、右栏自迭代状态条/候选谱系标签/RAG 经验沉淀列表）。关键决策：探针严格 `execFile` 无 shell 并拒绝元字符/超长命令；无 reviewer 一律 `quarantined`；observer 错误/Alarm 阻断 `op_deliver` 且不写报告；`ragAvailable()` 统一尊重 `enableRag` 与 `engine.enabled`；hardware mechanisms hints 采用逐级放宽查询兜底。验证：`npm run typecheck` ✅、`npm run build` ✅（`index-BPjOE9-K.js` / `index-fkKI_8HZ.css`）、`npm test -- --maxWorkers=3` ✅ **73 files / 727 tests 全部通过**（首次 4 worker 并行 2 例 daemon E2E 20s 超时，单跑 `daemon.test.ts` 17/17 通过后 3-worker 全量零失败）、`npm run restart:daemon` ✅（PID 46996→3144，4210 `/health` ready，`/` 返回最新 `index-BPjOE9-K.js` HTTP 200）、`git diff --check` ✅、敏感信息扫描 ✅ 零命中。下一步：真实 harness/A5 端到端冒烟、真实浏览器手工联调自迭代/RAG 面板。
- 2026-12-22 10:26 — **新增本地 Daemon 自动重启脚本并完成 4210 在线重启**：新增 `scripts/restart-daemon.mjs`（ESM，可导出纯函数、仅主模块触发重启）与 `package.json` 的 `restart:daemon` 脚本：探测占用目标端口的进程，仅当命令行是 MultiOps daemon（`apps/daemon/dist/cli.js`，兼容 `/`、`\` 与引号/空格路径）时继承 `serve` 起的原始参数（如 `serve --port 4210`、`serve --demo --toolchain mock --port 4210`、`serve --toolchain ssh-cann --npu-devices 4 --port 4210`），否则报明确错误拒绝误杀；Windows 用 `taskkill /PID <pid> /T /F` 兜底 `process.kill`、POSIX 用 SIGTERM 超时再 SIGKILL，轮询等待端口释放（上限 10s）；在仓库根目录 detached 启动新构建（日志写入 `os.tmpdir()/multiops-daemon-<port>.log`，不写入工作区）；用原生 `http.get` 直连校验 `/health`（`ok && ready`，天然绕过代理环境变量）与 `/` 的 `assets/index-*.js`，stdout 输出 `{oldPid,newPid,port,args,health,indexAsset,logFile}` JSON 摘要。新增 `apps/daemon/test/restart-daemon.test.ts` 11 例；`AGENTS.md` 在 Qoder CLI 职责中补充强制重启义务并新增「五、本地服务自动重启（强制）」：涉及 `apps/daemon`、`apps/desktop` 或 `packages/*` 且执行 `npm run build` 后必须主动 `npm run restart:daemon` 并确认 `/health` `ready` 与 `/` 已服务最新产物后再回报 `worker_done`，不得要求用户手动重启（纯文档修改可跳过）。决策：脚本零敏感信息硬编码；占用端口的非 MultiOps 进程一律报错退出而非强杀；显式 `-- <args...>` 优先生效。实测 `npm run build` ✅、`npm run typecheck` ✅、定向 vitest ✅ 2 files / 19 tests，`npm run restart:daemon` 将 4210 旧 PID 8888 无缝重启为新 PID 46996（保留 `serve --port 4210` 与 `toolchainMode:"ssh-cann"`），新进程已服务 `index-_9D38fgM.js`，`system.info` 返回 `ascendc/tilelang`、`collaboration` v2 能力与 `task.list.executionMode`，`mesh.*` RPC 已注册。下一步：后续每次构建后按新规范自动重启；真实浏览器 Mesh 工作台手工联调仍在待办。
- 2026-12-21 19:14 — **Phase M3 完成并提交 `main`（Agent Mesh M1+M2+M3 全部就绪）**：Qoder CLI 完成全部 13 个前后端改动文件与单测后触发订阅额度上限，主窗口接手完成全量验收、进度文档刷新、提交与推送。改动涵盖：`TaskSummarySchema` 与 `server.ts` 补齐 `executionMode/meshTemplate/kernelLanguage`；`rpc-client.ts` 接入 7 个 `mesh.*` RPC 与 `event.mesh` 通知；`CreateTaskModal.tsx` 与 `task-create-payload.ts` 默认创建 `executionMode:'mesh'` 项目，新增团队模板（标准团队 / ForgeKernel 黑盒）、内核语言（Ascend C / TileLang，读 `system.info.kernelLanguages`）及 4 成员角色配置（同时保留旧 `workflow` 模式切换）；新增 `lib/mesh-workbench.ts`、`components/MeshWorkbench.tsx`、`components/MeshSpawnModal.tsx` 并改造 `TaskSidebar.tsx` / `App.tsx` / `styles.css`，落地 Orca 式三栏工作台（左侧项目列表 + `# 公共留言板` + 实时成员花名册 + `+ 添加成员` + 全局暂停/恢复；中间公共留言板/单成员消息流与实时执行流、`@mention` 高亮、`@user` 待回复置顶卡片、权威门禁徽章；右侧项目状态、冻结规格版本、权威候选榜单与最快延迟）。验证：`npm run typecheck` ✅、`npm run build` ✅、定向 63/63 ✅、全量 `npm test` ✅ **70 files / 700 tests 全部通过**、`git diff --check` ✅、敏感信息零命中。下一步：重启本机 daemon 在浏览器实测新建 Mesh 项目，并推进真实 harness / 昇腾 A5 端到端冒烟。

- 2026-12-21 18:43 — **Phase M2 完成并提交 `main`**（未 `git push`）：新增 `packages/agent-mesh/src/operator-tools.ts`（按角色授权的 10 个权威门禁工具 `op_spec_get / op_spec_freeze / op_init_workspace / ascend_build / ascend_verify / ascend_profile / op_seal_baseline / op_rag_query / op_hw_kb_submit / op_deliver`，复用 HTTP MCP 端点）与 `templates.ts`（`standard-operator` / `forgekernel-blackbox` 双模板、黑盒 `deniedReadPaths/deniedGlobs` 隔离与动态 `team_spawn` coder 继承），contracts 增补 `MeshTemplateIdSchema` / 候选记录 / 规格版本摘要 / `gate.*` 事件，`mesh-store` 增补 `mesh_spec_versions` / `mesh_candidates` 表与方法，`TaskConfigSchema.meshTemplate` 默认 `standard-operator`，daemon `mesh.snapshot` 投影 `templateId/latestSpecVersion/candidates/bestCandidate`、`/team-api` 与 `multiops team` 支持 `op_*`/`ascend_*`。M1 复核三项收口：默认 4 成员继承 `roleBindings` 的 `presetId/model/reasoningEffort`、`DaemonMeshService.resolveHarness` 优先经 `DynamicTaskHarnessRegistry.instantiateBinding` 动态构造、`ReactiveAgentRouter.onAgentStreamEvent` 转发（daemon 持久化 + `EVENT_SESSION_STREAM`）与静默人类回合 `@user` 自动代发（显式 `team_*` 回复抑制、Agent 来源不触发）。决策/修正：反作弊扫描与交付复制跳过宿主管理目录（`frozen/sealed/ref_bin/stage1/stage2/stage3/delivery/mesh`）；`toolchain.buildSealedRelease`/`benchmarkAgainstSealed` 以方法调用保留 `this`；`buildMeshStaticBrief` 追加模板 `extraSection`；`workspace-manager.test.ts` 测试数据补 `meshTemplate:'standard-operator'` 以适配契约默认值；daemon 继承用例显式使用 `forge-ascend-loop` 验证 `referenceMode:'blackbox'`。测试：`operator-gates.test.ts` 6 例、`mesh-rpc.test.ts` 6→8 例；验证 `npm run build` ✅、`npm run typecheck` ✅、`npm test` ✅ **69 files / 679 tests 全部通过**、`git diff --check` ✅、敏感信息零命中。下一步：Desktop Mesh 视图、真实 harness 冒烟、旧 workflow 退役评估。

- 2026-12-21 18:03 — **Phase M1 全量验证通过并提交 `main`**：`npm run build` ✅、`npm run typecheck` ✅、`npm test` ✅ **68 files / 671 tests 全部通过**（新增 20 例）。首跑唯一失败为 `workspace-manager.test.ts` 严格 `toEqual` 未包含 `TaskConfigSchema.executionMode` 新默认值 `'workflow'`，已在 `createSampleTaskMeta` 补显式 `executionMode:'workflow'`（保留契约默认值，决策记录于 Mesh 章节）；重跑该文件 10/10 后全量重跑全绿。未 `git push`。下一步：M2（Desktop Mesh 视图、真实 harness 冒烟、旧 workflow 退役评估）。

- 2026-12-21 17:54 — **架构转向 MultiOps Agent Mesh，完成 Phase M1 核心底座**（基于 Step 0 checkpoint `caa1434`，未 commit）。决策：停止在旧硬编排状态机上叠补丁，新建项目默认 `executionMode:'mesh'` 并播种 4 成员班底（coordinator/spec/coder-1/verifier），`workflow` 保留兼容历史任务。新增：`packages/contracts/src/mesh.ts`（成员/消息/投递/路由/事件契约）、`packages/workspace-manager/src/mesh-store.ts`（每任务 SQLite，事务回滚无半写、显式 ack、重启恢复）、`packages/agent-mesh`（默认班底、8 个 `team_*` 工具、`ReactiveAgentRouter` 反应式唤醒含 hop 熔断/并发上限/单成员串行合并回合/pause-resume、`ProjectAgentMesh` 门面与 per-member HTTP MCP 端点）、daemon `DaemonMeshService` + `mesh.*` RPC + `event.mesh` + `/team-api/:projectId` + `multiops team` CLI 兜底、`HttpMcpRelayServer.mountToolSet`、harness envelope `envOverrides`。测试：`mesh-store.test.ts` 8 例、`agent-mesh.test.ts` 6 例、`mesh-rpc.test.ts` 6 例，定向全绿（20/20）；全量 build/typecheck/test 待跑。下一步：全量验证、Desktop Mesh 视图、真实 harness 冒烟、旧 workflow 退役。

- 2026-12-21 15:47 — 完成 **Stage 2 协作 v2 阶段 3 后段：控制面 RPC/事件投影 + Desktop Inbox 操作入口**（未 commit，保留全部前序未提交改动）。daemon：新增 `task.collaboration.{interactions,answerQuestion,resolveGate,postSteering}` 四个 RPC（Zod + superRefine），`controlPlaneAdapter` 每调用复用 `CollaborationV2Adapter` 并转发既有 session provider；`answerQuestion` 拒绝闸门绑定问题（CONFLICT 提示用 `resolveGate`），人类回答非闸门绑定问题时适配器补 ack Leader 收件箱；`resolveGate` 支持 `expectedVersion` CAS、override 落 Leader steering、abort 写 status 消息并保持 dispatch 停驻、人类问题投递按决议 ack/cancel、离线返回 `already_resolved` 重放，`pendingAssistance`（key=gateId）命中时唤醒实时等待并返回 `assistanceResolved`/广播 `EVENT_ASSISTANCE_RESOLVED`；`postSteering` 精确寻址（student 必须 branchId、绝不广播）并修复适配器重放 `targetRole` 由 `existing.to.kind` 推导；`event.collaboration` 补齐 `params.gate`/`params.dispatch`。Desktop：`collaboration-inbox.ts` 新增 interaction 合并/去重排序/过滤、闸门快照合并、待办筛选、闸门绑定问题识别、事件相关性、三个写请求构造；`rpc-client` 加四个 typed 方法；`AgentCommsPanel`/`App` 加待办操作卡片与表单（问题回答、闸门 resume/override/abort、按分支 steering）；`tier2-ui` 断言同步更新。决策：`messageToSubagent` 保持精确分支寻址不广播；闸门绑定问题只能经 `resolveGate`；interaction 去重键 `kind:messageId??gateId??seq`；RPC 回答/决议不直接 resume/settle；每调用适配器必须注入现有 session providers。测试：daemon `collaboration-rpc` 新增端到端大用例（6→7）+ 回退用例扩四方法，engine interactions 保持 10/10，desktop collaboration-inbox 10→16、tier2-ui 26。验证：定向 ✅；`npm run typecheck` ✅；`npm run build` ✅（renderer `index-CE3mHOCN.js`）；`npm test` 65 files / 646 tests 中 643 通过、3 例并行负载超时（daemon benchmark/anomaly_alert、stage3-verify RAG），单跑两文件 ✅ 27/27，判定为负载偶发而非回归。下一步：真实 Electron/daemon `node:sqlite` 冒烟、live `assistanceResolved:true` 端到端用例、v1 artifact 元数据投影、真实浏览器手工点击 Inbox。关键文件：`apps/daemon/src/{rpc-protocol.ts,collaboration-service.ts,server.ts}`、`packages/workflow-engine/src/collaboration-v2-adapter.ts`、`packages/workflow-engine/test/collaboration-v2-interactions.test.ts`、`apps/daemon/test/collaboration-rpc.test.ts`、`apps/desktop/src/renderer/{App.tsx,components/AgentCommsPanel.tsx,styles.css,lib/rpc-client.ts,lib/collaboration-inbox.ts}`、`apps/desktop/test/{collaboration-inbox.test.ts,tier2-ui.test.ts}`。

- 2026-12-18 20:51 — 完成 **Stage 2 协作 v2 阶段 3：把 question / 人工闸门 / 持久 steer 接进真实 Leader↔Student 执行链**（未 commit，保留全部前序未提交改动；范围不含 daemon RPC 与 Desktop UI）。语义：`needs_input` 汇报在宿主评测**之前** `submitQuestion` 并 park 同一 dispatch（Leader 目标 → `waiting_reply`，人类目标 → `waiting_gate`），不写 report/worker_done、不 settle；策略在波次后 `drainParkedInteractions`（≤4 pass）认领问题 → 走**独立**的 `LeaderQuestionAnswerTurnSchema` 回合（`dispatchId` 前缀 `leader-answer-`，常规轮次契约与提示词缓存不变）→ `deliverAnswerToDispatch` 成功后才 `releaseInteraction(acked)`（投递失败回队 `pending`），随后用 `collectWave({stepId})` 取回**原 slot/brief**、以 `continuation+1` + `resumeSessionId` 在同一 attempt 上恢复，再经正常波次路径 settle；上限 `MAX_QUESTION_RESUMES=2` / `MAX_CONTINUATION=3`，超限栅栏 `unknown`；`abort_dispatch` 或人类 `abort` → `closeParkedDispatch(cancelled)` 且绝不排队新工作。人类闸门归属人类：策略只发 `human.assistance_requested`（requestId=gateId）并等 `requestHumanAssistance`，再带 `stage2|resolve_gate|…` 幂等 requestId 决议，`override_instruction` 的后续指令由**邮箱在决议时自己**落持久 Leader steering，策略不再二次注入。持久 steer 必须精确寻址 Leader 或「分支/派发」，`postSteering` 带 `stage2|steering|<messageId>` 稳定 request id（重放不产生第二条 note），无 session 的分支写失败则回落 v1 队列而非广播；读取路径一律不 ack。修掉的执行链缺陷：① park 不推进轮次导致同一分支无限重派（全量跑 JS heap OOM）→ `recordParkedDispatch` 推进 `currentRound` + park 分支从波次候选剔除 + 无可跑分支时存 checkpoint 返回 `interrupted`；② `closeParkedDispatch` 不计预算导致 park→abort→重派无界循环（表现为用例整轮 await 永不归还、`--test-timeout` 也拦不住）→ 每次关闭 park 记 `roundsInRevision += 1`（关闭＝一次真实 Student 尝试 + 一次 Leader 回合被花掉而无候选产出）；③ Leader 回答后未释放自己认领的 question delivery → 补显式 `acked` 释放。测试侧决策与修正见「Stage 2 协作 v2 阶段 3」章节（含 fake `resolveHumanGate` 里 `question` 块外引用导致的 ReferenceError、硬编码 `dlv-q-1` 改动态投递 ID、park 阻塞语义/人类闸门时序/postSteering 记账三处断言重写）。新增 `Stage 3 durable park, answer, resume, gate and steering` 9 例。验证：Stage 3 定向 ✅ 9/9；`packages/stage2-strategies` ✅ 4 files/68 tests；`packages/workflow-engine` ✅ 8 files/64 tests；`npm test` ✅ **65 files / 639 tests**；`npm run typecheck` ✅；`npm run build` ✅。关键文件：`packages/stage2-strategies/src/leader-subagent/{strategy.ts,subagent-runner.ts,prompts.ts,leader-policy.ts}`、`packages/stage2-spi/src/host-context.ts`、`packages/workflow-engine/src/collaboration-v2-adapter.ts`、`packages/stage2-strategies/test/stage2-strategies.test.ts`。缺口：daemon RPC/事件投影与 Desktop Inbox 操作入口、`messageToSubagent` 广播策略、真实 Electron `node:sqlite` 冒烟。

- 2026-12-18 17:59 — 修掉阶段 2 交付遗留的第二处全量偶发失败：`workflow-engine.test.ts` 的 v2 邮箱闭环用例（`V2-MAILBOX-DISPATCH` 断言）约 50% 概率失败。根因是测试断言依赖首波两个并行 Student 的派发顺序（探针证实只有 Leader 本轮寻址的分支拿到原文 `messageToSubagent`，兄弟分支为合成兜底简报，且 `envelopes[]` 先后顺序不固定）。仅将断言改为「任一 Student 含派发原文」并保留 `envelopes[0]` 的 Mailbox Identity 断言，**未动阶段 2/3 产品语义**；「原文是否应广播给同波次所有分支」列为待督察判定。验证：该文件 ✅ 20/20 ×5、`npm run typecheck` ✅、全量 `npm test` ✅ 64 files / 620 tests（改动后连跑 3 次全绿）。关键文件：`packages/workflow-engine/test/workflow-engine.test.ts`。

- 2026-12-18 17:29 — 定位并加固阶段 2 后全量 `npm test` 的偶发失败（`apps/daemon/test/daemon.test.ts` 第 487 行 `task.list` 无 `S7_DELIVERED`；单跑通过、单文件全绿）。根因是写序而非执行链：`orchestrator.ts:commitStateTransition` 先 `emitEvent`（`events.jsonl` 落盘即 `eventHub.publish`，daemon 的 `appendEvent` 代理更早一处在 `server.ts:2998` 就 publish）、**后** `saveCheckpoint`，所以 WS 收到 `state.transitioned` 时磁盘投影仍是上一状态，窗口 = 一次 `writeJsonAtomic`（fsync+rename，Windows 上还叠加 EPERM 重试与杀软），4 worker 并行即可让紧随其后的 `task.list` 读到旧状态。用探针在 publish 时刻同步读 checkpoint 复现为 `to=S2_SPEC_FROZEN / onDisk=S1_SPEC_DESIGNING`，确认属设计内的最终一致（`waitForCheckpointSeq` 即为此而生），不存在永久漏任务。处理：测试侧新增带上限轮询 `waitForTaskState()`（50ms 步进 / 5s 上限，替换裸一次性断言）；产品侧把 `listAllTasksSafe` 的 per-task 读取拆为 `readTaskSummary()`，对 `EBUSY/EPERM/EACCES/EMFILE/ENFILE` 有界重试（`ENOENT` 仍视为不完整目录跳过），并新增注入单次 `EBUSY` 的用例覆盖 transient false。有意不改 publish/持久化顺序：那会牵动 `lastPublishedSeqByTask` 单调去重栅栏，并发追加可能把 transition 通知整条丢弃。阶段 2/3 协作语义零改动。验证：`npx vitest run apps/daemon/test/daemon.test.ts` ✅ 17/17 ×3（同命令累计 5 次全绿）；`npm test` ✅ 64 files / 620 tests ×2；`npm run typecheck` ✅。下一步：若督察认为 UI 需要 read-after-notification 强一致，再讨论给 `task.list/task.get` 增加可选 `minSeq` 等待参数（涉及 rpc 契约与桌面端接线）。关键文件：`apps/daemon/src/server.ts`、`apps/daemon/test/daemon.test.ts`。

- 2026-12-18 16:51 — 完成 **Stage 2 协作 v2 阶段 2（执行链切换）** 并修掉中断遗留的三个问题（未 commit，保留全部前序未提交改动）。切换：`host-context-factory` 仅在拿到 `CollaborationStore` 且未显式关闭时注入 `CollaborationV2Adapter`；Leader 四类真实派发统一归到策略步 `stage2.r<rev>.round<N>` 并**先 `planWave` 落 assignment+attempt+dispatch message+delivery+artifact refs 才启动 Student harness**（requestId `stage2|wave|…` + 确定性 ID ⇒ 重放返回原批次、重启不产生重复派发）；Student 走 `beginTurn` 认领 → durable 汇报产物 → `worker_done`/report message → `completeTurn` ack，业务失败保持 `completed` 并由 `recordValidation` 单独记 `accepted/rejected/inconclusive`，仅异常/中断/取消写 `failed/cancelled/unknown`；下一轮 Leader 汇报改读 `readReports()`（异常/为空时回落 checkpoint 的 v1 摘要），读取路径不隐式 ack。产品修复：① `completeTurn` 身份解析移入受保护块，store 关闭/不可用时返回显式 `{state:'unknown', committed:false, deliveryUnacked:true}` 而不再抛穿策略；② 新增 `reconcileDegradedCommit` 把未证明的派发栅栏为 `unknown`（attempt/turn/已认领 delivery 同步终态，不回队），重启后 `planWave` 报 `settled:true`、`beginTurn` 以 `/already …/` 拒绝重跑，配合 `unresolvedTurns` + `resolveUnresolved` 覆盖「harness 跑完但 store 已不可用」的场景；③ `prompts.ts` 修掉 `mailboxReports` 算了却没渲染的功能缺口（按 `branch|round` 归并，mailbox 权威、checkpoint 仅补未覆盖轮次）；④ `subagent-runner.ts` 为抛异常的 Student 回合补 `failTurn(cancelled|failed)` 再重抛，不再留下悬挂的已认领 turn。测试侧修正（含理由）：`restart()` 改传 `layout` 并在同一持久 DB 开新连接（原为误传已关闭句柄的测试助手缺陷）；`ensureRun().epoch` 断言由 `>=1` 改为「整数且 ≥0」，因 store 已交付并测试钉死 fresh run = 0、pause/resume +1，且 epoch 是 `ownerEpoch` 栅栏依据，改产品会破坏 fencing；中断用例不再在关闭态断言可读，改为重开句柄校验持久状态（attempt 仍 running、仅 1 条消息、无半写 ack）。新增：适配器 12 例（+3）、策略层 v2 切换 7 例（`createFakeCollaborationV2` + 共享 `callLog` 断言 planWave 严格早于 harness）、引擎装配 1 例（`createHarnessEnv({collaborationV2:true})` 注入真 `CollaborationStore` 跑完整 S1→S7，并修正临时目录清理需先同步关闭 store 句柄以免 Windows `EBUSY`）。验证：定向 adapter ✅ 12/12；`stage2-strategies + workflow-engine + m1-e2e` ✅ 12 files / 117 tests；`npm test` ✅ 64 files / 619 tests；`npm run typecheck` ✅；`npm run build` ✅（renderer `index-DbZ59IBg.js`）。范围外/遗留：question、gate 决议、人工接管、跨轮 steer 消费、Inbox 写入口与 UI 重写均留待阶段 3；真实 Electron 运行时 `node:sqlite` 冒烟仍待授权环境。关键文件：`packages/workflow-engine/src/collaboration-v2-adapter.ts`、`packages/workflow-engine/test/collaboration-v2-adapter.test.ts`、`packages/stage2-strategies/src/leader-subagent/{prompts.ts,subagent-runner.ts,strategy.ts}`、`packages/stage2-strategies/test/stage2-strategies.test.ts`。
- 2026-12-18 15:20 — 完成协作 v2 阶段 1 后段：daemon RPC/event 接线与 Desktop 真实 Inbox 挂载（未 commit）。新增 `apps/daemon/src/collaboration-service.ts`、`apps/desktop/src/renderer/lib/collaboration-inbox.ts` 及测试；扩展 daemon `rpc-protocol/server/index`、desktop `rpc-client/App/AgentCommsPanel/styles`、`tier2-ui`。接线包含 `system.info.collaboration`、`task.collaboration.{snapshot,list,send,artifact}`、`event.collaboration`、仅 v2 committed message 的 `event.agent_message` 兼容投影、按 task 串行访问与 `node:sqlite` unavailable 优雅回退；snapshot/list/send 自动幂等导入旧 `agent_messages.jsonl` 为 `historyOnly`，创建 delivery 为 0，读取不隐式 ack，旧 `task.comms.list/send` 原样保留。Desktop 按 capability 启用独立 afterSeq 分页、跨 run 全量重取、消息/delivery/event 去重与乱序补齐、event gap/run switch/重连 catch-up、thread/reply/sender/target/kind/delivery/branch/dispatch 展示及 artifact preview/download；v2 Inbox 有意只读，Stage 2 执行仍由 v1 steering 驱动，未做策略协议切换。此前「App 不挂载 AgentCommsPanel」的决策已正式反转。验证：定向 4 目录 ✅ 29 files / 236 tests；清理不可达分支后 desktop ✅ 36 tests；typecheck ✅；desktop build ✅ `index-DbZ59IBg.js`。遗留：真实 Electron sqlite、question/gate/worker_done/human takeover UI、策略 v2 切换、历史 artifact 元数据投影。
- 2026-12-18 14:57 — 完成 Stage 2 协作 v2 阶段 1 后端基础（contracts + workspace-manager，未触达策略链路/orchestrator/daemon/desktop，未 commit）。新增 `packages/contracts/src/collaboration.ts`（run/assignment/dispatch/session/binding/message/delivery/receipt/turn/gate/artifact/event + send/read/import 请求响应，typed payload 复用 TaskBrief/StudentStructuredReport/RunSummary）并从 index 导出；`TaskWorkspaceLayout` 新增 collaboration 目录/DB/产物路径；新增 `packages/workspace-manager/src/collaboration-store.ts`（`CollaborationStore`）：每任务 SQLite（懒加载 `node:sqlite` + `isCollaborationSqliteAvailable` 探测，不可用抛 `CollaborationUnavailableError`）、run 生命周期与 epoch 栅栏、assignment/session/dispatch 租约与 attemptNo、消息/投递/状态机/turn 认领与消费、`(runId,actor,operation,requestId)` 幂等收据（同内容重放、异内容冲突、同步事务回滚）、gate CAS + 幂等回复、旧 `agent_messages.jsonl` 历史只读导入（保 messageId/legacySeq，seq 冲突重排，不产生投递、永不被执行链重新注入）、受控 artifact 存储（sha256/bytes 校验、run/assignment/dispatch 授权、路径穿越拦截、旧产物只读路径校验）、事件流与只读 read 视图（不隐式 ack）。结果：定向测试 `npx vitest run packages/contracts/test packages/workspace-manager/test` ✅ 5 files / 90 tests（新增 48 例），`npm run typecheck` ✅；未跑全量 `npm test`/build。关键决策：选 Node 内置 `node:sqlite`（同步 ACID 事务 + 唯一约束、零依赖）而非 JSONL/外部依赖，要求运行时 Node/Electron >=22.13，旧运行时保持 v1 路径；`legacy_import` 契约豁免 v2 dispatch 绑定约束但强制 `historyOnly+legacySeq`；Student 分支目标消息自动绑定活跃 dispatch attempt。限制/下一步：本地 Electron 二进制缺失未能实测 Electron 内 `node:sqlite`；v1 产物元数据尚未批量投影进 `collab_artifacts`；下一步由集成 subagent 接 daemon/Desktop Inbox 与策略执行链切换。
- 2026-12-18 11:55 — 完成 Stage 2 Leader ↔ Student 直接通信与结构化产物改造：Leader 可输出 `messageToSubagent` / `designDocument` 并落 `leader_dispatch` 产物 + 邮箱 `brief`；Student 提示词注入派发原文与汇报协议，宿主解析结构化报告并落 `student_report` 产物流 + 邮箱 `report` + 摘要回灌下一轮 Leader；Leader 权限由只读改为 `workspace_write` 并在提示词约束角色边界；MCP 改为能力门控、签发失败降级、`finally` 回收，本地中继端点仍透传以兼容调用；删除 orchestrator 通用占位直连消息。新增 5 例测试。结果：全量 59 files / 533 tests ✅，typecheck ✅，build ✅（desktop `index-CfUJpzz-.js`）。下一步：真实 harness/浏览器冒烟确认直连产物与邮箱展示；接真实 MCP HTTP relay 验证 Student 工具调用；真机 TileLang 冒烟仍需授权。
- 2026-12-17 17:48 — 完成「只展示 Token 消耗、宿主预算不再停止任务」改造并全量验证：预算 tracker/MCP 配额/campaign/orchestrator/stage2 策略全部改为被动遥测，S8 仅保留遗留契约；新增 Task Token 聚合（`SessionStore.aggregateTaskTokenUsage` + `TASK_GET.tokenUsage` + 桌面 TopBar/Coordinator 展示与 `SESSION_STREAM` 增量实时更新）；创建表单移除预算字段并改名策略配置（保留 `budget_optimal` 值与 `K_max`）；修复里程碑 briefing 瞬态 S5 轮询竞态（改为 checkpoint seq 等待）。调整 6 处预算停止断言为被动上限语义并新增 token 聚合单测。结果：全量 `npx vitest run` ✅ 59 files / 528 tests；`npm run typecheck` ✅；desktop build ✅（`index-CfUJpzz-.js`）；本地 daemon 4210 已重启（PID 8888，health ready，根页面已指向新 bundle）。下一步：桌面端硬刷新/重连后确认 Token 显示与实时更新；真机 TileLang 冒烟仍需授权。
- 2026-12-17 16:44 — 重启本地 daemon（`serve --port 4210`，PID 24152，加载新 `dist`）；`/health` = ready（ssh-cann、demoMode=false、npuDeviceIds=[4]，wsClientCount=1）。桌面端硬刷新即可使用新 bundle 与 Esc 暂停。
- 2026-12-17 16:40 — 全量回归 `npx vitest run`：✅ 59 files / 525 tests 全部通过（205s），确认本轮对话驱动控制与 Esc 暂停无回归。
- 2026-12-17 16:36 — 交付「删除启动/暂停/冻结/修订/Steer 按钮，一切通过 Agent 对话」改造：桌面端 `Stage1SpecPanel`/`Stage2WorkbenchPanel`/`StageAgentChat` 去掉全部按钮与表单，仅留提示；`App.tsx` 新增 Stage 1/2/Coordinator 无 session fallback 对话处理器；daemon 新增 idle session 控制指令拦截（`control_command`，支持需求/修订/冻结规格/开始/继续/审批调整指令/S4 恢复）；Esc 停止升级为真暂停（`DurableWorkflowEngine.isTaskActive` + `SESSION_ABORT` 调用 `interruptTask` 落 `S4_INTERRUPTED`，消费者层 `preventDefault` 防误触）；S1 中断后「继续」可自动重启设计。新增 `session-chat-control.test.ts` 2 例，调整 `tier2-ui.test.ts` 断言；typecheck ✅、定向 28 例 ✅、daemon.test 16 例 ✅、desktop build ✅（`index-Tpv_P5Gv.js`）。下一步：重启本地 daemon 4210（加载新 dist）+ 桌面硬刷新以加载新 bundle。
- 2026-12-17 15:10 — 用户反馈仍看不到原始需求（且默认总控页只有约 2000 字符的会话初始 user_message）。确认原因：① 之前只改了 renderer 源码未重新 `vite build`，daemon/Electron 加载的仍是 12-15 旧 bundle；② 原始需求只在 Stage 1 tab 展示，默认「总控」tab 不显示。修复：`CoordinatorPanel.tsx` 顶部加默认展开的「原始需求」`<details open>`（含字符数，全文展示 `task.meta.requirementPrompt`，2-3k 字符也完整不截断），`tier2-ui.test.ts` 加断言；重建 desktop dist（`index-D_iJJIH2.js`）并验证 daemon 4210 已返回新 bundle。注：聊天区的长「用户输入」是派发给角色的 workflow prompt（`summarizeEnvelopeUserMessage` 2000 字符截断），不是原始需求。测试：tier2-ui 21 ✅、typecheck ✅。
- 2026-12-17 14:50 — 修复 `task.interrupt` 45s 超时：daemon `appendEvent` 代理不再在事件锁内同步等待 coordinator briefing（真实任务中断时该 Claude 调用耗时 ~51s，阻塞了 `S4_INTERRUPTED` 落盘与 `completionPromise`）；改为先落事件并 publish，后台 `scheduleMilestoneBriefing` + `waitForCheckpointState` 生成；stage1 自动 briefing 改为非阻塞，QA 简报不再占用 per-task 事件锁。Stage 1 面板新增只读「原始需求」区块，解决有 draft/冻结后看不到原始输入的问题。测试：新增 `coordinator-briefing-async.test.ts` 2 例，`daemon.test.ts` 改为轮询 briefing，tier2-ui 增加断言；全量 `npx vitest run` ✅ 58 files / 522 tests，`npm run typecheck` ✅；本地 daemon 已重启 4210。
- 2026-12-16 17:28 — 三个真机阻塞点全部落地并补测试：① Stage 1 `confirmAndFreeze` 按任务语言解析注册表、冻结写 `schemaVersion 1.1 + executionPlan`（orchestrator 透传 `taskMeta.config`）；② Stage 3 `evaluateVerificationEvidence` 计划感知（python 走 backend/adapter/artifactKind/runtimeFingerprint + `computePythonSourceSha256`，`.so`/ABI 检查仅限老计划；sanitizer 仅在计划声明 unavailable 时接受 `not_applicable`）；③ daemon `sshCannOptions.languageRuntimes` + `--language-runtime[-env|-path]` CLI。另加 `task.create` 语言/竞品字段与 `system.info.kernelLanguages`（未知语言 → INVALID_PARAMS）。全量 `npx vitest run` ✅ 57 files / 520 tests，`npm run typecheck` ✅。真机 device 4 冒烟仍未跑（等授权）。
- 2026-12-16 16:52 — 用户确认桌面端旧 UI 为有意删除；同步修正 `apps/desktop/test/tier2-ui.test.ts`（邮箱接口断言改指 `rpc-client`、删除 ForgeKernel 证据区块断言、协调面板类名与里程碑断言更新）。全量 `npx vitest run` ✅ 55 files / 502 tests，`npm run typecheck` ✅。已在 `agents.md` 加入「每次测试完更新本文档」的强制约定。
- 2026-12-16 16:45 — 建立本文档；记录 mock 等价性完成、TS7056 修复、4 处断言修正、全量测试结果与桌面端 3 个待判定失败。
