/** Future-note appearance editor. It edits a local writable draft and saves one viewer setting. */
import { NOTE_DEFAULTS } from "../appearance/defaults.mjs";
import { applyPatchToValues, cloneJson, validatePatch } from "../appearance/schema.mjs";
import { bindOwnedAppearanceRoot } from "./appearance-roots.mjs";
import { createSelectionBar } from "./selection-bar.mjs";

const SAMPLE_ID = "__creation_default_preview__";
const openEditors = new WeakMap();
const sampleNote = Object.freeze({
  _id: SAMPLE_ID,
  system: { layout: "plain", skin: { paper: "amber", font: "default" } }
});

/**
 * Open the selected-note controls on a detached sample card. `onSave` receives
 * complete writable NoteSettings and must return true (or `{ok:true}`) only after
 * persistence succeeds. Cancel never writes.
 */
export function openNoteDefaultEditor({
  anchor, appearance, userId, onSave, t = key => key
} = {}) {
  if (!anchor?.ownerDocument || !appearance || !userId || typeof onSave !== "function") {
    throw new TypeError("note default editor requires an anchor, appearance API, viewer and save callback");
  }
  const existing = openEditors.get(anchor);
  if (existing) {
    existing.element.focus?.({ preventScroll: true });
    return existing;
  }
  const target = { kind: "viewer", userId };
  const snapshot = appearance.settings.read(target);
  if (snapshot?.diagnostics?.some(entry => ["forbidden", "unavailable", "invalid-input"].includes(entry.code))) {
    throw new Error("note creation defaults are unavailable");
  }
  const stored = snapshot?.stored?.placement?.note;
  const initial = stored == null
    ? cloneJson(NOTE_DEFAULTS)
    : applyPatchToValues({ note: cloneJson(NOTE_DEFAULTS) }, {
      set: { note: cloneJson(stored) }, unset: []
    }).note;
  let draft = cloneJson(initial);
  let dirty = stored == null;
  let saving = false;
  let closed = false;
  let currentAnchor = anchor;
  let renderedPreview = null;
  const doc = anchor.ownerDocument;
  const root = doc.createElement("div");
  root.className = "jn-note-default-editor";
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-label", t("JN.TopBar.NewNoteDefaults"));
  root.tabIndex = -1;
  const heading = doc.createElement("h3");
  heading.textContent = t("JN.TopBar.NewNoteDefaults");
  const preview = doc.createElement("div");
  preview.className = "jn-note-default-preview";
  preview.textContent = t("JN.Template.BlankHint");
  const controls = createSelectionBar({
    t,
    appearance,
    resolveNoteAppearance: () => appearance.resolve({
      target,
      draft: { set: { placement: { note: draft } }, unset: [] }
    })?.value?.placement?.note ?? null,
    onUpdateNoteAppearance: (_ids, patch) => {
      const checked = validatePatch({ set: { placement: patch }, unset: [] }, {
        allowedRoots: ["placement"]
      });
      if (!checked.ok) return false;
      draft = applyPatchToValues({ note: draft }, { set: patch, unset: [] }).note;
      dirty = stored == null || JSON.stringify(draft) !== JSON.stringify(initial);
      refresh();
      return true;
    }
  });
  controls.setAppearance(appearance);
  controls.update({ notes: [sampleNote] });
  const editor = controls.canonicalEditor;
  editor.hidden = false;
  const actions = doc.createElement("div");
  actions.className = "jn-note-default-actions";
  const status = doc.createElement("div");
  status.className = "jn-note-default-status";
  status.setAttribute("role", "status");
  const cancel = doc.createElement("button");
  cancel.type = "button";
  cancel.textContent = t("JN.Common.Cancel");
  cancel.dataset.action = "cancel";
  const save = doc.createElement("button");
  save.type = "button";
  save.textContent = t("JN.Common.Save");
  save.dataset.action = "save";
  actions.append(cancel, save);
  root.append(heading, preview, editor, status, actions);
  const binding = bindOwnedAppearanceRoot(appearance, root, globalThis.game?.user);

  function refresh() {
    if (closed) return;
    controls.update({ notes: [sampleNote] });
    if (editor.parentElement !== root) root.insertBefore(editor, status);
    const resolved = appearance.resolve({
      target,
      draft: { set: { placement: { note: draft } }, unset: [] }
    })?.value?.placement?.note;
    renderedPreview?.dispose?.();
    renderedPreview = null;
    preview.replaceChildren();
    if (resolved && typeof appearance.renderers?.renderNote === "function") {
      try {
        const rendered = appearance.renderers.renderNote({
          appearance: resolved,
          body: `# ${t("JN.Template.Blank")}\n\n${t("JN.Template.BlankHint")}`,
          noteId: SAMPLE_ID,
          readOnly: true,
          document: doc,
          availableWidth: 280
        });
        if (rendered?.fragment) {
          preview.append(rendered.fragment);
          renderedPreview = rendered;
        }
      } catch { /* Keep the sample readable if a companion renderer fails. */ }
    }
    if (!renderedPreview) {
      preview.textContent = t("JN.Template.BlankHint");
      const paper = resolved?.material?.color;
      const ink = resolved?.material?.ink;
      if (typeof paper === "string") preview.style.backgroundColor = paper;
      if (typeof ink === "string") preview.style.color = ink;
    }
    save.disabled = saving || !dirty;
    cancel.disabled = saving;
  }

  function close() {
    if (closed) return;
    closed = true;
    doc.removeEventListener("keydown", keydown, true);
    doc.removeEventListener("pointerdown", outside, true);
    binding.dispose();
    renderedPreview?.dispose?.();
    renderedPreview = null;
    controls.hide();
    root.remove();
    openEditors.delete(currentAnchor);
    currentAnchor.focus?.({ preventScroll: true });
  }

  function outside(event) {
    if (root.contains(event.target) || currentAnchor.contains(event.target)) return;
    if (!dirty && !saving) close();
  }

  function keydown(event) {
    if (event.key !== "Escape" || event.isComposing || closed) return;
    event.preventDefault();
    event.stopPropagation();
    if (!dirty && !saving) close();
    else status.textContent = t("JN.Appearance.DiscardPrompt");
  }

  cancel.addEventListener("click", close);
  save.addEventListener("click", async () => {
    if (saving || !dirty) return;
    saving = true;
    status.textContent = "";
    refresh();
    try {
      const result = await onSave(cloneJson(draft));
      if (result === true || result?.ok === true) {
        close();
      } else {
        status.textContent = t("JN.Creation.Failed");
      }
    } catch {
      status.textContent = t("JN.Creation.Failed");
    } finally {
      saving = false;
      refresh();
    }
  });
  (doc.body ?? anchor.parentElement).append(root);
  function position(nextAnchor) {
    const rect = nextAnchor.getBoundingClientRect();
    const width = root.getBoundingClientRect().width || 340;
    const height = root.getBoundingClientRect().height || 500;
    const viewport = doc.defaultView;
    root.style.left = `${Math.max(8, Math.min(rect.left, (viewport?.innerWidth ?? 1000) - width - 8))}px`;
    root.style.top = `${Math.max(8, Math.min(rect.bottom, (viewport?.innerHeight ?? 800) - height - 8))}px`;
  }
  position(anchor);
  doc.addEventListener("keydown", keydown, true);
  doc.addEventListener("pointerdown", outside, true);
  refresh();
  const session = {
    element: root,
    close,
    getDraft: () => cloneJson(draft),
    reanchor(nextAnchor) {
      if (closed || !nextAnchor?.ownerDocument || nextAnchor.ownerDocument !== doc) return false;
      if (nextAnchor !== currentAnchor) {
        openEditors.delete(currentAnchor);
        currentAnchor = nextAnchor;
        openEditors.set(currentAnchor, session);
      }
      position(currentAnchor);
      return true;
    }
  };
  openEditors.set(anchor, session);
  root.focus?.({ preventScroll: true });
  return session;
}

export default openNoteDefaultEditor;
