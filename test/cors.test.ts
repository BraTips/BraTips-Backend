import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.CORS_ORIGINS = 'https://bra-tips-public-*-rex-8e81b5ed.vercel.app,https://extra.example.com';
const load = () => import('../src/config/cors');

test('wildcard allows own Vercel previews only', async () => {
  const { corsAllowed } = await load();
  assert.equal(corsAllowed('https://bra-tips-public-6vu1yacwg-rex-8e81b5ed.vercel.app'), true);
  assert.equal(corsAllowed('https://bra-tips-public-a32i0k07y-rex-8e81b5ed.vercel.app/'), true);
  assert.equal(corsAllowed('https://bra-tips-public-x-evil.vercel.app'), false);
  assert.equal(corsAllowed('https://evil.vercel.app'), false);
  assert.equal(corsAllowed('https://bra-tips-public-a.b-rex-8e81b5ed.vercel.app'), false); // * is one label only
});

test('exact origins and localhost still work', async () => {
  const { corsAllowed } = await load();
  assert.equal(corsAllowed('https://extra.example.com'), true);
  assert.equal(corsAllowed('http://localhost:5173'), true);
  assert.equal(corsAllowed('https://random.example.org'), false);
});
