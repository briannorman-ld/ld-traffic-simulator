# LaunchDarkly observability: what each piece adds

A running log of how observability was added to the Experiment Traffic Simulator, step by step,
with what each step gives you and the evidence that it works. The final customer write-up is drawn
from this.

- **App:** browser-only React/Vite app on GitHub Pages, no backend.
- **LD project:** `traffic-simulator`. `npm run dev` → **Test**, deployed site → **Production**.
- **Service name:** `ld-traffic-simulator`. Version: short commit SHA (`dev` locally).

## Summary: what each piece adds

| Piece | Effort | What it adds |
|---|---|---|
| **Plugins on an LD client** (Step 0) | One file, no other code changes | Session replay, page-load and network traces, web vitals, uncaught errors grouped and linked to their replay, console logs, click analytics. All keyed by the LD context, in the LD project you already use for flags |
| **Knowing what's automatic** (Step 1) | None | Where the gaps are: LD's own SDK traffic is skipped, handled errors aren't reported, click text ignores replay masking. Rage clicks are found from the replay alone |
| **App instrumentation** (Step 2) | About 150 lines behind a small interface | The app's own work as traces, logs, metrics, handled errors and session properties. "What was the app doing when this broke?" is answered next to the replay |
| **Flags on the app** (Step 3) | Five flags and an error boundary | Kill switches and live limits without a deploy. A guarded rollout caught a bad release and rolled it back by itself in about 7 minutes, using only the error data the plugin already sends |
| **Dashboard, alerts, funnel, triage, Vega** (Step 4) | Set up in LD, no app code | One health dashboard; emails on errors, failed runs, slow visitors and rage clicks; a funnel from the SDK's own events; error states that make a regression reopen a group; Vega diagnosing each firing within a minute |
| **Early-run buffer** (Step 4 fix) | One module and its tests | Nothing is lost while the plugin loads: calls made before it arrives are replayed in order with their real times |
| **Source maps** (Step 5) | One build setting and one deploy step | Production errors show file, line and code instead of a minified column, and the maps stay private |

The thread through all of it: one SDK and one project hold the flags, the replays, the telemetry,
the alerts and the release decisions, so each piece builds on the data the others already send.

## What's not covered yet

This covers everything a browser-only app can send, but a few pieces are still missing.

**Not done, and worth doing next:**
- **Connect GitHub to LaunchDarkly.** Vega's investigations couldn't read the repo, so they
  worked from telemetry alone. Error frames also have no link to the source on GitHub.
- **Fix the source file URL.** Production frames show `…github.io/src/…` instead of
  `…github.io/ld-traffic-simulator/src/…` (Step 5). The file, line and code are right.
- **Tune alert thresholds on real traffic.** They were set from a few demo runs: errors and failed
  runs fire above 0, and slow visitors above 1 s at P95.
- **Run an experiment.** The guarded rollout used the built-in error metric. The
  `simulation-run-started` and `simulation-run-ended` events could drive an experiment metric, but
  nobody has tried that.

**Limits we found but didn't work around:**
- Errors aren't linked to flag evaluations by trace, so the flag filter on errors finds nothing.
  The link that works is the user's context key (Step 3).
- The funnel works per session but not per user. The cause isn't known (Step 4).
- Logs from runs that started before the plugin loaded carry the time they were sent, not the run's.
- If a tab closes mid-run, the run span is lost. Visitor spans, logs and metrics already sent are kept.
- A reload continues the same session, so the session's version and settings stay as they were
  when it began.
- Only the API token field is kept out of click events. Other click text is recorded even where
  replay masks it.

**Doesn't apply to this app:**
- **Backend tracing.** The app has no server, so traces aren't followed into a backend
  (`tracingOrigins` is off). An app with an API would add LD's server-side observability SDK and
  turn on `tracingOrigins`, so one trace runs from the click to the database.
- **Page views.** This is a single page with no routes, so there are none to track. An app with a
  router would track a page view on each route change.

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

## Step 3: Feature flags on the app itself (kill switches, guardrails, a guarded release)

The app's own LD client (the one that carries the observability plugins) now evaluates five flags
in the `traffic-simulator` project. It streams, so a change in LD reaches open tabs in about a
second, with no reload.

