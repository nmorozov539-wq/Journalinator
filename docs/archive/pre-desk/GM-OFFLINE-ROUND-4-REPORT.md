# GM independent journal: Round 4 implementation and verification

Status: implementation in progress on `feature/gm-independent-journal`. This record uses only
the disposable `journalinator-gm-free-lab` Foundry 14.367 worlds. No merge, push, release,
main branch, Foundry core or live campaign edit is part of this work.

## Scope and accepted behavior

Riv accepted the current UI private meaning of private journals. Foundry still delivers
plaintext private page flags to another connected client; that existing delivery behavior is
recorded separately from access regressions. Owner UI access and write denial for other
players remain required. No encryption or new privacy architecture is in scope.

## Local implementation commits

| Commit | Change |
|---|---|
| `8c28335` | Recoverable direct free-pin and mixed Cut cleanup, including external note and pin references, destination confirmation and same-operation retry. |
| `2afe1a8` | Recoverable direct pin merge, anchor/free-pin conversion and referenced main-pin redistribution, with graph-safe undo/redo. |
| `fa5e3b2` | Narrow Markdown save refresh and avoid the global appearance invalidation that re-rendered 306 cards. |
| `1ddb89e` | Record Foundry-normalized pin and anchor values for direct conversion/redistribution undo and safe retry. |
| `20a0733` | Add repeated large-board timing, network/profile evidence and native keyboard/two-player pin browser checks. |

The direct workflows use durable operation IDs and per-key conflict checks. They avoid whole
layout-map writes and broad rollback. Source cleanup follows confirmed destination creation.

## Verification to date

- `npm run check && npm test`: **208/208 test files passed** on the integrated build after
  `1ddb89e`; log: `/tmp/opencode/gm-offline-round4/npm-test-integrated.log`.
- Focused direct clipboard, pin, attachment, appearance-runtime and UI-refresh suites passed.
- Real Foundry two-player Round 3 scenario, before the latest UI additions: 6/6 passed at
  `/tmp/opencode/gm-offline-round4/live-round3-escalated/run.json`. This includes native
  keyboard Cut/paste shared to private and back, Markdown history, pin undo and peer updates.
  Bob received Alice's plaintext private flag (`knownPlaintextDelivery: true`, 929 bytes),
  but was not owner and his update was denied.
- Integrated Round 3 PF2e browser run: **8/8 passed** on the 234-note isolated fixture.
  This includes actual keyboard note and mixed note/free-pin Cut/paste across shared/private
  boards in both directions, saved source removal and UI revisit, Markdown history, and pin
  merge → conversion → referenced main-pin redistribution with undo/redo and Bob's peer state.
  Evidence: `/tmp/opencode/gm-offline-round4/live-round3-pf2e-fixed/run.json`.
  The pin sequence also passed alone at `/tmp/opencode/gm-offline-round4/live-pin-fixed/run.json`.
  The full integrated live matrix is running.

## Matched large-journal measurements

The fixed fixture is a snapshot of the disposable 320-note `jn-lab` world at
`/tmp/opencode/gm-offline-round4/fixed-world/jn-lab`. Each completed run restores that same
world before measurement and takes three samples per operation. App open includes a fixed
500 ms harness delay. Save includes the editor's 600 ms settle window; typing response was
not measured. Browser evaluation adds about 4–12 ms to save time. The median excludes no
cold sample; the three samples are shown to make cold versus warm behavior visible.

| Build | Open samples ms | Save samples ms | Peer move samples ms |
|---|---:|---:|---:|
| `2afe1a8` baseline | 5425, 5459, 6445 | 6051, 1923, 1626 | 1388, 1518, 1429 |
| First narrow refresh experiment | 5964, 6006, 5992 | 5675, 2026, 2112 | 1378, 1606, 1521 |
| Immediately before appearance fix | 8269, 10944, 7368 | 9643, 4061, 2390 | 1875, 2009, 2109 |
| After appearance fix | 4086, 4755, 7170 | 1163, 1161, 1400 | 5838, 1659, 2119 |

The first experiment did not improve matched timings. A subsequent real-browser profile
showed Alice re-rendering 306 cards on save, with 3.7 seconds in card rendering. Foundry's
page update includes `_stats`; allowing that metadata selected the narrow note refresh, but
a second full refresh still came from the appearance runtime. It emitted a global settings
invalidation on *every* page update. The runtime now skips that invalidation when a note
update contains only body/save fields. Appearance, layout and graph updates still take the
normal invalidation path. The profile after this fix shows one card rendered on Alice and
one on Bob, with no full `canvas.update` call on the save. The matched median save improved
from 4061 to 1163 ms (71%) in the immediately adjacent runs; the first cold save improved
from 9643 to 1163 ms. Raw evidence:
`/tmp/opencode/gm-offline-round4/perf-fixed-clean/run.json` and
`/tmp/opencode/gm-offline-round4/perf-after-appearance-fix/run.json`.
Open and peer-move samples vary substantially, so no improvement is claimed for them.

Active GM work was zero in direct-mode measurements. The peer move used zero module relay
emits. A 57-byte body stored 1875 bytes of note system with one save claim after the fix.
During a grant/save/end-edit window, CDP counted one sent and one received WebSocket frame
on Alice (953 and 1065 bytes) and one received frame on Bob (1080 bytes). This counts all
Foundry WebSocket traffic in that short window, not only module payloads. Peer move medians
above include acknowledgement plus peer observation.

## Local setup

Install the files from this branch as the Journalinator module in a disposable Foundry v14
world; there is no build step. The released `gm-relay` setting remains the default. A GM can
enable `direct` in Journalinator settings after the permissions setup reports ready. Alice
and Bob should have player ownership of the shared container; private workspaces are assigned
to their owners. Use the `jn-lab` or isolated `jn-pf2e-lab` fixture for evaluation. This
branch has not been merged or published.
