/**
 * Direct-mode attachment updates.
 *
 * These tests pin the narrow contract: only requested `system.attachment.<field>` keys are written,
 * different fields/notes merge, failures are per note/field and never roll back durable work, the
 * schema/deleted/lease gates still apply, and a referenced main-pin disable is refused rather
 * than silently running the relay's link redistribution.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  JournalEntryPage, installFoundry, makeContainers, makeUser
} from "./fake-foundry.mjs";
import { MODULE_ID } from "../scripts/socket/core.mjs";
import { MAX_CARD_ANCHORS } from "../scripts/presentation.mjs";
import { consumeLease, grantLease, initializeAuthority } from "../scripts/edit-session.mjs";
import {
  DIRECT_ATTACHMENT_FIELDS, MAIN_PIN_DISABLE_REASON, handleDirectSetNoteAttachment
} from "../scripts/socket/direct-attachment.mjs";

const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const ATTACHMENT = {
  mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
};
const ALICE_ID = "AttachAlice00001";
const BOB_ID = "AttachBob0000001";
const GM_ID = "AttachGM00000001";

function clone(value) {
  return structuredClone(value);
}

async function setup() {
  const gm = makeUser(GM_ID, { isGM: true, name: "GM" });
  const alice = makeUser(ALICE_ID, { name: "Alice" });
  const bob = makeUser(BOB_ID, { name: "Bob" });
  const env = installFoundry({ user: alice, users: [gm, alice, bob] });
  const containers = await makeContainers(env);
  // Lease authority is module-global. Reset it so one test's lease cannot leak into the next.
  initializeAuthority();
  return {
    env,
    shared: containers.shared,
    layout: containers.shared.pages.get(containers.ids.layoutPage),
    gm,
    alice,
    bob
  };
}

async function makeNote(shared, layout, {
  body = "base", x = 40, y = 50, attachment = ATTACHMENT, anchors = null,
  authorId = ALICE_ID, deleted = null
} = {}) {
  const page = await JournalEntryPage.create({
    name: `attachment-${body}`,
    type: `${MODULE_ID}.note`,
    system: {
      schemaVersion: 2,
      body,
      revision: 3,
      layout: "plain",
      skin: { ...SKIN },
      attachment: clone(attachment),
      links: [],
      authorId,
      createdAt: 1,
      updatedAt: 2,
      deleted,
      lastSave: null,
      saveClaims: {}
    }
  }, { parent: shared });
  layout.system.cards[page.id] = {
    x,
    y,
    sizing: { mode: "manual", width: 300, minHeight: 220 },
    autoSizeOrigin: { x: x + 150, y },
    rotation: 0,
    ports: ["right"],
    anchors: anchors ? clone(anchors) : {
      main: { kind: "main", x: 0.5, y: 0, createdBy: authorId }
    }
  };
  return page;
}

/** A deterministic registry of `count` valid minor anchors, in stable insertion order. */
function anchorSet(count) {
  const anchors = {};
  for (let index = 0; index < count; index++) {
    anchors[`m${String(index).padStart(3, "0")}`] = {
      kind: "minor", x: 0.5, y: 0.5, createdBy: ALICE_ID
    };
  }
  return anchors;
}

/** Records every update payload a document receives. */
function track(document) {
  const writes = [];
  const original = document.update.bind(document);
  document.update = async changes => {
    writes.push(clone(changes));
    return original(changes);
  };
  Object.defineProperty(writes, "restore", {
    value: () => { document.update = original; },
    enumerable: false
  });
  return writes;
}

/** Fails only updates carrying `path`, delegating every other write. */
function failOn(document, path) {
  const original = document.update.bind(document);
  document.update = async changes => {
    if (Object.hasOwn(changes, path)) throw new Error("not authorized to update this document");
    return original(changes);
  };
  return () => { document.update = original; };
}

