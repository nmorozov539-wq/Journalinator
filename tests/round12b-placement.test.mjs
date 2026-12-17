import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installFoundry, makeContainers, makeUser } from './fake-foundry.mjs';
import { reconcileDirectPermissions } from '../scripts/store/direct-permissions.mjs';
import { MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT } from '../scripts/store/write-mode.mjs';
import { dispatchDirect } from '../scripts/socket/direct.mjs';
import { importPrivateTransfer } from '../scripts/private-transfer.mjs';
import { placeNewMember } from '../scripts/visual-boards.mjs';
import { handleCreateNote } from '../scripts/socket/handlers/edit-session.mjs';
import { makePrivateNote } from '../scripts/store/private-store/notes.mjs';

const gm = makeUser('PlacementGM00001', { isGM: true });
const alice = makeUser('PlacementAlice01');
const env = installFoundry({ user: gm, users: [gm, alice] });
const containers = await makeContainers(env);
await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
assert.equal((await reconcileDirectPermissions()).ok, true);
game.user = alice;
const layout = containers.shared.pages.get(containers.ids.layoutPage);
const board = (x = 0) => ({ x, y: 0, width: 1200, height: 900, name: 'Board' });
beforeEach(() => {
  layout.system.subBoards = { a: board(), b: board(1400) };
  layout.system.cards = {};
  layout.system.pins = {};
  layout.system.labels = {};
});

const create = (requestId, x, y, boardId) => dispatchDirect({
  type: 'createNote', requestId, body: 'A new note', layout: 'plain',
  skin: { paper: 'amber', font: 'default', torn: false, backgroundImage: null, tiltSeed: 0 },
  x, y, ...(boardId ? { boardId } : {})
}, { expectReply: true });

test('ordinary player creates on cork without a GM and a retry keeps one page', async () => {
  gm.active = false;
  try {
    const before = env.socketLog.length;
    const result = await create('BoardCreateRequest01', 200, 200, 'a');
    assert.equal(result.type, 'noteCreated');
    assert.equal(layout.system.cards[result.noteId].boardId, 'a');
    const again = await create('BoardCreateRequest01', 200, 200, 'a');
    assert.equal(again.noteId, result.noteId);
    assert.equal(env.socketLog.length, before);
  } finally { gm.active = true; }
});

test('missing and stale explicit targets refuse creation before page write', async () => {
  const count = containers.shared.pages.size;
  assert.equal((await create('NoBoardCreate01', 1300, 200)).type, 'noteCreateRejected');
  assert.equal((await create('StaleBoardCreate01', 200, 200, 'b')).type, 'noteCreateRejected');
  assert.equal(containers.shared.pages.size, count);
});

test('interrupted card write keeps one receipt-bearing page and relay retry repairs it', async () => {
  const original = layout.update;
  const originalError = console.error;
  let failed = false;
  console.error = () => {};
  layout.update = async function (changes) {
    if (!failed && Object.keys(changes).some(key => key.startsWith('system.cards.'))) {
      failed = true;
      throw new Error('synthetic interruption');
    }
    return original.call(this, changes);
  };
  try {
    const first = await handleCreateNote(containers.shared, {
      type: 'createNote', requestId: 'InterruptedCreate01', body: 'Keep my text',
      layout: 'plain', skin: { paper: 'amber', font: 'default', torn: false,
        backgroundImage: null, tiltSeed: 0 }, x: 200, y: 200
    }, alice.id);
    assert.equal(first.type, 'noteCreateRejected');
  } finally { layout.update = original; console.error = originalError; }
  const pages = [...containers.shared.pages].filter(page =>
    page.flags?.[MODULE_ID]?.creationRequest?.id === 'InterruptedCreate01');
  assert.equal(pages.length, 1);
  assert.equal(layout.system.cards[pages[0].id], undefined);
  const retry = await handleCreateNote(containers.shared, {
    type: 'createNote', requestId: 'InterruptedCreate01', body: 'Keep my text',
    layout: 'plain', skin: { paper: 'amber', font: 'default', torn: false,
      backgroundImage: null, tiltSeed: 0 }, x: 200, y: 200
  }, alice.id);
  assert.equal(retry.type, 'noteCreated');
  assert.equal(retry.noteId, pages[0].id);
  assert.equal(layout.system.cards[retry.noteId].boardId, 'a');
});

