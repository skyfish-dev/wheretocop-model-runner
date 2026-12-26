import { createHash } from 'node:crypto';
import { createScheduler, createLimiter, redact } from './limits.js';

import { createDispatcher, fetchBuffer, fetchHtml, mapConcurrent, HttpError } from './http.js';
import { resolveHost, uploadImage, verifyApiKey } from './imagehost.js';
import {
    albumKey,
    classifyUrl,
    isMissingAlbum,
    isPasswordProtected,
    parseAlbumCards,
    parseAlbumPage,
    categoryLinks,
    advertisedPages,
    storeIdFromUrl,
} from './yupoo.js';

export async function runActor(Actor, rawLog, input = {}, env = process.env, deps = {}) {
const secrets = [input.password, input.imageHostApiKey, env.IMAGE_HOST_API_KEY];
const log = Object.fromEntries(['info', 'warning', 'error'].map(level => [level, message => rawLog[level]?.(redact(message, secrets))]));

const {
    urls = [],
    password = '',
    fields = ['images', 'title', 'description'],
    albumUrlsOnly = false,
    maxAlbumsPerStore = 25,
    maxPages = 3,
    imageSize = 'big',
    maxImagesPerAlbum = 0,
    albumConcurrency = 3,
    requestDelayMs = 250,
    maxRetries = 3,
    rehostImages = false,
    imageHost = 'freeimage',
    imageHostApiKey = '',
    uploadEndpoint = '',
    imageLinkExpirySeconds = 0,
    imageConcurrency = 2,
    proxyConfiguration: proxyInput,
    coverageStore = '',
    skipKnownAlbums = false,
} = input;

if (!Array.isArray(fields) || fields.some(field => !['images', 'title', 'description'].includes(field))) throw new Error('fields must contain images, title, or description.');
for (const [name, value, min, max] of [
    ['albumConcurrency', albumConcurrency, 1, 20], ['imageConcurrency', imageConcurrency, 1, 10],
    ['maxPages', maxPages, 1, 500], ['maxAlbumsPerStore', maxAlbumsPerStore, 0, Number.MAX_SAFE_INTEGER],
    ['maxImagesPerAlbum', maxImagesPerAlbum, 0, Number.MAX_SAFE_INTEGER], ['maxRetries', maxRetries, 0, 10],
    ['requestDelayMs', requestDelayMs, 0, 10000],
]) if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}.`);

if (!Array.isArray(urls) || urls.length === 0) {
    throw new Error('No URLs given. Add at least one Yupoo album or store URL to "urls".');
}

const classified = urls
    .map((entry) => (typeof entry === 'string' ? entry : entry?.url))
    .map((entry) => classifyUrl(entry));

for (const invalid of classified.filter(({ kind }) => kind === 'invalid')) {
    log.warning(`Skipping "${invalid.input}" — not a recognizable Yupoo URL.`);
}

const storeTargets = classified.filter(({ kind }) => kind === 'store');
const albumTargets = classified.filter(({ kind }) => kind === 'album');

if (storeTargets.length === 0 && albumTargets.length === 0) {
    throw new Error('None of the provided URLs were valid Yupoo albums or stores.');
}

const proxyConfiguration = await Actor.createProxyConfiguration(proxyInput);
const proxyUrl = await proxyConfiguration?.newUrl();
const dispatcher = createDispatcher(proxyUrl);

if (proxyUrl) log.info('Using a proxy for all requests.');
else log.warning('Running without a proxy. Yupoo is served from China and may be slow or unreachable.');

const passwordCookie = password
    ? `indexlockcode=${encodeURIComponent(password)}; lockcode=${encodeURIComponent(password)}`
    : '';

const scheduler = createScheduler({ intervalMs: requestDelayMs });
const imageSlot = createLimiter(imageConcurrency);
const authorizedOrigins = new Set(classified.filter(t => t.url).map(t => t.url.origin));
const coverage = coverageStore ? await Actor.openKeyValueStore(coverageStore) : null;
// Record the run as it starts: a full crawl can reach the platform time limit before the end of this function,
// and the model runner still needs to find its partial dataset.
if (coverageStore === 'wheretocop-yupoo-coverage' && process.env.APIFY_ACTOR_RUN_ID) {
    await coverage.setValue('LATEST_CATALOG_RUN', { id: process.env.APIFY_ACTOR_RUN_ID });
}
const savedPending = coverage ? await coverage.getValue('PENDING') : [];

// Albums finished by a run count as known only once that run is one the catalog importer receives
// (succeeded, timed out or failed, since the importer takes all three). Albums from an aborted or failed run are scraped again, so none are stranded
// in a dataset that never reaches the site.
async function confirmKnownAlbums(known) {
    let confirmed = known;
    const last = await coverage.getValue('RUN_ALBUMS');
    if (last?.runId && Array.isArray(last.albums) && last.runId !== process.env.APIFY_ACTOR_RUN_ID) {
        let status;
        try { status = (await Actor.apifyClient.run(last.runId).get())?.status; } catch { status = undefined; }
        if (status === 'SUCCEEDED' || status === 'TIMED-OUT' || status === 'FAILED') confirmed = [...new Set([...confirmed, ...last.albums])];
        else log.info(`Run ${last.runId} ended ${status ?? 'with an unknown status'}; its ${last.albums.length} album(s) will be scraped again.`);
    }
    const discard = await coverage.getValue('DISCARD_ALBUMS');
    if (Array.isArray(discard) && discard.length) {
        const dropped = new Set(discard);
        confirmed = confirmed.filter(key => !dropped.has(key));
        log.info(`Re-queued ${discard.length} album(s) listed in DISCARD_ALBUMS.`);
    }
    await coverage.setValue('COMPLETED_ALBUMS', confirmed);
    if (Array.isArray(discard)) await coverage.setValue('DISCARD_ALBUMS', null);
    await coverage.setValue('RUN_ALBUMS', { runId: process.env.APIFY_ACTOR_RUN_ID ?? null, albums: [] });
    return confirmed;
}
const trackKnown = coverage && !albumUrlsOnly && !rehostImages
    && ['title', 'description', 'images'].every(field => fields.includes(field));
let savedKnown = trackKnown ? await coverage.getValue('COMPLETED_ALBUMS') : [];
if (trackKnown) savedKnown = await confirmKnownAlbums(Array.isArray(savedKnown) ? savedKnown : []);
const knownAlbums = new Set(savedKnown);
let pendingAlbums = new Map();
// Keys of every album listed this run (strings only; album objects stay in pendingAlbums until scraped).
const listedAlbums = new Set();
const request = (url) =>
    fetchHtml(url, {
        dispatcher,
        scheduler,
        fetchImpl: deps.fetchImpl,
        maxRetries,
        delayMs: requestDelayMs,
        headers: passwordCookie && authorizedOrigins.has(new URL(url).origin) ? { cookie: passwordCookie } : {},
        onRetry: (error, attempt) => log.warning(`Retry ${attempt} for ${url}: ${error.message}`),
    });

const stats = {
    albumUrls: 0,
    scraped: 0,
    missing: 0,
    failed: 0,
    passwordProtectedPages: 0,
    imagesRehosted: 0,
    imagesFailed: 0,
    imagesCharged: 0,
    imagesOriginal: 0,
    indexPagesFailed: 0,
    duplicatesSkipped: 0,
    chargingErrors: 0,
    pagination: [],
    failedUrls: [],
};

/** Pay-per-event name for a successfully rehosted image. Must match the Actor's pricing config. */
const IMAGE_EVENT = 'image-rehosted';
const fingerprint = createHash('sha256').update(JSON.stringify({
    urls: classified.filter(t => t.url).map(t => t.url.toString()), fields, albumUrlsOnly,
    maxAlbumsPerStore, maxPages, imageSize, maxImagesPerAlbum, rehostImages, imageHost, uploadEndpoint,
})).digest('hex');
const prior = await Actor.getValue?.('CRAWL_STATE');
const imageResults = new Map(prior?.fingerprint === fingerprint ? Object.entries(prior.imageResults || {}) : []);
const completed = new Set(prior?.fingerprint === fingerprint ? prior.completed : []);
const scheduled = new Set(completed);
if (prior?.fingerprint === fingerprint && prior.stats) Object.assign(stats, prior.stats);
Object.assign(stats, { failed: 0, missing: 0, indexPagesFailed: 0, passwordProtectedPages: 0, pagination: [], failedUrls: [], chargingErrors: 0 });
// Dataset is authoritative if the process stopped between a write and checkpoint.
const dataset = await Actor.openDataset?.();
if (dataset) {
    for (let offset = 0;; offset += 1000) {
        const page = await dataset.getData({ offset, limit: 1000, fields: ['albumUrl'] });
        for (const item of page.items) { if (item.albumUrl) { completed.add(albumKey(item.albumUrl)); scheduled.add(albumKey(item.albumUrl)); } }
        if (page.items.length < 1000) break;
    }
}
let checkpointQueue = Promise.resolve();
let lastCheckpoint = 0;
function checkpoint(force = false) {
    if (!force && coverage && Date.now() - lastCheckpoint < 15000) return checkpointQueue;
    lastCheckpoint = Date.now();
    const snapshot = { version: 1, fingerprint, completed: [...completed], imageResults: Object.fromEntries(imageResults), stats: JSON.parse(JSON.stringify(stats)) };
    const remaining = coverage ? [...pendingAlbums].filter(([key]) => !completed.has(key)).map(([, album]) => album) : [];
    const work = checkpointQueue.catch(() => {}).then(async () => {
        await Actor.setValue('CRAWL_STATE', snapshot);
        if (coverage && pendingAlbums.size) await coverage.setValue('PENDING', remaining);
        // Record this run's finished albums as it goes; the next run confirms them once this run is known to be imported.
        if (trackKnown && completed.size && process.env.APIFY_ACTOR_RUN_ID) {
            await coverage.setValue('RUN_ALBUMS', { runId: process.env.APIFY_ACTOR_RUN_ID, albums: [...completed] });
        }
    });
    checkpointQueue = work;
    return work;
}
Actor.on?.('persistState', () => checkpoint(true));

// Memory guard: Apify kills a run that reaches its memory limit, and the run then ends FAILED.
// Long crawls grow slowly, so restart the container well before the limit. The restarted process
// resumes from CRAWL_STATE and the dataset, exactly as after a platform migration.
const memoryLimitBytes = Number(process.env.APIFY_MEMORY_MBYTES || process.env.ACTOR_MEMORY_MBYTES) * 1024 * 1024;
const processStartedAt = Date.now();
let rebooting = false;
const memoryTimer = Actor.reboot && process.env.APIFY_IS_AT_HOME && memoryLimitBytes > 0
    ? setInterval(async () => {
        if (rebooting || Date.now() - processStartedAt < 5 * 60_000) return;
        const used = process.memoryUsage().rss;
        if (used < memoryLimitBytes * 0.75) return;
        rebooting = true;
        const reboots = Number(await Actor.getValue('MEMORY_REBOOTS').catch(() => 0)) || 0;
        if (reboots >= 25) { log.warning(`Memory at ${Math.round(used / 1048576)} MB but the reboot limit is reached.`); return; }
        log.info(`Memory at ${Math.round(used / 1048576)} MB of ${Math.round(memoryLimitBytes / 1048576)} MB; saving progress and restarting.`);
        await Actor.setValue('MEMORY_REBOOTS', reboots + 1);
        await checkpoint(true);
        await Actor.reboot();
    }, 30_000)
    : null;
memoryTimer?.unref?.();

// Set once the user's maxTotalChargeUsd can no longer cover another image.
let imageBudgetExhausted = false;

/**
 * Apify documents APIFY_USER_IS_PAYING=1 for paying users and defines no other
 * value, so any Apify run without it counts as free. Free-plan users still pay
 * per album from their own credits, so they get the full scrape (bounded by
 * their credits and maxTotalChargeUsd); only owner-funded rehosting is off.
 * Local runs leave the variable unset.
 */
const freeTier = env.APIFY_IS_AT_HOME === '1' && env.APIFY_USER_IS_PAYING !== '1';
log.info(`Plan check: APIFY_USER_IS_PAYING=${JSON.stringify(env.APIFY_USER_IS_PAYING ?? null)}, owner-funded rehosting ${freeTier ? 'off' : 'available'}.`);

/**
 * The caller's own key wins; otherwise fall back to a key the Actor owner set
 * as a secret environment variable in the Apify console. Never hardcode a key
 * here — it would ship inside the build and be shared by every user at once.
 */
const resolvedApiKey = imageHostApiKey || (!freeTier && imageHost !== 'custom' && imageHost === (env.IMAGE_HOST_PROVIDER || 'freeimage') ? env.IMAGE_HOST_API_KEY : '') || '';
// A missing key must never abort the run — the
// scrape itself is still valuable. A key that is present but broken does fail
// loudly below, because that is a mistake the caller wants to hear about.
const canRehost = !albumUrlsOnly && rehostImages && Boolean(resolvedApiKey);
const uploadHost = canRehost ? resolveHost({ imageHost, uploadEndpoint }) : null;

if (rehostImages && !resolvedApiKey) {
    log.warning(
        'No image host API key is configured, so images will keep their original Yupoo URLs. '
            + 'Yupoo blocks hotlinking, so those URLs will not display on your own site. '
            + 'Set "imageHostApiKey" to get URLs that work anywhere.',
    );
}

// Fail fast on a bad key: a long run that dies on image 3,000 wastes real money.
if (canRehost) {
    if (!fields.includes('images')) {
        throw new Error('"rehostImages" is on but "images" is not in "fields" — there would be nothing to rehost.');
    }
    try {
        await (deps.verifyApiKey || verifyApiKey)(resolvedApiKey, uploadHost, { scheduler, fetchImpl: deps.fetchImpl });
        log.info(`${uploadHost.label} API key verified.`);
    } catch (error) {
        throw new Error(`${uploadHost.label} API key check failed: ${error.message}`);
    }
}

/**
 * Download each image from Yupoo (with the store referer that defeats the
 * hotlink block) and re-upload it to the image host. An image that fails keeps its
 * original URL rather than vanishing from the record.
 */
async function rehost(images, storeOrigin) {
    return Promise.all(images.map(imageUrl => imageSlot(async () => {
        if (imageResults.has(imageUrl)) return imageResults.get(imageUrl);
        if (imageBudgetExhausted) { stats.imagesOriginal++; return imageUrl; }
        try {
            const imageLocation = new URL(imageUrl);
            if (imageLocation.hostname !== 'photo.yupoo.com' || !['http:', 'https:'].includes(imageLocation.protocol)) throw new Error('Unexpected Yupoo image host.');
            const { buffer } = await fetchBuffer(imageUrl, {
                dispatcher,
                scheduler,
                fetchImpl: deps.fetchImpl,
                maxRetries,
                delayMs: requestDelayMs,
                referer: storeOrigin,
            });

            const { url } = await (deps.uploadImage || uploadImage)(buffer, {
                scheduler,
                fetchImpl: deps.fetchImpl,
                apiKey: resolvedApiKey,
                host: uploadHost,
                name: imageUrl.split('/').slice(-2).join('-').replace(/\.[a-z]+$/i, ''),
                expirationSeconds: imageLinkExpirySeconds,
                maxRetries,
                onRetry: (error, attempt) => log.warning(`${uploadHost.label} retry ${attempt}: ${error.message}`),
            });

            stats.imagesRehosted += 1;

            // Charge only for work actually delivered, then stop if the user's
            // budget cap is reached — an Actor that ignores the cap keeps
            // incurring cost with no revenue behind it.
            try {
                const { chargedCount, eventChargeLimitReached } = await Actor.charge({ eventName: IMAGE_EVENT });
                stats.imagesCharged += chargedCount;
                if (eventChargeLimitReached) {
                    imageBudgetExhausted = true;
                    log.warning('Charge limit reached for rehosted images — remaining images keep their original Yupoo URLs.');
                }
            } catch (error) {
                stats.chargingErrors++;
                imageBudgetExhausted = true;
                log.warning('Image charging failed; further uploads stopped: ' + error.message);
            }

            imageResults.set(imageUrl, url ?? imageUrl);
            await checkpoint();
            return url ?? imageUrl;
        } catch (error) {
            stats.imagesFailed += 1;
            stats.imagesOriginal++;
            log.warning(`Could not rehost ${imageUrl}: ${error.message}`);
            return imageUrl;
        }
    })));
}

/** Walk a store's album index and return the album cards it lists. */
async function collectAlbums(storeUrl) {
    const albums = [];
    const seen = new Set();
    const limit = maxAlbumsPerStore > 0 ? maxAlbumsPerStore : Infinity;
    let stopReason = 'maxPages';
    let pagesRead = 0;
    let expectedPages;
    const children = new Map();
    const holes = new Map();

    for (let page = 1; page <= (expectedPages ?? maxPages) && albums.length < limit; page += 1) {
        const pageUrl = new URL(storeUrl);
        pageUrl.searchParams.set('page', String(page));

        let html;
        try {
            html = await request(pageUrl);
        } catch (error) {
            // EagleRep's index still links this deleted category. Its canonical page also returns Yupoo's 404.
            if (error instanceof HttpError && error.status === 404 && page === 1
                && storeUrl.hostname === 'eaglerep.x.yupoo.com' && storeUrl.pathname === '/categories/5278778') {
                stopReason = 'confirmedRemovedCategory';
                log.warning('Confirmed unavailable category: ' + storeUrl.href);
                break;
            }
            if (coverage && expectedPages) {
                holes.set(pageUrl.toString(), redact(error.message, secrets));
                log.warning(`Could not load page ${page} of ${storeUrl.hostname}: ${redact(error.message, secrets)}`);
                continue;
            }
            stats.indexPagesFailed++;
            stats.failedUrls.push({ url: pageUrl.toString(), reason: redact(error.message, secrets), stage: 'index' });
            stopReason = 'requestFailed';
            log.warning(`Could not load page ${page} of ${storeUrl.hostname}: ${error.message}`);
            break;
        }

        pagesRead++;
        expectedPages ??= coverage ? advertisedPages(html) : undefined;
        if (coverage) for (const url of categoryLinks(html, storeUrl)) children.set(url.href, url);
        if (isPasswordProtected(html)) {
            stats.passwordProtectedPages += 1;
            const hint = password
                ? 'The supplied password was rejected.'
                : 'Add the store password in the "password" input field.';
            stats.indexPagesFailed++;
            stats.failedUrls.push({ url: pageUrl.toString(), reason: hint, stage: 'index' });
            stopReason = 'passwordProtected';
            break;
        }

        if (isMissingAlbum(html)) {
            stats.indexPagesFailed++;
            stats.failedUrls.push({ url: pageUrl.toString(), reason: 'Store or category not found', stage: 'index' });
            stopReason = 'notFound'; break;
        }
        const cards = parseAlbumCards(html, pageUrl);
        if (cards.length === 0) {
            if (coverage && expectedPages) {
                holes.set(pageUrl.toString(), 'Expected a populated album page');
                continue;
            }
            stopReason = 'noAlbums';
            log.info(`No albums on page ${page} of ${storeUrl.hostname} — stopping pagination.`);
            break;
        }

        const start = albums.length;
        let added = 0;
        for (const card of cards) {
            if (albums.length >= limit) break;
            const key = albumKey(card.url);
            if (seen.has(key)) continue;
            seen.add(key);
            albums.push(card);
            added += 1;
        }

        log.info(`${storeUrl.hostname} page ${page}: ${added} new album(s), ${albums.length} total.`);
        if (coverage && added) {
            const discovered = albums.slice(start);
            for (const card of discovered) listedAlbums.add(albumKey(card.url));
            const fresh = discovered.filter(card => !completed.has(albumKey(card.url))
                && (!trackKnown || !skipKnownAlbums || !knownAlbums.has(albumKey(card.url))));
            for (const card of fresh) pendingAlbums.set(albumKey(card.url), card);
            await scrapeAlbums(fresh, storeIdFromUrl(storeUrl));
        }
        if (added === 0 && !expectedPages && !coverage) { stopReason = 'noNewAlbums'; break; }
        if (albums.length >= limit) stopReason = 'maxAlbumsPerStore';
    }

    for (const [address] of holes) {
        try {
            const html = await request(address);
            const cards = parseAlbumCards(html, address);
            if (!cards.length) throw new Error('Expected a populated album page');
            pagesRead++;
            for (const url of categoryLinks(html, storeUrl)) children.set(url.href, url);
            for (const card of cards) {
                const key = albumKey(card.url);
                if (!seen.has(key)) { seen.add(key); albums.push(card); }
            }
            holes.delete(address);
        } catch (error) {
            holes.set(address, redact(error.message, secrets));
        }
    }
    if (holes.size) {
        stats.indexPagesFailed += holes.size;
        for (const [url, reason] of holes) stats.failedUrls.push({ url, reason, stage: 'index' });
        stopReason = 'requestFailed';
    } else if (expectedPages && albums.length < limit && stopReason === 'maxPages') {
        stopReason = 'lastPage';
    }
    const truncated = ['maxPages', 'maxAlbumsPerStore'].includes(stopReason);
    stats.pagination.push({ url: storeUrl.toString(), pagesRead, albums: albums.length, stopReason, truncated });
    if (truncated) log.warning('Preview limit reached for ' + storeUrl.hostname + ': ' + stopReason + '. Increase the limit to collect more albums.');
    await checkpoint();
    return { albums, children: [...children.values()] };
}

/** Fetch each album page and push one record per album. */
let chargeLimitReached = false;
async function scrapeAlbums(albums, store) {
    const uniqueAlbums = albums.filter(album => {
        const key = albumKey(album.url);
        if (scheduled.has(key)) { stats.duplicatesSkipped++; return false; }
        scheduled.add(key); return true;
    });
    await mapConcurrent(uniqueAlbums, albumConcurrency, async (album) => {
        if (chargeLimitReached) return;
        try {
            if (albumUrlsOnly) {
                await Actor.pushData({ store: store ?? storeIdFromUrl(album.url), albumUrl: album.url });
                completed.add(albumKey(album.url)); stats.scraped++; await checkpoint(); return;
            }
            const html = await request(album.url);

            if (isPasswordProtected(html)) {
                stats.passwordProtectedPages += 1;
                const hint = password
                    ? 'The supplied password was rejected.'
                    : 'Add the album password in the "password" input field.';
                throw new Error(`Password-protected Yupoo album. ${hint}`);
            }

            if (isMissingAlbum(html)) {
                stats.missing += 1;
                stats.failedUrls.push({ url: album.url, reason: 'Album not found', stage: 'album' });
                log.warning(`Album not found (Yupoo needs the album's uid parameter): ${album.url}`);
                return;
            }

            const item = parseAlbumPage(html, album, {
                imageSize,
                maxImages: maxImagesPerAlbum,
                store: store ?? storeIdFromUrl(album.url),
                fields,
            });

            if (!/showalbum(?:header|__|\b)|data-cover=|photo\.yupoo\.com|<title[^>]*>[^<]*\|\s*album\s*\|/i.test(html)) throw new Error('Page did not contain a recognizable Yupoo album; refusing an empty result.');

            if (canRehost && item.images?.length) {
                item.images = await rehost(item.images, new URL(album.url).origin);
            } else stats.imagesOriginal += item.images?.length || 0;

            const charge = await Actor.pushData(item);
            if (charge?.eventChargeLimitReached && !charge.chargedCount) {
                // The run's charge limit refused this record: leave it unfinished for the next run.
                if (!chargeLimitReached) log.warning('Charge limit reached; remaining albums stay pending for the next run.');
                chargeLimitReached = true;
                return;
            }
            stats.scraped += 1;
            completed.add(albumKey(album.url));
            if (coverage) pendingAlbums.delete(albumKey(album.url));
            await checkpoint();
        } catch (error) {
            stats.failed += 1;
            stats.failedUrls.push({ url: album.url, reason: redact(error.message, secrets), stage: 'album' });
            const reason = error instanceof HttpError ? `HTTP ${error.status}` : error.message;
            log.warning(`Failed ${album.url}: ${reason}`);
        }
    });
}

