import { test } from "node:test";
import assert from "node:assert/strict";
import { applyFoundryChanges } from "../scripts/board/link-store.mjs";
import {
  applyDirectSharedAppearance, planDirectSharedAppearance
} from "../scripts/app/journal-app/appearance-bridge.mjs";
import { notesStore } from "../scripts/store/notes-store.mjs";

function makePage(system) {
  return {
    id: "DirectLayout000001",
    type: "fvtt-journalinator.layout",
    system: structuredClone(system),
    updates: [],
    async update(changes) {
      this.updates.push(structuredClone(changes));
      this.system = applyFoundryChanges(this.system, changes);
      return this;
    }
  };
}

function layoutSystem(overrides = {}) {
  return {
    schemaVersion: 2,
    appearance: null,
    cards: {},
    labels: {},
    pins: {
      PinA000000000001: { x: 30, y: 40, noteId: "", isDefault: false },
      PinB000000000001: { x: 50, y: 60, noteId: "", isDefault: false }
    },
    pinLinks: {
      PinLink00000001: {
        source: "p:PinA000000000001",
        target: "p:PinB000000000001",
        appearance: null
      }
    },
    ...overrides
  };
}

const pinLinkTarget = (linkId = "PinLink00000001") =>
  ({ kind: "pin-link", board: "shared", linkId });
const linkPatch = (fields = { thickness: 3.4 }) =>
  ({ set: { link: fields }, unset: [] });

test("direct pin-link appearance writes only system.pinLinks.<id>.appearance", async () => {
  const page = makePage(layoutSystem());
  const target = pinLinkTarget();
  const patch = linkPatch();

  const planned = planDirectSharedAppearance({
    page, target, patch, expectedRevision: 0, actorId: "DirectPinLinkUser1",
    requestId: "DirectPinLink001"
  });
  assert.equal(planned.ok, true);
  assert.deepEqual(Object.keys(planned.changes), [
    "system.pinLinks.PinLink00000001.appearance"
  ]);

  const result = await applyDirectSharedAppearance(page, {
    target, patch, expectedRevision: 0, actorId: "DirectPinLinkUser1",
    requestId: "DirectPinLink001"
  });
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.equal(result.revision, 1);
  assert.deepEqual(page.updates.map(update => Object.keys(update)), [[
    "system.pinLinks.PinLink00000001.appearance"
  ]]);
  assert.equal(
    page.system.pinLinks.PinLink00000001.appearance.values.link.thickness, 3.4
  );
  assert.equal(page.system.pinLinks.PinLink00000001.appearance.lastWrite.requestId,
    "DirectPinLink001");
  assert.equal(page.system.pins.PinA000000000001.appearance, undefined,
    "a pin-link write never falls through to a board pin");
});

