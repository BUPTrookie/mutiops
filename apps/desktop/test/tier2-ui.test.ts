import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { formatLatencyUs, formatTokenCount } from '../src/renderer/lib/formatters.js';
import {
  NOTIFICATION_METHODS,
  RPC_METHODS,
  normalizeDaemonUrls,
} from '../src/renderer/lib/rpc-client.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const rendererDir = path.resolve(testDir, '../src/renderer');
const desktopDir = path.resolve(testDir, '..');
const daemonSrcDir = path.resolve(testDir, '../../daemon/src');

function readRenderer(relPath: string): Promise<string> {
  return fs.readFile(path.join(rendererDir, relPath), 'utf8');
}

function expectPureMeshClientSurface(): void {
  expect(Object.values(RPC_METHODS).sort()).toEqual(
    [
      'system.health',
      'system.info',
      'system.refreshHarnesses',
      'system.listDirectories',
      'system.pickDirectory',
      'rag.mechanisms.list',
      'rag.mechanisms.override',
      'task.list',
      'task.get',
      'task.create',
      'task.delete',
      'task.updateRoleBinding',
      'task.fs.listDir',
      'task.fs.searchFiles',
      'task.fs.readFile',
      'task.fs.writeFile',
      'session.list',
      'session.getTranscript',
      'session.abort',
      'rag.query',
      'rag.stats',
      'mesh.snapshot',
      'mesh.roster',
      'mesh.post',
      'mesh.member.spawn',
      'mesh.member.stop',
      'mesh.member.update',
      'mesh.router.extend',
      'mesh.pause',
      'mesh.resume',
      'subscribe.task',
      'unsubscribe.task',
    ].sort(),
  );
  expect(Object.values(NOTIFICATION_METHODS).sort()).toEqual([
    'event.mesh',
    'event.session',
    'event.session_stream',
  ]);
}

describe('@multiops/desktop pure mesh RPC contract and formatters', () => {
  it('exposes only the pure Mesh RPC and notification surface', () => {
    expectPureMeshClientSurface();
    expect(RPC_METHODS).not.toHaveProperty('TASK_RUN');
    expect(RPC_METHODS).not.toHaveProperty('TASK_STAGE2_STATE');
    expect(RPC_METHODS).not.toHaveProperty('TASK_COLLABORATION_SNAPSHOT');
    expect(NOTIFICATION_METHODS).not.toHaveProperty('EVENT_WORKFLOW');
    expect(NOTIFICATION_METHODS).not.toHaveProperty('EVENT_AGENT_MESSAGE');
    expect(NOTIFICATION_METHODS).not.toHaveProperty('EVENT_COLLABORATION');
  });

  it('normalizes HTTP/WS daemon URLs without legacy transport assumptions', () => {
    expect(normalizeDaemonUrls('127.0.0.1:4210/')).toEqual({
      httpUrl: 'http://127.0.0.1:4210',
      wsUrl: 'ws://127.0.0.1:4210/ws',
    });
    expect(normalizeDaemonUrls('https://agent.example.test:8443/base/')).toEqual({
      httpUrl: 'https://agent.example.test:8443/base',
      wsUrl: 'wss://agent.example.test:8443/base/ws',
    });
    expect(normalizeDaemonUrls('ws://127.0.0.1:4210/custom-ws')).toEqual({
      httpUrl: 'http://127.0.0.1:4210',
      wsUrl: 'ws://127.0.0.1:4210/custom-ws',
    });
  });

  it('formats token counts and latency for TopBar / MeshWorkbench telemetry', () => {
    expect(formatTokenCount(undefined)).toBe('—');
    expect(formatTokenCount(950)).toBe('950');
    expect(formatTokenCount(1500)).toBe('1.5k');
    expect(formatTokenCount(2_340_000)).toBe('2.34M');
    expect(formatLatencyUs(120.5)).toBe('120.5 μs');
    expect(formatLatencyUs(8.125)).toBe('8.13 μs');
    expect(formatLatencyUs(undefined)).toBe('—');
  });
});

