import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import {
  bindingFromEvent, bindingMatches, findDuplicateBindings, normalizeBinding,
  preferencesWithOverrides, resolveActionBindings
} from "../scripts/app/actions/keybindings.mjs";
import { createActionRegistry } from "../scripts/app/actions/registry.mjs";
import { createActionDispatcher } from "../scripts/app/actions/dispatcher.mjs";
import { HiddenBindingEditor } from "../scripts/app/actions/editor.mjs";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
const doc = dom.window.document;
const linux = { platform: "Linux x86_64", maxTouchPoints: 0 };
const apple = { platform: "MacIntel", maxTouchPoints: 0 };

function key(key, code, extras = {}) {
  return { key, code, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, isComposing: false, repeat: false, ...extras };
}

test("bindings normalize the platform primary modifier and physical code with a key fallback", () => {
  assert.equal(bindingFromEvent(key("n", "KeyN", { ctrlKey: true }), linux).primary, true);
  assert.equal(bindingFromEvent(key("n", "KeyN", { metaKey: true }), apple).primary, true);
  assert.equal(bindingFromEvent(key("n", "KeyN", { metaKey: true }), linux), null);
  const stored = normalizeBinding({ primary: true, code: "KeyN", key: "n" });
  assert.equal(bindingMatches(stored, key("n", "KeyN", { ctrlKey: true }), linux), true);
  assert.equal(bindingMatches(stored, key("n", "", { ctrlKey: true }), linux), true, "key fallback");
  assert.equal(bindingMatches(stored, key("n", "KeyM", { ctrlKey: true }), linux), false);
  assert.equal(bindingMatches(stored, key("n", "KeyN", { ctrlKey: true, shiftKey: true }), linux), false);
});

test("version-1 overrides apply independently and a future preference version is preserved", () => {
  const defaults = { "a.one": [stored("KeyA", "a")], "b.two": [stored("KeyB", "b")] };
  const resolved = resolveActionBindings(defaults, {
    version: 1, overrides: { "a.one": [{ primary: false, code: "KeyX", key: "x" }], "future.id": [] }
  });
  assert.equal(resolved.bindings["a.one"][0].code, "KeyX");
  assert.equal(resolved.bindings["b.two"][0].code, "KeyB");
  assert.ok(resolved.unknownOverrides["future.id"]);
  const future = { version: 7, overrides: { anything: [stored("KeyQ", "q")] } };
  assert.deepEqual(preferencesWithOverrides(future, { "a.one": [] }), future);
});

test("exact duplicate chords are detected only in overlapping scopes", () => {
  const actions = [
    { id: "canvas.one", scope: "canvas" }, { id: "canvas.two", scope: "canvas" },
    { id: "editor.three", scope: "editor" }, { id: "global.four", scope: "global" }
  ];
  const binding = stored("KeyN", "n");
  const duplicates = findDuplicateBindings(actions, {
    "canvas.one": [binding], "canvas.two": [binding],
    "editor.three": [binding], "global.four": [binding]
  });
  const pairs = duplicates.map(item => item.actionIds.join("+"));
  assert.ok(pairs.includes("canvas.one+canvas.two"));
  assert.ok(pairs.includes("canvas.one+global.four"));
  assert.ok(!pairs.includes("canvas.one+editor.three"));
});

test("the hidden editor records, replaces, clears and resets overrides and refuses exact conflicts", () => {
  const registry = createActionRegistry([
    { id: "canvas.one", labelKey: "One", categoryKey: "Canvas", run: () => true, defaultBindings: [stored("KeyA", "a")] },
    { id: "canvas.two", labelKey: "Two", categoryKey: "Canvas", run: () => true, defaultBindings: [stored("KeyB", "b")] }
  ]);
  let saved = null;
  const editor = new HiddenBindingEditor({
    registry, document: doc, platform: linux,
    preferences: { version: 1, overrides: {} }, onChange: value => { saved = value; }
  });
  assert.equal(editor.element.hidden, true, "the editor is not mounted or exposed");
  assert.equal(editor.rows().length, 2);
  editor.beginRecording("canvas.one");
  assert.equal(editor.handleKeydown({
    key: "n", code: "KeyN", ctrlKey: true, shiftKey: false, altKey: false,
    isComposing: false, repeat: false, preventDefault() {}, stopPropagation() {}
  }), true);
  assert.equal(editor.overrides["canvas.one"][0].code, "KeyN");
  assert.equal(saved.version, 1);
  editor.beginRecording("canvas.two");
  assert.equal(editor.handleKeydown({
    key: "n", code: "KeyN", ctrlKey: true, shiftKey: false, altKey: false,
    isComposing: false, repeat: false, preventDefault() {}, stopPropagation() {}
  }), false, "duplicate chord is refused");
  assert.equal(editor.overrides["canvas.two"], undefined);
  editor.clear("canvas.one");
  assert.deepEqual(editor.overrides["canvas.one"], []);
  editor.reset();
  assert.deepEqual(editor.overrides, {});
  const future = new HiddenBindingEditor({
    registry, document: doc, platform: linux,
    preferences: { version: 9, overrides: { "canvas.one": [stored("KeyZ", "z")] } },
    t: (key, data) => key === "JN.Bindings.FutureVersion"
      ? `created by a newer version ${data.version}` : key
  });
  assert.equal(future.futureVersion, 9);
  assert.match(future.element.textContent, /newer version/);
});

