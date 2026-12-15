/**
 * What the simulator reports about its own runs to LaunchDarkly observability. The simulated SDK
 * traffic itself is invisible to the observability plugin (it never records LaunchDarkly's own SDK
 * requests), so without this a run would leave almost no trace.
 *
 * This module has no dependencies, so the engine and its tests never load the observability
 * plugin. The plugin loads in its own chunk after the page, so until observability.ts calls
 * setTelemetry() every call is buffered, then replayed in order. A run started in the first second
 * is still reported, with its real start time. If observability is off or fails to load,
 * telemetryUnavailable() drops the buffer and every later call is a no-op.
 */

export interface RunInfo {
  /** Epoch ms. */
  startedAt: number;
  flagKeys: string[];
  eventKeys: string[];
  contextKinds: string[];
  intervalMs: number;
  maxContexts: number | null;
}

export interface VisitorFlag {
  flagKey: string;
  variationIndex: number | null;
  label: string;
}

export interface VisitorInfo {
  number: number;
  startedAt: number;
  endedAt: number;
  /** identify() for every visitor after the first; SDK start for the first. */
  identifyMs: number;
  flags: VisitorFlag[];
  /** One entry per event that converted, with the flag and variation that decided it. */
  conversions: Conversion[];
}

export interface Conversion {
  eventKey: string;
  flagKey: string;
  variationIndex: number | null;
  /** Times track() was called for it (more than 1 with "Configure occurrences"). */
  count: number;
}

export type RunOutcome = 'completed' | 'stopped' | 'time-limit' | 'failed';

export interface RunEnd {
  /** Epoch ms. */
  endedAt: number;
  outcome: RunOutcome;
  message: string;
  contexts: number;
  errors: number;
  error?: unknown;
}

export interface RunTelemetry {
  visitor(v: VisitorInfo): void;
  identifyFailed(visitorNumber: number, status: string, error?: unknown): void;
  end(result: RunEnd): void;
}

export interface Telemetry {
  startRun(run: RunInfo): RunTelemetry;
  /** Errors and warnings logged by the simulation's SDK clients. */
  sdkLog(level: 'error' | 'warn', message: string): void;
  /** An error the app caught and handled (e.g. by a React error boundary), so it still gets reported. */
  reportError(error: unknown, where: string): void;
}

const noopRun: RunTelemetry = { visitor() {}, identifyFailed() {}, end() {} };
const noop: Telemetry = { startRun: () => noopRun, sdkLog() {}, reportError() {} };

/** Most visitors kept per buffered run; later ones are dropped. Their run's end still counts them. */
export const MAX_BUFFERED_VISITORS = 1000;

type Call = (t: Telemetry) => void;

/**
 * Stands in until the real telemetry is set. Calls queue in order. A run started here returns a
 * handle that queues its own calls, and forwards straight to the real run once it has been
 * replayed, so a run that spans the moment observability loads is reported whole.
 */
function createBuffer() {
  let queue: Call[] = [];

  const buffer: Telemetry = {
    startRun(run) {
      let real: RunTelemetry | undefined;
      let visitors = 0;
      // Until replayed, the run's calls join the shared queue, so they keep their order with logs,
      // caught errors and other runs. The run's own start is queued first, so real is set by then.
      const call = (fn: (r: RunTelemetry) => void) => (real ? fn(real) : queue.push(() => fn(real!)));
      queue.push((t) => {
        real = t.startRun(run);
      });
      return {
        visitor(v) {
          if (!real && ++visitors > MAX_BUFFERED_VISITORS) return;
          call((r) => r.visitor(v));
        },
        identifyFailed(n, status, error) {
          call((r) => r.identifyFailed(n, status, error));
        },
        end(result) {
          call((r) => r.end(result));
        },
      };
    },
    sdkLog(level, message) {
      queue.push((t) => t.sdkLog(level, message));
    },
    reportError(error, where) {
      queue.push((t) => t.reportError(error, where));
    },
  };

  /** Replays everything queued into t (or drops it, for the no-op) and stops queueing. */
  const drain = (t: Telemetry) => {
    const calls = queue;
    queue = [];
    for (const c of calls) c(t);
  };

  return { buffer, drain };
}

let pending = createBuffer();
let current: Telemetry = pending.buffer;

export function telemetry(): Telemetry {
  return current;
}

export function setTelemetry(t: Telemetry) {
  current = t;
  pending.drain(t);
}

/** Observability is off or failed to load: drop what was buffered and stop buffering. */
export function telemetryUnavailable() {
  setTelemetry(noop);
}

/** Back to buffering, as at page load. For tests. */
export function resetTelemetry() {
  pending = createBuffer();
  current = pending.buffer;
}
