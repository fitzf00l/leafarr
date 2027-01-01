import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

test('Reddit settings say new apps cannot be created and an existing app can be reused', async () => {
  const app = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(app, /id="reddit-setup-guide"/);
  assert.match(app, /no longer lets accounts create new OAuth apps/);
  assert.match(app, /reddit\.com\/prefs\/apps/);
  assert.match(app, /script<\/strong> or <strong>web app<\/strong>/);
  assert.match(app, /reuse its client id and secret/);
  assert.match(app, /installed app/);
  assert.match(app, /labeled <strong>secret<\/strong>/);
  assert.match(app, /public Goodreads lists/);
  assert.doesNotMatch(app, /create another app/);
  assert.doesNotMatch(app, /create an app/);
  assert.doesNotMatch(app, /Create the app/);
  assert.doesNotMatch(app, /request Data API access/);
  assert.doesNotMatch(app, /ticket_form_id=14868593862164/);
  assert.doesNotMatch(app, /http:\/\/localhost:8080/);
});
