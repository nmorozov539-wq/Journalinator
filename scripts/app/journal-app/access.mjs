/**
 * Shared access to the public appearance facade.
 *
 * JournalApp and the extracted creation controller must agree on the same availability
 * rule; this is the one implementation both import.
 */
export function appearanceFacade() {
  const api = game.journalinator?.appearance;
  return api?.apiVersion === 1 ? api : null;
}
