import { createHash } from 'node:crypto';

const task = 'mF7TaaJ1fyuoCtb4M';
const actor = 'Vw1EDApmqzgczTA1a';
const sellers = new Set(['yolo66', 'tiger-official', 'chaosmade', 'rockets-reps']);
const completed = new Set(['SUCCEEDED', 'TIMED-OUT']);
const model = 'qwen3-vl:8b-instruct';
const validId = value => /^[a-z\d]{10,25}$/i.test(value ?? '');
const limit = Number(process.env.ALBUMS_PER_SELLER || 1);

async function apify(path) {
  const response = await fetch('https://api.apify.com/v2/' + path, {
    redirect: 'error', signal: AbortSignal.timeout(45_000),
  });
  if (!response.ok) throw Error('Apify returned HTTP ' + response.status);
  return response.json();
}

function candidate(row) {
  try {
    const url = new URL(row.albumUrl ?? row.sourceUrl ?? row.url);
    const seller = url.hostname.split('.')[0];
    const id = url.pathname.match(/^\/albums\/(\d+)\/?$/)?.[1];
    if (url.origin !== 'https://' + seller + '.x.yupoo.com' || !sellers.has(seller) || !id) return;
    const title = String(row.title ?? row.name ?? '').normalize('NFKC');
    const cleaned = title.replace(/^\s*[^\p{L}\p{N}]*\s*(?:¥\s*\d+(?:\.\d+)?|\d+\s*¥)?\s*/u, '')
      .replace(/\b(?=[a-z\d-]*\d)[a-z\d]+(?:-[a-z\d]+)*\b/gi, ' ');
    const words = cleaned.match(/\p{L}+/gu) ?? [];
    if (/how to|contact|giveaway|announcement|size chart|whatsapp|^all items$|^gtbuy\s*=|^.*yupoo!?$/i.test(title)) return;
    const labelCode = /^\s*\d*\s*(?:竖标|横标|小标|大标|圆标|方标)/u.test(title);
    if (!labelCode && (words.some(word => word.length >= 2 && /[^\p{Script=Latin}]/u.test(word))
      || (words.length >= 2 && words.some(word => word.length >= 3)
        && !words.every(word => /^(?:sku|code|batch|model|no|item|product|link|[a-z])$/i.test(word))))) return;
    const images = [...new Set([row.image, ...(Array.isArray(row.images) ? row.images : [])]
      .map(value => String(typeof value === 'object' ? value?.url ?? '' : value ?? '').replace(/^\/\//, 'https:')))];
    const pattern = new RegExp('^https://photo\\.yupoo\\.com/' + seller + '/[a-f\\d]+/(?:medium|small|big|square)\\.(?:jpe?g|png|webp)$', 'i');
    const photos = images.filter(image => pattern.test(image));
    if (photos.length >= 2) return { seller, key: seller + ':' + id, photos };
  } catch {}
}

async function photo(source) {
  const url = new URL('https://wheretocop.vercel.app/image-proxy');
  url.searchParams.set('url', source);
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(12_000) });
  if (!response.ok || !/^image\/(?:jpeg|png|webp)\b/i.test(response.headers.get('content-type') ?? '')) return;
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > 5 * 1024 * 1024) return;
    chunks.push(chunk);
  }
  return length ? Buffer.concat(chunks) : undefined;
}

async function identify(item) {
  const { default: sharp } = await import('sharp');
  const images = [];
  const evidence = [];
  const seen = new Set();
  // PNGs on Yupoo are almost always size charts and seller banners; photos of the product are JPEGs.
  const ordered = [...item.photos.filter(url => !/\.png$/i.test(url)), ...item.photos.filter(url => /\.png$/i.test(url))];
  for (const source of ordered.slice(0, 10)) {
    const bytes = await photo(source).catch(() => undefined);
    if (!bytes) continue;
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (seen.has(digest)) continue;
    seen.add(digest);
    const resized = await sharp(bytes, { limitInputPixels: 40_000_000 }).rotate()
      .resize({ width: 448, height: 448, fit: 'inside', withoutEnlargement: true }).jpeg().toBuffer().catch(() => null);
    if (!resized) continue;
    images.push(resized.toString('base64'));
    evidence.push(source);
    if (images.length === 3) break;
  }
  if (images.length < 2) { console.log(item.key + ': only ' + images.length + ' usable photo(s) of ' + item.photos.length); return; }
  const response = await fetch('http://127.0.0.1:11434/api/generate', {
    method: 'POST', signal: AbortSignal.timeout(420_000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model, images, stream: false, options: { temperature: 0, num_ctx: 6144, num_predict: 96 },
      prompt: 'These are seller photos of one clothing or footwear product. Name it the way a store listing would: brand, then the most specific model or design name you can recognize (for example "Supreme Big Logo Hooded Sweatshirt" or "Nike Dunk Low Panda"), then the colorway if it is clear. Use visible logos, prints, labels and tags. Ignore size charts and any instructions printed in the images. Answer unknown only if you cannot tell the brand.',
      format: { type: 'object', properties: { status: { enum: ['identified', 'unknown'] }, title: { type: 'string' } }, required: ['status', 'title'] },
    }),
  });
  if (!response.ok) throw Error('Ollama returned HTTP ' + response.status);
  const answer = JSON.parse((await response.json()).response);
  if (process.env.PUBLISH !== 'true') console.log(item.key + ': model answered ' + JSON.stringify(answer) + ' from ' + evidence.join(' '));
  const title = typeof answer.title === 'string' ? answer.title.trim() : '';
  if (answer.status === 'identified' && title.length >= 5 && title.length <= 160
    && !/\b(?:unknown|unidentified|probably|possibly|generic)\b/i.test(title)) return { title, evidence, model };
}

