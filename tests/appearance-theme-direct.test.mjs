import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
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

const surfacesReady = existsSync(new URL("../scripts/appearance/desk-surfaces.mjs", import.meta.url))
  && existsSync(new URL("../scripts/app/canvas/desk-surface.mjs", import.meta.url));
const skip = surfacesReady ? false : "18a desk surface modules are not present yet";

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("ThemeDirectGM001", { isGM: true, name: "GM" });
const player = makeUser("ThemeDirectPlay01", { name: "Player" });
const env = installFoundry({ user: gm, users: [gm, player] });
foundry.utils.cleanHTML = html => html;
foundry.applications = {
  api: {
    ApplicationV2: class {
      constructor() { this.element = null; }
      render() { return this; }
      close() { this.closed = true; return this; }
    },
    DialogV2: { confirm: async () => true, prompt: async () => null, wait: async () => null }
  },
  apps: { FilePicker: class { render() {} } }
};

const containers = await makeContainers(env);
const socket = await import("../scripts/socket.mjs");
socket.registerSocket();
const { reconcileDirectPermissions } = await import("../scripts/store/direct-permissions.mjs");
const { MODULE_ID, WRITE_MODE_DIRECT, WRITE_MODE_SETTING } = await import(
  "../scripts/store/write-mode.mjs");
await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
assert.equal((await reconcileDirectPermissions()).ok, true);

const { startAppearanceRuntime, disposeAppearanceRuntime } = await import(
  "../scripts/appearance/runtime.mjs");
const { AppearancePanel } = surfacesReady
  ? await import("../scripts/app/appearance-panel.mjs") : {};
const { applyVisualThemeSettingChange, setVisualTheme } = await import(
  "../scripts/app/visual-style.mjs");
const { SETTINGS } = await import("../scripts/appearance/types.mjs");

const layout = () => containers.shared.pages.get(containers.ids.layoutPage);

async function resetWorld() {
  layout().system.appearance = null;
  gm.active = true;
  game.user = gm;
  await game.settings.set(MODULE_ID, "visualStyle", "fantasy");
  await game.settings.set(MODULE_ID, "boardTheme", "stylized");
  await game.settings.set(MODULE_ID, SETTINGS.sharedInterface, null);
  await game.settings.set(MODULE_ID, SETTINGS.interfaceSnapshot, null);
  await game.settings.set(MODULE_ID, SETTINGS.preferences, null);
  await game.settings.set(MODULE_ID, SETTINGS.library, null);
  env.notifications.length = 0;
  env.socketLog.length = 0;
}

function warnings() {
  return env.notifications.filter(([kind]) => kind === "warn");
}

function mountPanel(api, { user = gm } = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const closes = [];
  const panel = new AppearancePanel({
    appearance: api,
    user,
    t: key => key,
    escape: value => String(value),
    onRequestClose: () => closes.push(true)
  });
  panel.mount(host);
  return { panel, host, closes };
}

test.afterEach(() => {
  disposeAppearanceRuntime();
  document.body.replaceChildren();
});

