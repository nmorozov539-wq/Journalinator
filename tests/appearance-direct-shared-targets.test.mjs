/**
 * Direct-mode public appearance API for shared targets without an active GM.
 *
 * These tests use pure fake documents and the real shared adapter + facade + presets so
 * every write proves its narrow keyed storage path, offline success, error preservation
 * and zero relay traffic.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyFoundryChanges, readLinks } from "../scripts/board/link-store.mjs";
import { createSharedAdapter } from "../scripts/appearance/adapters/shared.mjs";
import { createAppearanceApi } from "../scripts/appearance/api.mjs";
import { createPresets } from "../scripts/appearance/presets.mjs";

const GM = "DirectApiGM00001";
const PLAYER = "DirectApiPlayer01";
const SOURCE_NOTE = "DirectApiNoteA001";
const TARGET_NOTE = "DirectApiNoteB001";
const NOTE_LINK = "DirectApiLink0001";
const ANCHOR = "DirectApiAnchor01";
const FREE_PIN = "DirectApiPinA0001";
const OTHER_PIN = "DirectApiPinB0001";
const PIN_LINK = "DirectApiPinLink1";

const literal = value => ({ type: "literal", value });

function makePage({ id, type, system, ownership = { default: 2, [PLAYER]: 3 } }) {
  return {
    id,
    type,
    ownership,
    system: structuredClone(system),
    updates: [],
    async update(changes) {
      this.updates.push(structuredClone(changes));
      this.system = applyFoundryChanges(this.system, changes);
      return this;
    }
  };
}

function linkFixture(id, targetId, extra = {}) {
  return {
    id,
    targetId,
    sourceSide: null,
    targetSide: null,
    sourcePoint: null,
    targetPoint: null,
    pins: [],
    sourceAnchorId: "main",
    targetAnchorId: "main",
    sourcePinRef: "",
    targetPinRef: "",
    routeAnchors: [],
    material: "linen",
    thickness: 2.6,
    slack: 0.09,
    pattern: "continuous",
    ends: "standard",
    secondaryColor: "",
    label: "",
    direction: "none",
    color: "",
    lineStyle: "solid",
    origin: "drawn",
    edited: false,
    createdBy: "",
    appearance: null,
    ...extra
  };
}

function noteSystem(extra = {}) {
  return {
    schemaVersion: 2,
    body: "# Direct API",
    revision: 0,
    layout: "plain",
    attachment: {
      mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
    },
    links: [],
    linkStorageVersion: 1,
    linkMap: {
      [NOTE_LINK]: linkFixture(NOTE_LINK, TARGET_NOTE, { label: "Clue" })
    },
    linkTombstones: {},
    linkMigration: null,
    authorId: PLAYER,
    createdAt: 0,
    updatedAt: 0,
    deleted: null,
    lastSave: null,
    saveClaims: {},
    appearance: null,
    ...extra
  };
}

function layoutSystem(extra = {}) {
  return {
    schemaVersion: 2,
    appearance: null,
    cards: {
      [SOURCE_NOTE]: {
        x: 10,
        y: 20,
        rotation: 0,
        anchors: {
          main: { kind: "main", x: 0.5, y: 0, createdBy: "" },
          [ANCHOR]: { kind: "minor", x: 0.2, y: 0.3, createdBy: "", appearance: null }
        }
      }
    },
    labels: {},
    pins: {
      [FREE_PIN]: { x: 30, y: 40, noteId: "", isDefault: false, appearance: null },
      [OTHER_PIN]: { x: 50, y: 60, noteId: "", isDefault: false, appearance: null }
    },
    pinLinks: {
      [PIN_LINK]: {
        source: `p:${FREE_PIN}`,
        target: `p:${OTHER_PIN}`,
        appearance: null
      }
    },
    viewport: null,
    ...extra
  };
}

function makeHarness({
  gm = false, activeGM = false, writable = true, schema = true,
  locked = null, pages = null, layout = null
} = {}) {
  const relayed = [];
  let sequence = 0;
  let layoutPage = layout ?? makePage({
    id: "DirectApiLayout01",
    type: "fvtt-journalinator.layout",
    system: layoutSystem()
  });
  const notePages = pages ?? new Map([
    [SOURCE_NOTE, makePage({
      id: SOURCE_NOTE, type: "fvtt-journalinator.note", system: noteSystem()
    })],
    [TARGET_NOTE, makePage({
      id: TARGET_NOTE, type: "fvtt-journalinator.note", system: noteSystem({
        linkMap: { [NOTE_LINK]: linkFixture(NOTE_LINK, TARGET_NOTE) }
      })
    })]
  ]);
  const lockedIds = new Set(locked ?? []);
  const adapter = createSharedAdapter({
    getLayoutPage: () => layoutPage,
    getNotePage: id => notePages.get(id) ?? null,
    getTheme: () => null,
    legacyThemeId: () => "stylized",
    requestEditReply: async message => {
      relayed.push(message);
      return { type: "appearanceApplied", changed: true, revision: 1, diagnostics: [] };
    },
    currentUserId: () => (gm ? GM : PLAYER),
    isGM: () => gm,
    hasActiveGM: () => activeGM,
    randomID: () => `direct-api-${++sequence}`,
    directModeWritable: () => writable,
    isSharedSchemaCurrent: () => schema,
    isBoundLayoutPage: page => page === layoutPage,
    isNoteLocked: noteId => lockedIds.has(noteId)
  });
  const api = createAppearanceApi({
    adapters: { shared: adapter },
    currentUserId: () => (gm ? GM : PLAYER),
    events: { emit() {}, subscribe() { return () => {}; } },
    randomID: () => `direct-api-api-${++sequence}`
  });
  return {
    adapter, api, relayed,
    get layoutPage() { return layoutPage; },
    set layoutPage(value) { layoutPage = value; },
    notePages
  };
}

const noteTarget = (noteId = SOURCE_NOTE) => ({ kind: "note", board: "shared", noteId });
const linkTarget = () => ({ kind: "note-link", board: "shared", noteId: SOURCE_NOTE, linkId: NOTE_LINK });
const anchorTarget = () => ({ kind: "anchor-pin", board: "shared", noteId: SOURCE_NOTE, anchorId: ANCHOR });
const pinTarget = (pinId = FREE_PIN) => ({ kind: "board-pin", board: "shared", pinId });
const pinLinkTarget = () => ({ kind: "pin-link", board: "shared", linkId: PIN_LINK });
const leaseFor = noteId => ({
  noteId, userId: PLAYER, clientSessionId: "direct-api-session", leaseToken: "direct-api-token"
});
const notePatch = font => ({ set: { note: { material: { font } } }, unset: [] });
const stampPatch = enabled => ({
  set: { stamp: { enabled, definitionId: "journalinator:stamp-approved", ink: literal("#111111"), size: 108 } },
  unset: []
});
const linkPatch = thickness => ({ set: { link: { thickness } }, unset: [] });
const pinPatch = definitionId => ({ set: { pin: { definitionId } }, unset: [] });

async function quietly(action) {
  const original = console.error;
  console.error = () => {};
  try { return await action(); } finally { console.error = original; }
}

test("public API writes shared note and note-link/appearance offline with narrow keys", async () => {
  const world = makeHarness();
  const note = world.notePages.get(SOURCE_NOTE);
  const layoutBefore = structuredClone(world.layoutPage.system);

  const noteResult = await world.api.settings.apply({
    target: noteTarget(),
    expectedRevision: 0,
    lease: leaseFor(SOURCE_NOTE),
    patch: notePatch("serif")
  });
  assert.equal(noteResult.ok, true, JSON.stringify(noteResult.error));
  assert.equal(noteResult.changed, true);
  assert.equal(noteResult.revision, 1);
  assert.equal(note.system.appearance.values.note.material.font, "serif");
  assert.equal(note.system.revision, 0, "the body revision is untouched");
  assert.deepEqual(Object.keys(note.updates[0]).sort(),
    ["system.appearance", "system.updatedAt"].sort());

  note.updates.length = 0;
  const stamp = await world.api.settings.apply({
    target: noteTarget(),
    expectedRevision: 1,
    lease: leaseFor(SOURCE_NOTE),
    patch: stampPatch(true)
  });
  assert.equal(stamp.ok, true, JSON.stringify(stamp.error));
  assert.equal(stamp.revision, 2);
  assert.equal(note.system.appearance.values.note.material.font, "serif");
  assert.equal(note.system.appearance.values.stamp.enabled, true);
  assert.deepEqual(Object.keys(note.updates[0]).sort(),
    ["system.appearance", "system.updatedAt"].sort());

  note.updates.length = 0;
  const link = await world.api.settings.apply({
    target: linkTarget(),
    expectedRevision: 0,
    patch: linkPatch(3.4)
  });
  assert.equal(link.ok, true, JSON.stringify(link.error));
  assert.equal(link.revision, 1);
  assert.equal(readLinks(note).find(entry => entry.id === NOTE_LINK).label, "Clue");
  assert.equal(note.system.linkMap[NOTE_LINK].appearance.values.link.thickness, 3.4);
  assert.deepEqual(Object.keys(note.updates[0]).sort(), [
    `system.linkMap.${NOTE_LINK}.appearance`, "system.updatedAt"
  ].sort());

  note.updates.length = 0;
  const again = await world.api.settings.apply({
    target: linkTarget(),
    expectedRevision: 0,
    patch: linkPatch(3.8)
  });
  assert.equal(again.ok, false);
  assert.equal(again.error.code, "staleRevision");
  assert.equal(note.updates.length, 0, "public stale writes are not silently retried");

  assert.deepEqual(world.layoutPage.system, layoutBefore);
  assert.equal(world.relayed.length, 0, "no GM relay traffic for direct writes");
});

test("public API writes anchor-pin, board-pin and pin-link targets offline by key", async () => {
  const world = makeHarness();
  const layout = world.layoutPage;

  const anchor = await world.api.settings.apply({
    target: anchorTarget(),
    expectedRevision: 0,
    patch: pinPatch("journalinator:pin-brass")
  });
  assert.equal(anchor.ok, true, JSON.stringify(anchor.error));
  assert.equal(anchor.revision, 1);
  assert.deepEqual(Object.keys(layout.updates.at(-1)), [
    `system.cards.${SOURCE_NOTE}.anchors.${ANCHOR}.appearance`
  ]);
  assert.equal(layout.system.cards[SOURCE_NOTE].anchors[ANCHOR].appearance.values.pin.definitionId,
    "journalinator:pin-brass");

  layout.updates.length = 0;
  const pin = await world.api.settings.apply({
    target: pinTarget(),
    expectedRevision: 0,
    patch: pinPatch("journalinator:pin-iron")
  });
  assert.equal(pin.ok, true, JSON.stringify(pin.error));
  assert.deepEqual(Object.keys(layout.updates.at(-1)), [
    `system.pins.${FREE_PIN}.appearance`
  ]);
  assert.equal(layout.system.pins[FREE_PIN].appearance.values.pin.definitionId,
    "journalinator:pin-iron");
  assert.equal(layout.system.pins[OTHER_PIN].appearance, null);

  layout.updates.length = 0;
  const pinLink = await world.api.settings.apply({
    target: pinLinkTarget(),
    expectedRevision: 0,
    patch: linkPatch(4.2)
  });
  assert.equal(pinLink.ok, true, JSON.stringify(pinLink.error));
  assert.deepEqual(Object.keys(layout.updates.at(-1)), [
    `system.pinLinks.${PIN_LINK}.appearance`
  ]);
  assert.equal(layout.system.pinLinks[PIN_LINK].appearance.values.link.thickness, 4.2);
  assert.equal(layout.system.appearance, null, "world background was never touched");
  assert.equal(world.relayed.length, 0);
});

test("public API preserves direct error contracts for shared writes", async () => {
  const world = makeHarness({ locked: [SOURCE_NOTE] });
  const note = world.notePages.get(SOURCE_NOTE);
  const layout = world.layoutPage;
  const beforeLayout = structuredClone(layout.system);

  const noLease = await world.api.settings.apply({
    target: noteTarget(), expectedRevision: 0, patch: notePatch("serif")
  });
  assert.equal(noLease.error.code, "leaseLost");
  assert.equal(note.system.appearance, null);

  const wrongOwner = await world.api.settings.apply({
    target: noteTarget(), expectedRevision: 0,
    lease: { ...leaseFor(SOURCE_NOTE), userId: "SomeoneElse" },
    patch: notePatch("serif")
  });
  assert.equal(wrongOwner.error.code, "leaseLost");

  const wrongTarget = await world.api.settings.apply({
    target: noteTarget(), expectedRevision: 0,
    lease: leaseFor(TARGET_NOTE), patch: notePatch("serif")
  });
  assert.equal(wrongTarget.error.code, "leaseLost");

  const lockedApply = await world.api.settings.apply({
    target: noteTarget(), expectedRevision: 0,
    lease: leaseFor(SOURCE_NOTE), patch: notePatch("serif")
  });
  assert.equal(lockedApply.error.code, "locked");
  const lockedPlan = world.api.settings.plan({
    target: noteTarget(), expectedRevision: 0,
    lease: leaseFor(SOURCE_NOTE), patch: notePatch("serif")
  });
  assert.equal(lockedPlan.error.code, "locked");
  assert.equal(note.system.appearance, null);

  const missing = await world.api.settings.apply({
    target: noteTarget("MissingNote000001"), expectedRevision: 0,
    lease: leaseFor("MissingNote000001"), patch: notePatch("serif")
  });
  assert.equal(missing.error.code, "missing-target");

  const invalid = await world.api.settings.apply({ target: { kind: "note" } });
  assert.equal(invalid.error.code, "invalid");

  const forbidden = await world.adapter.apply(noteTarget(), {
    expectedRevision: 0, lease: leaseFor(SOURCE_NOTE), patch: notePatch("serif")
  });
  assert.equal(forbidden.error.code, "locked", "protected target still enforces its own errors");

  const unsupported = makeHarness();
  unsupported.notePages.get(SOURCE_NOTE).system.appearance = {
    version: 99, revision: 2, values: {}
  };
  const plan = await unsupported.api.settings.apply({
    target: noteTarget(), expectedRevision: 2,
    lease: leaseFor(SOURCE_NOTE), patch: notePatch("serif")
  });
  assert.equal(plan.ok, false);
  assert.equal(plan.error.code, "unsupported-version");
  assert.equal(unsupported.relayed.length, 0);

  const missingPin = await world.adapter.apply(pinTarget("MissingPin000001"), {
    expectedRevision: 0, patch: pinPatch("journalinator:pin-brass")
  });
  assert.equal(missingPin.error.code, "missing-target");
  assert.deepEqual(layout.system, beforeLayout);

  for (const [options, code] of [
    [{ writable: false }, "forbidden"],
    [{ schema: false }, "incompatible"]
  ]) {
    const blocked = makeHarness(options);
    const result = await blocked.api.settings.apply({
      target: pinTarget(), expectedRevision: 0, patch: pinPatch("journalinator:pin-brass")
    });
    assert.equal(result.ok, false, JSON.stringify(options));
    assert.equal(result.error.code, code, JSON.stringify(options));
    assert.equal(blocked.layoutPage.updates.length, 0);
  }
});

test("forbidden shared targets stay forbidden and permission errors are preserved", async () => {
  const hidden = makePage({
    id: SOURCE_NOTE,
    type: "fvtt-journalinator.note",
    ownership: { default: 0 },
    system: noteSystem()
  });
  const target = makePage({
    id: TARGET_NOTE, type: "fvtt-journalinator.note", system: noteSystem()
  });
  const world = makeHarness({ pages: new Map([[SOURCE_NOTE, hidden], [TARGET_NOTE, target]]) });
  const read = world.api.settings.read(noteTarget());
  assert.ok(read.diagnostics.some(entry => entry.code === "forbidden"));
  const applied = await world.api.settings.apply({
    target: noteTarget(), expectedRevision: 0,
    lease: leaseFor(SOURCE_NOTE), patch: notePatch("serif")
  });
  assert.equal(applied.ok, false);
  assert.equal(applied.error.code, "forbidden");
  assert.equal(hidden.updates.length, 0);

  const writeDenied = makeHarness();
  const page = writeDenied.notePages.get(SOURCE_NOTE);
  page.update = async function update() {
    throw new Error("not authorized to update this document");
  };
  const result = await quietly(() => writeDenied.api.settings.apply({
    target: noteTarget(), expectedRevision: 0,
    lease: leaseFor(SOURCE_NOTE), patch: notePatch("serif")
  }));
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "forbidden");
  assert.equal(page.system.appearance, null);
  assert.equal(writeDenied.relayed.length, 0);
});

test("presets use the direct shared writes where supported and reject world background without GM", async () => {
  const world = makeHarness();
  let sequence = 0;
  const presets = createPresets({
    currentUserId: () => PLAYER,
    randomID: () => `direct-api-preset-${++sequence}`,
    transport: {
      plan: request => world.api.settings.plan(request),
      apply: request => world.api.settings.apply(request)
    }
  });
  const note = world.notePages.get(SOURCE_NOTE);
  const layout = world.layoutPage;

  const link = await presets.apply({
    preset: {
      version: 1, id: "test:direct-link", label: "Direct link",
      values: { link: { thickness: 3.7 } }, unset: []
    },
    destinations: { link: linkTarget() },
    expectedRevisions: [{ target: linkTarget(), revision: 0 }]
  });
  assert.equal(link.ok, true, JSON.stringify(link.error));
  assert.equal(note.system.linkMap[NOTE_LINK].appearance.values.link.thickness, 3.7);

  const pin = await presets.apply({
    preset: {
      version: 1, id: "test:direct-pin", label: "Direct pin",
      values: { pin: { definitionId: "journalinator:pin-wax" } }, unset: []
    },
    destinations: { pin: pinTarget() },
    expectedRevisions: [{ target: pinTarget(), revision: 0 }]
  });
  assert.equal(pin.ok, true, JSON.stringify(pin.error));
  assert.equal(layout.system.pins[FREE_PIN].appearance.values.pin.definitionId,
    "journalinator:pin-wax");

  const notePreset = await presets.apply({
    preset: {
      version: 1, id: "test:direct-note", label: "Direct note",
      values: { note: { material: { font: "handwritten" } } }, unset: []
    },
    destinations: { note: noteTarget() },
    expectedRevisions: [{ target: noteTarget(), revision: 0 }],
    leases: [{ target: noteTarget(), lease: leaseFor(SOURCE_NOTE) }]
  });
  assert.equal(notePreset.ok, true, JSON.stringify(notePreset.error));
  assert.equal(note.system.appearance.values.note.material.font, "handwritten");

  const noLease = await presets.apply({
    preset: {
      version: 1, id: "test:direct-note-nolease", label: "No lease",
      values: { note: { material: { font: "serif" } } }, unset: []
    },
    destinations: { note: noteTarget() },
    expectedRevisions: [{ target: noteTarget(), revision: 1 }]
  });
  assert.equal(noLease.ok, false);
  assert.equal(noLease.error.code, "leaseLost");

  const background = await presets.apply({
    preset: {
      version: 1, id: "test:direct-background", label: "Background",
      values: { background: { color: literal("#203040") } }, unset: []
    },
    destinations: { background: { target: { kind: "shared-background" } } }
  });
  assert.equal(background.ok, false);
  assert.equal(background.error.code, "no-active-gm");
  assert.equal(layout.system.appearance, null);
  assert.equal(world.relayed.length, 0);
});

test("GM direct shared background remains an admin-only local write", async () => {
  const world = makeHarness({ gm: true, activeGM: false });
  const layout = world.layoutPage;
  const result = await world.api.settings.apply({
    target: { kind: "shared-background" },
    expectedRevision: 0,
    patch: { set: { background: { color: literal("#123456") } }, unset: [] }
  });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.revision, 1);
  assert.equal(layout.system.appearance.values.background.color.value, "#123456");
  assert.deepEqual(layout.updates.map(update => Object.keys(update)), [["system.appearance"]]);
  assert.equal(world.relayed.length, 0);

  const player = makeHarness({ gm: false, activeGM: false });
  const denied = await player.api.settings.apply({
    target: { kind: "shared-background" },
    expectedRevision: 0,
    patch: { set: { background: { color: literal("#654321") } }, unset: [] }
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, "no-active-gm");
  assert.equal(player.layoutPage.system.appearance, null);
});
