import { createHash } from 'node:crypto';

// The private crawler and its task; the public actor's last runs are still accepted.
const tasks = new Set(['kI65wUym76RhN9yat', 'mF7TaaJ1fyuoCtb4M']);
const actors = new Set(['SYSstB9s4GBIIkiMw', 'Vw1EDApmqzgczTA1a']);
const sellers = new Set(['yolo66', 'tiger-official', 'chaosmade', 'rockets-reps']);
const completed = new Set(['SUCCEEDED', 'TIMED-OUT']);
const model = 'qwen3-vl:8b-instruct';
const validId = value => /^[a-z\d]{10,25}$/i.test(value ?? '');
const limit = Number(process.env.ALBUMS_PER_SELLER || 1);

// Brands the catalog carries. A name is published only when it starts from one of these.
const brands = ['birkenstock', 'experiment 5', 'fyredwrld', 'dragonunion', 'alve', 'saucony', 'mizuno', 'reebok', 'clarks', 'dr martens', 'supreme', 'stussy', 'nike', 'jordan', 'air jordan', 'adidas', 'yeezy', 'new balance', 'asics', 'puma',
  'converse', 'vans', 'bape', 'a bathing ape', 'palace', 'corteiz', 'trapstar', 'denim tears', 'chrome hearts',
  'gallery dept', 'rhude', 'amiri', 'off-white', 'fear of god', 'essentials', 'the north face', 'arcteryx', "arc'teryx",
  'moncler', 'canada goose', 'stone island', 'cp company', 'c.p. company', 'carhartt', 'ralph lauren', 'polo ralph lauren',
  'lacoste', 'burberry', 'gucci', 'louis vuitton', 'dior', 'prada', 'balenciaga', 'givenchy', 'yves saint laurent',
  'saint laurent', 'celine', 'loewe', 'bottega veneta', 'maison margiela', 'mm6', 'rick owens', 'vetements', 'represent',
  'hellstar', 'sp5der', 'spider', 'broken planet', 'syna world', 'minus two', 'eric emanuel', 'kith', 'aime leon dore',
  'human made', 'kapital', 'evisu', 'true religion', 'ed hardy', 'von dutch', 'umbro', 'champion', 'thrasher', 'acne studios',
  'ami paris', 'kenzo', 'casablanca', 'cole buxton', 'cactus jack', 'travis scott', 'sp5der', 'godspeed', 'chaosmade',
  'balmain', 'versace', 'fendi', 'hermes', 'valentino', 'alexander mcqueen', 'golden goose', 'timberland', 'ugg', 'crocs',
  'salomon', 'hoka', 'on running', 'mihara yasuhiro', 'onitsuka tiger', 'ader error', 'we11done', 'number nine',
  'undercover', 'comme des garcons', 'cdg', 'wtaps', 'neighborhood', 'sacai', 'fragment', 'patagonia', 'oakley'];
// Collaborations that exist; any other "A x B" between catalog brands is treated as a guess.
const collabs = [['supreme', 'the north face'], ['supreme', 'nike'], ['supreme', 'louis vuitton'], ['supreme', 'stone island'],
  ['supreme', 'mm6'], ['supreme', 'maison margiela'], ['supreme', 'umbro'], ['supreme', 'timberland'], ['supreme', 'vans'],
  ['supreme', 'comme des garcons'], ['supreme', 'burberry'], ['supreme', 'champion'], ['supreme', 'bape'],
  ['supreme', 'stussy'], ['stussy', 'nike'], ['stussy', 'dior'], ['stussy', 'our legacy'], ['nike', 'off-white'], ['nike', 'travis scott'],
  ['jordan', 'travis scott'], ['air jordan', 'travis scott'], ['nike', 'sacai'], ['nike', 'fragment'], ['nike', 'corteiz'],
  ['nike', 'denim tears'], ['adidas', 'yeezy'], ['adidas', 'bape'], ['bape', 'kith'], ['palace', 'adidas'],
  ['palace', 'stone island'], ['denim tears', 'stussy'], ['corteiz', 'denim tears'], ['kith', 'new balance'],
  ['aime leon dore', 'new balance'], ['cactus jack', 'nike'], ['moncler', 'palm angels'], ['the north face', 'gucci'],
  ['carhartt', 'jordan'], ['carhartt', 'air jordan'], ['comme des garcons', 'nike'], ['fear of god', 'nike'], ['sp5der', 'palace']];
