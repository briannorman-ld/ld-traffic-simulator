import { afterEach, describe, expect, it } from 'vitest';
import { coerceFlag, flag, FLAG_FALLBACKS, resetFlags, setFlagValues } from './flags';

afterEach(resetFlags);

describe('app flags', () => {
  it('starts on the fallbacks, which match the app before the flags existed', () => {
    expect(flag('kill-session-replay')).toBe(false);
    expect(flag('kill-rest-api')).toBe(false);
    expect(flag('sim-min-interval-ms')).toBe(0);
    expect(flag('sim-max-run-minutes')).toBe(30);
    expect(flag('run-summary-card')).toBe('off');
  });

  it('takes values from LaunchDarkly', () => {
    setFlagValues({ 'kill-rest-api': true, 'sim-min-interval-ms': 250, 'run-summary-card': 'buggy' });
    expect(flag('kill-rest-api')).toBe(true);
    expect(flag('sim-min-interval-ms')).toBe(250);
    expect(flag('run-summary-card')).toBe('buggy');
  });

  it('falls back on a value of the wrong type or an unknown variation', () => {
    expect(coerceFlag('kill-session-replay', 'yes')).toBe(FLAG_FALLBACKS['kill-session-replay']);
    expect(coerceFlag('sim-max-run-minutes', -5)).toBe(30);
    expect(coerceFlag('sim-min-interval-ms', Number.NaN)).toBe(0);
    expect(coerceFlag('run-summary-card', 'beta')).toBe('off');
  });
});
