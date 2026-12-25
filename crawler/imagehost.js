import { sleep } from './http.js';
import { fetchSameOrigin } from './http.js';
import { CooldownError, retryAfterMs, redact } from './limits.js';

/**
 * ImgBB and freeimage.host both run Chevereto, but their v1 APIs differ in
 * parameter naming and response shape. Each preset describes one host; the
 * uploader below is written against the preset, not against a single service.
 */
export const HOSTS = Object.freeze({
    imgbb: {
        label: 'ImgBB',
        endpoint: 'https://api.imgbb.com/1/upload',
        imageField: 'image',
        sendAction: false,
        supportsExpiration: true,
    },
    freeimage: {
        label: 'freeimage.host',
        endpoint: 'https://freeimage.host/api/1/upload',
        imageField: 'source',
        sendAction: true,
        supportsExpiration: false,
    },
});

export const MIN_EXPIRATION_SECONDS = 60;
export const MAX_EXPIRATION_SECONDS = 15_552_000;
export const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;

const UPLOAD_USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

export class UploadError extends Error {
    constructor(message, { status, retryable = false } = {}) {
        super(message);
        this.name = 'UploadError';
        this.status = status;
        this.retryable = retryable;
    }
}

export function resolveHost({ imageHost = 'imgbb', uploadEndpoint = '' } = {}) {
    if (imageHost === 'custom') {
        if (!uploadEndpoint) throw new UploadError('imageHost is "custom" but no uploadEndpoint was given.');
        const url = new URL(uploadEndpoint);
        if (url.protocol !== 'https:' || url.username || url.password) throw new UploadError('Custom uploadEndpoint must be HTTPS and contain no credentials.');
        // Chevereto's own parameter naming is the safer default for unknown hosts.
        return { label: uploadEndpoint, endpoint: uploadEndpoint, imageField: 'source', sendAction: true, supportsExpiration: false };
    }

    const host = HOSTS[imageHost];
    if (!host) throw new UploadError(`Unknown imageHost "${imageHost}". Use one of: ${Object.keys(HOSTS).join(', ')}, custom.`);
    return host;
}

export function buildUploadUrl(host, apiKey, expirationSeconds) {
    const url = new URL(host.endpoint);
    url.searchParams.set('key', apiKey);
    url.searchParams.set('format', 'json');

    const expiration = Number(expirationSeconds);
    if (host.supportsExpiration && Number.isFinite(expiration) && expiration >= MIN_EXPIRATION_SECONDS) {
        url.searchParams.set('expiration', String(Math.min(Math.floor(expiration), MAX_EXPIRATION_SECONDS)));
    }
    return url;
}

/** Both response shapes: ImgBB nests under `data`, Chevereto returns `image` at the top level. */
export function extractResult(payload) {
    const body = payload?.data ?? payload ?? {};
    const image = body.image ?? body;
    return {
        url: image?.url ?? image?.display_url ?? body?.url ?? null,
        deleteUrl: body.delete_url ?? image?.delete_url ?? null,
        expiration: Number(body.expiration ?? image?.expiration) || 0,
    };
}

export function isSuccess(payload, status) {
    if (status < 200 || status >= 300) return false;
    if (payload?.success === true) return true;
    if (payload?.success && typeof payload.success === 'object') return true;
    if (Number(payload?.status_code) === 200) return true;
    return status === 200 && Boolean(payload?.image);
}

export function errorMessage(payload, status) {
    const error = payload?.error;
    if (typeof error === 'string') return error;
    if (error?.message) return error.message;
    if (payload?.status_txt) return payload.status_txt;
    return `HTTP ${status}`;
}

/**
 * Upload one image and return its hosted URL.
 *
 * The bytes go up as base64 rather than passing the source URL: these hosts
 * would fetch that URL with no Referer and be blocked by Yupoo's hotlink
 * protection.
 */
