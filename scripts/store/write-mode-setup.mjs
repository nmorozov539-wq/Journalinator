import { MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT, WRITE_MODE_RELAY } from "./write-mode.mjs";
import { DIRECT_BACKUP_SETTING } from "./direct-permissions.mjs";

// A world upgraded from before the mode selector has no saved choice. Going direct
// grants OWNER, so keep its old relay behavior until the GM explicitly agrees.
export function hasSavedMode(settings) {
  return !!settings.storage.get("world").getSetting(`${MODULE_ID}.${WRITE_MODE_SETTING}`);
}

export function defaultWriteMode(settings) {
  if (!hasSavedMode(settings) && (settings.get(MODULE_ID, "containerIds")
      || settings.get(MODULE_ID, DIRECT_BACKUP_SETTING))) return WRITE_MODE_RELAY;
  return WRITE_MODE_DIRECT;
}

// Called by the active GM before creating containers. Pin the fresh-install choice
// so a second login won't mistake the new containers for an upgrade.
export async function initializeWriteMode({ settings, journal }) {
  if (hasSavedMode(settings)) return "saved";
  if (defaultWriteMode(settings) === WRITE_MODE_RELAY) return "upgrade";
  // A damaged/missing container setting can still leave an existing journal.
  const recovered = Array.from(journal.values()).some(entry => entry.flags?.[MODULE_ID]?.container);
  await settings.set(MODULE_ID, WRITE_MODE_SETTING, recovered ? WRITE_MODE_RELAY : WRITE_MODE_DIRECT);
  return recovered ? "recovered" : "new";
}

export async function offerDirectMode({ settings, canConfigure, confirm }) {
  if (!canConfigure() || hasSavedMode(settings)) return;
  const accepted = await confirm();
  // Closing the dialog keeps relay active. Never overwrite another GM's choice.
  if (accepted == null || !canConfigure() || hasSavedMode(settings)) return;
  await settings.set(MODULE_ID, WRITE_MODE_SETTING, accepted ? WRITE_MODE_DIRECT : WRITE_MODE_RELAY);
}
