import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

test('Settings and Discover no longer include Reddit', async () => {
  const app = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const server = await fs.readFile(new URL('../server.mjs', import.meta.url), 'utf8');
  const catalog = await fs.readFile(new URL('../src/catalog.mjs', import.meta.url), 'utf8');
  const readme = await fs.readFile(new URL('../README.md', import.meta.url), 'utf8');
  const compose = await fs.readFile(new URL('../docker-compose.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(app, /reddit/i);
  assert.doesNotMatch(app, /r\/Fantasy|r\/printSF/);
  assert.doesNotMatch(app, /redditClient|redditOn|test-reddit|Client secret/);
  assert.doesNotMatch(readme, /reddit/i);
  assert.doesNotMatch(compose, /reddit/i);
  assert.doesNotMatch(catalog, /reddit/i);
  assert.match(catalog, /COMMUNITY_ROWS/);
  assert.doesNotMatch(server, /test\/reddit|redditBot|mentionIndex|reddit-mentions|reddit-bot/);
  await assert.rejects(fs.access(new URL('../src/reddit-bot.mjs', import.meta.url)));
  await assert.rejects(fs.access(new URL('../src/reddit-mentions.mjs', import.meta.url)));
});