test("a single note writes only the requested attachment fields", async () => {
  const { shared, layout, alice } = await setup();
  const note = await makeNote(shared, layout, { body: "single" });
  const cardBefore = clone(layout.system.cards[note.id]);
  const pageWrites = track(note);
  const layoutWrites = track(layout);

  const outcome = await handleDirectSetNoteAttachment(shared, {
    noteIds: [note.id],
    fields: { mainSnapRadius: 40, pinStyle: "brass" }
  }, alice.id);

  assert.equal(outcome.ok, true);
  assert.equal(outcome.type, "noteAttachmentApplied");
  assert.equal(outcome.partial, false);
  assert.deepEqual(outcome.applied, [note.id]);
  assert.deepEqual(outcome.failed, []);
  assert.deepEqual(outcome.partialNotes, []);
  assert.equal(note.system.attachment.mainSnapRadius, 40);
  assert.equal(note.system.attachment.pinStyle, "brass");
  assert.equal(note.system.attachment.minorSnapRadius, 6, "untouched keys keep their values");
  assert.equal(note.system.attachment.mainPinEnabled, true);

  assert.deepEqual(pageWrites, [
    { "system.attachment.mainSnapRadius": 40 },
    { "system.attachment.pinStyle": "brass" }
  ]);
  assert.equal(layoutWrites.length, 0, "radii/style never touch the layout");
  assert.deepEqual(layout.system.cards[note.id], cardBefore);
});

test("a batch updates every live note and reports the applied ids", async () => {
  const { shared, layout, alice } = await setup();
  const first = await makeNote(shared, layout, { body: "batch-a", x: 40, y: 50 });
  const second = await makeNote(shared, layout, { body: "batch-b", x: 500, y: 50 });
  const untouched = await makeNote(shared, layout, { body: "batch-c", x: 900, y: 50 });
  const untouchedAttachment = clone(untouched.system.attachment);
  const firstWrites = track(first);
  const secondWrites = track(second);

  const outcome = await handleDirectSetNoteAttachment(shared, {
    noteIds: [first.id, second.id],
    fields: { minorSnapRadius: 8 }
  }, alice.id);

  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.applied, [first.id, second.id]);
  assert.equal(outcome.results.length, 2);
  assert.equal(first.system.attachment.minorSnapRadius, 8);
  assert.equal(second.system.attachment.minorSnapRadius, 8);
  assert.deepEqual(untouched.system.attachment, untouchedAttachment);
  assert.equal(firstWrites.length, 1);
  assert.equal(secondWrites.length, 1);
});

test("different fields and notes merge instead of replacing the attachment object", async () => {
  const { shared, layout, alice } = await setup();
  const first = await makeNote(shared, layout, { body: "merge-a" });
  const second = await makeNote(shared, layout, { body: "merge-b" });

  await handleDirectSetNoteAttachment(shared, {
    noteIds: [first.id], fields: { mainSnapRadius: 30 }
  }, alice.id);
  await handleDirectSetNoteAttachment(shared, {
    noteIds: [first.id], fields: { pinStyle: "wood" }
  }, alice.id);
  await handleDirectSetNoteAttachment(shared, {
    noteIds: [second.id], fields: { minorSnapRadius: 12, pinStyle: "iron" }
  }, alice.id);

  assert.deepEqual(first.system.attachment, {
    mainPinEnabled: true, mainSnapRadius: 30, minorSnapRadius: 6, pinStyle: "wood"
  });
  assert.deepEqual(second.system.attachment, {
    mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 12, pinStyle: "iron"
  });
  assert.equal(Object.keys(first.system.attachment).length, 4);
});

test("radii use the same clamp bounds as the relay sanitizer", async () => {
  const { shared, layout, alice } = await setup();
  const note = await makeNote(shared, layout, { body: "bounds" });

  await handleDirectSetNoteAttachment(shared, {
    noteIds: [note.id], fields: { mainSnapRadius: 1000, minorSnapRadius: -5 }
  }, alice.id);
  assert.equal(note.system.attachment.mainSnapRadius, 64);
  assert.equal(note.system.attachment.minorSnapRadius, 0);

  await handleDirectSetNoteAttachment(shared, {
    noteIds: [note.id], fields: { mainSnapRadius: -1, minorSnapRadius: 99 }
  }, alice.id);
  assert.equal(note.system.attachment.mainSnapRadius, 0);
  assert.equal(note.system.attachment.minorSnapRadius, 32);
});