const indexes = new Map(storeTargets.map(({ url }) => [url.href, url]));
for (const storeUrl of indexes.values()) {
    if (chargeLimitReached) break;
    const store = storeIdFromUrl(storeUrl);
    log.info(`Listing albums for store "${store}" (${storeUrl})`);

    const { albums, children } = await collectAlbums(storeUrl);
    stats.albumUrls += albums.length;
    if (coverage) for (const url of children) indexes.set(url.href, url);

    if (albums.length === 0) {
        log.warning(`No albums found for "${store}". The store may be empty, private, or renamed.`);
        continue;
    }

    if (!coverage) await scrapeAlbums(albums, store);
    else {
        for (const album of albums) listedAlbums.add(albumKey(album.url));
        const fresh = albums.filter(album => !completed.has(albumKey(album.url))
            && (!trackKnown || !skipKnownAlbums || !knownAlbums.has(albumKey(album.url))));
        for (const album of fresh) pendingAlbums.set(albumKey(album.url), album);
        await scrapeAlbums(fresh, store);
    }
}

if (albumTargets.length > 0) {
    const albums = albumTargets.map(({ url }) => ({ url: url.toString(), title: '', coverImage: '' }));
    log.info(`Scraping ${albums.length} album URL(s) given directly.`);
    if (!coverage) await scrapeAlbums(albums, null);
    else for (const album of albums) { pendingAlbums.set(albumKey(album.url), album); listedAlbums.add(albumKey(album.url)); }
}

