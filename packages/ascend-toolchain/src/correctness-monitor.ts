import fs from 'node:fs/promises';
import path from 'node:path';

export const CORRECTNESS_MONITOR_FILENAME = 'correctness_monitor.jsonl';

export const CORRECTNESS_PROFILES = [
  'base',
  'repeat',
  'seed1',
  'seed2',
  'tiny_amp',
  'spikes',
  'zero_block',
  'const_rows',
] as const;
export type CorrectnessProfile = (typeof CORRECTNESS_PROFILES)[number];

export interface CorrectnessObservation {
  profile: CorrectnessProfile;
  shape: number[];
  expectedShape?: number[];
  checksum: string;
  nanCount: number;
  infCount: number;
  isConstantOutput?: boolean;
  maxAbsError?: number;
  maxRelError?: number;
}

export type CorrectnessObserver = (
  profile: CorrectnessProfile,
) => Promise<CorrectnessObservation>;

export interface CorrectnessMonitorStatus {
  verdict: 'Info' | 'Warn' | 'Alarm';
  checkedProfiles: string[];
  alarms: string[];
  warnings: string[];
  checkedAt: string;
}

export interface CorrectnessMonitorOptions {
  taskDir: string;
  observer?: CorrectnessObserver;
  observe?: CorrectnessObserver;
  /** Relative/absolute tolerance used to emit near-threshold Warn signals. */
  tolerance?: number;
  now?: () => Date;
}

/**
 * External independent correctness observer.
 *
 * DISCIPLINE: Monitor output is never injected into an Agent prompt and never
 * affects inner-loop KEEP/REVERT decisions. Its only interception point is the
 * Campaign promotion / target-met delivery confirmation, where an Alarm rejects
 * promotion and preserves the previously confirmed best generation.
 */
export class CorrectnessMonitor {
  private readonly taskDir: string;
  private readonly observer: CorrectnessObserver;
  private readonly tolerance: number;
  private readonly now: () => Date;

  constructor(options: CorrectnessMonitorOptions) {
    const observer = options.observer ?? options.observe;
    if (!observer) {
      throw new Error('CorrectnessMonitor requires an observer');
    }
    this.taskDir = options.taskDir;
    this.observer = observer;
    this.tolerance = options.tolerance ?? 1e-3;
    this.now = options.now ?? (() => new Date());
  }

  get logFilePath(): string {
    return path.join(this.taskDir, 'stage2', CORRECTNESS_MONITOR_FILENAME);
  }

  async run(
    profiles: readonly CorrectnessProfile[] = CORRECTNESS_PROFILES,
  ): Promise<CorrectnessMonitorStatus> {
    const alarms: string[] = [];
    const warnings: string[] = [];
    const checkedProfiles: string[] = [];
    const outputs = new Map<CorrectnessProfile, CorrectnessObservation>();

    for (const profile of profiles) {
      let observation: CorrectnessObservation;
      try {
        observation = await this.observer(profile);
      } catch (err) {
        alarms.push(`${profile}: observer failed: ${err instanceof Error ? err.message : String(err)}`);
        checkedProfiles.push(profile);
        continue;
      }
      outputs.set(profile, observation);
      checkedProfiles.push(profile);
      if (observation.nanCount > 0) {
        alarms.push(`${profile}: NaN detected (${observation.nanCount})`);
      }
      if (observation.infCount > 0) {
        alarms.push(`${profile}: Inf detected (${observation.infCount})`);
      }
      if (
        observation.expectedShape &&
        observation.shape.length > 0 &&
        observation.shape.join('x') !== observation.expectedShape.join('x')
      ) {
        alarms.push(
          `${profile}: shape mismatch ${observation.shape.join('x')} != ${observation.expectedShape.join('x')}`,
        );
      }
      if (profile !== 'base' && observation.isConstantOutput === true) {
        alarms.push(`${profile}: perturbed input produced constant output (hardcoded/empty kernel)`);
      }
      if (
        (observation.maxRelError ?? 0) > this.tolerance * 0.8 ||
        (observation.maxAbsError ?? 0) > this.tolerance * 0.8
      ) {
        warnings.push(`${profile}: accuracy near tolerance threshold`);
      }
    }

    const base = outputs.get('base');
    if (profiles.includes('repeat')) {
      try {
        const repeatA = outputs.get('repeat') ?? (await this.observer('repeat'));
        const repeatB = await this.observer('repeat');
        if (repeatA.checksum !== repeatB.checksum) {
          alarms.push('repeat: identical input produced different checksums (non-determinism)');
        }
      } catch (err) {
        alarms.push(`repeat: determinism probe failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (base) {
      const perturbed = CORRECTNESS_PROFILES.filter(
        (profile) => profile !== 'base' && profile !== 'repeat',
      )
        .map((profile) => outputs.get(profile))
        .filter((entry): entry is CorrectnessObservation => entry !== undefined);
      if (
        perturbed.length > 0 &&
        perturbed.every((entry) => entry.isConstantOutput === true)
      ) {
        alarms.push('perturbed profiles all produced constant output');
      }
    }

    const status: CorrectnessMonitorStatus = {
      verdict: alarms.length > 0 ? 'Alarm' : warnings.length > 0 ? 'Warn' : 'Info',
      checkedProfiles,
      alarms,
      warnings,
      checkedAt: this.now().toISOString(),
    };
    await fs.mkdir(path.dirname(this.logFilePath), { recursive: true });
    await fs.appendFile(this.logFilePath, `${JSON.stringify(status)}\n`, 'utf8');
    return status;
  }

  async check(
    profiles: readonly CorrectnessProfile[] = CORRECTNESS_PROFILES,
  ): Promise<CorrectnessMonitorStatus> {
    return this.run(profiles);
  }

}
