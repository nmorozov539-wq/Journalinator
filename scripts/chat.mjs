/** Shared-note references in public chat. Message content is a saved label, never note HTML. */
import { notesStore } from './store/notes-store.mjs';
import { parseDocument, deriveTitle, plainVisibleText } from './document/index.mjs';
import { isSafeTargetId } from './board/keys.mjs';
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

/** Foundry v14 passes an HTMLElement. Bind only links matching this message's module flag. */
export function bindChatNoteLinks(message, html, openNote) {
  const noteId = message.flags?.[MODULE_ID]?.noteId;
  if (!isSafeTargetId(noteId) || !html?.querySelectorAll) return;
  for (const link of html.querySelectorAll('a.jn-chat-note[data-note-id]')) {
    if (link.dataset.noteId !== noteId || bound.has(link)) continue;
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
}
