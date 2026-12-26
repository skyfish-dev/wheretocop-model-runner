// Background jobs must never make WhereToCop serve the photos they process.
// Vercel meters each uncached byte against the team's origin-transfer quota.
const ownedDomains = ['wheretocop.xyz', 'vercel.app'];

export function directPhotoURL(source, site) {
  const url = new URL(source);
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const configuredHost = site ? new URL(site).hostname.toLowerCase().replace(/\.$/, '') : undefined;
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      ownedDomains.some(domain => host === domain || host.endsWith('.' + domain)) ||
      (configuredHost && host === configuredHost) ||
      /(?:^|\/)(?:image-proxy|_next\/image)(?:\/|$)/i.test(url.pathname)) {
    throw new Error('Refusing a non-direct photo URL: background workers must not use the website image proxy');
  }
  return url;
}

export async function fetchDirectPhoto(source, options = {}, {site, fetchImpl = fetch} = {}) {
  // Check before the request, and forbid redirects to the site's proxy.
  return fetchImpl(directPhotoURL(source, site), {...options, redirect: 'error'});
}

export async function boundedPhotoBytes(response, maxBytes = 5 * 1024 * 1024) {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('Photo exceeds download size limit');
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body ?? []) {
    length += chunk.length;
    if (length > maxBytes) throw new Error('Photo exceeds download size limit');
    chunks.push(chunk);
  }
  return length ? Buffer.concat(chunks) : undefined;
}
