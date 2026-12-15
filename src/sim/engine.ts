import { createClient, type LDClient, type LDLogger } from '@launchdarkly/js-client-sdk';
import type { RunStats, RunStatus, SimConfig, VariationStats, VisitFlag } from '../types';
import { buildContext, describeContext } from './contextBuilder';
import { rollEvents } from './conversions';
import { logStore } from './logStore';
import { setLoggedFlagKeys } from './networkLog';
import { flag } from '../flags';
import { telemetry, type Conversion, type RunOutcome, type VisitorFlag } from '../telemetry';


export interface RunnerCallbacks {
  onStatus(status: RunStatus, message?: string): void;
  onStats(stats: RunStats): void;
}

const sdkLogger: LDLogger = {
  error: (...args) => {
    logStore.add({ category: 'sdk', level: 'error', title: args.join(' ') });
    telemetry().sdkLog('error', args.join(' '));
  },
  warn: (...args) => {
    logStore.add({ category: 'sdk', level: 'warn', title: args.join(' ') });
    telemetry().sdkLog('warn', args.join(' '));
  },
  info: () => {},
  debug: () => {},
};

/**
 * Simulates visitors one at a time: identify → evaluate every flag → track conversions (once per
 * occurrence) → flush, then waits `intervalMs` before the next visitor.
 */
export class SimulationRunner {
  private readonly config: SimConfig;
  private readonly cb: RunnerCallbacks;
  private stopRequested = false;
  private finished = false;
  private wake: (() => void) | null = null;

  constructor(config: SimConfig, cb: RunnerCallbacks) {
    this.config = config;
    this.cb = cb;
  }

  /** Safe to call any number of times, including after the run has ended. */
  stop() {
    if (this.stopRequested || this.finished) return;
    this.stopRequested = true;
    this.wake?.();
    this.cb.onStatus('stopping');
  }

