/**
 * Foundry hook wiring for the appearance runtime.
 *
 * Owns which client events invalidate appearance sources, which settings count as ours and
 * which document mutations invalidate settings/preload state. Automatic scene palette
 * extraction is retired, so there are no scene/canvas palette refresh hooks. The bridge keeps
 * every hook id so disposal is complete; unrelated module settings never trigger a refresh.
 */

import { SETTINGS } from "../types.mjs";
import { isNoteContentChange } from "../../note-content-change.mjs";
import { isSharedLayoutMetadataChange } from "../../layout-metadata-change.mjs";
import { isSharedLayoutPositionChange } from "../../layout-position-change.mjs";

export function createHookBridge({
  hooks = null,
  moduleId,
  events,
  publishSharedInterface,
  schedulePreload
}) {
  const hookIds = [];
  // Resolve the global each time so a host/test that installs Hooks after runtime
  // construction still receives the same wiring as the original inline registration.
  const hookApi = () => hooks ?? globalThis.Hooks;

  function addHook(name, fn) {
    const current = hookApi();
    if (typeof current?.on !== "function") return;
    const id = current.on(name, fn);
    hookIds.push([name, id]);
  }

  function connect() {
    addHook("createUser", () => events.emit("settings", []));
    addHook("deleteUser", () => events.emit("settings", []));
    addHook("userConnected", () => events.emit("settings", []));
    addHook("updateSetting", detail => {
      const key = typeof detail?.key === "string" ? detail.key : "";
      const matches = name => key === name || key.endsWith(`.${name}`);
      // Retired scene palette snapshots are preserved as stored data only; changes do nothing.
      if (matches(SETTINGS.sceneSnapshot)) return;
      const ownKeys = [...Object.values(SETTINGS), "boardTheme"];
      const ours = key.startsWith(`${moduleId}.`) || ownKeys.includes(key);
      if (!ours) return;
      if (key.includes("appearance") || matches("boardTheme")) {
        events.emit("settings", []);
      }
      if (matches(SETTINGS.sharedInterface)) void publishSharedInterface();
      if (matches(SETTINGS.interfaceSnapshot)) events.emit("settings", []);
      schedulePreload();
    });
    addHook("updateJournalEntryPage", (page, changes) => {
      if (isSharedLayoutMetadataChange(page, changes)
          || isSharedLayoutPositionChange(page, changes)
          || isNoteContentChange(page, changes)) return;
      events.emit("settings", []);
      schedulePreload();
    });
    addHook("deleteJournalEntryPage", () => {
      events.emit("settings", []);
      schedulePreload();
    });
    addHook("updateUser", user => {
      if (user?.id) events.emit("settings", []);
      schedulePreload();
    });
  }

  function dispose() {
    const current = hookApi();
    for (const [name, id] of hookIds) current?.off?.(name, id);
    hookIds.length = 0;
  }

  return { connect, dispose };
}
