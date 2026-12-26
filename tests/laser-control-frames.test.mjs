import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { createLaserController } from "../scripts/app/journal-app/laser.mjs";
import { registerSocket } from "../scripts/socket/transport.mjs";

test("laser highlights right-panel buttons and selected left tools with unclipped overlay frames", () => {
  const local = makeUser("LaserFrameLocal01");
  local.color = "#12abef";
  const env = installFoundry({ user: local, users: [local] });
  makeContainers(env);
  registerSocket();

  const { window } = new JSDOM(`<main><div class="journalinator-root">
    <aside class="journalinator-topbar journalinator-toolrail">
      <button type="button" class="journalinator-laser jn-toolbar-icon jn-rail-button">Laser</button>
      <button type="button" class="journalinator-link jn-toolbar-icon jn-split-main on" aria-pressed="true" data-tool="link">Link</button>
    </aside>
    <div class="jn-canvas">
      <div class="jn-world"><article class="jn-card" data-id="note1"></article></div>
      <aside class="jn-right-inspector"><div class="jn-inspector-scroll">
        <div class="jn-note-controls">
          <button type="button" class="jn-note-control on" data-action="auto">Auto</button>
        </div>
      </div></aside>
    </div>
  </div></main>`);
  const { document } = window;
  const main = document.querySelector("main");
  const surface = document.querySelector(".journalinator-root");
  const canvas = document.querySelector(".jn-canvas");
  const card = document.querySelector(".jn-card");
  const laserButton = document.querySelector(".journalinator-laser");
  const selectedTool = document.querySelector(".journalinator-link");
  const rightButton = document.querySelector('.jn-note-control[data-action="auto"]');
  let hit = null;
  let frame = null;
  document.elementFromPoint = () => hit;
  for (const element of [card, laserButton, selectedTool, rightButton]) {
    element.style.visibility = "visible";
    element.getClientRects = () => [{}];
  }
  rightButton.getBoundingClientRect = () => ({
    left: 1100, top: 120, width: 32, height: 32, right: 1132, bottom: 152
  });
  selectedTool.getBoundingClientRect = () => ({
    left: 22, top: 120, width: 32, height: 32, right: 54, bottom: 152
  });
  laserButton.getBoundingClientRect = () => ({
    left: 22, top: 80, width: 32, height: 32, right: 54, bottom: 112
  });
  window.requestAnimationFrame = run => { frame = run; return 1; };
  window.cancelAnimationFrame = () => { frame = null; };
  const tick = time => {
    const run = frame;
    frame = null;
    run?.(time);
  };
  const board = {
    root: canvas,
    world: canvas.querySelector(".jn-world"),
    cardEls: new Map([["note1", card]]),
    view: { x: 0, y: 0, k: 1 },
    viewport: { toWorld: (x, y) => ({ x, y }) },
    getSelectedNoteIds: () => ["note1"],
    layout: { subBoards: {} },
    visualBoards: { deactivate() {}, elements: new Map(), nameEls: new Map() }
  };
  const controller = createLaserController({
    _currentView: () => "private",
    _sharedCanvas: () => board,
    _privateWorkspace: () => ({ canvas: board })
  });
  const pointer = (target, type, x = 100, y = 100, buttons = 1) => {
    const event = new window.MouseEvent(type, {
      bubbles: true, cancelable: true, clientX: x, clientY: y, buttons, detail: 1
    });
    Object.defineProperties(event, { isPrimary: { value: true }, pointerId: { value: 1 } });
    target.dispatchEvent(event);
    return event;
  };
  try {
    controller.bind(main);
    controller.toggle();
    assert.equal(controller.isArmed(), true);

    // Hovering a right-edge panel button while the laser pointer is held.
    hit = rightButton;
    pointer(rightButton, "pointerdown", 1110, 130);
    tick(10);
    assert.equal(rightButton.classList.contains("jn-laser-highlight"), true,
      "right-panel buttons receive the control highlight");
    const rightFrame = document.querySelector(".jn-laser-frames .jn-laser-frame");
    assert.ok(rightFrame, "the control highlight uses a fixed overlay frame");
    assert.match(rightFrame.style.boxShadow, /#12abef/i);
    assert.equal(rightFrame.style.left, "1100px");
    pointer(canvas, "pointerup", 1110, 130, 0);
    tick(20);

    // Start on canvas, then drag the pointer over the selected Link tool button.
    hit = card;
    pointer(card, "pointerdown", 100, 100);
    hit = selectedTool;
    pointer(selectedTool, "pointermove", 36, 130);
    tick(30);
    assert.equal(selectedTool.classList.contains("jn-laser-highlight"), true,
      "a selected left-rail tool can be highlighted");
    const leftFrame = document.querySelector(".jn-laser-frames .jn-laser-frame");
    assert.ok(leftFrame);
    assert.equal(leftFrame.style.left, "22px");
    assert.match(leftFrame.style.boxShadow, /#12abef/i);

    // The laser button itself is also a valid laser target.
    hit = laserButton;
    pointer(laserButton, "pointermove", 36, 95);
    tick(35);
    assert.equal(laserButton.classList.contains("jn-laser-highlight"), true,
      "the laser pointer button can be highlighted by the laser pointer");
    const laserFrame = document.querySelector(".jn-laser-frames .jn-laser-frame");
    assert.ok(laserFrame);
    assert.equal(laserFrame.style.left, "22px");
    assert.equal(laserFrame.style.top, "80px");
    assert.equal(selectedTool.classList.contains("jn-laser-highlight"), false,
      "the previous control highlight was cleared");

    pointer(canvas, "pointerup", 36, 95, 0);
    tick(40);
    assert.equal(document.querySelector(".jn-laser-frames"), null,
      "empty overlay layers are removed");
  } finally {
    controller.dispose();
    window.close();
  }
});

test("laser control frames are not subject to panel box-shadow overrides", () => {
  const interfaceCss = readFileSync(new URL("../styles/journal/interface-0113.css", import.meta.url), "utf8");
  assert.doesNotMatch(interfaceCss, /\.journalinator-root \.jn-laser-highlight\s*\{/,
    "the generic control box-shadow rule no longer loses to right-panel button rules");
  assert.match(interfaceCss, /\.journalinator-root \.jn-board-name\.jn-laser-highlight/);
  assert.match(interfaceCss, /\.journalinator-root \.jn-card\.jn-laser-highlight/);
});
