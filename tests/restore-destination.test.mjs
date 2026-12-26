import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { installFoundry, makeUser } from "./fake-foundry.mjs";

const user = makeUser("RestoreDestUser1", { name: "Owner" });
installFoundry({ user, users: [user] });

const {
  createRestoreDestinationControl, restoreBoardChoices, restoreFailureNoticeKey
} = await import("../scripts/app/restore-destination.mjs");
const { t } = await import("../scripts/i18n.mjs");

function board(x = 0, y = 0, width = 1200, height = 900, name = "Board") {
  return { x, y, width, height, name, createdBy: user.id };
}

function catalogue() {
  return {
    AlphaBoard000001: board(0, 0, 1200, 900, " Alpha "),
    BetaBoard000001: board(1400, 0, 1200, 900, "Beta"),
    SameAaBoard0001: board(2800, 0, 1200, 900, "Same"),
    SameBbBoard0002: board(4200, 0, 1200, 900, "Same"),
    EvilBoard000001: board(5600, 0, 1200, 900, 'Zed <img src=x onerror=alert(1)> & "q"'),
    "bad id": board(7000, 0, 1200, 900, "Bad id"),
    BlankName000001: board(8400, 0, 1200, 900, "   "),
    LongName0000001: board(9800, 0, 1200, 900, "x".repeat(101)),
    SmallBoard00001: board(11200, 0, 10, 900, "Small")
  };
}

test("restore board choices include only valid named boards, sorted with duplicate ID suffixes", () => {
  const choices = restoreBoardChoices(catalogue());
  assert.deepEqual(choices.map(choice => [choice.id, choice.label]), [
    ["AlphaBoard000001", "Alpha"],
    ["BetaBoard000001", "Beta"],
    ["SameAaBoard0001", "Same · SameAa"],
    ["SameBbBoard0002", "Same · SameBb"],
    ["EvilBoard000001", 'Zed <img src=x onerror=alert(1)> & "q"']
  ]);
  assert.deepEqual(choices[0].center, { x: 600, y: 450 });
  assert.deepEqual(restoreBoardChoices(null), []);
});

test("restore destination control renders one escaped labeled select with default original option", () => {
  const control = createRestoreDestinationControl(catalogue());
  const dom = new JSDOM(`<div>${control.markup}</div>`);
  const root = dom.window.document;
  const label = root.querySelector("label.jn-trash-restore-to");
  assert.ok(label, "standard label wraps the select");
  assert.match(label.textContent, new RegExp(t("JN.Trash.RestoreTo")));
  const selects = root.querySelectorAll("select");
  assert.equal(selects.length, 1, "one destination select");
  const select = root.querySelector("select.jn-trash-destination");
  assert.equal(select, selects[0]);
  assert.deepEqual([...select.options].map(option => [option.value, option.textContent]), [
    ["", t("JN.Trash.OriginalBoard")],
    ["AlphaBoard000001", "Alpha"],
    ["BetaBoard000001", "Beta"],
    ["SameAaBoard0001", "Same · SameAa"],
    ["SameBbBoard0002", "Same · SameBb"],
    ["EvilBoard000001", 'Zed <img src=x onerror=alert(1)> & "q"']
  ]);
  assert.equal(root.querySelector("img"), null, "malicious board name is escaped");
  assert.equal(control.markup.includes("<img"), false);
});

test("selected destination stays explicit when its board moves or disappears", () => {
  const boards = catalogue();
  const control = createRestoreDestinationControl(boards);
  assert.equal(control.destinationFor(""), null, "empty default keeps original behavior");
  assert.deepEqual(control.destinationFor("BetaBoard000001"), {
    destination: { boardId: "BetaBoard000001", point: { x: 2000, y: 450 } }
  });
  const moved = {
    ...boards,
    BetaBoard000001: board(3000, 1000, 1200, 900, "Beta")
  };
  assert.deepEqual(control.destinationFor("BetaBoard000001", moved), {
    destination: { boardId: "BetaBoard000001", point: { x: 3600, y: 1450 } }
  });
  const stale = control.destinationFor("BetaBoard000001", {
    AlphaBoard000001: boards.AlphaBoard000001
  });
  assert.ok(stale?.destination, "a deleted selected board is never treated as the default");
  assert.equal(stale.destination.boardId, "BetaBoard000001");
  assert.deepEqual(stale.destination.point, { x: 2000, y: 450 });
  const injected = control.destinationFor("InjectedBoard001", boards);
  assert.ok(injected?.destination, "an unrendered selected value is never ignored");
  assert.equal(injected.destination.boardId, "InjectedBoard001");
  assert.equal(Number.isFinite(injected.destination.point.x), false);
});

test("restore failure notices distinguish no board from placement failures", () => {
  const boards = catalogue();
  assert.equal(restoreFailureNoticeKey("missingBoard", boards), "JN.Trash.ChooseBoard");
  assert.equal(restoreFailureNoticeKey("invalidDestination", boards), "JN.Trash.ChooseBoard");
  assert.equal(restoreFailureNoticeKey("offBoard", boards), "JN.Trash.ChooseBoard");
  assert.equal(restoreFailureNoticeKey("noSpace", boards), "JN.Trash.ChooseBoard");
  assert.equal(restoreFailureNoticeKey("invalidCard", boards), "JN.Trash.ChooseBoard");
  assert.equal(restoreFailureNoticeKey("missingBoard", {}), "JN.Trash.NoBoard");
  assert.equal(restoreFailureNoticeKey("noSpace", {
    SmallBoard00001: boards.SmallBoard00001,
    BlankName000001: boards.BlankName000001
  }), "JN.Trash.NoBoard");
  for (const reason of ["locked", "forbidden", "storage-failed", "incompatible", "conflict", null]) {
    assert.equal(restoreFailureNoticeKey(reason, boards), null, `${reason} is not mislabeled`);
  }
});