  private sleep(ms: number) {
    return new Promise<void>((resolve) => {
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        resolve();
      }
      this.wake = done;
    }).finally(() => {
      this.wake = null;
    });
  }

  async run(): Promise<void> {
    const cfg = this.config;
    const flags = cfg.flags.map((f) => ({ ...f, key: f.key.trim() }));
    const flagKeys = flags.map((f) => f.key);
    const eventKeys = flags.flatMap((f) => f.eventKeys);
    const stats: RunStats = {
      startedAt: Date.now(),
      endedAt: null,
      contexts: 0,
      errors: 0,
      byFlag: {},
    };
    for (const f of flags) {
      const byVariation: Record<string, VariationStats> = {};
      for (const v of f.variations) {
        byVariation[String(v.index)] = {
          index: v.index,
          value: undefined,
          exposures: 0,
          conversions: {},
          occurrences: {},
        };
      }
      stats.byFlag[f.key] = byVariation;
    }
    const emit = () => this.cb.onStats(structuredClone(stats));
    emit();

    // Guardrail flags, read once per run: a floor on the interval, and the limit for runs with no
    // "stop after" count (a run without a count stops on its own after this long).
    const minIntervalMs = flag('sim-min-interval-ms');
    const intervalMs = Math.max(cfg.intervalMs, minIntervalMs);
    const maxRunMinutes = flag('sim-max-run-minutes');

    setLoggedFlagKeys(flagKeys);
    this.cb.onStatus('starting');
    logStore.add({
      category: 'run',
      level: 'info',
      title: 'Run started',
      summary: `${flagKeys.join(', ')} · ${eventKeys.join(', ')} · every ${intervalMs} ms${intervalMs > cfg.intervalMs ? ` (raised from ${cfg.intervalMs} ms by sim-min-interval-ms)` : ''} · ${
        cfg.maxContexts ? `stop after ${cfg.maxContexts}` : `stop after ${maxRunMinutes} min`
      }`,
      details: { ...cfg, api: undefined },
    });
    const tel = telemetry().startRun({
      startedAt: Date.now(),
      flagKeys,
      eventKeys,
      contextKinds: cfg.contextKinds.map((k) => k.kind),
      intervalMs,
      maxContexts: cfg.maxContexts,
    });
    let outcome: RunOutcome = 'stopped';
    let failure: unknown;

    let client: LDClient | null = null;
    let endMessage = 'Run stopped';
    const deadline = cfg.maxContexts === null ? stats.startedAt + maxRunMinutes * 60_000 : null;
    // Never wait past the deadline, even with a long interval.
    const pause = () =>
      this.sleep(deadline === null ? intervalMs : Math.min(intervalMs, Math.max(0, deadline - Date.now())));
    let endLevel: 'info' | 'error' = 'info';

    try {
      let context = buildContext(cfg.contextKinds);
      let visitStartedAt = Date.now();
      client = createClient(cfg.clientSideId.trim(), context, {
        streaming: false,
        withReasons: true,
        fetchGoals: false,
        disableCache: true,
        logger: sdkLogger,
      });
      const init = await client.start({ timeout: 10 });
      if (init.status === 'failed') {
        const hint = /\b40[13]\b/.test(init.error.message) ? ' (check the client-side ID)' : '';
        throw new Error(`SDK failed to initialize: ${init.error.message}${hint}`);
      }
      if (init.status === 'timeout') throw new Error('SDK initialization timed out after 10s');
      let identifyMs = Date.now() - visitStartedAt;
      this.cb.onStatus('running');

      let first = true;
      while (!this.stopRequested) {
        if (deadline !== null && Date.now() >= deadline) {
          endMessage = `Run stopped after ${maxRunMinutes} minutes (no "stop after" count set)`;
          outcome = 'time-limit';
          break;
        }
        if (!first) {
          context = buildContext(cfg.contextKinds);
          visitStartedAt = Date.now();
          const result = await client.identify(context, { sheddable: false });
          identifyMs = Date.now() - visitStartedAt;
          if (result.status !== 'completed') {
            stats.errors++;
            tel.identifyFailed(stats.contexts + 1, result.status, result.status === 'error' ? result.error : undefined);
            emit();
            logStore.add({
              category: 'visitor',
              level: 'error',
              title: `Identify ${result.status} for ${describeContext(context)}`,
              details: { context, result: result.status === 'error' ? String(result.error) : result },
            });
            if (!this.stopRequested) await pause();
            continue;
          }
        }
        first = false;

        const evaluations: Record<string, unknown> = {};
        const visitFlags: VisitFlag[] = [];
        const converted: Record<string, number> = {}; // event key -> times tracked
        const conversions: Conversion[] = [];
        for (const flag of flags) {
          const detail = client.variationDetail(flag.key, null);
          if (detail.reason?.kind === 'ERROR' && detail.reason.errorKind === 'FLAG_NOT_FOUND') {
            throw new Error(`Flag "${flag.key}" was not found in this environment`);
          }
          evaluations[flag.key] = detail;

          const idx = detail.variationIndex ?? null;
          const bucketKey = idx === null ? 'fallback' : String(idx);
          const bucket = (stats.byFlag[flag.key][bucketKey] ??= {
            index: idx,
            value: detail.value,
            exposures: 0,
            conversions: {},
            occurrences: {},
          });
          bucket.value = detail.value;
          bucket.exposures++;

          const variation = idx === null ? undefined : flag.variations.find((v) => v.index === idx);
          visitFlags.push({
            flagKey: flag.key,
            variationIndex: idx,
            label: variation?.label || (typeof detail.value === 'string' ? detail.value : JSON.stringify(detail.value)),
            configured: !!variation,
          });

          // Each event belongs to one flag, so only that flag's served variation decides it.
          // One track() per occurrence, never combined.
          for (const { key, count } of rollEvents(variation, flag.eventKeys)) {
            for (let n = 0; n < count; n++) client.track(key);
            bucket.conversions[key] = (bucket.conversions[key] ?? 0) + 1;
            bucket.occurrences[key] = (bucket.occurrences[key] ?? 0) + count;
            converted[key] = count;
            conversions.push({ eventKey: key, flagKey: flag.key, variationIndex: idx, count });
          }
        }
        await client.flush();

        stats.contexts++;
        emit();
        tel.visitor({
          number: stats.contexts,
          startedAt: visitStartedAt,
          endedAt: Date.now(),
          identifyMs,
          flags: visitFlags.map(({ flagKey, variationIndex, label }): VisitorFlag => ({ flagKey, variationIndex, label })),
          conversions,
        });
        logStore.add({
          category: 'visitor',
          level: visitFlags.every((f) => f.configured) ? 'info' : 'warn',
          title: `Visitor #${stats.contexts}`,
          visit: {
            number: stats.contexts,
            flags: visitFlags,
            events: eventKeys.map((key) => ({ key, converted: key in converted, count: converted[key] ?? 0 })),
          },
          details: { context, evaluations, converted },
        });

        if (cfg.maxContexts !== null && stats.contexts >= cfg.maxContexts) {
          endMessage = `Run finished after ${stats.contexts} contexts`;
          outcome = 'completed';
          break;
        }
        if (!this.stopRequested) await pause();
      }
    } catch (err) {
      endLevel = 'error';
      endMessage = err instanceof Error ? err.message : String(err);
      stats.errors++;
      outcome = 'failed';
      failure = err;
    } finally {
      if (client) {
        await client.flush().catch(() => undefined);
        await client.close().catch(() => undefined);
      }
      const endedAt = Date.now();
      stats.endedAt = endedAt;
      emit();
      logStore.add({ category: 'run', level: endLevel, title: endMessage, summary: `${stats.contexts} contexts sent` });
      tel.end({ endedAt, outcome, message: endMessage, contexts: stats.contexts, errors: stats.errors, error: failure });
      this.finished = true;
      this.cb.onStatus('idle', endLevel === 'error' ? endMessage : undefined);
    }
  }
}
