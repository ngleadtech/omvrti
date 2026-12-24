// The web app's paging logic, tested here with the rest.
import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyFeed, extended, refreshed, type Feed, type Row } from "../../web/src/feed.js";

/** Item n is newer than item n-1. */
const item = (n: number): Row => ({ id: `id${String(n).padStart(3, "0")}`, occurred_at: new Date(n * 1000).toISOString() });
/** What the server would answer, two to a page. */
const page = (all: number[], before = Infinity) => {
  const found = [...all].sort((a, b) => b - a).filter((n) => n < before).slice(0, 2);
  return { items: found.map(item), nextCursor: found.length === 2 ? String(found[1]) : null };
};
const numbers = (feed: Feed<Row>) => feed.items.map((i) => Number(i.id.slice(2)));
const more = (feed: Feed<Row>, all: number[]) => extended(feed, page(all, Number(feed.cursor)));

test("older pages stay while new items arrive", () => {
  let feed: Feed<Row> = refreshed(emptyFeed, page([1, 2, 3, 4, 5]));
  feed = more(feed, [1, 2, 3, 4, 5]);
  assert.deepEqual(numbers(feed), [5, 4, 3, 2]);
  feed = refreshed(feed, page([1, 2, 3, 4, 5, 6]));
  assert.deepEqual(numbers(feed), [6, 5, 4, 3, 2]);
  feed = more(feed, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(numbers(feed), [6, 5, 4, 3, 2, 1]);
});

test("no hole when more than a page arrives, and removals on the first page show", () => {
  const feed = refreshed<Row>(emptyFeed, page([1, 2, 3]));
  assert.deepEqual(numbers(refreshed(feed, page([1, 2, 3, 4, 5, 6]))), [6, 5]);
  assert.deepEqual(numbers(refreshed(feed, page([1, 2]))), [2, 1]);
  assert.deepEqual(numbers(refreshed(feed, page([3]))), [3]);
  assert.deepEqual(refreshed(feed, page([])), { items: [], cursor: null });
});

test("a short list that grows past a page keeps everything", () => {
  const feed = refreshed<Row>(emptyFeed, page([1]));
  const grown = refreshed(refreshed(feed, page([1, 2])), page([1, 2, 3]));
  assert.deepEqual(numbers(grown), [3, 2, 1]);
});
