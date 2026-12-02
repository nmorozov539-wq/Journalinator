/** Session-local appearance undo. Stored snapshots preserve inheritance, never Markdown. */
const clone = value => JSON.parse(JSON.stringify(value ?? {}));
const same = (a, b) => JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});

export function restorationPatch(before, after) {
  const set = clone(before);
  const unset = [];
  const missing = (old, next, path = []) => {
    for (const [key, value] of Object.entries(next ?? {})) {
      const parts = [...path, key];
      if (!Object.hasOwn(old ?? {}, key)) unset.push(`/${parts.join("/")}`);
      else if (value && typeof value === "object" && !Array.isArray(value)) missing(old[key], value, parts);
    }
  };
  missing(before, after);
  return { set, unset };
}

export function createAppearanceHistory() {
  const stack = [];
  let busy = false;
  return {
    get available() { return !busy && stack.length > 0; },
    record(target, before, after, group = null) {
      if (same(before, after)) return;
      let entry = stack.at(-1);
      if (!group || entry?.group !== group) {
        entry = { group, changes: [] }; stack.push(entry);
        if (stack.length > 100) stack.shift();
      }
      const existing = entry.changes.find(change => same(change.target, target));
      if (existing) existing.after = clone(after);
      else entry.changes.push({ target: clone(target), before: clone(before), after: clone(after) });
    },
    async undo({ read, apply }) {
      if (busy || !stack.length) return false;
      busy = true;
      try {
        const entry = stack.at(-1);
        // Do not overwrite another user's appearance change.
        if (entry.changes.some(change => !same(read(change.target), change.after))) return false;
        while (entry.changes.length) {
          const change = entry.changes.at(-1);
          if (!await apply(change.target, restorationPatch(change.before, change.after))) return false;
          entry.changes.pop();
        }
        stack.pop(); return true;
      } finally { busy = false; }
    }
  };
}
