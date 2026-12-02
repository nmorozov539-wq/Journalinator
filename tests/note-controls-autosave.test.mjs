/**
 * Stage 5a Save as preset seam.
 *
 * The selected-note column passes only the note id and label; JournalApp reads the canonical
 * STORED note appearance, derives creation provenance and registers a personal preset with
 * persist:true. Resolved fallback colours or geometry are never part of the payload.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of ["document", "window", "Node", "HTMLElement", "Event"]) {
  if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);

const { installFoundry, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("PresetGM0000000001", { isGM: true, name: "GM" });
installFoundry({ user: gm, users: [gm] });
foundry.applications = { api: { ApplicationV2: class {}, DialogV2: {} } };

const { persistNoteAppearancePreset } = await import("../scripts/app/journal-app.mjs");

const TARGET = { kind: "note", board: "shared", noteId: "note-1" };
const STORED = Object.freeze({
  rendererId: "journalinator:auto",
  autoRenderers: ["journalinator:document"],
  material: {
    definitionId: "journalinator:paper-amber",
    color: { type: "literal", value: "#ead9b4" },
    ink: { type: "literal", value: "#3c2b19" },
    font: "default"
  }
});

function facade({ stored = STORED } = {}) {
  const registrations = [];
  const api = {
    settings: {
      read(target) {
        assert.deepEqual(target, TARGET);
        return { stored: stored === null ? null : { note: stored }, revision: 4 };
      }
    },
    presets: {
      async register(preset, options) {
        registrations.push({ preset, options });
        return preset;
      }
    }
  };
  return { api, registrations };
}

test("Save as preset persists only the stored note appearance under the personal namespace", async () => {
  const { api, registrations } = facade();
  const result = await persistNoteAppearancePreset({
    appearance: api,
    target: TARGET,
    note: { system: { creationTypeId: "document", body: "# Do not copy this" } },
    label: "  Tavern look  ",
    userId: "PresetGM0000000001",
    localId: "note-tavern"
  });
  assert.equal(result.ok, true);
  assert.equal(registrations.length, 1);
  const { preset, options } = registrations[0];
  assert.deepEqual(options, { persist: true }, "the preset is persisted, not session-only");
  assert.equal(preset.version, 1);
  assert.equal(preset.id, "user-presetgm0000000001:note-tavern");
  assert.equal(preset.label, "Tavern look");
  assert.deepEqual(preset.values, { note: STORED },
    "stored appearance is copied verbatim; no resolved fallback or body is included");
  assert.equal(Object.hasOwn(preset.values.note, "body"), false);
  assert.equal(Object.hasOwn(preset.values.note, "geometry"), false);
  assert.equal(preset.creationTypeId, "document");
  assert.deepEqual(preset.unset, []);
});

test("include content copies only the note text into the creation preset", async () => {
  const { api, registrations } = facade();
  const result = await persistNoteAppearancePreset({
    appearance: api,
    target: TARGET,
    note: { system: { creationTypeId: "document", body: "# Session notes" } },
    label: "Session notes",
    userId: "PresetGM0000000001",
    localId: "session-notes",
    includeContent: true
  });
  assert.equal(result.ok, true);
  assert.equal(registrations[0].preset.content, "# Session notes");
  assert.equal(Object.hasOwn(registrations[0].preset.values.note, "body"), false);
});

test("creation provenance falls back to the built-in template and then Blank", async () => {
  const fromTemplate = facade();
  await persistNoteAppearancePreset({
    appearance: fromTemplate.api,
    target: TARGET,
    note: { system: { template: { id: "profile" } } },
    label: "Profile preset",
    userId: gm.id,
    localId: "profile"
  });
  assert.equal(fromTemplate.registrations[0].preset.creationTypeId, "profile");

  const blank = facade();
  await persistNoteAppearancePreset({
    appearance: blank.api,
    target: TARGET,
    note: { system: {} },
    label: "Blank preset",
    userId: gm.id,
    localId: "blank"
  });
  assert.equal(blank.registrations[0].preset.creationTypeId, "blank");
});

test("no stored note appearance fails without inventing a resolved preset", async () => {
  const { api, registrations } = facade({ stored: null });
  const result = await persistNoteAppearancePreset({
    appearance: api,
    target: TARGET,
    note: { system: {} },
    label: "Nothing to save",
    userId: gm.id,
    localId: "empty"
  });
  assert.equal(result.ok, false);
  assert.equal(registrations.length, 0);
});

test("duplicate names are allowed and the caller supplies unique local ids", async () => {
  const { api, registrations } = facade();
  for (const localId of ["note-first", "note-second"]) {
    const result = await persistNoteAppearancePreset({
      appearance: api,
      target: TARGET,
      note: { system: {} },
      label: "Same name",
      userId: gm.id,
      localId
    });
    assert.equal(result.ok, true);
  }
  assert.equal(registrations.length, 2);
  assert.equal(registrations[0].preset.label, registrations[1].preset.label);
  assert.notEqual(registrations[0].preset.id, registrations[1].preset.id);
});
