import assert from 'node:assert/strict';
import test from 'node:test';
import { assertLocalRequest, readSmallJson } from '../lib/request-security';

const request = (headers: Record<string, string> = {}, body = '{}') => new Request('http://127.0.0.1:3000/api/reviews', {
  method: 'POST', headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', 'content-type': 'application/json', ...headers }, body
});

test('localhost writes require exact same-origin JSON requests', () => {
  assert.doesNotThrow(() => assertLocalRequest(request(), true));
  assert.throws(() => assertLocalRequest(request({ origin: 'https://example.invalid' }), true), /local asset library/);
  assert.throws(() => assertLocalRequest(request({ host: 'evil.invalid:3000' }), true), /localhost/);
  assert.throws(() => assertLocalRequest(request({ origin: '' }), true), /local asset library/);
  assert.throws(() => assertLocalRequest(request({ 'sec-fetch-site': 'cross-site' })), /Cross-site/);
  assert.throws(() => assertLocalRequest(request({ 'content-type': 'text/plain' }), true), /application\/json/);
});

test('request parsing bounds body bytes and rejects malformed or nonobject JSON', async () => {
  assert.deepEqual(await readSmallJson(request({}, '{"ok":true}')), { ok: true });
  await assert.rejects(readSmallJson(request({}, '[]')), /Invalid JSON/);
  await assert.rejects(readSmallJson(request({}, '{')), /Invalid JSON/);
  await assert.rejects(readSmallJson(request({}, JSON.stringify({ notes: 'x'.repeat(70_000) }))), /too large/);
});
