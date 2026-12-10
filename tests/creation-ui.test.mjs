import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of ["document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent", "MouseEvent"]) {
  globalThis[key] = dom.window[key];
}

const {
  CREATION_CHOICES, buildCreationPayload, buildCreationPayloadFromEntry, createNoteFromMenu,
  createNoteFromEntry, openCreationMenu, openCreationPicker, getCreationChoice,
  creationSeedForEntry
} = await import("../scripts/app/creation-menu.mjs");
const { createNoteFromTemplate, DOCUMENT_SEED, PROFILE_SEED } =
  await import("../scripts/templates.mjs");
const { NOTE_DEFAULTS } = await import("../scripts/appearance/defaults.mjs");

const t = (key, data) => {
  const strings = {
    "JN.Creation.MenuTitle": "Create note",
    "JN.Template.Blank": "Blank",
    "JN.Template.BlankHint": "Start with an empty scrap",
    "JN.Template.Document": "Document",
    "JN.Template.DocumentHint": "Start with a title",
    "JN.Template.Profile": "Profile",
    "JN.Template.ProfileHint": "Start with a title and portrait"
  };
  const value = strings[key] ?? key;
  return data ? value.replace(/\{(\w+)\}/g, (_, name) => String(data[name] ?? "")) : value;
};

test("the three templates carry the exact initial body, layout, skin and focus", () => {
  assert.deepEqual(CREATION_CHOICES.map(choice => choice.id), ["blank", "document", "profile"]);
  const blank = getCreationChoice("blank");
  assert.equal(blank.body, "");
  assert.equal(blank.layout, "plain");
  assert.equal(blank.skin.paper, "amber");
  assert.equal(blank.focus, "body-start");
  assert.equal(blank.template, null, "Blank has no legacy-note placeholder metadata");

  const document = getCreationChoice("document");
  assert.equal(document.body, DOCUMENT_SEED);
  assert.equal(document.body, "# Your cool title");
  assert.equal(document.layout, "plain");
  assert.equal(document.skin.paper, "cream");
  assert.equal(document.focus, "after-title-marker");
  assert.deepEqual(document.template, {
    id: "document", slots: { title: true, image: false, annotation: false }
  });

  const profile = getCreationChoice("profile");
  assert.equal(profile.body, PROFILE_SEED);
  assert.equal(profile.body, "# Your cool title\n\n![](image-link-here)\n\n## Your cool annotation");
  assert.equal(profile.layout, "profile");
  assert.equal(profile.skin.paper, "parchment");
  assert.equal(profile.focus, "after-title-marker");
  assert.equal(profile.skin.font, "serif");
  assert.deepEqual(profile.template, {
    id: "profile", slots: { title: true, image: true, annotation: true }
  });
});

test("Enter activates the first choice and Escape closes without creating", () => {
  const chosen = [];
  const first = openCreationMenu({ clientX: 20, clientY: 30, onChoose: id => chosen.push(id), t });
  const items = [...first.element.querySelectorAll(".jn-creation-choice")];
  assert.equal(items.length, 3);
  assert.equal(document.activeElement, items[0], "first choice is focused");
  items[0].dispatchEvent(new KeyboardEvent("keydown", {
    key: "Enter", bubbles: true, cancelable: true
  }));
  assert.deepEqual(chosen, ["blank"]);
  assert.equal(first.element.isConnected, false);

  const second = openCreationMenu({ clientX: 20, clientY: 30, onChoose: id => chosen.push(id), t });
  second.element.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Escape", bubbles: true, cancelable: true
  }));
  assert.equal(second.element.isConnected, false);
  assert.deepEqual(chosen, ["blank"], "Escape creates nothing");
});

test("clicking a menu choice reports that template", () => {
  const chosen = [];
  const menu = openCreationMenu({ clientX: 10, clientY: 10, onChoose: id => chosen.push(id), t });
  menu.element.querySelector('[data-template="document"]').click();
  assert.deepEqual(chosen, ["document"]);
  assert.equal(menu.element.isConnected, false);
});

