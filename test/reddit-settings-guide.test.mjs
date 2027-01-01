import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

test('Reddit settings include a setup guide for the client id and secret', async () => {
  const app = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(app, /id="reddit-setup-guide"/);
  assert.match(app, /reddit\.com\/prefs\/apps/);
  assert.match(app, /ticket_form_id=14868593862164/);
  assert.match(app, /Responsible Builder Policy/);
  assert.match(app, /Choose <strong>script<\/strong>/);
  assert.match(app, /installed app/);
  assert.match(app, /http:\/\/localhost:8080/);
  assert.match(app, /client id is the short string under the app name/);
  assert.match(app, /labeled <strong>secret<\/strong>/);
});
