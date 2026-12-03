# 项目协作规范（Orca 三角色协作）

本项目采用 **Orca 三角色**协作模式：主窗口负责中转与汇报，`督察`（Codex）负责设计与审查，`牛马`（Claude Code）负责施工与验证。

## 一、角色职责

### 主窗口（中转与总控汇报 / Relay & Reporter）

- 只负责与用户沟通、接收需求；
- 通过 `orca orchestration` 在「督察」与「牛马」之间传递任务上下文与执行方案；
- 追踪进度，向用户做简明汇报。
- **不直接设计架构方案，不直接修改业务代码，也不绕过 Orca 裸跑 CLI。**

### 督察（Codex，Orca 工作区 `multi_ops / 督察`）

- 负责架构设计；
- 深度 Code Review；
- 问题根因诊断；
- 输出明确、可执行的施工方案；
- 执行后的代码审查验收。

### 牛马（Claude Code，Orca 工作区 `multi_ops / 牛马`）

- 严格按督察（Codex）给出的方案执行代码实现、修改、构建与测试验证；
- 回传修改清单与验证证据。

## 二、调度方式

- 统一通过本机 `orca` CLI 调用两类 worker，并保留 Orca 对话窗口可见、可人工接管：

  ```sh
  orca orchestration worker-start \
    --spec "<子任务>" --worktree current --agent <codex|claude> \
    --environment local --keep-open

  orca orchestration send \
    --type <worker_done|escalation|question> --subject "<主题>" --body "<内容>"
  ```

- 督察：`--agent codex`；牛马：`--agent claude`。
- 不再使用旧的 Antigravity `swarm` / Hydrogen 调度方式。

## 三、标准执行流

1. **需求输入**：用户向主窗口提出需求。
2. **设计**：主窗口中转给「督察 Codex」审查 / 出方案。
3. **施工**：主窗口向用户确认方案，或直接把方案转交「牛马 Claude Code」施工。
4. **复核**：完成后视需要交「督察 Codex」复核验收。
5. **汇报**：主窗口汇总结果，向用户简明汇报。

> 简化版：需求 → 督察出方案 → 牛马施工 → （可选）督察复核 → 主窗口汇报。
