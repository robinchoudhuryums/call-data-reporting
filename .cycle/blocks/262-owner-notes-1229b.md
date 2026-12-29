# Owner requests, second message of 2026-12-29 (cycle 262)

| ID | Asked | Done |
|---|---|---|
| DCH-1 | Hover explanations for the day card's values | One tooltip row per figure, with that day's numbers |
| -- | Is there long-term, per-person direct call data? | No. Recommended: a Direct calls section in the Individual Report. Not built |
| CLR-3 | Flag misleading / out-of-date Caller Lookup data; is there a fallback? | The fallback exists (tab copies, then the raw call data held about two weeks). Added: missing workdays in the middle of the range, and a heading |
| RST-2 | Separate Sales Eligibility from Sales, and Techs / Drivers from Field Ops | Membership is the roster sheet, so the split is the owner's edit (Operator State #93). Code change: the insurance block reader no longer breaks when a column is inserted |
| WKE-1 | Automated emails on weekends / holidays | Every scheduled email now waits for a working day |

Not covered by WKE-1 on purpose: emails a person sets off, and Google's own trigger-failure summaries.

OPERATOR ACTIONS / DEPLOY:
- `Company Holidays` sheet must hold the coming year | BLOCKS DEPLOY: N
- Deploy: dashboard, cdr-import, cdr-report (all three `scripts/deploy.sh`)

FOLLOW-ON ITEMS:
- FO-262-65 | stored direct calls keep the old department after a roster move | -> decision
