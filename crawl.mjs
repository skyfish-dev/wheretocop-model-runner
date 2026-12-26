// Yupoo crawl on GitHub Actions, in place of the Apify actor: the same crawler code (crawler/runner.js) runs here with
// a small stand-in for the Apify SDK that keeps its state in files (saved between runs by the Actions cache).
// Usage: node crawl.mjs <seller>. Album rows go to the importer in batches (PUBLISH=true) as they are scraped.
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { runActor } from './crawler/runner.js';
import { expandShortLinks } from './shortlinks.mjs';

const seller = process.argv[2];
if (!/^[a-z0-9-]{2,40}$/.test(seller ?? '')) throw Error('Usage: node crawl.mjs <seller>');
const origin = 'https://' + seller + '.x.yupoo.com';
const dir = 'crawl-state/' + seller;
mkdirSync(dir, { recursive: true });
const rowsFile = dir + '/rows.jsonl', deliveredFile = dir + '/delivered.json', knownFile = dir + '/known.json';
const minutes = Number(process.env.CRAWL_MINUTES || 320);

const readJson = (file, fallback) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; } };
const keyValues = prefix => ({
  getValue: async key => readJson(dir + '/' + prefix + '-' + key + '.json', null),
  setValue: async (key, value) => writeFileSync(dir + '/' + prefix + '-' + key + '.json', JSON.stringify(value ?? null)),
});

// Albums already on the site are skipped. Seed: the last Apify crawl's album list, except for sellers whose albums
// still need naming from their rows (those are crawled again so their rows are at hand); then what this crawler delivered.
const resolveSellers = new Set(['rockets-reps', 'yolo66', 'tiger-official', 'chaosmade']);
let known = readJson(knownFile, null);
if (!known) {
  known = [];
  if (!resolveSellers.has(seller) && process.env.FULL !== 'true') {
    const response = await fetch('https://api.apify.com/v2/key-value-stores/ZFXjWdZYkLlQuHAzc/records/RUN_ALBUMS', { signal: AbortSignal.timeout(120_000) });
    if (response.ok) known = ((await response.json()).albums ?? []).filter(key => key.startsWith(seller + '.x.yupoo.com:'));
  }
  writeFileSync(knownFile, JSON.stringify(known));
}
const coverage = keyValues('coverage');
await coverage.setValue('COMPLETED_ALBUMS', known);
console.log(seller + ': ' + known.length + ' albums already known');

const rows = existsSync(rowsFile) ? readFileSync(rowsFile, 'utf8').split('\n').flatMap(line => { try { return line ? [JSON.parse(line)] : []; } catch { return []; } }) : [];
let delivered = readJson(deliveredFile, 0);
const observedAt = new Date().toISOString();
const crawlId = (process.env.GITHUB_RUN_ID || 'local') + '-' + seller;
let sending = Promise.resolve(), failures = 0;