test("GM direct visual style switch writes only visualStyle, never shared appearance", { skip }, async () => {
  await resetWorld();
  const api = await startAppearanceRuntime();
  const beforeInterface = JSON.stringify(api.settings.read({ kind: "shared-interface" }).effectiveInput);
  const mounted = mountPanel(api);
  const { panel, host } = mounted;
  try {
    const root = document.createElement("div");
    root.dataset.jnVisualStyle = "fantasy";
    document.body.append(root);
    const events = [];
    const hookId = Hooks.on("journalinatorVisualThemeChanged", value => events.push(value));
    try {
      await setVisualTheme("standard", document);
      assert.equal(game.settings.get(MODULE_ID, "visualStyle"), "standard");
      assert.equal(root.dataset.jnVisualStyle, "standard");
      assert.deepEqual(events, ["standard"]);
      assert.equal(layout().system.appearance, null, "no shared background write");
      assert.equal(JSON.stringify(api.settings.read({ kind: "shared-interface" }).effectiveInput),
        beforeInterface, "no shared interface write");
      assert.equal(env.socketLog.length, 0, "direct style writes never relay");
      assert.equal(warnings().length, 0);

      await game.settings.set(MODULE_ID, "visualStyle", "fantasy");
      applyVisualThemeSettingChange("fantasy", document);
      assert.equal(game.settings.get(MODULE_ID, "visualStyle"), "fantasy");
      assert.equal(root.dataset.jnVisualStyle, "fantasy");
      assert.deepEqual(events, ["standard", "fantasy"]);
      assert.equal(layout().system.appearance, null);
      assert.equal(env.socketLog.length, 0);
      assert.equal(host.querySelector("[data-ap-theme]"), null, "desk menu has no style selector");
    } finally {
      Hooks.off("journalinatorVisualThemeChanged", hookId);
      root.remove();
    }
  } finally {
    panel.destroy();
    host.remove();
  }

  const reloaded = await startAppearanceRuntime();
  const reopened = mountPanel(reloaded);
  try {
    assert.equal(game.settings.get(MODULE_ID, "visualStyle"), "fantasy");
    assert.equal(reopened.host.querySelectorAll("[data-ap-desk-surface]").length, 10);
    assert.equal(reopened.host.querySelector("[data-ap-theme]"), null);
  } finally {
    reopened.panel.destroy();
    reopened.host.remove();
  }
});

test("local desk selection in direct mode writes no journals, settings, appearance or sockets", { skip }, async () => {
  await resetWorld();
  const api = await startAppearanceRuntime();
  const mounted = mountPanel(api);
  const { panel, host } = mounted;
  try {
    const beforeLayout = JSON.stringify(layout().system);
    const beforeInterface = JSON.stringify(api.settings.read({ kind: "shared-interface" }).effectiveInput);
    const beforePreferences = JSON.stringify(api.settings.read({ kind: "viewer", userId: gm.id }).effectiveInput);
    host.querySelector('[data-ap-desk-surface="kraft"]').click();
    const range = host.querySelector("[data-ap-vignette]");
    range.value = "70";
    range.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    assert.equal(host.querySelector("[data-ap-vignette-output]").textContent, "70%");
    assert.equal(host.querySelector("[data-ap-theme]"), null);
    assert.equal(JSON.stringify(layout().system), beforeLayout);
    assert.equal(JSON.stringify(api.settings.read({ kind: "shared-interface" }).effectiveInput), beforeInterface);
    assert.equal(JSON.stringify(api.settings.read({ kind: "viewer", userId: gm.id }).effectiveInput), beforePreferences);
    assert.equal(env.socketLog.length, 0);
    assert.equal(warnings().length, 0);
  } finally {
    panel.destroy();
    host.remove();
  }
});

test("direct scoped shared background writes as GM with no active GM and no warning", { skip }, async () => {
  await resetWorld();
  gm.active = false;
  const api = await startAppearanceRuntime();
  const socketsBefore = env.socketLog.length;
  try {
    const result = await api.settings.apply({
      target: { kind: "shared-background" },
      expectedRevision: 0,
      patch: {
        set: { background: { color: { type: "literal", value: "#101010" } } },
        unset: []
      }
    });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.equal(layout().system.appearance.revision, 1);
    assert.equal(layout().system.appearance.values.background.color.value, "#101010");
    assert.equal(env.socketLog.length, socketsBefore);
    assert.equal(warnings().length, 0);
    const reloaded = api.settings.read({ kind: "shared-background" });
    assert.equal(reloaded.revision, 1);
    assert.equal(reloaded.stored.background.color.value, "#101010");
  } finally {
    gm.active = true;
    game.user = gm;
  }
});

test("style-setting failure keeps the old style without appearance writes", { skip }, async () => {
  await resetWorld();
  await startAppearanceRuntime();
  const originalSet = game.settings.set;
  game.settings.set = async (moduleId, key, value) => {
    if (key === "visualStyle" && value === "standard") throw new Error("style setting denied");
    return originalSet(moduleId, key, value);
  };
  try {
    await assert.rejects(() => setVisualTheme("standard", document), /style setting denied/);
  } finally {
    game.settings.set = originalSet;
  }
  assert.equal(game.settings.get(MODULE_ID, "visualStyle"), "fantasy");
  assert.equal(layout().system.appearance, null);
});
