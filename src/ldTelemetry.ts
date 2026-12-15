import type { LDClient } from '@launchdarkly/js-client-sdk';
import { LDObserve } from '@launchdarkly/observability';
import { LDRecord } from '@launchdarkly/session-replay';
import { context, SpanStatusCode, trace, type Span } from '@opentelemetry/api';
import type { RunInfo, RunTelemetry, Telemetry } from './telemetry';
import { uid } from './uid';

/** Attribute values both the plugin's API and OpenTelemetry spans accept. */
type Attributes = Record<string, string | number | boolean | string[]>;

const variationName = (index: number | null) => (index === null ? 'fallback' : String(index));

/**
 * Reports simulation runs to LaunchDarkly observability, through the observability plugin's
 * manual instrumentation API and the app's own SDK client:
 *
 * - Traces: one `simulation.run` span per run, with a `simulation.visitor` child span per visitor.
 * - Logs: run start and end, identify failures, and the simulation SDK's errors and warnings.
 * - Errors: a failed run is reported as an error, so it gets an error group, alerts and a link to
 *   the replay.
 * - Metrics: visitors, exposures and conversions by flag/variation/event, visitor and identify
 *   latency, and runs by outcome.
 * - Session properties: the flags simulated, so replays can be searched by flag.
 * - Custom events: `simulation-run-started` / `simulation-run-ended` via the SDK's track(). These
 *   are product-analytics events and LaunchDarkly custom events, usable as flag metrics.
 */
export function createLdTelemetry(client: LDClient): Telemetry {
  let runsThisSession = 0;

  return {
    sdkLog(level, message) {
      LDObserve.recordLog(message, level, { 'log.source': 'simulation-sdk' });
    },

    reportError(error, where) {
      const err = error instanceof Error ? error : new Error(String(error));
      LDObserve.recordError(err, `Caught in ${where}`, { 'error.caught_in': where });
    },

    startRun(run: RunInfo): RunTelemetry {
      runsThisSession++;
      const runId = uid();
      const runAttrs: Attributes = {
        'simulation.run_id': runId,
        'simulation.flag_keys': run.flagKeys,
        'simulation.event_keys': run.eventKeys,
        'simulation.context_kinds': run.contextKinds,
        'simulation.interval_ms': run.intervalMs,
        'simulation.max_contexts': run.maxContexts ?? 0,
      };
      // Ended by end(), possibly many minutes later; visitor spans are parented to it explicitly
      // because the run loop is async and the browser context manager doesn't follow awaits.
      const runSpan: Span = LDObserve.startManualSpan(
        'simulation.run',
        { startTime: run.startedAt, attributes: runAttrs },
        (span) => span,
      );
      const runContext = trace.setSpan(context.active(), runSpan);

      // recordLog/recordError start their own trace whatever the active context, so logs and errors
      // tie back to the run through the simulation.run_id attribute instead.
      LDObserve.recordLog('Simulation run started', 'info', runAttrs);
      LDRecord.addSessionProperties({
        simulation_runs: runsThisSession,
        simulation_flags: run.flagKeys.join(', '),
        simulation_last_run_id: runId,
      });
      client.track('simulation-run-started', { runId, flagKeys: run.flagKeys, eventKeys: run.eventKeys });

      let conversions = 0;

      return {
        visitor(v) {
          const served = v.flags.map((f) => `${f.flagKey}=${variationName(f.variationIndex)} (${f.label})`);
          const converted = v.conversions.map((c) => (c.count > 1 ? `${c.eventKey} ×${c.count}` : c.eventKey));
          LDObserve.startManualSpan(
            'simulation.visitor',
            {
              startTime: v.startedAt,
              attributes: {
                'simulation.run_id': runId,
                'simulation.visitor.number': v.number,
                'simulation.visitor.identify_ms': v.identifyMs,
                'simulation.visitor.served': served,
                'simulation.visitor.converted': converted,
              },
            },
            runContext,
            (span) => span.end(v.endedAt),
          );

          LDObserve.recordIncr({ name: 'simulation.visitors', attributes: { flag_keys: run.flagKeys.join(',') } });
          LDObserve.recordHistogram({ name: 'simulation.visitor.duration', value: v.endedAt - v.startedAt, unit: 'ms' });
          LDObserve.recordHistogram({ name: 'simulation.identify.duration', value: v.identifyMs, unit: 'ms' });
          for (const f of v.flags) {
            LDObserve.recordIncr({
              name: 'simulation.exposures',
              attributes: { flag_key: f.flagKey, variation: variationName(f.variationIndex), variation_label: f.label },
            });
          }
          for (const c of v.conversions) {
            conversions++;
            LDObserve.recordCount({
              name: 'simulation.conversions',
              value: c.count,
              attributes: { event_key: c.eventKey, flag_key: c.flagKey, variation: variationName(c.variationIndex) },
            });
          }
        },

        identifyFailed(visitorNumber, status, error) {
          const attrs: Attributes = {
            'simulation.run_id': runId,
            'simulation.visitor.number': visitorNumber,
            'identify.status': status,
          };
          if (error !== undefined) attrs['identify.error'] = error instanceof Error ? error.message : String(error);
          LDObserve.recordLog(`Identify ${status} for visitor #${visitorNumber}`, 'warn', attrs);
          runSpan.addEvent('identify_failed', attrs);
        },

        end(result) {
          const endAttrs: Attributes = {
            'simulation.outcome': result.outcome,
            'simulation.contexts': result.contexts,
            'simulation.errors': result.errors,
            'simulation.conversions': conversions,
          };
          runSpan.setAttributes(endAttrs);
          if (result.outcome === 'failed') {
            runSpan.setStatus({ code: SpanStatusCode.ERROR, message: result.message });
            const err = result.error instanceof Error ? result.error : new Error(result.message);
            LDObserve.recordError(err, 'Simulation run failed', {
              'simulation.run_id': runId,
              'simulation.flag_keys': run.flagKeys.join(','),
              'simulation.contexts': String(result.contexts),
            });
          }
          LDObserve.recordLog(
            result.outcome === 'failed' ? `Simulation run failed: ${result.message}` : `Simulation run ended: ${result.message}`,
            result.outcome === 'failed' ? 'error' : 'info',
            { ...runAttrs, ...endAttrs },
          );
          LDObserve.recordIncr({ name: 'simulation.runs', attributes: { outcome: result.outcome } });
          runSpan.end(result.endedAt);
          client.track('simulation-run-ended', { runId, outcome: result.outcome, contexts: result.contexts }, result.contexts);
        },
      };
    },
  };
}
