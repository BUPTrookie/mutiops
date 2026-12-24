import { X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type {
  DetectedHarnessInfo,
  DetectedModelInfo,
  MeshRoleProfile,
  MeshWorkspaceMode,
  ProjectMemberPermissions,
  RuntimeProfile,
  SystemInfoResult,
} from '../lib/rpc-client';
import { mergeRoleDefaults, type RoleFormValue } from '../lib/task-form-defaults';

export interface MeshSpawnInput {
  agentId: string;
  roleSummary: string;
  brief: string;
  harnessPresetId?: string;
  model?: string;
  reasoningEffort?: string;
  branchId?: string;
  roleProfile?: MeshRoleProfile;
  workspaceMode?: MeshWorkspaceMode;
  permissions?: ProjectMemberPermissions;
}

export interface MeshSpawnModalProps {
  open: boolean;
  systemInfo?: SystemInfoResult;
  existingAgentIds: string[];
  onClose: () => void;
  onSubmit: (input: MeshSpawnInput) => Promise<void>;
}

const FALLBACK_PRESETS: RuntimeProfile[] = [
  { profileId: 'antigravity', displayName: 'Antigravity', protocolDriver: 'acp', fixedArgs: [], blockedArgs: [] },
  { profileId: 'codex-exec', displayName: 'Codex Exec', protocolDriver: 'jsonl-cli', fixedArgs: [], blockedArgs: [] },
  { profileId: 'claude-code', displayName: 'Claude Code', protocolDriver: 'stream-json', fixedArgs: [], blockedArgs: [] },
  { profileId: 'qoder', displayName: 'Qoder CLI', protocolDriver: 'acp', fixedArgs: [], blockedArgs: [] },
  { profileId: 'workbuddy', displayName: 'WorkBuddy CLI', protocolDriver: 'acp', fixedArgs: [], blockedArgs: [] },
  { profileId: 'direct-llm-api', displayName: 'Direct LLM API', protocolDriver: 'direct-llm-api', fixedArgs: [], blockedArgs: [] },
];

const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

interface RoleProfileOption {
  id: MeshRoleProfile;
  label: string;
  workspaceMode: MeshWorkspaceMode;
  permissions: ProjectMemberPermissions;
}

const ROLE_PROFILE_OPTIONS: RoleProfileOption[] = [
  {
    id: 'coder',
    label: 'coder · 算子执行',
    workspaceMode: 'isolated',
    permissions: {
      canSpawn: false,
      canFreezeSpec: false,
      canDeliver: false,
      canInitWorkspace: true,
      canBuildVerify: true,
      canSealBaseline: false,
      canRecordRag: true,
      workspaceWrite: true,
      isolationLevel: 'blackbox',
    },
  },
  {
    id: 'leader',
    label: 'leader · 优化主控',
    workspaceMode: 'inherit',
    permissions: {
      canSpawn: true,
      canFreezeSpec: false,
      canDeliver: false,
      canInitWorkspace: false,
      canBuildVerify: true,
      canSealBaseline: true,
      canRecordRag: true,
      workspaceWrite: false,
      isolationLevel: 'trusted',
    },
  },
  {
    id: 'profiler',
    label: 'profiler · 性能剖析',
    workspaceMode: 'inherit',
    permissions: {
      canSpawn: false,
      canFreezeSpec: false,
      canDeliver: false,
      canInitWorkspace: false,
      canBuildVerify: true,
      canSealBaseline: true,
      canRecordRag: true,
      workspaceWrite: false,
      isolationLevel: 'trusted',
    },
  },
  {
    id: 'verifier',
    label: 'verifier · 验收审计',
    workspaceMode: 'inherit',
    permissions: {
      canSpawn: false,
      canFreezeSpec: false,
      canDeliver: true,
      canInitWorkspace: false,
      canBuildVerify: true,
      canSealBaseline: true,
      canRecordRag: true,
      workspaceWrite: false,
      isolationLevel: 'trusted',
    },
  },
  {
    id: 'spec',
    label: 'spec · 规格设计',
    workspaceMode: 'inherit',
    permissions: {
      canSpawn: false,
      canFreezeSpec: true,
      canDeliver: false,
      canInitWorkspace: false,
      canBuildVerify: false,
      canSealBaseline: false,
      canRecordRag: true,
      workspaceWrite: true,
      isolationLevel: 'trusted',
    },
  },
  {
    id: 'coordinator',
    label: 'coordinator · 总控',
    workspaceMode: 'inherit',
    permissions: {
      canSpawn: true,
      canFreezeSpec: true,
      canDeliver: true,
      canInitWorkspace: true,
      canBuildVerify: true,
      canSealBaseline: true,
      canRecordRag: true,
      workspaceWrite: false,
      isolationLevel: 'trusted',
    },
  },
  {
    id: 'custom',
    label: 'custom · 自定义',
    workspaceMode: 'inherit',
    permissions: {
      canSpawn: false,
      canFreezeSpec: false,
      canDeliver: false,
      canInitWorkspace: false,
      canBuildVerify: false,
      canSealBaseline: false,
      canRecordRag: true,
      workspaceWrite: false,
      isolationLevel: 'trusted',
    },
  },
];

const WORKSPACE_MODE_OPTIONS: Array<{ id: MeshWorkspaceMode; label: string }> = [
  { id: 'isolated', label: 'isolated · 独立 worktree' },
  { id: 'inherit', label: 'inherit · 共享根目录' },
];

const PERMISSION_CHECKBOXES: Array<{
  key: keyof Omit<ProjectMemberPermissions, 'deniedReadPaths' | 'deniedGlobs' | 'isolationLevel'>;
  label: string;
}> = [
  { key: 'canSpawn', label: '招募成员' },
  { key: 'canFreezeSpec', label: '冻结规格' },
  { key: 'canDeliver', label: '交付' },
  { key: 'canInitWorkspace', label: '初始化工作区' },
  { key: 'canBuildVerify', label: '构建验证' },
  { key: 'canSealBaseline', label: '封存基线' },
  { key: 'canRecordRag', label: 'RAG 沉淀' },
  { key: 'workspaceWrite', label: '工作区写权限' },
];

function roleProfileDefaults(profile: MeshRoleProfile): {
  workspaceMode: MeshWorkspaceMode;
  permissions: ProjectMemberPermissions;
} {
  const option = ROLE_PROFILE_OPTIONS.find((item) => item.id === profile) ?? ROLE_PROFILE_OPTIONS[0]!;
  return { workspaceMode: option.workspaceMode, permissions: { ...option.permissions } };
}

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  low: 'low · 低',
  medium: 'medium · 中',
  high: 'high · 高',
  xhigh: 'xhigh · 极高',
  max: 'max · 最大',
  ultra: 'ultra · 极限',
};

