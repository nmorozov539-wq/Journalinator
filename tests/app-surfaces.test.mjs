import { makeNoteOnTestBoard } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter"
]) {
  globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.showdown = showdown;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("GM00000000000001", { isGM: true, name: "GM" });
const player = makeUser("Player0000000001", { name: "Alex" });
const env = installFoundry({ user: gm, users: [gm, player] });
const containers = await makeContainers(env);
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
const { reconcileDirectPermissions } = await import("../scripts/store/direct-permissions.mjs");
assert.equal((await reconcileDirectPermissions()).ok, true);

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
  }
};
foundry.utils.cleanHTML = html => html;

const STRINGS = {
  "JN.Search.EmptyNote": "Empty note",
  "JN.Search.ImageNote": "Image note",
  "JN.Layout.Plain": "Plain",
  "JN.Layout.Profile": "Profile",
  "JN.Filter.All": "All",
  "JN.Filter.Layouts": "Layout",
  "JN.Notices.Incompatible": "These notes use an older development format. This build needs a fresh Journalinator workspace.",
  "JN.Notices.IncompatibleHint": "Existing data has not been changed. Use a fresh test world or ask the host to reset Journalinator data.",
  "JN.Notices.PrivateIncompatible": "This private canvas uses an older development format.",
  "JN.Notices.PrivateIncompatibleHint": "Existing data has not been changed. Switch back to the main canvas or ask the host to reset Journalinator data.",
  "JN.Notices.NoGM": "A GM must be connected to edit shared notes.",
  "JN.Switcher.CreateBlank": "+ Create Blank note",
  "JN.Common.Close": "Close"
};
const baseLocalize = game.i18n.localize;
game.i18n.localize = (key, data) => {
  const value = STRINGS[key] ?? baseLocalize(key, data);
  return data ? value.replace(/\{(\w+)\}/g, (_, name) => String(data[name] ?? "")) : value;
};

const {
  default: JournalApp,
  quickCreateModel,
  creationEditPlan,
  createSharedNoteFromQuery
} = await import("../scripts/app/journal-app.mjs");
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");
const { clipboardService } = await import("../scripts/clipboard-service.mjs");
const { createClipboardController } = await import("../scripts/app/journal-app/clipboard.mjs");
const { handleClipboardPasteShared } = await import("../scripts/socket/handlers/clipboard.mjs");

async function mount(app) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  app.element = host;
  const context = await app._prepareContext();
  app._replaceHTML(await app._renderHTML(context), host);
  return { host, context };
}

function closeApp(app, host) {
  app._onClose?.();
  host?.remove();
}

test("incompatible shared data shows the exact read-only notice and performs no write", async () => {
  const legacy = await JournalEntryPage.create({
    name: "jn-note-legacy",
    type: "fvtt-journalinator.note",
    system: { schemaVersion: 1, blocks: [{ text: "old prose" }] }
  }, { parent: containers.shared });
  const before = structuredClone(legacy.system);
  const writesBefore = env.socketLog.length;

  const app = new JournalApp();
  const { host, context } = await mount(app);
  try {
    assert.equal(context.incompatible, true);
    assert.equal(context.sharedWritable, false);
    assert.deepEqual(context.allNotes, [], "legacy notes are not rendered as empty v2 notes");
    assert.equal(host.querySelectorAll(".jn-card").length, 0);
    assert.equal(
      host.querySelector(".jn-format-notice-title").textContent,
      "These notes use an older development format. This build needs a fresh Journalinator workspace."
    );
    assert.equal(
      host.querySelector(".jn-format-notice-hint").textContent,
      "Existing data has not been changed. Use a fresh test world or ask the host to reset Journalinator data."
    );
    assert.equal(host.querySelectorAll(".jn-format-notice-actions button").length, 1);
    assert.equal(host.querySelector(".jn-format-notice-actions button").textContent, "Close");
    assert.deepEqual(legacy.system, before, "opening/rendering never migrates or clears stored data");
    assert.equal(env.socketLog.length, writesBefore, "the read-only notice sends no write");
  } finally {
    closeApp(app, host);
    containers.shared.pages.delete(legacy.id);
  }
});

test("an incompatible private workspace shows a read-only private notice", async () => {
  const privatePage = await JournalEntryPage.create({
    name: "Private workspace",
    type: "JournalEntryPage",
    flags: {
      "fvtt-journalinator": {
        private: {
          ownerUserId: gm.id,
          state: "active",
          rev: 1,
          workspace: { format: 2, notes: {}, layout: {}, trash: [], history: {} }
        }
      }
    }
  }, { parent: containers.private });

  const app = new JournalApp();
  const first = await mount(app);
  app._onRender();
  try {
    // Switch to the private view through the normal top-bar control.
    first.host.querySelector('.jn-view-option[data-view="private"]').click();
    const context = await app._prepareContext();
    assert.equal(context.privateIncompatible, true);
    const host = document.createElement("div");
    document.body.appendChild(host);
    app.element = host;
    app._replaceHTML(await app._renderHTML(context), host);
    assert.equal(
      host.querySelector(".jn-format-notice-title").textContent,
      "This private canvas uses an older development format."
    );
    assert.equal(host.querySelectorAll(".jn-private-format-notice").length, 1);
    host.remove();
  } finally {
    closeApp(app, first.host);
    containers.private.pages.delete(privatePage.id);
  }
});

