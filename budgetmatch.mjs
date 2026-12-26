// BudgetShoes posts many albums with an empty description (no link). Their titles carry the shop's merchant code
// ("...尺码36-44IDJGD188-SDK_57690"), which its Weidian listing names too: a code that points at one listing (or at
// several with the same name and price, i.e. colourways of one item) gives the album that link.
const shopId = '160885222';
const merchant = /[A-Z]{3,8}\d{2,5}-[A-Z]{2,5}(?:_\d{2,8})?/gi;
const style = /\b(?:[A-Z]{2}\d{4}|\d{6}|\d{4}[A-Z]\d{3})-\d{3}\b|\b[A-Z]{1,3}\d{4,7}[A-Z]{0,3}\b|\b\d{7,9}\b|\bU?\d{4}[A-Z]{2,4}\b/gi;
// Golden Goose albums "Super-Star系列 168" are the shop's "Star系列_168".
const series = v => { const m = String(v).match(/Star\s*系列\s*[_#]?\s*(\d{2,4})\s*$/i); return m ? ['SERIES-' + Number(m[1])] : []; };
const keys = v => [...new Set([...[...String(v).matchAll(merchant), ...String(v).matchAll(style)].map(m => m[0].toUpperCase().replace(/_\d+$/, '')).filter(k => k.length >= 6), ...series(v)])];

async function shopItems() {
  const ctx = ['0','0','0',shopId,'0','1','0','0','0','-1','-1','0','0','0','0'].join(';');
  const items = new Map();
  for (const sort of [2, 1, 3, 4]) for (let start = 0; start <= 3000; start += 100) {
    const url = new URL('https://thor.weidian.com/decorate/shopDetail.sync.getCateItemListForCommonItemSection/1.0');
    url.searchParams.set('param', JSON.stringify({ ctx, sectionId: 501, shopId, cateId: '0', wdOffset: 0, fxOffset: 0, limitStart: start, limitNum: 100, sort }));
    const response = await fetch(url, { headers: { accept: 'application/json', referer: 'https://weidian.com/?userid=' + shopId }, signal: AbortSignal.timeout(15000) }).catch(() => null);
    const rows = response?.ok ? (await response.json()).result?.itemList ?? [] : [];
    for (const row of rows) if (row.status === 1 && /^\d{6,20}$/.test(String(row.itemId))) items.set(row.itemId, row);
    if (rows.length < 100) break;
    await new Promise(r => setTimeout(r, 600));
  }
  return [...items.values()];
}

export async function matchBudgetShoes(rows) {
  const open = rows.filter(row => /budgetshoess\.x\.yupoo\.com/.test(row.albumUrl ?? '') && !/weidian\.com|youshop10|taobao|tb\.cn/i.test(row.description ?? ''));
  if (!open.length) return;
  const shop = await shopItems();
  const index = new Map();
  for (const item of shop) for (const key of keys(item.itemName)) { if (!index.has(key)) index.set(key, new Map()); index.get(key).set(item.itemId, item); }
  const plain = shop.filter(item => /^\s*super-?\s?star\s*$/i.test(item.itemName)).sort((a, b) => String(a.itemId).localeCompare(String(b.itemId)));
  const generic = new Set(plain.map(item => item.price)).size === 1 ? plain[0] : null;
  let matched = 0;
  for (const row of open) {
    const found = new Map();
    for (const key of keys(row.title)) for (const [id, item] of index.get(key) ?? []) found.set(id, item);
    const list = [...found.values()];
    let item;
    if (list.length && new Set(list.map(entry => String(entry.itemName).trim() + '|' + entry.price)).size === 1) item = list.sort((a, b) => String(a.itemId).localeCompare(String(b.itemId)))[0];
    // Other Golden Goose Super-Stars: the shop sells them through its many identical "Super-Star" listings (one price).
    else if (!list.length && /super-?\s?star/i.test(row.title) && generic) item = generic;
    if (!item) continue;
    row.description = ((row.description ?? '') + ' https://weidian.com/item.html?itemID=' + item.itemId).trim();
    matched++;
  }
  console.log('BudgetShoes: ' + shop.length + ' shop listings; ' + matched + ' of ' + open.length + ' link-less albums matched by code');
}
