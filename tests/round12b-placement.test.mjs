import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installFoundry, makeContainers, makeUser } from './fake-foundry.mjs';
import { reconcileDirectPermissions } from '../scripts/store/direct-permissions.mjs';
import { MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT } from '../scripts/store/write-mode.mjs';
import { dispatchDirect } from '../scripts/socket/direct.mjs';
import { importPrivateTransfer, findFreeSpot as findTransferSpot } from '../scripts/private-transfer.mjs';
import { placeNewMember } from '../scripts/visual-boards.mjs';
import { handleCreateNote } from '../scripts/socket/handlers/edit-session.mjs';
import { makePrivateNote, findFreeSpot as findPrivateSpot } from '../scripts/store/private-store/notes.mjs';
import { createSearchController } from '../scripts/app/journal-app/search.mjs';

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
      backgroundImage: null, tiltSeed: 0 }, x: 1600, y: 200
  }, alice.id);
  assert.equal(retry.type, 'noteCreated');
  assert.equal(retry.noteId, pages[0].id);
  assert.equal(layout.system.cards[retry.noteId].boardId, 'b');
  assert.equal(placeNewMember(layout.system.subBoards, layout.system.cards[retry.noteId],
    'cards', 'b'), 'b');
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
    // Text edits do not resolve placement or quietly repair an unrelated damaged membership.
    layout.system.subBoards = {};
    await dispatchDirect({ type: 'updateLabel', labelId: Object.keys(layout.system.labels)[0],
      text: 'Renamed', boardId: 'a' });
    assert.equal(label.text, 'Renamed');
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
  assert.throws(() => makePrivateNote({ body: 'Private', x: 1300, y: 200,
    strictPlacement: true, requestedBoardId: 'a',
    subBoards: { a: board(), b: board(1400) } }), /board.*cork/i);
});

test('bounded automatic placement refuses when every accepted point is occupied', () => {
  const cards = { existing: { x: 200, y: 200, sizing: {
    mode: 'manual', width: 220, minHeight: 120
  }, rotation: 0 } };
  const accept = spot => spot.x === 200 && spot.y === 200;
  assert.equal(findPrivateSpot(cards, 220, 120, 200, 200, 0, null, accept), null);
  assert.equal(findTransferSpot(cards, 220, 120, 200, 200, 0, { accept }), null);
});

test('Find retries an interrupted creation with one identity and gives the next creation a new one', async () => {
  const original = layout.update;
  const originalError = console.error;
  let interrupted = false;
  console.error = () => {};
  layout.update = async function (changes) {
    if (!interrupted && Object.keys(changes).some(key => key.startsWith('system.cards.'))) {
      interrupted = true;
      throw new Error('synthetic interruption');
    }
    return original.call(this, changes);
  };
  let position = { x: 200, y: 200 };
  const canvas = { newCardPosition: () => position, setDimMatch() {} };
  const host = { _query: 'Typed heading', _filterAuthors: new Set(), _layoutFilter: null,
    _currentView: () => 'shared', _sharedWritable: () => true,
    _sharedCanvas: () => canvas, _creation: {
      noteCreationAppearance: () => null, prepareCreationEdit: () => () => {}
    }, element: { querySelector: () => null }, _saveFindState() {} };
  const controller = createSearchController(host);
  const before = new Set([...containers.shared.pages].map(page => page.id));
  try {
    await controller.createFromSwitcher('Typed heading');
    const pending = [...containers.shared.pages].filter(page =>
      !before.has(page.id) && page.flags?.[MODULE_ID]?.creationRequest?.userId === alice.id);
    assert.equal(pending.length, 1);
    assert.equal(layout.system.cards[pending[0].id], undefined);
    position = { x: 1600, y: 200 };
    await controller.createFromSwitcher('Typed heading');
    assert.equal(layout.system.cards[pending[0].id].boardId, 'b');
    assert.equal(placeNewMember(layout.system.subBoards, layout.system.cards[pending[0].id],
      'cards', 'b'), 'b');
    assert.equal(pending[0].system.body, '# Typed heading');
    const requestId = pending[0].flags[MODULE_ID].creationRequest.id;
    const replay = await dispatchDirect({ type: 'createNote', requestId,
      body: '# Typed heading', layout: 'plain', skin: pending[0].system.skin,
      x: 200, y: 200 }, { expectReply: true });
    assert.equal(replay.noteId, pending[0].id);
    assert.equal(layout.system.cards[pending[0].id].boardId, 'b',
      'a completed retry never moves the saved card');
    await controller.createFromSwitcher('Typed heading');
    const created = [...containers.shared.pages].filter(page =>
      !before.has(page.id) && page.flags?.[MODULE_ID]?.creationRequest?.userId === alice.id);
    assert.equal(created.length, 2);
    assert.notEqual(created[0].flags[MODULE_ID].creationRequest.id,
      created[1].flags[MODULE_ID].creationRequest.id);
  } finally { layout.update = original; console.error = originalError; }
});

test('Find keeps typed input and request identity while panning from desk to cork', async () => {
  let position = { x: 1300, y: 200 };
  const canvas = { newCardPosition: () => position, setDimMatch() {} };
  const host = { _query: 'Pan destination', _filterAuthors: new Set(), _layoutFilter: null,
    _currentView: () => 'shared', _sharedWritable: () => true,
    _sharedCanvas: () => canvas, _creation: {
      noteCreationAppearance: () => null, prepareCreationEdit: () => () => {}
    }, element: { querySelector: () => null }, _saveFindState() {} };
  const controller = createSearchController(host);
  const before = new Set([...containers.shared.pages].map(page => page.id));
  gm.active = false;
  try {
    await controller.createFromSwitcher('Pan destination');
    assert.equal(host._query, 'Pan destination');
    assert.equal([...containers.shared.pages].filter(page => !before.has(page.id)).length, 0);
    position = { x: 1600, y: 250 };
    await controller.createFromSwitcher('Pan destination');
    const created = [...containers.shared.pages].filter(page => !before.has(page.id));
    assert.equal(created.length, 1);
    assert.equal(created[0].system.body, '# Pan destination');
    const card = layout.system.cards[created[0].id];
    assert.equal(card.boardId, 'b');
    assert.equal(placeNewMember(layout.system.subBoards, card, 'cards', 'b'), 'b');
    assert.equal(host._query, '');
  } finally { gm.active = true; }
});