| Flag | Type | What it does | What it adds |
|---|---|---|---|
| `kill-session-replay` | Kill switch | Stops replay recording in open tabs and restarts it when turned back off | Turn off recording during an incident or privacy concern, without a deploy |
| `kill-rest-api` | Kill switch | Hides the REST API token field and pickers; flags and events are entered by hand | Turn off a dependency (here the LD REST API) if it misbehaves, without a deploy |
| `sim-min-interval-ms` | Guardrail | Floor on the time between visitors (0 / 100 / 250 / 500 / 1000 ms) | Cap how hard the app can drive a target environment |
| `sim-max-run-minutes` | Guardrail | Run time limit (30 / 10 / 60 / 120 min); was hard-coded at 30 | Change an operational limit live |
| `run-summary-card` | Release | `off` / `on` / `buggy` end-of-run summary card | A real release to roll out, with a deliberately bad build to show a rollback |

**What flags add to observability:**
- **Every evaluation is recorded.** The plugin adds a `feature_flag` event per evaluation to the
  session (key, value, context), with no extra code. A session shows which variation that user
  was served when a bug happened.
- **Guarded rollouts measure the release on real users.** A rollout serves the new variation to a
  share of users and compares their error rate with the rest. If it regresses, LD rolls the flag
  back by itself. The built-in "User error rate" metric needs nothing from the app beyond the
  error data the plugin already sends with each user's context key.
- **A rollback in LD reaches users at once.** With streaming, open tabs switch variation within a
  second, and the card recovers without a reload.

### Verified in dev (Test environment)

| Check | Result |
|---|---|
| Live updates | All five flags changed in open tabs without a reload |
| `kill-rest-api` | Token field and pickers replaced by the "turned off" notice |
| `sim-min-interval-ms` = 1000 | "Runs currently wait at least 1000 ms" hint; the run log shows the raised interval |
| `kill-session-replay` | Recording stopped, then resumed in the same session when turned back off |
| `run-summary-card` | `buggy` shows the fallback text, `on` shows the card, and switching `buggy` → `on` recovers the card live |
| Error data | Error group "Cannot read properties of undefined (reading 'filter')", tagged `error.caught_in: RunSummary`, with the user's context key |
| Flag evaluations | Recorded for all three values of `run-summary-card` |

**Findings:**
- **An error boundary has to wrap the code that throws.** The first build called the broken code
  in the same component that returned the boundary, so the whole app went blank. The card now
  renders as a child of the boundary. The failure stays inside the card and is still reported.
- **The boundary needs a reset.** Without one, the card stayed broken after the flag rolled back.
  It's keyed by variation and run, so a rollback brings the card back.
- **An error isn't linked to the flag by trace.** LD's `feature_flag.key=…` filter on errors only
  matches errors in the same trace as the flag evaluation, and the plugin records each error in a
  trace of its own. The link that works is by user: the error carries the context key, which is
  what the guarded rollout's error-rate metric uses.

### Guarded rollout verified on the live site (Production, version `1b5a952`)

Rollout of `buggy` against `off` on the default rule, by `user`, in stages of 25% then 50%
(30 min each), monitored on "User error rate (LaunchDarkly)" with auto-rollback. Traffic came
from `npm run traffic` (`scripts/traffic.mjs`): headless browsers with empty storage, each a new
anonymous user, each running one 5-visitor simulation so the card renders.

| Check | Result |
|---|---|
| Split | First 40 users: exactly 10 `buggy` (fallback shown) and 30 `off` (no card) |
| Errors | 10 occurrences in 10 sessions, Production, version `1b5a952`: one per `buggy` user, none from `off` users |
| Verdict | Metric `regressed`, status `reverted_regression_detected` |
| Time to rollback | 7 min 10 s after the rollout started, still in stage 1 (25%). Nobody touched the flag |
| After rollback | Every new user is served `off`. In a second batch, the 2 users who loaded just before the rollback still got `buggy`; all 13 after it got `off` |

**What this adds:** a bad release was caught and undone in about 7 minutes, seen by a quarter of
users, with no person watching. It used only the error data the observability plugin already
sends: no custom metric, no alert, and no code beyond the error boundary. The same flag's Monitoring
tab, error group and session replays show which users were hit and what they saw.

