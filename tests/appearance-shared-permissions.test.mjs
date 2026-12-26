import { test } from "node:test";
import assert from "node:assert/strict";
import { createSharedAdapter } from "../scripts/appearance/adapters/shared.mjs";

const GM = "GMuser0000000001";
const PLAYER = "Player0000000001";
const NOTE = "Note000000000001";

const page = ({ ownership = {}, parent = null, system = {}, id = NOTE,
  type = "fvtt-journalinator.note" } = {}) => ({
  id, type, system, ownership, parent
});

function makeAdapter({ gm = false, pages = {}, layout = null, activeGM = true } = {}) {
  const requests = [];
  const adapter = createSharedAdapter({
    getLayoutPage: () => layout,
    getNotePage: id => pages[id] ?? null,
    getTheme: () => null,
    legacyThemeId: () => "classic",
    requestEditReply: async message => {
      requests.push(message);
      return { type: "appearanceApplied", changed: true, revision: 1, diagnostics: [] };
    },
    currentUserId: () => (gm ? GM : PLAYER),
    isGM: () => gm,
    hasActiveGM: () => activeGM,
    randomID: () => "request-1",
    directModeWritable: () => true,
    isSharedSchemaCurrent: () => true
  });
  return { adapter, requests };
}

const layoutPage = (overrides = {}) => page({
  id: "Layout0000000001",
  type: "fvtt-journalinator.layout",
  system: { appearance: null, cards: {}, pins: {}, pinLinks: {} },
  ...overrides
});

test("missing appearance targets are reported, not resolved as defaults", () => {
  const layout = layoutPage();
  const { adapter, requests } = makeAdapter({ layout });
  const noteRead = adapter.read({ kind: "note", board: "shared", noteId: NOTE });
  assert.equal(noteRead.stored, null);
  assert.deepEqual(noteRead.effectiveInput, {});
  assert.ok(noteRead.diagnostics.some(item => item.code === "missing-target"));

  const pinRead = adapter.read({ kind: "board-pin", board: "shared", pinId: "missing" });
  assert.ok(pinRead.diagnostics.some(item => item.code === "missing-target"));

  const notePlan = adapter.plan({ kind: "note", board: "shared", noteId: NOTE }, {
    lease: { noteId: NOTE }, patch: { set: {}, unset: [] }
  });
  assert.equal(notePlan.ok, false);
  assert.equal(notePlan.error.code, "missing-target");

  return adapter.apply({ kind: "board-pin", board: "shared", pinId: "missing" }, {
    patch: { set: {}, unset: [] }
  }).then(applied => {
    assert.equal(applied.ok, false);
    assert.equal(applied.error.code, "missing-target");
    assert.equal(requests.length, 0, "a missing target never reaches the socket");
  });
});

test("an existing target with no envelope resolves defaults", () => {
  const layout = layoutPage();
  const visible = page({ system: { body: "", layout: "plain", deleted: null } });
  const { adapter } = makeAdapter({ pages: { [NOTE]: visible }, layout });
  const read = adapter.read({ kind: "note", board: "shared", noteId: NOTE });
  assert.equal(read.stored, null);
  assert.equal(read.revision, 0);
  assert.equal(read.diagnostics.length, 0);
  assert.ok(read.effectiveInput.note || read.effectiveInput.stamp,
    "legacy/default projection is available for an existing target");
});

