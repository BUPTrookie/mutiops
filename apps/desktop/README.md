# `@multiops/desktop` — MultiOps 昇腾算子生成桌面工作台

基于 **Electron + React + TypeScript** 的 MultiOps 桌面端与 Web 端双模任务工作台，采用极简纯白浅色视觉体系，内置一等公民 **总控智能体（Coordinator）汇报工作台** 与 **5 角色异构 Harness 路由配置**，通过 JSON-RPC 2.0（WebSocket + HTTP）连接本地或远端昇腾 NPU 服务器上的 `multiopsd` 守护进程。

## 1. Web 浏览器预览模式（推荐快速联调）

先以 Demo 模式启动本地 Daemon（Mock CANN 工具链 + 确定性脚本 Agent）：

```bash
npm run build
npm run dev:daemon:demo
```

再另开终端启动 Vite 渲染端开发服务器：

```bash
npm run dev:desktop
```

随后在浏览器打开 `http://127.0.0.1:5173`，顶部栏默认连接 `http://127.0.0.1:4210`（也可随时切换为远端昇腾服务器地址）。

## 2. 桌面 Electron 窗口模式

如果此前安装依赖时跳过了 Electron 二进制下载（`ELECTRON_SKIP_BINARY_DOWNLOAD=1`），请先在仓库根目录执行一次下载本机 Electron 二进制：

```bash
npm run electron:install-binary
```

### 快捷双模启动命令（仓库根目录）

- **一键构建主进程并启动 Electron 窗口**（若渲染端已构建 `apps/desktop/dist/renderer`，直接加载本地打包产物；否则可配合 `MULTIOPS_DEV=1` 与 `npm run dev:desktop` 联调）：

```bash
npm run build
npm run dev:electron
```

- **Electron 开发热更新联调（主进程连接 Vite Dev Server）**：

```bash
# 终端 1：启动 Vite 渲染端
npm run dev:desktop

# 终端 2：启动 Electron 并指向 Vite Dev Server（Windows PowerShell）
$env:MULTIOPS_DEV="1"; $env:MULTIOPS_DEMO="1"; npm run dev:electron
```

- **构建并启动生产桌面应用（`apps/desktop` 目录内）**：

```bash
npm -w @multiops/desktop run build
npm -w @multiops/desktop run start
```

### 环境变量

- `MULTIOPS_DAEMON_URL`：指定默认 Daemon HTTP 地址（如 `http://daemon-host:4210`）。未指定时，桌面端默认尝试连接 `http://127.0.0.1:4210`；若本机端口未启动且未显式禁用自动拉起，主进程会自动拉起 `multiopsd serve` 并在窗口退出时清理子进程。
- `MULTIOPS_AUTO_SPAWN_DAEMON=0`：禁止主进程自动拉起本机 `multiopsd`（适用于仅连接远端 Daemon 的场景）。
- `MULTIOPS_DEMO=1`：自动拉起 `multiopsd` 时附带 `--demo`。
- `MULTIOPS_DEV=1`：Electron 开发态直接加载 Vite Dev Server（`http://127.0.0.1:5173`）。

## 3. 类型检查与测试

```bash
npm -w @multiops/desktop run typecheck
npm -w @multiops/desktop run build
npx vitest run apps/desktop/test
```
