// Stops the photo indexer when the live site or its database struggles. The next hourly run tries again.
// The live catalog is checked by its number of products: a site in trouble can still answer quickly with a short list.
export function siteHealth({ catalog, minimum = 10_000, slow = 10_000, every = 120_000, window = 600_000, now = Date.now, fetchImpl = fetch }) {
  let checked = -Infinity;
  let badChecks = 0;
  let strain = [];
  async function check() {
    const url = new URL(catalog);
    url.searchParams.set('limit', '1');
    const started = now();
    try {
      // The catalog validates its query string, so bypass caches with request options instead
      // of an unsupported cache-busting parameter that would make the health check return 400.
      const response = await fetchImpl(url, {
        signal: AbortSignal.timeout(30_000), cache: 'no-store', headers: { 'cache-control': 'no-cache' },
      });
      if (!response.ok) return 'the catalog answered HTTP ' + response.status;
      const { total } = await response.json();
      if (!(total >= minimum)) return 'the catalog shows only ' + total + ' products';
      if (now() - started > slow) return 'the catalog took ' + Math.round((now() - started) / 1000) + ' s';
    } catch (error) { return 'the catalog did not answer: ' + error.message; }
  }
  return {
    // Call for every request to the database that failed or was very slow.
    strained() { strain.push(now()); },
    // Resolves to the reason to stop, or undefined.
    async problem() {
      strain = strain.filter(time => now() - time < window);
      if (strain.length >= 3) return 'the database failed or was slow ' + strain.length + ' times within ten minutes';
      if (now() - checked < every && !badChecks) return;
      checked = now();
      const bad = await check();
      badChecks = bad ? badChecks + 1 : 0;
      if (bad) console.log('Site check: ' + bad);
      // One bad answer can be a coincidence, such as a server that is just starting.
      if (badChecks >= 2) return bad;
      if (badChecks) { await new Promise(resolve => setTimeout(resolve, every === 0 ? 0 : 20_000)); return this.problem(); }
    },
  };
}
