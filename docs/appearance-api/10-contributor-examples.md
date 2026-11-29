# Contributor examples and executor contract tests

These are examples for the implemented API, not commands to run in a live Foundry world during implementation. Execute equivalent examples through tests/fake-foundry and jsdom. At plan delivery the API does not yet exist.

## Register a texture once

```js
Hooks.on('journalinatorRegisterAppearance', api => {
  api.definitions.register({
    schemaVersion: 1,
    id: 'example-module:linen',
    provider: 'example-module',
    kind: 'texture',
    label: 'Natural linen',
    labelKey: null,
    preview: null,
    defaults: {
      asset: {src: 'modules/example-module/assets/linen.webp'},
      tintable: true,
      tileSize: {width: 256, height: 256},
      scale: 1,
      strength: 0.4
    }
  });
});
```

One image and one definition is sufficient. A future picker lists this entry via definitions.list({kind:'texture'}). It is not persisted as executable code and does not add current UI controls. Missing module keeps saved references intact.

## Apply personal background without changing interface

```js
const api = game.journalinator.appearance;
const target = {kind: 'viewer', userId: game.user.id};
const before = api.settings.read(target);
const request = {
  target,
  expectedRevision: before.revision,
  patch: {
    set: {
      backgroundMode: 'personal',
      personalBackground: {
        color: {type: 'literal', value: '#314a46'},
        texture: {
          enabled: true,
          definitionId: 'example-module:linen',
          scale: 1.25,
          strength: 0.35
        }
      }
    },
    unset: []
  }
};
const plan = api.settings.plan(request);
const receipt = await api.settings.apply(request);
// Test plan/receipt and stored state; current JournalApp still uses legacy theme.
const resolved = api.resolve({target});
// resolved.value.background is ready for the new detached background adapter.
```

Apply revalidates; it does not trust plan. Caller checks receipt.ok before presenting success. Interface values must be unchanged in the test.

## Reset a single override or follow shared

```js
const state = api.settings.read(target);
await api.settings.apply({
  target, expectedRevision: state.revision,
  patch: {set: {}, unset: ['/personalBackground/texture/scale']}
});
const next = api.settings.read(target);
await api.settings.apply({
  target, expectedRevision: next.revision,
  patch: {set: {backgroundMode: 'follow-shared'}, unset: []}
});
```

Reset removes scale override, so selected texture default applies. Switching mode preserves the entire personalBackground. Do not use null to mean reset.

## Preset with explicit destinations

```js
const preset = {
  version: 1, id: 'example-module:quiet-desk', label: 'Quiet desk',
  values: {
    background: {color: {type: 'literal', value: '#314a46'}},
    interface: {roles: {accent: {type: 'literal', value: '#dba95a'}}}
  },
  unset: []
};
await api.presets.register(preset);
const revision = api.settings.read(target).revision;
const request = {
  id: preset.id,
  destinations: {background: {target}, interface: {target}},
  expectedRevisions: [{target, revision}],
  allowPartial: false,
  allowNonAtomic: false
};
const plan = api.presets.plan(request);
const receipt = await api.presets.apply(request);
```

This updates one viewer aggregate atomically. Mapping background to shared-background and interface to viewer yields atomic-scope unless explicitly allowing non-atomic groups. Expected revisions are arrays of `{target,revision}`, matched by canonical target serialization, not attacker-supplied dotted keys. expectedWorkspaceRevisions is similarly `[{workspaceId,revision}]`; leases is `[{target,lease}]`. Duplicate or contradictory entries reject. Preset ID and inline preset are mutually exclusive; input field for inline form is `preset`.

## Custom renderer with explicit Auto opt-in

```js
api.definitions.register({
  schemaVersion: 1, id: 'example-module:plain-reader',
  provider: 'example-module', kind: 'note-renderer',
  label: 'Plain reader', labelKey: null, preview: null,
  defaults: {sizing: {widths: [220, 300, 380], minHeight: 120, padding: 20}},
  renderer: {
    apiVersion: 1,
    supports: parsed => typeof parsed.body === 'string',
    detect: parsed => parsed.body.startsWith('<!-- plain-reader -->'),
    render: ({parsed, renderMarkdown}) => ({
      html: renderMarkdown(parsed.body),
      measureKey: 'plain-reader-v1'
    })
  }
});
```

The host renderMarkdown function renders supplied Markdown as ordinary sanitized Markdown, without re-entering custom renderer dispatch. It respects readOnly, templates and source handling. Sizing policy comes exclusively from defaults.sizing; it is metadata, not an extension callback. Setting note.rendererId explicitly selects this definition. For Auto, note.autoRenderers must explicitly include its ID. Installing the module alone changes no note. Test final sanitizer even for a trusted renderer's output.

## Shared note writes require existing lease

```js
// In tests, acquire a sender-owned lease with the existing edit protocol first.
const noteTarget = {kind: 'note', board: 'shared', noteId: fixtureNoteId};
const read = api.settings.read(noteTarget);
const receipt = await api.settings.apply({
  target: noteTarget,
  expectedRevision: read.revision,
  lease: fixtureLease,
  patch: {set: {note: {rendererId: 'example-module:plain-reader'}}, unset: []}
});
```

fixtureNoteId/fixtureLease come from fake-foundry test setup, never guessed. Test wrong-user and expired leases. Save cannot change body or body revision. Private equivalent additionally supplies workspaceId and expectedWorkspaceRevision and holds its local coordinator lease.

## Subscribe to an isolated preview

```js
const refresh = () => {
  const result = api.resolve({target});
  binding.update(result.value.interface);
};
const binding = api.interface.bindRoot(detachedRoot, api.resolve({target}).value.interface);
const unsubscribe = api.subscribe({target}, refresh);
// Later, closing the preview:
unsubscribe();
binding.dispose();
```

Use a jsdom-created detachedRoot in tests. No application root is discovered or bound automatically. A real future dialog must keep this subscription while open and dispose it when closed. Missing assets/definitions update diagnostics; they do not rewrite the draft.
