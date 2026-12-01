# Journalinator 0.11.2 documentation

This directory is the active work order for the `appearance-api` branch. The source version is 0.11.2. The module decomposition, CSS split/cleanup and partial-order follow-ups are complete behind stable façades; offline gates pass. The dedicated Foundry v14 live gates L01–L10 remain **pending** because no safe test world with a GM, two players and a two-tab private owner is available. No tag, push, publish or deploy was performed, and 0.11.2 is not claimed as live-verified. The [execution record](0.11.2-EXECUTION.md) lists every accepted, disproved or pending work order and the recovery commit hashes; the [decomposition restart](0.11.2-DECOMPOSITION-RESTART.md) remains the historical recovery guide. Recheck HEAD and code before each change because line numbers in the source review are snapshots.

Read in this order:

0. [0.11.2 decomposition restart](0.11.2-DECOMPOSITION-RESTART.md): historical recovery guide for the completed decomposition and CSS work.
1. [0.11.2 plan](0.11.2-PLAN.md): exact sequence, dependencies, and final shape.
2. [Decisions and contracts](0.11.2-DECISIONS.md): resolved product and technical choices.
3. [Agent workflow](0.11.2-WORKFLOW.md): orchestrator, subagent assignments, review, and commits.
4. [Verification and release gate](0.11.2-VERIFICATION.md): test matrix, live Foundry checks, and acceptance evidence.
5. [Finding ledger](0.11.2-FINDINGS.md): coverage of every review finding and the disposition rule.
6. [Execution record](0.11.2-EXECUTION.md): per-order bases, commits, test evidence and explicit limitations.

The earlier documentation and its supporting screenshots are preserved under [archive/0.11.1/](archive/0.11.1/), along with snapshots of the root README and changelog. The [appearance API review](archive/0.11.1/appearance-api-review.md) is the source audit, not an instruction to implement every suggested patch verbatim. Historical `AGENTS.md` files in the archive govern their historical work orders only; the active 0.11.2 workflow is linked above.

`README.md` and `CHANGELOG.md` at repository root remain the module's public entry points. They are updated at the final version gate, not moved into the archive. Do not edit the archived files to report 0.11.2 progress.
