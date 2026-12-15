import { useSyncExternalStore } from 'react';

/**
 * The simulator's own feature flags, in the traffic-simulator LaunchDarkly project. They are
 * evaluated by the app's own SDK client (observability.ts), never by the simulation clients.
 *
 * Each fallback is the app's behavior before the flag existed. Every flag reads its fallback until
 * the lazily loaded LD client is ready, and keeps it if LD can't be reached.
 */
export const FLAG_FALLBACKS = {
  /** Kill switch: true stops session replay recording. */
  'kill-session-replay': false,
  /** Kill switch: true hides the REST API integration and makes no API calls. */
  'kill-rest-api': false,
  /** Guardrail: a floor on the ms between simulated visitors. */
  'sim-min-interval-ms': 0,
  /** Guardrail: how long a run with no "stop after" count runs. */
  'sim-max-run-minutes': 30,
  /** Release: the end-of-run summary card. 'buggy' is a deliberately broken build of it. */
  'run-summary-card': 'off' as RunSummaryCardVariation,
};

export type RunSummaryCardVariation = 'off' | 'on' | 'buggy';
export type AppFlags = typeof FLAG_FALLBACKS;
export type FlagKey = keyof AppFlags;
export const FLAG_KEYS = Object.keys(FLAG_FALLBACKS) as FlagKey[];

const ALLOWED: Partial<Record<FlagKey, readonly unknown[]>> = {
  'run-summary-card': ['off', 'on', 'buggy'],
};

/** Keeps a value only if it has the fallback's type (and is an allowed variation), else the fallback. */
export function coerceFlag<K extends FlagKey>(key: K, value: unknown): AppFlags[K] {
  const fallback = FLAG_FALLBACKS[key];
  if (typeof value !== typeof fallback) return fallback;
  if (typeof value === 'number' && !(Number.isFinite(value) && value >= 0)) return fallback;
  const allowed = ALLOWED[key];
  if (allowed && !allowed.includes(value)) return fallback;
  return value as AppFlags[K];
}

let values: AppFlags = { ...FLAG_FALLBACKS };
const listeners = new Set<() => void>();

/** Called by observability.ts with freshly evaluated values: on start and whenever a flag changes. */
export function setFlagValues(next: Partial<Record<FlagKey, unknown>>) {
  const merged = { ...values };
  for (const key of FLAG_KEYS) {
    if (key in next) (merged as Record<FlagKey, unknown>)[key] = coerceFlag(key, next[key]);
  }
  if (FLAG_KEYS.every((k) => merged[k] === values[k])) return;
  values = merged;
  for (const l of listeners) l();
}

/** The current value, for code outside React (the simulation engine). */
export function flag<K extends FlagKey>(key: K): AppFlags[K] {
  return values[key];
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The current value; re-renders when it changes in LaunchDarkly. */
export function useFlag<K extends FlagKey>(key: K): AppFlags[K] {
  return useSyncExternalStore(subscribe, () => values[key]);
}

/** Back to fallbacks. For tests. */
export function resetFlags() {
  values = { ...FLAG_FALLBACKS };
  for (const l of listeners) l();
}