test("creation payload is one createNote message (Blank requests no creation-time lease)", () => {
  for (const id of ["blank", "document", "profile"]) {
    const choice = getCreationChoice(id);
    const payload = buildCreationPayload(id, { x: 12, y: 34, clientSessionId: "tab-1" });
    assert.equal(payload.type, "createNote");
    assert.equal(payload.body, choice.body);
    assert.equal(payload.layout, choice.layout);
    assert.deepEqual(payload.skin, choice.skin);
    assert.deepEqual(payload.template, choice.template);
    assert.equal(payload.x, 12);
    assert.equal(payload.y, 34);
    assert.equal(payload.requestEdit, id !== "blank",
      "the editor itself opens Blank after creation; only the create message skips a lease");
    assert.equal(payload.clientSessionId, "tab-1");
    assert.equal("title" in payload, false, "no separate name is sent");
  }
});

test("a successful reply mounts the returned note and keeps the template focus", async () => {
  const requests = [];
  const created = [];
  const result = await createNoteFromMenu({
    templateId: "profile",
    x: 40,
    y: 50,
    clientSessionId: "tab-9",
    requestEditReply: async message => {
      requests.push(message);
      return {
        type: "noteCreated",
        noteId: "Note000000000009",
        revision: 0,
        body: PROFILE_SEED,
        layout: "profile",
        skin: { paper: "parchment", font: "serif", torn: false, backgroundImage: null, tiltSeed: 1 }
      };
    },
    onCreated: value => created.push(value)
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].type, "createNote");
  assert.equal(requests[0].requestEdit, true);
  assert.equal(requests[0].clientSessionId, "tab-9");
  assert.equal(result.ok, true);
  assert.equal(result.focus, "after-title-marker");
  assert.equal(created.length, 1);
  assert.equal(created[0].note.noteId, "Note000000000009");
});