**Limits:**
- Guarded stages top out at 50%; the rollout completes after the last stage passes.
- The verdict needs both arms to have users. With the built-in error metric, an arm with no
  errors at all (here `off`) is fine.
- Users who already loaded the bad variation keep it until their tab gets the change (with
  streaming, about a second) or, without streaming, until a reload.

## Step 4: Using the data in LaunchDarkly (dashboard, alerts, funnel, error workflow, Vega)

Steps 0–3 put data into LD. This step sets up what a team would look at and be paged by. All of
it lives in the `traffic-simulator` project; nothing here changes the app.

### Dashboard: "Traffic simulator: app health"

An environment picker at the top (default Production) feeds every chart.

| Group | Panels | What it answers |
|---|---|---|
| Headline | Simulation runs, Failed runs, Simulated visitors, App errors | Is the app healthy and being used? |
| Simulation runs | Runs per hour by outcome; time per visitor (P50/P95); SDK identify time (P50/P95); conversions by flag, event and variation | Is the core job working, and how fast? |
| Releases and errors | Errors per hour by release; a note on the guarded rollout; top errors with users hit and where they were caught | Did a deploy or a flag change break something? |
| User journey and experience | Funnel: opened the app → started a run → finished a run; web vitals P75 (LCP, INP); sessions and sessions with rage clicks | Do people get value, and is the page fast? |

LD also generated a "User Insights" dashboard on its own (active users, top pages, web vitals,
errors by browser). The custom one adds what only this app knows: runs, outcomes, visitor
latency and conversions from the Step 2 metrics.

### Alerts (all Production, email, with Vega investigation)

| Alert | Fires when | Built on |
|---|---|---|
| App errors in Production | Any new occurrence of an open error group in 5 min | Automatic error capture (Step 0) |
| Failed simulation runs | `simulation.runs` with `outcome=failed` above 0 in 15 min | Custom metric (Step 2) |
| Slow simulated visitors (P95) | P95 of `simulation.visitor.duration` above 1 s (warn at 500 ms; normal is about 250 ms) | Custom histogram (Step 2) |
| Frustrated session (rage clicks) | Each session with rage clicks | Session replay (Step 0) |

Each firing emails the maintainer and starts a **Vega** investigation, read-only, with access to
the GitHub repo so it can line a firing up with recent commits. It posts its diagnosis to the
same email.

### Funnel

Opened the app (`$ld:telemetry:session:init`, sent by the SDK) → started a run
(`simulation-run-started`) → finished a run (`simulation-run-ended`). Grouped per session: in
Production, 57 sessions opened the app, 46 started a run, and all 46 finished. The first step needed
no code; the other two are the track events from Step 2.

### Error workflow

Error groups have a state, and Errors alerts count only open groups:

| Group | State | Why |
|---|---|---|
| `buggy` summary card TypeError | Resolved | Fixed by the rollback. If someone serves `buggy` again, the group reopens and the errors alert fires: a regression signal for free |
| Flag "pay-wallsdsd" not found (Production) | Ignored | A user typo, expected input. The Failed simulation runs alert still covers it |
| Phase 1 and 2 synthetic test errors (Test) | Resolved | Test noise |

**Findings:**
- **There are no page-view events.** The plugin records clicks and track events for this
  single-page app, but no `page_view`, so the funnel starts at the SDK's session-start event.
- **Per-user funnels don't link here.** Grouped by user context key, only 1 of 57 users reached
  step 2, though LD holds 55 run-started events; the cause isn't pinned down. Per session works, and
  with one session per visit it answers the same question.
