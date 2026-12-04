import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
globalThis.document = dom.window.document;
globalThis.window = dom.window;
globalThis.NodeFilter = dom.window.NodeFilter;
globalThis.Event = dom.window.Event;
globalThis.MouseEvent = dom.window.MouseEvent;
const gm = makeUser("ChatGM0000000001", { isGM: true });
const env = installFoundry({ user: gm, users: [gm] });
const containers = await makeContainers(env);
const { chatNoteLabel, enrichChatNoteTokens, bindChatNoteLinks, sharedChatNote } = await import("../scripts/chat.mjs");
const {
  chatReferenceText, parseChatReferenceTokens, parseClipboardMarker, clipboardMarker,
  opaqueClipboardText, isOpaqueClipboardText
} = await import("../scripts/clipboard-model.mjs");
const {
  insertChatReferenceText, installChatPasteAdapter, registerChatEditorView
} = await import("../scripts/chat-input.mjs");

async function note(body) {
  return JournalEntryPage.create({
    name: `chat-${foundry.utils.randomID()}`,
    type: "fvtt-journalinator.note",
    system: { body, authorId: gm.id }
  }, { parent: containers.shared });
}

test("clipboard markers carry only a versioned opaque nonce and public chat tokens are canonical", () => {
  const marker = clipboardMarker("abcdefgh12345678", "private");
  assert.deepEqual(parseClipboardMarker(marker), {
    version: 1, origin: "private", nonce: "abcdefgh12345678"
  });
  assert.equal(parseClipboardMarker("v2:shared:abcdefgh12345678"), null);
  assert.equal(parseClipboardMarker("v1:shared:short"), null);
  assert.equal(opaqueClipboardText("abcdefgh12345678"), "Journalinator clipboard abcdefgh12345678");
  assert.equal(isOpaqueClipboardText("Journalinator clipboard abcdefgh12345678"), true);
  assert.equal(isOpaqueClipboardText("ordinary text"), false);
  const tokens = chatReferenceText(["AbCdEf0123456789", "AbCdEf0123456789", "SecondNote000001"]);
  assert.equal(tokens, "@Journalinator[AbCdEf0123456789] @Journalinator[SecondNote000001]");
  assert.deepEqual(parseChatReferenceTokens(`before ${tokens} after`).sort(),
    ["AbCdEf0123456789", "SecondNote000001"]);
});

test("rendered token references become safe labels in text only, skipping code, pre and existing anchors", async () => {
  const first = await note("# River Crossing\n\nA ferry and an old bridge.");
  const missingId = "MissingNote000001";
  const html = document.createElement("div");
  html.innerHTML = `<p>Read @Journalinator[${first.id}] now.</p>
    <p>Then @Journalinator[${missingId}].</p>
    <pre>@Journalinator[${first.id}]</pre>
    <code>@Journalinator[${first.id}]</code>
    <a href="#">@Journalinator[${first.id}]</a>`;
  const count = enrichChatNoteTokens(html);
  assert.equal(count, 2, "only ordinary text nodes are enriched");
  const anchors = [...html.querySelectorAll("a.jn-chat-note[data-jn-token='1']")];
  assert.equal(anchors.length, 2);
  assert.equal(anchors[0].dataset.noteId, first.id);
  assert.match(anchors[0].textContent, /River Crossing/);
  assert.match(anchors[1].textContent, /no longer available/i, "missing ids show the existing unavailable state");
  assert.equal(html.querySelector("pre").textContent.includes("@Journalinator["), true);
  assert.equal(html.querySelector("code").textContent.includes("@Journalinator["), true);
  assert.equal(html.querySelector("a[href='#']").textContent.includes("@Journalinator["), false,
    "existing anchors keep their original token text");

  let opened = null;
  bindChatNoteLinks({ flags: {} }, html, async id => { opened = id; });
  anchors[0].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(opened, first.id);
  assert.ok(sharedChatNote(first.id));
  assert.equal(chatNoteLabel(sharedChatNote(first.id)).startsWith("River Crossing"), true);
});

test("legacy To chat links still require the message flag", async () => {
  const first = await note("# Flagged\n\nLegacy");
  const html = document.createElement("div");
  html.innerHTML = `<a class="jn-chat-note" data-note-id="${first.id}" href="#">Flagged</a>`;
  let opened = null;
  bindChatNoteLinks({ flags: {} }, html, async id => { opened = id; });
  html.querySelector("a").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  assert.equal(opened, null, "unflagged legacy HTML is never trusted");
  bindChatNoteLinks({ flags: { "fvtt-journalinator": { noteId: first.id } } }, html,
    async id => { opened = id; });
  html.querySelector("a").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(opened, first.id);
});

test("chat insertion uses a ProseMirror transaction at the caret and never creates or sends a message", async () => {
  const host = document.createElement("prose-mirror");
  host.id = "chat-message";
  const content = document.createElement("div");
  content.className = "editor-content";
  host.append(content);
  document.body.append(host);
  let dispatched = null;
  const view = {
    dom: content,
    state: {
      tr: {
        text: "",
        insertText(text) { this.text = text; return this; },
        scrollIntoView() { return this; }
      }
    },
    dispatch(tr) { dispatched = tr; },
    focus() {}
  };
  registerChatEditorView(host, view);
  let created = 0;
  globalThis.ChatMessage = { create: async () => { created += 1; } };
  const ids = ["AbCdEf0123456789", "SecondNote000001"];
  assert.equal(insertChatReferenceText(content, chatReferenceText(ids)), true);
  assert.equal(dispatched.text, "@Journalinator[AbCdEf0123456789] @Journalinator[SecondNote000001]");
  assert.equal(created, 0, "draft insertion does not call ChatMessage.create");

  class FakePlugin { constructor(spec) { this.spec = spec; } }
  foundry.prosemirror = { Plugin: FakePlugin };
  const adapter = installChatPasteAdapter({ document });
  const pluginsEvent = new Event("plugins", { bubbles: true });
  pluginsEvent.plugins = {};
  host.dispatchEvent(pluginsEvent);
  assert.ok(pluginsEvent.plugins.jnChatReferencePaste, "plugin registered only for the chat editor");
  const other = document.createElement("prose-mirror");
  other.id = "journal-page-editor";
  const otherContent = document.createElement("div");
  otherContent.className = "editor-content";
  other.append(otherContent);
  document.body.append(other);
  const otherPlugins = new Event("plugins", { bubbles: true });
  otherPlugins.plugins = {};
  other.dispatchEvent(otherPlugins);
  assert.equal(otherPlugins.plugins.jnChatReferencePaste, undefined,
    "unrelated ProseMirror editors never receive the chat adapter");
  assert.equal(insertChatReferenceText(otherContent, "@Journalinator[AbCdEf0123456789]"), false,
    "chat reference insertion is scoped to the chat draft host");
  const plugin = pluginsEvent.plugins.jnChatReferencePaste;
  const fakeView = {
    dom: content,
    state: view.state,
    dispatch: tr => { dispatched = tr; },
    focus() {}
  };
  plugin.spec.view(fakeView);
  assert.equal(insertChatReferenceText(content, "@Journalinator[AbCdEf0123456789]"), true);
  adapter.dispose();
});
