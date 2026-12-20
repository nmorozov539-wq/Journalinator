import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";

const surfacesReady = existsSync(new URL("../scripts/appearance/desk-surfaces.mjs", import.meta.url))
  && existsSync(new URL("../scripts/app/canvas/desk-surface.mjs", import.meta.url));

test("Appearance opens the curated desk panel and switches live without renders or writes", {
  skip: surfacesReady ? false : "18a desk surface modules are not present yet"
}, async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><body></body>", {
    pretendToBeVisual: true, url: "http://localhost/"
  });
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
  const gm = makeUser("DeskWiringGM0001", { isGM: true, name: "GM" });
  const player = makeUser("DeskWiringPl0001", { name: "Player" });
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
      DialogV2: { confirm: async () => true, prompt: async () => null, wait: async () => null }
    },
    apps: { FilePicker: class { render() {} } }
  };

  const socket = await import("../scripts/socket.mjs");
  socket.registerSocket();
  const { startAppearanceRuntime, disposeAppearanceRuntime } = await import("../scripts/appearance/runtime.mjs");
  const { resolveDeskInterface } = await import("../scripts/appearance/desk-surfaces.mjs");
  const { readDeskPreference, deskPreferenceKey } = await import("../scripts/app/journal-app/desk-preference.mjs");
  const { default: JournalApp } = await import("../scripts/app/journal-app.mjs");
  const { buildImageDialog } = await import("../scripts/app/image-dialog.mjs");

  await startAppearanceRuntime();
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

  let dialog = null;
  try {
    const details = host.querySelector(".journalinator-appearance");
    assert.ok(details);
    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    const panel = details.querySelector(".jn-ap-panel.jn-ap-menu");
    assert.ok(panel);
    const swatches = [...panel.querySelectorAll("[data-ap-desk-surface]")];
    assert.deepEqual(swatches.map(button => button.dataset.apDeskSurface), [
      "night", "graphite", "ink", "ember", "wood",
      "chalk", "museum", "linen", "kraft", "azure"
    ]);
    assert.deepEqual(swatches.map(button => button.querySelector(".jn-ap-swatch-name")?.textContent),
      ["Night", "Graphite", "Ink", "Ember", "Wood", "Chalk", "Museum", "Linen", "Kraft", "Azure"]);
    assert.equal(panel.querySelectorAll(".jn-ap-swatch-grid").length, 2);
    assert.equal(swatches[0].getAttribute("aria-pressed"), "true");
    assert.equal(panel.querySelector("[data-ap-vignette]").getAttribute("min"), "0");
    assert.equal(panel.querySelector("[data-ap-vignette]").getAttribute("max"), "100");
    assert.equal(panel.querySelector("[data-ap-vignette-output]").textContent, "0%");
    for (const retired of [
      "[data-ap-preset]", "[data-ap-tab]", '[data-ap-action="scene"]',
      '[data-ap-action="follow"]', ".jn-ap-follow", '[data-ap-canvas-preset]',
      '[data-ap-action="new"]', '[data-ap-swatch-role]', "[data-ap-theme]",
      ".jn-ap-theme", "select"
    ]) {
      assert.equal(panel.querySelector(retired), null, `${retired} is retired`);
    }
    assert.equal(panel.querySelectorAll("canvas[data-ap-desk-swatch]").length, 10);

    const root = host.querySelector(".journalinator-root");
    const canvas = host.querySelector(".jn-canvas");
    const accentOf = id => {
      const value = resolveDeskInterface(id);
      return value?.tokens?.accent ?? value?.accent;
    };
    assert.equal(root.style.getPropertyValue("--jn-ap-accent"), accentOf("night"));
    const flyoutHost = details.querySelector(".jn-ap-host");
    flyoutHost.style.left = "123px";
    panel.querySelector('[data-ap-desk-surface="night"]')
      .dispatchEvent(new dom.window.Event("focusin", { bubbles: true }));
    assert.equal(flyoutHost.style.left, "123px",
      "focus inside the open desk menu does not reposition the flyout");
    flyoutHost.style.removeProperty("left");
    const viewBefore = JSON.stringify(app._sharedCanvas().view);
    const rendersBefore = { count: 0 };
    const baseRender = app.render;
    app.render = (...args) => { rendersBefore.count += 1; return baseRender(...args); };
    const socketBefore = env.socketLog.length;
    const themeBefore = game.settings.get("fvtt-journalinator", "boardTheme");

    const kraft = panel.querySelector('[data-ap-desk-surface="kraft"]');
    kraft.click();
    const selected = panel.querySelector('[data-ap-desk-surface="kraft"]');
    assert.equal(selected.getAttribute("aria-pressed"), "true");
    assert.equal(root.style.getPropertyValue("--jn-ap-accent"), accentOf("kraft"));
    assert.equal(panel.querySelector("[data-ap-vignette]").value, "50");
    assert.equal(panel.querySelector("[data-ap-vignette-output]").textContent, "50%");
    assert.equal(readDeskPreference().surface, "kraft");

    const dialogAppearance = buildImageDialog({ t: key => key });
    dialog = dialogAppearance;
    assert.equal(dialogAppearance.element.style.getPropertyValue("--jn-ap-accent"), accentOf("kraft"));

    const range = panel.querySelector("[data-ap-vignette]");
    range.value = "80";
    range.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    assert.equal(panel.querySelector("[data-ap-vignette-output]").textContent, "80%");
    assert.equal(readDeskPreference().vignettes.kraft, 80);
    assert.equal(readDeskPreference({ worldId: game.world.id, userId: game.user.id }).vignettes.kraft, 80);
    assert.ok(globalThis.localStorage.getItem(deskPreferenceKey(game.world.id, game.user.id)));

    panel.querySelector('[data-ap-desk-surface="night"]').click();
    assert.equal(panel.querySelector("[data-ap-vignette-output]").textContent, "0%");
    assert.equal(root.style.getPropertyValue("--jn-ap-accent"), accentOf("night"));
    assert.equal(dialogAppearance.element.style.getPropertyValue("--jn-ap-accent"), accentOf("night"));
    panel.querySelector('[data-ap-desk-surface="kraft"]').click();
    assert.equal(panel.querySelector("[data-ap-vignette-output]").textContent, "80%");

    assert.equal(rendersBefore.count, 0, "desk switches never rerender the app");
    assert.equal(JSON.stringify(app._sharedCanvas().view), viewBefore, "camera is preserved");
    assert.equal(canvas.dataset.jnAppearance, "on");
    assert.equal(env.socketLog.length, socketBefore, "no relay/socket write");
    assert.equal(game.settings.get("fvtt-journalinator", "boardTheme"), themeBefore,
      "underlying note/card/link theme is independent");
    dialogAppearance.close();
    dialog = null;
    assert.equal(dialogAppearance.element.style.getPropertyValue("--jn-ap-accent"), "");

    details.open = false;
    details.dispatchEvent(new dom.window.Event("toggle"));
    assert.equal(details.querySelector(".jn-ap-panel"), null, "closing removes the panel");
    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    const reopened = details.querySelector(".jn-ap-panel");
    assert.ok(reopened, "reopening the same app instance mounts a fresh panel");
    reopened.querySelector('[data-ap-desk-surface="chalk"]').click();
    assert.equal(reopened.querySelector('[data-ap-desk-surface="chalk"]').getAttribute("aria-pressed"), "true");
    assert.equal(root.style.getPropertyValue("--jn-ap-accent"), accentOf("chalk"));
    assert.equal(rendersBefore.count, 0, "reopened desk controls still switch live without rerender");
  } finally {
    try { dialog?.close(); } catch { /* already closed */ }
    app._onClose();
    host.remove();
    disposeAppearanceRuntime();
  }
});
