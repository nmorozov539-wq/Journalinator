import { TEST_SUB_BOARDS } from "./board-fixtures.mjs";
/**
 * Direct-mode appearance, layers and geometry (Ticket G).
 *
 * These tests pin the narrow-write contract that already fits an ordinary player without a GM:
 * a note's canonical appearance is one page key (`system.appearance`), card movement/layers and
 * sizing are keyed layout paths, and the legacy skin write stays `saveNoteAppearance`. World
 * appearance publication, whole-array link appearance and visual sub-boards must stay refused.
 *
 * No relay message may leave the client for any of these operations.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import {
  MODULE_ID, WRITE_MODE_DIRECT, WRITE_MODE_SETTING
} from "../scripts/store/write-mode.mjs";
import { createSharedAdapter } from "../scripts/appearance/adapters/shared.mjs";
import {
  applyDirectNoteAppearance, createAppearanceBridge, planDirectNoteAppearance
} from "../scripts/app/journal-app/appearance-bridge.mjs";

const gm = makeUser("AppearanceGM0001", { isGM: true, name: "GM" });
const alice = makeUser("AppearanceAlice1", { name: "Alice" });
const bob = makeUser("AppearanceBob001", { name: "Bob" });
const env = installFoundry({ user: gm, users: [gm, alice, bob] });
foundry.applications = {
  api: {
    DialogV2: { confirm: async () => true, prompt: async () => null, wait: async () => null }
  }
};
const containers = await makeContainers(env, { boards: TEST_SUB_BOARDS });
await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
const setup = await reconcileDirectPermissions();
assert.equal(setup.ok, true);
// Every remaining test runs with no active GM. A direct short lease is local, not a GM grant.
gm.active = false;
const socket = await import("../scripts/socket.mjs");
const { createActions } = await import("../scripts/app/journal-app/actions.mjs");

globalThis.game.user = alice;

const layout = () => containers.shared.pages.get(containers.ids.layoutPage);
const notePage = noteId => containers.shared.pages.get(noteId);

/** Minimal facade read used by the real appearance bridge. Writes never use this stub. */
const appearanceStub = {
  apiVersion: 1,
  settings: {
    read(target) {
      if (target?.kind !== "note") {
        return { stored: null, effectiveInput: {}, revision: 0, diagnostics: [] };
      }
      const page = notePage(target.noteId);
      const raw = page?.system?.appearance ?? null;
      return {
        stored: raw?.values?.note ?? null,
        effectiveInput: {},
        revision: Number.isInteger(raw?.revision) ? raw.revision : 0,
        diagnostics: []
      };
    }
  }
};
globalThis.game.journalinator = { appearance: appearanceStub };

const host = {
  _currentView: () => "shared",
  _sharedCanvas: () => ({ rightInspector: { update() {}, ensureVisible() {} } }),
  _privateWorkspace: () => null,
  _sharedEditor: () => null,
  _noteRecord: noteId => notePage(noteId) ?? null,
  _noteFor: noteId => notePage(noteId) ?? null,
  /** The real direct short lease: local begin/end with no active-GM requirement. */
  async _withShortLease(noteId, action) {
    const grant = await socket.requestEditReply({
      type: "beginNoteEdit", noteId, clientSessionId: "DirectAppearanceLease1"
    });
    if (grant?.type !== "noteEditGranted" || !grant.lease) return null;
    try {
      return await action(grant.lease);
    } finally {
      await socket.requestEditReply({ type: "endNoteEdit", noteId, lease: grant.lease });
    }
  }
};
const bridge = createAppearanceBridge(host);

function sharedAdapter() {
  return createSharedAdapter({
    getLayoutPage: () => layout() ?? null,
    getNotePage: id => notePage(id) ?? null,
    getTheme: () => null,
    legacyThemeId: () => "classic",
    requestEditReply: async () => {
      throw new Error("direct tests must not relay an appearance request");
    },
    currentUserId: () => alice.id,
    isGM: () => false,
    hasActiveGM: () => false,
    randomID: () => "read-request"
  });
}

let created = 0;
async function createNote(x = 40, y = 60) {
  created += 1;
  const reply = await socket.requestEditReply({
    type: "createNote",
    body: `# Note ${created}\n\nDirect test note.`,
    layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
    x,
    y,
    requestId: `AppearanceCreate${String(created).padStart(4, "0")}`
  });
  assert.equal(reply.type, "noteCreated");
  return reply.noteId;
}

function storedAppearance(noteId) {
  return sharedAdapter().read({ kind: "note", board: "shared", noteId }).stored?.note ?? null;
}

