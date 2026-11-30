/**
 * Stage 2a: the joined New note / Pin split tools, viewer creation selection,
 * selection-mode shell and private picker reachability.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter", "getSelection"
]) {
  if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("SplitGM00000000001", { isGM: true, name: "GM" });
const player = makeUser("SplitPlayer0000001", { name: "Player" });
const env = installFoundry({ user: gm, users: [gm, player] });
await makeContainers(env);
foundry.utils.cleanHTML = html => html;
foundry.applications = {
  api: {
    ApplicationV2: class {
      constructor() { this.element = null; }
      render() { return this; }
      close() { this.closed = true; return this; }
    },
    DialogV2: {
      confirm: async () => true,
      prompt: async () => null,
      wait: async () => null
    }
  },
  apps: { FilePicker: class { render() {} } }
};

const socket = await import("../scripts/socket.mjs");
const { startAppearanceRuntime, disposeAppearanceRuntime } = await import("../scripts/appearance/runtime.mjs");
socket.registerSocket();
const {
  default: JournalApp, registerCreationEntry, unregisterCreationEntry, listCreationEntries
} = await import("../scripts/app/journal-app.mjs");
const { createNoteFromEntry } = await import("../scripts/app/creation-menu.mjs");
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");
const { NOTE_DEFAULTS } = await import("../scripts/appearance/defaults.mjs");
const { DOCUMENT_SEED } = await import("../scripts/templates.mjs");

test.afterEach(() => {
  disposeAppearanceRuntime();
  document.body.replaceChildren();
});

async function mountApp() {
  const app = new JournalApp();
  const host = document.createElement("div");
  document.body.append(host);
  app.element = host;
  app._onFirstRender();
  const redraw = async () => {
    app._replaceHTML(await app._renderHTML(await app._prepareContext()), host);
    app._onRender();
  };
  app.render = redraw;
  await redraw();
  return { app, host, redraw };
}

async function waitFor(check, timeout = 5000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return false;
}

function preset(values = {}) {
  return {
    version: 1,
    id: `user-${gm.id.toLowerCase()}:note-blue`,
    label: "Blue Document",
    creationTypeId: "document",
    values: {
      note: {
        ...structuredClone(NOTE_DEFAULTS),
        ...values,
        material: {
          ...structuredClone(NOTE_DEFAULTS.material),
          font: "serif",
          ...(values.material ?? {})
        }
      }
    }
  };
}

async function openPicker(host, selector = ".journalinator-new-menu") {
  host.querySelector(selector).click();
  return document.querySelector(".jn-creation-picker");
}

test("split main creates the chosen entry directly and chevron only changes the default", async () => {
  const api = await startAppearanceRuntime();
  await api.presets.register(preset(), { persist: true });
  const { app, host } = await mountApp();
  try {
    const split = host.querySelector(".jn-note-split");
    assert.ok(split);
    assert.equal(split.querySelector(".journalinator-new-defaults"), null);
    assert.equal(host.querySelector(".journalinator-new-defaults"), null,
      "no separate default-appearance toolbar button");
    const main = split.querySelector(".journalinator-new");
    const more = split.querySelector(".journalinator-new-menu");
    assert.ok(main.classList.contains("jn-split-main"));
    assert.ok(more.classList.contains("jn-split-more"));
    assert.equal(more.getAttribute("aria-haspopup"), "menu");
    assert.match(main.getAttribute("aria-label"), /Create Blank note/);

    const before = notesStore.getAllNotes().length;
    main.click();
    assert.equal(await waitFor(() => notesStore.getAllNotes().length === before + 1), true);
    assert.equal(document.querySelector(".jn-creation-picker"), null,
      "the main action never opens the picker");
    assert.equal(notesStore.getAllNotes().at(-1).system.body, "");

    const menu = await openPicker(host);
    assert.ok(menu);
    assert.equal(host.querySelector(".journalinator-new-menu").getAttribute("aria-expanded"), "true");
    assert.match(menu.textContent, /Registered types/);
    assert.match(menu.textContent, /My appearance presets/);
    assert.deepEqual(
      [...menu.querySelectorAll("[data-creation-entry]")].map(row => row.dataset.creationEntry),
      ["blank", "document", "profile"]
    );
    const presetRow = menu.querySelector(`[data-creation-preset="user-${gm.id.toLowerCase()}:note-blue"]`);
    assert.ok(presetRow, "a personal note preset is grouped under its creation type");
    assert.equal(presetRow.dataset.creationType, "document");
    assert.ok(presetRow.querySelector(".jn-type-scheme"), "each row has an owned structural preview");
    assert.equal(menu.querySelector('[data-creation-entry="blank"]').getAttribute("aria-checked"), "true");

    const count = notesStore.getAllNotes().length;
    menu.querySelector('[data-creation-entry="document"]').click();
    assert.equal(document.querySelector(".jn-creation-picker"), null);
    assert.equal(notesStore.getAllNotes().length, count, "choosing a row does not create a note");
    assert.match(host.querySelector(".journalinator-new").getAttribute("aria-label"), /Create Document note/);

    host.querySelector(".journalinator-new").click();
    assert.equal(await waitFor(() => notesStore.getAllNotes().length === count + 1), true);
    let created = notesStore.getAllNotes().at(-1);
    assert.equal(created.system.body, DOCUMENT_SEED);
    assert.equal(created.system.creationTypeId, "document");
    assert.equal(created.system.revision, 0);

    const presetMenu = await openPicker(host);
    presetMenu.querySelector(`[data-creation-preset="user-${gm.id.toLowerCase()}:note-blue"]`).click();
    assert.match(host.querySelector(".journalinator-new").getAttribute("aria-label"), /Create Blue Document note/);
    const presetCount = notesStore.getAllNotes().length;
    host.querySelector(".journalinator-new").click();
    assert.equal(await waitFor(() => notesStore.getAllNotes().length === presetCount + 1), true);
    created = notesStore.getAllNotes().at(-1);
    assert.equal(created.system.body, DOCUMENT_SEED, "the preset never overwrites the seed content");
    assert.deepEqual(created.system.template, {
      id: "document", slots: { title: true, image: false, annotation: false }
    });
    assert.equal(created.system.appearance.values.note.material.font, "serif",
      "preset appearance is copied once into revision-zero creation");
    assert.equal(created.system.appearance.revision, 0);
    assert.equal(Object.hasOwn(created.system.appearance, "creationTypeId"), false);
    assert.equal(created.system.creationTypeId, "document");
  } finally {
    app._onClose();
  }
});

test("the chosen entry survives rerenders and shared/private switches", async () => {
  const api = await startAppearanceRuntime();
  await api.presets.register(preset(), { persist: true });
  const page = await privateStore.createFor(gm);
  const { app, host, redraw } = await mountApp();
  try {
    let menu = await openPicker(host);
    menu.querySelector('[data-creation-entry="document"]').click();
    assert.match(host.querySelector(".journalinator-new").getAttribute("aria-label"), /Document/);

    await redraw();
    assert.match(host.querySelector(".journalinator-new").getAttribute("aria-label"), /Document/,
      "selection survives an app rerender");

    const count = notesStore.getAllNotes().length;
    host.querySelector('.jn-view-option[data-view="private"]').click();
    assert.equal(await waitFor(() => host.querySelector(".journalinator-private-new")), true);
    assert.match(host.querySelector(".journalinator-private-new").getAttribute("aria-label"), /Document/,
      "selection survives the shared/private switch");
    assert.equal(notesStore.getAllNotes().length, count, "switching views never creates a note");

    menu = await openPicker(host, ".journalinator-private-new-menu");
    assert.ok(menu);
    assert.equal(menu.querySelector('[data-creation-entry="document"]').getAttribute("aria-checked"), "true");
    const privateSplit = host.querySelector(".jn-pin-split");
    assert.ok(privateSplit.querySelector(".journalinator-private-pin-defaults"));
    assert.equal(privateSplit.querySelector(".journalinator-pin-defaults"), null,
      "the private chevron opens the private canvas popover");
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));

    host.querySelector('.jn-view-option[data-view="shared"]').click();
    assert.equal(await waitFor(() => host.querySelector(".journalinator-new")), true);
    assert.match(host.querySelector(".journalinator-new").getAttribute("aria-label"), /Document/);
    assert.equal(page.id, privateStore.findActive(gm.id).id);
  } finally {
    app._onClose();
  }
});

test("a missing selected provider is shown as unavailable and blocks creation", async () => {
  await startAppearanceRuntime();
  const entry = {
    id: "provider-note",
    label: "Provider note",
    description: "Seeded by a provider",
    rendererId: "journalinator:document",
    seed: { body: "# Provider\n\nBody", layout: "plain", template: null },
    preview: { variant: "custom", heading: true, lines: 2, image: false }
  };
  registerCreationEntry(entry);
  const { app, host } = await mountApp();
  try {
    assert.deepEqual(listCreationEntries().map(item => item.id),
      ["blank", "document", "profile", "provider-note"]);
    let menu = await openPicker(host);
    menu.querySelector('[data-creation-entry="provider-note"]').click();
    assert.match(host.querySelector(".journalinator-new").getAttribute("aria-label"), /Provider note/);

    assert.equal(unregisterCreationEntry("provider-note"), true);
    const before = notesStore.getAllNotes().length;
    env.notifications.length = 0;
    host.querySelector(".journalinator-new").click();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(notesStore.getAllNotes().length, before,
      "a vanished provider never silently creates another type");
    assert.equal(env.notifications.at(-1)?.[0], "warn");
    assert.match(env.notifications.at(-1)?.[1] ?? "", /no longer available/);

    menu = await openPicker(host);
    const unavailable = menu.querySelector(".jn-preview-row.is-unavailable");
    assert.ok(unavailable, "the picker keeps an unavailable selected row");
    assert.equal(unavailable.getAttribute("aria-checked"), "true");
    assert.match(unavailable.textContent, /Provider note/);
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  } finally {
    app._onClose();
  }
});

test("Pin uses the joined split geometry and has no separate default appearance button", async () => {
  await startAppearanceRuntime();
  const { app, host } = await mountApp();
  try {
    const split = host.querySelector(".jn-pin-split");
    assert.ok(split);
    assert.ok(split.querySelector(".journalinator-add-pin"));
    const defaults = split.querySelector(".journalinator-pin-defaults");
    assert.ok(defaults, "the chevron is the only Pin appearance entry");
    assert.equal(host.querySelectorAll(".journalinator-pin-defaults").length, 1);

    defaults.open = true;
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(host.querySelector(".jn-pin-context-label")?.textContent, "For new pins");
    defaults.open = false;
    await new Promise(resolve => setTimeout(resolve, 10));
  } finally {
    app._onClose();
  }
});

test("selection mode is an accessible shell whose state survives rerenders and view switches", async () => {
  await startAppearanceRuntime();
  await privateStore.createFor(gm);
  const { app, host, redraw } = await mountApp();
  try {
    let details = host.querySelector(".journalinator-selection-mode");
    assert.ok(details);
    const all = details.querySelector('[data-selection-mode="all"]');
    const pins = details.querySelector('[data-selection-mode="pins"]');
    const exclude = details.querySelector("[data-selection-exclude-main]");
    assert.equal(all.checked, true);
    assert.equal(pins.checked, false);
    assert.equal(exclude.closest("label").hidden, true);

    pins.checked = true;
    pins.dispatchEvent(new Event("change", { bubbles: true }));
    assert.equal(details.classList.contains("on"), true);
    assert.equal(exclude.closest("label").hidden, false);
    exclude.checked = true;
    exclude.dispatchEvent(new Event("change", { bubbles: true }));

    await redraw();
    details = host.querySelector(".journalinator-selection-mode");
    assert.equal(details.querySelector('[data-selection-mode="pins"]').checked, true);
    assert.equal(details.querySelector("[data-selection-exclude-main]").checked, true);
    assert.equal(details.querySelector("[data-selection-exclude-main]").closest("label").hidden, false);

    host.querySelector('.jn-view-option[data-view="private"]').click();
    assert.equal(await waitFor(() => host.querySelector(".journalinator-selection-mode")), true);
    details = host.querySelector(".journalinator-selection-mode");
    assert.equal(details.querySelector('[data-selection-mode="pins"]').checked, true,
      "selection mode survives a view switch");
    assert.equal(details.querySelector("[data-selection-exclude-main]").checked, true);
  } finally {
    app._onClose();
  }
});

test("createNoteFromEntry keeps the create-time lease and one appearance copy", async () => {
  const requests = [];
  const result = await createNoteFromEntry({
    entry: {
      id: "provider-payload",
      label: "Provider payload",
      rendererId: "journalinator:document",
      seed: { body: "# Payload", layout: "plain", template: null }
    },
    appearance: {
      version: 1,
      revision: 0,
      lastWrite: null,
      values: {
        note: {
          ...structuredClone(NOTE_DEFAULTS),
          material: { ...structuredClone(NOTE_DEFAULTS.material), font: "serif" }
        }
      }
    },
    requestEditReply: async message => {
      requests.push(message);
      return {
        type: "noteCreated", noteId: "Note000000000123", revision: 0,
        body: message.body, layout: message.layout, appearance: message.appearance
      };
    }
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].requestEdit, true);
  assert.equal(requests[0].body, "# Payload");
  assert.equal(requests[0].appearance.values.note.material.font, "serif");
  assert.equal(result.ok, true);
  assert.equal(result.note.revision, 0);
});
