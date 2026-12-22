> Historical index for the previous development cycle. The [desk design concept](../DESIGN-CONCEPT.md) and [roadmap](../ROADMAP.md) are archived planning records; see the main [README](../../../README.md) and [documentation references](../../reference/) for current material.

# Journalinator documentation

Contributor documentation for the current source:

- [Right-hand panel work order](RIGHT-PANELS-IMPLEMENTATION.md) — current `ui-slop` UI groundwork,
  resolved design decisions, [OpenCode prompt](RIGHT-PANELS-OPENCODE-PROMPT.md), and
  [interactive reference](reference/journalinator-right-panels-reference.html).
- [Right-hand panel implementation report](RIGHT-PANELS-IMPLEMENTATION-REPORT.md) — delivered
  behavior, validation results, measured bounds, deviations and remaining live checks.
- [0.12.0 optimization report](0.12.0-implementation-report.md) — completed offline milestones,
  validation and pending live checks; [plan](0.12.0-optimization-plan.md),
  [review baseline](0.12.0-review-baseline.md) and [OpenCode prompt](0.12.0-opencode-prompt.md).
- [0.14.0 GM-independent shared journal report](0.14.0-gm-independent-implementation-report.md) —
  opt-in direct player writes, permission setup/rollback, safe Markdown conflict recovery, live
  two-client Foundry results and remaining graph-operation work.
- [GM-independent overnight report](GM-OFFLINE-OVERNIGHT-REPORT.md) — narrow direct writes,
  reversible permissions, visible Markdown recovery, trash/labels/appearance, gated board graph
  proof, performance instrumentation and the latest live two-player evidence.
- [GM-independent Round 2 report](GM-OFFLINE-ROUND-2-REPORT.md) — keyed link/pin/route storage,
  direct board features, per-user undo, copy/paste, recovery budgets and the Round 2 live matrix.
- [Appearance API](../../reference/APPEARANCE-API.md) — targets, envelopes, definitions, resolution, renderers,
  interface tokens, writes and extension rules for `scripts/appearance/`.
- [Undo and Redo](../../reference/UNDO-REDO.md) — independent shared/private canvas histories, native text
  editing, shortcuts, grouping and concurrency safeguards.
- [Shortcuts, deletion and clipboard](../../reference/SHORTCUTS-CLIPBOARD.md) — scoped actions and defaults,
  universal Delete/Backspace, Escape priority, the shared note/pin clipboard, deferred Cut/move
  and chat reference tokens.
- [Sub-board concept](SUB-BOARD-CONCEPT.md) — exploratory proposal for movable, resizable
  grouping surfaces; not part of the current release.
- [Sub-board implementation seams](SUB-BOARD-GROUNDWORK.md) — what the current canvas/storage
  already provides and what the feature still owns.
- [Patch notes](../../../CHANGELOG.md) — public release history.
- [Project overview](../../../README.md) — install, feature summary and module layout.

The right-hand panel work order is the current UI task on `ui-slop`. The 0.12.0 optimization
work order above documents the earlier completed pass. Older release work orders, review ledgers
and design guides remain available in repository history.
