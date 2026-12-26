import { test } from "node:test";
import assert from "node:assert/strict";
import { preflightHistoryPlacement } from "../scripts/board/history-placement.mjs";

const board = (x = 0, y = 0, width = 1200, height = 900, name = "Board") => ({
  x, y, width, height, name, createdBy: "user-1"
});

const card = (extra = {}) => ({
  x: 100, y: 100, boardId: "a",
  sizing: { mode: "manual", width: 240, minHeight: 140 },
  rotation: 0,
  autoSizeOrigin: { x: 220, y: 100 },
  ...extra
});

const change = (path, before, after) => ({ path, before, after });

function layout(overrides = {}) {
  return {
    subBoards: { a: board(), b: board(1400, 0) },
    cards: {},
    pins: {},
    labels: {},
    ...overrides
  };
}

function projected(current, changes) {
  const next = structuredClone(current);
  for (const item of changes) {
    const parts = Array.isArray(item.path) ? item.path : String(item.path).split(".");
    const key = parts.pop();
    let node = next;
    for (const part of parts) node = node[part] ??= {};
    if (item.after === undefined) delete node[key];
    else node[key] = structuredClone(item.after);
  }
  return next;
}

function check(current, changes) {
  return preflightHistoryPlacement({
    current,
    next: projected(current, changes),
    changes
  });
}

test("unrelated unassigned and damaged records never block a scoped delta", () => {
  const current = layout({
    cards: {
      moved: card(),
      unassigned: { x: 9999, y: 9999 },
      damaged: { x: 100, y: 100, boardId: "missing" }
    }
  });
  const movedAfter = { ...current.cards.moved, x: 120 };
  const changes = [
    change(`cards.moved.x`, 100, 120),
    change("labels.loose.x", 30, 40),
    change("subBoards.a.name", "Board", "Renamed")
  ];
  current.labels = { loose: { x: 30, y: 30, boardId: "a" } };
  const result = check(current, changes);
  assert.equal(result.ok, true);
  assert.notEqual(current.cards.unassigned.boardId, "a", "preflight never adopts a board");
  assert.equal(movedAfter.x, 120);

  const damagedLabel = layout({
    labels: { loose: { text: "Old", x: 9999, y: 9999, boardId: "a" } }
  });
  assert.equal(check(damagedLabel, [new_test_change("labels.loose")]).ok, true);
});

function new_test_change(path) {
  return change(path, { text: "Old", x: 9999, y: 9999, boardId: "a" },
    { text: "New", x: 9999, y: 9999, boardId: "a" });
}

test("touched unassigned records stay workable without gaining a board", () => {
  const current = layout({ cards: { loose: { x: 9999, y: 9999 } } });
  const result = check(current, [
    change("cards.loose.x", 9999, 40),
    change("pins.pin.x", 1, 2)
  ]);
  assert.equal(result.ok, true);
});

test("assigned cards need a current valid board and their real pin on cork", () => {
  const valid = layout({ cards: { n: card() } });
  assert.equal(check(valid, [change("cards.n.x", 100, 110)]).ok, true);

  const offBoard = layout({ cards: { n: card({ autoSizeOrigin: { x: 10, y: 100 } }) } });
  assert.equal(check(offBoard, [change("cards.n.x", 100, 110)]).reason, "offBoard");

  const missing = layout({ cards: { n: card({ boardId: "gone" }) } });
  assert.equal(check(missing, [change("cards.n.x", 100, 110)]).reason, "missingBoard");

  const resized = layout({ cards: { n: card({ autoSizeOrigin: { x: 1100, y: 100 } }) } });
  const resizedNext = projected(resized, [
    change("cards.n.x", 100, 100),
    change("subBoards.a.width", 1200, 1000)
  ]);
  assert.equal(preflightHistoryPlacement({
    current: resized,
    next: resizedNext,
    changes: [
      change("cards.n.x", 100, 100),
      change("subBoards.a.width", 1200, 1000)
    ]
  }).reason, "offBoard");
});

test("card sizing and tilt use the real main pin when no auto origin is stored", () => {
  const tilted = card({
    x: 1000, y: 20, rotation: 90, autoSizeOrigin: undefined
  });
  const current = layout({ cards: { n: card({ ...tilted, rotation: 0 }) } });
  assert.equal(check(current, [change("cards.n.rotation", 0, 90)]).reason, "offBoard");
  const withOrigin = layout({ cards: { n: card({ ...tilted, autoSizeOrigin: { x: 1120, y: 20 } }) } });
  assert.equal(check(withOrigin, [change("cards.n.rotation", 0, 90)]).ok, true);
});

