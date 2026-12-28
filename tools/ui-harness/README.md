# Rendered UI harness (audit tooling — never deployed)

Runs the REAL dashboard client (dashboard.html + script.html + styles.html)
in headless Chromium against payloads computed by the REAL server code
(via `tests/harness/loadGas` over fixture sheets + a fake JDBC conn), with
`google.script.run` stubbed. Found the R12-1 blank-missed-chart and R12-2
gray-arrow bugs that unit tests structurally cannot see.

## Run the CI gate (one command, from the repo root)
```bash
cd tools/ui-harness && npm init -y >/dev/null && npm i playwright@1.62.1 && cd -
npm run ci:ui
```
`ci:ui` (→ `ci.mjs`) generates payloads → builds the admin + manager sites →
runs the **asserting** drivers -- four at a time (SPEED-1; `UI_HARNESS_JOBS=1`
for the old one-by-one order), each one's output printed whole when it ends --
and exits non-zero if any of them failed, after naming every failing driver.
**A driver passes on its CHECK COUNT, not on exit 0 (STH-3):** the last value of
its STAGES entry is the fewest checks it may run, read from its own "N/M checks
passed" line, so a block that stopped running fails the gate instead of
shrinking it. Raise the minimum in the commit that adds checks. It SKIPS
cleanly with a message when playwright isn't installed, so it's safe in any
environment. This is what `.github/workflows/ci.yml`'s `ui-harness` job runs.

**The gate runs on a PINNED day (STH-7), never the real one.** `clock.js` moves
`Date` to `HARNESS_TODAY` (2026-10-21) in the generators, the builders, any
driver that reads the clock, and -- first in `<head>` -- every built page; the
time of day stays real. On the real clock the gate went red each January, when
the year to date is a day or two long. So a rule that depends on the DATE (a
month end, a clock change, New Year) needs a unit test: this gate sees one day.
To look at another: `UI_HARNESS_TODAY=2027-01-04 npm run ci:ui`; early in a year
the year-to-date checks fail by nature. A new file that reads the clock must
`require('./clock.js')` first, before `loadGas` (`deploy-tooling.test.js`).

**playwright is the only dependency** — the Chart.js / datalabels /
html2canvas-pro bundles are COMMITTED under `vendor/` and copied into the built
site by `build-harness.js`. `tests/unit/ui-harness-vendor.test.js` pins their
versions to the CDN versions `dashboard.html` loads, so the harness can never
quietly verify the client against a different Chart.js than production ships.

### Running ONE asserting driver by hand — rebuild BOTH roles first
```bash
node gen-payloads.js && node build-harness.js admin && node build-harness.js manager
node drive-cbdept.js          # or any drive-*.js below
```
`build-harness.js` builds ONE site per run and defaults to admin, so after a
client edit a bare `node build-harness.js` leaves `site/index-manager.html`
STALE. That fails two ways, and only one is loud: a manager-side locator for
new markup never matches (a confusing error), **or a manager-side "never
sees / never fetches" check passes VACUOUSLY** because the stale page does not
contain the surface at all (G2: a mutation that removed the admin guard went
undetected until the manager page was rebuilt). `ci.mjs` always rebuilds both,
so the gate itself is not affected -- this is the hand-run trap. When
bite-checking a manager assertion, rebuild the manager site AFTER the mutation.

**A new asserting driver's console check must ignore NETWORK resource errors**
(`/favicon|Failed to load resource|ERR_FILE_NOT_FOUND/i`, as every existing
driver does): the page loads Google Fonts, and a machine that cannot reach it
logs `net::ERR_CONNECTION_REFUSED`, which is not a page defect. A driver that
skipped the filter failed the owner's local deploy gate twice (HN-1, PR #442;
then drive-paused.js, HN-2). ENFORCED since HN-2: `deploy-tooling.test.js`
fails on a gated driver with a console listener and no such filter.

