import { makeNoteOnTestBoard, workspaceOnTestBoard, TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeUser } from "./fake-foundry.mjs";
import {
  emptyWorkspace, normalizeWorkspace, privateStore
} from "../scripts/store/private-store.mjs";
import {
  buildPrivateTransfer, buildSharedTransfer, importPrivateTransfer
} from "../scripts/private-transfer.mjs";
import { definitionRegistry } from "../scripts/appearance/registry.mjs";

/* ---------------------------------------------------------------------------------------------
 * Recording Foundry field stand-ins for model shape assertions. Models capture
 * `foundry.data.fields` at import time, so install this tiny harness before importing them.
 * ------------------------------------------------------------------------------------------- */
class RecordingField {
  constructor(options = {}) {
    this.options = options;
  }
}
class StringField extends RecordingField {}
class DocumentIdField extends StringField {}
class NumberField extends RecordingField {}
class BooleanField extends RecordingField {}
class ObjectField extends RecordingField {}
class SchemaField extends RecordingField {
  constructor(schema, options = {}) {
    super(options);
    this.schema = schema;
  }
}
class ArrayField extends RecordingField {
  constructor(element, options = {}) {
    super(options);
    this.element = element;
  }
}
class TypedObjectField extends RecordingField {
  constructor(element, options = {}) {
    super(options);
    this.element = element;
  }
}

globalThis.foundry = {
  abstract: { TypeDataModel: class {} },
  data: {
    fields: {
      StringField, DocumentIdField, NumberField, BooleanField, ObjectField,
      SchemaField, ArrayField, TypedObjectField
    }
  }
};

const { default: NoteModel } = await import("../scripts/data/note-model.mjs");
const { default: LayoutModel } = await import("../scripts/data/layout-model.mjs");
const noteSchema = NoteModel.defineSchema();
const layoutSchema = LayoutModel.defineSchema();

const user = makeUser("PreservationUser01", { name: "Owner" });
installFoundry({ user, users: [user] });

/* ---------------------------------------------------------------------------------------------
 * Explicit appearance fixtures. IDs intentionally use providers that are not registered and
 * must never be looked up, defaulted or rewritten by persistence serialization.
 * ------------------------------------------------------------------------------------------- */
const NOTE_APPEARANCE = {
  version: 1,
  revision: 3,
  values: {
    note: {
      rendererId: "ghost-provider:note-renderer",
      autoRenderers: ["ghost-provider:auto-renderer", "another-provider:secondary"],
      material: {
        definitionId: "ghost-provider:note-material",
        color: {
          type: "palette", paletteId: "ghost-provider:palette",
          swatchId: "s2", fallback: "#123abc"
        },
        texture: {
          enabled: true, definitionId: "ghost-provider:note-texture",
          scale: 1.5, strength: 0.25
        },
        image: {
          enabled: true, asset: { src: "modules/fvtt-journalinator/assets/missing.webp" },
          strength: 0.5
        },
        ink: { type: "literal", value: "#101010" },
        font: "serif"
      },
      effects: {
        edge: { definitionId: "ghost-provider:edge", amount: 0.08 },
        tilt: { enabled: true, seed: 123456, amplitude: 4 },
        shadow: { definitionId: "ghost-provider:shadow" }
      }
    },
    stamp: {
      enabled: true,
      definitionId: "ghost-provider:stamp",
      ink: { type: "swatch", id: "ghost-provider:ink", fallback: "#b85347" },
      size: 108
    }
  },
  lastWrite: { requestId: "req-note-1", actorId: "PreservationUser01" }
};

const UNKNOWN_NOTE_APPEARANCE = {
  version: 99,
  revision: 12,
  values: {
    note: {
      rendererId: "future-provider:renderer",
      material: { definitionId: "future-provider:material" }
    }
  },
  futureField: { nested: [1, "two", true, null], kept: "verbatim" }
};

const LINK_APPEARANCE = {
  version: 1,
  revision: 1,
  values: {
    link: {
      materialId: "ghost-provider:link-material",
      thickness: 3.4,
      hang: 0.12,
      color: {
        type: "swatch", id: "ghost-provider:swatch",
        fallback: "#abcdef"
      },
      secondaryColor: { type: "literal", value: "#222222" },
      pattern: "alternating",
      ends: "loose"
    }
  },
  lastWrite: null
};

