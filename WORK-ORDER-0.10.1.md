# Journalinator 0.10.1 — mental-health

## Authority and execution boundary

This is the sole active implementation work order. It replaces the removed 0.10.0 handover, design defaults, acceptance programme and progress ledger. Historical documents, code comments and existing tests are evidence about the implementation, not permission to override this contract. The user's subsequent instructions take precedence. Do not resurrect removed vault, actor-linking, block editor, migration or statistics features.

Target checkout: `/home/Riv/Documents/ChatGPT/Journalinator/mental-health`.
Branch: `mental-health` (Git cannot represent the requested space in “mental health”).
Baseline: commit `985a72e`, version 0.10.0. Target release: 0.10.1.
Do not work in the dirty 0.9.4 checkout at `../worktree`, or change the checkout at `/home/Riv/Projects/fvtt-journalinator`, which may be linked to live Foundry data. Never reset, clean or overwrite unrelated work.

Implement this repair, not a redesign. The main chat is the coordinator: inspect, assign, review, integrate, verify and report. Implementation belongs to subagents with explicit file ownership. Do not ask the owner to choose designs already settled below. If a requirement truly cannot be implemented within these boundaries, report the concrete conflict; do not silently substitute another behavior.

## Fixed product decisions

### R1. Pin tool cancellation

Right-click anywhere on the canvas while the pin tool is active cancels the pending gesture and deactivates the tool. Clear its active toolbar state, preview thread and transient pointer/capture state. That click must not also open a creation/context menu, create a pin/link, move an existing pin or delete completed work. A subsequent ordinary right-click retains the normal context menu. Existing Escape cancellation remains supported. Cover idle activation and an in-progress gesture. Existing pin mechanics and completed links remain unchanged.

### R2. Notes are Markdown content, presets are starting content

Retain one Markdown body and permanent note ID. No separate title field, mandatory wizard or new stored note-type system. First-line nonempty H1 is the title; duplicate titles remain allowed. Blank creates an empty note, selected but not automatically editing, with no prompt demanding input.

Document seeds exactly `# Your cool title`.
Profile seeds exactly these lines, separated by blank lines:

```markdown
# Your cool title

![](image-link-here)

## Your cool annotation
```

These are visible, dimmed, editable placeholders, not a floating Add title overlay. Localize placeholder copy for EN/RU. A placeholder image is a quiet in-paper slot, not a broken-image icon or a network request to `image-link-here`. Clicking a placeholder starts editing that slot and selects its placeholder text for replacement. Normal content double-click starts editing. Do not replace arbitrary user-authored matching text: track untouched template slots explicitly as minimal template metadata, clear each slot's marker when edited, and preserve markers across save/reload and supported copy paths. Do not add placeholders to existing notes. Ordinary reader rendering shows the dimmed template slots until replaced. Placeholder annotations must not appear in search as authored content.

Typing H1 into a Blank gives document presentation. Adding a standalone Markdown image after that H1 and an H2 below it gives profile presentation without an extra Layout command. Infer effective presentation from the body; preserve source text and existing IDs. A first-line H1 followed by image with optional H2 is the profile pattern; blank lines are allowed. Existing parser safety, code/comment handling and heading rules remain. Invalid profile structure falls back to document/plain without deleting anything. Existing explicit Profile notes remain readable. A preset does not permanently lock presentation; changing content can change presentation. Remove conflicting user-facing layout overrides from the normal note controls; retain schema compatibility as needed without a data migration project.

### R3. Size and geometry

Only an empty/short untitled Blank may use the compact 220-board-pixel width. Document and Profile begin at 300 board pixels, minimum 190 pixels paper height, including untouched placeholders. These values are the concrete defaults for this patch. Content may grow to the existing 380-pixel automatic width cap and then vertically. Preserve manual resizing and Auto behavior; Auto for titled/profile content must not collapse to compact size. Clearing all structure may return a note to Blank sizing.

The painted paper, card layout rectangle, selection outline, hit area and bottom-right resize handle must use the same dimensions. The handle sits at the visible paper corner, allowing the normal small selection stroke offset. There must be no large invisible rectangle below a short strip of paper. Correct the sizing/DOM/CSS cause, not just hide the selection outline. Keep the main pin at its existing world position during automatic growth/shrink. Support zoom, rotation, content edits, image load, manual resize, Auto and reload without clipping content or shifting completed links.

### R4. Editing and controls