test("no-GM shared canvas stays writable and shows no offline banner", async () => {
  gm.active = false;
  const app = new JournalApp();
  const { host, context } = await mount(app);
  try {
    assert.equal(context.gmOnline, false);
    assert.equal(context.sharedWritable, true, "independent grant keeps editing available offline");
    assert.equal(host.querySelector(".journalinator-offline-banner"), null);
    assert.ok(host.querySelector(".journalinator-search"), "search/navigation remains available");
  } finally {
    closeApp(app, host);
    gm.active = true;
  }
});

test("quick-switcher create sends the v2 query payload and focuses the returned note", async () => {
  const titled = quickCreateModel("Harbor", { x: 12, y: 34, clientSessionId: "tab-t9" });
  assert.equal(titled.message.type, "createNote");
  assert.equal(titled.message.body, "# Harbor");
  assert.equal(titled.message.layout, "plain");
  assert.equal(titled.message.skin.paper, "cream");
  assert.equal(titled.message.requestEdit, true);
  assert.equal(titled.message.clientSessionId, "tab-t9");
  assert.equal(titled.message.x, 12);
  assert.equal(titled.message.y, 34);
  assert.equal("title" in titled.message, false);
  assert.equal(titled.focus, "body-start");

  const blank = quickCreateModel("   ");
  assert.equal(blank.message.body, "");
  assert.equal(blank.message.layout, "plain");
  assert.equal(blank.message.skin.paper, "amber");

  const requests = [];
  const created = [];
  const result = await createSharedNoteFromQuery({
    query: "Harbor",
    x: 5,
    y: 6,
    clientSessionId: "tab-t9",
    requestEditReply: async message => {
      requests.push(message);
      return {
        type: "noteCreated",
        noteId: "Note000000000009",
        revision: 0,
        body: "# Harbor",
        layout: "plain",
        skin: message.skin
      };
    },
    onCreated: value => created.push(value)
  });
  assert.equal(result.ok, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body, "# Harbor");
  assert.equal(created.length, 1);
  assert.equal(created[0].focus, "body-start", "the returned note is opened with the creation focus");
  assert.equal(created[0].note.noteId, "Note000000000009");
});

test("every creation plan opens the editor and templates select the untouched title", () => {
  assert.deepEqual(
    creationEditPlan({ template: { id: "blank" }, note: { body: "" }, focus: "body-start" }),
    { autoEdit: true, slot: null, focus: "body-start" },
    "Blank opens at the body caret"
  );
  assert.deepEqual(
    creationEditPlan({
      template: { id: "document", template: { id: "document", slots: { title: true } } },
      note: { body: "# Your cool title", template: { id: "document", slots: { title: true } } },
      focus: "after-title-marker"
    }),
    { autoEdit: true, slot: "title", focus: "after-title-marker" },
    "Document selects the placeholder title for replacement"
  );
  assert.deepEqual(
    creationEditPlan({
      template: { id: "profile", template: { id: "profile", slots: { title: true } } },
      note: { body: "# Your cool title\n\n![](image-link-here)", template: { id: "profile", slots: { title: true } } },
      focus: "after-title-marker"
    }),
    { autoEdit: true, slot: "title", focus: "after-title-marker" },
    "Profile selects the placeholder title for replacement"
  );
  assert.deepEqual(
    creationEditPlan({ note: { body: "# Harbor", template: null } }),
    { autoEdit: true, slot: null, focus: "body-start" },
    "a quick-switcher title opens at its body caret"
  );
  assert.deepEqual(
    creationEditPlan({ note: { body: "", template: null } }),
    { autoEdit: true, slot: null, focus: "body-start" },
    "an empty quick-switcher create opens as Blank"
  );
});

