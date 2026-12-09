import { X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { formatStrategyDisplayName, formatStrategyShort } from '../lib/formatters';
import type {
  ConnectionState,
  DetectedHarnessInfo,
  DetectedModelInfo,
  RoleHarnessBinding,
  RuntimeProfile,
  SystemInfoResult,
  SystemListDirectoriesResult,
  TaskCreateParams,
} from '../lib/rpc-client';
import { selectDirectoryWithBridge } from '../lib/desktop-bridge';
import { budgetFromDefaults, mergeRoleDefaults, type RoleFormValue } from '../lib/task-form-defaults';
import { parseInitialInputsText } from '../lib/task-inputs';

export { parseInitialInputsText };

export interface CreateTaskModalProps {
  open: boolean;
  systemInfo?: SystemInfoResult;
  connectionState?: ConnectionState;
  daemonUrl?: string;
  onClose: () => void;
  onCreate: (params: TaskCreateParams) => Promise<void>;
  onRefreshHarnesses?: () => Promise<void>;
  onListDirectories?: (path?: string) => Promise<SystemListDirectoriesResult>;
}

type AgentRoleKey =
  | 'coordinator'
  | 'stage1_design'
  | 'stage2_leader'
  | 'stage2_subagent'
  | 'stage3_verify';

const ROLE_LABELS: Record<AgentRoleKey, string> = {
  coordinator: '总控汇报 (Coordinator)',
  stage1_design: '规格设计 (Stage 1)',
  stage2_leader: '主控决策 (Stage 2 Leader)',
  stage2_subagent: '算子执行 (Stage 2 Subagent)',
  stage3_verify: '验收审计 (Stage 3)',
};

const DEFAULT_FALLBACK_BINDINGS: Record<AgentRoleKey, RoleFormValue> = {
  coordinator: { presetId: 'claude-code', model: '', reasoningEffort: '' },
  stage1_design: { presetId: 'claude-code', model: '', reasoningEffort: '' },
  stage2_leader: { presetId: 'direct-llm-api', model: '', reasoningEffort: '' },
  stage2_subagent: { presetId: 'qoder', model: '', reasoningEffort: '' },
  stage3_verify: { presetId: 'workbuddy', model: '', reasoningEffort: '' },
};

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  low: 'low · 低',
  medium: 'medium · 中',
  high: 'high · 高',
  xhigh: 'xhigh · 极高',
  max: 'max · 最大',
  ultra: 'ultra · 极限',
};

const STRATEGY_OPTION_LABELS: Readonly<Record<string, string>> = {
  'leader-subagent-dual-loop': '双循环多分支（Dual-Loop）',
  'forge-ascend-loop': 'ForgeKernel（M0 架构优先）',
};

const STRATEGY_DESCRIPTIONS: Readonly<Record<string, string>> = {
  'leader-subagent-dual-loop': 'Leader 决策 + 多分支并行探索 + RAG',
  'forge-ascend-loop': 'M0 架构硬冻结 + 黑盒封存跨代进化',
};

