import test from 'node:test';
import assert from 'node:assert/strict';
import { fromBook, fromSearchDoc, isComicBook } from '../src/hardcover.mjs';
import { fillDiscoverRow, validAuthorId, validBookId, validSeriesId } from '../src/catalog.mjs';

test('maps a Hardcover search hit onto a catalog card', () => {
  const book = fromSearchDoc({
    id: '312460',
    title: 'Dune',
    author_names: ['Frank Herbert'],
    image: { url: 'https://assets.hardcover.app/dune.jpg' },
    release_year: 1965,
    isbns: ['9780441172719'],
    pages: 528,
    genres: ['Science Fiction'],
    rating: 4.33,
    slug: 'dune',
    featured_series: { series: { id: 1150, name: 'Dune' }, position: 1 },
  });
  assert.equal(book.id, 'HC312460');
  assert.equal(book.authors[0], 'Frank Herbert');
  assert.equal(book.isbn, '9780441172719');
  assert.equal(book.series.title, 'Dune');
  assert.equal(book.series.id, 'HC1150');
  assert.equal(validBookId(book.id), true);
  assert.equal(book.slug, 'dune');
});

test('book view can link a known Hardcover id', async () => {
  const app = await (await import('node:fs/promises')).readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(app, /hardcover\.app\/id\/book\//);
  assert.match(app, /View on Hardcover/);
  assert.match(app, /\^HC\(\\d\+\)\$/);
});

test('maps a Hardcover book record with cached contributors', () => {
  const book = fromBook({
    id: 312460,
    title: 'Dune',
    cached_image: { url: 'https://assets.hardcover.app/dune.jpg' },
    cached_contributors: [{ author: { name: 'Frank Herbert' } }],
    cached_featured_series: { series: { name: 'Dune' }, position: 1 },
    release_year: 1965,
  });
  assert.equal(book.id, 'HC312460');
  assert.deepEqual(book.authors, ['Frank Herbert']);
});

test('fills a Discover row after hiding books already in the library', () => {
  const items = [
    { id: 'HC1', library: { ebook: { state: 'available' }, audiobook: null } },
    { id: 'HC2', library: { ebook: null, audiobook: null } },
    { id: 'HC3', library: { ebook: null, audiobook: { state: 'available' } } },
    { id: 'HC4', library: { ebook: null, audiobook: null } },
    { id: 'HC5', library: { ebook: null, audiobook: null } },
  ];
  assert.deepEqual(fillDiscoverRow(items, 2, true).map((b) => b.id), ['HC2', 'HC4']);
  assert.deepEqual(fillDiscoverRow(items, 3, false).map((b) => b.id), ['HC1', 'HC2', 'HC3']);
});

test('treats graphic novels, manga, and comic tags as comics', () => {
  assert.equal(isComicBook(fromBook({ id: 324746, title: 'Seconds', book_category_id: 4, cached_tags: { Genre: [{ tag: 'Fantasy' }] } })), true);
  assert.equal(isComicBook(fromSearchDoc({ id: '1132930', title: 'Batman: Whatever Happened to the Caped Crusader?', book_category_id: 1, genres: ['Graphic Novels'], tags: ['Comics'] })), true);
  assert.equal(isComicBook({ title: 'Transmetropolitan #28: Lonely City', subjects: [] }), true);
  assert.equal(isComicBook(fromBook({ id: 312460, title: 'Dune', book_category_id: 1, cached_tags: { Genre: [{ tag: 'Science Fiction' }] } })), false);
  assert.equal(isComicBook({ title: 'The Adventures of the Princess and Mr. Whiffle', bookCategoryId: 1, subjects: [] }), false);
  assert.equal(isComicBook({ title: 'Batman', bookCategoryId: 1, subjects: [], seriesNames: ['Coleção DC Comics 70 Anos'] }), true);
  assert.equal(isComicBook({ title: 'Batman: Arkham Asylum', bookCategoryId: 1, subjects: [], publishers: ['DC Comics'] }), true);
  assert.equal(isComicBook({ title: 'Chew, Vol. 8: Family Recipes', bookCategoryId: 1, subjects: [] }), true);
  assert.equal(isComicBook({ title: 'A Liaden Universe Constellation: Volume 5', bookCategoryId: 1, subjects: ['Science Fiction'] }), false);
  assert.equal(isComicBook({ title: 'Severed', bookCategoryId: 1, subjects: [], isbn: '9781607065296' }), true);
  assert.equal(isComicBook({ title: 'Dune', bookCategoryId: 1, subjects: ['Science Fiction'], isbn: '9780441172719' }), false);
  assert.equal(isComicBook(fromBook({
    id: 1146333,
    title: 'Batman & the Signal',
    book_category_id: 1,
    editions: [{ isbn_13: '9781401279677' }],
  })), true);
  assert.equal(isComicBook({ title: 'Jerusalem', bookCategoryId: 1, pages: 1184, isbn: '9781631491344', subjects: ['Fantasy', 'Comics', 'Literary Fiction'] }), false);
  assert.equal(isComicBook({ title: 'Batman. Arkham Asylum', bookCategoryId: 1, pages: 216, subjects: [], seriesNames: ['Batman One-Shots'] }), true);
  assert.equal(isComicBook({ title: 'Promethea', bookCategoryId: 1, pages: 160, subjects: ['Comics', 'Fantasy'] }), true);
  assert.equal(isComicBook({ title: 'Judge Dredd: The Complete Case Files 04', bookCategoryId: 1, pages: 336, subjects: ['strips', 'Comics'], seriesNames: ['Judge Dredd'] }), true);
  assert.equal(isComicBook({ title: 'Vampirella Archives Volume One', bookCategoryId: 1, pages: 392, subjects: [], seriesNames: ['Vampirella Archives'] }), true);
  assert.equal(isComicBook({ title: 'Batman: Knightfall', bookCategoryId: 1, pages: 376, subjects: ['Graphic Novels'], seriesNames: ['DC Comics Novels', 'Batman Novels'] }), false);
  assert.equal(isComicBook({ title: 'Batman: The Stone King', bookCategoryId: 1, pages: 96, subjects: [], seriesNames: [] }), true);
  assert.equal(isComicBook({ title: 'Batman Arkham Knight: The Official Novelization', bookCategoryId: 1, pages: 320, subjects: ['Science Fiction'], seriesNames: [] }), false);
  assert.equal(isComicBook({ title: 'The Wake by Scott Snyder', bookCategoryId: 1, pages: null, subjects: ['Fantasy', 'Comics'], seriesNames: ['The Wake'] }), true);
  assert.equal(isComicBook({ title: 'Американский вампир. Книга 3', bookCategoryId: 1, pages: 288, subjects: [], seriesNames: ['American Vampire'] }), true);
});

test('accepts Open Library and Hardcover ids', () => {
  assert.equal(validBookId('OL893414W'), true);
  assert.equal(validBookId('HC312460'), true);
  assert.equal(validBookId('nope'), false);
  assert.equal(validAuthorId('HC171873'), true);
  assert.equal(validSeriesId('HC1150'), true);
});
