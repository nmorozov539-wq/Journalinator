/** Shared-note references in public chat. Message content is a saved label, never note HTML. */
import { notesStore } from './store/notes-store.mjs';
import { parseDocument, deriveTitle, plainVisibleText } from './document/index.mjs';
import { isSafeTargetId } from './board/keys.mjs';
import { CHAT_REFERENCE_RE, parseChatReferenceTokens } from './clipboard-model.mjs';
import { t } from './i18n.mjs';

const MODULE_ID = 'fvtt-journalinator';
const bound = new WeakSet();
const escape = value => String(value).replace(/[&<>"']/g, c =>
  ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

export function sharedChatNote(noteId) {
  if (!isSafeTargetId(noteId)) return null;
  const note = notesStore.getNote(noteId);
  return note && note.system.deleted == null ? note : null;
}

export function chatNoteLabel(note) {
  const parsed = parseDocument(note.system.body, { template: note.system.template ?? null });
  const heading = parsed.title?.present && !parsed.title.empty && !parsed.placeholderSlots?.title;
  const text = (heading ? deriveTitle(parsed) : plainVisibleText(parsed)).replace(/\s+/g, ' ').trim();
  const label = text || deriveTitle(parsed, { emptyLabel: t('JN.Search.EmptyNote'), imageLabel: t('JN.Search.ImageNote') });
  const short = heading ? label : label.split(' ').slice(0, 8).join(' ');
  const points = Array.from(short);
  return points.length > 100 ? points.slice(0, 99).join('').trimEnd() + '…'
    : short + (!heading && short.length < label.length ? '…' : '');
}

export async function sendNoteToChat(noteId) {
  const note = sharedChatNote(noteId);
  if (!note) throw new Error(t('JN.Chat.Unavailable'));
  const label = escape(chatNoteLabel(note));
  const Message = globalThis.CONFIG?.ChatMessage?.documentClass ?? globalThis.ChatMessage;
  if (typeof Message?.create !== 'function') throw new Error(t('JN.Chat.SendFailed'));
  return Message.create({
    author: game.user.id,
    style: CONST.CHAT_MESSAGE_STYLES.OOC,
    content: `<p class="jn-chat-reference">${escape(t('JN.Chat.SeeInJournal'))} <a class="jn-chat-note" data-note-id="${escape(noteId)}" href="#"><i class="fa-solid fa-note-sticky" aria-hidden="true"></i> ${label}</a></p>`,
    whisper: [], blind: false,
    flags: { [MODULE_ID]: { noteId } }
  });
}

function bindAnchor(link, noteId, openNote) {
  if (bound.has(link) || !isSafeTargetId(noteId)) return;
  bound.add(link);
  link.addEventListener('click', async event => {
    event.preventDefault();
    event.stopPropagation();
    if (!sharedChatNote(noteId)) return ui.notifications?.warn(t('JN.Chat.Unavailable'));
    try { await openNote(noteId); }
    catch (error) {
      console.error('Journalinator: chat note could not be opened', error);
      ui.notifications?.warn(t('JN.Chat.OpenFailed'));
    }
  });
}

/**
 * Foundry v14 passes an HTMLElement. Legacy To-chat links stay validated by the message flag;
 * token links pasted into a draft are validated by their own data-note-id and live-note lookup.
 */
export function bindChatNoteLinks(message, html, openNote) {
  if (!html?.querySelectorAll) return;
  const flagNoteId = message.flags?.[MODULE_ID]?.noteId;
  for (const link of html.querySelectorAll('a.jn-chat-note[data-note-id]')) {
    if (link.dataset.jnToken === '1') {
      bindAnchor(link, link.dataset.noteId, openNote);
      continue;
    }
    if (!isSafeTargetId(flagNoteId) || link.dataset.noteId !== flagNoteId) continue;
    bindAnchor(link, flagNoteId, openNote);
  }
}

function tokenAnchor(doc, noteId) {
  const note = sharedChatNote(noteId);
  const label = note ? chatNoteLabel(note) : t('JN.Chat.Unavailable');
  const link = doc.createElement('a');
  link.className = 'jn-chat-note';
  link.dataset.noteId = noteId;
  link.dataset.jnToken = '1';
  link.setAttribute('href', '#');
  link.setAttribute('title', label);
  const icon = doc.createElement('i');
  icon.className = 'fa-solid fa-note-sticky';
  icon.setAttribute('aria-hidden', 'true');
  link.append(icon, doc.createTextNode(` ${label}`));
  return link;
}

/**
 * Turn canonical public reference tokens in actual rendered message text into safe anchors.
 * Text nodes inside code/pre/anchors/scripts are left untouched; no arbitrary HTML is parsed.
 */
export function enrichChatNoteTokens(html, { document: doc = globalThis.document } = {}) {
  if (!html?.querySelectorAll || !doc?.createTreeWalker) return 0;
  const walker = doc.createTreeWalker(html, 4, {
    acceptNode(node) {
      const parent = node.parentNode;
      if (!parent || parent.closest?.('code, pre, a, script, style, .jn-chat-note')) return 2;
      CHAT_REFERENCE_RE.lastIndex = 0;
      return CHAT_REFERENCE_RE.test(node.nodeValue ?? '') ? 1 : 3;
    }
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  let count = 0;
  for (const node of nodes) {
    const text = node.nodeValue ?? '';
    CHAT_REFERENCE_RE.lastIndex = 0;
    const matches = [...text.matchAll(CHAT_REFERENCE_RE)];
    if (!matches.length) continue;
    const fragment = doc.createDocumentFragment();
    let cursor = 0;
    for (const match of matches) {
      if (match.index > cursor) fragment.append(doc.createTextNode(text.slice(cursor, match.index)));
      const noteId = match[1];
      if (isSafeTargetId(noteId) && (sharedChatNote(noteId) || parseChatReferenceTokens(match[0]).length)) {
        fragment.append(tokenAnchor(doc, noteId));
        count += 1;
      } else {
        fragment.append(doc.createTextNode(match[0]));
      }
      cursor = match.index + match[0].length;
    }
    if (cursor < text.length) fragment.append(doc.createTextNode(text.slice(cursor)));
    node.replaceWith(fragment);
  }
  return count;
}