describe('@multiops/desktop pure Agent Mesh App layout', () => {
  it('wires TaskSidebar + MeshWorkbench + RightWorkbenchDrawer + CodeWorkbenchOverlay with only Mesh and Session notifications', async () => {
    const app = await readRenderer('App.tsx');

    for (const token of [
      "from './components/CodeWorkbenchOverlay'",
      "from './components/CreateTaskModal'",
      "from './components/MeshSpawnModal'",
      "from './components/MeshWorkbench'",
      "from './components/RightWorkbenchDrawer'",
      "from './components/TaskSidebar'",
      '<TaskSidebar',
      'meshSelected={selectedTaskIsMesh}',
      'meshSnapshot={selectedTaskIsMesh ? meshSnapshot : undefined}',
      'onOpenSpawnModal={() => setMeshSpawnModalOpen(true)}',
      '<MeshWorkbench',
      '<RightWorkbenchDrawer',
      '<CodeWorkbenchOverlay',
      '<CreateTaskModal',
      '<MeshSpawnModal',
      'NOTIFICATION_METHODS.EVENT_MESH',
      'NOTIFICATION_METHODS.EVENT_SESSION',
      'NOTIFICATION_METHODS.SESSION_STREAM',
      'applyMeshEvent',
      "event.kind.startsWith('gate.')",
      "event.kind.startsWith('member.')",
      "event.kind.startsWith('candidate.')",
      'selectedTaskIsMesh',
      "selectedTask.meta.config.executionMode === 'mesh'",
      'client.meshSnapshot',
      'client.meshPost',
      'client.meshSpawnMember',
      'client.meshStopMember',
      'client.meshUpdateMember',
      'client.meshExtendRouter',
      'client.meshPause',
      'client.meshResume',
      'onPostMessage={handleMeshPost}',
      'onStopMember={handleMeshStop}',
      'onUpdateMember={handleMeshUpdateMember}',
      'onExtendRouter={handleMeshExtendRouter}',
      'isMeshSession(session)',
      "useState<RightDrawerTab>('overview')",
      "setMeshView({ kind: 'member', agentId: 'coordinator' })",
      'overviewProps={{',
      'snapshot: meshSnapshot',
      'getSessionTranscript',
      'entry.kind === \'usage\'',
      'totalTokens: inputTokens + outputTokens',
      'clientRef.current!.listTaskDir',
      'clientRef.current!.searchTaskFiles',
      'clientRef.current.readTaskFile',
      'clientRef.current.writeTaskFile',
      'client.pickDirectory',
      'selectDirectoryWithBridge',
      'fileExplorerProps',
      'changesProps',
      'subject: \'代码审查批注\'',
      'onSendBatchComments={handleSendBatchComments}',
    ]) {
      expect(app, token).toContain(token);
    }

    for (const legacy of [
      'AgentCommsPanel',
      'AssistanceModal',
      'CoordinatorPanel',
      'ProfilingCharts',
      'Stage1SpecPanel',
      'Stage2WorkbenchPanel',
      'Stage3DeliveryPanel',
      'StageAgentChat',
      'collaboration-inbox',
      'stage2-snapshot-gate',
      'task-inputs',
      'EVENT_WORKFLOW',
      'EVENT_AGENT_MESSAGE',
      'EVENT_COLLABORATION',
      'EVENT_ASSISTANCE',
      'COORDINATOR_BRIEFING',
      'handleStage1ChatSubmit',
      'handleStage2ChatSubmit',
      'runStage1',
      'freezeStage1',
      'runTask',
      'inspectDelivery',
      'exportDelivery',
      'handoffSessionToUser',
      'reclaimSessionFromUser',
      'sendSessionMessage',
      'requestCoordinatorBriefing',
      'stage2StrategyId',
      'stageSkills',
      'workflow',
    ]) {
      expect(app, legacy).not.toContain(legacy);
    }
  });

  it('keeps TopBar minimal single-line: sidebar toggle, brand, operator, connection dot and drawer toggle', async () => {
    const topbar = await readRenderer('components/TopBar.tsx');
    for (const token of [
      'brand-title">MultiOps',
      'topbar-op-name',
      'PanelLeftClose',
      'PanelRightClose',
      'conn-status-btn',
      'conn-dot',
      'onToggleSidebar',
      'onToggleDrawer',
      'e.key === \'Escape\'',
      'e.preventDefault();',
      'onChangeDaemonUrl',
    ]) {
      expect(topbar, token).toContain(token);
    }
    for (const legacy of [
      'formatTokenCount',
      'formatLatencyUs',
      'Token 消耗',
      'onSelectDrawerTab',
      'drawerTab',
      'topbar-drawer-group',
      'topbar-metric',
    ]) {
      expect(topbar, legacy).not.toContain(legacy);
    }
  });
});