test("loose pins and labels validate their board point; attached items follow their note", () => {
  const current = layout({
    pins: {
      loose: { x: 200, y: 200, noteId: "", boardId: "a" },
      attached: { x: 0.5, y: 0.5, noteId: "n", boardId: "gone" }
    },
    labels: {
      loose: { x: 250, y: 250, noteId: "", boardId: "a" },
      attached: { x: 0, y: 0, noteId: "n", boardId: "gone" }
    }
  });
  assert.equal(check(current, [change("pins.loose.x", 200, 210)]).ok, true);
  assert.equal(check(current, [change("labels.loose.x", 250, 260)]).ok, true);
  assert.equal(check(current, [change("pins.loose.x", 200, 5)]).reason, "offBoard");
  assert.equal(check(current, [change("labels.loose.y", 250, 5)]).reason, "offBoard");
  assert.equal(check(current, [
    change("pins.attached.x", 0.5, 0.25),
    change("labels.attached.text", "x", "y")
  ]).ok, true, "attached items are not independently board-checked");
});

test("changing board assignment must land on the new board and cannot unassign", () => {
  const current = layout({ cards: { n: card() } });
  assert.equal(check(current, [change("cards.n.boardId", "a", "b")]).reason, "offBoard");
  const moved = card({ x: 1500, y: 100, autoSizeOrigin: { x: 1620, y: 100 }, boardId: "b" });
  assert.equal(check(current, [change("cards.n", current.cards.n, moved)]).ok, true);
  const unassigned = { ...current.cards.n, boardId: undefined };
  assert.equal(check(current, [change("cards.n", current.cards.n, unassigned)]).reason, "missingBoard");
});

test("board create validates bounds, overlap, name, ownership shape and count", () => {
  const current = layout();
  const created = board(2800, 0, 1200, 900, "C");
  assert.equal(check(current, [change("subBoards.c", undefined, created)]).ok, true);
  const overlapping = board(1000, 0, 1200, 900, "Overlap");
  assert.equal(check(current, [change("subBoards.c", undefined, overlapping)]).reason, "boardOverlap");
  const out = board(100001, 0, 1200, 900, "Out");
  assert.equal(check(current, [change("subBoards.c", undefined, out)]).reason, "invalidBoard");
  const tooSmall = board(2800, 0, 479, 900, "Small");
  assert.equal(check(current, [change("subBoards.c", undefined, tooSmall)]).reason, "invalidBoard");
  const badName = board(2800, 0, 1200, 900, " ");
  assert.equal(check(current, [change("subBoards.c", undefined, badName)]).reason, "invalidBoard");
  const badOwner = { ...created, createdBy: 7 };
  assert.equal(check(current, [change("subBoards.c", undefined, badOwner)]).reason, "invalidBoard");
});

test("board move and resize accept exact translations and reject stranded or colliding geometry", () => {
  const current = layout({
    subBoards: { a: board(), b: board(1400, 0) },
    cards: { n: card({ x: 0, y: 100, autoSizeOrigin: { x: 30, y: 100 } }) }
  });
  const movedBoard = board(100, 0);
  const movedCard = {
    ...current.cards.n, x: 100, autoSizeOrigin: { x: 130, y: 100 }
  };
  const good = [
    change("subBoards.a.x", 0, 100),
    change("cards.n.x", 0, 100),
    change("cards.n.autoSizeOrigin", { x: 30, y: 100 }, { x: 130, y: 100 })
  ];
  const nextGood = structuredClone(current);
  nextGood.subBoards.a = movedBoard;
  nextGood.cards.n = movedCard;
  assert.equal(preflightHistoryPlacement({ current, next: nextGood, changes: good }).ok, true);

  const strandedBoard = board(100, 0);
  const nextStranded = structuredClone(current);
  nextStranded.subBoards.a = strandedBoard;
  assert.equal(preflightHistoryPlacement({
    current, next: nextStranded, changes: [change("subBoards.a.x", 0, 100)]
  }).reason, "membershipChanged", "a member left behind refuses board motion");

  const nextNewOccupant = structuredClone(nextGood);
  nextNewOccupant.cards.newcomer = card({ x: 0, y: 100, autoSizeOrigin: { x: 10, y: 100 } });
  assert.equal(preflightHistoryPlacement({
    current, next: nextNewOccupant, changes: good
  }).reason, "membershipChanged", "a newly added member is never stranded");

  const nextOverlap = structuredClone(current);
  nextOverlap.subBoards.a = board(400, 0);
  assert.equal(preflightHistoryPlacement({
    current, next: nextOverlap, changes: [change("subBoards.a.x", 0, 400)]
  }).reason, "boardOverlap");

  const nextResize = structuredClone(current);
  nextResize.subBoards.a = board(0, 0, 1000, 900);
  nextResize.cards.n = card({ autoSizeOrigin: { x: 1100, y: 100 } });
  assert.equal(preflightHistoryPlacement({
    current: { ...current, cards: { n: card({ autoSizeOrigin: { x: 1100, y: 100 } }) } },
    next: nextResize,
    changes: [change("subBoards.a.width", 1200, 1000)]
  }).reason, "offBoard");
});

