import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of ["document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent", "MouseEvent",
  "InputEvent", "Range", "NodeFilter", "getSelection"]) {
  if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("PrivatePlacementGM01", { isGM: true });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env);
foundry.utils.cleanHTML = html => html;
foundry.applications = { api: {
  ApplicationV2: class { constructor() { this.element = null; } render() { return this; } close() { return this; } },
  DialogV2: { confirm: async () => true, prompt: async () => null, wait: async () => null }
}, apps: { FilePicker: class { render() {} } } };
const socket = await import("../scripts/socket.mjs");
socket.registerSocket();
const { startAppearanceRuntime, disposeAppearanceRuntime } = await import("../scripts/appearance/runtime.mjs");
const { default: JournalApp } = await import("../scripts/app/journal-app.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");
const { placeNewMember } = await import("../scripts/visual-boards.mjs");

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
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return false;
}

test('private toolbar and keyboard placement keep the clicked cork destination', async () => {
  await startAppearanceRuntime();
  const page = await privateStore.createFor(gm);
  const initial = privateStore.read(page);
  initial.layout.subBoards.second = { x: 1200, y: 0, width: 1200, height: 900,
    name: 'Second', createdBy: gm.id };
  await privateStore.save(page, initial, privateStore.flags(page).rev);
  const { app, host, redraw } = await mountApp();
  const oldSave = privateStore.save;
  let saves = 0;
  try {
    app._creation.setSelection({ type: 'entry', id: 'blank' });
    app._creation.setDefaultEnabled(true);
    app._setView('private');
    await redraw();
    const workspace = app._privateWorkspace();
    const canvas = workspace.canvas;
    const click = (x, y) => {
      const rect = canvas.root.getBoundingClientRect();
      canvas.root.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true,
        cancelable: true, button: 0,
        clientX: rect.left + canvas.view.x + x * canvas.view.k,
        clientY: rect.top + canvas.view.y + y * canvas.view.k }));
    };
    const armToolbar = () => host.querySelector('.journalinator-private-new').click();
    await new Promise(resolve => setTimeout(resolve, 300));
    privateStore.save = async (...args) => {
      if (args[0]?.id === page.id) saves++;
      return oldSave.apply(privateStore, args);
    };
    armToolbar();
    for (const [x, y] of [[-100, 200], [5, 200], [1190, 200]]) {
      click(x, y);
      assert.equal(canvas.notePlacement, true,
        'an invalid click keeps note placement armed');
      assert.equal(Object.keys(privateStore.read(page).notes).length, 0);
      assert.equal(saves, 0, 'invalid explicit clicks make no workspace write');
    }
    click(200, 200);
    assert.equal(canvas.notePlacement, true, 'a placed note leaves the Note tool armed');
    assert.equal(await waitFor(() => Object.keys(privateStore.read(page).notes).length === 1), true);
    let data = privateStore.read(page);
    let card = Object.values(data.layout.cards)[0];
    assert.equal(card.boardId, 'default');
    assert.equal(placeNewMember(data.layout.subBoards, card, 'cards', 'default'), 'default');
    await workspace.editor.close();
    canvas.cancelNotePlacement();

    const pointer = (x, y) => {
      const rect = canvas.root.getBoundingClientRect();
      canvas.root.dispatchEvent(new MouseEvent('pointermove', { bubbles: true,
        clientX: rect.left + canvas.view.x + x * canvas.view.k,
        clientY: rect.top + canvas.view.y + y * canvas.view.k }));
    };
    const key = () => canvas.root.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'n', code: 'KeyN', ctrlKey: true, bubbles: true, cancelable: true
    }));
    const savesBeforeKeyboard = saves;
    pointer(1190, 200);
    key();
    assert.equal(canvas.notePlacement, false, 'Ctrl/Cmd+N never arms placement');
    assert.equal(Object.keys(privateStore.read(page).notes).length, 1,
      'an off-board shortcut pointer creates nothing');
    pointer(1500, 200);
    key();
    assert.equal(canvas.notePlacement, false);
    assert.equal(await waitFor(() => Object.keys(privateStore.read(page).notes).length === 2), true);
    assert.equal(saves, savesBeforeKeyboard + 1);
    data = privateStore.read(page);
    card = Object.values(data.layout.cards).find(item => item.boardId === 'second');
    assert.ok(card);
    assert.equal(placeNewMember(data.layout.subBoards, card, 'cards', 'second'), 'second');
  } finally {
    privateStore.save = oldSave;
    app._creation.setDefaultEnabled(false);
    await app._onClose();
  }
});

