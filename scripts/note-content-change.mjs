/** A note body/save update has no appearance, graph or layout input. */
export function isNoteContentChange(page, changes) {
  if (page?.type !== "fvtt-journalinator.note" || !changes
      || typeof changes !== "object") return false;
  const keys = Object.keys(changes);
  if (!keys.some(key => key === "system" || key.startsWith("system."))) return false;
  const allowed = ["body", "revision", "updatedAt", "template", "lastSave",
    "saveClaims", "directHistory"];
  const systemKey = key => allowed.some(field => key === field
    || key.startsWith(`${field}.`) || key.startsWith(`${field}.-=`));
  return Object.entries(changes).every(([key, value]) => {
    if (key === "_id" || key === "_stats") return true;
    if (key === "system") return value && typeof value === "object"
      && Object.keys(value).length > 0 && Object.keys(value).every(systemKey);
    if (!key.startsWith("system.")) return false;
    return systemKey(key.slice(7));
  });
}