const PIN_APPEARANCE = {
  version: 1,
  revision: 2,
  values: {
    pin: {
      definitionId: "ghost-provider:pin",
      playerId: "player-not-connected"
    }
  },
  lastWrite: null
};

const UNKNOWN_PIN_APPEARANCE = {
  version: 41,
  values: { pin: { definitionId: "future-provider:pin" } },
  extension: "preserve-me"
};

const BACKGROUND_APPEARANCE = {
  version: 1,
  revision: 4,
  values: {
    background: {
      definitionId: "ghost-provider:background",
      color: {
        type: "palette", paletteId: "ghost-provider:palette",
        swatchId: "s0", fallback: "#334455"
      },
      live: null,
      texture: {
        enabled: true, definitionId: "ghost-provider:background-texture",
        scale: 2, strength: 0.5
      },
      picture: {
        enabled: true,
        asset: { src: "https://example.com/missing-background.png" },
        mode: "cover",
        scale: 1.2,
        crop: { x: 0.25, y: 0.75 },
        tint: { type: "literal", value: "#ffffff" },
        brightness: 1.1,
        textureOverlay: true
      },
      frame: {
        enabled: true,
        definitionId: "ghost-provider:frame",
        edges: {
          top: {
            type: "solid", thickness: 2,
            color: { type: "literal", value: "#111111" }, asset: null, fit: "stretch"
          }
        },
        cornerOwner: "vertical",
        corners: { tl: null }
      },
      lighting: {
        enabled: true,
        vignette: {
          color: { type: "literal", value: "#000000" },
          strength: 0.4, start: 0.2, end: 0.9
        },
        highlight: true
      }
    }
  },
  lastWrite: { requestId: "req-background", actorId: "PreservationUser01" }
};

const LABEL_APPEARANCE = {
  version: 1,
  revision: 1,
  values: {
    stamp: {
      enabled: true,
      definitionId: "ghost-provider:label-stamp",
      ink: { type: "literal", value: "#c79848" },
      size: 108
    }
  },
  lastWrite: null
};

function noteFixture(id, extra = {}) {
  return {
    schemaVersion: 2,
    id,
    body: `# ${id}\n\nBody for ${id}`,
    revision: 5,
    layout: "plain",
    skin: {
      paper: "amber", font: "default", torn: false,
      backgroundImage: null, tiltSeed: 9
    },
    attachment: {
      mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
    },
    links: [],
    authorId: "PreservationUser01",
    createdAt: 100,
    updatedAt: 200,
    ...extra
  };
}

function linkFixture(targetId, extra = {}) {
  return {
    id: "link-alpha-beta",
    targetId,
    label: "Thread",
    direction: "none",
    color: "",
    lineStyle: "solid",
    origin: "drawn",
    edited: false,
    createdBy: "PreservationUser01",
    sourceAnchorId: "minor",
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
    sourcePoint: { x: 0.25, y: 0.5 },
    targetPoint: { x: 0.75, y: 0.5 },
    pins: [{ x: 12, y: -4 }],
    sourceSide: "left",
    targetSide: "right",
    ...extra
  };
}