test("native clipboard packs v2 body/layout/skin/template/provenance and paste allocates fresh ids server-side", async () => {
  const note = await JournalEntryPage.create({
    name: "jn-note-internal",
    type: "fvtt-journalinator.note",
    system: {
      schemaVersion: 2,
      body: "# Title\n\nBody",
      layout: "profile",
      skin: { paper: "parchment", font: "serif", torn: true, backgroundImage: null, tiltSeed: 7 },
      template: { id: "profile", slots: { title: false, image: true, annotation: true } },
      creationTypeId: "profile",
      authorId: gm.id,
      createdAt: 1,
      updatedAt: 1,
      attachment: { mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default" },
      links: []
    }
  }, { parent: containers.shared });
  const layoutPage = containers.shared.pages.get(containers.ids.layoutPage);
  await layoutPage.update({
    "system.cards": {
      ...(layoutPage.system.cards ?? {}),
      [note.id]: {
        x: 40, y: 50,
        anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id } }
      }
    }
  });
  const canvas = {
    getSelectedNoteIds: () => [note.id],
    getSelectedPinRefs: () => [],
    getSelectedLabelIds: () => [],
    isNoteLocked: () => false
  };
  const host = {
    element: document.createElement("div"),
    _currentView: () => "shared",
    _sharedCanvas: () => canvas,
    _sharedEditor: () => ({ isEditing: () => false }),
    _noteLocked: () => false
  };
  const controller = createClipboardController(host, { document });
  try {
    assert.equal(controller.prepareSelection().ok, true);
    const state = clipboardService.current;
    const entry = state.transfer.notes[0].note;
    assert.equal(entry.body, "# Title\n\nBody");
    assert.equal(entry.layout, "profile");
    assert.equal(entry.skin.paper, "parchment");
    assert.deepEqual(entry.template, {
      id: "profile", slots: { title: false, image: true, annotation: true }
    });
    assert.equal(entry.creationTypeId, "profile",
      "the native transfer carries provenance, not a renderer or content field");

    const { buildClipboardTransfer } = await import("../scripts/private-transfer.mjs");
    const legacyPacked = buildClipboardTransfer({
      kind: "shared",
      pages: new Map([["LegacyPacked0001", {
        id: "LegacyPacked0001",
        type: "fvtt-journalinator.note",
        system: {
          schemaVersion: 2,
          body: "# Legacy",
          layout: "plain",
          skin: { paper: "parchment", font: "serif", torn: true, backgroundImage: null, tiltSeed: 7 },
          template: { id: "profile", slots: { title: false, image: true, annotation: true } },
          creationTypeId: "profile",
          title: "legacy title", blocks: [{ text: "legacy" }],
          kind: "location", label: "secret label", secret: true
        }
      }]]),
      layout: { cards: {}, labels: {}, pins: {}, pinLinks: {} }
    }, { noteIds: ["LegacyPacked0001"], fromUserId: gm.id });
    const packed = legacyPacked.notes[0].note;
    assert.equal(packed.body, "# Legacy");
    assert.equal(packed.layout, "plain");
    assert.equal(packed.creationTypeId, "profile");
    for (const key of ["title", "blocks", "kind", "label", "secret"]) {
      assert.equal(Object.hasOwn(packed, key), false, `legacy field ${key} is not packed`);
    }

    const pasted = await handleClipboardPasteShared(containers.shared, {
      requestId: "app-surfaces-paste", operationId: "AppSurfacesPaste1",
      transfer: state.transfer, placement: { x: 400, y: 300 }, offset: { x: 0, y: 0 }
    }, gm.id);
    assert.equal(pasted.type, "clipboardPasteApplied", pasted.reason);
    assert.equal(pasted.noteIds.length, 1);
    assert.notEqual(pasted.noteIds[0], note.id, "server paste allocates a fresh id");
    assert.equal(containers.shared.pages.get(pasted.noteIds[0]).system.body, "# Title\n\nBody");
  } finally {
    controller.dispose();
    clipboardService.clear();
  }
});

test("publishing private notes to the Main Canvas sends one batch request, not clipboard pastes", async () => {
  const previousUser = game.user;
  const privatePage = await privateStore.createFor(player);
  const workspace = privateStore.read(privatePage);
  const ids = ["Publish Alpha", "Publish Beta"].map((title, index) => {
    const made = makeNoteOnTestBoard(privateStore, {
      title, style: "memo", x: index * 260, y: 0, cards: workspace.layout.cards
    });
    made.note.blocks = [{ blockId: foundry.utils.randomID(), text: `${title} body` }];
    workspace.notes[made.note.id] = made.note;
    workspace.layout.cards[made.note.id] = made.card;
    return made.note.id;
  });
  await privateStore.save(privatePage, workspace, privateStore.flags(privatePage).rev ?? 0);
  game.user = player;
  const socketBefore = env.socketLog.length;

  const app = new JournalApp();
  const host = document.createElement("div");
  document.body.appendChild(host);
  app.element = host;
  const redraw = async () => {
    app._replaceHTML(await app._renderHTML(await app._prepareContext()), host);
    app._onRender();
  };
  app._onFirstRender();
  try {
    await redraw();
    host.querySelector(".jn-view-switch").click();
    host.querySelector('.jn-view-option[data-view="private"]').click();
    await redraw();

    const canvasRoot = host.querySelector(".jn-canvas");
    const select = (id, ctrlKey = false) => {
      const card = canvasRoot.querySelector(`.jn-card[data-id="${id}"]`);
      assert.ok(card, `card ${id}`);
      card.dispatchEvent(new MouseEvent("pointerdown", {
        bubbles: true, button: 0, clientX: 10, clientY: 10, ctrlKey
      }));
      canvasRoot.dispatchEvent(new MouseEvent("pointerup", {
        bubbles: true, button: 0, clientX: 10, clientY: 10, ctrlKey
      }));
    };
    select(ids[0]);
    select(ids[1], true);

    host.querySelector('.jn-note-controls [data-action="send"]').click();
    const panel = host.querySelector(".journalinator-transfer-send");
    assert.ok(panel, "private Send panel opens");
    panel.querySelector(".jn-transfer-recipient").value = "__main__";
    panel.querySelector(".jn-transfer-confirm").click();

    const publishedIds = () => [...containers.shared.pages.values()]
      .filter(page => page.type === "fvtt-journalinator.note")
      .map(page => page.id);
    const beforePublished = publishedIds();
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (publishedIds().length >= beforePublished.length + ids.length) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const published = publishedIds().filter(id => !beforePublished.includes(id));
    assert.equal(published.length, 2, "the whole selection is published as shared notes");
    assert.equal(panel.hidden, true, "the send panel closes after publishing");
    assert.equal(env.socketLog.slice(socketBefore)
      .some(entry => entry.message.type === "publishPrivateNotes" || entry.message.type === "pasteNote"),
    false, "direct publishing never sends a relay request");
  } finally {
    game.user = previousUser;
    app._onClose();
    host.remove();
    await privateStore.remove(privatePage).catch(() => {});
  }
});

