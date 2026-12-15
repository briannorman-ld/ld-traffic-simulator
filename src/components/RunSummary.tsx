import { Component, type ReactNode } from 'react';
import { useFlag } from '../flags';
import { telemetry } from '../telemetry';
import type { RunStats, VariationStats } from '../types';

/**
 * End-of-run summary card, released behind the `run-summary-card` flag:
 * - "off": no card (the app before this feature)
 * - "on": the card
 * - "buggy": a deliberately broken build of the card that throws while rendering. It exists to
 *   demo a bad release: errors linked to one flag variation, the flag's Monitoring tab, and a
 *   guarded rollout rolling it back. The error boundary keeps the failure inside the card and
 *   reports it to observability.
 */
export function RunSummary({ stats }: { stats: RunStats }) {
  const variation = useFlag('run-summary-card');
  if (variation === 'off') return null;
  // The card renders in its own component so a throw while rendering it lands inside the boundary.
  // The key resets the boundary when the variation changes (a rollback) or a new run ends.
  return (
    <SummaryBoundary key={`${variation}:${stats.startedAt}`}>
      <SummaryCard stats={stats} buggy={variation === 'buggy'} />
    </SummaryBoundary>
  );
}

function SummaryCard({ stats, buggy }: { stats: RunStats; buggy: boolean }) {
  return (
    <section className="card run-summary">
      <div className="card-head">
        <h2>Run summary</h2>
        <span className="muted">
          {stats.contexts} visitors · {formatDuration(stats)} · {stats.errors} errors
        </span>
      </div>
      <ul className="run-summary-leaders">
        {(buggy ? leadersBuggy(stats) : leaders(stats)).map((l) => (
          <li key={`${l.flagKey}:${l.eventKey}`}>
            <code>{l.eventKey}</code> converts best on <code>{l.flagKey}</code> variation {l.variation} at{' '}
            <strong>{(l.rate * 100).toFixed(1)}%</strong>
          </li>
        ))}
      </ul>
    </section>
  );
}

interface Leader {
  flagKey: string;
  eventKey: string;
  variation: string;
  rate: number;
}

const rate = (v: VariationStats, eventKey: string) => (v.exposures ? (v.conversions[eventKey] ?? 0) / v.exposures : 0);

/** For each flag and event, the served variation with the highest conversion rate. */
function leaders(stats: RunStats): Leader[] {
  return Object.entries(stats.byFlag).flatMap(([flagKey, byVariation]) => {
    const variations = Object.entries(byVariation).filter(([, v]) => v.exposures > 0);
    const eventKeys = [...new Set(variations.flatMap(([, v]) => Object.keys(v.conversions)))];
    return eventKeys.map((eventKey) => {
      const [variation, best] = variations.reduce((a, b) => (rate(b[1], eventKey) > rate(a[1], eventKey) ? b : a));
      return { flagKey, eventKey, variation, rate: rate(best, eventKey) };
    });
  });
}

/**
 * DELIBERATELY BROKEN, served only by the "buggy" variation. It reads a `variations` array that
 * RunStats doesn't have, the kind of shape mismatch a real refactor ships by mistake, so it throws
 * "Cannot read properties of undefined (reading 'filter')".
 */
function leadersBuggy(stats: RunStats): Leader[] {
  const byFlag = stats.byFlag as unknown as Record<string, { variations: [string, VariationStats][] }>;
  return Object.entries(byFlag).flatMap(([flagKey, f]) =>
    f.variations
      .filter(([, v]) => v.exposures > 0)
      .map(([variation, v]) => ({ flagKey, eventKey: '?', variation, rate: v.exposures })),
  );
}

function formatDuration(stats: RunStats) {
  const s = Math.round(((stats.endedAt ?? Date.now()) - stats.startedAt) / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
}

class SummaryBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    telemetry().reportError(error, 'RunSummary');
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section className="card run-summary">
        <p className="hint">The run summary couldn't be shown.</p>
      </section>
    );
  }
}