test("board delete refuses any member in the projected layout", () => {
  const empty = layout();
  assert.equal(check(empty, [change("subBoards.b", empty.subBoards.b, undefined)]).ok, true);

  for (const [kind, item] of [
    ["cards", card({ boardId: "b" })],
    ["pins", { x: 1500, y: 100, noteId: "", boardId: "b" }],
    ["labels", { x: 1500, y: 100, noteId: "", boardId: "b" }]
  ]) {
    const occupied = layout({ [kind]: { member: item } });
    assert.equal(check(occupied, [
      change("subBoards.b", occupied.subBoards.b, undefined)
    ]).reason, "occupiedBoard", kind);
  }

  const attached = layout({
    pins: { attached: { x: 0.5, y: 0.5, noteId: "n", boardId: "b" } },
    labels: { stamp: { x: 0, y: 0, noteId: "n", boardId: "b" } }
  });
  assert.equal(check(attached, [
    change("subBoards.b", attached.subBoards.b, undefined)
  ]).ok, true, "attached items do not occupy a board");
});

test("only actual changed boards are geometry-checked and malformed input is harmless", () => {
  const current = layout({
    cards: { damaged: card({ boardId: "a", autoSizeOrigin: { x: 5, y: 5 } }) }
  });
  const next = structuredClone(current);
  next.subBoards.a = { ...current.subBoards.a, name: "Renamed" };
  assert.equal(preflightHistoryPlacement({
    current, next, changes: [change("subBoards.a.name", "Board", "Renamed")]
  }).ok, true, "renaming does not reject a damaged member");
  assert.equal(preflightHistoryPlacement({ current: null, next, changes: [] }).ok, true);
  assert.equal(preflightHistoryPlacement({ current, next: current, changes: [] }).ok, true);
});

function smallMoveCase() {
  const moved = layout({
    subBoards: { a: board(40, 30), b: board(1400, 0) },
    cards: { n: card({ x: 140, y: 130, autoSizeOrigin: { x: 240, y: 130 } }) },
    pins: { p: { x: 440, y: 430, noteId: "", boardId: "a" } },
    labels: { l: { x: 540, y: 530, noteId: "", boardId: "a" } }
  });
  const original = structuredClone(moved);
  original.subBoards.a = board(0, 0);
  original.cards.n = card({ x: 100, y: 100, autoSizeOrigin: { x: 200, y: 100 } });
  original.pins.p = { x: 400, y: 400, noteId: "", boardId: "a" };
  original.labels.l = { x: 500, y: 500, noteId: "", boardId: "a" };
  const changes = [
    change("subBoards.a.x", 0, 40),
    change("subBoards.a.y", 0, 30),
    change("cards.n.x", 100, 140),
    change("cards.n.y", 100, 130),
    change("cards.n.autoSizeOrigin", { x: 200, y: 100 }, { x: 240, y: 130 }),
    change("pins.p.x", 400, 440),
    change("pins.p.y", 400, 430),
    change("labels.l.x", 500, 540),
    change("labels.l.y", 500, 530)
  ];
  return { current: moved, next: original, changes };
}

test("small board moves refuse new cards, loose pins or loose labels even inside both corks", () => {
  for (const [kind, item] of [
    ["cards", card({ x: 300, y: 300, autoSizeOrigin: { x: 300, y: 300 }, boardId: "a" })],
    ["pins", { x: 300, y: 300, noteId: "", boardId: "a" }],
    ["labels", { x: 300, y: 300, noteId: "", boardId: "a" }]
  ]) {
    const testCase = smallMoveCase();
    assert.equal(preflightHistoryPlacement(testCase).ok, true, "recorded members translate");
    testCase.current[kind].newMember = structuredClone(item);
    testCase.next[kind].newMember = structuredClone(item);
    assert.equal(preflightHistoryPlacement(testCase).reason, "membershipChanged", kind);
    delete testCase.current[kind].newMember;
    delete testCase.next[kind].newMember;
    assert.equal(preflightHistoryPlacement(testCase).ok, true, `${kind} removed again allows retry`);
  }
});