/** Failure-injection cases deliberately throw; keep the expected stack out of test output. */
async function quietly(action) {
  const original = console.error;
  console.error = () => {};
  try { return await action(); } finally { console.error = original; }
}

test("direct note appearance controls persist as one narrow per-note envelope", async () => {
  const noteId = await createNote(70, 80);
  const page = notePage(noteId);
  const sourcesBefore = Object.keys(page.system).sort();
  const layoutBefore = structuredClone(layout().system);
  const socketsBefore = env.socketLog.length;

  // Paper, font, torn edge and background image are separate inspector gestures. The first one
  // goes through the production selection path, which takes a local direct short lease.
  assert.equal(await bridge.updateNoteAppearance([noteId], {
    note: { material: { definitionId: "journalinator:paper-parchment" } }
  }), true);
  assert.equal(await bridge.applyNoteCanonical(noteId, {
    note: { material: { font: "serif" } }
  }), true);
  assert.equal(await bridge.applyNoteCanonical(noteId, {
    note: { effects: { edge: { definitionId: "journalinator:edge-torn", amount: 0.024 } } }
  }), true);
  assert.equal(await bridge.applyNoteCanonical(noteId, {
    note: { material: { image: {
      enabled: true,
      asset: { src: "modules/fvtt-journalinator/assets/stylized/cork.svg" },
      strength: 1
    } } }
  }), true);
  assert.equal(await bridge.applyNoteCanonical(noteId, {
    note: { rendererId: "journalinator:document" }
  }), true);

  assert.equal(env.socketLog.slice(socketsBefore)
    .filter(entry => entry.message?.type !== "directEditSession").length, 0,
  "no GM relay for a direct appearance write");
  assert.deepEqual(Object.keys(page.system).sort(), [...sourcesBefore, "appearance"].sort(),
    "only the appearance envelope is added; no unrelated system field is replaced");
  assert.equal(page.system.appearance.revision, 5);
  assert.equal(layout().system.appearance, layoutBefore.appearance,
    "the board-level appearance target is never written by a note control");

  const reloaded = storedAppearance(noteId);
  assert.equal(reloaded.material.definitionId, "journalinator:paper-parchment");
  assert.equal(reloaded.material.font, "serif");
  assert.equal(reloaded.material.image.enabled, true);
  assert.equal(reloaded.effects.edge.definitionId, "journalinator:edge-torn");
  assert.equal(reloaded.effects.edge.amount, 0.024);
  assert.equal(reloaded.rendererId, "journalinator:document");
});

test("legacy paper/font/torn/background and profile layout stay narrow direct writes", async () => {
  const noteId = await createNote(35, 45);
  const page = notePage(noteId);
  const revisionBefore = page.system.revision;
  const socketsBefore = env.socketLog.length;
  const grant = await socket.requestEditReply({
    type: "beginNoteEdit", noteId, clientSessionId: "LegacySkinSession"
  });
  assert.equal(grant.type, "noteEditGranted");

  const reply = await socket.requestEditReply({
    type: "saveNoteAppearance",
    noteId,
    lease: grant.lease,
    layout: "profile",
    skin: {
      paper: "parchment",
      font: "serif",
      torn: true,
      backgroundImage: "modules/fvtt-journalinator/assets/stylized/cork.svg",
      tiltSeed: 7
    }
  });

  assert.equal(reply.type, "noteAppearanceAck");
  assert.equal(page.system.layout, "profile");
  assert.equal(page.system.skin.paper, "parchment");
  assert.equal(page.system.skin.font, "serif");
  assert.equal(page.system.skin.torn, true);
  assert.equal(page.system.skin.backgroundImage,
    "modules/fvtt-journalinator/assets/stylized/cork.svg");
  assert.equal(page.system.revision, revisionBefore, "styling never bumps the body revision");
  assert.equal(env.socketLog.slice(socketsBefore)
    .filter(entry => entry.message?.type !== "directEditSession").length, 0);
  await socket.requestEditReply({ type: "endNoteEdit", noteId, lease: grant.lease });
});

test("simultaneous movement and styling both land without a relay", async () => {
  const noteId = await createNote(10, 20);
  const socketsBefore = env.socketLog.length;

  const [moved, styled] = await Promise.all([
    socket.requestWrite({ type: "moveCard", noteId, x: 305, y: 415 }),
    bridge.applyNoteCanonical(noteId, { note: { material: { font: "handwritten" } } })
  ]);

  assert.equal(moved, true);
  assert.equal(styled, true);
  assert.equal(layout().system.cards[noteId].x, 305);
  assert.equal(layout().system.cards[noteId].y, 415);
  assert.equal(storedAppearance(noteId).material.font, "handwritten");
  assert.equal(env.socketLog.length, socketsBefore);
});

