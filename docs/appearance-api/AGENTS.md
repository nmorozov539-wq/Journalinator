# OpenCode coordinator and worker rules

These rules govern the entire appearance-api work order, including implementation outside this documentation directory. The coordinator must include this file in each worker assignment; directory discovery alone is insufficient.

- Work only on branch `appearance-api`, created from current main at startup. Check branch before every edit batch and commit.
- Act as coordinator. Use subagents for bounded implementation and independent review tasks whenever available. Assign owned files, contract references, dependencies, required tests, and return evidence. Keep shared files (especially `scripts/socket.mjs`, `scripts/init.mjs`, data models, private-store and transfers) under one writer at a time.
- Subagents may edit their assigned files and run offline tests. They must not commit, stage unrelated files, switch branches, launch Foundry, change architecture, or broaden scope. All agents use this same branch. Do not create worker worktrees or additional branches.
- Only the coordinator can approve and create a commit. Require an independent review report, resolved findings, a reviewed exact diff and passing relevant checks. Approval must identify the stage and exact reviewed diff; record it in `09-execution-record.md`. Any further code edit invalidates approval for the changed portion.
- Preserve pre-existing user work. Never use `git add .`, `git add -A`, `git commit -a`, hard resets or destructive cleanup. Stage explicit paths/hunks and inspect `git diff --cached` before committing. Do not commit pre-existing hunks in files this task also edits.
- No live Foundry testing. Do not start a Foundry process, connect a browser to an existing Foundry world, use a live world via sockets, run a live-game macro, or automate a live session. Node, the existing fake Foundry harness, jsdom, injected image buffers and deterministic measurement fakes are the validation environment. A visual uncertainty is documented, never a reason to launch Foundry.
- No UI changes. Read the precise boundary in README. Detached render fixtures are not product screens. Do not modify `styles/*`, localization, product controls or existing DOM structures for this delivery.
- Keep existing body saves, leases, private isolation, history, routing, anchors and undo behavior. Do not introduce a second document store or editor.
- No dependency installation unless required dependencies are actually absent. Use existing ESM JavaScript, Node test runner, jsdom and Showdown. No new runtime libraries, build framework, TypeScript conversion, or bundler.
- If baseline tests fail before edits, record names/output and diagnose; never weaken assertions or declare unrelated failures fixed. No repeated full suites without changes or a specific unresolved concern.
- Report limitations honestly: detached/offline tests do not certify browser pixel appearance or Foundry internals. Do not invent a manual Foundry test requirement as a completion gate.
