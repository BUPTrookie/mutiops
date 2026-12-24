import { FolderOpen, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type {
  ConnectionState,
  DetectedHarnessInfo,
  DetectedModelInfo,
  RuntimeProfile,
  SystemInfoResult,
  SystemPickDirectoryResult,
  TaskCreateParams,
} from '../lib/rpc-client';
import { isElectronEnv } from '../lib/desktop-bridge';
import {
  buildTaskCreateParams,
  MESH_ROLE_KEYS,
  type TaskRoleKey,
} from '../lib/task-create-payload';
import { mergeRoleDefaults, type RoleFormValue } from '../lib/task-form-defaults';

export interface CreateTaskModalProps {
  open: boolean;
  systemInfo?: SystemInfoResult;
  connectionState?: ConnectionState;
  daemonUrl?: string;
  onClose: () => void;
  onCreate: (params: TaskCreateParams) => Promise<void>;
  onRefreshHarnesses?: () => Promise<void>;
  onPickDirectory?: (initialPath?: string) => Promise<SystemPickDirectoryResult>;
}

const MESH_ROLE_LABELS: Record<TaskRoleKey, string> = {
  coordinator: 'coordinator · 总控',
  stage1_design: 'spec · 规格设计',
  stage2_leader: 'leader · 优化主控',
  stage2_subagent: 'executor · 算子执行',
  stage3_verify: 'verifier · 验收审计',
};

const FALLBACK_KERNEL_LANGUAGES: Array<{
  id: string;
  displayName: string;
  description?: string;
  isDefault?: boolean;
}> = [
  { id: 'ascendc', displayName: 'Ascend C', description: 'C++ 算子（abi-so）', isDefault: true },
  { id: 'tilelang', displayName: 'TileLang', description: 'TileLang Python DSL', isDefault: false },
];

const DEFAULT_FALLBACK_BINDINGS: Record<TaskRoleKey, RoleFormValue> = {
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

export function CreateTaskModal({
  open,
  systemInfo,
  connectionState,
  daemonUrl,
  onClose,
  onCreate,
  onRefreshHarnesses,
  onPickDirectory,
}: CreateTaskModalProps) {
  const [operatorName, setOperatorName] = useState('');
  const [meshTemplate, setMeshTemplate] = useState<
    'standard-operator' | 'forgekernel-whitebox' | 'forgekernel-blackbox'
  >('standard-operator');
  const [kernelLanguage, setKernelLanguage] = useState('ascendc');
  const [workspaceDir, setWorkspaceDir] = useState('');
  const [pickingDirectory, setPickingDirectory] = useState(false);
  const [directoryError, setDirectoryError] = useState<string | null>(null);
  const [refreshingHarnesses, setRefreshingHarnesses] = useState(false);
  const [roleConfig, setRoleConfig] = useState<Record<TaskRoleKey, RoleFormValue>>(
    DEFAULT_FALLBACK_BINDINGS,
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editedRolesRef = useRef(false);
  const wasOpenRef = useRef(false);
  const systemInfoRef = useRef(systemInfo);
  systemInfoRef.current = systemInfo;

  const applyRoleDefaults = (info: SystemInfoResult) => {
    setRoleConfig((prev) =>
      mergeRoleDefaults(
        prev,
        info.defaultRoleBindings,
        false,
        info.detectedHarnesses ?? [],
      ),
    );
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
      const info = systemInfoRef.current;
      if (info) {
        applyRoleDefaults(info);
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
  const rolePresets = (role: TaskRoleKey): RuntimeProfile[] => {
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

  const kernelLanguageChoices = systemInfo?.kernelLanguages?.length
    ? systemInfo.kernelLanguages.map((language) => ({
        id: language.id,
        displayName: language.displayName,
        description: language.description,
        isDefault: language.isDefault,
      }))
    : FALLBACK_KERNEL_LANGUAGES;
  const daemonOffline = !systemInfo || connectionState === 'disconnected';
  const canPickDirectory =
    Boolean(onPickDirectory) && (!daemonOffline || isElectronEnv());
  const workspacePathLabel =
    workspaceDir.trim() || `默认（${systemInfo?.homeDir ?? '~/.multiops'}）`;

  const handleBrowseDirectory = async (): Promise<void> => {
    if (!onPickDirectory) {
      setDirectoryError('当前环境不支持系统文件夹选择。');
      return;
    }
    setPickingDirectory(true);
    setDirectoryError(null);
    try {
      const result = await onPickDirectory(workspaceDir.trim() || systemInfo?.homeDir);
      if (!result.cancelled && result.path) {
        setWorkspaceDir(result.path);
      }
    } catch (err) {
      setDirectoryError(err instanceof Error ? err.message : String(err));
    } finally {
      setPickingDirectory(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!operatorName.trim()) {
      setError('请填写算子名称。');
      return;
    }

    const params = buildTaskCreateParams({
      operatorName,
      ...(workspaceDir.trim() ? { workspaceDir } : {}),
      meshTemplate,
      kernelLanguage,
      roleConfig,
      presets,
    });

    setSubmitting(true);
    try {
      await onCreate(params);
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
                Harness 与模型。请先在终端启动 npm run dev:daemon:real（或 npm run dev:daemon:a5）后刷新。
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
              <div className="workspace-picker-row">
                <label className="form-label" style={{ margin: 0 }}>
                  工作目录
                </label>
                <div className="workspace-picker-path mono" title={workspacePathLabel}>
                  <FolderOpen size={13} />
                  <span className={workspaceDir.trim() ? undefined : 'text-muted'}>
                    {workspacePathLabel}
                  </span>
                </div>
                <div className="workspace-picker-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!canPickDirectory || pickingDirectory}
                    title={canPickDirectory ? '打开系统文件夹选择框' : 'Daemon 未连接且不在 Electron 内'}
                    onClick={() => void handleBrowseDirectory()}
                  >
                    {pickingDirectory ? '等待选择…' : '选择目录…'}
                  </button>
                  {workspaceDir.trim() && (
                    <button
                      type="button"
                      className="ghost-btn"
                      disabled={pickingDirectory}
                      onClick={() => setWorkspaceDir('')}
                    >
                      重置
                    </button>
                  )}
                </div>
              </div>
              {directoryError && <div className="banner-error">{directoryError}</div>}
              {!canPickDirectory && (
                <div className="text-muted" style={{ fontSize: 11.5, marginTop: 4 }}>
                  后端 Daemon 未连接，系统文件夹选择不可用；将使用默认工作目录。
                </div>
              )}
            </div>

            <div className="modal-section">
              <div className="modal-section-title">
                <span>团队模板与内核语言</span>
              </div>
              <div className="grid-2" style={{ marginTop: 12 }}>
                <div>
                  <label className="form-label">内核语言</label>
                  <select
                    className="select mono"
                    value={kernelLanguage}
                    onChange={(e) => setKernelLanguage(e.target.value)}
                  >
                    {kernelLanguageChoices.map((language) => (
                      <option key={language.id} value={language.id}>
                        {language.displayName}
                        {language.description ? ` · ${language.description}` : ''}
                      </option>
                    ))}
                    {!kernelLanguageChoices.some((language) => language.id === kernelLanguage) && (
                      <option value={kernelLanguage}>{kernelLanguage}</option>
                    )}
                  </select>
                </div>
                <div>
                  <label className="form-label">团队模板</label>
                  <select
                    className="select"
                    value={meshTemplate}
                    onChange={(e) => {
                      const value = e.target.value;
                      setMeshTemplate(
                        value === 'forgekernel-whitebox' || value === 'forgekernel-blackbox'
                          ? value
                          : 'standard-operator',
                      );
                    }}
                  >
                    <option value="standard-operator">
                      标准团队（自由协作 + 权威门禁）
                    </option>
                    <option value="forgekernel-whitebox">
                      ForgeKernel 明盒（允许读上一代源码 + 跨代基线对齐）
                    </option>
                    <option value="forgekernel-blackbox">
                      ForgeKernel 黑盒（禁读上一代源码 + 二进制/反汇编对齐）
                    </option>
                  </select>
                </div>
              </div>
              {meshTemplate === 'forgekernel-blackbox' && (
                <div className="text-muted" style={{ fontSize: 11, marginTop: 8 }}>
                  ForgeKernel 黑盒模板默认封存基线，并隔离 coder 对 frozen / sealed 参考源码的访问。
                </div>
              )}
              {meshTemplate === 'forgekernel-whitebox' && (
                <div className="text-muted" style={{ fontSize: 11, marginTop: 8 }}>
                  明盒模板允许读取上一代封存源码（sealed/&lt;genId&gt;/src/），仍隔离 frozen/golden_reference.py。
                </div>
              )}
              <div
                className="text-muted"
                style={{ fontSize: 11.5, marginTop: 8, lineHeight: 1.5 }}
              >
                Agent Mesh 会创建 coordinator / spec / leader / executor / verifier 五个常驻成员，
                通过公共留言板与私信协作，并支持运行中动态添加成员。
              </div>
            </div>

            <div className="modal-section">
              <div className="modal-section-title role-section-title">
                <span>
                  5 成员默认编队与 Harness 配置
                  {daemonOffline ? '（未连接后端）' : ''}
                </span>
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
                {MESH_ROLE_KEYS.map((role) => {
                  const cfg = roleConfig[role];
                  const detected = detectedByProfile.get(cfg.presetId);
                  const models: DetectedModelInfo[] = detected?.models ?? [];
                  const knownModel = models.some((model) => model.id === cfg.model);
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
                  const renderHarnessOption = (preset: RuntimeProfile) => (
                    <option key={preset.profileId} value={preset.profileId}>
                      {preset.profileId} · {preset.displayName ?? preset.profileId}
                    </option>
                  );
                  return (
                    <div key={role} className="role-config-row">
                      <span className="role-config-label">{MESH_ROLE_LABELS[role]}</span>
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
                          value={cfg.model}
                          onChange={(e) => {
                            editedRolesRef.current = true;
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
                              cfg.reasoningEffort &&
                              nextEfforts.includes(cfg.reasoningEffort)
                                ? cfg.reasoningEffort
                                : '';
                            setRoleConfig((prev) => ({
                              ...prev,
                              [role]: {
                                ...prev[role],
                                model: value,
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
                          {cfg.model && !knownModel && (
                            <option value={cfg.model}>{cfg.model}</option>
                          )}
                        </select>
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
