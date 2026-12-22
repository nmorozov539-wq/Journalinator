import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { createLaserController } from "../scripts/app/journal-app/laser.mjs";
import { registerSocket } from "../scripts/socket/transport.mjs";
import { manifestCss } from "./style-files.mjs";

test("the laser shares board and visible control targets without activating them", async () => {
  const local = makeUser("local");
  const remote = { ...makeUser("remote"), color: "#123456" };
  const denied = makeUser("denied");
  const env = installFoundry({ user: local, users: [local, remote, denied] });
  const { shared } = await makeContainers(env);
  shared.testUserPermission = (user, level) => level === "OBSERVER" && user !== denied;
  registerSocket();

  const { window } = new JSDOM(`<main><div class="journalinator-root">
    <button class="journalinator-laser">Laser</button>
    <div class="jn-canvas jn-far-zoom">
      <div class="jn-world">
        <article class="jn-card" data-id="note1"><div class="jn-note-body">Note <input type="checkbox"></div></article>
        <div class="jn-pin" data-anchor-id="main" data-note-id="note1"></div>
        <div class="jn-visual-boards">
          <div class="jn-visual-board" data-board-id="board1"></div>
        </div>
        <div class="jn-board-names">
          <div class="jn-board-name" data-board-id="board1">Board One</div>
        </div>
      </div>
      <div class="jn-note-controls"><button data-action="send">Send</button></div>
    </div>
  </div></main>`);
  const { document } = window;
  const root = document.querySelector("main");
  const canvas = root.querySelector(".jn-canvas");
  const card = root.querySelector(".jn-card");
  const checkbox = card.querySelector("input");
  const pin = root.querySelector(".jn-pin");
  const boardEl = root.querySelector(".jn-visual-board");
  const boardName = root.querySelector(".jn-board-name");
  const button = root.querySelector("[data-action='send']");
  const laser = root.querySelector(".journalinator-laser");
  let hit, frame, now = 0, activated = 0, curveCount = 0;
  let view = "shared";
  let selected = ["note1"];
  let lineCount = 0;
  document.elementFromPoint = () => hit;
  Object.defineProperties(canvas, { clientWidth: { value: 500 }, clientHeight: { value: 400 } });
  window.HTMLCanvasElement.prototype.getContext = () => ({
    setTransform() {}, clearRect() {}, beginPath() {}, moveTo() {}, arc() {}, fill() {}, stroke() {},
    lineTo() { lineCount++; }, quadraticCurveTo() { curveCount++; }
  });
  const tick = time => {
    now = time;
    const run = frame;
    frame = null;
    run?.(now);
  };
  window.requestAnimationFrame = run => { frame = run; return 1; };
  window.cancelAnimationFrame = () => { frame = null; };
  Object.defineProperty(window.performance, "now", { value: () => now });
  for (const element of [card, boardEl, boardName, button]) {
    element.style.visibility = "visible";
    element.getClientRects = () => element.hidden ? [] : [{}];
  }
  button.addEventListener("click", () => activated++);
  const board = {
    root: canvas, world: canvas.querySelector(".jn-world"), cardEls: new Map([["note1", card]]),
    view: { x: 80, y: 0, k: 2 },
    viewport: { toWorld: (x, y) => ({ x: (x - 80) / 2, y: y / 2 }) },
    getSelectedNoteIds: () => selected,
    layout: { subBoards: { board1: { x: 0, y: 0, width: 300, height: 300, name: "Board One" } } },
    visualBoards: {
      deactivate() {},
      elements: new Map([["board1", boardEl]]),
      nameEls: new Map([["board1", boardName]])
    }
  };
  const controller = createLaserController({
    _currentView: () => view, _sharedCanvas: () => board, _privateWorkspace: () => ({ canvas: board })
  });
  const dispatch = (type, target, { x = 100, buttons = 1 } = {}) => {
    hit = target;
    const event = new window.MouseEvent(type, {
      bubbles: true, cancelable: true, clientX: x, clientY: 40, buttons, detail: 1
    });
    Object.defineProperties(event, { isPrimary: { value: true }, pointerId: { value: 1 } });
    target.dispatchEvent(event);
    return event;
  };

  try {
    controller.bind(root);
    dispatch("pointerdown", button);
    dispatch("pointerup", button, { buttons: 0 });
    dispatch("click", button);
    assert.equal(activated, 1);

    laser.click();
    assert.equal(laser.getAttribute("aria-pressed"), "true");
    assert.ok(dispatch("pointerdown", checkbox).defaultPrevented);
    tick(10);
    assert.ok(card.classList.contains("jn-laser-highlight"));
    assert.ok(card.style.getPropertyValue("--jn-laser-rings").includes("2.5px"));
    assert.ok(card.style.getPropertyValue("--jn-laser-rings").includes(local.color));
    const noteRings = card.style.getPropertyValue("--jn-laser-rings");
    assert.equal(checkbox.classList.contains("jn-laser-highlight"), false);
    assert.equal(boardEl.classList.contains("jn-laser-highlight"), false);
    assert.deepEqual(env.socketLog.at(-1), {
      channel: "module.fvtt-journalinator",
      message: { type: "laserPointer", boardId: shared.id, target: { kind: "board", x: 10, y: 20, noteId: "note1" } },
      options: { recipients: [remote.id] }
    });
    dispatch("pointermove", pin, { x: 120 });
    tick(55);
    assert.ok(lineCount > 0);
    assert.equal(env.socketLog.at(-1).message.target.noteId, "note1");
    assert.ok(card.classList.contains("jn-laser-highlight"));
    dispatch("pointermove", pin, { x: 140 });
    tick(56);
    assert.ok(curveCount > 0);
    assert.equal(env.socketLog.at(-1).message.target.noteId, "note1");
    dispatch("pointerup", card, { buttons: 0 });
    tick(60);
    assert.equal(card.classList.contains("jn-laser-highlight"), false);
    assert.equal(card.style.getPropertyValue("--jn-laser-color"), "");
    assert.ok(canvas.querySelector(".jn-laser-layer"));
    assert.equal(env.socketLog.at(-1).message.target, null);
    tick(560);
    assert.equal(canvas.querySelector(".jn-laser-layer"), null);

    dispatch("pointerdown", canvas);
    tick(562);
    assert.ok(boardEl.classList.contains("jn-laser-highlight"));
    assert.equal(boardEl.style.getPropertyValue("--jn-laser-rings"), noteRings);
    assert.ok(boardName.classList.contains("jn-laser-highlight"));
    dispatch("pointerup", canvas, { buttons: 0 });
    tick(564);
    assert.equal(boardEl.classList.contains("jn-laser-highlight"), false);
    assert.equal(boardName.classList.contains("jn-laser-highlight"), false);

    dispatch("pointerdown", button);
    tick(570);
    const packet = env.socketLog.at(-1).message;
    assert.equal(packet.target.kind, "control");
    dispatch("pointerup", button, { buttons: 0 });
    assert.ok(dispatch("click", button).defaultPrevented);
    assert.equal(activated, 1);
    tick(580);

    canvas.className = "jn-canvas jn-marker-zoom";
    env.deliver(packet, denied.id);
    tick(590);
    assert.equal(button.classList.contains("jn-laser-highlight"), false);
    env.deliver({ ...packet, boardId: "anotherBoard" }, remote.id);
    tick(595);
    assert.equal(button.classList.contains("jn-laser-highlight"), false);

    env.deliver(packet, remote.id);
    tick(600);
    assert.ok(button.style.getPropertyValue("--jn-laser-rings").includes(remote.color));
    button.parentElement.hidden = true;
    tick(610);
    assert.equal(button.classList.contains("jn-laser-highlight"), false);
    button.parentElement.hidden = false;
    selected = ["anotherNote"];
    tick(620);
    assert.equal(button.classList.contains("jn-laser-highlight"), false);
    selected = ["note1"];
    tick(630);
    assert.ok(button.classList.contains("jn-laser-highlight"));
    env.deliver({
      type: "laserPointer",
      boardId: shared.id,
      target: { kind: "board", x: 10, y: 20, noteId: null }
    }, remote.id);
    tick(640);
    assert.ok(boardEl.classList.contains("jn-laser-highlight"));
    assert.ok(boardEl.style.getPropertyValue("--jn-laser-rings").includes(remote.color));
    assert.ok(boardName.classList.contains("jn-laser-highlight"));
    env.deliver({ type: "laserPointer", boardId: shared.id, target: null }, remote.id);
    tick(650);
    assert.equal(boardEl.classList.contains("jn-laser-highlight"), false);
    assert.equal(boardName.classList.contains("jn-laser-highlight"), false);
    tick(1200);
    assert.equal(button.classList.contains("jn-laser-highlight"), false);

    const sent = env.socketLog.length;
    view = "private";
    controller.bind(root);
    assert.equal(laser.getAttribute("aria-pressed"), "false");
    laser.click();
    dispatch("pointerdown", card);
    tick(1210);
    assert.ok(card.classList.contains("jn-laser-highlight"));
    dispatch("pointerup", card, { buttons: 0 });
    assert.equal(env.socketLog.length, sent);
  } finally {
    controller.dispose();
    window.close();
  }
});

test("note laser highlights override the card's later box-shadow reset", () => {
  assert.match(
    manifestCss,
    /\.journalinator-root \.jn-card\.jn-laser-highlight\s*\{[^}]*box-shadow:\s*var\(--jn-laser-rings\)/s
  );
});