test("a rejected creation leaves no card and never reports success", async () => {
  document.body.innerHTML = "";
  const created = [];
  const result = await createNoteFromMenu({
    templateId: "blank",
    x: 1,
    y: 2,
    clientSessionId: "tab-fail",
    requestEditReply: async () => ({ type: "noteCreateRejected", reason: "invalid" }),
    onCreated: value => created.push(value)
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "invalid");
  assert.equal(created.length, 0);
  assert.equal(document.querySelector(".jn-card"), null);
});

test("duplicate titles are allowed and produce identical heading source", () => {
  const first = createNoteFromTemplate("document", { title: "Same Title" });
  const second = createNoteFromTemplate("document", { title: "Same Title" });
  assert.equal(first.body, "# Same Title");
  assert.equal(second.body, first.body);
  assert.equal(first.layout, "plain");
});

test("creation payload carries only a normalized optional creationTypeId", () => {
  const payload = buildCreationPayload("document", { creationTypeId: "custom-doc" });
  assert.equal(payload.creationTypeId, "custom-doc");
  assert.equal(Object.hasOwn(payload, "appearance"), false,
    "provenance is note metadata, never an appearance envelope");

  for (const creationTypeId of [undefined, null, "", "Bad ID", "bad/id", "../bad"]) {
    const absent = buildCreationPayload("document", { creationTypeId });
    assert.equal(Object.hasOwn(absent, "creationTypeId"), false, String(creationTypeId));
  }
});

test("creation menu passes provenance to the request and echoes it on the result", async () => {
  const requests = [];
  const echoed = await createNoteFromMenu({
    templateId: "document",
    creationTypeId: "custom-doc",
    requestEditReply: async message => {
      requests.push(message);
      return {
        type: "noteCreated",
        noteId: "Note000000000010",
        revision: 0,
        body: message.body,
        layout: message.layout
      };
    }
  });
  assert.equal(requests[0].creationTypeId, "custom-doc");
  assert.equal(echoed.ok, true);
  assert.equal(echoed.note.creationTypeId, "custom-doc",
    "a reply without provenance echoes the validated request id");

  const replied = await createNoteFromMenu({
    templateId: "document",
    creationTypeId: "custom-doc",
    requestEditReply: async message => ({
      type: "noteCreated",
      noteId: "Note000000000011",
      revision: 0,
      body: message.body,
      layout: message.layout,
      creationTypeId: "profile"
    })
  });
  assert.equal(replied.note.creationTypeId, "profile",
    "validated reply provenance wins over the request echo");

  const invalidRequest = [];
  const invalid = await createNoteFromMenu({
    templateId: "blank",
    creationTypeId: "Bad ID",
    requestEditReply: async message => {
      invalidRequest.push(message);
      return { type: "noteCreated", noteId: "Note000000000012", revision: 0 };
    }
  });
  assert.equal(Object.hasOwn(invalidRequest[0], "creationTypeId"), false);
  assert.equal(Object.hasOwn(invalid.note, "creationTypeId"), false);
});

const customEntry = Object.freeze({
  id: "provider-doc",
  label: "Provider document",
  description: "Provider seed",
  rendererId: "journalinator:document",
  seed: { body: "# Provider\n\nSeeded", layout: "plain", template: null },
  preview: { variant: "custom", heading: true, lines: 3, image: false }
});

function noteEnvelope(font = "serif") {
  return {
    version: 1,
    revision: 0,
    lastWrite: null,
    values: {
      note: {
        ...structuredClone(NOTE_DEFAULTS),
        material: { ...structuredClone(NOTE_DEFAULTS.material), font }
      }
    }
  };
}

test("registered entries build one createNote payload with their seed and one appearance copy", () => {
  const payload = buildCreationPayloadFromEntry(customEntry, {
    x: 7,
    y: 9,
    clientSessionId: "tab-7",
    appearance: noteEnvelope(),
    creationTypeId: "provider-doc"
  });
  assert.equal(payload.type, "createNote");
  assert.equal(payload.body, "# Provider\n\nSeeded");
  assert.equal(payload.layout, "plain");
  assert.equal(payload.template, null);
  assert.equal(payload.requestEdit, true);
  assert.equal(payload.creationTypeId, "provider-doc", "provenance stays outside appearance");
  assert.equal(payload.appearance.values.note.material.font, "serif");
  assert.equal(payload.appearance.revision, 0);
  assert.equal(Object.hasOwn(payload.appearance, "creationTypeId"), false);

  const builtin = creationSeedForEntry({ id: "document", seed: { body: "ignored" } });
  assert.equal(builtin.body, DOCUMENT_SEED, "built-in seed behavior is byte-for-byte");
  assert.deepEqual(builtin.template, {
    id: "document", slots: { title: true, image: false, annotation: false }
  });
  assert.equal(builtin.skin.paper, "cream");
});

test("a creation preset may replace the seed with saved note text", () => {
  const payload = buildCreationPayloadFromEntry(customEntry, {
    bodyOverride: "# Saved content",
    creationTypeId: "provider-doc"
  });
  assert.equal(payload.body, "# Saved content");
  assert.equal(payload.creationTypeId, "provider-doc");
});

test("createNoteFromEntry sends one atomic message and never adds a post-create write", async () => {
  const requests = [];
  const result = await createNoteFromEntry({
    entry: customEntry,
    x: 3,
    y: 4,
    appearance: noteEnvelope(),
    requestEditReply: async message => {
      requests.push(message);
      return {
        type: "noteCreated",
        noteId: "Note000000000099",
        revision: 0,
        body: message.body,
        layout: message.layout,
        appearance: message.appearance
      };
    }
  });
  assert.equal(requests.length, 1, "creation and its appearance are one request");
  assert.equal(requests[0].requestEdit, true, "the existing create-time lease request is unchanged");
  assert.equal(result.ok, true);
  assert.equal(result.note.revision, 0);
  assert.equal(result.note.appearance.values.note.material.font, "serif");
  assert.equal(result.note.creationTypeId, "provider-doc");
});

test("openCreationPicker renders safe structural previews and grouped presets", () => {
  const preset = {
    id: "user-test:blue", label: "Blue Document", creationTypeId: "document",
    values: { note: structuredClone(NOTE_DEFAULTS) }
  };
  const entries = [
    { id: "blank", label: "Blank", description: "", preview: { variant: "blank", heading: false, lines: 0, image: false } },
    { id: "document", label: "Document", description: "", preview: { variant: "document", heading: true, lines: 4, image: false } }
  ];
  const picked = [];
  const menu = openCreationPicker({
    entries,
    presets: [preset],
    selection: { type: "entry", id: "blank" },
    onSelect: selection => picked.push(selection),
    t: (key, data) => data ? `${key}:${data.name}` : key
  });
  assert.equal(menu.element.querySelector(".jn-preview-row[aria-checked='true']")?.dataset.creationEntry, "blank");
  assert.equal(menu.element.querySelectorAll('[role="menuitemradio"]').length, 3);
  assert.ok(menu.element.querySelector('[data-creation-preset="user-test:blue"] .jn-preset-chip-swatch'));
  assert.equal(menu.element.textContent.includes("<script"), false);

  menu.rows.find(row => row.dataset.creationEntry === "document").click();
  assert.deepEqual(picked.map(item => item.id), ["document"]);
  assert.equal(menu.element.isConnected, false);
});

test("the creation picker supports roving arrows, Escape focus restore and outside click", () => {
  document.body.innerHTML = "";
  const anchor = document.createElement("button");
  anchor.textContent = "chevron";
  document.body.append(anchor);
  const entries = [
    { id: "blank", label: "Blank", preview: { variant: "blank", heading: false, lines: 0, image: false } },
    { id: "document", label: "Document", preview: { variant: "document", heading: true, lines: 2, image: false } }
  ];
  const menu = openCreationPicker({
    anchor,
    entries,
    selection: { type: "entry", id: "blank" },
    t: key => key
  });
  const [first, second] = menu.rows;
  assert.equal(document.activeElement, first, "the selected row receives focus");
  first.dispatchEvent(new KeyboardEvent("keydown", {
    key: "ArrowDown", bubbles: true, cancelable: true
  }));
  assert.equal(document.activeElement, second, "arrow keys rove through rows");
  menu.element.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Escape", bubbles: true, cancelable: true
  }));
  assert.equal(menu.element.isConnected, false);
  assert.equal(document.activeElement, anchor, "Escape restores focus to the trigger");

  const outsideMenu = openCreationPicker({
    anchor,
    entries,
    selection: { type: "entry", id: "blank" },
    t: key => key
  });
  document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  assert.equal(outsideMenu.element.isConnected, false, "outside click closes the picker");
});

