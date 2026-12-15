import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_BUFFERED_VISITORS,
  resetTelemetry,
  setTelemetry,
  telemetry,
  telemetryUnavailable,
  type RunInfo,
  type Telemetry,
  type VisitorInfo,
} from './telemetry';

const run: RunInfo = { startedAt: 1000, flagKeys: ['f'], eventKeys: ['e'], contextKinds: ['user'], intervalMs: 0, maxContexts: 5 };
const visitor = (number: number): VisitorInfo => ({
  number,
  startedAt: 1000 + number,
  endedAt: 1001 + number,
  identifyMs: 1,
  flags: [],
  conversions: [],
});
const end = { endedAt: 2000, outcome: 'completed' as const, message: 'done', contexts: 2, errors: 0 };

/** A Telemetry that records every call as a string, in order. */
function recorder() {
  const calls: string[] = [];
  const t: Telemetry = {
    startRun(r) {
      calls.push(`startRun@${r.startedAt}`);
      return {
        visitor: (v) => calls.push(`visitor#${v.number}`),
        identifyFailed: (n, status) => calls.push(`identifyFailed#${n}:${status}`),
        end: (e) => calls.push(`end:${e.outcome}@${e.endedAt}`),
      };
    },
    sdkLog: (level, message) => calls.push(`sdkLog:${level}:${message}`),
    reportError: (_e, where) => calls.push(`reportError:${where}`),
  };
  return { t, calls };
}

afterEach(() => resetTelemetry());

describe('telemetry before observability loads', () => {
  it('replays a whole run started and ended before it loads, in order, with its own times', () => {
    const tel = telemetry().startRun(run);
    tel.visitor(visitor(1));
    tel.identifyFailed(2, 'timeout');
    tel.visitor(visitor(3));
    tel.end(end);

    const { t, calls } = recorder();
    setTelemetry(t);
    expect(calls).toEqual(['startRun@1000', 'visitor#1', 'identifyFailed#2:timeout', 'visitor#3', 'end:completed@2000']);
  });

  it('forwards straight through once loaded, for a run that started before', () => {
    const tel = telemetry().startRun(run);
    tel.visitor(visitor(1));

    const { t, calls } = recorder();
    setTelemetry(t);
    tel.visitor(visitor(2));
    tel.end(end);
    expect(calls).toEqual(['startRun@1000', 'visitor#1', 'visitor#2', 'end:completed@2000']);
  });

  it('keeps logs and caught errors in order with runs', () => {
    telemetry().sdkLog('warn', 'early');
    const tel = telemetry().startRun(run);
    telemetry().reportError(new Error('x'), 'RunSummary');
    tel.end(end);

    const { t, calls } = recorder();
    setTelemetry(t);
    expect(calls).toEqual(['sdkLog:warn:early', 'startRun@1000', 'reportError:RunSummary', 'end:completed@2000']);
  });

  it(`keeps at most ${MAX_BUFFERED_VISITORS} visitors per buffered run, and still ends it`, () => {
    const tel = telemetry().startRun(run);
    for (let i = 1; i <= MAX_BUFFERED_VISITORS + 5; i++) tel.visitor(visitor(i));
    tel.end(end);

    const { t, calls } = recorder();
    setTelemetry(t);
    expect(calls.filter((c) => c.startsWith('visitor')).length).toBe(MAX_BUFFERED_VISITORS);
    expect(calls.at(-1)).toBe('end:completed@2000');
  });

  it('calls the real telemetry directly once it is set', () => {
    const { t, calls } = recorder();
    setTelemetry(t);
    telemetry().startRun(run).end(end);
    expect(calls).toEqual(['startRun@1000', 'end:completed@2000']);
  });
});

describe('telemetryUnavailable', () => {
  it('drops what was buffered, and later calls do nothing', () => {
    const tel = telemetry().startRun(run);
    tel.visitor(visitor(1));
    telemetryUnavailable();
    tel.end(end);
    telemetry().startRun(run).end(end);

    // Setting real telemetry afterwards replays nothing from before.
    const { t, calls } = recorder();
    setTelemetry(t);
    expect(calls).toEqual([]);
  });
});