export async function uploadImage(buffer, options = {}) {
    const { apiKey, host, name, expirationSeconds, maxRetries = 3, timeoutMs = 120_000, onRetry, scheduler, fetchImpl = fetch } = options;

    if (!apiKey) throw new UploadError('No image host API key provided.');
    if (!host) throw new UploadError('No image host resolved.');
    if (buffer.length > MAX_UPLOAD_BYTES) {
        throw new UploadError(`Image is ${Math.round(buffer.length / 1024 / 1024)} MB, over the 32 MB limit.`);
    }

    const uploadUrl = buildUploadUrl(host, apiKey, expirationSeconds);

    let lastError;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        if (attempt > 0) {
            const wait = retryAfterMs(lastError?.retryAfter) || Math.min(1000 * 2 ** (attempt - 1), 15_000);
            if (wait > 60_000) throw new CooldownError(wait);
            await sleep(wait);
        }
        await scheduler?.acquire(uploadUrl);

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const body = new FormData();
            body.set(host.imageField, buffer.toString('base64'));
            if (host.sendAction) body.set('action', 'upload');
            if (name) body.set('name', name);

            const response = await fetchSameOrigin(uploadUrl, {
                method: 'POST',
                body,
                headers: { 'user-agent': UPLOAD_USER_AGENT, accept: 'application/json' },
                signal: controller.signal,
            }, fetchImpl);
            const retryAfter = response.headers.get('retry-after');
            scheduler?.cooldown(uploadUrl, retryAfterMs(retryAfter));
            const text = await response.text();

            let payload;
            try {
                payload = JSON.parse(text);
            } catch {
                const error = new UploadError(`${host.label} returned a non-JSON response (HTTP ${response.status}).`, {
                    status: response.status,
                    retryable: response.status === 429 || response.status >= 500,
                });
                error.retryAfter = retryAfter; throw error;
            }

            if (!isSuccess(payload, response.status)) {
                const error = new UploadError(`${host.label} upload failed: ${redact(errorMessage(payload, response.status), [apiKey])}`, {
                    status: response.status,
                    retryable: response.status === 429 || response.status >= 500,
                });
                error.retryAfter = retryAfter; throw error;
            }

            const result = extractResult(payload);
            if (!result.url) {
                throw new UploadError(`${host.label} reported success but returned no URL.`, { status: response.status });
            }
            const resultUrl = new URL(result.url);
            if (!['http:', 'https:'].includes(resultUrl.protocol)) throw new UploadError('Upload returned an invalid image URL.');
            return result;
        } catch (error) {
            const wrapped =
                error.name === 'AbortError'
                    ? new UploadError(`${host.label} upload timed out after ${timeoutMs}ms.`, { retryable: true })
                    : error;
            if (wrapped.name === 'RedirectError' || wrapped instanceof CooldownError || (wrapped instanceof UploadError && !wrapped.retryable)) throw wrapped;
            lastError = wrapped;
        } finally {
            clearTimeout(timer);
        }

        if (attempt < maxRetries) onRetry?.(lastError, attempt + 1);
    }
    throw lastError ?? new UploadError('Upload failed.');
}

/**
 * A 16x16 gradient PNG used as the key-check upload. Do not swap it for the
 * classic 1x1 transparent GIF: freeimage.host started rejecting that exact
 * file (Dec 2026) with "You have been forbidden to use this website."
 * (code 103), which made valid keys look broken.
 */
export const KEY_CHECK_IMAGE = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAABmElEQVR4nA3RgQAAIQxA0RkMIYQhhBDCEIbQNxhCCCGEEMIQUrh7Ck9EUKEJJnRhCC6EMIUUlrCFI1yhhCeIKKo0xZSuDMWVUKaSylK2cpSrlPIUkYY2WsMavTEa3ojGbGRjNXbjNG6jGq8hYqjRDDO6MQw3wphGGsvYxjGuUcYzRDraaR3r9M7oeCc6s5Od1dmd07md6ryOyEAHbWCDPhgDH8RgDnKwBntwBndQgzcQcdRpjjndGY474UwnneVs5zjXKec5IoEGLbCgByPwIIIZZLCCHZzgBhW8QGSikzaxSZ+MiU9iMic5WZM9OZM7qcmb/0OiSUss6clIPIlkJpmsZCcnuUklL/+HhS7awhZ9MRa+iMVc5GIt9uIs7qIWb/0PG920jW36Zmx8E5u5yc3a7M3Z3E1t3v4fDnpoBzv0wzj4IQ7zkId12IdzuIc6vPM/XPTSLnbpl3HxS1zmJS/rsi/nci91efd/KLRohRW9GIUXUcwii1Xs4hS3qOLV//DQR3vYoz/Gwx/xmI98rMd+nMd91OM9PsBFbjDYQy8JAAAAAElFTkSuQmCC',
    'base64',
);

/** Verify a key before a long run, so a bad key fails in seconds rather than hours. */
export async function verifyApiKey(apiKey, host, options = {}) {
    const { url } = await uploadImage(KEY_CHECK_IMAGE, { ...options, apiKey, host, name: 'apify-key-check', expirationSeconds: 60, maxRetries: 1 });
    return url;
}
