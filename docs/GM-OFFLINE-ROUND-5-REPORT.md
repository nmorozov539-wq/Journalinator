# GM independent journal: Round 5 targeted follow-up

Status: targeted verification on `feature/gm-independent-journal` at `20a0733`.
Only disposable lab worlds were used. No module code change was indicated by the evidence below.

## Verdict

The PF2e rollback failure in Round 4 came from a copied test-world backup identity, not a
confirmed module rollback bug. The copied `jn-pf2e-lab` world retained a direct-mode ownership
backup whose `identity.worldId` was `jn-lab`. On switching to `gm-relay`, the module correctly
returned `identityMismatch` and kept the backup; it did not run rollback. The subsequent OWNER
and successful player write were real on that mismatched disposable fixture, but they do not
demonstrate a rollback defect on a world with a matching backup. Do not use that fixture as a
permission regression baseline or force its expected permissions to pass.

Round 4's clean `jn-lab` run did restore all 323 prior document ownership snapshots exactly.
A direct-created Alice page changed from `{default:-1, Alice:3}` to `{default:2}`, leaving her
below OWNER while preserving observer access. The earlier PF2e run's direct-created page stayed
at `{default:-1, Alice:3}` because rollback was rejected before changing ownership.

## Evidence and checks

| Check | Result | Evidence |
|---|---|---|
| PF2e copied-backup diagnosis | Identity mismatch confirmed. Backup `worldId: jn-lab` while loaded world was `jn-pf2e-lab`; re-enable also returned `identityMismatch`, `changed: 0`, `backupKept: true`. | `/tmp/opencode/gm-offline-round4/live-full-pf2e/run.json`, `preflight.json` |
| Clean Round 4 ownership restoration | Passed: 323 prior maps exact; Alice's direct-created page downgraded from OWNER 3 to observer 2. | `/tmp/opencode/gm-offline-round4/live-full-jn-lab/run.json`, `permission-baseline.json` |
| Focused automated permission suite | Passed (`node --test tests/direct-permissions.test.mjs`). | `/tmp/opencode/gm-offline-round5/direct-permissions-test.log` |
| Round 5 clean live rollback | Passed 4/4: exact prior maps restored; both players saw Alice's new page at observer 2; Foundry denied Alice's update and preserved the body; re-enabling direct restored OWNER 3 and a successful update. Final mode was `gm-relay`; the runner stopped its own server. | `/tmp/opencode/gm-offline-round5/rollback-clean-escalated/run.json`, `final-state.json` |

The first Round 5 live launch was blocked before browser work by sandbox `listen EPERM` on
port 30029. The second launch, after approved escalation, used a separate copy of the
disposable `jn-lab` world restored from the fixed snapshot. No further live attempts are planned.
The Round 4 `pf2e-fixture-repair` attempt was blocked by its 90-second PF2e startup timeout,
so the copied PF2e fixture was not repaired or retested. A full live matrix was outside this
follow-up and remains untested here.

## Readiness

The focused rollback behavior is ready for personal testing on a world with a matching ownership
backup or a fresh relay baseline. Treat the copied PF2e world as unsuitable for permission
testing until its backup identity is reconciled on the disposable fixture.
The Round 4 plaintext private-flag delivery limitation remains as documented there.

The focused Round 5 live check used only the separate disposable copy under
`/home/Riv/Projects/journalinator-gm-free-round5-data`. The original lab worlds and existing
uncommitted files were preserved. No module code was changed.
