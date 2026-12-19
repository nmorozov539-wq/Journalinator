/**
 * Foundry hook wiring for the appearance runtime.
 *
 * Owns which client events refresh appearance sources, which settings count as ours and
 * which document mutations invalidate settings/preload state. The bridge keeps every hook
 * id so disposal is complete; unrelated module settings never trigger a refresh.
 */

import { SETTINGS } from "../types.mjs";
import { isNoteContentChange } from "../../note-content-change.mjs";
import { isSharedLayoutMetadataChange } from "../../layout-metadata-change.mjs";
import { isSharedLayoutPositionChange } from "../../layout-position-change.mjs";

export function createHookBridge({
  hooks = null,
  moduleId,
  events,
  refreshSources,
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
    addHook("canvasReady", refreshSources);
    addHook("updateScene", refreshSources);
    addHook("createUser", refreshSources);
    addHook("deleteUser", refreshSources);
    addHook("userConnected", refreshSources);
    addHook("updateSetting", detail => {
      const key = typeof detail?.key === "string" ? detail.key : "";
      const matches = name => key === name || key.endsWith(`.${name}`);
      // Scene images and palettes are expensive; an unrelated module setting must not reload.
      const ownKeys = [...Object.values(SETTINGS), "boardTheme"];
      const ours = key.startsWith(`${moduleId}.`) || ownKeys.includes(key);
      if (!ours) return;
      refreshSources();
      if (key.includes("appearance") || key === "boardTheme") {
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
      refreshSources();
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
