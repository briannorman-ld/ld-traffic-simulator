import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
// Brand fonts (LD Brand Book 2026): Sora for display, Inter standing in for the licensed Söhne.
import '@fontsource-variable/inter';
import '@fontsource-variable/sora';
import './index.css';
import { installNetworkLog } from './sim/networkLog';
import { telemetryUnavailable } from './telemetry';

// Install before anything can call fetch, so every SDK and API request is logged.
installNetworkLog();
// The app's own telemetry (see observability.ts), in its own chunk so it never delays first paint.
// Until it loads, telemetry calls are buffered (see telemetry.ts); without it, they're dropped.
if (import.meta.env.VITE_LD_CLIENT_SIDE_ID) {
  import('./observability')
    .then((m) => m.startObservability())
    .catch(telemetryUnavailable);
} else {
  telemetryUnavailable();
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