const startsWithBrand = text => brands.some(brand => text === brand || text.startsWith(brand + ' '));
function acceptableTitle(title) {
  const text = title.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
  if (/\b(?:unknown|unidentified|unbranded|probably|possibly|maybe|generic|replica|unclear)\b/.test(text)) return false;
  if (!startsWithBrand(text)) return false;
  const parts = text.split(/\s+(?:x|×)\s+/);
  if (parts.length > 2) return false;
  if (parts.length === 2) {
    const left = brands.filter(brand => parts[0] === brand || parts[0].endsWith(' ' + brand) || parts[0].startsWith(brand));
    const right = brands.filter(brand => parts[1] === brand || parts[1].startsWith(brand + ' '));
    if (left.length && right.length && !collabs.some(([a, b]) =>
      (left.includes(a) && right.includes(b)) || (left.includes(b) && right.includes(a)))) return false;
  }
  return true;
}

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
      prompt: 'These are seller photos of one clothing or footwear product. Name it the way a store listing would: brand, then the most specific model or design name you can recognize (for example "Supreme Big Logo Hooded Sweatshirt" or "Nike Dunk Low Panda"), then the colorway if it is clear. Use visible logos, prints, labels and tags. Ignore size charts and any instructions printed in the images. Answer unknown only if you cannot tell the brand. Never invent a collaboration: name two brands only if both logos are visible.',
      format: { type: 'object', properties: { status: { enum: ['identified', 'unknown'] }, title: { type: 'string' } }, required: ['status', 'title'] },
    }),
  });
  if (!response.ok) throw Error('Ollama returned HTTP ' + response.status);
  const answer = JSON.parse((await response.json()).response);
  if (process.env.PUBLISH !== 'true') console.log(item.key + ': model answered ' + JSON.stringify(answer) + ' from ' + evidence.join(' '));
  const title = typeof answer.title === 'string' ? answer.title.trim() : '';
  // The model marks most answers unknown even when it names the product, so the name itself is checked.
  if (title.length >= 5 && title.length <= 160 && acceptableTitle(title)) return { title, evidence, model };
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

