# Journalinator 0.11.2 documentation

This directory is the active work order for the `appearance-api` branch at commit `03f2be1`. The source version is 0.11.2, but the implementation is **incomplete**: the release commits `d42cded` and `03f2be1` are premature metadata, not a finished release. Orders 27–31 (module decomposition) and 33 (CSS split) remain to be implemented; 26, 23, 24 and 32 are only partly fulfilled, and live gates L01–L10 are pending. Follow the [decomposition restart](0.11.2-DECOMPOSITION-RESTART.md) recovery order. The execution record lists every accepted, disproved or pending/blocked work order. Recheck HEAD and code before each work order because line numbers in the source review are snapshots.

Read in this order:

0. [0.11.2 decomposition restart](0.11.2-DECOMPOSITION-RESTART.md): next-session handoff correcting the premature release claim and completing skipped architecture work.
1. [0.11.2 plan](0.11.2-PLAN.md): exact sequence, dependencies, and final shape.
2. [Decisions and contracts](0.11.2-DECISIONS.md): resolved product and technical choices.
3. [Agent workflow](0.11.2-WORKFLOW.md): orchestrator, subagent assignments, review, and commits.
4. [Verification and release gate](0.11.2-VERIFICATION.md): test matrix, live Foundry checks, and acceptance evidence.
5. [Finding ledger](0.11.2-FINDINGS.md): coverage of every review finding and the disposition rule.
6. [Execution record](0.11.2-EXECUTION.md): per-order bases, commits, test evidence and explicit limitations.

The earlier documentation and its supporting screenshots are preserved under [archive/0.11.1/](archive/0.11.1/), along with snapshots of the root README and changelog. The [appearance API review](archive/0.11.1/appearance-api-review.md) is the source audit, not an instruction to implement every suggested patch verbatim. Historical `AGENTS.md` files in the archive govern their historical work orders only; the active 0.11.2 workflow is linked above.

`README.md` and `CHANGELOG.md` at repository root remain the module's public entry points. They are updated at the final version gate, not moved into the archive. Do not edit the archived files to report 0.11.2 progress.