/** A workspace touching every private appearance location at once. */
function richWorkspace() {
  const alpha = noteFixture("alpha", {
    appearance: NOTE_APPEARANCE,
    links: [linkFixture("beta", { appearance: LINK_APPEARANCE })]
  });
  const beta = noteFixture("beta", { appearance: UNKNOWN_NOTE_APPEARANCE });
  const gamma = noteFixture("gamma");
  return {
    format: 3,
    notes: { alpha, beta, gamma },
    layout: {
      appearance: BACKGROUND_APPEARANCE,
      cards: {
        alpha: {
          x: 40,
          y: 50,
          sizing: { mode: "manual", width: 320, minHeight: 180 },
          autoSizeOrigin: { x: 200, y: 50 },
          rotation: 4,
          ports: ["left", "top"],
          anchors: {
            main: {
              kind: "main", x: 0.5, y: 0, createdBy: "PreservationUser01",
              appearance: PIN_APPEARANCE
            },
            minor: {
              kind: "minor", x: 0.2, y: 0.7, createdBy: "PreservationUser01",
              appearance: UNKNOWN_PIN_APPEARANCE
            }
          }
        },
        beta: {
          x: 420,
          y: 60,
          sizing: { mode: "auto", width: null, minHeight: null },
          autoSizeOrigin: { x: 560, y: 60 },
          rotation: 0,
          ports: ["right"],
          anchors: {
            main: { kind: "main", x: 0.5, y: 0, createdBy: "PreservationUser01" }
          }
        },
        gamma: {
          x: 40,
          y: 300,
          sizing: { mode: "auto", width: null, minHeight: null },
          autoSizeOrigin: { x: 180, y: 300 },
          rotation: 0,
          ports: ["right"],
          anchors: {
            main: { kind: "main", x: 0.5, y: 0, createdBy: "PreservationUser01" }
          }
        }
      },
      labels: {
        labelAlpha: {
          text: "Attached label",
          x: 1,
          y: 2,
          size: 14,
          color: "",
          stamp: "",
          noteId: "alpha",
          corner: "bottom-right",
          appearance: LABEL_APPEARANCE
        }
      },
      pins: {
        pinAlpha: {
          noteId: "alpha", x: 0.5, y: 0.5, isDefault: false,
          appearance: PIN_APPEARANCE
        },
        pinBeta: {
          noteId: "beta", x: 0.4, y: 0.3, isDefault: false,
          appearance: UNKNOWN_PIN_APPEARANCE
        },
        pinFree: { noteId: "", x: 700, y: 300, isDefault: false }
      },
      pinLinks: {
        linkPinAlphaBeta: {
          source: "p:pinAlpha",
          target: "p:pinBeta",
          label: "",
          color: "",
          secondaryColor: "",
          material: "linen",
          thickness: 2.6,
          slack: 0,
          pattern: "continuous",
          ends: "standard",
          appearance: LINK_APPEARANCE
        }
      },
      viewport: { x: 1, y: 2, zoom: 1.5 }
    },
    trash: [],
    history: {}
  };
}

function sharedPage(note) {
  return {
    id: note.id,
    type: "fvtt-journalinator.note",
    system: { ...note, deleted: null }
  };
}

function sharedPages(workspace) {
  return Object.fromEntries(Object.values(workspace.notes).map(note => [
    note.id, sharedPage(note)
  ]));
}

function assertField(field, label) {
  assert.equal(field?.constructor?.name, "ObjectField", `${label} must be an ObjectField`);
  assert.equal(field.options.required, false, `${label}.required`);
  assert.equal(field.options.nullable, true, `${label}.nullable`);
  assert.equal(field.options.initial, null, `${label}.initial`);
}

/* ---------------------------------------------------------------------------------------------
 * Model shape
 * ------------------------------------------------------------------------------------------- */
test("models add nullable optional appearance envelopes without changing schema versions", () => {
  assertField(noteSchema.appearance, "note.appearance");
  assertField(noteSchema.links.element.schema.appearance, "note.links[].appearance");
  assertField(layoutSchema.appearance, "layout.appearance");
  assertField(layoutSchema.cards.element.schema.anchors.element.schema.appearance,
    "layout.cards[].anchors[].appearance");
  assertField(layoutSchema.pins.element.schema.appearance, "layout.pins[].appearance");
  assertField(layoutSchema.pinLinks.element.schema.appearance, "layout.pinLinks[].appearance");

  assert.equal(noteSchema.schemaVersion.options.initial, 2);
  assert.equal(layoutSchema.schemaVersion.options.initial, 2);
});

/* ---------------------------------------------------------------------------------------------
 * Private normalization
 * ------------------------------------------------------------------------------------------- */
