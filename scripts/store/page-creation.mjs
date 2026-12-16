/** Deterministic candidate IDs let independent clients converge on one newly created page. */
export function candidatePageId(seed, attempt = 0) {
  if (attempt === 0 && /^[A-Za-z0-9]{16}$/.test(seed)) return seed;
  const source = `${seed}:${attempt}`;
  let value = 0xcbf29ce484222325n;
  for (const char of source) value = BigInt.asUintN(64, (value ^ BigInt(char.codePointAt(0))) * 0x100000001b3n);
  return value.toString(16).padStart(16, '0');
}

/**
 * A duplicate-ID response means another client may have won. Read that ID from shared storage
 * before trying another candidate. Never skip an unresolved duplicate: that could create a second
 * workspace while the first is merely late to this client's cache.
 */
export async function createOrFindPage({ seed, read, create, matches, maxCandidates = 16 }) {
  for (let attempt = 0; attempt < maxCandidates; attempt++) {
    const id = candidatePageId(seed, attempt);
    const existing = await read(id, false);
    if (existing) {
      if (matches(existing)) return { page: existing, created: false };
      continue;
    }
    try {
      return { page: await create(id), created: true };
    } catch (error) {
      // A server-side duplicate can precede this client's document hook. Prefer a fresh read.
      let winner = await read(id, true);
      if (!winner) winner = await read(id, true);
      if (!winner) throw error;
      if (matches(winner)) return { page: winner, created: false };
    }
  }
  throw new Error('No unused page ID available');
}
