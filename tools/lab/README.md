# Disposable two-player / no-GM lab runner

`tools/lab/run-gm-free.mjs` is a repeatable, real-Foundry check for the GM-independent shared
journal. It is test tooling only and is never imported by the shipping module.

It covers the current GM-free slice and the two review defects:

- real `JournalApp` creation and Markdown autosave by Alice with no GM online;
- the exact new card rendered and visible on Bob's client (located by note id, not the first card);
- direct creation, movement, concurrent separate-object writes and same-card convergence;
- direct links refused and graph data untouched;
- the broad-rollback defect: a card moved by Bob after Alice's save snapshot must survive Alice's
  failed page write;
- permission rollback to relay (exact prior maps, a real denied player write), then re-enable
  direct and a real allowed player write;
- fresh-player reload persistence;
- server restart, fresh login with no GM, persisted note/card, and a direct write that does not
  resume GM routing.

## Safety rules

- Use only a disposable lab. Set your local paths in the `DEFAULT_*` constants in
  `run-gm-free.mjs`.
- Never use your everyday Foundry data folder or a live campaign.
- The runner refuses to start if the lab module copy does not match the selected source.
- Only a server started by this runner is stopped/restarted. An already-running server is left
  alone and the restart scenario is recorded as skipped.
- All waits are bounded. A failed check writes a screenshot, browser console logs and a JSON page
  snapshot. A reproduced defect is a failing check until it is fixed.
- The module is verified by SHA-256 over `scripts`, `lang`, `styles`, `assets` and `module.json`
  before any world mutation. The loaded HTTP files are hashed again before joining.

Back up the stopped lab before conversion tests, for example:

```sh
rsync -a --delete /home/Riv/Projects/journalinator-gm-free-lab/ \
  /tmp/opencode/gm-offline-run2/lab-backup/
```

## Reproducible run against a committed ref

This snapshots the ref into the evidence directory, checks/copies it into the lab module directory,
starts Foundry, runs every scenario, restarts Foundry for the restart check, restores the lab's
initial write mode and stops the server it started:

```sh
cd /home/Riv/Projects/fvtt-journalinator
node tools/lab/run-gm-free.mjs \
  --module-ref=HEAD \
  --sync-module \
  --start-server \
  --restart-server \
  --out=/tmp/opencode/gm-offline-run2/run-head
```

`--sync-module` first backs up the old served module into `<out>/module-backup/`. Without
`--sync-module`, the runner still verifies the served copy and blocks on a mismatch.

To run against a module directory you already trust (for example a colleague's worktree):

```sh
node tools/lab/run-gm-free.mjs \
  --module-source=/path/to/fvtt-journalinator-worktree \
  --sync-module \
  --start-server
```

To attach to a server that is already running (the restart scenario is skipped because the runner
must not stop a process it did not start):

```sh
node tools/lab/run-gm-free.mjs --module-source=/path/to/checkout --base-url=http://127.0.0.1:30019
```

## Scenarios

Default `--scenario=all` runs:

`ui`, `core`, `links`, `defects`, `rollback`, `reload`, `restart`,
`setupfailure`, `private`, `users`, `multitab`, `recovery`, `boardui`, `graphui`,
`undos`, `gmflap`, `perf` and `round3`.

`round3pins` is available only by name. Use a subset while iterating, for example:

```sh
node tools/lab/run-gm-free.mjs --module-ref=HEAD --scenario=defects --start-server
node tools/lab/run-gm-free.mjs --module-ref=HEAD --scenario=ui,rollback --start-server
```

Other options include `--headful` and the perf-only `--skip-mode-restore` (restores the
fixed world snapshot after shutdown). `--help` prints the complete option list.

## Evidence format

Every run writes a fresh directory (default `/tmp/opencode/gm-offline-run2/run-<runId>`):

- `metadata.json` — source ref/commit, checkout status, Node/Playwright, data path, world;
- `preflight.json` — initial world/mode, loaded module version and served file hashes;
- `module-verification.json` — source vs served tree hash and any missing/changed files;
- `served-module.json` — SHA-256 of the HTTP files fetched before joining;
- `permission-baseline.json` / `setup.json` — ownership baseline and direct-mode grants;
- `run.json` — machine-readable check list, configuration, defects, skips, status and exit code;
- `console/<user>.log` — browser console and page errors for every client;
- `screenshots/` — peer-visible cards and failure screenshots;
- `state/` — failure DOM/world snapshots and error details;
- `server.log` — Foundry output (when this runner started it);
- `blocker.json` — precise blocker when the run could not start or had to abort.

Exit codes: `0` all checks passed; `1` at least one check failed (a reproduced defect stays a
failure until fixed); `2` preflight/blocker.

## Defect checks

`ui` — `legacy-first-card-probe-diagnostic` deliberately repeats the old probe that searched the
first `.jn-card`. It is informational and records `falseNegativeReproduced`. The authoritative
check is `peer-visible-card-by-exact-id`, which waits for `.jn-card[data-id="<noteId>"]` and its
visible body text on Bob's already-open app.

`defects` — the broad-rollback check injects a page-write failure after the layout/geometry update
has succeeded, lets Bob move an unrelated card, then releases the failure. The check fails if the
rollback restores Bob's card. This is a real failure path; the injection only removes the need to
race a live permission revocation between two writes.

## Known limitations

- The lab uses `core.noCanvas=true` for load, but the journal canvas is still required.
- The matrix uses the minimal `jn-lab-system`, not PF2e.
- Multi-device and separate-browser-profile scenarios are not part of this runner yet;
  `multitab` covers same-account browser tabs and separate contexts in one profile.
- `--restart-server` is intentionally unavailable for a server the runner did not start.