test("private normalization preserves every appearance envelope and geometry verbatim", () => {
  const source = richWorkspace();
  const before = structuredClone(source);
  const clean = normalizeWorkspace(source);

  assert.deepEqual(clean.notes.alpha.appearance, NOTE_APPEARANCE);
  assert.deepEqual(clean.notes.beta.appearance, UNKNOWN_NOTE_APPEARANCE,
    "an unknown future version survives without validation or rewriting");
  assert.equal(Object.hasOwn(clean.notes.gamma, "appearance"), false,
    "absent appearance stays absent");

  const link = clean.notes.alpha.links[0];
  assert.deepEqual(link.appearance, LINK_APPEARANCE);
  assert.equal(link.sourceAnchorId, "minor");
  assert.equal(link.targetAnchorId, "main");
  assert.deepEqual(link.sourcePoint, { x: 0.25, y: 0.5 });
  assert.deepEqual(link.targetPoint, { x: 0.75, y: 0.5 });
  assert.deepEqual(link.pins, [{ x: 12, y: -4 }]);

  assert.deepEqual(clean.layout.appearance, BACKGROUND_APPEARANCE);
  const card = clean.layout.cards.alpha;
  assert.equal(card.x, 40);
  assert.equal(card.y, 50);
  assert.equal(card.rotation, 4);
  assert.deepEqual(card.ports, ["left", "top"]);
  assert.deepEqual(card.anchors.main.appearance, PIN_APPEARANCE);
  assert.deepEqual(card.anchors.minor.appearance, UNKNOWN_PIN_APPEARANCE);
  assert.deepEqual(
    [card.anchors.minor.x, card.anchors.minor.y], [0.2, 0.7],
    "anchor geometry is untouched by appearance preservation"
  );
  assert.equal(Object.hasOwn(card.anchors.main, "appearance"), true);
  assert.equal(Object.hasOwn(clean.layout.cards.beta.anchors.main, "appearance"), false);
  assert.equal(Object.hasOwn(clean.layout.cards.gamma, "appearance"), false);

  assert.deepEqual(clean.layout.labels.labelAlpha.appearance, LABEL_APPEARANCE);
  assert.deepEqual(clean.layout.pins.pinAlpha.appearance, PIN_APPEARANCE);
  assert.deepEqual(clean.layout.pins.pinBeta.appearance, UNKNOWN_PIN_APPEARANCE);
  assert.equal(Object.hasOwn(clean.layout.pins.pinFree, "appearance"), false);
  assert.deepEqual(clean.layout.pinLinks.linkPinAlphaBeta.appearance, LINK_APPEARANCE);
  assert.equal(clean.layout.pinLinks.linkPinAlphaBeta.source, "p:pinAlpha");
  assert.equal(clean.layout.pinLinks.linkPinAlphaBeta.target, "p:pinBeta");

  assert.equal(clean.notes.alpha.body, "# alpha\n\nBody for alpha");
  assert.equal(clean.notes.alpha.revision, 5);
  assert.deepEqual(source, before, "normalization never mutates its input");

  assert.equal(definitionRegistry.get("note-material", "ghost-provider:note-material"), null,
    "unavailable provider IDs are absent from the registry");
  assert.equal(definitionRegistry.get("pin", "ghost-provider:pin"), null);

  const twice = normalizeWorkspace(clean);
  assert.deepEqual(twice, clean, "normalization is idempotent");
});

/* ---------------------------------------------------------------------------------------------
 * Private -> private transfer (the clipboard-style build/import path)
 * ------------------------------------------------------------------------------------------- */