test("restricted shared targets are forbidden for reads and plans", () => {
  const restricted = page({
    ownership: { default: 0 },
    system: { body: "", layout: "plain", deleted: null }
  });
  const layout = layoutPage();
  const { adapter } = makeAdapter({ pages: { [NOTE]: restricted }, layout });

  const read = adapter.read({ kind: "note", board: "shared", noteId: NOTE });
  assert.equal(read.stored, null);
  assert.deepEqual(read.effectiveInput, {});
  assert.ok(read.diagnostics.some(item => item.code === "forbidden"));

  const plan = adapter.plan({ kind: "note", board: "shared", noteId: NOTE }, {
    lease: { noteId: NOTE },
    patch: { set: { note: { rendererId: "journalinator:plain" } }, unset: [] }
  });
  assert.equal(plan.ok, false);
  assert.equal(plan.error.code, "forbidden");

  const linkPlan = adapter.plan({
    kind: "note-link", board: "shared", noteId: NOTE, linkId: "link-1"
  }, { lease: { noteId: NOTE }, patch: { set: {}, unset: [] } });
  assert.equal(linkPlan.ok, false);
  assert.equal(linkPlan.error.code, "missing-target",
    "a missing link inside a visible note is still missing-target");
});

test("a per-user denial overrides a visible default, and GM bypasses it", () => {
  const restricted = page({
    ownership: { default: 2, [PLAYER]: 0 },
    system: { body: "", layout: "plain", deleted: null }
  });
  const layout = layoutPage();
  const player = makeAdapter({ pages: { [NOTE]: restricted }, layout });
  const playerRead = player.adapter.read({ kind: "note", board: "shared", noteId: NOTE });
  assert.ok(playerRead.diagnostics.some(item => item.code === "forbidden"));

  const gm = makeAdapter({ gm: true, pages: { [NOTE]: restricted }, layout });
  const gmRead = gm.adapter.read({ kind: "note", board: "shared", noteId: NOTE });
  assert.equal(gmRead.diagnostics.some(item => item.code === "forbidden"), false);
});

test("free board pins remain readable and plannable for players", () => {
  const layout = layoutPage();
  layout.system.pins = {
    "free-pin": { noteId: "", x: 10, y: 20, isDefault: false, appearance: null }
  };
  const { adapter } = makeAdapter({ layout });
  const read = adapter.read({ kind: "board-pin", board: "shared", pinId: "free-pin" });
  assert.equal(read.diagnostics.some(item => item.code === "forbidden"), false);
  const plan = adapter.plan({ kind: "board-pin", board: "shared", pinId: "free-pin" }, {
    patch: { set: { pin: { definitionId: "journalinator:pin-brass" } }, unset: [] }
  });
  assert.equal(plan.ok, true, plan.error?.message);
});

test("an attached board pin inherits its note's restriction", () => {
  const layout = layoutPage();
  layout.system.pins = {
    attached: { noteId: NOTE, x: 0.5, y: 0.5, isDefault: false, appearance: null }
  };
  const restricted = page({ ownership: { default: 0 }, system: { deleted: null } });
  const { adapter } = makeAdapter({ pages: { [NOTE]: restricted }, layout });
  const read = adapter.read({ kind: "board-pin", board: "shared", pinId: "attached" });
  assert.ok(read.diagnostics.some(item => item.code === "forbidden"));
});

test("no active GM still forbids plan/apply but does not hide readable appearance", () => {
  const layout = layoutPage();
  const { adapter } = makeAdapter({ layout, activeGM: false });
  const read = adapter.read({ kind: "shared-background" });
  assert.equal(read.diagnostics.some(item => item.code === "forbidden"), false);
  const plan = adapter.plan({ kind: "shared-background" }, {
    patch: { set: {}, unset: [] }
  });
  assert.equal(plan.ok, false);
  assert.equal(plan.error.code, "no-active-gm");
});

