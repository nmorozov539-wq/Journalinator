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

test("a reused appearance bridge reattaches desk subscriptions after dispose without duplicate background callbacks", async () => {
  const { installFoundry, makeUser } = await import("./fake-foundry.mjs");
  const gm = makeUser("DeskBridgeGM00001", { isGM: true, name: "GM" });
  installFoundry({ user: gm, users: [gm], worldId: "desk-bridge-world" });
  const facade = {
    apiVersion: 1,
    interface: {
      bindRoot: () => ({ update() {}, dispose() {} })
    }
  };
  game.journalinator = { appearance: facade };
  const { createAppearanceBridge } = await import(
    "../scripts/app/journal-app/appearance-bridge.mjs");
  const { selectDeskSurface, setDeskVignette } = await import(
    "../scripts/app/journal-app/desk-preference.mjs");

  const root = document.createElement("div");
  const sharedCalls = [];
  const privateCalls = [];
  const sharedCanvas = {
    setAppearance(_appearance, background) { sharedCalls.push(background); }
  };
  const privateCanvas = {
    setAppearance(_appearance, background) { privateCalls.push(background); }
  };
  const host = {
    element: root,
    _sharedCanvas: () => sharedCanvas,
    _privateWorkspace: () => ({ canvas: privateCanvas })
  };
  const bridge = createAppearanceBridge(host);
  const context = {
    appearanceAvailable: true,
    themeObj: { id: "stylized", theme: {} }
  };
  const clearCalls = () => {
    sharedCalls.length = 0;
    privateCalls.length = 0;
  };

  bridge.bindRoot(root, context);
  bridge.bindRoot(root, context);
  clearCalls();

  selectDeskSurface("kraft");
  assert.equal(sharedCalls.length, 1, "surface change repaints the shared canvas once");
  assert.equal(privateCalls.length, 1, "surface change repaints the private canvas once");
  assert.equal(sharedCalls[0].id, "kraft");
  assert.equal(sharedCalls[0].vignette, 50);

  setDeskVignette("kraft", 73);
  assert.equal(sharedCalls.length, 2, "vignette-only change is still emitted to the background");
  assert.equal(privateCalls.length, 2);
  assert.equal(sharedCalls[1].id, "kraft");
  assert.equal(sharedCalls[1].vignette, 73);
  assert.equal(privateCalls[1].vignette, 73);

  bridge.dispose();
  clearCalls();
  selectDeskSurface("azure");
  assert.equal(sharedCalls.length, 0, "disposed bridge has no preference listener");
  assert.equal(privateCalls.length, 0);

  bridge.bindRoot(root, context);
  clearCalls();
  selectDeskSurface("chalk");
  assert.equal(sharedCalls.length, 1, "same bridge reattaches after dispose");
  assert.equal(privateCalls.length, 1);
  assert.equal(sharedCalls[0].id, "chalk");
  setDeskVignette("chalk", 17);
  assert.equal(sharedCalls.length, 2, "reused bridge still receives vignette-only updates");
  assert.equal(privateCalls.length, 2);
  assert.equal(sharedCalls[1].vignette, 17);

  bridge.bindRoot(root, context);
  clearCalls();
  setDeskVignette("chalk", 21);
  assert.equal(sharedCalls.length, 1, "rebinding does not duplicate subscriptions");
  assert.equal(privateCalls.length, 1);

  bridge.dispose();
  clearCalls();
  selectDeskSurface("night");
  assert.equal(sharedCalls.length, 0, "final dispose removes the subscription");
  assert.equal(privateCalls.length, 0);
});
