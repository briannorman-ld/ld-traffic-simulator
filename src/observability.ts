import { createClient } from '@launchdarkly/js-client-sdk';
import Observability from '@launchdarkly/observability';
import SessionReplay, { LDRecord } from '@launchdarkly/session-replay';
import { FLAG_FALLBACKS, FLAG_KEYS, flag, setFlagValues } from './flags';
import { createLdTelemetry } from './ldTelemetry';
import { excludeFromNetworkLog } from './sim/networkLog';
import { setTelemetry, telemetryUnavailable } from './telemetry';

/**
 * Observability for the simulator itself (traces, errors, logs, web vitals, session replay), sent
 * to the "traffic-simulator" LaunchDarkly project. This is its own SDK client, separate from the
 * clients a run creates, so none of this telemetry reaches the project being simulated against.
 *
 * The same client evaluates the app's own feature flags (flags.ts).
 *
 * The client-side ID comes from VITE_LD_CLIENT_SIDE_ID (.env.development / .env.production).
 * Without it, nothing starts and every flag keeps its fallback.
 */
export function startObservability() {
  const clientSideId = import.meta.env.VITE_LD_CLIENT_SIDE_ID?.trim();
  if (!clientSideId) return telemetryUnavailable();

  // Keep this client's own requests, and the telemetry uploads, out of the in-app event log.
  excludeFromNetworkLog(
    (url) => url.pathname.includes(clientSideId) || url.hostname.includes('observability.app'),
  );

  const common = {
    serviceName: 'ld-traffic-simulator',
    version: __APP_VERSION__,
    environment: import.meta.env.MODE,
    // No backend of ours to correlate with; never add trace headers to LaunchDarkly requests.
    tracingOrigins: false,
  };

  const client = createClient(
    clientSideId,
    // Anonymous with an empty key: the SDK generates one and keeps it in this browser.
    { kind: 'user', key: '', anonymous: true },
    {
      // Streaming, so a flag change (e.g. a kill switch) reaches open tabs within seconds.
      streaming: true,
      fetchGoals: false,
      plugins: [
        new Observability({
          ...common,
          // Timing and status only: no headers or bodies, so the REST API token never leaves.
          networkRecording: { enabled: true, recordHeadersAndBody: false },
        }),
        // Default records real text, masking only text that looks like PII (emails, phone numbers…)
        // and password inputs. The API token field is also blocked outright (highlight-block in
        // ApiSection.tsx); add highlight-mask / highlight-block to anything else sensitive.
        // manualStart: recording starts only once the kill-session-replay flag says it may.
        new SessionReplay({ ...common, privacySetting: 'default', manualStart: true }),
      ],
    },
  );

  const evaluateFlags = () =>
    setFlagValues(Object.fromEntries(FLAG_KEYS.map((key) => [key, client.variation(key, FLAG_FALLBACKS[key])])));

  // Kill switch: start or stop replay to match kill-session-replay. If LD can't be reached the flag
  // keeps its fallback (false), so replay records as it did before the flag existed.
  let recording = false;
  const applyReplayKillSwitch = () => {
    const killed = flag('kill-session-replay');
    if (killed && recording) void LDRecord.stop();
    if (!killed && !recording) void LDRecord.start({ silent: true });
    recording = !killed;
  };

  void client.start({ timeout: 5 }).then(() => {
    evaluateFlags();
    applyReplayKillSwitch();
  });
  client.on('change', () => {
    evaluateFlags();
    applyReplayKillSwitch();
  });
  // From here on, simulation runs report spans, logs, errors and metrics (see ldTelemetry.ts).
  setTelemetry(createLdTelemetry(client));
}