test("stats, vault, secret and location controls are absent from the app", async () => {
  const live = await JournalEntryPage.create({
    name: "jn-note-live",
    type: "fvtt-journalinator.note",
    system: { body: "# Live note\n\nBody" }
  }, { parent: containers.shared });
  const app = new JournalApp();
  const { host } = await mount(app);
  try {
    assert.ok(host.querySelector(`.jn-card[data-id="${live.id}"]`), "current notes still render normally");
    for (const selector of [
      ".journalinator-stats", ".journalinator-private-stats",
      ".journalinator-secrets", ".journalinator-gm-view",
      "#openStats", ".jn-add-session", ".jn-session-group"
    ]) {
      assert.equal(host.querySelector(selector), null, `${selector} is removed`);
    }
    assert.equal(host.querySelector(".journalinator-root").classList.contains("jn-gm-view"), false);
    assert.equal(host.querySelector(".jn-find-layouts"), null,
      "obsolete Plain/Profile search chips are removed");
    assert.equal(host.querySelector('[data-find-chip^="layout:"]'), null);
    assert.equal(host.querySelector(".jn-find-authors"), null,
      "author chips are retired from Find");
    assert.equal(host.querySelector("[data-find-chip]"), null);
    assert.equal(host.querySelector('.journalinator-filters input[value="location"]'), null);
    assert.equal(host.querySelector('.journalinator-filters input[value="memo"]'), null);
    assert.equal(host.querySelectorAll('.journalinator-filters input[data-kind]').length, 0,
      "filters are chips, not a second input list");
  } finally {
    closeApp(app, host);
    containers.shared.pages.delete(live.id);
  }
});

test("native clipboard keeps one world/user snapshot that resolves across canvas views", async () => {
  const { clipboardMarker, parseClipboardMarker } = await import("../scripts/clipboard-model.mjs");
  clipboardService.clear();
  try {
    const state = clipboardService.setCopy({
      origin: "shared",
      transfer: { notes: [{ note: { id: "SharedView0001", body: "view body" } }] },
      source: {
        kind: "shared", userId: gm.id, worldId: game.world.id,
        noteIds: ["SharedView0001"], freePinIds: []
      }
    });
    const marker = clipboardMarker(state.nonce, state.origin);
    const parsed = parseClipboardMarker(marker);
    assert.deepEqual(parsed, { version: 1, origin: "shared", nonce: state.nonce });
    assert.equal(clipboardService.resolveMarker(parsed)?.intentId, state.intentId,
      "one snapshot survives switching between shared and private views");
  } finally {
    clipboardService.clear();
  }
});

test("board creation lives in the shared and private top toolbars and switches cleanly to the pin tool", async () => {
  const privatePage=await privateStore.createFor(gm);
  const app=new JournalApp();
  app._onFirstRender();
  const {host}=await mount(app);
  app._onRender();
  const redraw=async()=>{app._replaceHTML(await app._renderHTML(await app._prepareContext()),host);app._onRender();};
  try {
    const button=host.querySelector('.journalinator-sub-board');
    assert.ok(button?.closest('.jn-toolbar-group'));
    assert.equal(host.querySelector('.jn-canvas .jn-board-create'),null);
    button.click();
    assert.equal(button.getAttribute('aria-pressed'),'true');
    assert.ok(host.querySelector('.jn-canvas.jn-creating-board'));
    host.querySelector('.journalinator-add-pin').click();
    assert.equal(button.getAttribute('aria-pressed'),'false');
    host.querySelector('.jn-view-option[data-view="private"]').click();
    await redraw();
    const privateButton=host.querySelector('.journalinator-sub-board');
    assert.ok(privateButton?.closest('.jn-toolbar-group'));
    privateButton.click();
    assert.equal(privateButton.getAttribute('aria-pressed'),'true');
    const canvas=host.querySelector('.jn-canvas');
    canvas.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
    assert.equal(privateButton.getAttribute('aria-pressed'),'false');
  } finally {
    closeApp(app,host);
    await privateStore.remove(privatePage).catch(() => {});
  }
});

