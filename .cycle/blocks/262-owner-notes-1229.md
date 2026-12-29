# Owner requests after the PR 462 deploy (2026-12-29, cycle 262)

| ID | Asked | Done |
|---|---|---|
| WWP-2 | The work-window pill need not be at the top of the page | Removed. The text leads the ⓘ beside the agent table's title on Inbound and Inbound + outbound; Help points there |
| DDS-1 | The Direct table shows 0 for agents who appear to have direct calls | The day boxes under a Direct row counted queue rings. `getAgentDayStrip({ view: 'direct' })` counts the row's own store; the day opens on its Direct calls tab |
| DWC-1 | Show direct calls not from the agent's own department (admin) | `getDirectCallerDepts` + three admin-only columns and a line on the Direct view |
| icon | Red flag -> red exclamation mark | `insBriefTierIconHtml_` |

Found on the way: switching the table to Inbound left an open agent panel behind in the hidden table; it now moves.

Limits of DWC-1, stated on screen: the per-call list starts 2026-03-18 and has gaps; a caller on no roster column is counted apart; a parent and its sub-queue count as different departments; a ring missed while on another call is in neither rate; the mark needs 5 answerable calls from each side and a 10-point gap.

OPERATOR ACTIONS / DEPLOY: dashboard only (`scripts/deploy.sh .`). BLOCKS DEPLOY: N.

FOLLOW-ON ITEMS:
- FO-262-64 | script-10-escalations.html -- an overdue escalation still shows a ⚑ flag | -> decision