if (coverage) {
    const priorAlbums = new Map();
    for (const album of Array.isArray(savedPending) ? savedPending : []) {
        const target = classifyUrl(album?.url);
        if (target.kind !== 'album' || !authorizedOrigins.has(target.url.origin)) continue;
        const key = albumKey(target.url);
        priorAlbums.set(key, album);
    }
    pendingAlbums = new Map([...priorAlbums, ...pendingAlbums]);
    for (const key of priorAlbums.keys()) listedAlbums.add(key);
    if (trackKnown && skipKnownAlbums) {
        const explicit = new Set(albumTargets.map(({ url }) => albumKey(url)));
        for (const key of knownAlbums) {
            if (!priorAlbums.has(key) && !explicit.has(key)) { pendingAlbums.delete(key); listedAlbums.delete(key); }
        }
    }
    stats.albumUrls = listedAlbums.size;
    await checkpoint(true);
    await scrapeAlbums([...pendingAlbums.values()], null);
    const retry = new Map();
    for (const failure of stats.failedUrls) {
        if (failure.stage !== 'album' || /password|HTTP (401|403|404|429)|Album not found/i.test(failure.reason)) continue;
        const key = albumKey(failure.url);
        if (completed.has(key)) continue;
        retry.set(key, pendingAlbums.get(key));
        scheduled.delete(key);
    }
    await scrapeAlbums([...retry.values()].filter(Boolean), null);
    stats.failedUrls = stats.failedUrls.filter(failure => failure.stage !== 'album' || !completed.has(albumKey(failure.url)));
    stats.albumsPending = [...pendingAlbums.keys()].filter(key => !completed.has(key)).length;
    stats.failed = new Set(stats.failedUrls.filter(failure => failure.stage === 'album').map(failure => failure.url)).size;
}