test('rebinding the toolbar never toggles the board tool twice per click', async()=>{
  const app=new JournalApp();
  const {host}=await mount(app);
  try {
    app._topbar.bindCreation(host);
    app._topbar.bindCreation(host);
    const button=host.querySelector('.journalinator-sub-board');
    button.click();
    assert.equal(app._sharedCanvas().visualBoards.armed,true);
    assert.equal(button.getAttribute('aria-pressed'),'true');
    button.click();
    assert.equal(app._sharedCanvas().visualBoards.armed,false);
  } finally { closeApp(app,host); }
});

test("document hooks retain the canvas subtree while a board is being dragged", async () => {
  const layout=containers.shared.pages.get(containers.ids.layoutPage);
  const previous=layout.system.subBoards;
  layout.system.subBoards={...previous,dragBoard:{x:0,y:0,width:1200,height:900,createdBy:gm.id}};
  const app=new JournalApp();app._onFirstRender();
  const {host}=await mount(app);app._onRender();
  let renders=0;app.render=()=>{renders++;return app;};
  try {
    const root=host.querySelector('.jn-canvas');
    const board=root.querySelector('[data-board-id="dragBoard"]');
    const fire=(target,type,x,y)=>target.dispatchEvent(new MouseEvent(type,{bubbles:true,cancelable:true,button:0,clientX:x,clientY:y}));
    fire(board.querySelector('[data-board-move]'),'pointerdown',100,100);
    fire(root,'pointermove',150,125);
    assert.equal(board.style.left,'50px');
    Hooks.callAll('updateUser',gm);
    assert.equal(renders,0,'an unrelated hook must not reparent the pointer-captured canvas');
    assert.equal(host.querySelector('.jn-canvas'),root);
    assert.equal(board.style.left,'50px');
    fire(root,'pointercancel',150,125);
  } finally { closeApp(app,host);layout.system.subBoards=previous; }
});

for (const view of ['shared','private']) test(`${view} board Backspace reaches deletion through the window capture handler`, async () => {
  const layout=containers.shared.pages.get(containers.ids.layoutPage);
  const savedBoards=layout.system.subBoards;
  const rect={x:0,y:0,width:1200,height:900,createdBy:gm.id};
  let page=null,note=null;
  if (view==='shared') {
    layout.system.subBoards={...savedBoards,keyboardBoard:rect};
    note=await JournalEntryPage.create({name:'jn-note-keyboard',type:'fvtt-journalinator.note',
      system:{body:'# Must survive board deletion'}},{parent:containers.shared});
  } else {
    page=await privateStore.createFor(gm);
    const workspace=privateStore.read(page);
    workspace.layout.subBoards={keyboardBoard:rect};
    const made=makeNoteOnTestBoard(privateStore, {body:'# Must survive board deletion',x:200,y:200,cards:workspace.layout.cards});
    workspace.notes[made.note.id]=made.note;workspace.layout.cards[made.note.id]=made.card;note=made.note;
    await privateStore.save(page,workspace,privateStore.flags(page).rev??0);
  }
  const app=new JournalApp();app._onFirstRender();
  const {host}=await mount(app);app._onRender();
  const hasBoard=()=>view==='shared' ? !!layout.system.subBoards?.keyboardBoard
    : !!privateStore.read(page).layout.subBoards?.keyboardBoard;
  try {
    if(view==='private'){
      host.querySelector('.jn-view-option[data-view="private"]').click();
      app._replaceHTML(await app._renderHTML(await app._prepareContext()),host);app._onRender();
    }
    const root=host.querySelector('.jn-canvas');
    const frame=root.querySelector('[data-board-id="keyboardBoard"] [data-board-move]');
    assert.ok(frame);
    frame.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true,cancelable:true,button:0,clientX:100,clientY:100}));
    root.dispatchEvent(new MouseEvent('pointerup',{bubbles:true,cancelable:true,button:0,clientX:100,clientY:100}));
    assert.equal(document.activeElement,root,'a real frame selection gives the canvas keyboard focus');
    const input=document.createElement('textarea');root.append(input);input.focus();
    input.dispatchEvent(new KeyboardEvent('keydown',{key:'Backspace',code:'Backspace',bubbles:true,cancelable:true}));
    assert.ok(hasBoard(),'editing text must not remove a selected board');
    root.focus();
    const repeat=new KeyboardEvent('keydown',{key:'Backspace',code:'Backspace',repeat:true,bubbles:true,cancelable:true});
    root.dispatchEvent(repeat);assert.ok(hasBoard(),'held-key repeats do not issue deletion');
    const event=new KeyboardEvent('keydown',{key:'Backspace',code:'Backspace',bubbles:true,cancelable:true});
    document.activeElement.dispatchEvent(event);
    await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(event.defaultPrevented,true);
    assert.equal(hasBoard(),false,'the full application must delete the selected board');
    assert.ok(view==='shared' ? containers.shared.pages.get(note.id) && !note.system.deleted
      : privateStore.read(page).notes[note.id],'deleting a board preserves its notes');
  } finally {
    closeApp(app,host);layout.system.subBoards=savedBoards;
    if(view==='shared')containers.shared.pages.delete(note.id);
    if (page) await privateStore.remove(page).catch(() => {});
  }
});

