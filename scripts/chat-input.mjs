/**
 * Foundry v14 chat draft adapter.
 *
 * v14 mounts chat input as `<prose-mirror id="chat-message">`, so the module registers a narrow
 * ProseMirror plugin for that editor only. Paste insertion uses a real EditorView transaction,
 * preserving the draft history, caret, selection and message mode. A legacy textarea fallback is
 * kept only for surfaces that really render one.
 */
const views = new WeakMap();
let installed = null;

function chatHost(target) {
  return target?.closest?.("#chat-message") ?? null;
}

export function chatEditorViewFor(target) {
  const host = chatHost(target);
  if (!host) return null;
  return views.get(host) ?? null;
}

export function insertChatReferenceText(target, text, { document: doc = globalThis.document } = {}) {
  if (typeof text !== "string" || !text) return false;
  const host = chatHost(target) ?? (target?.id === "chat-message" ? target : null);
  if (!host) return false;
  const view = views.get(host);
  if (view?.state?.tr && typeof view.dispatch === "function") {
    const transaction = view.state.tr.insertText(text);
    view.dispatch(transaction.scrollIntoView());
    view.focus?.();
    return true;
  }
  const textarea = host.matches?.("textarea") ? host : host.querySelector?.("textarea");
  if (textarea && typeof textarea.setRangeText === "function") {
    const start = textarea.selectionStart ?? textarea.value.length;
    const end = textarea.selectionEnd ?? start;
    textarea.setRangeText(text, start, end, "end");
    textarea.dispatchEvent(new (doc?.defaultView?.Event ?? Event)("input", { bubbles: true }));
    return true;
  }
  return false;
}

export function installChatPasteAdapter({
  document: doc = globalThis.document, onChatEditor = null
} = {}) {
  if (installed || !doc?.addEventListener) return installed;
  const onPlugins = event => {
    const target = event.target;
    if (!target?.closest?.("#chat-message")) return;
    const plugins = event.plugins && typeof event.plugins === "object" ? event.plugins : null;
    const PM = globalThis.foundry?.prosemirror;
    if (!plugins || typeof PM?.Plugin !== "function") return;
    if (plugins.jnChatReferencePaste) return;
    plugins.jnChatReferencePaste = new PM.Plugin({
      view(view) {
        const host = view.dom?.closest?.("#chat-message") ?? null;
        if (!host) return undefined;
        views.set(host, view);
        onChatEditor?.(host, view);
        return {
          destroy() {
            if (views.get(host) === view) views.delete(host);
          }
        };
      }
    });
  };
  doc.addEventListener("plugins", onPlugins, true);
  installed = {
    dispose() {
      doc.removeEventListener("plugins", onPlugins, true);
      installed = null;
    }
  };
  return installed;
}

/** Test/lifecycle seam; production registers views through the plugin above. */
export function registerChatEditorView(host, view) {
  if (!host || !view) return false;
  views.set(host, view);
  return true;
}
