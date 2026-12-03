import { planBoardAction } from "../../visual-boards.mjs";
import { layoutPage, unlockedOrReject } from "../core.mjs";

/** One authoritative, serialized layout write for the surface and all contained members. */
export async function handleVisualBoard(shared, message, senderUserId) {
  const actor = game.users.get(senderUserId);
  const layout = layoutPage(shared);
  if (!actor || !layout) return false;
  const plan = planBoardAction(layout.system, message, senderUserId, { isGM: actor.isGM });
  if (!plan || (plan.noteIds.length && !unlockedOrReject(plan.noteIds, senderUserId))) return false;
  await layout.update(Object.fromEntries(Object.entries(plan.patch).map(([key,value]) => [`system.${key}`,value])));
  return true;
}