test("the dispatcher runs one scoped command, skips repeats/typing/other windows and consumes synchronously", async () => {
  const root = doc.createElement("div");
  root.innerHTML = "<div class=\"canvas\" tabindex=\"0\"></div><textarea></textarea>";
  doc.body.append(root);
  const canvas = root.querySelector(".canvas");
  const calls = [];
  const registry = createActionRegistry([
    {
      id: "note.create", labelKey: "New", categoryKey: "Create", run: () => { calls.push("create"); return true; },
      defaultBindings: [stored("KeyN", "n")], available: () => true
    },
    {
      id: "canvas.delete", labelKey: "Delete", categoryKey: "Canvas", run: () => { calls.push("delete"); return true; },
      defaultBindings: [normalizeBinding({ primary: false, code: "Delete", key: "Delete" })],
      available: () => true
    },
    {
      id: "clipboard.copy", labelKey: "Copy", categoryKey: "Clipboard", run: () => { calls.push("copy"); return true; },
      defaultBindings: [stored("KeyC", "c")], nativeClipboard: true
    },
    {
      id: "search.open", labelKey: "Search", categoryKey: "Canvas", run: () => { calls.push("search"); return true; },
      defaultBindings: [stored("KeyK", "k")]
    }
  ]);
  const dispatcher = createActionDispatcher({
    registry,
    host: { element: root },
    getPreferences: () => ({ version: 1, overrides: {} }),
    platform: linux,
    document: doc
  });
  const event = new dom.window.KeyboardEvent("keydown", {
    key: "n", code: "KeyN", ctrlKey: true, bubbles: true, cancelable: true
  });
  canvas.dispatchEvent(event);
  await dispatcher.dispatch(event, { source: "keyboard" });
  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(calls, ["create"]);

  const repeat = new dom.window.KeyboardEvent("keydown", {
    key: "n", code: "KeyN", ctrlKey: true, repeat: true, bubbles: true, cancelable: true
  });
  canvas.dispatchEvent(repeat);
  await dispatcher.dispatch(repeat);
  assert.deepEqual(calls, ["create"], "repeat does not create twice");

  const typing = new dom.window.KeyboardEvent("keydown", {
    key: "n", code: "KeyN", ctrlKey: true, bubbles: true, cancelable: true
  });
  root.querySelector("textarea").dispatchEvent(typing);
  await dispatcher.dispatch(typing);
  assert.deepEqual(calls, ["create"], "typing fields keep native shortcuts");

  const outside = doc.createElement("input");
  doc.body.append(outside);
  const foreign = new dom.window.KeyboardEvent("keydown", {
    key: "k", code: "KeyK", ctrlKey: true, bubbles: true, cancelable: true
  });
  outside.dispatchEvent(foreign);
  await dispatcher.dispatch(foreign);
  assert.deepEqual(calls, ["create"], "Ctrl+K outside the app is untouched");

  const copy = new dom.window.KeyboardEvent("keydown", {
    key: "c", code: "KeyC", ctrlKey: true, bubbles: true, cancelable: true
  });
  canvas.dispatchEvent(copy);
  await dispatcher.dispatch(copy);
  assert.deepEqual(calls, ["create"], "native clipboard waits for the copy/cut event");

  const deletion = new dom.window.KeyboardEvent("keydown", {
    key: "Delete", code: "Delete", bubbles: true, cancelable: true
  });
  canvas.dispatchEvent(deletion);
  const pending = dispatcher.dispatch(deletion);
  assert.equal(deletion.defaultPrevented, true, "destructive keys are consumed before async work");
  await pending;
  assert.deepEqual(calls, ["create", "delete"]);

  const search = new dom.window.KeyboardEvent("keydown", {
    key: "k", code: "KeyK", ctrlKey: true, bubbles: true, cancelable: true
  });
  canvas.dispatchEvent(search);
  await dispatcher.dispatch(search);
  assert.deepEqual(calls, ["create", "delete", "search"]);
});