test("unknown fields and invalid values reject the whole request before any write", async () => {
  const { shared, layout, alice } = await setup();
  const note = await makeNote(shared, layout, { body: "invalid" });
  const before = clone(note.system.attachment);
  const writes = track(note);

  const cases = [
    [{ unknownField: true }, "unknownField"],
    [{ pinStyle: "sparkly" }, "invalidFieldValue"],
    [{ mainSnapRadius: "24" }, "invalidFieldValue"],
    [{ mainSnapRadius: Infinity }, "invalidFieldValue"],
    [{ minorSnapRadius: NaN }, "invalidFieldValue"],
    [{ mainPinEnabled: "true" }, "invalidFieldValue"],
    [{}, "invalidFields"]
  ];
  for (const [fields, reason] of cases) {
    const outcome = await handleDirectSetNoteAttachment(shared, {
      noteIds: [note.id], fields
    }, alice.id);
    assert.equal(outcome.ok, false, JSON.stringify(fields));
    assert.equal(outcome.type, "noteAttachmentRejected");
    assert.equal(outcome.partial, false);
    assert.equal(outcome.reason, reason, JSON.stringify(fields));
    assert.deepEqual(outcome.applied, []);
  }

  const nullFields = await handleDirectSetNoteAttachment(shared, {
    noteIds: [note.id], fields: null
  }, alice.id);
  assert.equal(nullFields.reason, "invalidFields");

  const badIds = await handleDirectSetNoteAttachment(shared, {
    noteIds: ["short"], fields: { pinStyle: "brass" }
  }, alice.id);
  assert.equal(badIds.reason, "invalidNoteIds");

  assert.equal(writes.length, 0);
  assert.deepEqual(note.system.attachment, before);
});

test("a trashed or missing note fails alone while live notes still apply", async () => {
  const { shared, layout, alice } = await setup();
  const live = await makeNote(shared, layout, { body: "live" });
  const trashed = await makeNote(shared, layout, {
    body: "trashed",
    deleted: { at: Date.now(), by: alice.id }
  });
  const missingId = "MissingNote00001";
  const trashedBefore = clone(trashed.system.attachment);
  const trashedWrites = track(trashed);

  const outcome = await handleDirectSetNoteAttachment(shared, {
    noteIds: [trashed.id, live.id, missingId],
    fields: { pinStyle: "enamel" }
  }, alice.id);

  assert.equal(outcome.ok, false);
  assert.equal(outcome.partial, true);
  assert.equal(outcome.type, "noteAttachmentPartial");
  assert.deepEqual(outcome.applied, [live.id]);
  assert.deepEqual(
    outcome.failed.map(entry => [entry.noteId, entry.reason]),
    [[trashed.id, "trashed"], [missingId, "missing"]]
  );
  assert.equal(live.system.attachment.pinStyle, "enamel");
  assert.deepEqual(trashed.system.attachment, trashedBefore);
  assert.equal(trashedWrites.length, 0);
});

test("a failed page write does not roll back notes that already landed", async () => {
  const { shared, layout, alice } = await setup();
  const failed = await makeNote(shared, layout, { body: "fail-a" });
  const applied = await makeNote(shared, layout, { body: "fail-b" });
  const failedBefore = clone(failed.system.attachment);
  const restore = failOn(failed, "system.attachment.pinStyle");

  try {
    const outcome = await handleDirectSetNoteAttachment(shared, {
      noteIds: [failed.id, applied.id],
      fields: { pinStyle: "brass" }
    }, alice.id);

    assert.equal(outcome.ok, false);
    assert.equal(outcome.partial, true);
    assert.deepEqual(outcome.applied, [applied.id]);
    assert.deepEqual(
      outcome.failed.map(entry => [entry.noteId, entry.reason]),
      [[failed.id, "forbidden"]]
    );
    assert.deepEqual(failed.system.attachment, failedBefore);
    assert.equal(applied.system.attachment.pinStyle, "brass");
  } finally {
    restore();
  }
});

