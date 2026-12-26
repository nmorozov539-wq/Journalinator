/**
 * Round 45 customization-engine isolation.
 *
 * Shared target constructors and the non-DOM engine seam are exercised without DOM
 * setup; the bridge keeps the UI wiring. Changed paths: target builders, creation
 * defaults, engine target resolution and module boundaries.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { installFoundry, makeUser } from "./fake-foundry.mjs";

const gm = makeUser("Round45EngineGM01", { isGM: true, name: "GM" });
installFoundry({ user: gm, users: [gm], worldId: "round45-engine-world" });

const {
  anchorPinTarget, boardPinTarget, noteLinkTarget, noteTarget, pinLinkTarget,
  privateBackgroundTarget, sharedBackgroundTarget, viewerTarget
} = await import("../scripts/appearance/target-builders.mjs");
const { validateTarget } = await import("../scripts/appearance/schema.mjs");
const { viewerCreationAppearance } = await import("../scripts/appearance/creation-defaults.mjs");
const { createAppearanceEngine } = await import("../scripts/app/journal-app/appearance-engine.mjs");
const bridge = await import("../scripts/app/journal-app/appearance-bridge.mjs");

test("shared target builders validate and keep board/workspace ownership explicit", () => {
  const shared = [
    viewerTarget("UserA"),
    sharedBackgroundTarget(),
    noteTarget("NoteA", { board: "shared" }),
    noteLinkTarget({ board: "shared", noteId: "NoteA", linkId: "LinkA" }),
    pinLinkTarget({ board: "shared", linkId: "PinLinkA" }),
    anchorPinTarget({ board: "shared", noteId: "NoteA", anchorId: "AnchorA" }),
    boardPinTarget({ board: "shared", pinId: "PinA" })
  ];
  for (const target of shared) {
    assert.equal(validateTarget(target, { currentUserId: "UserA" }).ok, true, JSON.stringify(target));
    assert.equal(Object.hasOwn(target, "workspaceId"), false,
      `shared target ${target.kind} has no workspaceId`);
  }
  const privateTargets = [
    privateBackgroundTarget("DeskA"),
    noteTarget("NoteA", { board: "private", workspaceId: "DeskA" }),
    noteLinkTarget({ board: "private", workspaceId: "DeskA", noteId: "NoteA", linkId: "LinkA" }),
    pinLinkTarget({ board: "private", workspaceId: "DeskA", linkId: "PinLinkA" }),
    anchorPinTarget({ board: "private", workspaceId: "DeskA", noteId: "NoteA", anchorId: "AnchorA" }),
    boardPinTarget({ board: "private", workspaceId: "DeskA", pinId: "PinA" })
  ];
  for (const target of privateTargets) {
    assert.equal(validateTarget(target).ok, true, JSON.stringify(target));
    assert.equal(target.workspaceId, "DeskA");
  }
});

test("creation defaults and app engine resolve targets through the shared constructors", () => {
  const reads = [];
  const dummy = {
    settings: {
      read(target) {
        reads.push(target);
        return { stored: null, effectiveInput: {}, revision: 0, diagnostics: [] };
      }
    },
    resolve() { return { value: null }; }
  };
  assert.equal(viewerCreationAppearance(dummy, "note", "UserA"), null);
  assert.deepEqual(reads[0], viewerTarget("UserA"));

  let view = "private";
  const seen = [];
  const facade = {
    settings: {
      read(target) {
        seen.push(target);
        return { stored: null, effectiveInput: {}, revision: 0, diagnostics: [] };
      }
    },
    resolve({ target }) {
      seen.push(target);
      return { value: null };
    }
  };
  const host = {
    _currentView: () => view,
    _privateWorkspace: () => ({ page: { id: "DeskA" } }),
    _sharedCanvas: () => ({}),
    _sharedEditor: () => null,
    _noteRecord: () => null
  };
  const engine = createAppearanceEngine(host, { getAppearance: () => facade });

  engine.resolveLinkAppearance({ noteId: "NoteA", linkId: "LinkA" });
  assert.deepEqual(seen.at(-1),
    noteLinkTarget({ board: "private", workspaceId: "DeskA", noteId: "NoteA", linkId: "LinkA" }));
  engine.resolvePinAppearance({ attached: true, noteId: "NoteA", anchorId: "AnchorA" });
  assert.deepEqual(seen.at(-1),
    anchorPinTarget({ board: "private", workspaceId: "DeskA", noteId: "NoteA", anchorId: "AnchorA" }));
  engine.resolveStampDefault();
  assert.deepEqual(seen.at(-1), viewerTarget(gm.id));

  view = "shared";
  engine.resolveLinkAppearance({ noteId: "NoteA", linkId: "LinkA", boardPin: true });
  assert.deepEqual(seen.at(-1), pinLinkTarget({ board: "shared", linkId: "LinkA" }));
  engine.resolvePinAppearance({ attached: false, pinId: "PinA" });
  assert.deepEqual(seen.at(-1), boardPinTarget({ board: "shared", pinId: "PinA" }));
});

test("the customization engine stays non-DOM while the bridge keeps UI wiring and exports", () => {
  const engineSource = readFileSync(
    new URL("../scripts/app/journal-app/appearance-engine.mjs", import.meta.url), "utf8");
  for (const forbidden of [
    "appearance-panel", "ui-primitives", "image-dialog", "image-picker",
    "AppearancePanel", "bindPopoverDismissal", "promptImageSource", "querySelector",
    "addEventListener", "globalThis.document"
  ]) {
    assert.equal(engineSource.includes(forbidden), false,
      `appearance-engine must not own UI wiring (${forbidden})`);
  }
  const bridgeSource = readFileSync(
    new URL("../scripts/app/journal-app/appearance-bridge.mjs", import.meta.url), "utf8");
  assert.match(bridgeSource, /createAppearanceEngine/);
  assert.match(bridgeSource, /from "\.\/appearance-engine\.mjs"/);
  assert.equal(typeof bridge.persistNoteAppearancePreset, "function");
  assert.equal(typeof bridge.planDirectSharedAppearance, "function");
  assert.equal(typeof bridge.applyDirectSharedAppearance, "function");
  assert.equal(typeof bridge.planDirectNoteAppearance, "function");
  assert.equal(typeof bridge.applyDirectNoteAppearance, "function");
  assert.equal(typeof bridge.planDirectSharedBackground, "function");
  assert.equal(typeof bridge.applyDirectSharedBackground, "function");
});