for (const view of ['shared','private']) test(`${view} board drag survives the new card diff and geometry controllers`, async () => {
  const layoutPage = containers.shared.pages.get(containers.ids.layoutPage);
  const previous = structuredClone(layoutPage.system);
  const rect = {x:0,y:0,width:1400,height:1000,createdBy:gm.id};
  let page, note, noteId;
  if (view === 'shared') {
    note = await JournalEntryPage.create({name:'drag-member',type:'fvtt-journalinator.note',
      system:{body:'# Board member'}},{parent:containers.shared});
    noteId = note.id;
    layoutPage.system.subBoards = {dragMemberBoard:rect};
    layoutPage.system.cards[noteId] = {x:300,y:300,boardId:'dragMemberBoard',autoSizeOrigin:{x:400,y:300},
      sizing:{mode:'manual',width:200,minHeight:180},anchors:{},rotation:0};
  } else {
    page = await privateStore.createFor(gm);
    const data = privateStore.read(page);
    const made = makeNoteOnTestBoard(privateStore, {body:'# Board member',x:300,y:300,cards:data.layout.cards});
    noteId = made.note.id;
    data.notes[noteId] = made.note;
    data.layout.cards[noteId] = {...made.card,x:300,y:300,boardId:'dragMemberBoard',autoSizeOrigin:{x:400,y:300},
      sizing:{mode:'manual',width:200,minHeight:180}};
    data.layout.subBoards = {dragMemberBoard:rect};
    await privateStore.save(page,data,privateStore.flags(page).rev??0);
  }
  const app = new JournalApp(); app._onFirstRender();
  const {host} = await mount(app); app._onRender();
  try {
    if (view === 'private') {
      host.querySelector('.jn-view-option[data-view="private"]').click();
      app._replaceHTML(await app._renderHTML(await app._prepareContext()),host); app._onRender();
    }
    const canvas = view === 'private' ? app._privateWorkspace().canvas : app._sharedCanvas();
    const card = canvas.cardEls.get(noteId);
    const start = {x:parseFloat(card.style.left),y:parseFloat(card.style.top)};
    const fire = (target,type,x,y) => target.dispatchEvent(new MouseEvent(type,
      {bubbles:true,cancelable:true,button:0,clientX:x,clientY:y}));
    const frame = canvas.root.querySelector('[data-board-id="dragMemberBoard"] [data-board-move]');
    fire(frame,'pointerdown',100,100);
    fire(canvas.root,'pointermove',150,130);
    canvas.refreshGeometry();
    assert.equal(parseFloat(card.style.left),start.x+50);
    assert.equal(parseFloat(card.style.top),start.y+30);
    // Both an incremental card refresh and a full data sync must retain the drag offset once.
    canvas.refreshNote(noteId);
    assert.equal(parseFloat(card.style.left),start.x+50);
    app._refreshBoard();
    assert.equal(parseFloat(card.style.left),start.x+50);
    fire(canvas.root,'pointerup',150,130);
    await new Promise(resolve=>setTimeout(resolve,30));
    app._refreshBoard();
    const saved = view === 'private' ? privateStore.read(page).layout : layoutPage.system;
    assert.equal(saved.subBoards.dragMemberBoard.x,50);
    assert.equal(saved.cards[noteId].autoSizeOrigin.x,450);
    assert.equal(parseFloat(card.style.left),start.x+50,'acknowledgement never doubles or reverses the preview');
    assert.equal(canvas.visualBoards.pendingMoves.size,0);
  } finally {
    closeApp(app,host);
    Object.assign(layoutPage.system,previous);
    if (note) containers.shared.pages.delete(note.id);
    if (page) await privateStore.remove(page).catch(() => {});
  }
});