export function CreateTaskModal({
  open,
  systemInfo,
  connectionState,
  daemonUrl,
  onClose,
  onCreate,
  onRefreshHarnesses,
  onListDirectories,
}: CreateTaskModalProps) {
  const [operatorName, setOperatorName] = useState('');
  const [requirementPrompt, setRequirementPrompt] = useState('');
  const [workspaceDir, setWorkspaceDir] = useState('');
  const [directoryPickerOpen, setDirectoryPickerOpen] = useState(false);
  const [directoryListing, setDirectoryListing] = useState<
    SystemListDirectoriesResult | undefined
  >();
  const [directoryLoading, setDirectoryLoading] = useState(false);
  const [directoryError, setDirectoryError] = useState<string | null>(null);
  const [refreshingHarnesses, setRefreshingHarnesses] = useState(false);
  const [customModelRoles, setCustomModelRoles] = useState<
    Partial<Record<AgentRoleKey, boolean>>
  >({});
  const [stage2StrategyId, setStage2StrategyId] = useState('leader-subagent-dual-loop');
  const [enableOuterLoop, setEnableOuterLoop] = useState(true);
  const [enableRag, setEnableRag] = useState(true);
  const [enableStageSkills, setEnableStageSkills] = useState(true);
  const [stagnationWindowW, setStagnationWindowW] = useState(2);
  const [parallelBranches, setParallelBranches] = useState(1);
  const [enableMultiFidelity, setEnableMultiFidelity] = useState(true);
  const [enableFailureTriage, setEnableFailureTriage] = useState(true);
  const [enableCrossBranchCrossover, setEnableCrossBranchCrossover] = useState(true);
  const [enableM0AuditOnGreen, setEnableM0AuditOnGreen] = useState(true);
  const [referenceMode, setReferenceMode] = useState<'source' | 'blackbox'>('source');
  const [generationStartMode, setGenerationStartMode] = useState<'clean-slate' | 'warm-start'>(
    'clean-slate',
  );
  const [maxGenerations, setMaxGenerations] = useState(3);
  const [enableM0HardFreeze, setEnableM0HardFreeze] = useState(true);
  const [enableCompanionPackageExemption, setEnableCompanionPackageExemption] = useState(true);
  const [maxEvals, setMaxEvals] = useState(24);
  const [maxBranchesK, setMaxBranchesK] = useState(4);
  const [maxWallClockSec, setMaxWallClockSec] = useState(300);
  const [deliveryKind, setDeliveryKind] = useState<'budget_optimal' | 'explicit_target'>(
    'budget_optimal',
  );
  const [targetSpeedup, setTargetSpeedup] = useState(2.5);
  const [targetLatencyUs, setTargetLatencyUs] = useState('');
  const [roleConfig, setRoleConfig] = useState<Record<AgentRoleKey, RoleFormValue>>(
    DEFAULT_FALLBACK_BINDINGS,
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editedRolesRef = useRef(false);
  const editedBudgetRef = useRef(false);
  const wasOpenRef = useRef(false);
  const systemInfoRef = useRef(systemInfo);
  systemInfoRef.current = systemInfo;

  const applyRoleDefaults = (info: SystemInfoResult) => {
    setRoleConfig((prev) => mergeRoleDefaults(prev, info.defaultRoleBindings, false));
  };

  const applyBudgetDefaults = (info: SystemInfoResult) => {
    const next = budgetFromDefaults(info.defaultBudgetLimit);
    setMaxEvals(next.maxEvals);
    setMaxBranchesK(next.maxBranchesK);
    setMaxWallClockSec(next.maxWallClockSec);
  };

  // A new open session starts from daemon defaults, then tracks user edits.
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      editedRolesRef.current = false;
      editedBudgetRef.current = false;
      const info = systemInfoRef.current;
      if (info) {
        applyRoleDefaults(info);
        applyBudgetDefaults(info);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Late system.info responses only fill fields the user has not edited.
  useEffect(() => {
    if (!open || !systemInfo) return;
    if (!editedRolesRef.current) {
      applyRoleDefaults(systemInfo);
    }
    if (!editedBudgetRef.current) {
      applyBudgetDefaults(systemInfo);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [systemInfo, open]);

  if (!open) return null;

  const presets: RuntimeProfile[] = systemInfo?.harnessPresets ?? [
    { profileId: 'antigravity', displayName: 'Antigravity', protocolDriver: 'acp', fixedArgs: [], blockedArgs: [] },
    { profileId: 'codex-exec', displayName: 'Codex Exec', protocolDriver: 'jsonl-cli', fixedArgs: [], blockedArgs: [] },
    { profileId: 'claude-code', displayName: 'Claude Code', protocolDriver: 'stream-json', fixedArgs: [], blockedArgs: [] },
    { profileId: 'qoder', displayName: 'Qoder CLI', protocolDriver: 'acp', fixedArgs: [], blockedArgs: [] },
    { profileId: 'workbuddy', displayName: 'WorkBuddy CLI', protocolDriver: 'acp', fixedArgs: [], blockedArgs: [] },
    { profileId: 'direct-llm-api', displayName: 'Direct LLM API', protocolDriver: 'direct-llm-api', fixedArgs: [], blockedArgs: [] },
  ];

  const detectedHarnesses: DetectedHarnessInfo[] = systemInfo?.detectedHarnesses ?? [];
  const availableHarnesses = detectedHarnesses.filter((h) => h.available);
  const detectedByProfile = new Map(
    detectedHarnesses.map((detected) => [detected.profileId, detected]),
  );
  const rolePresets = (role: AgentRoleKey): RuntimeProfile[] => {
    const selected = roleConfig[role]?.presetId;
    if (selected && !presets.some((preset) => preset.profileId === selected)) {
      const detected = detectedByProfile.get(selected);
      if (detected) {
        return [
          ...presets,
          {
            profileId: detected.profileId,
            displayName: detected.displayName,
            protocolDriver: detected.protocolDriver,
            fixedArgs: [],
            blockedArgs: [],
          },
        ];
      }
    }
    return presets;
  };
  const handleRefreshHarnesses = async () => {
    if (!onRefreshHarnesses) return;
    setRefreshingHarnesses(true);
    try {
      await onRefreshHarnesses();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshingHarnesses(false);
    }
  };

  const strategies = systemInfo?.stage2Strategies ?? [
    {
      id: 'leader-subagent-dual-loop',
      displayName: '双循环多分支',
      version: '0.1.0',
    },
    {
      id: 'forge-ascend-loop',
      displayName: 'ForgeKernel M0 DAG 架构优先 (Roofline + RAG)',
      version: '0.1.0',
    },
  ];

  const selectedStrategyInfo = systemInfo?.stage2Strategies.find(
    (strategy) => strategy.id === stage2StrategyId,
  );
  const supportsParallelBranches =
    selectedStrategyInfo?.execution?.parallelBranches ?? true;
  const supportsMultiFidelity = selectedStrategyInfo?.execution?.multiFidelity ?? true;
  const stageSkillList = systemInfo?.stageSkills ?? [];
  const stageSkillCounts = {
    stage1: stageSkillList.filter((s) => s.stages.includes('stage1')).length,
    stage2: stageSkillList.filter((s) => s.stages.some((stage) => stage.startsWith('stage2'))).length,
    stage3: stageSkillList.filter((s) => s.stages.includes('stage3')).length,
  };
  const stageSkillOverview =
    stageSkillList.length === 0
      ? '未发现可用 Skill'
      : `可用 ${stageSkillList.length} 个 · Stage1 ${stageSkillCounts.stage1} / Stage2 ${stageSkillCounts.stage2} / Stage3 ${stageSkillCounts.stage3} · ${stageSkillList
          .slice(0, 3)
          .map((s) => s.name)
          .join('、')}${stageSkillList.length > 3 ? '…' : ''}`;

  const clampedParallelBranches = Math.min(6, Math.max(1, Math.round(parallelBranches || 1)));
  const clampedWindowW = Math.max(1, Math.round(stagnationWindowW || 2));
  const isForgeAscend = stage2StrategyId === 'forge-ascend-loop';
  const daemonOffline = !systemInfo || connectionState === 'disconnected';

  const loadDirectory = async (targetPath?: string): Promise<void> => {
    if (!onListDirectories) {
      setDirectoryError('当前环境没有目录浏览接口，请直接输入工作目录路径。');
      return;
    }
    setDirectoryLoading(true);
    setDirectoryError(null);
    try {
      const listing = await onListDirectories(targetPath);
      setDirectoryListing(listing);
    } catch (err) {
      setDirectoryError(err instanceof Error ? err.message : String(err));
    } finally {
      setDirectoryLoading(false);
    }
  };

  const handleBrowseDirectory = async (): Promise<void> => {
    const defaultPath = workspaceDir.trim() || systemInfo?.homeDir;
    const selected = await selectDirectoryWithBridge(defaultPath);
    if (selected === undefined) {
      setDirectoryPickerOpen(true);
      await loadDirectory(defaultPath);
      return;
    }
    if (selected !== null) {
      setWorkspaceDir(selected);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!operatorName.trim() || !requirementPrompt.trim()) {
      setError('请填写算子名称与数学需求描述。');
      return;
    }

    const roleBindings: RoleHarnessBinding[] = (Object.keys(roleConfig) as AgentRoleKey[]).map(
      (role) => {
        const cfg = roleConfig[role];
        const preset = presets.find((p) => p.profileId === cfg.presetId);
        return {
          role,
          instanceId: `${role}-${cfg.presetId}`,
          presetId: cfg.presetId,
          ...(preset ? { protocolDriver: preset.protocolDriver } : {}),
          ...(cfg.model.trim() ? { model: cfg.model.trim() } : {}),
          ...(cfg.reasoningEffort.trim()
            ? { reasoningEffort: cfg.reasoningEffort.trim() }
            : {}),
        };
      },
    );

    const parsedLatency = Number(targetLatencyUs);
    const deliveryMode =
      deliveryKind === 'explicit_target'
        ? {
            kind: 'explicit_target' as const,
            ...(targetSpeedup > 0 ? { targetSpeedup } : {}),
            ...(targetLatencyUs.trim() && Number.isFinite(parsedLatency) && parsedLatency > 0
              ? { targetLatencyUs: parsedLatency }
              : {}),
          }
        : { kind: 'budget_optimal' as const };

    const strategyOptions: Record<string, unknown> = {
      ...(supportsParallelBranches
        ? { parallelBranches: clampedParallelBranches }
        : {}),
      ...(supportsMultiFidelity ? { enableMultiFidelity } : {}),
      enableFailureTriage,
      enableCrossBranchCrossover,
      ...(isForgeAscend
        ? {
            referenceMode,
            generationStartMode,
            maxGenerations: Math.min(6, Math.max(1, Math.round(maxGenerations || 3))),
            enableM0HardFreeze,
            enableM0AuditOnGreen,
            enableCompanionPackageExemption,
          }
        : {}),
    };

    setSubmitting(true);
    try {
      await onCreate({
        operatorName: operatorName.trim(),
        requirementPrompt: requirementPrompt.trim(),
        ...(workspaceDir.trim() ? { workspaceDir: workspaceDir.trim() } : {}),
        stage2StrategyId,
        roleBindings,
        enableOuterLoop,
        enableRag,
        enableStageSkills,
        stagnationWindowW: clampedWindowW,
        ...(supportsParallelBranches
          ? { parallelBranches: clampedParallelBranches }
          : {}),
        ...(supportsMultiFidelity ? { enableMultiFidelity } : {}),
        enableFailureTriage,
        enableCrossBranchCrossover,
        ...(isForgeAscend
          ? {
              enableM0AuditOnGreen,
              enableCompanionPackageExemption,
            }
          : {}),
        strategyOptions,
        budgetLimit: {
          maxEvals: Math.max(1, maxEvals),
          maxBranchesK: Math.max(1, maxBranchesK),
          maxWallClockMs: Math.max(10_000, maxWallClockSec * 1000),
        },
        deliveryMode,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="新建任务">
      <div className="modal-card">
        <div className="modal-header">
          <span style={{ fontWeight: 600, fontSize: 14, color: '#0d0d0d' }}>新建算子任务</span>
          <button type="button" className="ghost-btn" onClick={onClose} aria-label="关闭">
            <X size={15} />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)}>
          <div className="modal-body">
            {error && <div className="banner-error">{error}</div>}
            {daemonOffline && (
              <div className="banner-error" style={{ fontWeight: 500 }}>
                当前未连接到后端 Daemon（{daemonUrl ?? 'http://127.0.0.1:4210'}），因此无法检测本机
                Harness、模型与 Skill。请先在终端启动 npm run dev:daemon:demo 后刷新。
              </div>
            )}

            <div className="modal-op-grid">
              <div>
                <label className="form-label">算子名称</label>
                <input
                  className="input mono"
                  value={operatorName}
                  onChange={(e) => setOperatorName(e.target.value)}
                  placeholder="例如：Softmax、RmsNorm 或自定义算子名称"
                  required
                />
              </div>
            </div>

            <div>
              <label className="form-label">工作目录</label>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  className="input mono"
                  style={{ flex: 1 }}
                  value={workspaceDir}
                  onChange={(e) => setWorkspaceDir(e.target.value)}
                  placeholder={`留空使用默认工作目录 (${systemInfo?.homeDir ?? '~/.multiops'})`}
                />
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void handleBrowseDirectory()}
                >
                  浏览…
                </button>
              </div>
              {directoryPickerOpen && (
                <div className="directory-picker">
                  <div className="directory-picker-head">
                    <span className="mono" style={{ fontSize: 11 }}>
                      {directoryListing?.currentPath ?? workspaceDir ?? '选择工作目录'}
                    </span>
                    <button
                      type="button"
                      className="ghost-btn"
                      onClick={() => setDirectoryPickerOpen(false)}
                    >
                      关闭
                    </button>
                  </div>
                  <div className="directory-picker-roots">
                    {(directoryListing?.roots ?? []).map((root) => (
                      <button
                        key={root}
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void loadDirectory(root)}
                      >
                        {root}
                      </button>
                    ))}
                    {directoryListing?.parentPath && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void loadDirectory(directoryListing.parentPath)}
                      >
                        上级
                      </button>
                    )}
                  </div>
                  <div className="directory-picker-list">
                    {directoryLoading ? (
                      <div className="text-muted" style={{ fontSize: 11 }}>
                        加载中…
                      </div>
                    ) : directoryListing?.directories.length ? (
                      directoryListing.directories.map((entry) => (
                        <button
                          key={entry.path}
                          type="button"
                          className="directory-picker-entry"
                          onClick={() => void loadDirectory(entry.path)}
                        >
                          {entry.name}
                        </button>
                      ))
                    ) : (
                      <div className="text-muted" style={{ fontSize: 11 }}>
                        当前目录没有子目录
                      </div>
                    )}
                  </div>
                  {directoryError && <div className="banner-error">{directoryError}</div>}
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={!directoryListing}
                    onClick={() => {
                      if (directoryListing) {
                        setWorkspaceDir(directoryListing.currentPath);
                        setDirectoryPickerOpen(false);
                      }
                    }}
                  >
                    选择当前目录
                  </button>
                </div>
              )}
            </div>

            <div>
              <label className="form-label">数学规格与需求描述</label>
              <textarea
                className="textarea"
                rows={4}
                value={requirementPrompt}
                onChange={(e) => setRequirementPrompt(e.target.value)}
                placeholder="请描述算子数学公式、输入输出精度（如 FP16/BF16/FP32）、典型与尾块形状、边界约束等..."
                required
              />
            </div>

            <div className="modal-section">
              <div className="modal-section-title role-section-title">
                <span>5 角色异构 Harness 与模型配置{daemonOffline ? '（未连接后端）' : ''}</span>
                <button
                  type="button"
                  className="ghost-btn"
                  onClick={() => void handleRefreshHarnesses()}
                  disabled={refreshingHarnesses || !onRefreshHarnesses || daemonOffline}
                >
                  {refreshingHarnesses ? '探测本机 CLI 与模型中…' : '重新检测'}
                </button>
              </div>
              {availableHarnesses.length > 0 && (
                <div className="role-detected-summary">
                  {availableHarnesses
                    .map((harness) => {
                      const modelLabel = harness.defaultModel
                        ? `默认 ${harness.defaultModel}`
                        : `${harness.models.length} 个模型`;
                      return `${harness.displayName}（${modelLabel}）`;
                    })
                    .join(' · ')}
                </div>
              )}
              <div className="role-config-grid">
                {(Object.keys(ROLE_LABELS) as AgentRoleKey[]).map((role) => {
                  const cfg = roleConfig[role];
                  const detected = detectedByProfile.get(cfg.presetId);
                  const models: DetectedModelInfo[] = detected?.models ?? [];
                  const knownModel = models.some((model) => model.id === cfg.model);
                  const isCustomModel =
                    customModelRoles[role] ?? (cfg.model !== '' && !knownModel);
                  const effectiveModelId = cfg.model || detected?.defaultModel || '';
                  const selectedModel = models.find(
                    (model) => model.id === effectiveModelId,
                  );
                  const effortOptions =
                    selectedModel?.supportedReasoningEfforts ??
                    detected?.supportedReasoningEfforts ??
                    [];
                  const defaultEffort =
                    selectedModel?.reasoningEffort ??
                    detected?.defaultReasoningEffort ??
                    '不覆盖';
                  const unsupportedEffortText =
                    cfg.presetId === 'antigravity'
                      ? '随模型内置'
                      : '不支持单独设置';
                  const harnessOptions = rolePresets(role);
                  const renderHarnessOption = (preset: RuntimeProfile) => {
                    const info = detectedByProfile.get(preset.profileId);
                    const modelCount = info?.models.length ?? 0;
                    const suffix = info?.defaultModel
                      ? ` · 默认 ${info.defaultModel}`
                      : modelCount > 0
                        ? ` · ${modelCount} 模型`
                        : '';
                    return (
                      <option key={preset.profileId} value={preset.profileId}>
                        {preset.profileId} · {preset.displayName ?? preset.profileId}
                        {suffix}
                      </option>
                    );
                  };
                  return (
                    <div key={role} className="role-config-row">
                      <span className="role-config-label">{ROLE_LABELS[role]}</span>
                      <select
                        className="select mono"
                        value={cfg.presetId}
                        onChange={(e) => {
                          editedRolesRef.current = true;
                          const presetId = e.target.value;
                          setRoleConfig((prev) => ({
                            ...prev,
                            [role]: { presetId, model: '', reasoningEffort: '' },
                          }));
                          setCustomModelRoles((prev) => ({ ...prev, [role]: false }));
                        }}
                      >
                        {availableHarnesses.length > 0 && (
                          <optgroup label="本机已检测到可用">
                            {harnessOptions
                              .filter((preset) => detectedByProfile.get(preset.profileId)?.available)
                              .map(renderHarnessOption)}
                          </optgroup>
                        )}
                        <optgroup label="其他预设（未检测到本机 CLI）">
                          {harnessOptions
                            .filter((preset) => !detectedByProfile.get(preset.profileId)?.available)
                            .map(renderHarnessOption)}
                        </optgroup>
                      </select>
                      <div className="model-picker">
                        <select
                          className="select mono"
                          value={isCustomModel ? '__custom__' : cfg.model}
                          onChange={(e) => {
                            editedRolesRef.current = true;
                            const value = e.target.value;
                            const nextModel = value === '__custom__' ? cfg.model : value;
                            const nextModelForEffort =
                              value === '' ? detected?.defaultModel ?? '' : nextModel;
                            const nextSelected = models.find(
                              (model) => model.id === nextModelForEffort,
                            );
                            const nextEfforts =
                              nextSelected?.supportedReasoningEfforts ??
                              detected?.supportedReasoningEfforts ??
                              [];
                            const nextEffort =
                              cfg.reasoningEffort &&
                              nextEfforts.includes(cfg.reasoningEffort)
                                ? cfg.reasoningEffort
                                : '';
                            if (value === '__custom__') {
                              setCustomModelRoles((prev) => ({ ...prev, [role]: true }));
                            } else {
                              setCustomModelRoles((prev) => ({ ...prev, [role]: false }));
                            }
                            setRoleConfig((prev) => ({
                              ...prev,
                              [role]: {
                                ...prev[role],
                                model: nextModel,
                                reasoningEffort: nextEffort,
                              },
                            }));
                          }}
                        >
                          <option value="">
                            跟随 CLI 默认（{detected?.defaultModel ?? '不覆盖'}）
                          </option>
                          {models.map((model) => (
                            <option key={model.id} value={model.id}>
                              {model.id}
                              {model.label &&
                              model.label !== model.id &&
                              !model.label.includes(model.id)
                                ? ` · ${model.label}`
                                : ''}
                              {model.isDefault ? ' (默认)' : model.source === 'config' ? ' (配置)' : ''}
                            </option>
                          ))}
                          <option value="__custom__">自定义模型 ID...</option>
                        </select>
                        {isCustomModel && (
                          <input
                            className="input mono"
                            value={cfg.model}
                            onChange={(e) => {
                              editedRolesRef.current = true;
                              setRoleConfig((prev) => ({
                                ...prev,
                                [role]: { ...prev[role], model: e.target.value },
                              }));
                            }}
                            placeholder="输入任意模型 ID"
                          />
                        )}
                      </div>
                      <div className="role-effort-picker">
                        {effortOptions.length > 0 ? (
                          <select
                            className="select mono"
                            value={cfg.reasoningEffort}
                            onChange={(e) => {
                              editedRolesRef.current = true;
                              setRoleConfig((prev) => ({
                                ...prev,
                                [role]: {
                                  ...prev[role],
                                  reasoningEffort: e.target.value,
                                },
                              }));
                            }}
                            title={`可选思考强度；默认 ${defaultEffort}`}
                          >
                            <option value="">默认（{defaultEffort}）</option>
                            {effortOptions.map((effort) => (
                              <option key={effort} value={effort}>
                                {EFFORT_LABELS[effort] ?? effort}
                              </option>
                            ))}
                            {cfg.reasoningEffort &&
                              !effortOptions.includes(cfg.reasoningEffort) && (
                                <option value={cfg.reasoningEffort}>
                                  {EFFORT_LABELS[cfg.reasoningEffort] ??
                                    cfg.reasoningEffort}
                                </option>
                              )}
                          </select>
                        ) : (
                          <select
                            className="select mono"
                            value={cfg.reasoningEffort}
                            disabled
                            title={unsupportedEffortText}
                          >
                            <option value={cfg.reasoningEffort}>
                              {unsupportedEffortText}
                            </option>
                          </select>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <details className="clean-details">
              <summary>
                <span>策略与预算</span>
                <span className="mono text-muted" style={{ fontSize: 11 }}>
                  {(STRATEGY_OPTION_LABELS[stage2StrategyId] ?? formatStrategyShort(stage2StrategyId)).split('（')[0]} · {maxEvals} 次评测 · {maxWallClockSec}s
                </span>
              </summary>
              <div className="clean-details-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div className="grid-2">
                  <div>
                    <label className="form-label">自迭代策略</label>
                    <select
                      className="select"
                      value={stage2StrategyId}
                      onChange={(e) => setStage2StrategyId(e.target.value)}
                    >
                      {strategies.map((s) => (
                        <option key={s.id} value={s.id}>
                          {STRATEGY_OPTION_LABELS[s.id] ??
                            `${s.id} · ${formatStrategyDisplayName(s.id, s.displayName)}`}
                        </option>
                      ))}
                    </select>
                    <div className="text-muted" style={{ fontSize: 11, marginTop: 4 }}>
                      {STRATEGY_DESCRIPTIONS[stage2StrategyId] ?? ''}
                    </div>
                  </div>
                  <div>
                    <label className="form-label">交付模式</label>
                    <select
                      className="select"
                      value={deliveryKind}
                      onChange={(e) =>
                        setDeliveryKind(e.target.value as 'budget_optimal' | 'explicit_target')
                      }
                    >
                      <option value="budget_optimal">预算内求最优（默认）</option>
                      <option value="explicit_target">达标即交付（指定目标加速比/耗时）</option>
                    </select>
                    {deliveryKind === 'explicit_target' && (
                      <div className="grid-2" style={{ marginTop: 6 }}>
                        <input
                          className="input mono"
                          type="number"
                          min={1}
                          step={0.1}
                          value={targetSpeedup}
                          onChange={(e) => setTargetSpeedup(Number(e.target.value) || 1)}
                          placeholder="目标加速比"
                        />
                        <input
                          className="input mono"
                          type="number"
                          min={0}
                          value={targetLatencyUs}
                          onChange={(e) => setTargetLatencyUs(e.target.value)}
                          placeholder="目标 μs（可选）"
                        />
                      </div>
                    )}
                  </div>
                </div>

                <div className="grid-3">
                  <div>
                    <label className="form-label">评测次数上限</label>
                    <input
                      className="input mono"
                      type="number"
                      min={1}
                      value={maxEvals}
                      onChange={(e) => setMaxEvals(Number(e.target.value) || 1)}
                    />
                  </div>
                  <div>
                    <label className="form-label">超时 (s)</label>
                    <input
                      className="input mono"
                      type="number"
                      min={10}
                      value={maxWallClockSec}
                      onChange={(e) => setMaxWallClockSec(Number(e.target.value) || 10)}
                    />
                  </div>
                  <div>
                    <label className="form-label">并行分支数 (1–6)</label>
                    <input
                      className="input mono"
                      type="number"
                      min={1}
                      max={6}
                      value={parallelBranches}
                      onChange={(e) => setParallelBranches(Number(e.target.value) || 1)}
                      disabled={!supportsParallelBranches}
                    />
                  </div>
                </div>

                {isForgeAscend && (
                  <div className="grid-3">
                    <div>
                      <label className="form-label">Teacher 参考模式</label>
                      <select
                        className="select"
                        value={referenceMode}
                        onChange={(e) =>
                          setReferenceMode(e.target.value === 'blackbox' ? 'blackbox' : 'source')
                        }
                      >
                        <option value="source">允许读源码 / Student 黑盒</option>
                        <option value="blackbox">全员黑盒（仅二进制 + 证据）</option>
                      </select>
                    </div>
                    <div>
                      <label className="form-label">跨代起点</label>
                      <select
                        className="select"
                        value={generationStartMode}
                        onChange={(e) =>
                          setGenerationStartMode(
                            e.target.value === 'warm-start' ? 'warm-start' : 'clean-slate',
                          )
                        }
                      >
                        <option value="clean-slate">空骨架从零重写</option>
                        <option value="warm-start">从上代最佳分叉</option>
                      </select>
                    </div>
                    <div>
                      <label className="form-label">最大进化代数 (1–6)</label>
                      <input
                        className="input mono"
                        type="number"
                        min={1}
                        max={6}
                        value={maxGenerations}
                        onChange={(e) =>
                          setMaxGenerations(Math.min(6, Math.max(1, Number(e.target.value) || 1)))
                        }
                      />
                    </div>
                  </div>
                )}
              </div>
            </details>

            <details className="clean-details">
              <summary>
                <span>专家与消融开关（默认已调优，一般无需修改）</span>
                <span className="mono text-muted" style={{ fontSize: 11 }}>
                  W={clampedWindowW} · K={maxBranchesK}
                </span>
              </summary>
              <div className="clean-details-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div className="grid-2">
                  <div>
                    <label className="form-label">停滞窗口 W</label>
                    <input
                      className="input mono"
                      type="number"
                      min={1}
                      value={stagnationWindowW}
                      onChange={(e) => setStagnationWindowW(Number(e.target.value) || 1)}
                    />
                  </div>
                  <div>
                    <label className="form-label">分支上限 K_max</label>
                    <input
                      className="input mono"
                      type="number"
                      min={1}
                      value={maxBranchesK}
                      onChange={(e) => setMaxBranchesK(Number(e.target.value) || 1)}
                    />
                  </div>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  {supportsMultiFidelity && (
                    <label className="modal-check-label">
                      <input
                        type="checkbox"
                        checked={enableMultiFidelity}
                        onChange={(e) => setEnableMultiFidelity(e.target.checked)}
                      />
                      多保真早停
                    </label>
                  )}
                  <label className="modal-check-label">
                    <input
                      type="checkbox"
                      checked={enableFailureTriage}
                      onChange={(e) => setEnableFailureTriage(e.target.checked)}
                    />
                    DRDebug 分诊
                  </label>
                  <label className="modal-check-label">
                    <input
                      type="checkbox"
                      checked={enableCrossBranchCrossover}
                      onChange={(e) => setEnableCrossBranchCrossover(e.target.checked)}
                    />
                    跨分支经验交叉
                  </label>
                  <label className="modal-check-label">
                    <input
                      type="checkbox"
                      checked={enableOuterLoop}
                      onChange={(e) => setEnableOuterLoop(e.target.checked)}
                    />
                    外循环重构
                  </label>
                  <label className="modal-check-label">
                    <input
                      type="checkbox"
                      checked={enableRag}
                      onChange={(e) => setEnableRag(e.target.checked)}
                    />
                    本地混合 RAG
                  </label>
                  <label className="modal-check-label">
                    <input
                      type="checkbox"
                      checked={enableStageSkills}
                      onChange={(e) => setEnableStageSkills(e.target.checked)}
                    />
                    按阶段加载参考知识
                  </label>
                  {isForgeAscend && (
                    <>
                      <label className="modal-check-label">
                        <input
                          type="checkbox"
                          checked={enableM0HardFreeze}
                          onChange={(e) => setEnableM0HardFreeze(e.target.checked)}
                        />
                        M0 架构硬冻结
                      </label>
                      <label className="modal-check-label">
                        <input
                          type="checkbox"
                          checked={enableM0AuditOnGreen}
                          onChange={(e) => setEnableM0AuditOnGreen(e.target.checked)}
                        />
                        M0 绿灯架构审计
                      </label>
                      <label className="modal-check-label">
                        <input
                          type="checkbox"
                          checked={enableCompanionPackageExemption}
                          onChange={(e) => setEnableCompanionPackageExemption(e.target.checked)}
                        />
                        伴生工程豁免
                      </label>
                    </>
                  )}
                </div>
                <div
                  className="mono text-muted"
                  style={{ fontSize: 11, lineHeight: 1.5, wordBreak: 'break-word' }}
                  title={stageSkillList.map((s) => s.sourcePath).join('\n')}
                >
                  {daemonOffline ? '后端未连接，无法加载 Skill' : stageSkillOverview}
                </div>
              </div>
            </details>
          </div>

          <div className="modal-footer">
            <button type="button" className="btn" onClick={onClose} disabled={submitting}>
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={submitting}
            >
              {submitting ? '创建中...' : '创建任务'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