log.info(
    albumUrlsOnly && albumTargets.length === 0
        ? `Done. ${stats.albumUrls} album URL(s) listed.`
        : `Done. ${stats.scraped} album(s) scraped, ${stats.missing} not found, ${stats.failed} failed.`,
);

if (canRehost) {
    log.info(
        `Images: ${stats.imagesRehosted} rehosted to ${uploadHost.label}, ${stats.imagesOriginal} kept their original URL.`
            + (imageBudgetExhausted ? ' Stopped early at the charge limit for this run.' : ''),
    );
}

stats.truncated = stats.pagination.some(page => page.truncated);
stats.status = stats.failed || stats.indexPagesFailed || stats.missing || stats.chargingErrors || stats.imagesFailed || stats.truncated
    ? (stats.scraped || completed.size ? 'partial' : 'failed') : 'complete';
await checkpoint(true);
if (trackKnown && completed.size) {
    const latest = await coverage.getValue('COMPLETED_ALBUMS');
    await coverage.setValue('COMPLETED_ALBUMS', [...new Set([...(Array.isArray(latest) ? latest : []), ...completed])]);
}
await Actor.setValue('RUN_STATS', stats);
const catalogRunId = process.env.APIFY_ACTOR_RUN_ID;
if (coverageStore === 'wheretocop-yupoo-coverage' && stats.scraped > 0 && catalogRunId) {
    await coverage.setValue('LATEST_CATALOG_RUN', { id: catalogRunId });
}
if (stats.status === 'failed') throw new Error('No requested albums were delivered. Check RUN_STATS failedUrls for details.');
if (stats.status === 'partial') log.warning('Partial results saved. Some pages or albums failed; see RUN_STATS.');
return stats;
}
