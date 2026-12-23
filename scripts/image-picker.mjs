/**
 * Foundry v14 exposes the concrete class as `foundry.applications.apps.FilePicker.implementation`;
 * older builds use the same namespace without `.implementation`, or the legacy global. Keep all
 * three in the fallback chain so every image action stays reachable.
 */
function foundryFilePicker() {
  const FilePicker = globalThis.foundry?.applications?.apps?.FilePicker;
  return FilePicker?.implementation ?? FilePicker ?? globalThis.FilePicker ?? null;
}

const PICKER_OPEN_CLASS = "jn-file-picker-open";
let openPickerDepth = 0;

/**
 * Foundry's dark theme renders `.application .window-content` with `backdrop-filter: blur(4px)`
 * over a translucent window. While the world is paused that blurs the pause label behind the
 * native file browser. Scoped CSS removes the blur and makes the picker opaque only while a
 * picker opened by this module is active.
 */
function markFilePickerOpen() {
  openPickerDepth += 1;
  try { globalThis.document?.body?.classList?.add(PICKER_OPEN_CLASS); } catch { /* best effort */ }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    openPickerDepth = Math.max(0, openPickerDepth - 1);
    if (openPickerDepth > 0) return;
    try { globalThis.document?.body?.classList?.remove(PICKER_OPEN_CLASS); } catch { /* best effort */ }
  };
}

/**
 * Opens Foundry's asset browser and resolves the picked Foundry image path, or null when the
 * picker is cancelled, closed, unavailable or fails. This is the direct-picker bridge used by
 * quick image actions; callers must still validate the returned value before storing it.
 *
 * @returns {Promise<string|null>}
 */
export function pickImagePath() {
  const Picker = foundryFilePicker();
  if (!Picker) return Promise.resolve(null);
  return new Promise(resolve => {
    let settled = false;
    const release = markFilePickerOpen();
    const finish = value => {
      if (settled) return;
      settled = true;
      release();
      resolve(typeof value === "string" && value.trim() ? value.trim() : null);
    };
    try {
      const picker = new Picker({
        type: "image",
        current: "",
        callback: path => finish(path),
        // Closing the native picker must settle the caller instead of leaving it waiting.
        close: () => finish(null)
      });
      if (typeof picker.browse === "function") picker.browse();
      else picker.render?.({ force: true });
    } catch (error) {
      console.error("Journalinator: could not open the file picker", error);
      finish(null);
    }
  });
}

/**
 * Opens Foundry's asset browser and writes the picked path into an input element.
 */
export function pickImage(input) {
  const Picker = foundryFilePicker();
  if (!Picker || !input) return;

  const release = markFilePickerOpen();
  try {
    const current = input.value?.trim() || "";
    const picker = new Picker({
      type: "image",
      // An external URL is not a data path; start the browser at its last directory instead.
      current: /^https?:\/\//i.test(current) ? "" : current,
      callback: path => {
        release();
        input.value = path ?? "";
        input.dispatchEvent(new Event("change", { bubbles: true }));
        input.focus();
        input.select?.();
      },
      close: release
    });
    if (typeof picker.browse === "function") picker.browse();
    else picker.render?.({ force: true });
  } catch (err) {
    release();
    console.error("Journalinator: could not open the file picker", err);
  }
}
