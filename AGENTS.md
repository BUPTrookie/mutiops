# 项目协作规范（Orca 两角色协作）

本项目采用 **Orca 两角色**协作模式：主窗口负责架构设计、Code Review 与汇报，Qoder CLI 负责施工与验证。

## 一、角色职责

### 主窗口（架构设计与复核 / Architect & Reviewer）

- 与用户沟通、接收需求并确认方向；
- 负责架构设计、方案取舍与技术决策；
- 深度 Code Review、根因诊断与执行后的验收；
- 追踪进度并向用户做简明汇报；
- 通过 `orca orchestration` 派发施工任务给 Qoder CLI。

### Qoder CLI（施工与验证 / Builder & Verifier）

- 按架构方案执行代码实现、修改、构建与测试验证；
- 回传修改清单与验证证据；
- 负责需求不明或方案冲突时的澄清，不擅自改变架构方向；
- 每次修改涉及 `apps/daemon`、`apps/desktop` 或 `packages/*` 并执行 `npm run build` 后，必须主动执行 `npm run restart:daemon` 重启本机 daemon 并验证生效（见第五节），不得要求用户手动重启。

## 二、调度方式

- 统一通过本机 `orca orchestration` 调度施工 worker，并保留 Orca 对话窗口可见、可人工接管：

  ```sh
  orca orchestration worker-start \
    --spec "<子任务>" --worktree current --agent qoder-cn \
    --environment local --keep-open

  orca orchestration send \
    --type <worker_done|escalation|question> --subject "<主题>" --body "<内容>"
  ```

- 不再使用旧的 Antigravity `swarm` / Hydrogen 调度方式，也不再单独派发 Codex/Claude Code 审批角色。

## 三、标准执行流

1. **需求输入**：用户向主窗口提出需求。
2. **设计**：主窗口负责架构设计与方案确认。
3. **施工**：主窗口通过 Orca 派发 Qoder CLI 施工。
4. **复核**：主窗口审查改动与验证证据。
5. **汇报**：主窗口汇总结果，向用户简明汇报。

> 简化版：需求 → 主窗口出方案 → Qoder CLI 施工与验证 → 主窗口复核 → 汇报。

## 四、进度文档（强制）

- 跨模块特性的进度统一记录在 `docs/module-progress.md`：按模块列出状态（✅ / 🟡 / ⬜）、关键文件、缺口与下一步。
- **每次跑完测试（或构建/冒烟验证）后，必须立即更新该文档**：刷新「验证记录」「模块总览状态」并在「更新日志」追加一条带时间戳的记录（做了什么、结果如何、下一步）。
- 做出影响方案的决策（例如某处旧行为被有意删除、断言随之调整）时，同一次改动内就把决策写入文档，避免上下文丢失。
- 禁止在提交内容中写入个人工号、内网 IP、本机绝对路径等敏感信息。

## 五、本地服务自动重启（强制）

- 凡修改涉及 `apps/daemon`、`apps/desktop` 或 `packages/*` 并执行 `npm run build` 后，Qoder CLI **必须主动执行 `npm run restart:daemon`**（自动保留原启动参数与端口，默认 `4210`），确认 `/health` 返回 `ready` 且 `/` 已服务最新构建产物后再回报 `worker_done`；**不得要求用户手动重启 daemon**。
- `npm run restart:daemon`（即 `node scripts/restart-daemon.mjs`）行为约定：
  - 支持 `--port <n>` 指定目标端口（默认 `4210`），`-- <args...>` 显式覆写传给 `apps/daemon/dist/cli.js` 的参数；
  - 默认探测监听目标端口的进程并继承其原始启动参数（如 `serve --port 4210`、`serve --demo --toolchain mock --port 4210`）；若占用端口的不是 MultiOps daemon，脚本会报错退出，绝不误杀无关进程；
  - 优雅终止旧 daemon 后以 detached 方式启动新进程，日志写入系统临时目录 `multiops-daemon-<port>.log`（不写入仓库工作区）；
  - 通过直连 `http://127.0.0.1:<port>/health` 与 `/` 校验 `ok: true && status: "ready"` 以及最新 `assets/index-*.js`，并在 stdout 输出包含 `oldPid`、`newPid`、`port`、`args`、`health`、`indexAsset`、`logFile` 的 JSON 摘要。
- 若本轮仅为纯文档修改或无构建变更，可跳过重启。