function computeDefaultHarness(info?: SystemInfoResult): RoleFormValue {
  const binding = info?.defaultRoleBindings?.find((item) => item.role === 'stage2_subagent');
  const merged = mergeRoleDefaults(
    { member: { presetId: 'claude-code', model: '', reasoningEffort: '' } },
    [
      binding
        ? {
            role: 'member',
            presetId: binding.presetId,
            ...(binding.model !== undefined ? { model: binding.model } : {}),
            ...(binding.reasoningEffort !== undefined
              ? { reasoningEffort: binding.reasoningEffort }
              : {}),
          }
        : { role: 'member' },
    ],
    false,
    info?.detectedHarnesses ?? [],
  );
  return merged.member;
}

export function MeshSpawnModal({
  open,
  systemInfo,
  existingAgentIds,
  onClose,
  onSubmit,
}: MeshSpawnModalProps) {
  const [agentId, setAgentId] = useState('');
  const [roleSummary, setRoleSummary] = useState('');
  const [brief, setBrief] = useState('');
  const [branchId, setBranchId] = useState('');
  const [roleProfile, setRoleProfile] = useState<MeshRoleProfile>('coder');
  const [workspaceMode, setWorkspaceMode] = useState<MeshWorkspaceMode>('isolated');
  const [permissions, setPermissions] = useState<ProjectMemberPermissions>(
    () => roleProfileDefaults('coder').permissions,
  );
  const [harness, setHarness] = useState<RoleFormValue>({
    presetId: 'claude-code',
    model: '',
    reasoningEffort: '',
  });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const touchedHarnessRef = useRef(false);
  const wasOpenRef = useRef(false);
  const systemInfoRef = useRef(systemInfo);
  systemInfoRef.current = systemInfo;

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      touchedHarnessRef.current = false;
      setAgentId('');
      setRoleSummary('');
      setBrief('');
      setBranchId('');
      const defaults = roleProfileDefaults('coder');
      setRoleProfile('coder');
      setWorkspaceMode(defaults.workspaceMode);
      setPermissions(defaults.permissions);
      setError(null);
      setSubmitting(false);
      setHarness(computeDefaultHarness(systemInfoRef.current));
    }
  }, [open]);

  useEffect(() => {
    if (!open || !systemInfo || touchedHarnessRef.current) return;
    setHarness(computeDefaultHarness(systemInfo));
  }, [open, systemInfo]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const presets: RuntimeProfile[] = systemInfo?.harnessPresets ?? FALLBACK_PRESETS;
  const detectedHarnesses: DetectedHarnessInfo[] = systemInfo?.detectedHarnesses ?? [];
  const availableHarnesses = detectedHarnesses.filter((item) => item.available);
  const detectedByProfile = new Map(
    detectedHarnesses.map((detected) => [detected.profileId, detected]),
  );
  const selectedProfileExtra =
    harness.presetId && !presets.some((preset) => preset.profileId === harness.presetId)
      ? detectedByProfile.get(harness.presetId)
      : undefined;
  const harnessOptions: RuntimeProfile[] = selectedProfileExtra
    ? [
        ...presets,
        {
          profileId: selectedProfileExtra.profileId,
          displayName: selectedProfileExtra.displayName,
          protocolDriver: selectedProfileExtra.protocolDriver,
          fixedArgs: [],
          blockedArgs: [],
        },
      ]
    : presets;
  const detected = detectedByProfile.get(harness.presetId);
  const models: DetectedModelInfo[] = detected?.models ?? [];
  const knownModel = models.some((model) => model.id === harness.model);
  const effectiveModelId = harness.model || detected?.defaultModel || '';
  const selectedModel = models.find((model) => model.id === effectiveModelId);
  const effortOptions =
    selectedModel?.supportedReasoningEfforts ?? detected?.supportedReasoningEfforts ?? [];
  const defaultEffort =
    selectedModel?.reasoningEffort ?? detected?.defaultReasoningEffort ?? '不覆盖';
  const unsupportedEffortText =
    harness.presetId === 'antigravity' ? '随模型内置' : '不支持单独设置';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const id = agentId.trim();
    if (!AGENT_ID_PATTERN.test(id)) {
      setError(
        '成员 ID 仅支持字母、数字、"-" 或 "_"，且以字母或数字开头（例如 coder-2）。',
      );
      return;
    }
    if (existingAgentIds.includes(id)) {
      setError(`成员 @${id} 已存在。`);
      return;
    }
    if (!roleSummary.trim()) {
      setError('请填写成员职责摘要（roleSummary）。');
      return;
    }
    if (!brief.trim()) {
      setError('请填写初始任务简报（brief）。');
      return;
    }
    setSubmitting(true);
    try {
      await onSubmit({
        agentId: id,
        roleSummary: roleSummary.trim(),
        brief: brief.trim(),
        harnessPresetId: harness.presetId,
        ...(harness.model.trim() ? { model: harness.model.trim() } : {}),
        ...(harness.reasoningEffort.trim()
          ? { reasoningEffort: harness.reasoningEffort.trim() }
          : {}),
        ...(branchId.trim() ? { branchId: branchId.trim() } : {}),
        roleProfile,
        workspaceMode,
        permissions: {
          ...permissions,
          ...(permissions.isolationLevel
            ? { isolationLevel: permissions.isolationLevel }
            : {}),
        },
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const renderHarnessOption = (preset: RuntimeProfile) => (
    <option key={preset.profileId} value={preset.profileId}>
      {preset.profileId} · {preset.displayName ?? preset.profileId}
    </option>
  );

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="添加 Mesh 成员"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-card mesh-spawn-card">
        <div className="modal-header">
          <span style={{ fontWeight: 600, fontSize: 14, color: '#0d0d0d' }}>添加 Mesh 成员</span>
          <button type="button" className="ghost-btn" onClick={onClose} aria-label="关闭">
            <X size={15} />
          </button>
        </div>
        <form onSubmit={(e) => void handleSubmit(e)}>
          <div className="modal-body">
            {error && <div className="banner-error">{error}</div>}
            <div className="grid-2">
              <div>
                <label className="form-label">成员 ID (agentId)</label>
                <input
                  className="input mono"
                  value={agentId}
                  onChange={(e) => setAgentId(e.target.value)}
                  placeholder="例如：coder-2"
                  required
                />
              </div>
              <div>
                <label className="form-label">分支（可选）</label>
                <input
                  className="input mono"
                  value={branchId}
                  onChange={(e) => setBranchId(e.target.value)}
                  placeholder="默认 mesh/&lt;project&gt;/&lt;agentId&gt;"
                />
              </div>
            </div>
            <div>
              <label className="form-label">职责摘要 (roleSummary)</label>
              <input
                className="input"
                value={roleSummary}
                onChange={(e) => setRoleSummary(e.target.value)}
                placeholder="例如：负责 TileLang 内核实现与性能调优"
                required
              />
            </div>
            <div>
              <label className="form-label">初始任务简报 (brief)</label>
              <textarea
                className="input mesh-spawn-brief"
                rows={3}
                value={brief}
                onChange={(e) => setBrief(e.target.value)}
                placeholder="新成员加入后会收到这条私信简报并被自动唤醒，请写明目标、约束与交付要求。"
                required
              />
            </div>

            <div className="modal-section">
              <div className="modal-section-title">
                <span>角色档案与工作区隔离</span>
              </div>
              <div className="mesh-spawn-role-row">
                <div>
                  <label className="form-label">角色档案 (roleProfile)</label>
                  <select
                    className="select mono"
                    aria-label="角色档案 roleProfile"
                    value={roleProfile}
                    onChange={(e) => {
                      const nextProfile = e.target.value as MeshRoleProfile;
                      const defaults = roleProfileDefaults(nextProfile);
                      setRoleProfile(nextProfile);
                      setWorkspaceMode(defaults.workspaceMode);
                      setPermissions(defaults.permissions);
                    }}
                  >
                    {ROLE_PROFILE_OPTIONS.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="form-label">工作区模式 (workspaceMode)</label>
                  <select
                    className="select mono"
                    aria-label="工作区模式 workspaceMode"
                    value={workspaceMode}
                    onChange={(e) => setWorkspaceMode(e.target.value as MeshWorkspaceMode)}
                  >
                    {WORKSPACE_MODE_OPTIONS.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="mesh-spawn-perm-row">
                {PERMISSION_CHECKBOXES.map((item) => (
                  <label key={item.key} className="mesh-spawn-perm-item">
                    <input
                      type="checkbox"
                      checked={Boolean(permissions[item.key])}
                      onChange={(e) =>
                        setPermissions((prev) => ({
                          ...prev,
                          [item.key]: e.target.checked,
                        }))
                      }
                    />
                    <span>{item.label}</span>
                  </label>
                ))}
                <label className="mesh-spawn-perm-item">
                  <input
                    type="checkbox"
                    checked={permissions.isolationLevel === 'blackbox'}
                    onChange={(e) =>
                      setPermissions((prev) => ({
                        ...prev,
                        isolationLevel: e.target.checked ? 'blackbox' : 'trusted',
                      }))
                    }
                  />
                  <span>黑盒隔离</span>
                </label>
              </div>
              <div className="text-muted" style={{ fontSize: 11.5, marginTop: 6, lineHeight: 1.5 }}>
                角色档案决定默认权限与隔离策略；isolated 会分配独立 worktree 与分支，inherit 共享项目根目录。ForgeKernel 黑盒模板下禁止读取 frozen / sealed 参考源码。
              </div>
            </div>

            <div className="modal-section">
              <div className="modal-section-title">
                <span>Harness 与模型配置</span>
              </div>
              {availableHarnesses.length > 0 && (
                <div className="role-detected-summary">
                  {availableHarnesses
                    .map((item) => {
                      const modelLabel = item.defaultModel
                        ? `默认 ${item.defaultModel}`
                        : `${item.models.length} 个模型`;
                      return `${item.displayName}（${modelLabel}）`;
                    })
                    .join(' · ')}
                </div>
              )}
              <div className="role-config-row mesh-spawn-config-row">
                <span className="role-config-label">运行 Harness</span>
                <select
                  className="select mono"
                  value={harness.presetId}
                  onChange={(e) => {
                    touchedHarnessRef.current = true;
                    const presetId = e.target.value;
                    setHarness({ presetId, model: '', reasoningEffort: '' });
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
                    value={harness.model}
                    onChange={(e) => {
                      touchedHarnessRef.current = true;
                      const value = e.target.value;
                      const nextModelForEffort =
                        value === '' ? detected?.defaultModel ?? '' : value;
                      const nextSelected = models.find(
                        (model) => model.id === nextModelForEffort,
                      );
                      const nextEfforts =
                        nextSelected?.supportedReasoningEfforts ??
                        detected?.supportedReasoningEfforts ??
                        [];
                      const nextEffort =
                        harness.reasoningEffort && nextEfforts.includes(harness.reasoningEffort)
                          ? harness.reasoningEffort
                          : '';
                      setHarness((prev) => ({
                        ...prev,
                        model: value,
                        reasoningEffort: nextEffort,
                      }));
                    }}
                  >
                    <option value="">
                      跟随 CLI 默认（{detected?.defaultModel ?? '不覆盖'}）
                    </option>
                    {models.map((model) => (
                      <option key={model.id} value={model.id}>
                        {model.id}
                        {model.label && model.label !== model.id && !model.label.includes(model.id)
                          ? ` · ${model.label}`
                          : ''}
                        {model.isDefault
                          ? ' (默认)'
                          : model.source === 'config'
                            ? ' (配置)'
                            : ''}
                      </option>
                    ))}
                    {harness.model && !knownModel && (
                      <option value={harness.model}>{harness.model}</option>
                    )}
                  </select>
                </div>
                <div className="role-effort-picker">
                  {effortOptions.length > 0 ? (
                    <select
                      className="select mono"
                      value={harness.reasoningEffort}
                      onChange={(e) => {
                        touchedHarnessRef.current = true;
                        setHarness((prev) => ({
                          ...prev,
                          reasoningEffort: e.target.value,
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
                      {harness.reasoningEffort && !effortOptions.includes(harness.reasoningEffort) && (
                        <option value={harness.reasoningEffort}>
                          {EFFORT_LABELS[harness.reasoningEffort] ?? harness.reasoningEffort}
                        </option>
                      )}
                    </select>
                  ) : (
                    <select
                      className="select mono"
                      value={harness.reasoningEffort}
                      disabled
                      title={unsupportedEffortText}
                    >
                      <option value={harness.reasoningEffort}>{unsupportedEffortText}</option>
                    </select>
                  )}
                </div>
              </div>
              <div className="text-muted" style={{ fontSize: 11.5, marginTop: 8, lineHeight: 1.5 }}>
                新成员会自动继承当前团队的隔离策略（ForgeKernel 黑盒模板下禁止读取 frozen / sealed 参考源码），并在创建后收到首条简报私信。
              </div>
            </div>
          </div>
          <div className="modal-footer">
            <button type="button" className="btn" onClick={onClose} disabled={submitting}>
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? '添加中…' : '添加成员'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
