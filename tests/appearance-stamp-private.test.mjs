/**
 * Stage 5 private legacy-stamp cleanup.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter"
]) globalThis[key] = dom.window[key];
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.showdown = showdown;

const { installFoundry, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("StampPrivGM00000001", { isGM: true, name: "GM" });
installFoundry({ user: gm, users: [gm] });
foundry.applications = {
  api: {
    ApplicationV2: class {},
    DialogV2: {
      confirm: async () => true,
      prompt: async () => null,
      wait: async () => null
    }
  },
  apps: { FilePicker: class { render() {} } }
};
const { default: PrivateWorkspace } = await import("../scripts/app/private-workspace.mjs");

test("private removeLabel clears every legacy stamp attached to the note", async () => {
  const workspace = new PrivateWorkspace();
  workspace.workspace = {
    layout: {
      labels: {
        stamp1: { noteId: "n1", stamp: "sun-shield", corner: "top-left" },
        stamp2: { noteId: "n1", stamp: "compass", corner: "bottom-right" },
        text1: { noteId: "", text: "Keep me", x: 1, y: 2 }
      },
      cards: {}, pins: {}, pinLinks: {}, viewport: null
    }
  };
  workspace.persistWorkspace = async mutator => {
    mutator(workspace.workspace);
    return { ok: true };
  };

  const removed = await workspace.removeLabel("stamp1");

  assert.equal(removed, true);
  assert.deepEqual(Object.keys(workspace.workspace.layout.labels), ["text1"]);
  workspace.canvas.root.remove();
});