### Asserting drivers (pass/fail — these gate CI)
- `drive-smoke.js [admin|manager]` — (SPEED-2: the gate runs it as two
  shards, one per role, side by side; with no argument it checks both)
  (MD1–MD4, 2026-11-20: no "slipping" anywhere; the Overview chart's Avg
  answer time view and its admin-only Company line; the ONE trend chart
  moving between the brief's Team and Trend rows; Queue health's own chart
  -- row hover / focus, column-heading buttons, calendar -- and a fresh-page
  pass for the prefs self-heal, By agent Daily and the card link in a brief row)
  (QH1–QH4, 2026-11-24, a fresh-page `qhPass`: the queue chart stacked above
  its table at full width with no sideways scroll; the default view following
  the window; the "no calls this period" fold row; violation dates marking the
  chart on Daily, Monthly and Calendar)
  (CCX-2 / CCX-8: three deep-link boots per role -- an Insights link, a
  department link and one with mangled dates -- asserting no request is sent
  twice, one report runs for the linked window, and the provisional window
  ending today is never loaded)
  (since #81 also the generated Individual Report's
  exception-day note; P8: its three count tiles read "<agent> / day" against
  "Team <x> / day" with the totals unchanged and no figure cut off) boots every page as admin AND manager; fails on page /
  console errors, unexpected unmocked RPCs, **blank chart canvases** (the R12-1
  class: laid out and visible but entirely uniform pixels), and horizontal page
  overflow -- at 1440 px AND, in a separate fresh boot, at 360 px (CL-9), where
  a failure names the elements that reach past the viewport. `drive-agent.js`
  runs the same 360 px check on the agent app's two tabs. A third fresh boot
  per role walks browser **Back / Forward** (CL-23): `build-harness.js`'s
  `google.script.history` mock records every push and replays an entry into
  the app's change handler the way a popstate does (`__HARNESS__.historyBack()`
  / `historyForward()`), and the driver asserts one entry per view, no push
  on Back/Forward, a modal closed by Back and reopened by Forward, and an
  admin-only route left closed for a manager. The mock proves the app's half;
  the owner walks S54 in two real browsers for the browser's half. It also
  walks VIEW-AS-MANAGER: enters the preview, checks the admin-only surfaces
  are actually hidden (measured as rendered visibility, not a class),
  reverses cleanly, and throws nothing. Since 2026-10-21 it also checks the
  admin brief re-runs with the bottom Insights region collapsed, that Insights
  Copy image / Print include the brief's sections, and that a side panel's ⓘ
  shows one circled i on hover.
- `drive-f13.js` — (KBF, Batch 9: the half-hour picker opens the missed drill by arrow key and takes focus back on Close; a date chip is pressed exactly when selected; the Insights popover takes focus and returns it; no hover-only label on My Department) the S39 keyboard walk: every non-button click target is
  focusable, activates on Enter/Space, shows a focus ring, doesn't scroll on
  Space, and round-trips `aria-expanded`.
- `drive-subqueue.js` — the collapsible sub-queue groups, the S35
  parent-subtotal parity property, and the combined **and** single-dept CSV
  shapes. The **only automated coverage of any CSV writer in this repo** (S43):
  the exporter Blob-and-clicks, so the driver stubs `URL.createObjectURL` and
  reads the real bytes. Also the header **department switch**, which threw a
  `ReferenceError` in production until a driver first tried it.
- `drive-journey.js` — the **"↳ path" call-path drill**: the origin line,
  the OUTBOUND call reached through the related-call link, and the
  not-entitled refusal. All three were unit-pinned but had never RENDERED
  until this driver clicked one (the dept-selector class of bug); the drill
  was unreachable by any driver until `getCallJourney` was mocked, since
  drive-smoke's unmocked-RPC check would have flagged the call.
- `drive-agentpanel.js` — the My Department **row-click inline agent panel**
  (Batch B): open, day / tab switch, survives a re-sort, the IR button,
  Escape / Collapse focus return, one panel at a time, CSV untouched, 360 px.
  Since 2026-10-21 also the open / close slide (settled = unclipped, a
  closing panel detached at once) and the admin-only outbound call ids;
  since SB-1 the day's outbound split bar adding up to Placed; since ADT-1
  the Inbound and Direct lists' header row sitting at the top of its list;
  since ADT-2 the Direct summary (its totals equal the rows below, the busy
  calls named, "Show all" colleagues) -- its rows and summary come from the
  REAL agentDayDirect_ (gen-payloads 'agentday-direct'). P1 / P2 (2026-11-13): neutral Call ID chips on outbound and direct calls, the "instant" ring, the yellow busy segment, the Direct tab's Direction wording, its outside-number "+N" line, the filter's count line and the sort with focus kept.
