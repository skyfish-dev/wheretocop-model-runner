import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchHtml } from '../crawler/http.js';

test('Cloudflare 522 is retried for Yupoo index pages', async () => {
  let calls = 0;
  const html = await fetchHtml('https://seller.x.yupoo.com/categories/123?page=1', {
    maxRetries: 1,
    fetchImpl: async () => ++calls === 1
      ? new Response('origin timeout', { status: 522 })
      : new Response('<html>ok</html>', { status: 200 }),
  });
  assert.equal(calls, 2);
  assert.equal(html, '<html>ok</html>');
});

test('final 404 responses are not retried', async () => {
  let calls = 0;
  await assert.rejects(fetchHtml('https://seller.x.yupoo.com/categories/removed', {
    maxRetries: 3,
    fetchImpl: async () => { calls += 1; return new Response('', { status: 404 }); },
  }), /HTTP 404/);
  assert.equal(calls, 1);
});