test("private transfer pack/import preserves envelopes, body and endpoint geometry both ways", () => {
  const source = richWorkspace();
  const packed = buildPrivateTransfer(source, ["alpha", "beta"], {
    fromUserId: "PreservationUser01",
    toUserId: "PreservationUser02"
  });
  const packedBefore = structuredClone(packed);

  const alphaPayload = packed.notes.find(entry => entry.note.id === "alpha");
  const betaPayload = packed.notes.find(entry => entry.note.id === "beta");
  assert.deepEqual(alphaPayload.note.appearance, NOTE_APPEARANCE);
  assert.deepEqual(betaPayload.note.appearance, UNKNOWN_NOTE_APPEARANCE);
  assert.equal(alphaPayload.note.body, "# alpha\n\nBody for alpha");
  assert.equal(alphaPayload.note.revision, 0);

  assert.deepEqual(alphaPayload.note.links[0].appearance, LINK_APPEARANCE);
  assert.equal(alphaPayload.note.links[0].sourceAnchorId, "minor");
  assert.equal(alphaPayload.note.links[0].targetAnchorId, "main");
  assert.deepEqual(alphaPayload.note.links[0].sourcePoint, { x: 0.25, y: 0.5 });

  assert.equal(alphaPayload.card.x, 40);
  assert.equal(alphaPayload.card.rotation, 4);
  assert.deepEqual(alphaPayload.card.anchors.main.appearance, PIN_APPEARANCE);
  assert.deepEqual(alphaPayload.card.anchors.minor.appearance, UNKNOWN_PIN_APPEARANCE);
  assert.equal(Object.hasOwn(betaPayload.card.anchors.main, "appearance"), false);

  assert.deepEqual(
    Object.values(alphaPayload.labels)[0].appearance, LABEL_APPEARANCE);
  assert.deepEqual(alphaPayload.pins.pinAlpha.appearance, PIN_APPEARANCE);
  assert.deepEqual(betaPayload.pins.pinBeta.appearance, UNKNOWN_PIN_APPEARANCE);
  assert.deepEqual(packed.pinLinks.linkPinAlphaBeta.appearance, LINK_APPEARANCE);

  const destination = workspaceOnTestBoard(emptyWorkspace());
  const imported = importPrivateTransfer(destination, packed, "PreservationUser02");
  const [alphaId, betaId] = imported.imported;
  const alpha = imported.workspace.notes[alphaId];
  const beta = imported.workspace.notes[betaId];

  assert.deepEqual(alpha.appearance, NOTE_APPEARANCE);
  assert.deepEqual(beta.appearance, UNKNOWN_NOTE_APPEARANCE);
  assert.equal(alpha.body, "# alpha\n\nBody for alpha");
  assert.equal(alpha.revision, 0);

  const importedLink = alpha.links[0];
  assert.deepEqual(importedLink.appearance, LINK_APPEARANCE);
  assert.equal(importedLink.sourceAnchorId, "minor");
  assert.equal(importedLink.targetAnchorId, "main");
  assert.deepEqual(importedLink.sourcePoint, { x: 0.25, y: 0.5 });
  assert.deepEqual(importedLink.targetPoint, { x: 0.75, y: 0.5 });
  assert.deepEqual(importedLink.pins, [{ x: 12, y: -4 }]);
  assert.equal(importedLink.targetId, betaId, "note identity remaps, endpoint anchors do not");

  const importedCard = imported.workspace.layout.cards[alphaId];
  assert.deepEqual(importedCard.anchors.main.appearance, PIN_APPEARANCE);
  assert.deepEqual(importedCard.anchors.minor.appearance, UNKNOWN_PIN_APPEARANCE);
  assert.deepEqual(
    [importedCard.anchors.minor.x, importedCard.anchors.minor.y], [0.2, 0.7]);
  assert.equal(importedCard.rotation, 4);
  assert.deepEqual(importedCard.ports, ["left", "top"]);
  assert.deepEqual(importedCard.sizing, { mode: "manual", width: 320, minHeight: 180 });
  assert.equal(importedCard.x, 40);
  assert.equal(importedCard.y, 50);

  const importedLabel = Object.values(imported.workspace.layout.labels)
    .find(label => label.noteId === alphaId);
  assert.deepEqual(importedLabel.appearance, LABEL_APPEARANCE);

  const importedPins = Object.values(imported.workspace.layout.pins);
  const pinAlpha = importedPins.find(pin => pin.noteId === alphaId);
  const pinBeta = importedPins.find(pin => pin.noteId === betaId);
  assert.deepEqual(pinAlpha.appearance, PIN_APPEARANCE);
  assert.deepEqual(pinBeta.appearance, UNKNOWN_PIN_APPEARANCE);
  assert.deepEqual([pinAlpha.x, pinAlpha.y], [0.5, 0.5]);
  assert.deepEqual([pinBeta.x, pinBeta.y], [0.4, 0.3]);

  const importedPinLinks = Object.values(imported.workspace.layout.pinLinks);
  assert.equal(importedPinLinks.length, 1);
  assert.deepEqual(importedPinLinks[0].appearance, LINK_APPEARANCE);

  assert.deepEqual(packed, packedBefore, "packing/importing never mutates the payload");
});

/* ---------------------------------------------------------------------------------------------
 * Shared -> private transfer
 * ------------------------------------------------------------------------------------------- */
