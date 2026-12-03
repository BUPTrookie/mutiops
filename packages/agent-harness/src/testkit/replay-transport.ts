import type {
  AgentTransport,
  TransportExitInfo,
  TransportFactory,
  TransportSpawnOptions,
} from '../process-tree.js';
import { AsyncEventQueue, createCombinedAbort } from '../utils.js';

export interface ReplayTransportScriptOptions {
  pid?: number;
  initialStdoutLines?: readonly string[];
  initialStderrLines?: readonly string[];
  exitCode?: number | null;
  autoCloseOnStdinClose?: boolean;
  onWrite?: (line: string, transport: ReplayTransport) => void | Promise<void>;
  onCloseStdin?: (transport: ReplayTransport) => void | Promise<void>;
}

/**
 * Deterministic in-memory NDJSON / JSON-RPC replay transport implementing AgentTransport.
 * Allows full protocol driver verification (handshake, streaming deltas, approvals, resume
 * rejection, dialect hooks, abort/timeout) without spawning external CLI binaries.
 */
export class ReplayTransport implements AgentTransport {
  readonly pid: number;
  readonly spawnOptions: TransportSpawnOptions;
  readonly writtenLines: string[] = [];
  readonly stdoutLines = new AsyncEventQueue<string>();
  readonly stderrLines = new AsyncEventQueue<string>();
  readonly exited: Promise<TransportExitInfo>;

  private readonly exitCode: number | null;
  private readonly autoCloseOnStdinClose: boolean;
  private readonly onWrite?: (
    line: string,
    transport: ReplayTransport,
  ) => void | Promise<void>;
  private readonly onCloseStdin?: (
    transport: ReplayTransport,
  ) => void | Promise<void>;
  private readonly combinedAbort;

  private resolveExited!: (info: TransportExitInfo) => void;
  private finished = false;
  private stdinClosed = false;

  constructor(
    spawnOptions: TransportSpawnOptions,
    script: ReplayTransportScriptOptions = {},
  ) {
    this.spawnOptions = spawnOptions;
    this.pid = script.pid ?? 42420;
    this.exitCode = script.exitCode ?? 0;
    this.autoCloseOnStdinClose = script.autoCloseOnStdinClose ?? true;
    this.onWrite = script.onWrite;
    this.onCloseStdin = script.onCloseStdin;

    this.exited = new Promise<TransportExitInfo>((resolve) => {
      this.resolveExited = resolve;
    });

    this.combinedAbort = createCombinedAbort(
      spawnOptions.abortSignal,
      spawnOptions.timeoutMs ?? 0,
    );
    this.combinedAbort.signal.addEventListener(
      'abort',
      () => {
        this.finish(null, 'SIGTERM');
      },
      { once: true },
    );

    if (script.initialStdoutLines) {
      for (const line of script.initialStdoutLines) {
        this.stdoutLines.push(line);
      }
    }
    if (script.initialStderrLines) {
      for (const line of script.initialStderrLines) {
        this.stderrLines.push(line);
      }
    }
  }

  get writtenJson(): Array<Record<string, unknown>> {
    const parsed: Array<Record<string, unknown>> = [];
    for (const line of this.writtenLines) {
      try {
        const val: unknown = JSON.parse(line);
        if (val && typeof val === 'object' && !Array.isArray(val)) {
          parsed.push(val as Record<string, unknown>);
        }
      } catch {
        // Ignore non-JSON lines
      }
    }
    return parsed;
  }

  pushStdoutLine(line: string): void {
    if (!this.finished) {
      this.stdoutLines.push(line);
    }
  }

  pushStdoutJson(payload: unknown): void {
    this.pushStdoutLine(JSON.stringify(payload));
  }

  pushStderrLine(line: string): void {
    if (!this.finished) {
      this.stderrLines.push(line);
    }
  }

  finish(exitCode: number | null = this.exitCode, signal: NodeJS.Signals | null = null): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    this.stdoutLines.close();
    this.stderrLines.close();
    this.combinedAbort.cleanup();
    this.resolveExited({
      exitCode,
      signal,
      timedOut: this.combinedAbort.isTimedOut(),
      aborted: this.combinedAbort.isAborted(),
      abortReason: this.combinedAbort.getReason(),
    });
  }

  async writeLine(line: string): Promise<void> {
    if (this.finished || this.stdinClosed) {
      throw new Error('ReplayTransport stdin is closed');
    }
    const clean = line.replace(/\r?\n$/, '');
    this.writtenLines.push(clean);
    if (this.onWrite) {
      await this.onWrite(clean, this);
    }
  }

  async closeStdin(): Promise<void> {
    if (this.stdinClosed) {
      return;
    }
    this.stdinClosed = true;
    if (this.onCloseStdin) {
      await this.onCloseStdin(this);
    }
    if (this.autoCloseOnStdinClose) {
      this.finish(this.exitCode, null);
    }
  }

  async kill(reason?: string): Promise<void> {
    if (reason && !this.combinedAbort.signal.aborted) {
      this.combinedAbort.abortExternal(reason);
    }
    this.finish(null, 'SIGKILL');
  }
}

export function createReplayTransportFactory(
  configure: (
    spawnOptions: TransportSpawnOptions,
    onCreate: (transport: ReplayTransport) => void,
  ) => ReplayTransportScriptOptions | void,
  onTransportCreated?: (transport: ReplayTransport) => void,
): TransportFactory {
  return (spawnOptions) => {
    let created!: ReplayTransport;
    const script =
      configure(spawnOptions, (t) => {
        created = t;
      }) ?? {};
    created = new ReplayTransport(spawnOptions, script);
    onTransportCreated?.(created);
    return created;
  };
}
