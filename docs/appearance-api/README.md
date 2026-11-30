# Appearance API: executor handoff

Status: historical API work order; implementation and first UI cutover complete on
`appearance-api`. See `09-execution-record.md` and `11-handoff.md` for the result.
Prepared 2026-11-29.

This directory is the complete work order for OpenCode. Read every numbered document before editing code. The coordinator makes assignments and reviews results; subagents implement bounded tasks. Architectural decisions in these documents are binding. Resolve implementation details consistent with them; do not substitute another storage, permission, registry, rendering, or migration design. If source drift makes a decision impossible, record the concrete conflict and stop that dependent task, while continuing independent work.

## Start here

1. Read `AGENTS.md`, then `01-code-audit.md` through `10-contributor-examples.md`.
2. Confirm this is the Journalinator checkout, inspect repository instructions, current branch, HEAD and dirty state. The audited checkout is `/home/Riv/Projects/fvtt-journalinator`; the chat's former `/home/Riv/Documents/ChatGPT/Journalinator` path no longer exists.
3. Start on current `main`. Record its actual HEAD and existing changes. **Create and switch to branch `appearance-api` before any implementation edits or test-fixture additions:** `git switch -c appearance-api`. Do not create `docs/appearance-api` as the branch name. If the branch already exists, inspect it; never reset, overwrite, or silently reuse an unrelated branch.
4. Existing unrelated changes must stay intact and uncommitted by this task. Do not stash, discard, clean, restore, or include them in an implementation commit. A branch switch preserves compatible uncommitted changes; if Git refuses, stop and explain the concrete conflict.
5. Execute stages in order. Run only offline checks specified here. Update the execution record after each stage.

The planner leaves these files uncommitted on main. OpenCode may commit this work order on its implementation branch as a separate documentation commit after coordinator review. No commits to main, merges, pushes, release packaging, version bumps, or deployments are authorized by this work order.

## Delivery boundary: no UI changes

This is an API and machinery delivery. Add registration, settings persistence, permission-aware mutations, pure resolution, palette services, detached rendering adapters, compatibility preservation, subscriptions and offline tests. Expose them under `game.journalinator.appearance`.

**Do not add controls, change existing markup/styles, recolor current surfaces, change existing picker options, replace current card/thread/pin/stamp painting, or mount the new renderers into JournalApp.** New renderers/adapters can be exercised in detached test fixtures and by API callers. Existing rendering continues to use current paths. Internal changes to existing persistence/serialization code are required to preserve appearance data, but must preserve existing UI behavior.

This boundary is intentional: saving new API settings and resolving them is implemented now; making current application surfaces consume those new results is the later UI integration. Do not claim that an API-written custom style is already visible in the current app. `08-ui-map.md` records every deferred integration and control. Do not invent an activation toggle, feature flag, or temporary user-facing settings screen.

## Reading order

| File | Authority |
| --- | --- |
| `01-code-audit.md` | Verified source, dirty baseline and constraints |
| `02-api-contracts.md` | Public API, exact settings and registry contracts |
| `03-storage-and-compatibility.md` | Locations, writes, permissions, preservation, presets |
| `04-palettes-and-interface.md` | Async scene service, GM publication, color roles |
| `05-rendering-contracts.md` | Detached renderers, geometry and asset rules |
| `06-stages.md` | Dependency order, file assignments and acceptance gates |
| `07-verification.md` | Offline test matrix and completion requirements |
| `08-ui-map.md` | Future UI and live-renderer integration map; not implementation scope |
| `09-execution-record.md` | Coordinator-maintained progress and approval record |
| `10-contributor-examples.md` | API usage and executor test examples |

The concept remains six appearance domains: backgrounds, interface, notes, links, pins, stamps. Definition kinds are finer-grained than domains. Presets copy settings; creation templates own content. Body Markdown, geometry, ownership and connection meaning remain outside appearance.
