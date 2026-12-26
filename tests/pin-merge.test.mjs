import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { pinRef } from "../scripts/board-pins.mjs";
import { requestWrite } from "../scripts/socket.mjs";
import { readLinks } from "../scripts/board/link-store.mjs";
import { planPinMerge } from "../scripts/board/pin-merge.mjs";

const gm = makeUser("GM00000000000001", { isGM: true });
const env = installFoundry({ user: gm, users: [gm] });
const containers = await makeContainers(env);
const main = { kind: "main", x: 0.5, y: 0 };
const minor = { kind: "minor", x: 0.25, y: 0 };
const card = x => ({ x, y: 0, width: 200, height: 100, anchors: { main, minor } });
const pin = (x, y) => ({ noteId: "", x, y, isDefault: false });

async function note() {
  return JournalEntryPage.create({
    name: "Test", type: "fvtt-journalinator.note", system: { body: "# Test", authorId: gm.id }
  }, { parent: containers.shared });
}

test('a main pin cannot be consumed by merging',()=>{
  const layout={cards:{a:card(0),b:card(300)},pins:{},pinLinks:{}};
  const live=new Map(['a','b'].map(id=>[id,{attachment:{mainPinEnabled:true}}]));
  const notes=new Map([['a',[]],['b',[]]]);
  assert.equal(planPinMerge({layout,live,notes,source:pinRef('a'),target:pinRef('b')}),null);
  assert.equal(planPinMerge({layout,live,notes,source:pinRef('a'),target:pinRef('b','minor')}),null);
});

test('ordinary minor pin merging keeps main pins available',()=>{
  const layout={cards:{a:{...card(0),anchors:{main,minor}},b:card(300)},pins:{},pinLinks:{}};
  const live=new Map(['a','b'].map(id=>[id,{attachment:{mainPinEnabled:true}}]));
  const notes=new Map([['a',[]],['b',[]]]);
  const plan=planPinMerge({layout,live,notes,source:pinRef('a','minor'),target:pinRef('b')});
  assert.ok(plan);
  assert.equal(plan.from.main,false);
  assert.ok(layout.cards.a.anchors.main);
});