test("group movement, card layers and resize use keyed layout updates", async () => {
  const first = await createNote(100, 100);
  const second = await createNote(200, 200);
  const third = await createNote(300, 300);
  const socketsBefore = env.socketLog.length;
  const thirdBefore = structuredClone(layout().system.cards[third]);

  await socket.requestWrite({
    type: "moveCards",
    moves: [
      { noteId: first, x: 500, y: 510 },
      { noteId: second, x: 600, y: 610 }
    ]
  });
  assert.equal(layout().system.cards[first].x, 500);
  assert.equal(layout().system.cards[second].y, 610);
  assert.deepEqual(layout().system.cards[third], thirdBefore, "unselected cards keep their geometry");

  const layers = await socket.requestEditReply({
    type: "setCardLayers",
    entries: [
      { noteId: first, layer: 3 },
      { noteId: second, layer: -2 }
    ]
  });
  assert.equal(layers.type, "cardLayersApplied");
  assert.equal(layout().system.cards[first].layer, 3);
  assert.equal(layout().system.cards[second].layer, -2);

  await socket.requestWrite({
    type: "setCardSizing",
    noteId: third,
    sizing: { mode: "manual", width: 420, minHeight: 260 },
    autoSizeOrigin: { x: 510, y: 300 }
  });
  assert.deepEqual(layout().system.cards[third].sizing,
    { mode: "manual", width: 420, minHeight: 260 });
  assert.equal(layout().system.cards[third].autoSizeOrigin.x, 510);
  assert.equal(env.socketLog.length, socketsBefore, "all geometry stays direct");
});

test("GM-less sizing keeps the latest pin after a peer move and seeds a missing origin once", async () => {
  const id = await createNote(-400, 25);
  const card = () => layout().system.cards[id];
  const manual = { mode: "manual", width: 420, minHeight: 260 };
  const auto = { mode: "auto", width: null, minHeight: null };
  const resize = sizing => socket.requestWrite({ type: "setCardSizing", noteId: id, sizing });
  const before = { ...card().autoSizeOrigin };
  game.user = bob;
  try {
    await socket.requestWrite({ type: "moveCard", noteId: id, x: card().x + 25, y: card().y - 10 });
  } finally { game.user = alice; }
  await resize(manual);
  assert.deepEqual(card().autoSizeOrigin, { x: before.x + 25, y: before.y - 10 });
  await layout().update({ [`system.cards.${id}.autoSizeOrigin`]: null, [`system.cards.${id}.rotation`]: 0 });
  const expected = { x: card().x + manual.width / 2, y: card().y };
  await resize(auto);
  assert.deepEqual(card().autoSizeOrigin, expected);
  await resize(manual);
  assert.deepEqual(card().autoSizeOrigin, expected);
});

test("a failed or uncertain appearance write never reports success", async () => {
  const noteId = await createNote(15, 25);
  const page = notePage(noteId);
  const originalUpdate = page.update;
  const target = { kind: "note", board: "shared", noteId };
  const patch = { set: { note: { material: { font: "display" } } }, unset: [] };

  // A resolved update that did not persist is uncertain, not success.
  page.update = async () => page;
  const uncertain = await applyDirectNoteAppearance(page, {
    target, patch, expectedRevision: 0, actorId: alice.id, requestId: "UncertainWrite001"
  });
  assert.equal(uncertain.ok, false);
  assert.equal(uncertain.reason, "uncertain");
  assert.equal(page.system.appearance, undefined, "nothing is claimed when the write did not land");

  // A permission error is reported and leaves the stored page untouched.
  page.update = async () => { throw new Error("not authorized to update this document"); };
  const denied = await quietly(() => applyDirectNoteAppearance(page, {
    target, patch, expectedRevision: 0, actorId: alice.id, requestId: "DeniedWrite000001"
  }));
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, "forbidden");
  assert.equal(page.system.appearance, undefined);

  // A direct skin write follows the same rule.
  const grant = await socket.requestEditReply({
    type: "beginNoteEdit", noteId, clientSessionId: "AppearanceSkinSession"
  });
  assert.equal(grant.type, "noteEditGranted");
  const skinBefore = structuredClone(page.system.skin);
  const rejected = await quietly(() => socket.requestEditReply({
    type: "saveNoteAppearance",
    noteId,
    lease: grant.lease,
    layout: "plain",
    skin: { ...skinBefore, torn: true }
  }));
  assert.equal(rejected.type, "noteAppearanceRejected");
  assert.deepEqual(page.system.skin, skinBefore, "a refused skin write changes no data");

  page.update = originalUpdate;
  const recovered = await applyDirectNoteAppearance(page, {
    target, patch, expectedRevision: 0, actorId: alice.id, requestId: "RecoveredWrite001"
  });
  assert.equal(recovered.ok, true);
  assert.equal(page.system.appearance.values.note.material.font, "display");
});

