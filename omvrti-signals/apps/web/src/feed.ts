// The captured list is loaded a page at a time and refreshed every few seconds.
// These keep older pages on screen while the newest page is re-read.

export type Row = { id: string; occurred_at: string };
export type Page<T> = { items: T[]; nextCursor: string | null };
/** What is on screen. `cursor` fetches what comes after it; null means nothing does. */
export type Feed<T> = { items: T[]; cursor: string | null };

export const emptyFeed = { items: [], cursor: null };

/** The server's order: newest first, then by id. */
const olderThan = (a: Row, b: Row) => a.occurred_at < b.occurred_at || (a.occurred_at === b.occurred_at && a.id < b.id);

/** Puts a freshly read newest page in place of the top of the list. */
export function refreshed<T extends Row>(feed: Feed<T>, page: Page<T>): Feed<T> {
  const last = page.items.at(-1);
  const shown = new Set(feed.items.map((item) => item.id));
  // A short page is everything there is. A page with nothing in common with the list means more
  // than a page arrived at once, so the list starts again rather than leave a hole.
  if (!last || !page.nextCursor || !page.items.some((item) => shown.has(item.id))) {
    return { items: page.items, cursor: page.nextCursor };
  }
  const onPage = new Set(page.items.map((item) => item.id));
  const older = feed.items.filter((item) => !onPage.has(item.id) && olderThan(item, last));
  return { items: [...page.items, ...older], cursor: older.length ? feed.cursor : page.nextCursor };
}

/** Adds the next older page to the end. */
export function extended<T extends Row>(feed: Feed<T>, page: Page<T>): Feed<T> {
  const shown = new Set(feed.items.map((item) => item.id));
  return { items: [...feed.items, ...page.items.filter((item) => !shown.has(item.id))], cursor: page.nextCursor };
}
