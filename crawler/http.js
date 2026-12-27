import { ProxyAgent } from 'undici';
import { CooldownError, retryAfterMs } from './limits.js';

export class RedirectError extends Error {
    constructor() { super('Redirect outside the authorized origin was rejected.'); this.name = 'RedirectError'; }
}
export async function fetchSameOrigin(url, options, fetchImpl = fetch) {
    const origin = new URL(url).origin;
    let target = new URL(url);
    for (let redirects = 0; redirects <= 5; redirects++) {
        if (target.origin !== origin || target.username || target.password) throw new RedirectError();
        const response = await fetchImpl(String(target), { ...options, redirect: 'manual' });
        if (![301, 302, 303, 307, 308].includes(response.status)) return response;
        await response.body?.cancel();
        const location = response.headers.get('location');
        if (!location || redirects === 5) throw new RedirectError();
        target = new URL(location, target);
    }
}

const BROWSER_HEADERS = Object.freeze({
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'en-US,en;q=0.9',
    'cache-control': 'no-cache',
    pragma: 'no-cache',
    'upgrade-insecure-requests': '1',
    'user-agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
});

// Cloudflare 522 means the edge timed out connecting to Yupoo's origin. It is transient
// and must be retried, otherwise one unlucky category page leaves coverage permanently partial.
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 522]);

export function sleep(ms) {
    return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

/** A 404 or 403 is final — retrying it only wastes the run's compute budget. */
export class HttpError extends Error {
    constructor(status, url) {
        super(`HTTP ${status} for ${url}`);
        this.name = 'HttpError';
        this.status = status;
        this.url = url;
        this.retryable = RETRYABLE_STATUS.has(status);
    }
}

export function createDispatcher(proxyUrl) {
    return proxyUrl ? new ProxyAgent(proxyUrl) : undefined;
}

function backoffMs(attempt, retryAfterHeader) {
    const retryAfter = retryAfterMs(retryAfterHeader);
    if (retryAfter > 60_000) throw new CooldownError(retryAfter);
    if (retryAfter > 0) return retryAfter;
    const base = Math.min(1000 * 2 ** attempt, 15_000);
    return base + Math.floor(Math.random() * 500);
}

/**
 * Fetch a page as text, retrying transient failures with exponential backoff.
 * `onRetry` lets the caller log without this module importing a logger.
 */
export async function fetchHtml(url, options = {}) {
    const {
        proxyUrl,
        dispatcher = createDispatcher(proxyUrl),
        maxRetries = 3,
        timeoutMs = 30_000,
        delayMs = 0,
        headers = {},
        onRetry,
        scheduler,
        fetchImpl = fetch,
    } = options;

    let lastError;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        await sleep(attempt === 0 ? (scheduler ? 0 : delayMs) : backoffMs(attempt - 1, lastError?.retryAfter));
        await scheduler?.acquire(url);

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const response = await fetchSameOrigin(url, {
                headers: { ...BROWSER_HEADERS, ...headers },
                signal: controller.signal,
                dispatcher,
            }, fetchImpl);

            if (!response.ok) {
                const error = new HttpError(response.status, String(url));
                error.retryAfter = response.headers.get('retry-after');
                scheduler?.cooldown(url, retryAfterMs(error.retryAfter));
                await response.body?.cancel();
                if (!error.retryable && response.status !== 567) throw error;
                lastError = error;
            } else {
                return await response.text();
            }
        } catch (error) {
            if (error instanceof RedirectError || error instanceof CooldownError || (error instanceof HttpError && !error.retryable)) throw error;
            lastError = error;
            if (error.name === 'AbortError') lastError = new Error(`Timed out after ${timeoutMs}ms: ${url}`);
        } finally {
            clearTimeout(timer);
        }

        if (attempt < maxRetries) onRetry?.(lastError, attempt + 1);
    }
    throw lastError ?? new Error(`Failed to fetch ${url}`);
}

/**
 * Fetch binary content, retrying transient failures.
 *
 * Yupoo photo URLs are hotlink-protected: without a `Referer` from the store
 * they answer HTTP 567 with an HTML error page instead of the image. Callers
 * must pass the store's own origin as `referer`.
 */
export async function fetchBuffer(url, options = {}) {
    const {
        proxyUrl,
        dispatcher = createDispatcher(proxyUrl),
        maxRetries = 3,
        timeoutMs = 60_000,
        delayMs = 0,
        referer,
        onRetry,
        scheduler,
        fetchImpl = fetch,
        maxBytes = 32 * 1024 * 1024,
    } = options;

    let lastError;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        await sleep(attempt === 0 ? (scheduler ? 0 : delayMs) : backoffMs(attempt - 1, lastError?.retryAfter));
        await scheduler?.acquire(url);

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const response = await fetchSameOrigin(url, {
                headers: {
                    ...BROWSER_HEADERS,
                    accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
                    ...(referer ? { referer } : {}),
                },
                signal: controller.signal,
                dispatcher,
            }, fetchImpl);

            if (!response.ok) {
                const error = new HttpError(response.status, String(url));
                error.retryAfter = response.headers.get('retry-after');
                scheduler?.cooldown(url, retryAfterMs(error.retryAfter));
                await response.body?.cancel();
                if (!error.retryable) throw error;
                lastError = error;
            } else {
                const contentType = response.headers.get('content-type') ?? '';
                const chunks = []; let length = 0;
                for await (const chunk of response.body) {
                    length += chunk.length;
                    if (length > maxBytes) { const error = new Error('Image exceeds the 32 MB download limit.'); error.final = true; throw error; }
                    chunks.push(chunk);
                }
                const buffer = Buffer.concat(chunks);

                // A blocked hotlink can still arrive as 200 with an HTML body.
                if (!contentType.startsWith('image/') && !contentType.startsWith('video/')) {
                    throw new Error(`Expected an image but got "${contentType}" from ${url}`);
                }
                return { buffer, contentType };
            }
        } catch (error) {
            if (error.final || error instanceof RedirectError || error instanceof CooldownError || (error instanceof HttpError && !error.retryable)) throw error;
            lastError = error.name === 'AbortError' ? new Error(`Timed out after ${timeoutMs}ms: ${url}`) : error;
        } finally {
            clearTimeout(timer);
        }

        if (attempt < maxRetries) onRetry?.(lastError, attempt + 1);
    }
    throw lastError ?? new Error(`Failed to fetch ${url}`);
}

/** Run `worker` over `items` with a fixed number of workers, preserving input order. */
export async function mapConcurrent(items, concurrency, worker) {
    const results = new Array(items.length);
    let cursor = 0;

    const runners = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
        for (;;) {
            const index = cursor;
            cursor += 1;
            if (index >= items.length) return;
            results[index] = await worker(items[index], index);
        }
    });

    await Promise.all(runners);
    return results;
}