describe('@multiops/desktop simplified CreateTaskModal', () => {
  it('contains only pure Mesh task fields: operator, workspace picker, team template, kernel language and 5 members', async () => {
    const source = await readRenderer('components/CreateTaskModal.tsx');

    for (const token of [
      '算子名称',
      '例如：Softmax、RmsNorm 或自定义算子名称',
      '工作目录',
      'workspace-picker-row',
      '选择目录…',
      '等待选择…',
      '当前未连接到后端 Daemon',
      'onPickDirectory',
      'workspace-picker-path',
      '团队模板与内核语言',
      '内核语言',
      '团队模板',
      'kernelLanguages',
      'FALLBACK_KERNEL_LANGUAGES',
      'standard-operator',
      'forgekernel-whitebox',
      'forgekernel-blackbox',
      '标准团队（自由协作 + 权威门禁）',
      'ForgeKernel 明盒（允许读上一代源码 + 跨代基线对齐）',
      'ForgeKernel 黑盒（禁读上一代源码 + 二进制/反汇编对齐）',
      "meshTemplate === 'forgekernel-blackbox'",
      "meshTemplate === 'forgekernel-whitebox'",
      'Agent Mesh 会创建 coordinator / spec / leader / executor / verifier 五个常驻成员',
      '5 成员默认编队与 Harness 配置',
      'MESH_ROLE_KEYS',
      'coordinator · 总控',
      'spec · 规格设计',
      'leader · 优化主控',
      'executor · 算子执行',
      'verifier · 验收审计',
      'stage2_leader',
      'stage2_subagent',
      '探测本机 CLI 与模型中…',
      '重新检测',
      'harness.displayName',
      'role-detected-summary',
      '跟随 CLI 默认（',
      'role-effort-picker',
      'supportedReasoningEfforts',
      '随模型内置',
      '不支持单独设置',
      'buildTaskCreateParams',
      'onRefreshHarnesses',
      'onPickDirectory',
    ]) {
      expect(source, token).toContain(token);
    }

    expect(source.match(/className="modal-card"/g) ?? []).toHaveLength(1);

    for (const legacy of [
      'executionMode',
      'stage2StrategyId',
      'stageSkills',
      '5 角色异构',
      '双循环多分支（Dual-Loop）',
      'ForgeKernel（M0 架构优先）',
      '策略配置',
      '预算内求最优',
      'maxEvals',
      'maxWallClockSec',
      '专家与消融开关',
      'requirementPrompt',
      'OPERATOR_TEMPLATES',
      'DTYPE_OPTIONS',
      '默认精度',
      '数学规格与需求描述',
      '结构化输入张量',
      '自定义模型 ID',
      '__custom__',
      'Teacher 参考模式',
    ]) {
      expect(source, legacy).not.toContain(legacy);
    }
  });

  it('keeps the pure task payload builder free of workflow fields', async () => {
    const source = await readRenderer('lib/task-create-payload.ts');
    expect(source).toContain('MESH_ROLE_KEYS');
    expect(source).toContain('buildTaskCreateParams');
    expect(source).toContain('referenceMode');
    expect(source).toContain('forgekernel-blackbox');
    expect(source).toContain('forgekernel-whitebox');
    expect(source).not.toContain('executionMode');
    expect(source).not.toContain('stage2StrategyId');
    expect(source).toContain('stage2_leader');
    expect(source).not.toContain('budgetLimit');
    expect(source).not.toContain('enableStageSkills');
  });
});

