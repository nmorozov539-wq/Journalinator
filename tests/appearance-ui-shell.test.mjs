/**
 * Stage 1 integration shell: the Appearance button replaces the legacy theme
 * picker when the facade is available, the JournalApp root receives --jn-ap-*
 * tokens, the panel mounts into the anchored dropdown, and owned dialog roots
 * bind/dispose explicitly.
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
const gm = makeUser("ShellGM000000000001", { isGM: true, name: "GM" });
const player = makeUser("ShellPlayer00000001", { name: "Player" });
const env = installFoundry({ user: gm, users: [gm, player] });
const containers = await makeContainers(env);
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
const { default: JournalApp, pickAppearanceImage } = await import("../scripts/app/journal-app.mjs");
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { bindOwnedAppearanceRoot } = await import("../scripts/app/appearance-roots.mjs");
const { applyTheme, getTheme } = await import("../scripts/styles/themes.mjs");
const { openCreationMenu } = await import("../scripts/app/creation-menu.mjs");
const { buildImageDialog } = await import("../scripts/app/image-dialog.mjs");
const { createHistoryDialog } = await import("../scripts/app/history-dialog.mjs");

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

test('first render after a reload paints saved pin creator colors before onFirstRender or any new pin',async()=>{
  const layout=containers.shared.pages.get(containers.ids.layoutPage);
  const savedCards=structuredClone(layout.system.cards),savedPins=structuredClone(layout.system.pins);
  const savedColor=player.color;
  const note=await JournalEntryPage.create({name:'jn-note-reload-paint',type:'fvtt-journalinator.note',
    system:{body:'# Reload paint',authorId:player.id}},{parent:containers.shared});
  player.color='#27ba65';
  layout.system.cards={...savedCards,[note.id]:{x:100,y:100,rotation:0,
    anchors:{main:{kind:'main',x:.5,y:0}}}};
  layout.system.pins={...savedPins,reloadPaintPin:{noteId:'',x:600,y:300,createdBy:player.id}};
  try {
    for(let reload=0;reload<2;reload++) {
      await startAppearanceRuntime();
      const app=new JournalApp(),host=document.createElement('div');document.body.append(host);app.element=host;
      try {
        const writesBefore=env.socketLog.length;
        // ApplicationV2 renders HTML first, then invokes its first-render lifecycle hook.
        app._replaceHTML(await app._renderHTML(await app._prepareContext()),host);
        for(const ref of [`n:${note.id}:main`,'p:reloadPaintPin']) {
          const pin=[...host.querySelectorAll('[data-pin-ref]')].find(el=>el.dataset.pinRef===ref);
          assert.ok(pin,ref);
          assert.ok(pin.classList.contains('jn-pin-appearance'),`${ref} must be canonical on its very first paint`);
          assert.equal(pin.querySelector('.jn-amber-pin-gem')?.dataset.playerColor,player.color);
        }
        assert.equal(env.socketLog.length,writesBefore,'first paint does not depend on creating or normalizing pins');
        app._onFirstRender();app._onRender();
      } finally {app._onClose();host.remove();disposeAppearanceRuntime();}
    }
  } finally {
    layout.system.cards=savedCards;layout.system.pins=savedPins;player.color=savedColor;
    containers.shared.pages.delete(note.id);
  }
});

test("the Appearance button owns theme and background controls and binds --jn-ap-* to the app root", async () => {
  const api = await startAppearanceRuntime();
  const { app, host } = await mountApp();
  try {
    const details = host.querySelector(".journalinator-appearance");
    assert.ok(details, `the Appearance dropdown replaces the legacy theme picker: ${host.innerHTML.slice(0, 800)}`);
    assert.equal(host.querySelector(".journalinator-theme"), null);
    assert.ok(details.querySelector("summary .fa-circle-half-stroke"));
    const base = host.querySelector(".journalinator-root").style.getPropertyValue("--jn-ap-base");
    assert.match(base, /^#[0-9a-f]{6}$/i, "the resolved interface tokens are bound to the app root");
    assert.equal(host.querySelector(".journalinator-root").style.getPropertyValue("--jn-bg"), "",
      "legacy interface vars are no longer written inline by applyTheme");

    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    const panel = details.querySelector(".jn-ap-panel.jn-ap-menu");
    assert.ok(panel, "opening the dropdown mounts the compact menu");
    assert.ok(panel.querySelector('[data-ap-tab="interface"]'));
    assert.ok(panel.querySelector('[data-ap-tab="canvas"]'));
    assert.ok(panel.querySelector(".jn-ap-utilities"));
    assert.ok(panel.querySelector(".jn-ap-content"));
    assert.equal(panel.querySelector(".jn-ap-rail"), null);
    assert.equal(panel.querySelector(".jn-ap-footer"), null);
    assert.equal(panel.querySelector(".jn-ap-token-strip"), null);
    assert.ok(panel.querySelector('[data-ap-preset="builtin:dark"]'));
    assert.ok(panel.querySelector('[data-ap-preset="builtin:dark"] .jn-ap-lock'));
    assert.equal(panel.querySelector(".jn-ap-follow").hidden, true, "GMs see no Follow switch");

    app._onClose();
  } finally {
    disposeAppearanceRuntime();
  }
});

test("New note is a main create button with a small type-menu chevron", async () => {
  await startAppearanceRuntime();
  const { app, host, redraw } = await mountApp();
  try {
    const main = host.querySelector(".journalinator-new");
    const chevron = host.querySelector(".journalinator-new-menu");
    assert.ok(host.querySelector(".jn-note-split"));
    assert.ok(main?.classList.contains("jn-toolbar-icon"));
    assert.ok(chevron?.classList.contains("jn-split-more"));
    assert.equal(host.querySelector(".journalinator-new-defaults"), null,
      "the separate default-appearance toolbar button is gone");

    const before = notesStore.getAllNotes().length;
    main.click();
    assert.equal(document.querySelector(".jn-creation-picker"), null,
      "the main button arms placement without opening a menu");
    assert.equal(main.getAttribute("aria-pressed"), "true");
    const canvas = host.querySelector(".jn-canvas");
    assert.equal(canvas.dataset.placingNote, "true");
    canvas.dispatchEvent(new MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, button: 0, clientX: 420, clientY: 320
    }));
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(notesStore.getAllNotes().length, before + 1);
    assert.equal(notesStore.getAllNotes().at(-1).system.creationTypeId, "blank");
    assert.equal(host.querySelector(".journalinator-new").getAttribute("aria-pressed"), "false");

    host.querySelector(".journalinator-new-menu").click();
    const menu = document.querySelector(".jn-creation-picker");
    assert.ok(menu, "the chevron opens the creation picker");
    assert.equal(host.querySelector(".journalinator-new-menu").getAttribute("aria-expanded"), "true");
    assert.deepEqual(
      [...menu.querySelectorAll("[data-creation-entry]")].map(row => row.dataset.creationEntry),
      ["blank", "document", "profile"]
    );
    assert.ok(menu.querySelector('[data-creation-entry="document"] .jn-note-preview'));
    assert.ok(menu.querySelector(".jn-default-star"), "the default star is present");

    const count = notesStore.getAllNotes().length;
    menu.querySelector('[data-creation-entry="document"]').click();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(notesStore.getAllNotes().length, count,
      "choosing from the chevron menu only stores the type");
    assert.equal(document.querySelector(".jn-creation-picker"), null);
    await redraw();
    assert.ok(host.querySelector(".journalinator-new"), "the note tool survives a rerender");
    assert.ok(host.querySelector(".journalinator-new-menu"));
    app._onClose();
  } finally {
    disposeAppearanceRuntime();
  }
});

test("a player gets the Follow switch and a following player sees no tabs", async () => {
  game.user = player;
  const api = await startAppearanceRuntime();
  const read = api.settings.read({ kind: "viewer", userId: player.id });
  await api.settings.apply({
    target: { kind: "viewer", userId: player.id },
    expectedRevision: read.revision,
    patch: { set: { followGM: true }, unset: [] }
  });
  const { app, host } = await mountApp();
  try {
    const details = host.querySelector(".journalinator-appearance");
    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    const panel = details.querySelector(".jn-ap-panel");
    assert.ok(panel.querySelector('[data-ap-action="follow"]'), "players see the single Follow switch");
    assert.equal(panel.querySelector(".jn-ap-tabs").hidden, true, "while following, tabs are hidden");
    assert.equal(panel.querySelector(".jn-ap-utilities").hidden, true);
    assert.equal(panel.querySelector(".jn-ap-content").hidden, true);

    assert.equal(panel.querySelector('[data-ap-action="follow"]').getAttribute("role"), "switch");
    assert.equal(panel.querySelector('[data-ap-action="follow"]').getAttribute("aria-checked"), "true");
    panel.querySelector('[data-ap-action="follow"]').click();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(panel.querySelector(".jn-ap-tabs").hidden, false, "turning Follow off restores the editor");
    assert.ok(panel.querySelector(".jn-ap-content .jn-ap-look-chip"));
    const stored = api.settings.read({ kind: "viewer", userId: player.id });
    assert.equal(stored.effectiveInput.followGM, false);
    assert.equal(stored.effectiveInput.interface != null, true, "personal interface values are retained");
    app._onClose();
  } finally {
    game.user = gm;
  }
});

test("a personal theme saves interface and canvas without competing viewer revisions", async () => {
  game.user = player;
  const api = await startAppearanceRuntime();
  const target = {kind:"viewer", userId:player.id};
  const read = api.settings.read(target);
  await api.settings.apply({target, expectedRevision:read.revision,
    patch:{set:{followGM:false,backgroundMode:"personal"},unset:[]}});
  const {app,host} = await mountApp();
  try {
    const details=host.querySelector('.journalinator-appearance');
    details.open=true;details.dispatchEvent(new dom.window.Event('toggle'));
    const theme=details.querySelector('[data-ap-theme]');
    theme.value='standard';theme.dispatchEvent(new dom.window.Event('change',{bubbles:true}));
    for(let i=0;i<200 && (theme.disabled || game.settings.get('fvtt-journalinator','visualStyle')!=='standard');i++)
      await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(theme.disabled,false);
    assert.equal(game.settings.get('fvtt-journalinator','visualStyle'),'standard');
    const saved=api.settings.read(target).effectiveInput;
    assert.equal(saved.interface.roles.accent.value,'#a393f2');
    assert.equal(saved.personalBackground.color.value,'#1b1b1d');
    assert.equal(saved.personalBackground.picture.enabled,false);
    assert.equal(details.querySelector('.jn-ap-error').hidden,true);
  } finally {await app._onClose();game.user=gm;await game.settings.set('fvtt-journalinator','visualStyle','fantasy');}
});

test("theme round-trips repaint the interface while the Canvas tab stays open", async () => {
  game.user=gm;
  await game.settings.set('fvtt-journalinator','visualStyle','fantasy');
  const api=await startAppearanceRuntime();
  const {app,host}=await mountApp();
  try {
    const details=host.querySelector('.journalinator-appearance');
    details.open=true;details.dispatchEvent(new dom.window.Event('toggle'));
    const root=host.querySelector('.journalinator-root');
    const choose=async id=>{
      const select=details.querySelector('[data-ap-theme]');
      select.value=id;select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));
      for(let i=0;i<200 && select.disabled;i++)await new Promise(resolve=>setTimeout(resolve,10));
      assert.equal(select.disabled,false);
      assert.equal(game.settings.get('fvtt-journalinator','visualStyle'),id);
      const value=api.resolve({target:{kind:'shared-interface'}}).value;
      const resolved=value.interface ?? value;
      assert.equal(root.style.getPropertyValue('--jn-ap-accent'),resolved.tokens.accent,
        `${id}: live chrome must match persisted interface even from the Canvas tab`);
      return root.style.getPropertyValue('--jn-ap-accent');
    };
    const fantasy=await choose('fantasy');
    details.querySelector('[data-ap-tab="canvas"]').click();
    for(let i=0;i<2;i++){
      assert.notEqual(await choose('standard'),fantasy);
      assert.equal(await choose('fantasy'),fantasy);
    }
  } finally {await app._onClose();}
});

test("applyTheme can leave interface colours to the resolver while keeping structural tokens", () => {
  const theme = getTheme("parchment");
  const root = {
    dataset: {},
    style: { values: {}, setProperty(name, value) { this.values[name] = value; } }
  };
  applyTheme(root, theme, { interfaceColors: false });
  assert.equal(root.style.values["--jn-bg"], undefined, "interface colours are not owned by applyTheme");
  assert.ok(root.style.values["--jn-sc-cork"], "structural/background material tokens remain");
  assert.equal(root.dataset.theme, "parchment");
});

test("the Canvas tab uses a compact two-column background list without a New workflow", async () => {
  const api = await startAppearanceRuntime();
  const { app, host } = await mountApp();
  try {
    const canvas = host.querySelector(".jn-canvas");
    assert.equal(canvas.dataset.jnAppearance, "on");
    assert.ok(canvas.querySelector(".jn-background").children.length > 0);
    const beforeRevision = api.settings.read({ kind: "shared-background" }).revision;

    const details = host.querySelector(".journalinator-appearance");
    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    details.querySelector('[data-ap-tab="canvas"]').click();
    assert.ok(details.querySelector(".jn-ap-canvas-editor"), "the Canvas tab mounts the background list");
    assert.ok(details.querySelector('[data-ap-canvas-preset="journalinator:background-parchment"]'));
    assert.equal(details.querySelector('[data-ap-action="new"]'), null,
      "the Canvas tab does not add a New background workflow");
    const list = details.querySelector(".jn-ap-canvas-list");
    assert.ok(list);
    assert.ok(list.querySelectorAll(".jn-ap-canvas-look").length >= 2);

    details.querySelector('[data-ap-canvas-preset="journalinator:background-parchment"]').click();
    await new Promise(resolve => setTimeout(resolve, 30));
    const stored = api.settings.read({ kind: "shared-background" }).stored.background;
    assert.equal(stored.definitionId, "journalinator:background-parchment");
    assert.ok(api.settings.read({ kind: "shared-background" }).revision > beforeRevision);
    assert.ok(host.querySelector(".jn-canvas .jn-background").children.length > 0,
      "the live board remains the preview");
    assert.equal(details.querySelector(".jn-ap-footer"), null);
    app._onClose();
  } finally {
    disposeAppearanceRuntime();
  }
});

test("cancelling the native appearance picker resolves instead of hanging", async () => {
  const original = foundry.applications.apps.FilePicker;
  let options = null;
  class FakePicker {
    constructor(input) { options = input; }
    browse() {}
  }
  foundry.applications.apps.FilePicker = { implementation: FakePicker };
  try {
    const pending = pickAppearanceImage();
    options.close();
    assert.equal(await pending, null, "close/cancel resolves null");

    const chosen = pickAppearanceImage();
    options.callback("assets/picked.webp");
    assert.equal(await chosen, "assets/picked.webp");
  } finally {
    foundry.applications.apps.FilePicker = original;
  }
});

test("owned dialog roots receive tokens and dispose only their own values", async () => {
  const api = await startAppearanceRuntime();
  const root = document.createElement("div");
  const binding = bindOwnedAppearanceRoot(api, root, gm);
  assert.match(root.style.getPropertyValue("--jn-ap-base"), /^#[0-9a-f]{6}$/i);
  binding.dispose();
  assert.equal(root.style.getPropertyValue("--jn-ap-base"), "");
  await api.settings.apply({
    target: { kind: "shared-interface" },
    expectedRevision: api.settings.read({ kind: "shared-interface" }).revision,
    patch: { set: { interface: { mode: "light" } }, unset: [] }
  });
  assert.equal(root.style.getPropertyValue("--jn-ap-base"), "", "a disposed owned root stops updating");
});

test("body-mounted creation and image dialogs bind and dispose their own appearance root", async () => {
  await startAppearanceRuntime();
  const menu = openCreationMenu({ anchor: document.body, onChoose() {}, t: key => key });
  assert.match(menu.element.style.getPropertyValue("--jn-ap-base"), /^#[0-9a-f]{6}$/i);
  menu.close();
  assert.equal(menu.element.style.getPropertyValue("--jn-ap-base"), "",
    "creation menu restores its owned properties on close");

  const dialog = buildImageDialog({ t: key => key });
  assert.match(dialog.element.style.getPropertyValue("--jn-ap-base"), /^#[0-9a-f]{6}$/i);
  dialog.close();
  assert.equal(dialog.element.style.getPropertyValue("--jn-ap-base"), "",
    "image dialog restores its owned properties on close");
});

test("the history dialog binds its owned overlay and restores it on close", async () => {
  await startAppearanceRuntime();
  const dialog = createHistoryDialog({
    noteId: "note-1",
    note: { system: { body: "# A note" } },
    list: () => [],
    requestEditReply: async () => ({}),
    t: key => key
  });
  assert.match(dialog.element.style.getPropertyValue("--jn-ap-base"), /^#[0-9a-f]{6}$/i);
  dialog.close();
  assert.equal(dialog.element.style.getPropertyValue("--jn-ap-base"), "");
});

test("a cancelled panel is removed so reopening the same dropdown has one panel", async () => {
  await startAppearanceRuntime();
  const { app, host } = await mountApp();
  try {
    const details = host.querySelector(".journalinator-appearance");
    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    assert.equal(details.querySelectorAll(".jn-ap-panel").length, 1);

    details.open = false;
    details.dispatchEvent(new dom.window.Event("toggle"));
    assert.equal(details.querySelectorAll(".jn-ap-panel").length, 0,
      "closing destroys and removes the panel surface");

    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    assert.equal(details.querySelectorAll(".jn-ap-panel").length, 1);
    assert.equal(details.querySelectorAll(".jn-ap-menu").length, 1,
      "reopening builds one fresh panel, not a duplicate");
    assert.equal(details.querySelectorAll('[data-ap-action="save"]').length, 0,
      "there is no footer save button");
    app._onClose();
  } finally {
    disposeAppearanceRuntime();
  }
});

test("Cancel after an app re-render closes the current dropdown", async () => {
  await startAppearanceRuntime();
  const { app, host, redraw } = await mountApp();
  try {
    let details = host.querySelector(".journalinator-appearance");
    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    await redraw();
    details = host.querySelector(".journalinator-appearance");
    details.open = false;
    details.dispatchEvent(new dom.window.Event("toggle"));
    assert.equal(details.open, false, "the current details element is closed");
    assert.equal(details.querySelectorAll(".jn-ap-panel").length, 0);
    app._onClose();
  } finally {
    disposeAppearanceRuntime();
  }
});

test("palette status is a slim read-only DTO", async () => {
  const api = await startAppearanceRuntime();
  const status = api.palettes.status();
  assert.deepEqual(Object.keys(status).sort(), ["viewer", "world"]);
  for (const value of Object.values(status)) {
    if (!value) continue;
    assert.deepEqual(Object.keys(value).sort(), ["hasPalette", "status"]);
    assert.equal(typeof value.hasPalette, "boolean");
    assert.equal(typeof value.status, "string");
  }
});

test("an app re-render keeps autosaved personal edits and refreshes a clean panel", async () => {
  const api = await startAppearanceRuntime();
  const { app, host, redraw } = await mountApp();
  try {
    let details = host.querySelector(".journalinator-appearance");
    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    details.querySelector('[data-ap-action="new"]').click();
    await new Promise(resolve => setTimeout(resolve, 30));
    details = host.querySelector(".journalinator-appearance");
    const swatch = details.querySelector('[data-ap-swatch-role="accent"]');
    assert.ok(swatch, "New creates an editable personal look");
    swatch.click();
    const native = details.querySelector("[data-ap-color-native]");
    native.value = "#ff00ff";
    native.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 30));

    const persisted = api.settings.read({ kind: "shared-interface" }).effectiveInput.interface.roles.accent.value;
    assert.equal(persisted, "#ff00ff", "the personal edit autosaved");
    assert.equal(host.querySelector(".journalinator-root").style.getPropertyValue("--jn-ap-accent"), "#ff00ff");

    await redraw();
    assert.equal(host.querySelector(".journalinator-root").style.getPropertyValue("--jn-ap-accent"), "#ff00ff",
      "the saved personal look is repainted on the new app root");

    await api.settings.apply({
      target: { kind: "shared-interface" },
      expectedRevision: api.settings.read({ kind: "shared-interface" }).revision,
      patch: { set: { interface: { roles: { accent: { type: "literal", value: "#00ff00" } } } }, unset: [] }
    });
    await redraw();
    assert.equal(host.querySelector(".journalinator-root").style.getPropertyValue("--jn-ap-accent"), "#00ff00",
      "a clean reopen reflects the latest saved look");
  } finally {
    app._onClose();
  }
});