test('import preflights a whole translated group and assigns destination-local owners', () => {
  const workspace = { notes: {}, layout: { cards: {}, labels: {}, pins: {}, pinLinks: {},
    subBoards: { a: board(), b: board(1400) } }, trash: [], history: {} };
  const note = { schemaVersion: 2, id: 'source', body: 'Source', revision: 0,
    layout: 'plain', skin: { paper: 'amber', font: 'default', torn: false },
    attachment: {}, links: [], authorId: alice.id, createdAt: 1, updatedAt: 1 };
  const transfer = { transferVersion: 2, notes: [{ note, card: {
    x: 200, y: 200, boardId: 'unrelated', autoSizeOrigin: { x: 320, y: 200 },
    sizing: { mode: 'manual', width: 240, minHeight: 120 }, rotation: 0,
    anchors: { main: { kind: 'main', x: .5, y: 0 } }, ports: ['right']
  }, pins: {}, labels: {} }], freePins: {} };
  const imported = importPrivateTransfer(workspace, transfer, alice.id,
    { placement: { x: 1550, y: 250 }, preserveRelative: true });
  const card = imported.workspace.layout.cards[imported.imported[0]];
  assert.equal(card.boardId, 'b');
  assert.equal(placeNewMember(imported.workspace.layout.subBoards, card, 'cards', card.boardId), 'b');
  assert.deepEqual(workspace.layout.cards, {});
  assert.throws(() => importPrivateTransfer(workspace, transfer, alice.id,
    { placement: { x: 1150, y: 250 }, preserveRelative: true }), /board.*cork/i);
  const mixed = { ...transfer, freePins: { loose: {
    noteId: '', x: 1250, y: 200, isDefault: false
  } } };
  assert.throws(() => importPrivateTransfer(workspace, mixed, alice.id,
    { placement: { x: 1550, y: 250 }, preserveRelative: true }), /board.*cork/i);
  assert.deepEqual(workspace.layout.pins, {});
});

test('direct pin and loose label callbacks write only valid board members', async () => {
  gm.active = false;
  try {
    const invalidPin = await dispatchDirect({ type: 'boardPinAction', action: {
      type: 'add', x: 1300, y: 200
    } }, { expectReply: true });
    assert.equal(invalidPin.type, 'pinRejected');
    assert.equal(Object.keys(layout.system.pins).length, 0);
    const pin = await dispatchDirect({ type: 'boardPinAction', action: {
      type: 'add', x: 200, y: 200, boardId: 'a'
    } }, { expectReply: true });
    assert.equal(pin.type, 'pinWrite');
    assert.equal(pin.status, 'applied');
    assert.equal(Object.values(layout.system.pins)[0].boardId, 'a');
    await dispatchDirect({ type: 'addLabel', x: 200, y: 250, text: 'Here' });
    const label = Object.values(layout.system.labels)[0];
    assert.equal(label.boardId, 'a');
    await dispatchDirect({ type: 'updateLabel', labelId: Object.keys(layout.system.labels)[0],
      x: 1600, y: 250 });
    assert.equal(label.boardId, 'b');
  } finally { gm.active = true; }
});

test('private creation selects cork after tilt and refuses a missing board', () => {
  const created = makePrivateNote({ body: 'Private', x: 200, y: 200,
    subBoards: { a: board() } });
  assert.equal(created.card.boardId, 'a');
  assert.equal(placeNewMember({ a: board() }, created.card, 'cards', 'a'), 'a');
  assert.throws(() => makePrivateNote({ body: 'Private', x: 200, y: 200,
    subBoards: {} }), /board.*cork/i);
});
