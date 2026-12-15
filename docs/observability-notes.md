# LaunchDarkly observability: what each piece adds

A running log of how observability was added to the Experiment Traffic Simulator, step by step,
with what each step gives you and the evidence that it works. The final customer write-up is drawn
from this.

- **App:** browser-only React/Vite app on GitHub Pages, no backend.
- **LD project:** `traffic-simulator`. `npm run dev` → **Test**, deployed site → **Production**.
- **Service name:** `ld-traffic-simulator`. Version: short commit SHA (`dev` locally).

## Step 0: Baseline install (plugins on an LD client)

**What we did.** Added `@launchdarkly/observability` and `@launchdarkly/session-replay` as
plugins on an LD JS SDK client ([src/observability.ts](../src/observability.ts)). The app's
existing SDK clients send *simulated* traffic to a customer's project, so the app got a separate
client of its own. That keeps its telemetry out of the project being simulated against. No other
code changed.

**What it adds, with no instrumentation code:**

| Signal | What you get | Evidence (in LD) |
|---|---|---|
| Session replay | A video-like replay of each browser tab: DOM, clicks, scrolling, navigation, with dev-tools tabs for the logs, traces and errors from the same moment | Sessions with service, version, browser, OS and environment |
| Traces | A span per page load (`documentLoad`, `documentFetch`), per file loaded (`resourceFetch`), and per network request the app makes (e.g. `GET /api/v2/projects/<key>/environments`) with timing and status | Span counts by environment and name |
| Web vitals and device metrics | FCP, LCP, CLS, TTFB (INP after interaction) plus fps, JS heap, network downlink and RTT, and viewport size | Metric names in Metrics |
| Errors | Uncaught exceptions and unhandled promise rejections become **error groups**, each linked to its session and trace | Two test errors became two groups, each with `latest_session_ids` and `latest_trace_ids` |
| Logs | Console output (`console.warn`, etc.) and each error as a log, plus an `LD.identify` log per SDK identify | Test `console.warn` and error logs, linked to session and trace |
| Product analytics | A `click` span per click, with element tag, text, class, xpath and position, and a `track` event per SDK identify | Click spans on the theme toggle and header |
| Identity | Sessions are keyed by the LD context, an anonymous key that persists per browser | `identifier` on the session = context key |

**How it all links up.** Every record carries `secure_session_id`, and errors and logs carry
`trace_id`. You can go from an error to the replay of the moment it happened, to the network
calls around it. The client-side ID decides the project and environment, so there is no separate
key or endpoint to configure.

**Settings chosen, and why:**
- `networkRecording.recordHeadersAndBody: false`: timing and status only, so the REST API token in
  the `Authorization` header is never sent.
- `tracingOrigins: false`: no backend to correlate with, and no trace headers added to LD requests.
- Replay `privacySetting: 'default'` (it started as `'strict'`). Real UI text is recorded, and
  PII-like text and password inputs are masked. The API token input has `highlight-block` (never
  recorded) and its last-4 badge has `highlight-mask`. Under `'strict'`, every word on screen was
  scrambled and replays were hard to follow.
- The observability code loads in its own chunk (dynamic import), so the main bundle stays about
  390 KB instead of 1.1 MB.

## Step 1: What is automatic, and what is not

Findings from running real simulations with the baseline install:

- **Simulated SDK traffic is invisible by design.** The plugin skips LaunchDarkly's own SDK
  requests: flag evaluations (`/sdk/evalx/…/contexts/…`, `/eval/…`) and everything to
  `events.launchdarkly.com`. This is hard-coded in the plugin, so no option turns it on. A
  simulation run therefore leaves almost no trace in observability, beyond the clicks on Start and
  Stop. This is the gap Step 2 fills.
- **Click text is captured regardless of replay privacy.** Click spans recorded real element text
  even while replay was on `'strict'`. Replay masking applies to the recording, not to product
  analytics. To keep an element's text out of click events, it has to be excluded explicitly
  (`productAnalytics` options or the ignore classes).
- **Errors need no code.** Uncaught errors and rejections are grouped and linked to the session
  and trace with no `try/catch` changes. But errors the app *catches and handles* (like a
  simulation that fails to initialize) are never reported: the app shows them in its own UI and
  moves on. Step 2 reports those explicitly.
- **Rage clicks** are detected when a session is processed (5 or more clicks within 8 px in 2 s
  by default), from the replay's own events, not from click spans. Seven synthetic clicks made only
  one `click` span, but the session was still flagged `has_rage_clicks=true`. Search
  `has_rage_clicks=true` to find frustrated users.
- **Ingest:** no sampling, rate limit, filter or quota applied; 30-day retention for traces.
  Telemetry is batched every 30 s, and the browser drops spans past 2,048 queued per batch.
- **First data on a brand-new project** was rejected for a few minutes (`initializeSession` →
  "record not found") until the project was provisioned for observability. The first local session
  was lost. Later sessions were fine.

## Step 2: Instrumenting what the app actually does (simulation runs)

**What we did.** Step 1 showed that the simulator's core work, the SDK traffic of a run, is
invisible. So the engine now reports each run through a small telemetry interface
([src/telemetry.ts](../src/telemetry.ts)). It's a no-op until observability loads, so the engine and
its tests never depend on the plugin. [src/ldTelemetry.ts](../src/ldTelemetry.ts) maps those calls
onto the plugin's manual instrumentation API (`LDObserve`, `LDRecord`) and the app's own SDK
client. About 150 lines in all, plus `@opentelemetry/api` for span context.

