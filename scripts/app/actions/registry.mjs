/**
 * Tiny, framework-free action registry.
 *
 * An action owns one executable command shared by a toolbar control and keyboard dispatch.
 * Availability is evaluated at invocation time against the current UI context; registration
 * never implies a shortcut.
 */

export const ACTION_RESULT = Object.freeze({
  HANDLED: "handled",
  UNAVAILABLE: "unavailable",
  NOT_APPLICABLE: "not-applicable"
});

function normalizeAction(action) {
  if (!action || typeof action !== "object") throw new TypeError("Journalinator action must be an object");
  if (typeof action.id !== "string" || !action.id || !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/i.test(action.id)) {
    throw new TypeError("Journalinator action needs a stable namespaced id");
  }
  if (typeof action.run !== "function") throw new TypeError(`Journalinator action ${action.id} has no command`);
  return {
    id: action.id,
    labelKey: typeof action.labelKey === "string" ? action.labelKey : action.id,
    categoryKey: typeof action.categoryKey === "string" ? action.categoryKey : "JN.Actions.Category.Canvas",
    scope: typeof action.scope === "string" && action.scope ? action.scope : "canvas",
    defaultBindings: Array.isArray(action.defaultBindings) ? action.defaultBindings : [],
    run: action.run,
    available: typeof action.available === "function" ? action.available : () => true,
    allowRepeat: action.allowRepeat === true,
    nativeClipboard: action.nativeClipboard === true,
    ...(typeof action.descriptionKey === "string" ? { descriptionKey: action.descriptionKey } : {})
  };
}

export function createActionRegistry(initialActions = []) {
  const actions = new Map();

  function register(action) {
    const normalized = normalizeAction(action);
    if (actions.has(normalized.id)) {
      throw new Error(`Journalinator action already registered: ${normalized.id}`);
    }
    actions.set(normalized.id, normalized);
    return normalized;
  }

  function unregister(id) {
    return actions.delete(id);
  }

  function get(id) {
    return actions.get(id) ?? null;
  }

  function list() {
    return [...actions.values()];
  }

  function defaults() {
    // Every registered action belongs in the resolution schema, even when it starts unbound.
    // Otherwise a saved override for an initially unbound action is mistaken for an unknown id.
    return Object.fromEntries(list()
      .map(action => [action.id, action.defaultBindings.map(binding => ({ ...binding }))]));
  }

  async function invoke(id, context = {}) {
    const action = actions.get(id);
    if (!action) return { status: ACTION_RESULT.NOT_APPLICABLE, actionId: id };
    let available;
    try {
      available = action.available(context);
    } catch (error) {
      console.error(`Journalinator: action ${id} availability failed`, error);
      return { status: ACTION_RESULT.UNAVAILABLE, actionId: id, error };
    }
    if (available === false || available === ACTION_RESULT.UNAVAILABLE) {
      return { status: ACTION_RESULT.UNAVAILABLE, actionId: id, reason: typeof available === "string" ? available : "" };
    }
    try {
      const result = await action.run(context);
      if (result === false || result === ACTION_RESULT.NOT_APPLICABLE) {
        return { status: ACTION_RESULT.NOT_APPLICABLE, actionId: id, result };
      }
      return { status: ACTION_RESULT.HANDLED, actionId: id, result };
    } catch (error) {
      console.error(`Journalinator: action ${id} failed`, error);
      return { status: ACTION_RESULT.NOT_APPLICABLE, actionId: id, error };
    }
  }

  for (const action of initialActions) register(action);
  return { register, unregister, get, list, defaults, invoke };
}
