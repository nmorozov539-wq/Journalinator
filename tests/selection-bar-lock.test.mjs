import { test } from "node:test";
import assert from "node:assert/strict";
import { manifestCss } from "./style-files.mjs";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
for (const key of ["document", "window", "Node", "HTMLElement", "Event"]) {
  globalThis[key] = dom.window[key];
}

const { createSelectionBar } = await import("../scripts/app/selection-bar.mjs");
const t = key => key;

test("selected-note controls are the right-edge direct column, not a card-anchored toolbar", () => {
  const root = document.createElement("div");
  const card = document.createElement("div");
  card.className = "jn-card";
  card.dataset.id = "note-1";
  root.appendChild(card);
  document.body.appendChild(root);

  const bar = createSelectionBar({
    t,
    layerController: (() => {
      const button = document.createElement("button");
      button.className = "jn-note-control";
      button.dataset.action = "layer";
      return {
        button,
        element: document.createElement("div"),
        updateControl() {},
        close() {}
      };
    })()
  });
  root.appendChild(bar.element);
  bar.update({
    notes: [{ _id: "note-1", system: { layout: "plain" } }],
    lockedIds: ["note-1"],
    cards: {}
  });
  bar.position(card, root);

  assert.equal(bar.element.className, "jn-note-controls");
  assert.equal(bar.element.getAttribute("aria-orientation"), "vertical");
  assert.equal(bar.element.style.top, "", "CSS anchors the column to the canvas edge");
  assert.equal(bar.element.style.left, "", "the column is never positioned over a card");
  assert.deepEqual(
    [...bar.element.querySelectorAll(
      ":scope > .jn-note-control, :scope > .jn-note-control-wrap > .jn-note-control"
    )].map(button => button.dataset.action),
    ["material", "text", "layer", "stamp", "send", "history", "delete"]
  );
  assert.equal(bar.element.querySelector('[data-action="auto"]'), null, "stock Auto is not offered");
  assert.equal(bar.element.querySelector('[data-action="type"]'), null, "stock Type is not offered");
  assert.equal(bar.element.querySelector('[data-action="image"]'), null, "Add image belongs only to the note");
  assert.equal(bar.element.querySelector('[data-action="edit"]'), null);
  assert.equal(bar.element.querySelector('[data-action="appearance"]'), null);
  assert.equal(bar.element.querySelector('[data-action="more"]'), null);

  const css = manifestCss;
  const column = /\.jn-note-controls\s*\{([^}]*)\}/.exec(css);
  assert.ok(column, "the right-edge column rule exists");
  assert.match(column[1], /position:\s*absolute/);
  assert.match(column[1], /right:\s*13px/);
  assert.match(column[1], /flex-direction:\s*column/);
  assert.match(column[1], /width:\s*32px/);
  assert.doesNotMatch(column[1], /left:/, "the column is not anchored over the paper");

  const control = /\.jn-note-control\s*\{([^}]*)\}/.exec(css);
  assert.ok(control);
  assert.match(control[1], /height:\s*32px/, "toolbar controls meet the 32px pointer target");
  assert.match(control[1], /min-width:\s*32px/);
  assert.match(css, /\.jn-note-control:focus-visible\s*\{[^}]*outline:/s,
    "toolbar focus has its own visible ring");
  assert.match(css, /\.jn-note-control\.is-selected\s*\{[^}]*border-color:/s,
    "active Auto state uses a border/fill, not colour alone");
  const popover = /\.jn-note-popover\s*\{([^}]*)\}/.exec(css);
  assert.ok(popover);
  assert.match(popover[1], /max-height:/);
  assert.match(popover[1], /overflow:\s*hidden/, "only the content list scrolls");
  assert.match(css, /\.jn-note-popover\[data-side="right"\]/,
    "popovers flip to the right of the column when viewport space requires it");
});

test("the informational selection notice is click-through above a lock badge", () => {
  const css = manifestCss;
  const rule = /\.jn-selection-notice\s*\{([^}]*)\}/.exec(css);
  assert.ok(rule, "the selection notice rule exists");
  assert.match(rule[1], /pointer-events:\s*none/,
    "a badge beneath the notice still receives the Unlock click");
});

