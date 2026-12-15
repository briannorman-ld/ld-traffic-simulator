import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig, defaultFlag } from '../storage';
import type { RunStats, RunStatus, SimConfig } from '../types';
import { resetFlags, setFlagValues } from '../flags';
import { resetTelemetry, setTelemetry, type RunEnd, type RunInfo, type VisitorInfo } from '../telemetry';
import { logStore } from './logStore';
import { SimulationRunner } from './engine';

const sdk = vi.hoisted(() => ({
  client: null as null | Record<string, ReturnType<typeof vi.fn>>,
  initStatus: 'complete' as string,
  flagFound: true,
}));

vi.mock('@launchdarkly/js-client-sdk', () => ({
  createClient: () => {
    sdk.client = {
      start: vi.fn(async () =>
        sdk.initStatus === 'failed' ? { status: 'failed', error: new Error('401') } : { status: sdk.initStatus },
      ),
      identify: vi.fn(async () => ({ status: 'completed' })),
      variationDetail: vi.fn(() =>
        sdk.flagFound
          ? { value: true, variationIndex: 0, reason: { kind: 'FALLTHROUGH' } }
          : { value: null, reason: { kind: 'ERROR', errorKind: 'FLAG_NOT_FOUND' } },
      ),
      track: vi.fn(),
      flush: vi.fn(async () => ({ result: true })),
      close: vi.fn(async () => undefined),
    };
    return sdk.client;
  },
}));

const config = (over: Partial<SimConfig> = {}): SimConfig => ({
  ...defaultConfig(),
  clientSideId: 'abc',
  flags: [{ ...defaultFlag(), key: 'a', eventKeys: ['buy'] }],
  ...over,
});

function start(cfg: SimConfig) {
  const statuses: RunStatus[] = [];
  const runner = new SimulationRunner(cfg, { onStatus: (s) => statuses.push(s), onStats: () => {} });
  return { runner, statuses, done: runner.run() };
}

/** Lets the runner reach its pause between visitors. */
const settle = () => new Promise((r) => setTimeout(r, 10));

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', () => 0);
  sdk.client = null;
  sdk.initStatus = 'complete';
  sdk.flagFound = true;
});

describe('SimulationRunner conversions', () => {
  it("tracks each flag's own events and credits only that flag", async () => {
    const flag = (key: string, eventKeys: string[], rates: Record<string, number>) => ({
      ...defaultFlag(),
      key,
      eventKeys,
      variations: [{ id: key, index: 0, label: 'A', rates }],
    });
    let last: RunStats | null = null;
    const runner = new SimulationRunner(
      config({ maxContexts: 1, flags: [flag('a', ['buy'], { buy: 100 }), flag('b', ['view'], { view: 100 })] }),
      { onStatus: () => {}, onStats: (s) => (last = s) },
    );
    await runner.run();
    expect(sdk.client!.track.mock.calls).toEqual([['buy'], ['view']]);
    expect(last!.byFlag.a['0'].conversions).toEqual({ buy: 1 });
    expect(last!.byFlag.b['0'].conversions).toEqual({ view: 1 });
  });
});

