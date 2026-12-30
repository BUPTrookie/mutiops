import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { FrozenSpecContract } from '@multiops/contracts';
import type { CaseManifest } from './case-manifest.js';
import {
  buildA5BenchMain,
  buildA5DoubleGoldenScript,
  buildA5LegacyBenchMain,
  buildA5MultiOpsAbiHeader,
  buildA5StreamSyncBenchScript,
} from './generic-a5-harness.js';
import { buildVerifyWorkerScript } from './verify-worker.js';
import { buildRemoteRunnerScript } from './remote-runner-script.js';

export const RUNNER_DRIVER_GENERATOR_VERSION = '10';

export const RUNNER_DRIVER_REL = '.multiops-runner/driver';

export interface RunnerDriverLayout {
  workDir: string;
  relRoot: string;
  absRoot: string;
  cmakeRel: string;
  soRel: string;
  benchRel: string;
  sanSoRel: string;
  sanBenchRel: string;
  workerRel: string;
  verifierRel: string;
  streamBenchRel: string;
  remoteRunnerRel: string;
}

export function runnerDriverLayout(workDir: string): RunnerDriverLayout {
  const relRoot = RUNNER_DRIVER_REL;
  return {
    workDir,
    relRoot,
    absRoot: path.join(workDir, relRoot),
    cmakeRel: `${relRoot}/CMakeLists.txt`,
    soRel: `${relRoot}/build/libmultiops_op.so`,
    benchRel: `${relRoot}/build/multiops_bench`,
    sanSoRel: `${relRoot}/build_san/libmultiops_op.so`,
    sanBenchRel: `${relRoot}/build_san/multiops_bench`,
    workerRel: `${relRoot}/verify_worker.py`,
    verifierRel: `${relRoot}/verify_double_golden.py`,
    streamBenchRel: `${relRoot}/benchmark_stream_sync.py`,
    remoteRunnerRel: `${relRoot}/remote_runner.py`,
  };
}

export function buildRunnerDriverCMakeLists(npuArch: string, npuSoc?: string): string {
  const targetFlag = npuSoc ? `--npu-soc=${npuSoc}` : `--npu-arch=${npuArch}`;
  return `cmake_minimum_required(VERSION 3.16)
find_package(ASC REQUIRED)
project(multiops_runner_driver LANGUAGES ASC CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(SOC_VERSION "\${SOC_VERSION}" CACHE STRING "Ascend SoC version")
option(ENABLE_SANITIZER "Enable Ascend msSanitizer instrumentation" OFF)

set(ASCEND_HOME_PATH $ENV{ASCEND_HOME_PATH})
if(NOT ASCEND_HOME_PATH)
  message(FATAL_ERROR "ASCEND_HOME_PATH is not set. Source CANN set_env.sh first.")
endif()

add_compile_options($<$<COMPILE_LANGUAGE:ASC>:${targetFlag}>)
add_compile_options(
  $<$<COMPILE_LANGUAGE:ASC>:-Wno-macro-redefined>
  $<$<COMPILE_LANGUAGE:ASC>:-Wno-ignored-attributes>
  $<$<COMPILE_LANGUAGE:ASC>:-Wno-unused-value>
)
if(ENABLE_SANITIZER)
  add_compile_options("SHELL:$<$<COMPILE_LANGUAGE:ASC>:-g --cce-enable-sanitizer>")
  add_link_options("SHELL:$<$<COMPILE_LANGUAGE:ASC>:--cce-enable-sanitizer ${targetFlag}>")
endif()

link_directories(\${ASCEND_HOME_PATH}/lib64)
set(MULTIOPS_ASCEND_LIBS
  ascendc_runtime runtime profapi mmpa ascend_dump c_sec error_manager ascendcl
  tiling_api nnopbase platform dl
)

file(GLOB KERNEL_SOURCES CONFIGURE_DEPENDS "\${CMAKE_CURRENT_SOURCE_DIR}/op_kernel/*.cpp")
set_source_files_properties(\${KERNEL_SOURCES} PROPERTIES LANGUAGE ASC)

add_library(multiops_op SHARED \${KERNEL_SOURCES})
set_target_properties(multiops_op PROPERTIES POSITION_INDEPENDENT_CODE ON OUTPUT_NAME multiops_op)
target_include_directories(multiops_op PRIVATE
  "\${CMAKE_CURRENT_SOURCE_DIR}/op_host"
  "\${ASCEND_HOME_PATH}/include"
)
target_link_libraries(multiops_op PRIVATE \${MULTIOPS_ASCEND_LIBS})

add_executable(multiops_bench "\${CMAKE_CURRENT_SOURCE_DIR}/bench_main.cpp")
target_include_directories(multiops_bench PRIVATE "\${CMAKE_CURRENT_SOURCE_DIR}/op_host" "\${ASCEND_HOME_PATH}/include")
target_link_libraries(multiops_bench PRIVATE multiops_op \${MULTIOPS_ASCEND_LIBS})
`;
}

