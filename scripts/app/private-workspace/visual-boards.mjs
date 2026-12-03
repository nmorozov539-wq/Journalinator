import { planBoardAction } from "../../visual-boards.mjs";
import { save } from "./persistence.mjs";

/** Keep private board changes inside the same captured-page, revision-checked write queue. */
export function visualBoardAction(ws, action) {
  return save(ws, data => {
    const plan = planBoardAction(data.layout, action, game.user.id, { isGM: game.user.isGM });
    if (!plan || plan.noteIds.some(id => ws.canvas.isNoteLocked(id))) return false;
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
