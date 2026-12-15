/**
 * What the simulator reports about its own runs to LaunchDarkly observability. The simulated SDK
 * traffic itself is invisible to the observability plugin (it never records LaunchDarkly's own SDK
 * requests), so without this a run would leave almost no trace.
 *
 * This module has no dependencies, so the engine and its tests never load the observability
 * plugin. Until observability.ts loads and calls setTelemetry(), every call is a no-op.
 */

export interface RunInfo {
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

let current: Telemetry = noop;

export function telemetry(): Telemetry {
  return current;
}

export function setTelemetry(t: Telemetry) {
  current = t;
}