async function copyTree(
  srcDir: string,
  destDir: string,
  filter: (relPath: string, name: string) => boolean,
): Promise<void> {
  let entries: Array<import('node:fs').Dirent>;
  try {
    entries = await fs.readdir(srcDir, { withFileTypes: true });
  } catch {
    return;
  }
  await fs.mkdir(destDir, { recursive: true });
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    const rel = path.relative(srcDir, src).replaceAll('\\', '/');
    if (entry.isSymbolicLink()) {
      continue;
    }
    if (entry.isDirectory()) {
      await copyTree(src, dest, filter);
      continue;
    }
    if (entry.isFile() && filter(rel, entry.name)) {
      await fs.copyFile(src, dest);
    }
  }
}

/**
 * Assemble a runner-owned build tree from an explicit source set. Candidate
 * `CMakeLists.txt`, `op_host/bench_main.cpp` and `op_host/multiops_abi.h` are never copied;
 * the runner writes its own build description, ABI header, host harness and verifier.
 */
export async function assembleRunnerDriver(params: {
  workDir: string;
  sourceDir: string;
  contract: FrozenSpecContract;
  manifest: CaseManifest;
  abiVersion?: 1 | 2;
  npuArch?: string;
  npuSoc?: string;
}): Promise<RunnerDriverLayout> {
  const { workDir, sourceDir, contract, manifest } = params;
  const layout = runnerDriverLayout(workDir);
  await fs.rm(layout.absRoot, { recursive: true, force: true });
  await fs.mkdir(path.join(layout.absRoot, 'op_host'), { recursive: true });
  await fs.mkdir(path.join(layout.absRoot, 'op_kernel'), { recursive: true });

  const skipHostFiles = new Set(['multiops_abi.h', 'bench_main.cpp']);
  await copyTree(path.join(sourceDir, 'op_kernel'), path.join(layout.absRoot, 'op_kernel'), () => true);
  await copyTree(
    path.join(sourceDir, 'op_host'),
    path.join(layout.absRoot, 'op_host'),
    (_rel, name) =>
      /\.(h|hpp|hh|inc)$/i.test(name) && !skipHostFiles.has(name),
  );

  await fs.writeFile(
    path.join(layout.absRoot, 'op_host', 'multiops_abi.h'),
    buildA5MultiOpsAbiHeader(),
    'utf8',
  );
  await fs.writeFile(
    path.join(layout.absRoot, 'CMakeLists.txt'),
    buildRunnerDriverCMakeLists(params.npuArch ?? 'dav-3510', params.npuSoc),
    'utf8',
  );
  // Phase 1 only needs the shared library target; the ABI-specific bench_main is written
  // after the ABI probe, so a v1 library without multiops_abi_version never fails to link.
  await fs.writeFile(
    path.join(layout.absRoot, 'bench_main.cpp'),
    'int main() { return 0; }\n',
    'utf8',
  );
  await fs.writeFile(
    path.join(layout.absRoot, 'verify_worker.py'),
    buildVerifyWorkerScript(contract),
    'utf8',
  );
  await fs.writeFile(
    path.join(layout.absRoot, 'remote_runner.py'),
    buildRemoteRunnerScript(),
    'utf8',
  );
  return layout;
}

/**
 * Write the host harness / Python drivers for the ABI version the runner probed. ABI v1
 * receives the legacy 7-argument harness and driver; ABI v2 receives the descriptor harness.
 */
export async function writeRunnerDriverArtifacts(
  layout: RunnerDriverLayout,
  contract: FrozenSpecContract,
  manifest: CaseManifest,
  abiVersion: 1 | 2,
  benchOptions: { warmupRuns: number; repeatRuns: number },
): Promise<void> {
  const benchMain =
    abiVersion === 1
      ? buildA5LegacyBenchMain(contract, manifest)
      : buildA5BenchMain(contract, manifest);
  await fs.writeFile(path.join(layout.absRoot, 'bench_main.cpp'), benchMain, 'utf8');
  await fs.writeFile(
    path.join(layout.absRoot, 'verify_double_golden.py'),
    buildA5DoubleGoldenScript(contract, manifest, { abiVersion }),
    'utf8',
  );
  await fs.writeFile(
    path.join(layout.absRoot, 'benchmark_stream_sync.py'),
    buildA5StreamSyncBenchScript(contract, benchOptions, manifest),
    'utf8',
  );
}

