import { test } from "node:test";
import assert from "node:assert/strict";

import { pickImage, pickImagePath } from "../scripts/image-picker.mjs";

class FakePicker {
  static instances = [];
  constructor(options) {
    this.options = options;
    FakePicker.instances.push(this);
  }
  browse() { this.browsed = true; }
}

function fakeInput(value = "") {
  const events = [];
  return {
    value,
    events,
    focus() { this.focused = true; },
    select() { this.selected = true; },
    dispatchEvent(event) { events.push(event.type); return true; }
  };
}

test("pickImage uses the v14 FilePicker implementation and fills the input", () => {
  globalThis.foundry = { applications: { apps: { FilePicker: { implementation: FakePicker } } } };
  const input = fakeInput("worlds/w/old.png");
  pickImage(input);
  const picker = FakePicker.instances.at(-1);
  assert.equal(picker.options.type, "image");
  assert.equal(picker.options.current, "worlds/w/old.png");
  assert.equal(picker.browsed, true);
  picker.options.callback("modules/fvtt-journalinator/assets/cork.webp");
  assert.equal(input.value, "modules/fvtt-journalinator/assets/cork.webp");
  assert.deepEqual(input.events, ["change"]);
  assert.equal(input.focused, true);
});

test("pickImage falls back to the legacy global FilePicker", () => {
  globalThis.foundry = {};
  globalThis.FilePicker = FakePicker;
  try {
    const input = fakeInput();
    pickImage(input);
    const picker = FakePicker.instances.at(-1);
    assert.equal(picker.options.type, "image");
    assert.equal(picker.browsed, true);
    picker.options.close?.();
  } finally {
    delete globalThis.FilePicker;
  }
});

test("pickImage is a no-op when no picker exists or no input is given", () => {
  globalThis.foundry = {};
  assert.doesNotThrow(() => pickImage(fakeInput()));
  assert.doesNotThrow(() => pickImage(null));
});

test("pickImagePath resolves a trimmed direct picker value", async () => {
  globalThis.foundry = { applications: { apps: { FilePicker: { implementation: FakePicker } } } };
  const pending = pickImagePath();
  const picker = FakePicker.instances.at(-1);
  assert.equal(picker.options.type, "image");
  assert.equal(picker.options.current, "");
  picker.options.callback("  worlds/w/picked.webp  ");
  assert.equal(await pending, "worlds/w/picked.webp");
});

test("pickImagePath resolves null when the picker closes or is unavailable", async () => {
  globalThis.foundry = { applications: { apps: { FilePicker: { implementation: FakePicker } } } };
  const pending = pickImagePath();
  FakePicker.instances.at(-1).options.close();
  assert.equal(await pending, null);

  globalThis.foundry = {};
  delete globalThis.FilePicker;
  assert.equal(await pickImagePath(), null);
});

test("closing the native picker through its own close method clears picker-open state", async () => {
  const classes = new Set();
  globalThis.document = {
    body: {
      classList: {
        add: name => classes.add(name),
        remove: name => classes.delete(name)
      }
    }
  };
  class ClosingPicker extends FakePicker {
    close() { this.closed = true; }
  }
  globalThis.foundry = { applications: { apps: { FilePicker: { implementation: ClosingPicker } } } };
  try {
    const pending = pickImagePath();
    assert.equal(classes.has("jn-file-picker-open"), true);
    FakePicker.instances.at(-1).close();
    assert.equal(classes.has("jn-file-picker-open"), false,
      "closing through the picker instance clears the body class even without a close option callback");
    assert.equal(await pending, null, "closing through the picker instance resolves the picker promise");

    const input = fakeInput();
    pickImage(input);
    assert.equal(classes.has("jn-file-picker-open"), true);
    FakePicker.instances.at(-1).close();
    assert.equal(classes.has("jn-file-picker-open"), false);
    assert.equal(input.value, "");
  } finally {
    delete globalThis.document;
  }
});