test("a failed field does not block another field on the same note", async () => {
  const { shared, layout, alice } = await setup();
  const note = await makeNote(shared, layout, { body: "partial-fields" });
  const restore = failOn(note, "system.attachment.pinStyle");

  try {
    const outcome = await handleDirectSetNoteAttachment(shared, {
      noteIds: [note.id],
      fields: { pinStyle: "brass", minorSnapRadius: 9 }
    }, alice.id);

    assert.equal(outcome.ok, false);
    assert.equal(outcome.partial, true);
    assert.equal(outcome.type, "noteAttachmentPartial");
    assert.deepEqual(outcome.applied, []);
    assert.deepEqual(outcome.failed, []);
    assert.equal(outcome.partialNotes.length, 1);
    assert.deepEqual(outcome.partialNotes[0].appliedFields, ["minorSnapRadius"]);
    assert.deepEqual(outcome.partialNotes[0].failedFields, [{ field: "pinStyle", reason: "forbidden" }]);
    assert.equal(note.system.attachment.minorSnapRadius, 9);
    assert.equal(note.system.attachment.pinStyle, "default");
  } finally {
    restore();
  }
});

test("enabling the main pin is a narrow card-anchor update", async () => {
  const { shared, layout, alice } = await setup();
  const note = await makeNote(shared, layout, {
    body: "pin-enable",
    attachment: { ...ATTACHMENT, mainPinEnabled: false },
    anchors: { minor: { kind: "minor", x: 0.25, y: 0.75, createdBy: ALICE_ID } }
  });
  const other = await makeNote(shared, layout, { body: "pin-other", x: 600, y: 400 });
  const otherCardBefore = clone(layout.system.cards[other.id]);
  const linksBefore = clone(note.system.links);
  const pageWrites = track(note);
  const layoutWrites = track(layout);

  const outcome = await handleDirectSetNoteAttachment(shared, {
    noteIds: [note.id],
    fields: { mainPinEnabled: true, pinStyle: "iron" }
  }, alice.id);

  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.applied, [note.id]);
  assert.equal(note.system.attachment.mainPinEnabled, true);
  assert.equal(note.system.attachment.pinStyle, "iron");
  const anchors = layout.system.cards[note.id].anchors;
  assert.equal(anchors.main.kind, "main");
  assert.deepEqual(anchors.minor, { kind: "minor", x: 0.25, y: 0.75, createdBy: ALICE_ID });
  assert.deepEqual(note.system.links, linksBefore);
  assert.deepEqual(layout.system.cards[other.id], otherCardBefore);
  assert.equal(layoutWrites.length, 1);
  assert.deepEqual(Object.keys(layoutWrites[0]), [`system.cards.${note.id}.anchors.main`]);
  assert.deepEqual(pageWrites, [
    { "system.attachment.pinStyle": "iron" },
    { "system.attachment.mainPinEnabled": true }
  ]);
});

test("main-pin enable writes the card anchor before the attachment flag", async () => {
  const { shared, layout, alice } = await setup();
  const note = await makeNote(shared, layout, {
    body: "pin-order",
    attachment: { ...ATTACHMENT, mainPinEnabled: false },
    anchors: { minor: { kind: "minor", x: 0.4, y: 0.6, createdBy: ALICE_ID } }
  });
  const order = [];
  const pageOriginal = note.update.bind(note);
  const layoutOriginal = layout.update.bind(layout);
  note.update = async changes => {
    order.push("attachment");
    return pageOriginal(changes);
  };
  layout.update = async changes => {
    order.push("anchor");
    return layoutOriginal(changes);
  };

  try {
    const outcome = await handleDirectSetNoteAttachment(shared, {
      noteIds: [note.id], fields: { mainPinEnabled: true }
    }, alice.id);
    assert.equal(outcome.ok, true);
    assert.deepEqual(order, ["anchor", "attachment"],
      "a disabled note still hides an anchor whose flag write failed");
  } finally {
    note.update = pageOriginal;
    layout.update = layoutOriginal;
  }
});

