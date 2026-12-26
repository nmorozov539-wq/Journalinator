/**
 * Shared-board camera persistence controller.
 *
 * Scope identity follows the actual configured desk/layout binding, so changing layouts does
 * not inherit an unrelated camera. The controller receives only the canvas getter and close
 * guard and never reads host private fields.
 */
import { CameraMemory, measureCameraViewport } from "../camera-memory.mjs";
import { getContainerIds } from "../../store/containers.mjs";
import { deskBindingIdentity } from "../../store/desk-binding.mjs";

export function createSharedCamera({ getCanvas, isClosing }) {
  let memory = null;

  function memoryForScope() {
    const worldId = globalThis.game?.world?.id ?? "";
    const userId = globalThis.game?.user?.id ?? "";
    let workspaceId = "none";
    try {
      workspaceId = deskBindingIdentity(getContainerIds()) || "none";
    } catch {
      workspaceId = "none";
    }
    const existing = memory;
    if (existing?.workspace?.worldId === worldId
        && existing.workspace.userId === userId
        && existing.workspace.scope === "shared"
        && existing.workspace.workspaceId === workspaceId) {
      return existing;
    }
    existing?.flush?.();
    memory = new CameraMemory({
      scope: "shared", workspaceId, worldId, userId
    });
    return memory;
  }

  function load() {
    return memoryForScope().load();
  }

  function queue(view) {
    if (isClosing() || !view) return false;
    const canvas = getCanvas();
    if (!canvas?.root?.isConnected || canvas.hasCentered !== true) return false;
    const size = measureCameraViewport(canvas.root);
    if (!size) return false;
    return memoryForScope().queue(view, size);
  }

  function flush() {
    return memory?.flush?.() ?? null;
  }

  return { load, queue, flush };
}
