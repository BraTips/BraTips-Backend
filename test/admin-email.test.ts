import { test } from 'node:test';
import assert from 'node:assert/strict';
import { messageToHtml, personalize, buildEmail } from '../src/services/adminEmailService';

test('admin message is escaped, paragraphs and links are formatted', () => {
  const html = messageToHtml('Hi <script>alert(1)</script>\nsecond line\n\nVisit https://bratipsters.com/tipsters now');
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.equal((html.match(/<p /g) || []).length, 2);
  assert.ok(html.includes('<br>'));
  assert.ok(html.includes('href="https://bratipsters.com/tipsters"'));
});

test('{name} uses the first name and falls back safely', () => {
  assert.equal(personalize('Hello {name}!', 'Kofi Mensah'), 'Hello Kofi!');
  assert.equal(personalize('Hello {NAME}!', ''), 'Hello there!');
});

test('bulk emails carry an unsubscribe link, direct ones do not', () => {
  assert.ok(buildEmail('Subj', 'Body', 'Ama', 'https://x.test/unsub').includes('https://x.test/unsub'));
  assert.ok(!buildEmail('Subj', 'Body', 'Ama').includes('Unsubscribe'));
});