/**
 * Stable SHA-256 of the exact source set the runner compiles: every file under op_kernel/
 * plus op_host headers, excluding the candidate ABI header / host bench which the runner
 * owns. Binding this value into verification evidence ties a verdict to concrete sources.
 */
export async function computeSourceSetSha256(rootDir: string): Promise<string | undefined> {
  const entries: Array<{ rel: string; sha: string }> = [];
  const walk = async (dir: string, relPrefix: string, filter: (name: string) => boolean): Promise<void> => {
    let listing: Array<import('node:fs').Dirent>;
    try {
      listing = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of listing.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const abs = path.join(dir, entry.name);
      const rel = `${relPrefix}${entry.name}`;
      if (entry.isDirectory()) {
        await walk(abs, `${rel}/`, filter);
      } else if (entry.isFile() && filter(entry.name)) {
        const content = await fs.readFile(abs);
        entries.push({ rel, sha: createHash('sha256').update(content).digest('hex') });
      }
    }
  };
  await walk(path.join(rootDir, 'op_kernel'), 'op_kernel/', () => true);
  await walk(
    path.join(rootDir, 'op_host'),
    'op_host/',
    (name) =>
      /\.(h|hpp|hh|inc)$/i.test(name) && name !== 'multiops_abi.h' && name !== 'bench_main.cpp',
  );
  if (entries.length === 0) {
    return undefined;
  }
  const digest = createHash('sha256');
  for (const entry of entries) {
    digest.update(`${entry.rel}\0${entry.sha}\n`);
  }
  return digest.digest('hex');
}

export interface RunnerDriverBuildMeta {
  buildKey: string;
  sourceSha256: string;
  manifestSha256: string;
  harnessSha256: string;
  abiVersion: 1 | 2;
  soSha256: string;
  sanitizerSoSha256: string;
  builtAt: string;
}

const BUILD_META_REL = `${RUNNER_DRIVER_REL}/.build-meta.json`;

/**
 * Cache hit only when the immutable registration key matches AND both registered artifacts
 * still hash to their recorded SHA-256. A byte-level change (or deletion) forces a safe rebuild.
 */
export async function readBuildMeta(
  workDir: string,
  buildKey: string,
): Promise<RunnerDriverBuildMeta | undefined> {
  try {
    const raw = JSON.parse(
      await fs.readFile(path.join(workDir, BUILD_META_REL), 'utf8'),
    ) as RunnerDriverBuildMeta;
    if (raw.buildKey !== buildKey) {
      return undefined;
    }
    const layout = runnerDriverLayout(workDir);
    const soSha = await sha256File(path.join(workDir, layout.soRel));
    const sanSha = await sha256File(path.join(workDir, layout.sanSoRel));
    if (soSha !== raw.soSha256 || sanSha !== raw.sanitizerSoSha256) {
      return undefined;
    }
    return raw;
  } catch {
    return undefined;
  }
}

async function sha256File(target: string): Promise<string | undefined> {
  try {
    return createHash('sha256').update(await fs.readFile(target)).digest('hex');
  } catch {
    return undefined;
  }
}

export async function writeBuildMeta(
  workDir: string,
  meta: RunnerDriverBuildMeta,
): Promise<void> {
  await fs.writeFile(
    path.join(workDir, BUILD_META_REL),
    JSON.stringify(meta, null, 2),
    'utf8',
  );
}

export interface RunnerDriverBuildKeyInputs {
  sourceSha256: string | undefined;
  manifestSha256: string | undefined;
  generatorVersion: string;
  toolchainSignature: string;
}

/** Immutable registration key covering source, frozen manifest, generated harness and toolchain policy. */
export function computeRunnerDriverBuildKey(inputs: RunnerDriverBuildKeyInputs): string {
  const digest = createHash('sha256');
  digest.update(
    [
      inputs.sourceSha256 ?? 'no-source',
      inputs.manifestSha256 ?? 'no-manifest',
      inputs.generatorVersion,
      inputs.toolchainSignature,
    ].join('\0'),
  );
  return digest.digest('hex');
}

export async function computeDriverHarnessSha256(
  layout: RunnerDriverLayout,
): Promise<string | undefined> {
  const digest = createHash('sha256');
  let seen = false;
  for (const rel of [
    'CMakeLists.txt',
    'op_host/multiops_abi.h',
    'bench_main.cpp',
    'verify_double_golden.py',
    'verify_worker.py',
    'remote_runner.py',
  ]) {
    try {
      const content = await fs.readFile(path.join(layout.absRoot, rel));
      digest.update(rel).update('\0').update(content).update('\n');
      seen = true;
    } catch {
      // Optional file (bench_main is written per ABI later).
    }
  }
  return seen ? digest.digest('hex') : undefined;
}