describe('@multiops/desktop pure task sidebar and workspace drawer', () => {
  it('renders a three-level project / operator task / agent tree in TaskSidebar', async () => {
    const sidebar = await readRenderer('components/TaskSidebar.tsx');
    for (const token of [
      'groupTasksByProject',
      'orca-tree',
      'orca-project',
      'orca-project-row',
      'orca-project-name',
      'orca-project-count',
      'orca-task-row',
      'orca-task-toggle',
      'orca-task-name',
      'orca-agent-list',
      'orca-agent-row',
      'orca-agent-dot',
      'orca-agent-name',
      'orca-add-member',
      'formatMemberState',
      'mesh-unread-badge',
      'statusLine',
      '添加成员',
      'Trash2',
      'onDeleteTask',
      'task-row-delete',
      'stopPropagation',
      'window.confirm',
      '删除任务',
      'onOpenSpawnModal',
      'meshView',
    ]) {
      expect(sidebar, token).toContain(token);
    }
    for (const legacy of [
      'formatStrategyShort',
      'stage2StrategyId',
      'task.executionMode',
      'workflow',
      'task-mode-badge',
      '# 公共留言板',
      'sidebar-mesh',
      'mesh-member-badge',
      '暂停全部',
      '恢复全部',
      'mesh-member-state',
      'getPendingHumanQuestions',
    ]) {
      expect(sidebar, legacy).not.toContain(legacy);
    }
  });

  it('wires hover task deletion confirmation and selection refresh through TaskSidebar and App', async () => {
    const sidebar = await readRenderer('components/TaskSidebar.tsx');
    for (const token of [
      "import { ChevronDown, ChevronRight, Folder, FolderOpen, Plus, Trash2 } from 'lucide-react'",
      'onDeleteTask?: (taskId: string) => Promise<void> | void',
      'className="task-row-delete"',
      'aria-label={`删除任务 ${task.operatorName}`}',
      'window.confirm(',
      '该操作不可恢复',
      'event.stopPropagation();',
      'onDeleteTask(task.taskId)',
      '<Trash2 size={12} />',
    ]) {
      expect(sidebar, token).toContain(token);
    }
    const app = await readRenderer('App.tsx');
    for (const token of [
      'handleDeleteTask',
      'remaining = tasks.filter((task) => task.taskId !== taskId)',
      'deletedSelected = selectedTaskIdRef.current === taskId',
      "withBusy('task:delete', () => client.deleteTask(taskId))",
      'await refreshGlobalState();',
      'setSelectedTask(null);',
      'setSelectedTaskId(remaining[0]?.taskId);',
      'onDeleteTask={handleDeleteTask}',
    ]) {
      expect(app, token).toContain(token);
    }
    const styles = await readRenderer('styles.css');
    for (const token of [
      '.task-row-delete',
      '.task-row:hover .task-row-delete',
      '.task-row.selected .task-row-delete',
      '.task-row:focus-within .task-row-delete',
      'opacity: 0;',
      'color: var(--accent-rose);',
    ]) {
      expect(styles, token).toContain(token);
    }
  });

  it('replaces legacy diff flows with a pure task.fs file browser in ChangesPanel and RightWorkbenchDrawer', async () => {
    const changes = await readRenderer('components/ChangesPanel.tsx');
    for (const token of [
      'TaskFsSearchFilesParams',
      'TaskFsSearchFilesResult',
      'onSearchFiles',
      'onOpenFile',
      'activeFilePath',
      'refreshToken',
      '全部文件',
      '可编辑产物',
      '冻结 / 交付',
      "category === 'frozen'",
      "category === 'delivery'",
      'readOnly',
      "query: ''",
      "scope: 'all'",
      'limit: 1000',
      '已截断',
      '正在扫描工作区...',
      'onOpenFile(file.relPath)',
    ]) {
      expect(changes, token).toContain(token);
    }
    for (const legacy of [
      'getStage2FileDiff',
      'onGetFileDiff',
      'baseRef',
      'targetRef',
      'branchId',
      'task.stage2.fileDiff',
      'patch',
      'insertions',
      'deletions',
    ]) {
      expect(changes, legacy).not.toContain(legacy);
    }

    const drawer = await readRenderer('components/RightWorkbenchDrawer.tsx');
    for (const token of [
      "export type RightDrawerTab = 'overview' | 'files' | 'changes'",
      'MIN_DRAWER_WIDTH',
      'MAX_DRAWER_WIDTH',
      'DEFAULT_DRAWER_WIDTH',
      '右侧概览、文件与变更管理器',
      'drawer-resize-handle',
      '概览',
      '文件',
      '变更',
      'OverviewPanel',
      'overviewProps',
      'FileExplorerPanel',
      'ChangesPanel',
      'onCloseDrawer',
      'drawer-close-btn',
      'aria-label="收起右侧栏"',
    ]) {
      expect(drawer, token).toContain(token);
    }
    expect(drawer).not.toContain('右侧文件与变更管理器');
  });

  it('decouples CodeWorkbenchOverlay from strategy diff types while keeping Esc and review comments', async () => {
    const overlay = await readRenderer('components/CodeWorkbenchOverlay.tsx');
    for (const token of [
      'export interface CodeWorkbenchDiffData',
      'diffData?: CodeWorkbenchDiffData',
      'originalContent',
      'modifiedContent',
      'isBinary',
      'patch',
      'InlineReviewComment',
      'onSendBatchComments',
      'cw-diff-table',
      'cw-tab',
      'onToggleMaximize',
      'e.key === \'Escape\'',
      'e.preventDefault();',
    ]) {
      expect(overlay, token).toContain(token);
    }
    for (const legacy of [
      'Stage2SingleFileDiff',
      '@multiops/stage2-strategies',
      'getStage2FileDiff',
      'task.stage2',
    ]) {
      expect(overlay, legacy).not.toContain(legacy);
    }

    const topbar = await readRenderer('components/TopBar.tsx');
    expect(topbar).toContain("e.key === 'Escape'");
    expect(topbar).toContain('e.preventDefault();');
  });
});