test("a concurrent minor anchor survives main-pin enable", async () => {
  const { shared, layout, alice, bob } = await setup();
  const note = await makeNote(shared, layout, {
    body: "pin-concurrent",
    attachment: { ...ATTACHMENT, mainPinEnabled: false },
    anchors: { existing: { kind: "minor", x: 0.2, y: 0.8, createdBy: ALICE_ID } }
  });
  const layoutWrites = [];
  const original = layout.update.bind(layout);
  layout.update = async changes => {
    layoutWrites.push(clone(changes));
    if (Object.hasOwn(changes, `system.cards.${note.id}.anchors.main`)) {
      // Another client adds a minor anchor between our read and our main-anchor write.
      layout.system.cards[note.id].anchors.concurrent = {
        kind: "minor", x: 0.9, y: 0.1, createdBy: bob.id
      };
    }
    return original(changes);
  };

  try {
    const outcome = await handleDirectSetNoteAttachment(shared, {
      noteIds: [note.id], fields: { mainPinEnabled: true }
    }, alice.id);

    assert.equal(outcome.ok, true);
    const anchors = layout.system.cards[note.id].anchors;
    assert.equal(anchors.main.kind, "main");
    assert.deepEqual(anchors.existing, {
      kind: "minor", x: 0.2, y: 0.8, createdBy: ALICE_ID
    });
    assert.deepEqual(anchors.concurrent, {
      kind: "minor", x: 0.9, y: 0.1, createdBy: bob.id
    }, "the concurrently added minor is not erased");
    assert.equal(layoutWrites.length, 1);
    assert.deepEqual(Object.keys(layoutWrites[0]), [`system.cards.${note.id}.anchors.main`]);
  } finally {
    layout.update = original;
  }
});

test("main-pin enable deletes only cap overflow and refuses an already-over-cap card", async () => {
  const { shared, layout, alice } = await setup();
  const atCap = await makeNote(shared, layout, {
    body: "pin-cap",
    attachment: { ...ATTACHMENT, mainPinEnabled: false },
    anchors: anchorSet(MAX_CARD_ANCHORS)
  });
  const layoutWrites = track(layout);

  const outcome = await handleDirectSetNoteAttachment(shared, {
    noteIds: [atCap.id], fields: { mainPinEnabled: true }
  }, alice.id);

  assert.equal(outcome.ok, true);
  const anchors = layout.system.cards[atCap.id].anchors;
  assert.equal(Object.keys(anchors).length, MAX_CARD_ANCHORS);
  assert.equal(anchors.main.kind, "main");
  assert.equal(anchors.m000, undefined, "the cap overflow minor is explicitly removed");
  assert.ok(anchors.m001, "the next minor survives");
  assert.equal(
    Object.keys(anchors).filter(id => anchors[id].kind === "minor").length,
    MAX_CARD_ANCHORS - 1
  );
  assert.equal(layoutWrites.length, 1);
  const keys = Object.keys(layoutWrites[0]);
  assert.ok(keys.includes(`system.cards.${atCap.id}.anchors.main`));
  assert.ok(keys.includes(`system.cards.${atCap.id}.anchors.-=m000`));
  assert.ok(!keys.includes(`system.cards.${atCap.id}.anchors`), "the registry is not replaced");

  const overCap = await makeNote(shared, layout, {
    body: "pin-over-cap",
    attachment: { ...ATTACHMENT, mainPinEnabled: false },
    anchors: anchorSet(MAX_CARD_ANCHORS + 1)
  });
  const overCardBefore = clone(layout.system.cards[overCap.id]);
  const overWrites = track(overCap);

  const refused = await handleDirectSetNoteAttachment(shared, {
    noteIds: [overCap.id], fields: { mainPinEnabled: true, pinStyle: "brass" }
  }, alice.id);

  assert.equal(refused.ok, false);
  assert.equal(refused.partial, true);
  assert.equal(refused.type, "noteAttachmentPartial");
  assert.deepEqual(refused.partialNotes[0].appliedFields, ["pinStyle"]);
  assert.deepEqual(refused.partialNotes[0].failedFields, [
    { field: "mainPinEnabled", reason: "anchorCapacity" }
  ]);
  assert.equal(overCap.system.attachment.mainPinEnabled, false);
  assert.equal(overCap.system.attachment.pinStyle, "brass");
  assert.deepEqual(layout.system.cards[overCap.id], overCardBefore,
    "an over-cap card is never broadly rewritten");
  assert.equal(overWrites.length, 1, "only the style field is written");
  assert.equal(layoutWrites.length, 1, "no layout write for the refused card");
});