test('all shell tools are in a vertical left rail, with no top header or canvas menu', async()=>{
  const app=new JournalApp();app._onFirstRender();
  const {host}=await mount(app);app._onRender();
  try {
    const rail=host.querySelector('aside.journalinator-toolrail');
    assert.ok(rail);
    assert.equal(rail.getAttribute('aria-orientation'),'vertical');
    assert.equal(host.querySelector('header.journalinator-topbar'),null);
    assert.equal(host.querySelector('.jn-toolbar-fold'),null);
    assert.equal(host.querySelector('.jn-canvas-view-switch'),null);
    for (const selector of ['.journalinator-new','.journalinator-add-pin','.journalinator-sub-board',
      '.journalinator-laser','.journalinator-filters','.journalinator-selection-mode',
        '.jn-search-trigger','.journalinator-trash','.jn-view-menu']) {
      assert.ok(rail.querySelector(selector),selector);
    }
    assert.equal(rail.querySelector('.journalinator-fit'),null,'Fit is retired from the rail');
    assert.equal(host.querySelectorAll('.jn-canvas-history-actions').length,1);
      assert.equal(rail.querySelector('.jn-canvas-history-actions'),null);
      assert.ok(host.querySelector('.journalinator-root > .jn-canvas-history-actions .jn-canvas-undo'));
      assert.ok(host.querySelector('.journalinator-root > .jn-canvas-history-actions .jn-canvas-redo'));
    rail.getBoundingClientRect=()=>({left:0,right:64,top:0,bottom:750,width:64,height:750});
    const filters=rail.querySelector('.journalinator-filters');
    const panel=filters.querySelector('.journalinator-search-wrap');
    filters.getBoundingClientRect=()=>({left:8,right:56,top:600,bottom:634,width:48,height:34});
    panel.getBoundingClientRect=()=>({left:0,right:260,top:0,bottom:320,width:260,height:320});
    filters.open=true;filters.dispatchEvent(new Event('toggle'));
    assert.equal(panel.style.position,'fixed');assert.equal(panel.style.left,'72px');
    assert.ok(parseFloat(panel.style.top)+320<=window.innerHeight-8);
    // Foundry UI scaling creates a containing block for fixed elements.
    rail.getBoundingClientRect=()=>({left:400,right:528,top:100,bottom:750,width:128,height:650});
    panel.getBoundingClientRect=()=>({left:400,right:920,top:100,bottom:740,width:520,height:640});
    Object.defineProperty(panel,'offsetWidth',{configurable:true,value:260});
    Object.defineProperty(panel,'offsetHeight',{configurable:true,value:320});
    filters.dispatchEvent(new Event('toggle'));
    assert.equal(panel.style.left,'48px');
    assert.equal(panel.style.top,'10px');
    filters.open = false;
    rail.querySelector('.jn-search-trigger').click();
    assert.equal(rail.querySelector('.journalinator-filters').open, true);
    assert.equal(rail.querySelector('.journalinator-search-wrap').style.position,'fixed');
    rail.querySelector('.jn-search-trigger').click();
    assert.equal(rail.querySelector('.journalinator-filters').open, false);
    host.querySelector('.jn-canvas').dispatchEvent(new KeyboardEvent('keydown',{key:'k',ctrlKey:true,bubbles:true,cancelable:true}));
    assert.equal(rail.querySelector('.journalinator-filters').open, true);
    assert.equal(document.activeElement,rail.querySelector('.journalinator-search'));
  } finally { closeApp(app,host); }
});

test('hovering or interacting with a menu immediately dismisses the trigger tooltip', async () => {
  const calls = { clearPending: 0, deactivate: 0 };
  const tooltip = {
    element: null,
    clearPending() { calls.clearPending += 1; },
    deactivate() { calls.deactivate += 1; tooltip.element = null; }
  };
  game.tooltip = tooltip;
  const app = new JournalApp();
  app._onFirstRender();
  const { host } = await mount(app);
  app._onRender();
  try {
    const rail = host.querySelector('.journalinator-toolrail');
    const viewMenu = rail.querySelector('.jn-view-menu');
    const viewTrigger = viewMenu.querySelector('.jn-view-switch');
    const viewPanel = viewMenu.querySelector('.jn-view-panel');
    const searchMenu = rail.querySelector('.journalinator-filters');
    const searchTrigger = searchMenu.querySelector('.jn-search-trigger');
    const searchPanel = searchMenu.querySelector('.journalinator-search-wrap');
    const transferPanel = host.querySelector('.journalinator-transfer-send');
    assert.ok(viewTrigger.dataset.tooltip, 'the tooltip uses Foundry markup when available');
    assert.ok(searchTrigger.dataset.tooltip);
    assert.ok(transferPanel);

    tooltip.element = viewTrigger;
    viewTrigger.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
    assert.equal(calls.deactivate, 0, 'hovering inside the trigger keeps its tooltip');

    viewPanel.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
    assert.ok(calls.deactivate >= 1, 'entering the private/main desk menu dismisses its tooltip');
    assert.ok(calls.clearPending >= 1);

    tooltip.element = searchTrigger;
    const beforeSearch = calls.deactivate;
    searchPanel.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
    assert.ok(calls.deactivate > beforeSearch, 'entering the search menu dismisses its tooltip');

    tooltip.element = viewTrigger;
    const beforePointerDown = calls.deactivate;
    viewPanel.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    assert.ok(calls.deactivate > beforePointerDown, 'interacting with a menu dismisses the tooltip');

    tooltip.element = viewTrigger;
    const beforeTransfer = calls.deactivate;
    transferPanel.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
    assert.ok(calls.deactivate > beforeTransfer,
      'entering a transfer menu (including the incoming notes panel) dismisses the tooltip');
  } finally {
    delete game.tooltip;
    closeApp(app, host);
  }
});