test("right-edge note and link columns take themed text ink in light themes", () => {
  const css = manifestCss;
  const toolbar = [...css.matchAll(/\.jn-floating-toolbar(?:\[hidden\])?(?:,\s*\.jn-floating-popover\[hidden\])?\s*\{([^}]*)\}/g)]
    .map(match => match[1])
    .find(block => /color\s*:/.test(block));
  assert.ok(toolbar, "the floating link toolbar colour rule exists");
  assert.match(toolbar, /color:\s*var\(--jn-text/,
    "link inspector icons must follow the interface text token, not fixed light ink");
  const columns = /\.jn-right-inspector :is\(\.jn-note-controls,\.jn-floating-toolbar\)\s*\{([^}]*)\}/.exec(css);
  assert.ok(columns, "the inspector binds both right-edge columns");
  assert.match(columns[1], /color:\s*var\(--jn-text/,
    "both right-edge columns share the inspector text colour");
});

test("manifest cascade keeps note/link buttons at left action geometry and flyout panels framed", () => {
  // CSS regression check only: actual Foundry host acceptance is a separate visual check.
  const fixture = new JSDOM(`<!doctype html><head><style>${manifestCss}</style></head><body>
    <div class="journalinator-root">
      <div class="journalinator-toolrail"><div class="jn-toolbar-tools"><button class="jn-toolbar-icon jn-rail-button"><i></i></button></div></div>
      <div class="jn-canvas"><div class="jn-canvas-viewport"></div><aside class="jn-right-inspector">
        <div class="jn-note-controls"><button class="jn-note-control"><i></i></button></div>
        <button class="jn-ft-btn"><i></i></button>
        <div class="jn-note-popover"><div class="jn-note-font-list"><button class="jn-ap-note-font-choice jn-note-font-row">
          <span class="jn-note-font-sample">Aa</span><span class="jn-note-font-name">Handwritten</span><span class="jn-check">✓</span>
        </button></div></div><div class="jn-floating-popover"></div><div class="jn-stamp-panel"></div>
        <div class="jn-note-effects-panel"><div class="jn-effects-warning">Caution, unfinished part</div></div>
      </aside></div>
    </div></body>`);
  const style = selector => fixture.window.getComputedStyle(fixture.window.document.querySelector(selector));
  const railButton = style('.jn-toolbar-icon');
  assert.equal(railButton.width, '32px');
  assert.equal(railButton.height, '32px');
  assert.equal(railButton.borderRadius, '7px');
  for (const selector of ['.jn-note-control', '.jn-ft-btn']) {
    const control = style(selector);
    assert.equal(control.width, '32px');
    assert.equal(control.height, '32px');
    assert.equal(control.borderRadius, '7px');
    assert.equal(control.justifyContent, 'center');
    const icon = style(`${selector} > i`);
    assert.equal(icon.margin, '0px');
    assert.equal(icon.width, '16px');
    assert.equal(icon.lineHeight, '1');
  }
  assert.equal(style('.jn-canvas-viewport').inset, '0');
  for (const selector of ['.jn-note-popover', '.jn-floating-popover']) {
    assert.equal(style(selector).borderRadius, '10px');
    assert.equal(style(selector).padding, '8px');
    assert.equal(style(selector).overflowY, 'auto');
  }
  assert.equal(style('.jn-stamp-panel').borderRadius, '10px');
  assert.equal(style('.jn-stamp-panel').padding, '8px');
  assert.equal(style('.jn-note-font-row').gridTemplateAreas, '"sample name check"');
  assert.equal(style('.jn-note-font-sample').overflow, 'visible', 'specimens are not clipped to hide bad metrics');
  assert.equal(style('.jn-effects-warning').pointerEvents, 'none');
  assert.equal(style('.jn-effects-warning').transform, 'rotate(-18deg)');
  fixture.window.close();
});