test("board moves refuse a reassigned recorded member and a member left behind inside overlap", () => {
  const reassigned = smallMoveCase();
  reassigned.current.cards.n = card({
    x: 1600, y: 300, autoSizeOrigin: { x: 1720, y: 300 }, boardId: "b"
  });
  reassigned.next.cards.n = structuredClone(reassigned.current.cards.n);
  assert.equal(preflightHistoryPlacement(reassigned).reason, "membershipChanged");

  const removed = smallMoveCase();
  delete removed.current.cards.n;
  delete removed.next.cards.n;
  assert.equal(preflightHistoryPlacement(removed).reason, "membershipChanged");

  const behind = smallMoveCase();
  behind.current.cards.n = card({ x: 100, y: 100, autoSizeOrigin: { x: 200, y: 100 } });
  behind.next.cards.n = card({ x: 100, y: 100, autoSizeOrigin: { x: 200, y: 100 } });
  assert.equal(preflightHistoryPlacement(behind).reason, "boardTranslation");
});

test("fractional board movement accepts translated members but refuses reassigned peers", () => {
  const current = layout({
    subBoards: { a: board(0.3, 0), b: board(1400, 0) },
    cards: {
      n: card({
        x: 1500.3, y: 100, boardId: "b",
        autoSizeOrigin: { x: 1620.3, y: 100 }
      })
    }
  });
  const next = structuredClone(current);
  next.subBoards.a = board(0.1, 0);
  next.cards.n.x = 1500.1;
  next.cards.n.autoSizeOrigin = { x: 1620.1, y: 100 };
  const changes = [
    change("subBoards.a.x", 0.1, 0.3),
    change("cards.n.x", 1500.1, 1500.3),
    change("cards.n.autoSizeOrigin", { x: 1620.1, y: 100 }, { x: 1620.3, y: 100 })
  ];
  assert.notEqual(0.3 - 0.1, 1500.3 - 1500.1, "the fractional deltas differ only by float noise");
  assert.equal(preflightHistoryPlacement({ current, next, changes }).reason,
    "membershipChanged", "a reassigned member must not be translated by a stale board move");

  const ownCurrent = layout({
    subBoards: { a: board(0.3, 0), b: board(1400, 0) },
    cards: {
      n: card({
        x: 100.3, y: 100, boardId: "a",
        autoSizeOrigin: { x: 220.3, y: 100 }
      })
    }
  });
  const ownNext = structuredClone(ownCurrent);
  ownNext.subBoards.a = board(0.1, 0);
  ownNext.cards.n.x = 100.1;
  ownNext.cards.n.autoSizeOrigin = { x: 220.1, y: 100 };
  const ownChanges = [
    change("subBoards.a.x", 0.1, 0.3),
    change("cards.n.x", 100.1, 100.3),
    change("cards.n.autoSizeOrigin", { x: 220.1, y: 100 }, { x: 220.3, y: 100 })
  ];
  assert.equal(preflightHistoryPlacement({
    current: ownCurrent, next: ownNext, changes: ownChanges
  }).ok, true, "actual board members translate with the fractional delta");
});

test("resize-from-edge moves the board origin while member positions stay fixed", () => {
  const current = layout({
    subBoards: { a: board(200, 0, 1000, 900), b: board(1400, 0) },
    cards: { n: card({ x: 560, y: 300, autoSizeOrigin: { x: 680, y: 300 } }) }
  });
  const next = structuredClone(current);
  next.subBoards.a = board(0, 0, 1200, 900);
  assert.equal(preflightHistoryPlacement({
    current,
    next,
    changes: [
      change("subBoards.a.x", 0, 200),
      change("subBoards.a.width", 1200, 1000)
    ]
  }).ok, true, "edge resize is not treated as a translation move");
  assert.equal(preflightHistoryPlacement({
    current: { ...current, subBoards: { ...current.subBoards, a: board(0, 0) } },
    next: current,
    changes: [
      change("subBoards.a.x", 0, 200),
      change("subBoards.a.width", 1200, 1000)
    ]
  }).ok, true);
});

test("missing-board no-op convergence refuses any record still pointed at that board", () => {
  const empty = layout();
  const changes = [change("subBoards.c", board(2800, 0), undefined)];
  assert.equal(preflightHistoryPlacement({
    current: empty, next: structuredClone(empty), changes
  }).ok, true, "already-deleted empty board converges");

  const occupied = layout({ cards: { n: card({ boardId: "c" }) } });
  assert.equal(preflightHistoryPlacement({
    current: occupied, next: structuredClone(occupied), changes
  }).reason, "missingBoard");

  const attached = layout({
    pins: { attached: { x: 0.5, y: 0.5, noteId: "n", boardId: "c" } }
  });
  assert.equal(preflightHistoryPlacement({
    current: attached, next: structuredClone(attached), changes
  }).reason, "missingBoard", "missing board with attached member fails closed");
});
