// Indexes product photos for search by photo. Listings are claimed from the site in small batches, so any number of
// machines can work at once, and a machine that stops halfway only delays its batch: the lease runs out and another
// machine takes it. Photos that are already indexed are not downloaded again.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { siteHealth } from './site-health.mjs';
import { directPhotoURL, fetchDirectPhoto, boundedPhotoBytes } from './direct-photo.mjs';
const { model, pixels, vectors, toText } = createRequire(import.meta.url)('./visual/photo-vectors.js');

const site = process.env.INDEX_SITE || 'https://wheretocop.vercel.app/api/visual-index';
const minutes = Number(process.env.INDEX_MINUTES || 300);
const batchSize = Number(process.env.INDEX_BATCH || 10);
const downloads = 8;
// The live site, the scraper and this job share one small database. After each batch the job stays away from it for
// ten times as long as the database took, so it uses a tenth of its time at most, and less whenever it is busy.
const restFactor = Number(process.env.INDEX_REST || 10);
const health = siteHealth({ catalog: new URL('/api/catalog', site), minimum: Number(process.env.INDEX_MIN_PRODUCTS || 10_000) });
const deadline = Date.now() + minutes * 60_000;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

let identity;
async function token() {
  if (identity?.expires > Date.now()) return identity.value;
  const url = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set('audience', 'wheretocop-catalog-models');
  const response = await fetch(url, { headers: { Authorization: 'Bearer ' + process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN }, signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw Error('GitHub did not issue a worker identity token.');
  identity = { value: (await response.json()).value, expires: Date.now() + 120_000 };
  return identity.value;
}

async function call(body) {
  for (let attempt = 1; ; attempt++) {
    const asked = Date.now();
    try {
      const response = await fetch(site, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
        headers: { Authorization: 'Bearer ' + await token(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: model.name, ...body }),
      });
      if (response.ok) {
        const value = await response.json();
        if (Date.now() - asked > 15_000) health.strained();
        return value;
      }
      const problem = Error('The site answered HTTP ' + response.status + ' ' + (await response.text()).slice(0, 160));
      // The site refuses this identity, model or data; asking again cannot help.
      problem.final = [400, 401, 402, 403, 409, 429].includes(response.status);
      throw problem;
    } catch (error) {
      if (error.final) throw error;
      health.strained();
      if (attempt === 5) throw error;
      await wait(4000 * attempt ** 2);
    }
  }
}

// The same key as wheretocop_photo_key in the database.
const keyOf = url => url.match(/^https:\/\/photo\.yupoo\.com\/[A-Za-z0-9-]+\/([A-Fa-f0-9]+)\//)?.[1] ?? createHash('md5').update(url).digest('hex');

// Resolves to pixels, or null when the photo no longer exists or is not a picture. Throws when it may work later.
async function load(url, seller) {
  // Fail before retrying a proxied URL. The listing remains eligible for a future direct download.
  directPhotoURL(url, site);
  const small = url.replace(/^(https:\/\/photo\.yupoo\.com\/[^/]+\/[^/]+\/)(?:medium|big)\./, '$1small.');
  for (const source of new Set([small, url])) {
    let response;
    for (let attempt = 1; ; attempt++) {
      try {
        response = await fetchDirectPhoto(source, { headers: { accept: 'image/jpeg,image/png,image/webp', ...(seller && { referer: 'https://' + seller + '.x.yupoo.com/' }) },
          signal: AbortSignal.timeout(15_000) }, { site });
        if (response.status < 429 || attempt === 3) break;
        await response.body?.cancel();
      } catch (error) { if (attempt === 3) throw Error('Photo download failed: ' + error.name); }
      await wait(1500 * attempt);
    }
    if ([403, 404, 410].includes(response.status)) { await response.body?.cancel(); continue; }
    if (!response.ok) throw Error('Photo download returned HTTP ' + response.status);
    if (!/^image\//.test(response.headers.get('content-type') ?? '')) { await response.body?.cancel(); continue; }
    const bytes = await boundedPhotoBytes(response, 10 * 1024 * 1024);
    if (!bytes) continue;
    const rgb = await pixels(bytes).catch(() => null);
    if (rgb) return rgb;
  }
  return null;
}

async function indexListings(listings) {
  const jobs = listings.flatMap(listing => listing.photos.filter(url => !listing.done.includes(keyOf(url))).map(url => ({ listing, url, key: keyOf(url) })));
  const bySource = new Map();
  for (const job of jobs) {
    const source = (job.listing.seller ?? '') + ' ' + job.url;
    if (!bySource.has(source)) bySource.set(source, job);
    job.shared = bySource.get(source);
  }
  const unique = [...bySource.values()];
  let next = 0;
  await Promise.all(Array.from({ length: downloads }, async () => {
    while (next < unique.length) {
      const job = unique[next++];
      try { job.rgb = await load(job.url, job.listing.seller); } catch (error) { job.error = error.message; }
    }
  }));
  const ready = unique.filter(job => job.rgb);
  for (let index = 0; index < ready.length; index += 8) {
    const group = ready.slice(index, index + 8);
    (await vectors(group.map(job => job.rgb))).forEach((vector, n) => { group[n].vector = vector; group[n].rgb = null; });
  }
  for (const job of jobs) {
    job.vector = job.shared.vector;
    job.error = job.shared.error;
  }
  return { photos: jobs.filter(job => job.vector).length, reused: jobs.length - unique.length, failed: jobs.filter(job => job.error).length, results: listings.map(listing => {
    const own = jobs.filter(job => job.listing === listing);
    const gone = new Set(own.filter(job => !job.vector && !job.error).map(job => job.key));
    return {
      listing_id: listing.listing_id, revision: listing.revision, keep: listing.photos.map(keyOf).filter(key => !gone.has(key)),
      vectors: own.filter(job => job.vector).map(job => ({ photo: job.key, embedding: toText(job.vector) })),
      error: own.find(job => job.error)?.error,
    };
  }) };
}

let lastImportCheck = -Infinity;
let importWarning;
async function liveImportProblem() {
  const { GITHUB_REPOSITORY, GH_TOKEN } = process.env;
  if (!GITHUB_REPOSITORY || !GH_TOKEN) return;
  if (Date.now() - lastImportCheck < 120_000) return importWarning;
  lastImportCheck = Date.now();
  try {
    const active = await Promise.all(['crawl.yml', 'identify.yml'].map(async workflow => {
      const response = await fetch('https://api.github.com/repos/' + GITHUB_REPOSITORY + '/actions/workflows/' + workflow + '/runs?status=in_progress&per_page=1', {
        headers: { Authorization: 'Bearer ' + GH_TOKEN, Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw Error('GitHub HTTP ' + response.status);
      return (await response.json()).total_count > 0;
    }));
    importWarning = active.some(Boolean) ? 'a catalog crawl or processing run started' : undefined;
  } catch (error) {
    importWarning = 'catalog activity could not be checked: ' + error.message;
  }
  return importWarning;
}

const started = Date.now();
let results, products = 0, photos = 0, failed = 0, reused = 0, badBatches = 0, trouble;
while (true) {
  trouble = await liveImportProblem() ?? await health.problem();
  // Finished work is still saved, but nothing new is taken.
  const more = !trouble && Date.now() < deadline && badBatches < 3;
  if (trouble && !results) break;
  const asked = Date.now();
  const { listings } = await call({ results, claim: more ? batchSize : 0 });
  if (!listings.length) break;
  const rested = wait(Math.min(120_000, (Date.now() - asked) * restFactor));
  const done = await indexListings(listings);
  results = done.results;
  products += listings.length; photos += done.photos; failed += done.failed; reused += done.reused;
  // When most downloads fail the photo host is refusing this machine. Stop instead of using up every product's tries.
  badBatches = done.failed > done.photos ? badBatches + 1 : 0;
  await rested;
  const rate = photos / ((Date.now() - started) / 1000);
  console.log(products + ' products, ' + photos + ' photos (' + rate.toFixed(1) + '/s)' + (failed ? ', ' + failed + ' failed downloads' : ''));
}
console.log('Finished: ' + products + ' products, ' + photos + ' photos in ' + Math.round((Date.now() - started) / 60_000) + ' min; reused ' + reused + ' photo results');
if (badBatches >= 3) { console.log('Stopped early: the photo host is refusing downloads'); process.exitCode = 1; }
if (trouble) { console.log('Stopped early to protect the site: ' + trouble); process.exitCode = 1; }
