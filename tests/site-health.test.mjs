import test from 'node:test';
import assert from 'node:assert/strict';
import { siteHealth } from '../site-health.mjs';

test('catalog health bypasses caches without unsupported query parameters', async () => {
  let request;
  const health = siteHealth({
    catalog: 'https://wheretocop.vercel.app/api/catalog',
    minimum: 1,
    every: 0,
    now: () => 1000,
    fetchImpl: async (url, options) => {
      request = { url: String(url), options };
      return new Response(JSON.stringify({ total: 55_000 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(await health.problem(), undefined);
  const url = new URL(request.url);
  assert.equal(url.searchParams.get('limit'), '1');
  assert.deepEqual([...url.searchParams.keys()], ['limit']);
  assert.equal(request.options.cache, 'no-store');
  assert.equal(request.options.headers['cache-control'], 'no-cache');
});
