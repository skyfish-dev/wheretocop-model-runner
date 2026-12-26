// Weidian short links (k.youshop10.com/xxxx, "Link1：…") are resolved here on the runner, where there is no time
// limit, and written into the album description as plain Weidian item links before rows go to the importer.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const pattern = /https?:\/\/k\.youshop10\.com\/[A-Za-z0-9_=-]{4,32}/g;
const cacheFile = 'shortlinks-cache.json';
const cache = existsSync(cacheFile) ? JSON.parse(readFileSync(cacheFile, 'utf8')) : {};

// YOLO's LAB Superstar II albums share a mistyped short link. The corrected destination
// was verified against the batch name and style codes on the Weidian item page.
const verifiedShortLinks = new Map([['V3837czQ9', '7878861706']]);
const verifiedItem = link => verifiedShortLinks.get(new URL(link).pathname.slice(1));
const itemId = link => verifiedItem(link) ?? cache[link];

async function resolve(link) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(link.replace(/^http:/, 'https:'), { redirect: 'manual', signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'Mozilla/5.0' } });
      await response.body?.cancel();
      const target = new URL(response.headers.get('location') ?? '', link);
      const id = target.searchParams.get('itemID');
      if (target.protocol === 'https:' && /(?:^|\.)weidian\.com$/i.test(target.hostname) && /^\d{6,20}$/.test(id ?? '')) return id;
      if (response.status === 404 || response.status === 410 || (response.status >= 300 && response.status < 400)) return null;
    } catch {}
    await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
  }
  return undefined;
}

export async function expandShortLinks(rows) {
  const links = [...new Set(rows.flatMap(row => String(row.description ?? '').match(pattern) ?? []))].filter(link => !verifiedItem(link) && !(link in cache));
  for (let index = 0; index < links.length; index += 12) {
    await Promise.all(links.slice(index, index + 12).map(async link => { const id = await resolve(link); if (id !== undefined) cache[link] = id; }));
  }
  if (links.length) writeFileSync(cacheFile, JSON.stringify(cache));
  let changed = 0;
  for (const row of rows) {
    const description = String(row.description ?? '');
    const next = description.replace(pattern, link => itemId(link) ? 'https://weidian.com/item.html?itemID=' + itemId(link) : link);
    if (next !== description) { row.description = next; changed++; }
  }
  if (links.length) console.log('Short links: ' + links.filter(l => cache[l]).length + ' of ' + links.length + ' resolved; ' + changed + ' rows rewritten');
  return rows;
}