- `drive-daybars.js` — (since 2026-10-21 also the target line on % Ans and
  Abandoned %, never among the bars) the team cards' **linked day bars** (Step 4): one
  shared selection, workday / monthly buckets, keyboard + touch, admin-only. Since QD-1
  it also checks the Queue calls and Abandoned % cards' vs-prior chips, and since P6 the
  Longest wait card (its figure is the tallest of its day figures) and the strip's
  balanced rows for its card count.
- `drive-dayqv.js` — the **day quick view** (QV-1, owner 2026-10-29;
  admin-only, released with the day bars): a click on a day bar opens THAT
  day; its cards equal the bars' own readouts beside the range figure; it
  reads that day in ONE getDayQuickView request, then both neighbours in ONE
  prefetch (QV-2; no per-report RPC at all), and a step to the next day
  paints with no new request and sends one for the day after; the QV-3
  loading states (skeletons on a fresh open, the frost relabelled when
  stepping, none for a prefetched day, the agent-day skeleton); the condensed
  agent table with its total row and outbound column; the 18-slot missed
  chart, ring times and "↳ path"; a name opening that agent's day; the
  arrows stepping workdays (ends disabled) and the arrow keys; Escape and
  focus return; Enter on a selected bar; "Open this day on the page"; a month
  bar opening its first workday and then stepping by day (QV-4); a manager
  without it; 360 px.
