import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('library scan groups authors and series already on disk', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'leafarr-lib-'));
  process.env.DATA_DIR = path.join(root, 'data');
  process.env.LIBRARY_DIR = path.join(root, 'library');
  process.env.AUDIOBOOK_DIR = path.join(root, 'audiobooks');
  const { loadState } = await import('../src/store.mjs');
  const { scanLibrary } = await import('../src/library.mjs');
  await loadState();

  const empty = await scanLibrary({ matchCatalog: false });
  assert.equal(empty.empty, true);
  assert.equal(empty.fileCount, 0);
  assert.equal(empty.offerWizard, true);
  assert.deepEqual(empty.authors, []);

  const bookDir = path.join(process.env.LIBRARY_DIR, 'Frank Herbert', 'Dune');
  await fs.mkdir(bookDir, { recursive: true });
  await fs.writeFile(path.join(bookDir, 'Dune.epub'), 'epub');
  await fs.writeFile(path.join(bookDir, 'metadata.json'), JSON.stringify({
    title: 'Dune', authors: ['Frank Herbert'], series: { title: 'Dune Chronicles' },
  }));
  const audioDir = path.join(process.env.AUDIOBOOK_DIR, 'Ursula K. Le Guin', 'A Wizard of Earthsea');
  await fs.mkdir(audioDir, { recursive: true });
  await fs.writeFile(path.join(audioDir, 'earthsea.m4b'), 'audio');

  const scan = await scanLibrary({ matchCatalog: false });
  assert.equal(scan.empty, false);
  assert.equal(scan.fileCount, 2);
  assert.equal(scan.authors.length, 2);
  assert.equal(scan.authors.some((a) => a.name === 'Frank Herbert' && a.booksCount === 1), true);
  assert.equal(scan.authors.some((a) => a.name === 'Ursula K. Le Guin'), true);
  assert.equal(scan.series.some((s) => s.name === 'Dune Chronicles' && s.author === 'Frank Herbert'), true);
});
