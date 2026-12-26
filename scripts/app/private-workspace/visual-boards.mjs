import { planBoardAction } from "../../visual-boards.mjs";
import { t } from "../../i18n.mjs";
import { save, anyNoteLockedByOther, pageOf } from "./persistence.mjs";
import { privateStore } from "../../store/private-store.mjs";

/** Keep private board changes inside the same captured-page, revision-checked write queue. */
export function visualBoardAction(ws, action) {
  const page = pageOf(ws);
  if (privateStore.assignmentProblem(page, game.user?.id)) return false;
  // Board actions can move/delete member notes; check the private coordinator locks, not the
  // shared lease mirror, including every affected note in the plan.
  const preview = action?.action
    ? planBoardAction(ws.workspace?.layout ?? {}, action, game.user.id, { isGM: game.user.isGM })
    : null;
  if (preview?.noteIds?.some(id => anyNoteLockedByOther(ws, [id]))) {
    ui.notifications?.warn(t("JN.Lock.LockedAction"));
    return false;
  }
  return save(ws, data => {
    if (privateStore.assignmentProblem(pageOf(ws), game.user?.id)) return false;
    const plan = planBoardAction(data.layout, action, game.user.id);
    if (!plan || anyNoteLockedByOther(ws, plan.noteIds)) return false;
    for (const [path,value] of Object.entries(plan.patch)) {
      const keys = path.split('.');
      const last = keys.pop();
      let target = data.layout;
      for (const key of keys) target = target[key] ??= {};
      if (last.startsWith('-=')) delete target[last.slice(2)];
      else target[last] = value;
    }
  });
}