test("soft-deleted notes and wrong page types are missing targets", () => {
  const trashed = page({
    system: { body: "", layout: "plain", deleted: { at: 1, by: GM } }
  });
  const layout = layoutPage();
  const trashedAdapter = makeAdapter({ pages: { [NOTE]: trashed }, layout }).adapter;
  const read = trashedAdapter.read({ kind: "note", board: "shared", noteId: NOTE });
  assert.equal(read.stored, null);
  assert.deepEqual(read.effectiveInput, {});
  assert.ok(read.diagnostics.some(item => item.code === "missing-target"));

  const wrongType = page({ type: "fvtt-journalinator.layout", system: { deleted: null } });
  const wrongAdapter = makeAdapter({ pages: { [NOTE]: wrongType }, layout }).adapter;
  const wrong = wrongAdapter.read({ kind: "note", board: "shared", noteId: NOTE });
  assert.ok(wrong.diagnostics.some(item => item.code === "missing-target"));

  const foreignNoteType = page({ type: "other-module.note", system: { deleted: null } });
  const foreignAdapter = makeAdapter({ pages: { [NOTE]: foreignNoteType }, layout }).adapter;
  const foreign = foreignAdapter.read({ kind: "note", board: "shared", noteId: NOTE });
  assert.ok(foreign.diagnostics.some(item => item.code === "missing-target"),
    "only this module's note type is a note target");
});

test("a visible link to a restricted or missing target note is not readable", () => {
  const source = page({
    system: {
      deleted: null,
      links: [{ id: "link-1", targetId: "Target0000000001", sourceAnchorId: "main", targetAnchorId: "main" }]
    }
  });
  const restrictedTarget = page({
    id: "Target0000000001", ownership: { default: 0 }, system: { deleted: null }
  });
  const layout = layoutPage();
  const restricted = makeAdapter({
    pages: { [NOTE]: source, [restrictedTarget.id]: restrictedTarget }, layout
  }).adapter;
  const read = restricted.read({
    kind: "note-link", board: "shared", noteId: NOTE, linkId: "link-1"
  });
  assert.ok(read.diagnostics.some(item => item.code === "forbidden"));

  const missing = makeAdapter({ pages: { [NOTE]: source }, layout }).adapter;
  const missingRead = missing.read({
    kind: "note-link", board: "shared", noteId: NOTE, linkId: "link-1"
  });
  assert.ok(missingRead.diagnostics.some(item => item.code === "missing-target"));
});

test("pin-link endpoints inherit their notes' restrictions", () => {
  const layout = layoutPage();
  layout.system.pins = {
    attached: { noteId: NOTE, x: 0.5, y: 0.5, isDefault: false, appearance: null }
  };
  layout.system.pinLinks = {
    "pin-link-1": {
      source: "n:Note000000000001:main",
      target: "p:attached",
      appearance: null
    }
  };
  layout.system.cards = {
    [NOTE]: { anchors: { main: { kind: "main", x: 0.5, y: 0 } } }
  };
  const restricted = page({
    ownership: { default: 0 },
    system: { deleted: null, type: "note" }
  });
  const { adapter } = makeAdapter({ pages: { [NOTE]: restricted }, layout });
  const read = adapter.read({ kind: "pin-link", board: "shared", linkId: "pin-link-1" });
  assert.ok(read.diagnostics.some(item => item.code === "forbidden"));
});

test("Foundry testUserPermission receives a user document, not a bare id", () => {
  const seen = [];
  const restricted = page({ system: { deleted: null } });
  restricted.testUserPermission = (user, permission) => {
    seen.push([user, permission]);
    return user?.id !== PLAYER;
  };
  const layout = layoutPage();
  const { adapter } = makeAdapter({ pages: { [NOTE]: restricted }, layout });
  const read = adapter.read({ kind: "note", board: "shared", noteId: NOTE });
  assert.ok(seen.length > 0);
  assert.equal(seen[0][0].id, PLAYER);
  assert.equal(seen[0][1], "OBSERVER");
  assert.ok(read.diagnostics.some(item => item.code === "forbidden"));
});

test("page INHERIT falls back to the parent entry's grant", () => {
  const entry = {
    ownership: { default: 0, [PLAYER]: 2 }
  };
  const inherited = page({
    ownership: { default: -1 },
    parent: entry,
    system: { deleted: null }
  });
  const layout = layoutPage();
  const { adapter } = makeAdapter({ pages: { [NOTE]: inherited }, layout });
  const read = adapter.read({ kind: "note", board: "shared", noteId: NOTE });
  assert.equal(read.diagnostics.some(item => item.code === "forbidden"), false);
});