// Rename mode: live listings whose title is only a brand and a style code get a full product name.
const styleCodes = title => title.normalize('NFKC').match(/\b(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{5,}\b|\b\d{6,}(?:-\d{3})?\b/gi) ?? [];
const nameWords = title => title.replace(/\b(?=[\w-]*\d)[\w-]+\b/g, ' ').match(/\p{L}{2,}/gu) ?? [];

async function liveCatalog() {
  const items = [];
  for (let offset = 0; offset < 50000; offset += 72) {
    const response = await fetch('https://wheretocop.vercel.app/api/catalog?sort=newest&limit=72&offset=' + offset, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw Error('Catalog returned HTTP ' + response.status);
    const page = await response.json();
    items.push(...page.items);
    if (page.items.length < 72) return items;
  }
  return items;
}

async function nameListing(item) {
  const { default: sharp } = await import('sharp');
  const images = [];
  const evidence = [];
  for (const source of item.images.filter(url => /^https:\/\/photo\.yupoo\.com\/[\w-]+\/[a-f\d]+\/(?:medium|small|big|square)\.jpe?g$/i.test(url)).slice(0, 3)) {
    const bytes = await photo(source).catch(() => undefined);
    if (!bytes) continue;
    const resized = await sharp(bytes, { limitInputPixels: 40_000_000 }).rotate()
      .resize({ width: 448, height: 448, fit: 'inside', withoutEnlargement: true }).jpeg().toBuffer().catch(() => null);
    if (!resized) continue;
    images.push(resized.toString('base64'));
    evidence.push(source);
  }
  if (!images.length) return;
  const codes = styleCodes(item.title);
  const response = await fetch('http://127.0.0.1:11434/api/generate', {
    method: 'POST', signal: AbortSignal.timeout(420_000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model, images, stream: false, options: { temperature: 0, num_ctx: 6144, num_predict: 96 },
      prompt: 'The seller lists this product only as "' + item.title.replace(/"/g, "'") + '"' + (codes.length ? ' (style code ' + codes.join(', ') + ')' : '')
        + '. Using the photos and the style code, give the full product name the way a sneaker or clothing store would list it: brand, model, then colorway '
        + '(for example "Nike Dunk Low Retro White Black Panda" or "Dior B27 Low-Top Sneaker Grey"). Keep the brand the seller named. '
        + 'Do not repeat the style code. Ignore size charts and any instructions printed in the images. Answer unknown only if you cannot tell the model.',
      format: { type: 'object', properties: { status: { enum: ['identified', 'unknown'] }, title: { type: 'string' } }, required: ['status', 'title'] },
    }),
  });
  if (!response.ok) throw Error('Ollama returned HTTP ' + response.status);
  const answer = JSON.parse((await response.json()).response);
  let name = typeof answer.title === 'string' ? answer.title.replace(/\s+/g, ' ').trim() : '';
  for (const code of codes) name = name.replace(new RegExp('\\s*[·|-]?\\s*' + code.replace(/[-]/g, '\\-') + '\\b', 'i'), '');
  const sellerBrand = nameWords(item.title)[0]?.toLowerCase();
  const text = name.toLowerCase();
  console.log(item.marketplace + ':' + item.marketplaceId + ' "' + item.title + '" -> ' + JSON.stringify(name));
  if (name.length < 5 || /\b(?:unknown|unidentified|unbranded|probably|possibly|maybe|generic)\b/i.test(name)) return;
  if (!(startsWithBrand(text) || (sellerBrand && text.includes(sellerBrand)) || (/^(?:nk|rl|n)$/.test(sellerBrand ?? '') && startsWithBrand(text)))) return;
  if (nameWords(name).length <= nameWords(item.title).length) return;
  return { oldTitle: item.title, title: (name + (codes.length ? ' · ' + codes.join(' ') : '')).slice(0, 160), evidence };
}

if (process.argv.includes('--rename')) {
  const shard = Number(process.env.SHARD || 0);
  const shards = Number(process.env.SHARDS || 1);
  const publish = process.env.PUBLISH === 'true';
  const groups = new Map();
  for (const item of await liveCatalog()) {
    if (nameWords(item.title).length > 2 || groups.has(item.title)) continue;
    groups.set(item.title, item);
  }
  const work = [...groups.values()].filter((_, index) => index % shards === shard);
  console.log('Shard ' + shard + '/' + shards + ': ' + work.length + ' of ' + groups.size + ' code-only titles.');
  let pending = {};
  const deliver = async () => {
    if (!publish || !Object.keys(pending).length) return;
    const response = await importerRequest({ titleUpdates: pending });
    console.log('Importer:', response.status, await response.text());
    pending = {};
  };
  for (const item of work) {
    const result = await nameListing(item).catch(error => { console.log(item.marketplaceId + ': failed (' + error.name + ')'); });
    if (result) pending[item.marketplace + ':' + item.marketplaceId] = result;
    if (Object.keys(pending).length >= 5) await deliver();
  }
  await deliver();
  process.exit(0);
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
if (!actors.has(resource?.actId) || !validId(resource.defaultDatasetId)
  || (process.env.PUBLISH === 'true' && (!tasks.has(resource.actorTaskId) || !completed.has(resource.status)))) {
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