test("shared to private transfer preserves envelopes through pack and import", () => {
  const workspace = richWorkspace();
  const pages = sharedPages(workspace);
  const pagesBefore = structuredClone(pages);
  const layoutBefore = structuredClone(workspace.layout);

  const packed = buildSharedTransfer(pages, workspace.layout, ["alpha", "beta"], {
    fromUserId: "PreservationUser01",
    toUserId: "PreservationUser02"
  });
  const alphaPayload = packed.notes.find(entry => entry.note.id === "alpha");
  const betaPayload = packed.notes.find(entry => entry.note.id === "beta");

  assert.deepEqual(alphaPayload.note.appearance, NOTE_APPEARANCE);
  assert.deepEqual(betaPayload.note.appearance, UNKNOWN_NOTE_APPEARANCE);
  assert.deepEqual(alphaPayload.note.links[0].appearance, LINK_APPEARANCE);
  assert.deepEqual(alphaPayload.card.anchors.main.appearance, PIN_APPEARANCE);
  assert.deepEqual(alphaPayload.card.anchors.minor.appearance, UNKNOWN_PIN_APPEARANCE);
  assert.deepEqual(Object.values(alphaPayload.labels)[0].appearance, LABEL_APPEARANCE);
  assert.deepEqual(alphaPayload.pins.pinAlpha.appearance, PIN_APPEARANCE);
  assert.deepEqual(betaPayload.pins.pinBeta.appearance, UNKNOWN_PIN_APPEARANCE);
  assert.deepEqual(packed.pinLinks.linkPinAlphaBeta.appearance, LINK_APPEARANCE);
  assert.equal(alphaPayload.note.body, "# alpha\n\nBody for alpha");

  const imported = importPrivateTransfer(workspaceOnTestBoard(emptyWorkspace()), packed, "PreservationUser02");
  const [alphaId, betaId] = imported.imported;
  assert.deepEqual(imported.workspace.notes[alphaId].appearance, NOTE_APPEARANCE);
  assert.deepEqual(imported.workspace.notes[betaId].appearance, UNKNOWN_NOTE_APPEARANCE);
  assert.deepEqual(imported.workspace.notes[alphaId].links[0].appearance, LINK_APPEARANCE);
  assert.deepEqual(
    imported.workspace.layout.cards[alphaId].anchors.minor.appearance,
    UNKNOWN_PIN_APPEARANCE
  );
  assert.deepEqual(
    Object.values(imported.workspace.layout.labels).find(label => label.noteId === alphaId)
      .appearance,
    LABEL_APPEARANCE
  );

  assert.deepEqual(pages, pagesBefore, "shared source pages are never mutated");
  assert.deepEqual(workspace.layout, layoutBefore, "shared layout is never mutated");
});

/* ---------------------------------------------------------------------------------------------
 * Trash/restore and private -> shared publication
 * ------------------------------------------------------------------------------------------- */
test("trash normalization and restore preserve note, link and anchor envelopes", () => {
  const trashedNote = noteFixture("trashed", {
    appearance: NOTE_APPEARANCE,
    links: [linkFixture("alpha", { appearance: LINK_APPEARANCE })]
  });
  const workspace = richWorkspace();
  workspace.trash = [{
    note: trashedNote,
    card: {
      x: 900,
      y: 100,
      sizing: { mode: "auto", width: null, minHeight: null },
      autoSizeOrigin: { x: 1040, y: 100 },
      rotation: 0,
      ports: ["right"],
      anchors: {
        main: {
          kind: "main", x: 0.5, y: 0, createdBy: "PreservationUser01",
          appearance: PIN_APPEARANCE
        }
      }
    },
    deletedAt: 300,
    undoId: "undo-1"
  }];

  const clean = normalizeWorkspace(workspace);
  assert.deepEqual(clean.trash[0].note.appearance, NOTE_APPEARANCE);
  assert.deepEqual(clean.trash[0].note.links[0].appearance, LINK_APPEARANCE);
  assert.deepEqual(clean.trash[0].card.anchors.main.appearance, PIN_APPEARANCE);
  assert.equal(clean.trash[0].note.body, "# trashed\n\nBody for trashed");
  assert.equal(clean.trash[0].note.revision, 5);

  const restored = structuredClone(clean);
  const entry = restored.trash[0];
  restored.notes[entry.note.id] = entry.note;
  restored.layout.cards[entry.note.id] = entry.card;
  restored.trash = [];
  const afterRestore = normalizeWorkspace(restored);

  assert.deepEqual(afterRestore.notes.trashed.appearance, NOTE_APPEARANCE);
  assert.deepEqual(afterRestore.notes.trashed.links[0].appearance, LINK_APPEARANCE);
  assert.deepEqual(afterRestore.layout.cards.trashed.anchors.main.appearance, PIN_APPEARANCE);
  assert.deepEqual(
    [afterRestore.layout.cards.trashed.x, afterRestore.layout.cards.trashed.y], [900, 100]);
});

