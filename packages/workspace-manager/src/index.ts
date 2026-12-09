export {
  appendJsonlLine,
  readJsonFile,
  readJsonlFile,
  writeFileAtomic,
  writeJsonAtomic,
  type ReadJsonlOptions,
} from './atomic-fs.js';

export {
  freezeSpecDirectory,
  FrozenIntegrityError,
  loadFrozenSpec,
  makeWritableRecursive,
  MANIFEST_FILENAME,
  SPEC_CONTRACT_FILENAME,
  verifyFrozenIntegrity,
  type FreezeSpecInput,
  type FreezeSpecResult,
  type FrozenIntegrityResult,
  type FrozenViolation,
  type FrozenViolationKind,
  type ManifestEntry,
  type VerifyFrozenOptions,
} from './frozen-store.js';

export {
  TaskWorkspaceLayout,
  TaskWorkspaceManager,
  type AppendEventInput,
} from './task-store.js';

export {
  CANDIDATE_REF_PREFIX,
  GitWorkspaceError,
  Stage2GitWorkspace,
  type BranchWorkspaceHandle,
  type CandidateCommitMeta,
  type CandidateSnapshot,
  type CandidateTags,
  type CreateBranchOptions,
  type InitRepoResult,
  type UnifiedDiffResult,
} from './git-branches.js';

export {
  SealedArtifactStore,
  type SealedGenerationIndex,
  type SealedGenerationIndexEntry,
  type SealedGenerationManifest,
  type WriteSealedGenerationInput,
} from './sealed-store.js';