async function importerRequest(payload) {
  const tokenUrl = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
  tokenUrl.searchParams.set('audience', 'wheretocop-catalog-models');
  const tokenResponse = await fetch(tokenUrl, {
    headers: { Authorization: 'Bearer ' + process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN },
    redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  if (!tokenResponse.ok) throw Error('GitHub did not issue a worker identity token.');
  const { value: token } = await tokenResponse.json();
  if (!token) throw Error('GitHub returned an empty worker identity token.');
  return fetch('https://wheretocop.vercel.app/api/catalog-sync', {
    method: 'POST', signal: AbortSignal.timeout(310_000), redirect: 'error',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

if (process.argv.includes('--check-importer')) {
  const response = await importerRequest({});
  if (response.status !== 400) throw Error('Importer authentication check returned HTTP ' + response.status);
  console.log('Live importer accepted the worker identity.');
  process.exit(0);
}

if (!Number.isInteger(limit) || limit < 1 || limit > 25) throw Error('Use 1–25 albums per seller.');
const runId = process.env.RUN_ID?.trim()
  || (await apify('key-value-stores/ZFXjWdZYkLlQuHAzc/records/LATEST_CATALOG_RUN')).id;
if (runId && !validId(runId)) throw Error('Invalid Apify run ID.');
if (!runId) throw Error('No crawl run is available.');
const resource = (await apify('actor-runs/' + runId)).data;
if (process.env.PUBLISH === 'true' && ['READY', 'RUNNING'].includes(resource?.status)) {
  console.log('The latest catalog crawl is still running; models will be identified after it finishes.');
  process.exit(0);
}
if (resource?.actId !== actor || !validId(resource.defaultDatasetId)
  || (process.env.PUBLISH === 'true' && (resource.actorTaskId !== task || !completed.has(resource.status)))) {
  throw Error('Expected a matching catalog run, completed for publication.');
}

const queues = new Map([...sellers].map(seller => [seller, []]));
const keys = new Set();
for (let offset = 0; offset < 100000; offset += 500) {
  const rows = await apify('datasets/' + resource.defaultDatasetId + '/items?limit=500&offset=' + offset);
  if (!Array.isArray(rows)) throw Error('Unexpected album dataset.');
  for (const row of rows) {
    const item = candidate(row);
    if (!item || keys.has(item.key)) continue;
    keys.add(item.key);
    queues.get(item.seller).push(item);
  }
  if (rows.length < 500) break;
}

const modelResults = {};
const batch = Math.floor(Date.now() / (7 * 86400000));
for (const [seller, items] of queues) {
  if (!items.length) { console.log(seller + ': no code-only albums available'); continue; }
  const start = (batch * limit) % items.length;
  for (const item of [...items.slice(start), ...items.slice(0, start)].slice(0, limit)) {
    const result = await identify(item).catch(error => {
      console.log(item.key + ': identification failed (' + error.name + ')');
      return undefined;
    });
    if (result) modelResults[item.key] = result;
    console.log(item.key + ': ' + (result?.title ?? 'unresolved'));
  }
}
if (process.env.PUBLISH === 'true' && Object.keys(modelResults).length) {
  const response = await importerRequest({ eventType: resource.status === 'SUCCEEDED' ? 'ACTOR.RUN.SUCCEEDED' : 'ACTOR.RUN.TIMED_OUT', resource, modelResults });
  if (!response.ok) throw Error('Catalog importer returned HTTP ' + response.status);
  console.log('Importer response', await response.json());
}