test("private to shared publication input keeps envelopes through build and import", () => {
  const workspace = richWorkspace();
  const packed = buildPrivateTransfer(workspace, ["alpha", "beta"], {
    fromUserId: "PreservationUser01",
    toUserId: "PreservationUser01",
    allowSelf: true
  });
  assert.deepEqual(packed.notes[0].note.appearance, NOTE_APPEARANCE);
  assert.deepEqual(packed.notes[0].note.links[0].appearance, LINK_APPEARANCE);
  assert.deepEqual(packed.notes[0].card.anchors.main.appearance, PIN_APPEARANCE);

  // The shared publication path imports into a shared-shaped workspace before the socket
  // copies note/layout fields onto documents. Verify that intermediate result.
  const sharedWorkspace = {
    notes: {},
    layout: { cards: {}, labels: {}, pins: {}, pinLinks: {}, subBoards: TEST_SUB_BOARDS, viewport: null },
    trash: [],
    history: {}
  };
  const imported = importPrivateTransfer(sharedWorkspace, packed, "PreservationUser01");
  const [alphaId, betaId] = imported.imported;
  assert.deepEqual(imported.workspace.notes[alphaId].appearance, NOTE_APPEARANCE);
  assert.deepEqual(imported.workspace.notes[betaId].appearance, UNKNOWN_NOTE_APPEARANCE);
  assert.deepEqual(imported.workspace.notes[alphaId].links[0].appearance, LINK_APPEARANCE);
  assert.deepEqual(
    imported.workspace.layout.cards[alphaId].anchors.main.appearance, PIN_APPEARANCE);
  assert.deepEqual(
    imported.workspace.layout.cards[alphaId].anchors.minor.appearance, UNKNOWN_PIN_APPEARANCE);
});

/* ---------------------------------------------------------------------------------------------
 * Optional validated creation support
 * ------------------------------------------------------------------------------------------- */
test("makeNote accepts a validated envelope, preserves unknown versions and keeps defaults absent", () => {
  const created = makeNoteOnTestBoard(privateStore, { body: "New note", appearance: NOTE_APPEARANCE });
  assert.deepEqual(created.note.appearance, NOTE_APPEARANCE);
  assert.equal(Object.hasOwn(created.card, "appearance"), false);

  const plain = makeNoteOnTestBoard(privateStore, { body: "No appearance requested" });
  assert.equal(Object.hasOwn(plain.note, "appearance"), false,
    "default creation payload is unchanged");

  const unknown = makeNoteOnTestBoard(privateStore, { body: "Future", appearance: UNKNOWN_NOTE_APPEARANCE });
  assert.deepEqual(unknown.note.appearance, UNKNOWN_NOTE_APPEARANCE,
    "unknown versions are copy-preserved rather than rejected or rewritten");

  assert.throws(
    () => makeNoteOnTestBoard(privateStore, {
      body: "Wrong category",
      appearance: {
        version: 1,
        revision: 0,
        values: { link: LINK_APPEARANCE.values.link },
        lastWrite: null
      }
    }),
    /not allowed/,
    "a known envelope version is validated against the note target categories"
  );
});

test("pin-link normalization and board-pin moves keep appearance envelopes", async () => {
  const { normalizePinLink } = await import("../scripts/board-pins.mjs");
  const envelope = { version: 1, revision: 3, values: { pin: { definitionId: "ext:p" } }, lastWrite: null };
  const normalized = normalizePinLink({ source: "p:a", target: "p:b", appearance: envelope }, { color: "link1" });
  assert.deepEqual(normalized.appearance, envelope);
  assert.notEqual(normalized.appearance, envelope, "the envelope is copied");
});