describe('@multiops/desktop Agent Mesh workbench, spawn modal and protocol wiring', () => {
  it('renders Orca browser-style agent tabs, folded tool groups, pending questions and persistent composer', async () => {
    const workbench = await readRenderer('components/MeshWorkbench.tsx');
    for (const token of [
      'orca-workbench',
      'orca-tabs-bar',
      'orca-tab ',
      'orca-tab-dot',
      'orca-tab-name',
      'orca-tab-unread',
      'orca-tab-actions',
      'orca-icon-btn',
      'orca-fuse-pill',
      '继续 +8 跳',
      '恢复中…',
      'DEFAULT_AGENT_IDS',
      'buildOrcaAgentTimeline',
      'MarkdownContent',
      '<MarkdownContent content={item.body} />',
      '<MarkdownContent content={item.content} />',
      'rows={2}',
      '<details',
      'className={`orca-tool-group status-${item.status}`}',
      'orca-tool-summary-row',
      'orca-tool-summary-text',
      'orca-tool-duration',
      'orca-tool-steps',
      'orca-tool-step',
      'orca-fold-item',
      'orca-fold-summary',
      'orca-fold-sender',
      'orca-fold-preview',
      'orca-fold-body',
      'orca-final-report',
      'foldSenderLabel',
      'orca-msg-user',
      'orca-msg-agent',
      'orca-msg-head',
      'orca-msg-sender',
      'orca-msg-body',
      'orca-reply',
      'orca-msg-refs',
      'mesh-ref-badge',
      'orca-question-bar',
      'orca-question-text',
      'orca-question-option',
      'buildHumanQuestionReplyPayload',
      'getPendingHumanQuestions',
      'orca-composer',
      'orca-composer-box',
      'orca-composer-input',
      'orca-composer-bar',
      'orca-config-strip',
      'orca-config-select',
      '切换 Harness',
      '切换模型',
      '切换思考强度',
      'saveMemberConfig',
      'orca-stop-btn',
      '停止',
      'orca-send-btn',
      'groupMeshTranscriptsByAgent',
      'hasActiveHopFuseAlert',
      "event.key !== 'Escape'",
      'event.defaultPrevented',
      'onExtendRouter(8)',
      "activeAgentId === 'coordinator'",
      "{ kind: 'board' }",
      "{ kind: 'member', agentId: activeAgentId }",
      'memberConfigLocked',
    ]) {
      expect(workbench, token).toContain(token);
    }
    for (const legacy of [
      'mesh-gate-bar',
      'mesh-iteration-bar',
      'mesh-candidates',
      'mesh-member-header',
      'mesh-rail',
      'mesh-rag-events',
      'mesh-member-config-strip',
      'mesh-member-id-big',
      'mesh-fuse-banner',
      'mesh-question-banner',
      'QUICK_MENTIONS',
      'insertMention',
      '保存切换',
      '保存中…',
      '停止成员',
      '公共留言板',
      '实时执行流',
      'RAG 经验沉淀',
      'mesh-transcript',
      'composerCollapsed',
      'is-collapsed',
      '收起输入框',
      'handleComposerBlur',
      'collapseComposer',
      'ChevronDown',
      'orca-composer-collapse-btn',
      'orca-composer-compact-stop',
      'orca-composer-input-row',
    ]) {
      expect(workbench, legacy).not.toContain(legacy);
    }
    expect(workbench).not.toContain('is-collapsed');
    expect(workbench).toContain('className="orca-composer"');
    expect(workbench).toContain('className="orca-composer-bar"');

    const helpers = await readRenderer('lib/mesh-workbench.ts');
    for (const token of [
      "case 'gate.rag_recorded'",
      'recentRagEvents',
      'export function hasActiveHopFuseAlert',
      '自动唤醒已恢复',
      'export function isMeshSession',
      'export function applyMeshEvent',
      'export function groupMeshTranscriptsByAgent',
      'export function groupTasksByProject',
      'export function buildOrcaAgentTimeline',
      'export function computeOperatorProgress',
      'export function formatCompactToolName',
      'export function annotateOrcaTimelineFolding',
      'export const LONG_USER_INPUT_CHARS',
      'export const LONG_USER_INPUT_LINES',
      'collapsedByDefault',
      'final_report',
    ]) {
      expect(helpers, token).toContain(token);
    }

    const overview = await readRenderer('components/OverviewPanel.tsx');
    for (const token of [
      'computeOperatorProgress',
      'overview-panel',
      'overview-card',
      '进度',
      '算子定义与测试 Shape',
      '候选排行',
      '经验沉淀',
      'recentRagEvents.length > 0',
      'overview-progress-step',
      'overview-step-dot',
      'overview-op-name',
      'overview-tag',
      'overview-math',
      '待冻结',
      'overview-tensor-row',
      'overview-shape-tag',
      'overview-test-shapes',
      'overview-leader-row',
      'overview-seal-badge',
      'specDetail',
      'Ascend C',
      'TileLang',
      '明盒',
      '黑盒',
    ]) {
      expect(overview, token).toContain(token);
    }
  });

  it('renders markdown via MarkdownContent with safe React elements and typography classes', async () => {
    const markdownComponent = await readRenderer('components/MarkdownContent.tsx');
    for (const token of [
      'parseMarkdownBlocks',
      'parseMarkdownInlines',
      'md-content',
      'md-inline-code',
      'md-code-block',
      'md-code-lang',
      'md-table-wrap',
      'md-table',
      'md-list',
      'md-list ordered',
      'md-list ordered alpha',
      'md-quote',
      'md-hr',
      'md-p',
      'md-h1',
      'md-h2',
      'md-h3',
      'md-h4',
      'md-link',
      'mesh-mention',
      'target="_blank"',
      'rel="noreferrer noopener"',
      '<strong',
      '<em',
    ]) {
      expect(markdownComponent, token).toContain(token);
    }
    expect(markdownComponent).not.toContain('dangerouslySetInnerHTML');
  });

  it('exposes roleProfile/workspaceMode/permissions and harness/model/effort selection in MeshSpawnModal', async () => {
    const spawn = await readRenderer('components/MeshSpawnModal.tsx');
    for (const token of [
      'agentId',
      'roleSummary',
      'brief',
      'branchId',
      'harnessPresetId',
      'reasoningEffort',
      'detectedHarnesses',
      'supportedReasoningEfforts',
      'coder-2',
      'Escape',
      'mergeRoleDefaults',
      'modal-backdrop',
      '角色档案与工作区隔离',
      '角色档案 (roleProfile)',
      '工作区模式 (workspaceMode)',
      'ROLE_PROFILE_OPTIONS',
      'WORKSPACE_MODE_OPTIONS',
      'PERMISSION_CHECKBOXES',
      'canInitWorkspace',
      'canBuildVerify',
      'canSealBaseline',
      'canRecordRag',
      'workspaceWrite',
      'isolationLevel',
      '黑盒隔离',
      "id: 'profiler'",
      'profiler · 性能剖析',
    ]) {
      expect(spawn, token).toContain(token);
    }
  });

  it('keeps rpc-client decoupled from legacy packages and exposes Mesh member/router-update methods', async () => {
    const client = await readRenderer('lib/rpc-client.ts');
    expect(client).toContain("import type { VerificationReport } from '@multiops/ascend-toolchain'");
    expect(client).not.toContain('@multiops/stage1-design');
    expect(client).not.toContain('@multiops/stage2-spi');
    expect(client).not.toContain('@multiops/stage2-strategies');
    expect(client).not.toContain('@multiops/stage3-verify');
    expect(client).not.toContain('@multiops/workflow-engine');

    for (const token of [
      'MESH_SNAPSHOT',
      'MESH_ROSTER',
      'MESH_POST',
      'MESH_MEMBER_SPAWN',
      'MESH_MEMBER_STOP',
      'MESH_MEMBER_UPDATE',
      'MESH_ROUTER_EXTEND',
      'MESH_PAUSE',
      'MESH_RESUME',
      'EVENT_MESH',
      'EVENT_SESSION',
      'SESSION_STREAM',
      'meshSnapshot',
      'meshRoster',
      'meshPost',
      'meshSpawnMember',
      'meshStopMember',
      'meshUpdateMember',
      'meshExtendRouter',
      'meshPause',
      'meshResume',
      'MeshMemberUpdateParams',
      'MeshRouterExtendParams',
      'TASK_FS_LIST_DIR',
      'TASK_FS_SEARCH_FILES',
      'TASK_FS_READ_FILE',
      'TASK_FS_WRITE_FILE',
      'SESSION_GET_TRANSCRIPT',
      'SESSION_ABORT',
      'TASK_DELETE',
    ]) {
      expect(client, token).toContain(token);
    }

    for (const legacy of [
      'EVENT_WORKFLOW',
      'EVENT_AGENT_MESSAGE',
      'EVENT_COLLABORATION',
      'EVENT_ASSISTANCE',
      'COORDINATOR_BRIEFING',
      'runStage1',
      'freezeStage1',
      'runTask',
      'interruptTask',
      'recoverTask',
      'getStage2State',
      'getStage2FileDiff',
      'diffCandidates',
      'inspectDelivery',
      'exportDelivery',
      'handoffSessionToUser',
      'reclaimSessionFromUser',
      'sendSessionMessage',
      'requestCoordinatorBriefing',
      'sendAgentComms',
      'listAgentComms',
      'collaborationSnapshot',
      'task.stage1.',
      'task.stage2.',
      'task.stage3.',
      'task.collaboration.',
      'coordinator.',
      'session.sendMessage',
    ]) {
      expect(client, legacy).not.toContain(legacy);
    }
  });

  it('slims the daemon protocol/server to the pure Mesh surface without legacy workflow symbols', async () => {
    const protocol = await fs.readFile(path.join(daemonSrcDir, 'rpc-protocol.ts'), 'utf8');
    for (const token of [
      "executionMode: ProjectExecutionModeSchema.default('mesh')",
      "meshTemplate: MeshTemplateIdSchema.default('standard-operator')",
      "kernelLanguage: z.string().min(1).default('ascendc')",
      'stagnation: MeshStagnationSummarySchema.optional()',
      'recentRagEvents: z.array(MeshRecentRagEventSchema).optional()',
      'kernelLanguage: z.string().min(1).optional()',
      "MESH_MEMBER_UPDATE: 'mesh.member.update'",
      "MESH_ROUTER_EXTEND: 'mesh.router.extend'",
      'MeshMemberUpdateParamsSchema',
      'MeshRouterExtendParamsSchema',
      'MeshPermissionPatchSchema',
      'EVENT_MESH: \'event.mesh\'',
      'EVENT_SESSION: \'event.session\'',
      'SESSION_STREAM: \'event.session_stream\'',
    ]) {
      expect(protocol, token).toContain(token);
    }

    for (const legacy of [
      'task.stage1.',
      'task.stage2.',
      'task.stage3.',
      'task.start',
      'task.interrupt',
      'task.recover',
      'task.delivery.export',
      'task.comms.',
      'task.collaboration.',
      'coordinator.',
      'human.respondAssistance',
      'session.sendMessage',
      'EVENT_WORKFLOW',
      'EVENT_AGENT_MESSAGE',
      'EVENT_COLLABORATION',
      'EVENT_ASSISTANCE',
      'COORDINATOR_BRIEFING',
    ]) {
      expect(protocol, legacy).not.toContain(legacy);
    }

    const server = await fs.readFile(path.join(daemonSrcDir, 'server.ts'), 'utf8');
    for (const token of [
      "executionMode: 'mesh'",
      'executionMode: meta.config.executionMode',
      'meshTemplate: meta.config.meshTemplate',
      'kernelLanguage: meta.config.kernelLanguage',
      'resolution',
      'meshService',
      'ragEngine',
    ]) {
      expect(server, token).toContain(token);
    }
    for (const legacy of [
      'DurableWorkflowEngine',
      'StageSkillLoader',
      'Stage2StrategyRegistry',
      'CollaborationService',
      'CoordinatorReporter',
      'pendingAssistance',
      'EVENT_WORKFLOW',
      'EVENT_AGENT_MESSAGE',
      'COORDINATOR_BRIEFING',
      'BENCHMARK_RUN',
      'runWorkflow',
    ]) {
      expect(server, legacy).not.toContain(legacy);
    }
  });
});