test("referenced main-pin disabling is refused explicitly while radius still applies", async () => {
  const { shared, layout, alice } = await setup();
  const note = await makeNote(shared, layout, { body: "pin-disable" });
  const peer = await makeNote(shared, layout, { body: "pin-disable-peer" });
  note.system.links.push({ id: "attachlink000001", targetId: peer.id,
    sourceAnchorId: "main", targetAnchorId: "main" });
  const cardBefore = clone(layout.system.cards[note.id]);
  const linksBefore = clone(note.system.links);
  const pageWrites = track(note);
  const layoutWrites = track(layout);

  const outcome = await handleDirectSetNoteAttachment(shared, {
    noteIds: [note.id],
    fields: { mainPinEnabled: false, minorSnapRadius: 12 }
  }, alice.id);

  assert.equal(outcome.ok, false);
  assert.equal(outcome.partial, true);
  assert.equal(outcome.type, "noteAttachmentPartial");
  assert.deepEqual(outcome.refusedFields, []);
  assert.deepEqual(outcome.applied, []);
  assert.equal(outcome.partialNotes.length, 1);
  assert.deepEqual(outcome.partialNotes[0].appliedFields, ["minorSnapRadius"]);
  assert.deepEqual(outcome.partialNotes[0].failedFields, [
    { field: "mainPinEnabled", reason: MAIN_PIN_DISABLE_REASON }
  ]);
  assert.equal(note.system.attachment.mainPinEnabled, true, "the disabled flag is not written");
  assert.equal(note.system.attachment.minorSnapRadius, 12);
  assert.deepEqual(layout.system.cards[note.id], cardBefore, "no anchor is removed");
  assert.deepEqual(note.system.links, linksBefore, "no link endpoint is redistributed");
  assert.equal(layoutWrites.length, 0);
  assert.equal(pageWrites.length, 1, "only the radius field is written");

  const writesBefore = pageWrites.length;
  const onlyDisable = await handleDirectSetNoteAttachment(shared, {
    noteIds: [note.id], fields: { mainPinEnabled: false }
  }, alice.id);
  assert.equal(onlyDisable.ok, false);
  assert.equal(onlyDisable.partial, false);
  assert.equal(onlyDisable.type, "noteAttachmentRejected");
  assert.deepEqual(onlyDisable.applied, []);
  assert.deepEqual(onlyDisable.failed.map(entry => [entry.noteId, entry.reason]),
    [[note.id, MAIN_PIN_DISABLE_REASON]]);
  assert.equal(pageWrites.length, writesBefore, "a refused field never writes");
});

test("unreferenced main pin disables through the attachment UI command", async () => {
  const { shared, layout, alice } = await setup();
  const note = await makeNote(shared, layout, { body: "pin-disable-clear" });
  const outcome = await handleDirectSetNoteAttachment(shared, {
    noteIds: [note.id], fields: { mainPinEnabled: false }
  }, alice.id);
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.applied, [note.id]);
  assert.equal(note.system.attachment.mainPinEnabled, false);
  assert.ok(layout.system.cards[note.id].anchors.main, "stored anchor remains for re-enable");
});

test("attachment updates never replace whole documents or graph arrays", async () => {
  const { shared, layout, alice } = await setup();
  const first = await makeNote(shared, layout, {
    body: "broad-a",
    attachment: { ...ATTACHMENT, mainPinEnabled: false },
    anchors: { minor: { kind: "minor", x: 0.2, y: 0.8, createdBy: ALICE_ID } }
  });
  const second = await makeNote(shared, layout, {
    body: "broad-b",
    attachment: { ...ATTACHMENT, mainPinEnabled: false },
    anchors: { minor: { kind: "minor", x: 0.7, y: 0.3, createdBy: ALICE_ID } }
  });
  const logs = new Map();
  for (const page of shared.pages.values()) logs.set(page.id, { page, writes: track(page) });

  const outcome = await handleDirectSetNoteAttachment(shared, {
    noteIds: [first.id, second.id],
    fields: { mainSnapRadius: 18, pinStyle: "decorative", mainPinEnabled: true }
  }, alice.id);

  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.applied, [first.id, second.id]);
  const attachmentKey = /^system\.attachment\.(mainSnapRadius|minorSnapRadius|pinStyle|mainPinEnabled)$/;
  const anchorKey = /^system\.cards\.[a-zA-Z0-9]{16}\.anchors\.main$/;
  const anchorDeletionKey = /^system\.cards\.[a-zA-Z0-9]{16}\.anchors\.-=[A-Za-z0-9_-]+$/;
  let anchorWrites = 0;
  for (const { page, writes } of logs.values()) {
    for (const change of writes) {
      for (const key of Object.keys(change)) {
        if (page.type === `${MODULE_ID}.layout`) {
          assert.ok(
            anchorKey.test(key) || anchorDeletionKey.test(key),
            `layout writes are limited to the main anchor key or an explicit deletion: ${key}`
          );
          assert.doesNotMatch(key, /\.anchors$/, "the anchor registry is never replaced");
          anchorWrites += 1;
        } else {
          assert.match(key, attachmentKey, `unexpected direct note write: ${key}`);
        }
      }
    }
  }
  assert.equal(anchorWrites, 2, "one main-anchor write per enabled card");
  assert.ok(!logs.get(first.id).writes.some(change => Object.hasOwn(change, "system.attachment")));
  assert.ok(!logs.get(first.id).writes.some(change => Object.hasOwn(change, "system.links")));
  assert.ok(!logs.get(layout.id).writes.some(change => Object.hasOwn(change, "system.cards")));
  assert.ok(!logs.get(layout.id).writes.some(change => Object.hasOwn(change, "system.pins")));
});