test('left controls match the right control geometry and styling without reserving a blank strip',async()=>{
  const {readFileSync}=await import('node:fs');
  const style=document.createElement('style');
  style.textContent=readFileSync(new URL('../styles/journal/controls.css',import.meta.url),'utf8')
    + '\n' + readFileSync(new URL('../styles/toolrail.css',import.meta.url),'utf8');
  document.head.append(style);
  const app=new JournalApp();const {host}=await mount(app);
  try {
    const root=host.querySelector('.journalinator-root');
    const rail=host.querySelector('.journalinator-toolrail');
    assert.equal(window.getComputedStyle(root).paddingLeft,'0px');
    assert.equal(window.getComputedStyle(rail).flexDirection,'column');
    assert.equal(window.getComputedStyle(rail).position,'absolute');
    assert.equal(window.getComputedStyle(rail).width,'40px');
    const button=host.querySelector('.journalinator-sub-board');
    assert.equal(window.getComputedStyle(button).width,'32px');
    assert.equal(window.getComputedStyle(button).height,'32px');
    assert.equal(window.getComputedStyle(button).borderRadius,'7px');
    assert.equal(rail.querySelector('.jn-current-user'),null,'the player color badge is absent');
    const history=host.querySelector('.jn-canvas-history-actions');
    assert.equal(window.getComputedStyle(history).right,'13px');
    assert.equal(window.getComputedStyle(history).top,'12px');
  } finally { closeApp(app,host);style.remove(); }
});

for (const view of ['shared','private']) test(`${view}: contextual controls use the outer rail below history even with an older top rule`,async()=>{
  if(view==='private') await privateStore.createFor(gm);
  const app=new JournalApp();const {host}=await mount(app);
  const oldStyle=document.createElement('style');
  oldStyle.textContent='.jn-canvas .jn-note-controls,.jn-canvas .jn-floating-toolbar{top:12px!important}';
  document.head.append(oldStyle);
  try {
    if(view==='private') {app._setView('private');app._replaceHTML(await app._renderHTML(await app._prepareContext()),host);}
    const canvas=view==='private'?app._privateWorkspace().canvas:app._sharedCanvas();
    for(const panel of [canvas.selectionBar.element,canvas.floatingToolbar]) {
      assert.equal(panel.style.getPropertyPriority('top'),'important');
      assert.equal(window.getComputedStyle(panel).top,'auto','inner toolbar does not duplicate the rail offset');
      assert.ok(parseFloat(window.getComputedStyle(canvas.rightInspector.element).top)>=12+32+10,
        'the outer rail clears the complete history row and its gap');
    }
  } finally {oldStyle.remove();closeApp(app,host);}
});

for (const view of ['shared','private']) test(`${view}: every placement tool switches to every other tool in one real click`,async()=>{
  if(view==='private') await privateStore.createFor(gm);
  const app=new JournalApp();app._onFirstRender();const {host}=await mount(app);
  if(view==='private') {app._setView('private');app._replaceHTML(await app._renderHTML(await app._prepareContext()),host);}
  app._onRender();
  const canvas=view==='private'?app._privateWorkspace().canvas:app._sharedCanvas();
  const selectors={note:view==='private'?'.journalinator-private-new':'.journalinator-new',
    pin:view==='private'?'.journalinator-private-add-pin':'.journalinator-add-pin',
    board:'.journalinator-sub-board',laser:'.journalinator-laser'};
  const click=key=>{
    const button=host.querySelector(selectors[key]);
    const down=new MouseEvent('pointerdown',{button:0,bubbles:true,cancelable:true,detail:1});
    Object.defineProperties(down,{isPrimary:{value:true},pointerId:{value:1}});
    button.dispatchEvent(down);
    button.dispatchEvent(new MouseEvent('pointerup',{button:0,bubbles:true,cancelable:true,detail:1}));
    button.dispatchEvent(new MouseEvent('click',{button:0,bubbles:true,cancelable:true,detail:1}));
  };
  const state=()=>({note:canvas.notePlacement,pin:canvas.pinTool,board:canvas.visualBoards.armed,
    laser:host.querySelector('.journalinator-laser').getAttribute('aria-pressed')==='true'});
  try {
    for (const from of Object.keys(selectors)) for (const into of Object.keys(selectors)) {
      if(from===into) continue;
      app._topbar.prepareTool(canvas,'selection');
      click(from);click(into);
      assert.deepEqual(state(),Object.fromEntries(Object.keys(selectors).map(key=>[key,key===into])),`${from} -> ${into}`);
    }
    canvas.pinInteraction={mode:'thread',sourceRef:'stale'};
    click('board');
    assert.equal(canvas.pinInteraction,null,'a click-armed thread does not survive selecting another tool');
    app._topbar.prepareTool(canvas,'selection');click('board');
    host.querySelector('.journalinator-selection-mode > summary').click();
    assert.ok(Object.values(state()).every(value=>!value),'the selection tool also switches off placement in one click');
  } finally {await app._onClose();host.remove();}
});