test("the Profile preview uses the real wide image band and always-visible default star", () => {
  const entries = [
    { id: "blank", label: "Blank", description: "Empty", preview: { variant: "blank" } },
    { id: "document", label: "Document", description: "Title", seed: { layout: "plain" }, preview: { variant: "document" } },
    { id: "profile", label: "Profile", description: "Title and portrait", seed: { layout: "profile" }, preview: { variant: "profile" } }
  ];
  const menu = openCreationPicker({
    entries,
    selection: { type: "entry", id: "blank" },
    showDefaultToggle: true,
    defaultEnabled: true,
    t: key => key
  });
  try {
    const profile = menu.element.querySelector('[data-creation-entry="profile"]');
    assert.ok(profile.querySelector(".jn-note-preview-image"),
      "the preview shows Profile's wide image band under the title");
    assert.ok(profile.querySelector(".jn-note-preview-title"));
    const preview = profile.querySelector(".jn-note-preview");
    assert.match(preview.style.getPropertyValue("--jn-preview-paper"), /--jn-sc-paper-/,
      "paper comes from the skin token, not a schematic colour");
    assert.match(preview.style.getPropertyValue("--jn-preview-font"), /--jn-sc-font-/);
    assert.ok(preview.style.getPropertyValue("--jn-preview-ratio"));
    for (const star of menu.element.querySelectorAll(".jn-default-star")) {
      assert.equal(star.hidden, false, "default stars are visible on every tile");
      assert.notEqual(star.style.visibility, "hidden");
    }
  } finally {
    menu.close({ restoreFocus: false });
  }
});