async function importerRequest(payload) {
  const tokenUrl = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
  tokenUrl.searchParams.set('audience', 'wheretocop-catalog-models');
  const tokenResponse = await fetch(tokenUrl, { headers: { Authorization: 'Bearer ' + process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN }, signal: AbortSignal.timeout(10000) });
  if (!tokenResponse.ok) throw Error('GitHub did not issue a worker identity token.');
  const { value: token } = await tokenResponse.json();
  return fetch('https://wheretocop.vercel.app/api/catalog-sync', {
    method: 'POST', signal: AbortSignal.timeout(310_000), redirect: 'error',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

// Deliveries run one at a time, 500 rows each; a failed batch is retried twice, then left for the next run.
function deliver(all = false) {
  if (process.env.PUBLISH !== 'true') return sending;
  sending = sending.then(async () => {
    while (rows.length - delivered >= (all ? 1 : 500)) {
      const batch = await expandShortLinks(rows.slice(delivered, delivered + 500));
      let ok = false;
      for (let attempt = 1; attempt <= 3 && !ok; attempt++) {
        try {
          const response = await importerRequest({ crawlRows: batch, crawlId, observedAt });
          const text = (await response.text()).slice(0, 160);
          console.log('Delivered ' + batch.length + ' rows (' + (delivered + batch.length) + '/' + rows.length + '): HTTP ' + response.status + ' ' + text);
          ok = response.ok;
        } catch (error) { console.log('Delivery failed: ' + error.message); }
        if (!ok) await new Promise(resolve => setTimeout(resolve, 20000 * attempt));
      }
      if (!ok) { failures++; return; }
      delivered += batch.length;
      writeFileSync(deliveredFile, JSON.stringify(delivered));
    }
  });
  return sending;
}

const run = keyValues('run');
const Actor = {
  ...run,
  createProxyConfiguration: async () => undefined,
  openKeyValueStore: async () => coverage,
  openDataset: async () => ({
    getData: async ({ offset, limit }) => ({ items: rows.slice(offset, offset + limit).map(row => ({ albumUrl: row.albumUrl })) }),
  }),
  pushData: async item => {
    if (!item?.albumUrl) return;
    rows.push(item);
    appendFileSync(rowsFile, JSON.stringify(item) + '\n');
    if (rows.length - delivered >= 500) deliver();
  },
  on: () => {},
  apifyClient: { run: () => ({ get: async () => ({ status: 'SUCCEEDED' }) }) },
};
const log = { info: message => console.log(message), warning: message => console.log('Warning: ' + message), error: message => console.log('Error: ' + message) };

const input = {
  urls: [origin + '/albums', origin + '/categories'],
  fields: ['images', 'title', 'description'],
  maxAlbumsPerStore: Number.MAX_SAFE_INTEGER,
  maxPages: 500,
  albumConcurrency: Number(process.env.ALBUM_CONCURRENCY || 6),
  requestDelayMs: Number(process.env.REQUEST_DELAY_MS || 120),
  maxRetries: 4,
  coverageStore: 'local',
  skipKnownAlbums: true,
};

const finish = async (reason, more) => {
  await deliver(true);
  // Known for next time: the seed plus every album delivered to the importer.
  const keys = new Set(known);
  for (const row of rows.slice(0, delivered)) {
    const id = new URL(row.albumUrl).pathname.match(/\/albums\/(\d+)/)?.[1];
    if (id) keys.add(seller + '.x.yupoo.com:' + id);
  }
  writeFileSync(knownFile, JSON.stringify([...keys]));
  mkdirSync('crawl-out', { recursive: true });
  writeFileSync('crawl-out/' + seller + '.jsonl', rows.map(row => JSON.stringify(row)).join('\n'));
  // Once everything is delivered, the next run starts afresh from the known list (only new albums).
  if (!more && delivered === rows.length) {
    writeFileSync(rowsFile, ''); writeFileSync(deliveredFile, '0');
    await run.setValue('CRAWL_STATE', null);
  }
  console.log(seller + ': ' + reason + '. ' + rows.length + ' rows scraped this crawl, ' + delivered + ' delivered' + (failures ? ', ' + failures + ' batch(es) failed' : ''));
  if (more && process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'more=true\n');
  process.exit(0);
};
// CRAWL_DEADLINE (ms since epoch) is shared by restarts of the same job, so a restart does not reset the time limit.
const deadline = Number(process.env.CRAWL_DEADLINE) || Date.now() + minutes * 60_000;
setTimeout(() => finish('time limit reached, continuing in a new run', true), Math.max(1000, deadline - Date.now())).unref();
try {
  const stats = await runActor(Actor, log, input);
  await finish('crawl ' + stats.status + ' (' + stats.albumUrls + ' albums listed, ' + stats.failed + ' failed)', false);
} catch (error) {
  console.log('Crawl error: ' + error.message);
  await finish('stopped by an error', false);
}