describe('@multiops/desktop responsive layout and removed legacy files', () => {
  it('declares narrow 1440px and 1100px layouts plus right drawer/code workbench styles', async () => {
    const css = await readRenderer('styles.css');
    expect(css).toContain('@media (max-width: 1440px)');
    expect(css).toContain('@media (max-width: 1100px)');
    const narrow = css.slice(css.indexOf('@media (max-width: 1100px)'));
    expect(narrow).toContain('grid-template-columns: minmax(0, 1fr)');
    expect(narrow).toContain('.workspace-body.with-drawer > .right-workbench-drawer');
    expect(narrow).toContain('overflow-x: hidden');
    expect(narrow).toContain('flex-direction: column');

    for (const token of [
      '.workspace-body.with-drawer',
      '.main-split-container',
      '.main-split-handle',
      '.right-workbench-drawer',
      '.drawer-resize-handle',
      '.drawer-seg-btn',
      '.drawer-close-btn',
      '.orca-tree',
      '.orca-project-row',
      '.orca-task-row',
      '.orca-agent-row',
      '.orca-tabs-bar',
      '.orca-tab',
      '.orca-tab-unread',
      '.orca-fuse-pill',
      '.orca-chat-scroll',
      '.orca-tool-group',
      '.orca-fold-item',
      '.orca-fold-item.fold-user_input',
      '.orca-fold-summary',
      '.orca-fold-preview',
      '.orca-fold-body',
      '.orca-final-report',
      '.md-content',
      '.md-content strong',
      'font-weight: 600;',
      '.md-inline-code',
      '.md-code-block',
      '.md-table-wrap',
      '.md-table',
      '.md-list',
      '.md-list.ordered.alpha',
      '.md-quote',
      '.md-hr',
      '.md-p',
      '.md-h1',
      '.md-link',
      '.orca-msg-user',
      '.orca-question-bar',
      '.orca-composer',
      '.orca-composer-box',
      '.orca-composer-input',
      '.orca-composer-bar',
      '.orca-config-strip',
      '.orca-stop-btn',
      'max-width: 680px',
      'clamp(32px, 7vw, 120px)',
      'padding-left: 16px',
      'padding-right: 16px',
      '.overview-panel',
      '.overview-card',
      '.overview-progress-step',
      '.overview-shape-tag',
      '.overview-leader-row',
      '.overview-seal-badge',
      '.chg-mode-pill',
      '.chg-file-row',
      '.cw-overlay',
      '.cw-tabs-header',
      '.cw-diff-table',
      '.mesh-workbench',
      '.mesh-mention',
      '.mesh-spawn-role-row',
      '.mesh-spawn-perm-item',
    ]) {
      expect(css, token).toContain(token);
    }
    expect(css).not.toContain('.orca-composer.is-collapsed');
    expect(css).not.toContain('.orca-composer-collapse-btn');
    expect(css).not.toContain('.orca-composer-compact-stop');
    expect(css).not.toContain('.orca-composer-input-row');
  });

  it('uses modern CJK-friendly sans and mono typography with readable defaults', async () => {
    const css = await readRenderer('styles.css');
    for (const token of [
      "--font-sans: 'PingFang SC', 'HarmonyOS Sans SC', 'MiSans', 'Noto Sans SC', 'Source Han Sans SC', 'Microsoft YaHei', 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;",
      "--font-mono: 'Cascadia Code', 'JetBrains Mono', 'Sarasa Mono SC', 'Fira Code', Consolas, monospace;",
      'font-size: 13.5px;',
      'line-height: 1.6;',
      'font-variant-numeric: tabular-nums;',
      'text-rendering: optimizeLegibility;',
      'line-height: 1.85;',
      'letter-spacing: 0.015em;',
      'font-weight: 600;',
      'border-radius: 14px;',
      '.orca-msg-body {',
      '.overview-card {',
      '.md-list.ordered.alpha {',
      'list-style: upper-alpha;',
      'background: #fcfcfb;',
    ]) {
      expect(css, token).toContain(token);
    }
    expect(css).not.toContain('Microsoft YaHei UI');
    expect(css).not.toContain('-webkit-font-smoothing');
    expect(css).not.toContain('-moz-osx-font-smoothing');
    expect(css).not.toContain('border-left: 2px solid var(--border-strong)');

    const ruleOf = (selector: string): string => {
      const start = css.indexOf(`${selector} {`);
      expect(start, selector).toBeGreaterThanOrEqual(0);
      const end = css.indexOf('}', start);
      return css.slice(start, end);
    };

    const strongRule = ruleOf('.md-content strong');
    expect(strongRule).toContain('font-weight: 600;');
    expect(strongRule).toContain('color: #111827;');

    const inlineCodeRule = ruleOf('.md-inline-code');
    expect(inlineCodeRule).toContain('border: none;');
    expect(inlineCodeRule).toContain('background: rgba(15, 23, 42, 0.048);');
    expect(inlineCodeRule).toContain('padding: 1.5px 5.5px;');
    expect(inlineCodeRule).toContain('font-weight: 400;');

    const mentionRule = ruleOf('.mesh-mention');
    expect(mentionRule).toContain('display: inline;');
    expect(mentionRule).toContain('padding: 0 2px;');
    expect(mentionRule).toContain('background: transparent;');
    expect(mentionRule).toContain('color: #4f46e5;');
    expect(mentionRule).toContain('font-weight: 500;');
    expect(mentionRule).toContain('font-family: inherit;');
    expect(mentionRule).toContain('font-size: inherit;');

    const mentionSpecialRule = ruleOf('.mesh-mention.special');
    expect(mentionSpecialRule).toContain('background: transparent;');
    expect(mentionSpecialRule).toContain('color: #b45309;');

    const composerRule = ruleOf('.orca-composer-box');
    expect(composerRule).toContain('border-radius: 14px;');
    expect(composerRule).toContain('border: 1px solid rgba(15, 23, 42, 0.1);');
    expect(composerRule).toContain('box-shadow: 0 2px 10px rgba(15, 23, 42, 0.04);');

    const finalReportRule = ruleOf('.orca-final-report .orca-msg-body');
    expect(finalReportRule).toContain('padding: 4px 0;');
    expect(finalReportRule).toContain('font-size: 14.5px;');
    expect(finalReportRule).toContain('line-height: 1.85;');
    expect(finalReportRule).toContain('letter-spacing: 0.015em;');
    expect(finalReportRule).not.toContain('border-left');
  });

  it('removed legacy workflow desktop components, libs, tests and daemon workflow files', async () => {
    for (const rel of [
      'components/AgentCommsPanel.tsx',
      'components/AssistanceModal.tsx',
      'components/CoordinatorPanel.tsx',
      'components/ProfilingCharts.tsx',
      'components/Stage1SpecPanel.tsx',
      'components/Stage2WorkbenchPanel.tsx',
      'components/Stage3DeliveryPanel.tsx',
      'components/StageAgentChat.tsx',
      'lib/collaboration-inbox.ts',
      'lib/stage2-snapshot-gate.ts',
      'lib/task-inputs.ts',
    ]) {
      await expect(fs.access(path.join(rendererDir, rel))).rejects.toThrow();
    }
    for (const rel of [
      'collaboration-inbox.test.ts',
      'stage2-snapshot-gate.test.ts',
      'task-inputs.test.ts',
    ]) {
      await expect(fs.access(path.join(desktopDir, 'test', rel))).rejects.toThrow();
    }
    for (const rel of ['benchmark-runner.ts', 'collaboration-service.ts', 'coordinator-reporter.ts']) {
      await expect(fs.access(path.join(daemonSrcDir, rel))).rejects.toThrow();
    }
  });
});
