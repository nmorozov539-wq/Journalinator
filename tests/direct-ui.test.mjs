import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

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

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const { reconcileDirectPermissions, revokeDirectPermissions } = await import("../scripts/store/direct-permissions.mjs");

const gm = makeUser("DirectUIGM0000001", { isGM: true, name: "GM" });
const alice = makeUser("DirectUIAlice001", { name: "Alice" });
const env = installFoundry({ user: gm, users: [gm, alice] });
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
await makeContainers(env);
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
await reconcileDirectPermissions();

const { default: JournalApp } = await import("../scripts/app/journal-app.mjs");
const { renderShellHTML } = await import("../scripts/app/journal-app/shell.mjs");

/** Build the same view context the live app uses, then render its shell string. */
async function contextFor(user) {
  globalThis.game.user = user;
  const app = new JournalApp();
  const context = await app._prepareContext();
  const html = renderShellHTML({
    context,
    privateView: false,
    query: "",
    filterAuthors: new Set(),
    layoutFilter: null,
    selectionMode: false,
    excludeMainPins: false,
    sharedPinActive: false,
    privatePinActive: false,
    creationName: "Blank",
    creationSelectionId: "blank",
    viewMenuOpen: false,
    incomingCount: 0
  });
  return { context, html };
}

test("direct mode keeps the shared board writable with no GM and hides the offline banner", async () => {
  gm.active = false;
  const { context, html } = await contextFor(alice);
  assert.equal(context.gmOnline, false);
  assert.equal(context.directWrite, true);
  assert.equal(context.sharedWritable, true);
  assert.equal(html.includes("journalinator-offline-banner"), false);
});

test("revoked access with no GM remains read-only and shows the setup notice", async () => {
  game.user = gm;
  gm.active = true;
  await revokeDirectPermissions();
  game.user = alice;
  gm.active = false;
  const { context, html } = await contextFor(alice);
  assert.equal(context.gmOnline, false);
  assert.equal(context.sharedWritable, false);
  assert.equal(html.includes("journalinator-offline-banner"), true);
  assert.equal(html.includes(game.i18n.localize("JN.Direct.SetupNeeded")), true);
});