Double-click text to edit in place. Left-click outside the note and its own controls ends editing, flushes pending content through the existing save path and releases the edit lease. Preserve drafts/recovery if save fails; do not falsely report Saved or discard text. Clicking another note closes the first safely. Clicking controls, a popover or the image picker belonging to the note is not an outside click. Escape retains safe close behavior and IME composition must not be prematurely committed.

Remove the floating horizontal note toolbars, Add title ghost, and Done action. No Save/Done confirmation ritual. Use the existing link-control right-side column pattern for selected-note controls: small icon buttons at the canvas right edge, labels on hover/focus, anchored popovers. No new top/bottom bar around the paper. Keep keyboard labels/focus support. The column offers Edit, camera+, Appearance, Size/Auto and existing applicable note actions; no Title/Divider/Portrait scaffolding toolbar. Existing text Markdown operations remain available through typing. Reuse the existing controls infrastructure; no new design system. Do not change the link column.

Shared and private notes receive the same interaction fixes. Preserve shared lease ownership, remote previews, autosave, no-GM read-only rules, private ownership, history and recovery. Do not port private editing onto a GM-required path.

### R5. Camera+ and images

Camera+ remains available for an editable selected note, both outside and inside editing. Reuse the existing image dialog/picker and supported Foundry upload API so the user can choose a device file or enter an image URL. Do not invent a server or bypass permissions. In editing, preserve the source caret/selection across dialog focus and insert standard Markdown image syntax at that position (replace selected text). Outside editing, append an image paragraph to the end through the normal authorized edit/write path. Choosing an untouched profile image slot replaces that slot. Cancellation changes nothing. Upload failure or denied permissions shows the existing error path and leaves content intact. Never place an OS path or blob URL into persisted shared Markdown; use the returned Foundry-accessible path. Retain URL validation/escaping.

### R6. Smooth paper, no redesign

Remove procedural grain/noise texture from every built-in note skin, including layered backgrounds/pseudo-elements. In particular audit `styles/stylized.css` and its `--jn-sc-grain` use. Keep paper color, fonts, corners, shadows and the board background. Do not delete a shared asset still used by the board. Explicit user-selected decorative images are not the default grain and remain supported.

### R7. Deferred scope

Do not redesign links, their style-menu icon, menu wording or materials. Preserve working controls and hang/slack. Serial A→B→C linking is a recorded follow-up, not part of 0.10.1; no shortcut is introduced in this patch. No global visual refresh, feature audit, schema rewrite, dependency upgrade, performance campaign or unrelated cleanup.

## Repository map and delegated work

Read relevant code before editing. Useful seams: `scripts/templates.mjs`; `scripts/layouts/`; Markdown parser/rendering modules; `scripts/sizing/measure.mjs` and `geometry.mjs`; `scripts/editor/source-surface.mjs`, `toolbar.mjs`, `session.mjs`; `scripts/app/editor.mjs`, `private-editor.mjs`, `canvas.mjs`, `journal-app.mjs`, `private-workspace.mjs`; image dialog/picker; `styles/journal.css`, `stylized.css`; `lang/en.json`, `ru.json`. Locate actual callers; this map is not a claim that one file alone owns behavior.

Coordinator first records branch, clean/dirty status and exact baseline commit. Create a compact `PROGRESS-0.10.1.md` recording each task, owner, allowed files, result, tests and remaining limitations. This is an evidence ledger, not a competing specification. Do not copy the old multi-phase programme.

1. **A — content/templates:** subagent owns templates, parsing/effective-layout logic and minimal template metadata, with focused tests. Implements R2 and supplies resolved presentation/placeholder contract to B and C. No app or CSS edits.
2. **B — sizing:** distinct subagent owns sizing modules and geometry tests. Implements numerical and coordinate behavior in R3 using A's agreed interface. No app or CSS edits. May work concurrently with A once the interface is fixed.
3. **C — interaction integration:** after A/B, one subagent owns app/editor/canvas integration, editor toolbar/source surface, image flow and localization. Implements R1, R4, R5 and integrates A/B into shared/private paths. These share canvas/editor files: do not create competing pin and editor writers. Minimal store/socket edits only if demonstrably required for placeholder metadata or existing authorized write paths; coordinator assigns ownership before editing.
4. **D — paper and geometry CSS:** subagent owns styles and relevant style tests; implements R6 and the paper/outline/handle portion of R3. May run beside C only after they agree DOM selectors and dimensions. No JS edits.
5. **E — independent scoped review:** a read-only subagent checks the diff against R1–R7 and checks targeted evidence. No Foundry session. Report concrete failures and file locations; return fixes to the owning agent. Do not start an architectural audit.
6. **Coordinator — finish:** integrate, resolve conflicts, run bounded final checks, update version metadata/patch notes/changelog and build the local package. Report outcome against every acceptance row below.