- `drive-exceptions.js` — **exception days** (Operator State #81): the
  disclosure note on My Department, Insights and the Overview (day, reason,
  calls left out), one striped untinted bar per day-bar card with an
  "Excluded" readout, the admin-only include switch re-asking the summary and
  the missed calls WITH the flag and back, View-as and a manager never seeing
  it, the Overview trend's shaded band + bridged lines, 360 px; EXC-2: the
  Inbound and Direct Calls reports' notes, Agent Day on the day listing its
  calls with the "reports leave it out" note, and the call path drill's mark.
- `drive-notify.js` — the **Notifications** page: sentence rules, History,
  Test send, the manager-layer switch, a manager's Settings section off and
  on (Step 5a); the coaching gates, Met / Rotated / Dismissed and the held
  manager email (Step 5b); the alert reasons' sentences and Preview rows
  (Step 5c).
- `drive-paused.js` — (RP-1, Operator State #99) the admin's "under
  construction" pause, on the two `paused` builds (`build-harness.js <role>
  paused`: outbound AND direct paused, with a note). Manager: the Overview
  tiles' Outbound row, the My Department switch (Outbound / Inbound +
  outbound hidden, the note beside it, the inbound table even with a saved
  Inbound + outbound view), the Insights Outbound and Callbacks sections, the
  agent panel's Outbound tab, figures and day strip all show the note, Direct
  (still held, #98) shows nothing, and no outbound endpoint is called. Admin:
  nothing reads as paused, the outbound view loads, no note shows anywhere;
  View-as a manager shows the pause and leaving it removes it.
- `drive-brief-release.js` — (BRF-1, Operator State #100) the Insights
  brief RELEASED to managers, on the two `brief` builds (`build-harness.js
  <role> brief`: `briefManagers: true` in the envelope). Manager: the brief
  renders under the team cards with no Trend row, the headline banner is
  hidden, the Insights region's own header is gone and its compare line +
  sits on the brief's tools line with no comparison control (RG-1, CA-2), the
  brief's run is the whole department (`agents: []`) against the preceding
  period (no `priorFrom`, CA-1 / CA-2), the Team row opens the trend chart in place on Team total, the
  "Default target" chip points at an admin, no unmocked calls. Admin: View-as
  keeps the brief; Health → "Released to managers" reads ticked and unticking
  + Save withdraws it. The default builds keep the trial (drive-smoke /
  drive-crossstate).
- `drive-deptoutbound.js` — (since LB-2, 2026-10-28, the one-line agent
  table: 7 cells on CSR, the group row with its keys, every inbound and
  outbound bar adding up to its counts with the per-day pace under them, the
  two scales, two rate chips per row and the count changes in the hover, and
  every header's sort; DV-1's four views -- Inbound, the outbound-only table,
  Inbound + outbound, and the Direct table's rows, bars, totals, sort and
  agent panel with no second request; AT-1's table ⓘ -- and the D3 / TDC-1 Team
  Direct Calls panel: loaded with the page, one request per window, skeleton,
  error + Retry, rows that open the Direct view, the coverage note, the
  report button, absent for a manager; since P4 the one-headline one-bar card
  form, the fixed-column table, the loader while the page itself is still
  loading, Team Rings ending above the card on the Inbound view, and the last
  figures kept under a frost while a new range loads; the follow-ons: whole
  percents on the card, the Direct view keeping its rows, Team Rings frosting
  from the page request, and a side panel folding from the keyboard and
  staying folded across a reload; P7: a marked agent's row carries the
  attendance line with the dates in its hover and no reason; P8: an Insights
  card's chip and bars per credited day with the count unchanged, the
  attendance on the marked agent's card only, the gap chart on the per-day
  basis and the call-share benchmark by days worked; an agent's count
  badges vs prior per day worked, an exempt agent's card with no team chip or
  markers and no gap bar (named under the chart), the % Ans marker on the
  manager-excluded team) the My Department **direction switch** (Inbound + outbound
  by default; four views since DV-1)
  and Team Outbound panel (Batches D/F): payload totals, manager and
  View-as fall back to Inbound, panels never overlap, prior-period chips on
  agent rows only, and one request per window (a Refresh never re-sends one
  in flight; the table and the Outbound summary share one store, FO-3).
  Since SB-2/3/6 also the Team Direct Calls and Team Outbound slim bars
  adding up to their totals, and the CSR Transfer detail's two split bars
  (destinations incl. the hatched untracked part, and calls handled per
  agent with the transferred part tier-coloured, sorted by transfers).
- `drive-crossstate.js` — **cross-state sequences** on My Department (E5 /
  ST4), the manager-release readiness check for UX-2 and 6c: a dept switch
  with the brief open (it follows the new dept's payload, tier and default-
  target label), a dept switch in the Outbound view (the direction holds, no
  previous-dept row survives), the brief's Callbacks row never quoting another
  dept, View-as in and out (brief + switch hide, the direction falls back to
  Inbound and returns, the brief comes back WITH its Callbacks row), and the
  Callbacks jump changing direction only from Inbound (F24). The Insights mock
  routes by dept and serves real CSR and Sales captures. Since BR-1 it holds
  the new dept's Insights reply back (`__HARNESS__.delay`, a per-call hold the
  harness stub honours) to check the brief reads "Loading <dept>…" meanwhile.
- `drive-outbound-e.js` — the Overview tiles' outbound line per card window
  and the **Outbound summary** under the outbound table on My Department
  (Batch E; moved out of Insights by UX-1): two-window deltas, shown only on
  Outbound / Both, never for a manager or View-as. Since QD-2 it also checks that the tiles'
  abandoned chips and the sub-queue strip's Abd follow the card window, with
  tooltips, and (QD-3) the "viol MTD" chip's 0 green / 1-3 amber / 4+ red tiers
  (the amber colour on a probe chip, since whether the fixture holds a 1-3
  month depends on the run date). Since SB-3 the tiles' slim connected /
  did-not-connect bar and the summary's one Placed bar (parts add up, five
  vs-prior chips).
- `drive-callbacks.js` — the **Callbacks** section under the outbound table on
  My Department (G1; moved out of Insights by UX-1): lazy (one
  fetch, on open), the shared renderers incl. a drawn chart after a reopen,
  the not-called-back drill's call path, CSV / email, 360 px, and the retired
  modal's `#/report/outbound` deep link (G3) for an admin and a manager; since
  CE-2/CE-3 also both drill lists (episode grouping, the outbound "callback
  path") and the lazy Direct lines block with its repeat-callers list; since
  the follow-ons, the misdial count line (FO-1) and the deep link holding the
  fold at the TOP of the screen while the page settles (FO-3); since
  CB-R1/DL-R2 the callback summary's bar and legend (one base, adding up) and
  the Direct lines summary + department table with its person drill; since
  IC-1..IC-3 the "How this is counted" ⓘ tooltips (bullets + live figures),
  the side-by-side list buttons, the Direct lines chevron and the brief row's
  slide shut and open. EXC-3: the callback summary carries its own exception-day note ("These callback figures exclude it.") as `.exc-part-note`, never the page-level `.exc-note`.
- `drive-cbdept.js` — **Callbacks by department** on the Overview (G2):
  admin-only, lazy (nothing on landing), its own window + sort, grouped rows,
  keyboard expand and sort, CSV bytes, and (CE-3) the company Direct lines
  block, including its spreadsheet-served note (FO-2); since CB-R1/CB-R2 the
  summary that leads with the unreturned callers and its one-base bar, the
  most-not-called-back default order, and a row's own unreturned-caller list;
  since IC-4 its "How this is counted" ⓘ (no fold).
- `drive-admin.js` — (NPS, Batch 10: printing with the Inbound report open prints the whole report and nothing behind it, and the screen comes back; five modals at 390 and 768 px do not scroll sideways as a whole and keep Close on screen; every amber or red value says its tier; every canvas is a named image; the three filled category segments use dark ink in dark mode; P7: the Partial Days editor -- the fixture marks listed with their reason, fixed lists only, a save with no agent refused in place, Save sending date / roster name / share / reason, Remove asking first in danger tone; P9: nothing suggested until asked, Find listing the REAL payload's short days and naming who was not judged, a marked / reviewed / exception day absent, Use filling the form without saving, Whole day moving a day to the reviewed list with no mark added, Save taking the day off the suggestions, and removing a review asking first without the danger tone; the follow-ons: every suggestion cell on one line with the full date as the cell's title, the table being its own sideways scroller at 390 px, the read's duration in the status line, and "Nothing left to look at" once every suggestion is dealt with; Mark all shown asking first with the count and the reason, then one request with each day's own share)
  (KBF, Batch 9: every modal's Escape returns focus to a VISIBLE control -- the opener or its menu's trigger; Help holds 40 Tabs with its topic folds closed; Help topics and theme chips are pressed exactly when selected; the Inbound report's 20 header labels take focus and open their tooltip)
  (CCX-1: text typed on two escalation cards survives a
  "Save comment only" reload, the saved comment comes back empty)
  (DCA-6: a new hire on a former employee's extension, named only by the
  Direct build's Pipeline Health note, is on the Outlier Fix list with whose
  extension it is and their own extension pre-filled)
  (DCA-7: two people on an extension no roster lists sit after the others,
  only they offer "Not an agent", and one click sends that one name, drops
  the row and keeps it restorable)
  (OF-1: a person seen only on the sister company's queue, ext 782, is not
  on the list, and the note under it says one was left off and names the queue)
  eleven **modals** (Alerts, Outlier Fix, Dept Config --
  DCD-1: the "default" note, the Save-all-defaults bar from the real init, its
  confirm and the one no-argument request --
  Access Control, System Health, Caller Lookup, Coaching, Transfer Retries --
  TR-1: the summary, the person tried first, path chips, the department filter --
  Exception Days --
  since #81 its list, the in-place refusal of a missing reason, save, and a
  danger-tone Remove -- and the Agent Day
  report, run past its setup form -- whose outbound cards must carry an admin's
  call id and an OUTBOUND path drill that opens; and, since D1, the Direct
  Calls report -- a clean company run with its chips, then a clamped + gappy
  dept run: the coverage note, the corrected End date, no chips, the int / ext
  split; the Outbound modal is retired, G3; since SB-1/2/5 the Agent Day
  outbound bar, the Direct Calls split summaries adding up to their
  headlines, and the Inbound report -- mocked for the first time -- as one
  answered / rang out / hung up bar plus where the hang-ups happened) and the **Escalations
  worklist**. Each modal must open, render content, trap focus over 25 tabs,
  close on Escape and fit the viewport, with no page or console errors; the
  Escalations page must render its cards, give an admin the dept filter, and
  never duplicate its nav count badge across re-entry (F10). Modal ids come
  from the ROUTER TABLE in `script-4-nav.html`, which is the authority --
  guessing them is what left phase3 silently checking a modal that does not
  exist. Since F1 that mirror is ENFORCED: `cross-file-pins.test.js` fails
  when a `kind:'modal'` route is neither driven by an asserting driver nor
  listed in its `DRIVER_MODAL_EXEMPT` with a reason (the Inbound and Direct
  report modals are the current exemptions -- admin-only while vetted, no
  harness fixture yet). These surfaces had thorough server-side pins and, until this driver,
  nothing asserting that any of them RENDERED. Two walks ride along (broad
  scan Batch 7): Help, the chart tips and the "↳ path" overlay stacked over a
  real report, where Escape must close only the top layer and hand the
  report back its focus trap and scroll lock (UI-1/UI-2); and a FAILED
  Escalations init, which must clear the loader, offer Retry, beacon, and
  recover (UI-4). To force a failure a driver sets
  `window.__HARNESS__.failOnce[<rpc>] = N`: the next N calls of that RPC reach
  the failure handler. To boot on a DEEP LINK a driver sets
  `window.__HARNESS_HASH__` (e.g. `'/report/outbound'`) in an init script; the
  stubbed `google.script.url.getLocation` answers ASYNCHRONOUSLY like the real
  one, so the link lands after boot's default page, as in production. P1 (2026-11-13): Outlier Fix's "Apply selected" marking a ticked unlisted-extension person Not an agent in one request, and the pinned Transfer retries header. P3 (2026-11-13): Transfer retries opens on "Answered, then redirected" -- the switch's counts, the summary, the ranked first answerers, and a row's sender detail, talk times and who took the call. P10 (2026-11-16): the Free / On a call (with whom) / Not known cells with the reason on hover, the match-rate line, the ranking's two extra columns, and all of it hidden when nothing is known. P11 (2026-11-17): the Callback worklist -- no number until asked, one lookup per click shown as logged, an unconfirmed number not shown, nothing in browser storage, Refresh / close clearing it, a refused lookup, and the managers' switch asking first.
- `drive-devoverlay.js` — the O-11 dev overlay and, more importantly, its
  `google.script.run` **probe**. That probe redefines the single object every
  one of the ~91 server calls in `script.html` passes through, so a wrong
  wrapper doesn't degrade a feature — it breaks the whole app while the page
  still paints. The driver therefore asserts the app **works** with the probe
  installed before asserting anything about the panel, and its
  handler-isolation check is **behavioural** (two concurrent chains must each
  invoke their own handler): comparing two reads for identity does *not* catch
  a shared runner, because a fresh Proxy is minted either way. A manager
  gets no overlay even with the localStorage flag hand-set.
- `build-agent.js` + `drive-agent.js` — (KBF-5: the window chip in force is the one pressed chip) the **agent app** (the fourth role's
  separate page): boot, the hidden rank line, rendered teammate-name
  PRIVACY, the History tab, no errors / unmocked RPCs / self-beacons, the
  360 px overflow check on both tabs, and (#81) the "Not counted" exception-day
  note from the real exclusion step.

### Exploratory drivers (artifacts for a human to read — NOT in CI)
```bash
node gen-payloads.js          # Overview/dept/missed/IR/Insights payloads (real server code)
node gen-phase3.js            # Escalations (fake JDBC) + admin-modal inits
node build-harness.js admin && node build-harness.js manager
# NB both roles: `build-harness.js` builds ONE site and defaults to admin, so a
# bare `node build-harness.js` leaves site/index-manager.html STALE. New markup is
# then invisible to half of drive-smoke, which fails on a locator that never
# matches -- a confusing error with a trivial cause. ci.mjs always builds both.
node drive.js                 # Phase 1: Overview + My Department sweep
node drive-insights.js        # Phase 2: Insights
node drive-phase3.js          # Phase 3: Escalations + modals
```
Output: `shots/*.png` + `report*.json` (console errors, overflow, focus walks,
contrast, focus-trap escapes) — findings to read, not a pass/fail signal, which
is why CI runs only the asserting drivers above (via `ci.mjs`;
`npm run ci:ui`). NB `drive-phase3.js` also opens the admin modals, but it
records failures instead of raising them -- `drive-admin.js` is the asserting
version, and the two disagreed: phase3 had been probing a
`#system-health-modal` that does not exist.

**Chromium path** is resolved by `chromium-path.js` — it globs
`/opt/pw-browsers/chromium-<rev>/chrome-linux/chrome` (the path carries the
Playwright browser REVISION, so it moves on image bumps), prefers the full
browser over `headless_shell`, and falls back to Playwright's own registry.
Override with `CHROMIUM_PATH` if your binary lives elsewhere. The old
documented default (`/opt/pw-browsers/chromium`) was a DIRECTORY, not the
binary, so every driver failed with "executable doesn't exist" until you
passed the variable by hand.

**Suppress the first-run chrome** in any new driver, or clicks time out on
the onboarding tour's overlay:
```js
await page.addInitScript(() => {
  localStorage.setItem('cdr.tour.done', '1');
  localStorage.setItem('cdr.ins.intro.v1', '1');
});
```

## Gotchas learned
- fullPage screenshots race Chart.js re-layout (Chromium resizes the
  viewport mid-capture) — trust element/viewport clips, not fullPage, for
  chart pixels.
- The stub's runner must return the PROXY from withSuccessHandler /
  withFailureHandler chains.
- Payload realism: regenerate after server-shape changes (`gen-*.js` call
  the live .gs code, so they inherit shape changes automatically).