test("a still-visible picker stays opaque until its window closes", async () => {
  const classes = new Set();
  globalThis.document = {
    body: {
      classList: {
        add: name => classes.add(name),
        remove: name => classes.delete(name)
      }
    }
  };
  class VisiblePicker extends FakePicker {
    constructor(options) {
      super(options);
      this.element = { isConnected: true };
    }
    close() {
      this.element.isConnected = false;
      this.closed = true;
    }
  }
  globalThis.foundry = { applications: { apps: { FilePicker: { implementation: VisiblePicker } } } };
  try {
    const pending = pickImagePath();
    const picker = FakePicker.instances.at(-1);
    picker.options.callback("worlds/w/still-open.webp");
    assert.equal(await pending, "worlds/w/still-open.webp");
    assert.equal(classes.has("jn-file-picker-open"), true,
      "the picker stays opaque while its window element is still attached");
    picker.close();
    assert.equal(classes.has("jn-file-picker-open"), false,
      "closing the still-visible picker clears the body class");

    const input = fakeInput();
    pickImage(input);
    const formPicker = FakePicker.instances.at(-1);
    formPicker.options.callback("worlds/w/form-open.webp");
    assert.equal(input.value, "worlds/w/form-open.webp");
    assert.equal(classes.has("jn-file-picker-open"), true);
    formPicker.close();
    assert.equal(classes.has("jn-file-picker-open"), false);
  } finally {
    delete globalThis.document;
  }
});

test("module-opened pickers mark the document so the pause blur stays scoped off", async () => {
  const { readFileSync } = await import("node:fs");
  const classes = new Set();
  globalThis.document = {
    body: {
      classList: {
        add: name => classes.add(name),
        remove: name => classes.delete(name)
      }
    }
  };
  try {
    globalThis.foundry = { applications: { apps: { FilePicker: { implementation: FakePicker } } } };

    const pathPending = pickImagePath();
    assert.equal(classes.has("jn-file-picker-open"), true,
      "the picker-open class is present while the native browser is open");
    FakePicker.instances.at(-1).options.callback("worlds/w/open.webp");
    assert.equal(await pathPending, "worlds/w/open.webp");
    assert.equal(classes.has("jn-file-picker-open"), false,
      "selecting an image clears the picker-open class");

    const closePending = pickImagePath();
    assert.equal(classes.has("jn-file-picker-open"), true);
    FakePicker.instances.at(-1).options.close();
    assert.equal(await closePending, null);
    assert.equal(classes.has("jn-file-picker-open"), false,
      "cancelling the picker clears the picker-open class");

    const input = fakeInput();
    pickImage(input);
    assert.equal(classes.has("jn-file-picker-open"), true);
    FakePicker.instances.at(-1).options.callback("worlds/w/form.webp");
    assert.equal(input.value, "worlds/w/form.webp");
    assert.equal(classes.has("jn-file-picker-open"), false);

    const failing = class { constructor() { throw new Error("picker failed"); } };
    globalThis.foundry = { applications: { apps: { FilePicker: { implementation: failing } } } };
    const originalError = console.error;
    console.error = () => {};
    try {
      assert.equal(await pickImagePath(), null);
    } finally {
      console.error = originalError;
    }
    assert.equal(classes.has("jn-file-picker-open"), false,
      "a failed picker constructor clears the picker-open class");
  } finally {
    delete globalThis.document;
  }

  const css = readFileSync(new URL("../styles/journal/core.css", import.meta.url), "utf8");
  const windowRule = css.match(/body\.jn-file-picker-open #file-picker\.application\s*\{([^}]*)\}/);
  assert.ok(windowRule, "the picker-open scope styles the native FilePicker window");
  assert.match(windowRule[1], /background-color:\s*var\(--color-cool-5/);
  const contentRule = css.match(
    /body\.jn-file-picker-open #file-picker\.application \.window-content\s*\{([^}]*)\}/
  );
  assert.ok(contentRule, "the picker-open scope targets the blurred window content");
  assert.match(contentRule[1], /backdrop-filter:\s*none/);
  assert.match(contentRule[1], /-webkit-backdrop-filter:\s*none/);
  const legacyRule = css.match(
    /body\.jn-file-picker-open \.filepicker\.application\s*\{([^}]*)\}/
  );
  assert.ok(legacyRule, "legacy and class-only picker windows share the opaque styling");
  assert.match(legacyRule[1], /backdrop-filter:\s*none/);
  const appRule = css.match(/#journalinator-app \.window-content\s*\{([^}]*)\}/);
  assert.ok(appRule, "the main Journalinator window opts out of Foundry's backdrop blur");
  assert.match(appRule[1], /background:/);
  assert.match(appRule[1], /backdrop-filter:\s*none/);
});
