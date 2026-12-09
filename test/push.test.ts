import './setup-env';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('vapidSubject repairs values web-push would reject', async () => {
  const { vapidSubject } = await import('../src/services/pushService');
  assert.equal(vapidSubject('bratipster'), 'mailto:support@bratipsters.com');
  assert.equal(vapidSubject('me@bratipsters.com'), 'mailto:me@bratipsters.com');
  assert.equal(vapidSubject('bratipsters.com'), 'https://bratipsters.com');
  assert.equal(vapidSubject('mailto:a@b.com'), 'mailto:a@b.com');
});

test('notification audience: public site hides admin housekeeping, Admin app shows it', async () => {
  const { audienceQuery } = await import('../src/models/Notification');
  assert.deepEqual(Object.keys(audienceQuery(undefined, 'admin')), ['$nor']);
  assert.deepEqual(Object.keys(audienceQuery('admin', 'admin')), ['$or']);
  assert.deepEqual(Object.keys(audienceQuery('admin', 'user')), ['$nor']); // scope=admin is ignored for non-admins
});