test("incompatible stored data blocks every attachment write", async () => {
  const { shared, layout, alice } = await setup();
  const good = await makeNote(shared, layout, { body: "good" });
  const bad = await JournalEntryPage.create({
    name: "legacy-note",
    type: `${MODULE_ID}.note`,
    system: { schemaVersion: 1, body: "legacy", revision: 0 }
  }, { parent: shared });
  const goodBefore = clone(good.system.attachment);
  const goodWrites = track(good);
  const layoutWrites = track(layout);

  const outcome = await handleDirectSetNoteAttachment(shared, {
    noteIds: [good.id, bad.id],
    fields: { pinStyle: "brass" }
  }, alice.id);

  assert.equal(outcome.ok, false);
  assert.equal(outcome.partial, false);
  assert.equal(outcome.type, "noteAttachmentRejected");
  assert.equal(outcome.reason, "incompatible");
  assert.deepEqual(outcome.failed.map(entry => [entry.noteId, entry.reason]), [
    [good.id, "incompatible"], [bad.id, "incompatible"]
  ]);
  assert.deepEqual(good.system.attachment, goodBefore);
  assert.equal(goodWrites.length, 0);
  assert.equal(layoutWrites.length, 0);
});

test("a local edit lease rejects only that note", async () => {
  const { shared, layout, alice, gm } = await setup();
  const locked = await makeNote(shared, layout, { body: "locked" });
  const open = await makeNote(shared, layout, { body: "open" });
  const lease = grantLease({
    noteId: locked.id,
    userId: gm.id,
    clientSessionId: "AttachmentLease01"
  });
  assert.ok(lease.lease, "the test lease was granted");

  const lockedBefore = clone(locked.system.attachment);
  const lockedWrites = track(locked);
  try {
    const outcome = await handleDirectSetNoteAttachment(shared, {
      noteIds: [locked.id, open.id],
      fields: { pinStyle: "brass" }
    }, alice.id);

    assert.equal(outcome.ok, false);
    assert.equal(outcome.partial, true);
    assert.deepEqual(outcome.applied, [open.id]);
    assert.deepEqual(outcome.failed.map(entry => [entry.noteId, entry.reason]),
      [[locked.id, "locked"]]);
    assert.deepEqual(locked.system.attachment, lockedBefore);
    assert.equal(lockedWrites.length, 0);
    assert.equal(open.system.attachment.pinStyle, "brass");
  } finally {
    consumeLease(locked.id);
  }
});

test("the capability summary names the referenced main-pin gate", async () => {
  const { directAttachmentCapabilities } = await import("../scripts/socket/direct-attachment.mjs");
  const capabilities = directAttachmentCapabilities();
  assert.deepEqual(capabilities.supported, ["setNoteAttachment"]);
  assert.deepEqual(capabilities.fields, [...DIRECT_ATTACHMENT_FIELDS]);
  assert.deepEqual(capabilities.refusedValues, []);
  assert.deepEqual(capabilities.gatedValues, [{
    field: "mainPinEnabled", value: false,
    when: "referenced by a note or board link", reason: MAIN_PIN_DISABLE_REASON
  }]);
});