test("pin-link targets reject missing, deleted, malformed and inherited targets without touching pins", async () => {
  const sharedId = "SameKeyAsBoardPin";
  const page = makePage(layoutSystem({
    pins: {
      [sharedId]: { x: 30, y: 40, noteId: "", isDefault: false }
    },
    pinLinks: {}
  }));
  const before = structuredClone(page.system);
  const missingPinFallback = await applyDirectSharedAppearance(page, {
    target: pinLinkTarget(sharedId), patch: linkPatch(),
    expectedRevision: 0, actorId: "DirectPinLinkUser1", requestId: "PinLinkMissing001"
  });
  assert.equal(missingPinFallback.ok, false);
  assert.equal(missingPinFallback.reason, "missing");
  assert.deepEqual(page.updates, [], "an id that names a board pin is not rewritten as one");
  assert.deepEqual(page.system, before);

  for (const [linkId, reason] of [
    ["hasOwnProperty", "missing"], ["constructor", "invalid"], ["PinLink00000001", "missing"]
  ]) {
    const result = planDirectSharedAppearance({
      page, target: pinLinkTarget(linkId), patch: linkPatch(), expectedRevision: 0
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, reason, `${linkId} is not resolved from a prototype or pin map`);
  }

  const deletedPage = makePage(layoutSystem());
  deletedPage.system.pinLinks.PinLink00000001 = {
    source: "p:MissingEndpoint1", target: "p:PinB000000000001", appearance: null
  };
  assert.equal(planDirectSharedAppearance({
    page: deletedPage, target: pinLinkTarget(), patch: linkPatch(), expectedRevision: 0
  }).reason, "missing", "a deleted endpoint refuses the appearance write");
  delete deletedPage.system.pinLinks.PinLink00000001;
  assert.equal(planDirectSharedAppearance({
    page: deletedPage, target: pinLinkTarget(), patch: linkPatch(), expectedRevision: 0
  }).reason, "missing", "a deleted pin link refuses instead of resurrecting its appearance");
  assert.equal(planDirectSharedAppearance({
    page: makePage(layoutSystem({
      pinLinks: {
        PinLink00000001: {
          source: "p:PinA000000000001", target: "p:PinA000000000001", appearance: null
        }
      }
    })),
    target: pinLinkTarget(), patch: linkPatch(), expectedRevision: 0
  }).reason, "missing", "a self-referencing pin link is not a live endpoint pair");
});

test("direct pin-link revisions retry once, merge fields and report uncertain writes", async () => {
  const page = makePage(layoutSystem({
    pinLinks: {
      PinLink00000001: {
        source: "p:PinA000000000001",
        target: "p:PinB000000000001",
        appearance: {
          version: 1,
          revision: 1,
          values: { link: { thickness: 4.2 } },
          lastWrite: { requestId: "OtherClientLink1", actorId: "OtherUser" }
        }
      }
    }
  }));
  const retried = await applyDirectSharedAppearance(page, {
    target: pinLinkTarget(), patch: linkPatch({ ends: "loose" }),
    expectedRevision: 0, actorId: "DirectPinLinkUser1", requestId: "PinLinkRetry001"
  });
  assert.equal(retried.ok, true);
  assert.equal(retried.revision, 2);
  assert.equal(page.system.pinLinks.PinLink00000001.appearance.values.link.thickness, 4.2,
    "the retry merges the existing envelope");
  assert.equal(page.system.pinLinks.PinLink00000001.appearance.values.link.ends, "loose");

  const uncertainPage = makePage(layoutSystem());
  uncertainPage.update = async () => uncertainPage;
  const uncertain = await applyDirectSharedAppearance(uncertainPage, {
    target: pinLinkTarget(), patch: linkPatch(), expectedRevision: 0,
    actorId: "DirectPinLinkUser1", requestId: "PinLinkUncertain1"
  });
  assert.equal(uncertain.ok, false);
  assert.equal(uncertain.reason, "uncertain");
  assert.equal(uncertainPage.system.pinLinks.PinLink00000001.appearance, null);
});

test("direct pin-link validation resolves only referenced endpoint notes without a full notes scan", () => {
  const sourceId = "EndpointNoteA001";
  const targetId = "EndpointNoteB001";
  const page = makePage(layoutSystem({
    cards: {
      [sourceId]: {
        x: 10, y: 20, rotation: 0,
        anchors: { main: { kind: "main", x: 0.5, y: 0 } }
      },
      [targetId]: {
        x: 300, y: 20, rotation: 0,
        anchors: { main: { kind: "main", x: 0.5, y: 0 } }
      }
    },
    pins: {},
    pinLinks: {
      PinLink00000001: {
        source: `n:${sourceId}:main`,
        target: `n:${targetId}:main`,
        appearance: null
      }
    }
  }));
  const note = id => ({
    id,
    _id: id,
    type: "fvtt-journalinator.note",
    system: {
      deleted: null,
      attachment: {
        mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
      }
    }
  });
  const originalGetAll = notesStore.getAllNotes;
  const originalGetNote = notesStore.getNote;
  let fullScans = 0;
  const lookups = [];
  notesStore.getAllNotes = () => {
    fullScans += 1;
    return [];
  };
  notesStore.getNote = id => {
    lookups.push(id);
    return id === sourceId || id === targetId ? note(id) : null;
  };
  try {
    const planned = planDirectSharedAppearance({
      page,
      target: pinLinkTarget(),
      patch: linkPatch({ thickness: 5.2 }),
      expectedRevision: 0
    });
    assert.equal(planned.ok, true);
    assert.equal(fullScans, 0, "pin-link validation does not scan every shared note");
    assert.deepEqual([...lookups].sort(), [sourceId, targetId].sort(),
      "only the two referenced endpoint notes are resolved");
  } finally {
    notesStore.getAllNotes = originalGetAll;
    notesStore.getNote = originalGetNote;
  }
});