**What it adds:**

| Piece | API | What you get |
|---|---|---|
| Run trace | `LDObserve.startManualSpan('simulation.run')` | One trace per run: flags, events, context kinds, interval, and the outcome (`completed` / `stopped` / `time-limit` / `failed`) with counts. A failed run's span has error status and the failure message. |
| Visitor spans | child spans of the run | One `simulation.visitor` span per visitor, parented to the run, with what it was served (`flag=variation (label)`), what it converted, and identify latency. The trace waterfall shows the run's pacing visitor by visitor. |
| Run logs | `LDObserve.recordLog` | *Run started*, *Run ended / failed*, identify failures, and the simulation SDK's own warnings and errors (`log.source: simulation-sdk`), e.g. "Unknown feature flag". Each carries `simulation.run_id`. (`recordLog` starts its own trace, so logs can't join the run's trace; `run_id` is the link.) |
| Handled errors | `LDObserve.recordError` | A failed run (bad client-side ID, missing flag, init timeout) becomes an error group with a stack trace, linked to the session and run trace. Before, these failures were only shown in the app's own UI. |
| Metrics | `recordIncr` / `recordCount` / `recordHistogram` | `simulation.visitors`, `simulation.exposures` and `simulation.conversions` (by flag, variation and event), `simulation.visitor.duration` and `simulation.identify.duration` (ms), `simulation.runs` by outcome. Ready for dashboards and alerts. |
| Session properties | `LDRecord.addSessionProperties` | `simulation_flags`, `simulation_runs`, `simulation_last_run_id` on the session, so you can find "the replay where someone simulated flag X". |
| Custom events | SDK `client.track()` | `simulation-run-started` and `simulation-run-ended` (value = visitors sent). These show up as product-analytics `track` events for funnels, *and* as LaunchDarkly custom events usable as flag or experiment metrics (Step 3). |

**Evidence (Test environment):**
- Failed run (flag that doesn't exist): `simulation.run` span with status **Error** and message
  `Flag "o11y-phase2-missing-flag" was not found in this environment`, all run attributes, and
  outcome `failed`. Logs in order: *Simulation run started* → SDK warning *Unknown feature flag…*
  → error → *Simulation run failed: …*. One new error group whose stack points at
  `SimulationRunner.run` (`engine.ts:174`) in dev. Production stacks will be minified until source
  maps are uploaded (Step 5).
- Completed run (5 visitors, `sim-o11y-test` flag off → everyone gets variation 1 "Treatment",
  60% conversion rate): one trace with a 2.5 s `simulation.run` span (outcome `completed`, 5
  contexts, 2 conversions) and 5 `simulation.visitor` child spans of about 100 ms each, e.g.
  `served: sim-o11y-test=1 (Treatment)`, `converted: phase2-test-event`, `identify_ms: 45`.
  Logs *Simulation run started* / *Simulation run ended: Run finished after 5 contexts*. All six
  `simulation.*` metrics present. `simulation-run-started` / `simulation-run-ended` present as
  product-analytics events.

**What this gives a customer, in one line:** the same plugin that records sessions also takes the
app's *own* domain signals (runs, visitors, conversions, failures), so "what was the app doing when
this went wrong?" is answered in the same place as the replay, with no second vendor.

**Limits noticed:**
- Logs and handled errors get their own trace IDs. Tie them to a run with `simulation.run_id`.
- A run span is exported only when the run ends. If the tab closes mid-run, the run span is lost,
  but the visitor spans, logs and metrics already sent survive.
- Very fast runs make one visitor span each. At about 10 visitors/s that's ~300 spans per 30 s
  batch, well under the browser's 2,048-span queue.
- Simulating against the app's own LD environment hides that run's SDK requests from the in-app
  event log (they match the app's own client-side ID). Other projects aren't affected.

### Step 2 verified on the live site (Production, version `2f87377`)

Test runs on the deployed GitHub Pages site against the real `pay-wall` experiment (3 context
kinds, 5 event keys, 250 ms interval):

| Check | Result |
|---|---|
| Run traces | 4 `simulation.run` traces: 3 stopped runs (53, 10 and 23 visitors) and 1 failed run (flag `pay-wallsdsd` not found, span status Error) |
| Visitor spans | Exactly 53, 23 and 10 `simulation.visitor` spans in the matching traces, so none dropped. Median visitor 150 ms, slowest 290 ms |
| Failed run → error group | 1 error group, linked to the session, version `2f87377`, Production |
| Conversion metric | `simulation.conversions` split by variation (0/1/2) and event key, e.g. `account_created`: 5 / 11 / 10. An experiment-style readout from observability data alone |
| Track events | 4 `simulation-run-started` and 4 `simulation-run-ended` |
| Session properties | The session is found with `simulation_flags=*pay-wall*`; `simulation_runs`, `simulation_last_run_id` present |

**Findings from the live test:**
- **Production stack traces are minified.** The error group's top frame is `Vc.run` in
  `assets/index-B0QlDuxo.js:9:206896`, compared with `SimulationRunner.run` in `engine.ts:174` in dev.
  Uploading source maps (Step 5) is what makes Production errors readable.
- **A page refresh doesn't start a new session.** The tab reloaded onto the new build, and all
  new spans carry `2f87377`. But the session continued (it resumes within 15 minutes), and its
  metadata still shows the version and privacy setting from when it began (`61fffce`, `strict`).
  To demo a setting change cleanly, open a new tab: each tab is its own session.
