import { createClient } from '@launchdarkly/js-client-sdk';
import Observability from '@launchdarkly/observability';
import SessionReplay from '@launchdarkly/session-replay';
import { createLdTelemetry } from './ldTelemetry';
import { excludeFromNetworkLog } from './sim/networkLog';
import { setTelemetry } from './telemetry';

/**
 * Observability for the simulator itself (traces, errors, logs, web vitals, session replay), sent
 * to the "traffic-simulator" LaunchDarkly project. This is its own SDK client, separate from the
 * clients a run creates, so none of this telemetry reaches the project being simulated against.
 *
 * The client-side ID comes from VITE_LD_CLIENT_SIDE_ID (.env.development / .env.production).
 * Without it, nothing starts.
 */
export function startObservability() {
  const clientSideId = import.meta.env.VITE_LD_CLIENT_SIDE_ID?.trim();
  if (!clientSideId) return;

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
      streaming: false,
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
        new SessionReplay({ ...common, privacySetting: 'default' }),
      ],
    },
  );
  void client.start();
  // From here on, simulation runs report spans, logs, errors and metrics (see ldTelemetry.ts).
  setTelemetry(createLdTelemetry(client));
}