At most three implementation subagents concurrently. Each assignment must quote relevant R requirements, identify exclusive files, name tests, and state the testing prohibition. Agents return changed files, behavior, commands/results and uncertainties. Agents do not independently commit, merge, publish or spawn more agents. Coordinator reviews before accepting work. Shared-file work is serialized; parallelism is for genuinely independent changes. Coordinator may make small integration/documentation fixes, but does not quietly replace delegation with solo implementation.

## Testing contract — hard limit

Reading installed Foundry source and writing/running focused unit or integration tests against its APIs or test doubles is allowed. Existing Node/jsdom tests are allowed. NO launching/joining/controlling Foundry, no real GM/player sessions, no disposable worlds, no browser automation connected to Foundry, no multiplayer matrix, no full end-to-end smoke, no stress run and no deployment to test. Do not invoke old harnesses or resume old verification gates. An isolated static DOM fixture may check this patch's paper geometry only; it must not boot Foundry or become an end-to-end suite.

Each owner runs only tests for their changed behavior. Coordinator runs `npm run check` and the local Node suite `npm test` once after integration. This finite local regression suite is allowed; “full scope testing” of the product/runtime is prohibited. Repeat a failed relevant subset after a fix; rerun the whole suite only if a subsequent cross-cutting change requires it. Bound individual test commands to 120 seconds; stop and diagnose a timeout rather than looping or opening Foundry. No test-count target. Do not weaken valid assertions to get green; update assertions only when this document explicitly changes their expected behavior. Record unavailable dependencies/tests as blocked rather than inventing results.

### Required evidence

| ID | Acceptance evidence from focused automated tests or inspection |
|---|---|
| A1 | Active idle/drawing pin tool + right-click cancels once; no menu or persisted side effect; ordinary next right-click works. |
| A2 | Blank empty and idle; Document/Profile seeds render dimmed editable slots; untouched image slot makes no request; source replacements survive reload. |
| A3 | Blank → H1 → image/H2 yields document then profile without Layout action; malformed structure preserves source and falls back. |
| A4 | Document/Profile start 300×at least 190; compact Blank allowed; manual/Auto/content changes use consistent paper and selection geometry. |
| A5 | Double-click enters; outside left-click saves/closes; controls/picker do not close prematurely; failed save preserves draft; lock release is exercised with transport doubles. |
| A6 | No floating note toolbar/Add title/Done; right column contains accessible Edit/camera+/appearance/size actions. |
| A7 | URL/device-picker success inserts at captured caret or appends outside edit; placeholder replacement, cancellation and failure are tested with picker/upload doubles. |
| A8 | Built-in note CSS has no active grain/noise layer; board background remains unchanged. |
| A9 | Shared/private fixes use correct existing write paths; existing pin/link mechanics and relevant targeted regressions pass. |
| A10 | Versions/ZIP agree at 0.10.1; archive contains runtime assets and no handover, tests or dependencies. |

DOM mocks cannot prove rendered pixels. If no isolated geometry fixture is available, mark physical alignment UNVERIFIED and explain exactly what was checked. Never claim runtime/multiplayer success from mocks. Unverified real-Foundry cases are a disclosure, not permission to run Foundry or delay indefinitely.

## Delivery

Only after implementing the repair, set `module.json` and `package.json` to 0.10.1; set the version-specific download URL to `.../releases/download/v0.10.1/Journalinator-v0.10.1.zip`. Update in-app patch notes and CHANGELOG with actual delivered changes, not deferred link ideas. Keep existing manifest URL. Run `bash tools/package-stylized.sh` once; inspect ZIP contents and checksum. Do not deploy, push, publish a release or merge to main. Local coordinator commits are allowed after review; do not commit unrelated work.

Final report: branch/commit, local ZIP and checksum, concise fixes, test commands/results, acceptance rows with PASS/FAIL/UNVERIFIED, and concrete limitations. Do not call the patch fully visually verified without pixel evidence. Do not spend hours closing unrequested historical test gaps.

## Preparation cleanup

The obsolete `handoff/note-system-update/` package and `HANDOFF.md` were removed on this branch. They remain in Git history. README and STYLIZED-CANVAS point here. Keep README, CHANGELOG, PRIVATE-WORKSPACES (ownership reference), LICENSE, runtime assets, tests and packaging tooling. The old dirty checkout and external archives are deliberately untouched; they are not active inputs for this work.