describe('SimulationRunner occurrences', () => {
  const run = async (rate: number, occurrences: Record<string, number> | undefined, visitors: number) => {
    let last: RunStats | null = null;
    const flag = {
      ...defaultFlag(),
      key: 'a',
      eventKeys: ['view'],
      variations: [{ id: 'v', index: 0, label: 'A', rates: { view: rate }, ...(occurrences && { occurrences }) }],
    };
    await new SimulationRunner(config({ maxContexts: visitors, intervalMs: 0, flags: [flag] }), {
      onStatus: () => {},
      onStats: (s) => (last = s),
    }).run();
    return { tracks: sdk.client!.track.mock.calls, stats: last!.byFlag.a['0'] };
  };

  it('sends one track call per occurrence, about 3 per visitor at 100% with an average of 3', async () => {
    const { tracks, stats } = await run(100, { view: 3 }, 1000);
    expect(tracks.every((c) => c.length === 1 && c[0] === 'view')).toBe(true);
    expect(tracks.length / 1000).toBeGreaterThan(2.7);
    expect(tracks.length / 1000).toBeLessThan(3.3);
    expect(stats.conversions.view).toBe(1000);
    expect(stats.occurrences.view).toBe(tracks.length);
  });

  it('tracks after evaluating and before flushing each visitor', async () => {
    await run(100, { view: 3 }, 1);
    const c = sdk.client!;
    const tracked = c.track.mock.invocationCallOrder;
    expect(Math.min(...tracked)).toBeGreaterThan(c.variationDetail.mock.invocationCallOrder[0]);
    expect(Math.max(...tracked)).toBeLessThan(c.flush.mock.invocationCallOrder[0]);
  });

  it('sends nothing at a rate of 0, whatever the average', async () => {
    const { tracks, stats } = await run(0, { view: 5 }, 50);
    expect(tracks).toEqual([]);
    expect(stats.occurrences).toEqual({});
  });

  it('sends exactly one call per converting visitor when no average is set', async () => {
    const { tracks, stats } = await run(100, undefined, 20);
    expect(tracks).toHaveLength(20);
    expect(stats.occurrences.view).toBe(20);
  });
});

describe('SimulationRunner shutdown', () => {
  it('stops during the pause between visitors and closes the client', async () => {
    const { runner, statuses, done } = start(config({ intervalMs: 60_000 }));
    await settle();
    runner.stop();
    await done;
    expect(sdk.client!.identify).not.toHaveBeenCalled(); // never reached visitor #2
    expect(sdk.client!.close).toHaveBeenCalledTimes(1);
    expect(statuses.at(-1)).toBe('idle');
  });

  it('ignores stop() after the run has ended', async () => {
    const { runner, statuses, done } = start(config({ maxContexts: 1 }));
    await done;
    runner.stop();
    runner.stop();
    expect(statuses.at(-1)).toBe('idle');
    expect(statuses).not.toContain('stopping');
    expect(sdk.client!.close).toHaveBeenCalledTimes(1);
  });

  it('closes the client when the "stop after" count is reached', async () => {
    const { done } = start(config({ maxContexts: 3, intervalMs: 0 }));
    await done;
    expect(sdk.client!.identify).toHaveBeenCalledTimes(2); // the first visitor uses the initial context
    expect(sdk.client!.close).toHaveBeenCalledTimes(1);
  });

  it('closes the client when initialization fails', async () => {
    sdk.initStatus = 'failed';
    const { done, statuses } = start(config());
    await done;
    expect(sdk.client!.close).toHaveBeenCalledTimes(1);
    expect(statuses.at(-1)).toBe('idle');
  });

  it('closes the client when a flag is missing', async () => {
    sdk.flagFound = false;
    const { done } = start(config());
    await done;
    expect(sdk.client!.track).not.toHaveBeenCalled();
    expect(sdk.client!.close).toHaveBeenCalledTimes(1);
  });
});