- **Dashboard tags are off for this account** (a feature flag on LD's side), so the dashboard has none.
- **Runs started before observability loaded weren't reported (fixed).** The plugin loads in its
  own chunk (about 760 KB) after the page, and until then the app's telemetry was a placeholder that
  did nothing. A run started in the first second or so took that placeholder for its whole life, so
  it sent no trace, metric, log or error: only console output the plugin captured once it loaded.
  The traffic script clicked Start at once, which is why LD counted 47 completed runs where the
  script finished about 55, and why the first alert test sent nothing. The placeholder now buffers
  every call and replays it in order once the plugin loads (`src/telemetry.ts`); a run that spans
  the load forwards straight through after the replay. Verified by holding the chunk back 6 s: a
  run that finished in under a second still arrived with its run span and both visitor spans at
  their real times, its metrics and its logs. Logs carry the time they were sent, not the run's
  (the plugin's log call takes no timestamp). If observability is off or fails to load, the buffer
  is dropped.

### Alerts verified on the live site (Production, version `d077325`)

One scripted user on the hosted app ran a simulation against a flag key that doesn't exist.

| Step | Time (UTC) | Result |
|---|---|---|
| Run fails, error recorded | 19:38:35 | Error group created; `simulation.runs` `outcome=failed` = 1 |
| App errors in Production | 19:41:05 | Fired (about 2.5 min after the error) and emailed |
| Failed simulation runs | 19:42:05 | Fired and emailed |
| Vega investigations | 19:41:44 and 19:42:51 | Both completed within a minute of their alert |

**What Vega found without being told:** the flag never existed (no audit-log change for it), the
session was headless with no activity, and the same error ran on a dev build 36 s earlier, so it
called the firing a scripted test of the alert pipeline. It tied it to the earlier `pay-wallsdsd`
typo, noted that the minified Production frame can't be read without source maps, and suggested
two changes: keep user-input errors out of the errors alert, and report a bad flag key as its own
run outcome, alerting on the failure rate rather than "above 0".

**Changed after the test:** the errors alert now leaves out `*was not found in this environment*`.
Each mistyped key makes a new error group (the key is in the message), so ignoring one group
didn't silence the next. Failed simulation runs still covers bad keys.

**Limits:**
- **Alerts take a few minutes.** About 2.5–3.5 min from the event to the firing: export (up to
  30 s), ingestion, then the alert's own evaluation schedule.
- **Vega can't read the repo yet.** Both investigations said the repository wasn't available in
  their workspace, so they worked from stack frames and telemetry only. Connecting GitHub to LD would
  let them read the code and line firings up with commits.

## Step 5: Readable Production stack traces (source maps)

**What we did.** The production build now writes source maps (`build.sourcemap: 'hidden'` in
[vite.config.ts](../vite.config.ts), so the bundles don't point to them). The deploy workflow
([.github/workflows/deploy.yml](../.github/workflows/deploy.yml)) uploads them to LaunchDarkly with
`ldcli sourcemaps upload`, then deletes every `.map` file before publishing, so they never go public.
- **Version:** `--app-version` is the short commit SHA, the same version the plugin reports, so each
  error is matched to the maps of the build it came from.
- **Base path:** `--base-path ld-traffic-simulator` is the site's path on GitHub Pages. ldcli stores
  each file under the version, then the base path, then its path inside `dist`. That matches the
  bundle URLs in the stack frames (`/ld-traffic-simulator/assets/index-….js`).
- **ldcli:** version 3.16.0 from its GitHub release, sha256-checked before it runs (`npx` doesn't
  work: the npm package only downloads the binary in a postinstall step).
- **Token:** an LD API access token with write access, stored as the `LD_ACCESS_TOKEN` Actions
  secret. Without it the step logs a warning and skips, and the deploy still goes out.

**Verified on the live site (Production, version `5a65161`):**

| Check | Result |
|---|---|
| Upload | Checksum OK; both bundles (`index`, `observability`) and their maps uploaded |
| Maps not public | `assets/index-TSfxp8dQ.js.map` returns 404; the bundle has no `sourceMappingURL` comment |
| Error before (raw stack the browser sent) | `Tl.run` at `assets/index-TSfxp8dQ.js:9:221014` |
| Error in LD | `src/sim/engine.ts:184:22`, with the line that threw and three lines either side |

**What this adds:** a Production error reads like a dev one: file, line and the code around it,
instead of a column in a minified bundle. Vega's earlier investigation said it couldn't read
the minified frame; it now gets the real file and line too.

**Findings:**
- **The source file shows a slightly odd URL.** LD shows `https://briannorman-ld.github.io/src/sim/engine.ts`
  (without `/ld-traffic-simulator`). The maps list sources as relative paths
  (`../../src/sim/engine.ts`), and LD resolves them against the bundle's URL. The file, line and
  code are right; only that displayed URL is off.
- **Maps upload per deploy.** Each version needs its own maps. An error from a tab still running an
  older build resolves only if that build's maps were uploaded too.
