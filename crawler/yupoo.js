const YUPOO_HOSTNAME = /(^|\.)yupoo\.com$/i;
const ALBUM_PATH = /^\/albums\/(\d+)/i;
const IMAGE_VARIANT = /\/(?:small|medium|big|square|thumb)\.(jpe?g|png|webp|gif)(\?.*)?$/i;

const NAMED_ENTITIES = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };

export function decodeHtml(value) {
    return String(value ?? '')
        .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)))
        .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
        .replace(/&(amp|quot|apos|lt|gt|nbsp);/gi, (_, name) => NAMED_ENTITIES[name.toLowerCase()]);
}

export function stripTags(value) {
    return decodeHtml(String(value ?? '').replace(/<[^>]*>/g, ' '))
        .replace(/\s+/g, ' ')
        .trim();
}

function attribute(tag, name) {
    const match = String(tag).match(new RegExp(`\\b${name}="([^"]*)"`, 'i'));
    return match ? decodeHtml(match[1]).trim() : '';
}

function unique(values) {
    return [...new Set(values.filter(Boolean))];
}

function toUrl(input) {
    const raw = String(input ?? '').trim();
    if (!raw) return null;
    try {
        if (/^https?:\/\//i.test(raw)) return new URL(raw);
        if (/\.yupoo\.com/i.test(raw)) return new URL(`https://${raw.replace(/^\/+/, '')}`);
        if (/^[a-z0-9][a-z0-9._-]*$/i.test(raw)) return new URL(`https://${raw}.x.yupoo.com/albums`);
    } catch {
        return null;
    }
    return null;
}

/**
 * Sort an input into a single album or a whole store, so the caller can pass
 * either without saying which it is.
 */
export function classifyUrl(input) {
    const url = toUrl(input);
    if (!url || !YUPOO_HOSTNAME.test(url.hostname) || url.username || url.password || !['http:', 'https:'].includes(url.protocol)) return { kind: 'invalid', input };
    url.protocol = 'https:';
    if (ALBUM_PATH.test(url.pathname)) return { kind: 'album', url };

    if (!/^\/(albums|categories)\b/i.test(url.pathname)) url.pathname = '/albums';
    return { kind: 'store', url };
}

export function storeIdFromUrl(url) {
    return String(new URL(url).hostname).split('.')[0].toLowerCase();
}

export function albumKey(value) {
    const url = new URL(value);
    const id = url.pathname.match(ALBUM_PATH)?.[1];
    if (!id || !YUPOO_HOSTNAME.test(url.hostname)) throw new Error('Invalid Yupoo album URL');
    return `${url.hostname.toLowerCase()}:${id}`;
}

/** Rewrite a Yupoo photo URL to the requested size variant. */
export function resizeImage(url, size = 'big') {
    const absolute = String(url ?? '').replace(/^\/\//, 'https://');
    if (!absolute) return '';
    return absolute.replace(IMAGE_VARIANT, (_, extension, query = '') => `/${size}.${extension}${query}`);
}

/**
 * Yupoo ships two gallery layouts: the older `album3__main` cards and the
 * newer `album__main` cards. Both are anchors carrying title and thumbnail.
 */
export function parseAlbumCards(html, baseUrl) {
    const cards = String(html).match(/<a\b[^>]*\bclass="[^"]*\balbum(?:3)?__main\b[^"]*"[\s\S]*?<\/a>/gi) ?? [];
    const base = new URL(baseUrl);
    const seen = new Set();

    return cards
        .map((card) => {
            const href = attribute(card, 'href');
            if (!href) return null;

            let url;
            try {
                url = new URL(href, base);
            } catch {
                return null;
            }
            if (url.hostname === base.hostname && url.protocol === 'http:' && base.protocol === 'https:') url.protocol = 'https:';
            if (url.origin !== base.origin || url.username || url.password || !ALBUM_PATH.test(url.pathname) || seen.has(url.pathname)) return null;
            seen.add(url.pathname);

            return {
                title: stripTags(attribute(card, 'title')),
                coverImage: attribute(card, 'data-origin-src') || attribute(card, 'data-src') || attribute(card, 'src'),
                url: url.toString(),
            };
        })
        .filter(Boolean);
}

export function advertisedPages(html) {
    const pages = String(html).match(/class="categories__box-right-pagination-span"[^>]*>\s*\d+\s*\/\s*(\d+)/i);
    return pages ? Number(pages[1]) : undefined;
}

export function categoryLinks(html, baseUrl) {
    const origin = new URL(baseUrl).origin;
    const result = new Map();
    for (const match of String(html).matchAll(/\bhref\s*=\s*["']([^"']+)["']/gi)) {
        let url;
        try { url = new URL(decodeHtml(match[1]), origin); } catch { continue; }
        if (url.origin !== origin || url.username || url.password || !/^\/categories\/\d+\/?$/.test(url.pathname)) continue;
        const subcategory = url.searchParams.get('isSubCate') === 'true';
        url.pathname = url.pathname.replace(/\/$/, '');
        url.search = subcategory ? '?isSubCate=true' : '';
        url.hash = '';
        result.set(url.href, url);
    }
    return [...result.values()];
}

/** Inner text of the first element carrying `className`, whatever its tag. */
function textByClass(html, className) {
    const match = String(html).match(
        new RegExp(`<([a-z0-9]+)\\b[^>]*class="[^"]*\\b${className}\\b[^"]*"[^>]*>([\\s\\S]*?)<\\/\\1>`, 'i'),
    );
    return match ? stripTags(match[2]) : '';
}

function metaContent(html, key) {
    const source = String(html);
    const forward = source.match(
        new RegExp(`<meta\\b[^>]*(?:name|property|itemprop)="${key}"[^>]*\\bcontent="([^"]*)"`, 'i'),
    );
    if (forward) return decodeHtml(forward[1]).replace(/\s+/g, ' ').trim();
    const reverse = source.match(
        new RegExp(`<meta\\b[^>]*\\bcontent="([^"]*)"[^>]*(?:name|property|itemprop)="${key}"`, 'i'),
    );
    return reverse ? decodeHtml(reverse[1]).replace(/\s+/g, ' ').trim() : '';
}

/**
 * Yupoo returns HTTP 200 with a "not found" body for a missing album, and for
 * a valid album requested without its `uid` query parameter.
 */
export function isMissingAlbum(html) {
    return /class="[^"]*notfound__title/i.test(html) || /this album is not exist/i.test(html);
}

/**
 * Yupoo serves password prompts with HTTP 200. Detect them explicitly so a
 * protected store cannot be mistaken for an empty catalog and a protected
 * album cannot be emitted as a blank record.
 */
export function isPasswordProtected(html) {
    const source = String(html ?? '');
    if (/class="[^"]*indexlock__main\b/i.test(source)) return true;

    // The album-password modal partial can exist on normal pages too. It only
    // represents an active challenge when Yupoo fills in a numeric album id.
    return /class="[^"]*passwordmodal__passwordWrap\b[^>]*\bdata-albumid="\d+"/i.test(source);
}