test("canvas shortcuts survive a removed focused control and stop after an outside click", async () => {
  doc.body.replaceChildren();
  const root = doc.createElement("div");
  const canvas = doc.createElement("div");
  canvas.tabIndex = 0;
  const button = doc.createElement("button");
  canvas.append(button);
  root.append(canvas);
  const outside = doc.createElement("div");
  outside.tabIndex = 0;
  doc.body.append(root, outside);

  let undos = 0;
  const registry = createActionRegistry([{
    id: "canvas.undo", labelKey: "Undo", categoryKey: "Canvas",
    defaultBindings: [stored("KeyZ", "z")],
    run: () => { undos += 1; return true; }
  }]);
  const dispatcher = createActionDispatcher({
    registry, host: { element: root }, getPreferences: () => ({ version: 1, overrides: {} }),
    platform: linux, document: doc
  });
  dispatcher.bind();
  try {
    button.focus();
    button.dispatchEvent(new dom.window.MouseEvent("pointerdown", { bubbles: true }));
    button.remove();
    assert.equal(doc.activeElement, doc.body, "removing the focused control returns focus to body");

    const afterDelete = new dom.window.KeyboardEvent("keydown", {
      key: "z", code: "KeyZ", ctrlKey: true, bubbles: true, cancelable: true
    });
    doc.body.dispatchEvent(afterDelete);
    assert.equal(afterDelete.defaultPrevented, true,
      "Ctrl+Z still reaches the canvas action after the focused control disappears");
    assert.equal(undos, 1);

    outside.dispatchEvent(new dom.window.MouseEvent("pointerdown", { bubbles: true }));
    const away = new dom.window.KeyboardEvent("keydown", {
      key: "z", code: "KeyZ", ctrlKey: true, bubbles: true, cancelable: true
    });
    doc.body.dispatchEvent(away);
    assert.equal(away.defaultPrevented, false, "a deliberate outside interaction releases the shortcut");
    assert.equal(undos, 1);
  } finally {
    dispatcher.dispose();
    doc.body.replaceChildren();
  }
});

function stored(code, key) {
  return normalizeBinding({ primary: true, code, key });
}

test("R6 an initially unbound action saved by the hidden editor dispatches and reloads", async () => {
  const root = doc.createElement("div");
  const canvas = doc.createElement("div");
  canvas.tabIndex = 0;
  root.append(canvas);
  doc.body.append(root);
  let invoked = 0;
  const registry = createActionRegistry([{
    id: "pin.toggle", labelKey: "Pin", categoryKey: "Create",
    defaultBindings: [], run: () => { invoked += 1; return true; }
  }]);
  let saved = { version: 1, overrides: {} };
  const editor = new HiddenBindingEditor({
    registry, document: doc, platform: linux,
    preferences: saved, onChange: value => { saved = value; }
  });
  editor.beginRecording("pin.toggle");
  editor.handleKeydown({
    key: "p", code: "KeyP", ctrlKey: false, shiftKey: false, altKey: false,
    isComposing: false, repeat: false, preventDefault() {}, stopPropagation() {}
  });
  assert.equal(saved.overrides["pin.toggle"][0].code, "KeyP");
  const reloaded = new HiddenBindingEditor({
    registry, document: doc, platform: linux, preferences: saved
  });
  assert.equal(reloaded.bindings()["pin.toggle"][0].code, "KeyP",
    "reload preserves the override for an initially unbound action");

  const dispatcher = createActionDispatcher({
    registry, host: { element: root }, getPreferences: () => saved,
    platform: linux, document: doc
  });
  const event = new dom.window.KeyboardEvent("keydown", {
    key: "p", code: "KeyP", bubbles: true, cancelable: true
  });
  canvas.dispatchEvent(event);
  await dispatcher.dispatch(event);
  assert.equal(event.defaultPrevented, true);
  assert.equal(invoked, 1);
});