describe('SimulationRunner telemetry', () => {
  /** Sets a recording telemetry. reset: first drop runs left in the pre-load buffer by earlier tests. */
  const record = (reset = true) => {
    const calls = { runs: [] as RunInfo[], visitors: [] as VisitorInfo[], ends: [] as RunEnd[] };
    if (reset) resetTelemetry();
    setTelemetry({
      startRun: (run) => {
        calls.runs.push(run);
        return { visitor: (v) => calls.visitors.push(v), identifyFailed: () => {}, end: (e) => calls.ends.push(e) };
      },
      sdkLog: () => {},
      reportError: () => {},
    });
    return calls;
  };
  const flag = { ...defaultFlag(), key: 'a', eventKeys: ['buy'], variations: [{ id: 'v', index: 0, label: 'A', rates: { buy: 100 } }] };

  it('reports each visitor with what it was served and converted, then a completed run', async () => {
    const calls = record();
    await new SimulationRunner(config({ maxContexts: 2, flags: [flag] }), { onStatus: () => {}, onStats: () => {} }).run();
    expect(calls.runs).toEqual([expect.objectContaining({ flagKeys: ['a'], eventKeys: ['buy'], maxContexts: 2 })]);
    expect(calls.visitors.map((v) => v.number)).toEqual([1, 2]);
    expect(calls.visitors[0].flags).toEqual([{ flagKey: 'a', variationIndex: 0, label: 'A' }]);
    expect(calls.visitors[0].conversions).toEqual([{ eventKey: 'buy', flagKey: 'a', variationIndex: 0, count: 1 }]);
    expect(calls.ends).toEqual([expect.objectContaining({ outcome: 'completed', contexts: 2, errors: 0 })]);
  });

  it('reports a run that ended before observability loaded, with its real times', async () => {
    resetTelemetry();
    const before = Date.now();
    await new SimulationRunner(config({ maxContexts: 1, flags: [flag] }), { onStatus: () => {}, onStats: () => {} }).run();
    const calls = record(false);
    expect(calls.runs).toHaveLength(1);
    expect(calls.runs[0].startedAt).toBeGreaterThanOrEqual(before);
    expect(calls.visitors.map((v) => v.number)).toEqual([1]);
    expect(calls.ends).toEqual([expect.objectContaining({ outcome: 'completed', contexts: 1 })]);
    expect(calls.ends[0].endedAt).toBeGreaterThanOrEqual(calls.runs[0].startedAt);
  });

  it('reports a failed run with its error', async () => {
    const calls = record();
    sdk.initStatus = 'failed';
    await new SimulationRunner(config({ flags: [flag] }), { onStatus: () => {}, onStats: () => {} }).run();
    expect(calls.ends).toEqual([expect.objectContaining({ outcome: 'failed', contexts: 0, error: expect.any(Error) })]);
  });

  it('reports a stopped run', async () => {
    const calls = record();
    const { runner, done } = start(config({ flags: [flag], intervalMs: 60_000 }));
    await settle();
    runner.stop();
    await done;
    expect(calls.ends).toEqual([expect.objectContaining({ outcome: 'stopped', contexts: 1 })]);
  });
});

describe('SimulationRunner guardrail flags', () => {
  afterEach(resetFlags);
  const runStarted = () => logStore.getSnapshot().entries.find((e) => e.title === 'Run started')?.summary;

  it('raises the interval to the sim-min-interval-ms floor', async () => {
    const runs: { intervalMs: number }[] = [];
    setTelemetry({
      startRun: (run) => (runs.push(run), { visitor() {}, identifyFailed() {}, end() {} }),
      sdkLog() {},
      reportError() {},
    });
    setFlagValues({ 'sim-min-interval-ms': 250 });
    await new SimulationRunner(config({ maxContexts: 1, intervalMs: 0 }), { onStatus: () => {}, onStats: () => {} }).run();
    expect(runs[0].intervalMs).toBe(250);
    expect(runStarted()).toContain('every 250 ms (raised from 0 ms by sim-min-interval-ms)');
  });

  it('keeps an interval already above the floor', async () => {
    setFlagValues({ 'sim-min-interval-ms': 100 });
    await new SimulationRunner(config({ maxContexts: 1, intervalMs: 500 }), { onStatus: () => {}, onStats: () => {} }).run();
    expect(runStarted()).toContain('every 500 ms ·');
  });

  it('uses sim-max-run-minutes as the limit for runs with no "stop after" count', async () => {
    setFlagValues({ 'sim-max-run-minutes': 10 });
    const { runner, done } = start(config({ maxContexts: null, intervalMs: 60_000 }));
    await settle();
    runner.stop();
    await done;
    expect(runStarted()).toContain('stop after 10 min');
  });
});

