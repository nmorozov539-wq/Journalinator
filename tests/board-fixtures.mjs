/** A deliberately roomy synthetic corkboard for tests about unrelated behavior. */
export const TEST_SUB_BOARDS = Object.freeze({ test: Object.freeze({
  x: -1000, y: -1000, width: 8192, height: 8192, name: "Fixture board", createdBy: "test"
}) });

export function makeNoteOnTestBoard(store, fields) {
  return store.makeNote({ subBoards: TEST_SUB_BOARDS, ...fields });
}

export function workspaceOnTestBoard(workspace) {
  return { ...workspace, layout: { ...workspace.layout, subBoards: TEST_SUB_BOARDS } };
}