export function extractTitle(html) {
    // Newest layout first, then the legacy class, then the visually-hidden
    // heading Yupoo keeps for screen readers — all three hold a clean title.
    for (const className of ['showalbumheader__gallerytitle', 'showalbum__headtitle', 'visually-hidden']) {
        const text = textByClass(html, className);
        if (text) return text;
    }

    const og = metaContent(html, 'og:title');
    if (og) return og.replace(/\s*\|\s*Yupoo\s*$/i, '').trim();

    // <title> carries a " | album | Store | …" suffix; data-back names the tail.
    const tag = String(html).match(/<title\b([^>]*)>([\s\S]*?)<\/title>/i);
    if (!tag) return '';
    const suffix = tag[1].match(/\bdata-back="([^"]*)"/i)?.[1] ?? '';
    const text = stripTags(tag[2]);
    return (suffix ? text.replace(new RegExp(`${suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i'), '') : text)
        .replace(/\s*\|\s*album\s*\|.*$/i, '')
        .trim();
}

export function extractDescription(html) {
    for (const className of ['showalbumheader__gallerysubtitle', 'showalbum__desc']) {
        const text = textByClass(html, className);
        if (text) return text;
    }

    const schema = String(html).match(/"description"\s*:\s*"((?:\\.|[^"\\])*)"/i);
    if (schema) {
        try {
            return JSON.parse(`"${schema[1]}"`).replace(/\s+/g, ' ').trim();
        } catch {
            /* fall through to the meta tag */
        }
    }
    return metaContent(html, 'description');
}

export function extractImages(html, { coverImage = '', size = 'big', max = 0 } = {}) {
    const source = String(html);
    const cover = source.match(/data-cover="([^"]+)"/i)?.[1] ?? '';
    const inline = [...source.matchAll(/(?:data-origin-src|data-src|src)="((?:https:)?\/\/photo\.yupoo\.com\/[^"]+)"/gi)]
        .map((match) => decodeHtml(match[1]));

    const images = unique(
        [...decodeHtml(cover).split('||'), ...inline, coverImage].map((value) => resizeImage(value, size)),
    );
    return max > 0 ? images.slice(0, max) : images;
}

/**
 * Build the record for one album. `fields` selects what to return; anything
 * not asked for is left off entirely rather than emitted as null.
 */
export function parseAlbumPage(html, album, options = {}) {
    const {
        imageSize = 'big',
        maxImages = 0,
        store = '',
        fields = ['images', 'title', 'description'],
    } = options;

    const wanted = new Set(fields);
    const item = { store, albumUrl: album.url };

    if (wanted.has('title')) item.title = extractTitle(html) || album.title || '';
    if (wanted.has('description')) item.description = extractDescription(html);
    if (wanted.has('images')) {
        item.images = extractImages(html, { coverImage: album.coverImage, size: imageSize, max: maxImages });
    }

    return item;
}