test("a failed geometry write is refused without moving anything", async () => {
  const first = await createNote(30, 40);
  const second = await createNote(50, 60);
  const before = structuredClone(layout().system.cards);
  const originalUpdate = layout().update;
  layout().update = async () => { throw new Error("not authorized to update layout"); };
  try {
    await assert.rejects(socket.requestWrite({
      type: "moveCards",
      moves: [
        { noteId: first, x: 900, y: 910 },
        { noteId: second, x: 920, y: 930 }
      ]
    }));
  } finally {
    layout().update = originalUpdate;
  }
  assert.deepEqual(layout().system.cards, before, "a refused group move leaves both cards in place");
});

test("world appearance, broad envelopes and link appearance stay GM-only", async () => {
  const noteId = await createNote(60, 70);
  const page = notePage(noteId);
  const layoutBefore = structuredClone(layout().system);
  const linksBefore = structuredClone(page.system.links);
  const adapter = sharedAdapter();

  const world = await adapter.apply({ kind: "shared-background" }, {
    patch: { set: { background: { color: { type: "literal", value: "#101010" } } }, unset: [] }
  });
  assert.equal(world.ok, false);
  assert.equal(world.error.code, "no-active-gm");
  assert.deepEqual(layout().system, layoutBefore, "world publication is untouched without a GM");

  const broad = await socket.requestEditReply({
    type: "applyAppearance",
    target: { kind: "note", board: "shared", noteId },
    patch: { set: { note: { rendererId: "journalinator:plain" } }, unset: [] },
    expectedRevision: 0
  });
  assert.equal(broad.type, "appearanceRejected");
  assert.equal(broad.reason, "unsupportedDirect");
  assert.equal(page.system.appearance, undefined, "the broad envelope is not enabled in direct mode");

  const linkAppearance = await socket.requestEditReply({
    type: "applyAppearance",
    target: { kind: "note-link", board: "shared", noteId, linkId: "missing-link" },
    patch: { set: { link: { color: "link1" } }, unset: [] }
  });
  assert.equal(linkAppearance.type, "appearanceRejected");
  assert.equal(linkAppearance.reason, "unsupportedDirect");
  assert.deepEqual(page.system.links, linksBefore, "link appearance envelope stays gated");
});

test("shared graph tool actions are available in direct and private modes", async () => {
  let view = "shared";
  const canvas = { readOnly: false, toggleLinkTool() {}, togglePinTool() {}, visualBoards: { toggle() {} } };
  const actionsHost = {
    _currentView: () => view,
    _sharedCanvas: () => canvas,
    _privateWorkspace: () => ({ page: { id: "private-page" }, canvas }),
    _sharedWritable: () => true,
    _topbar: { prepareTool() {}, syncRailState() {}, syncBoardTool() {} },
    _creation: { beginToolbarPlacement() {}, beginShortcutPlacement() {} },
    _laser: { toggle() {} },
    _undo: null,
    _clipboard: null
  };
  const actions = createActions(actionsHost);
  for (const id of ["link.toggle", "pin.toggle", "board.toggle"]) {
    assert.notEqual(actions.registry.get(id).available({}), false,
      `${id} is available on the shared direct board now that its storage is keyed`);
  }
  assert.notEqual(actions.registry.get("note.create").available({}), false,
    "the supported note tool stays available");

  view = "private";
  for (const id of ["link.toggle", "pin.toggle", "board.toggle"]) {
    assert.notEqual(actions.registry.get(id).available({}), false,
      `${id} keeps working in the owner-scoped private workspace`);
  }
});

test("planner rejects non-note and trashed targets before any write", () => {
  const page = {
    id: "NotePlanner00001",
    type: "fvtt-journalinator.note",
    system: { deleted: null, appearance: null }
  };
  assert.equal(planDirectNoteAppearance({
    page,
    target: { kind: "note", board: "shared", noteId: page.id },
    patch: { set: { note: { rendererId: "journalinator:plain" } }, unset: [] }
  }).ok, true);
  assert.equal(planDirectNoteAppearance({
    page,
    target: { kind: "shared-background" },
    patch: { set: { background: { definitionId: "journalinator:background-stylized" } }, unset: [] }
  }).reason, "invalid");
  assert.equal(planDirectNoteAppearance({
    page: { ...page, system: { deleted: { at: 1 }, appearance: null } },
    target: { kind: "note", board: "shared", noteId: page.id },
    patch: { set: {}, unset: [] }
  }).reason, "missing");
});
