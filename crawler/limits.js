export class CooldownError extends Error {
    constructor(ms) { super(`Server requested a ${Math.ceil(ms / 1000)}s cooldown; stopping this request instead of retrying early.`); this.name = 'CooldownError'; }
}
export function retryAfterMs(value, now = Date.now()) {
    if (!value) return 0;
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const date = Date.parse(value);
    return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}
export function createScheduler({ intervalMs = 250, maxWaitMs = 60000, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
    const hosts = new Map();
    function state(url) {
        const host = new URL(url).hostname;
        if (!hosts.has(host)) hosts.set(host, { next: 0, cooldown: 0, queue: Promise.resolve() });
        return hosts.get(host);
    }
    return {
        async acquire(url) {
            const s = state(url);
            const work = s.queue.catch(() => {}).then(async () => {
                for (;;) {
                    const wait = Math.max(s.next, s.cooldown) - now();
                    if (wait > maxWaitMs) throw new CooldownError(wait);
                    if (wait <= 0) break;
                    await sleep(wait);
                }
                s.next = now() + intervalMs;
            });
            s.queue = work;
            await work;
        },
        cooldown(url, ms) { const s = state(url); s.cooldown = Math.max(s.cooldown, now() + ms); },
    };
}
export function createLimiter(concurrency = 2) {
    let active = 0;
    const queue = [];
    function drain() {
        while (active < concurrency && queue.length) {
            const { task, resolve, reject } = queue.shift();
            active++;
            Promise.resolve().then(task).then(resolve, reject).finally(() => { active--; drain(); });
        }
    }
    return task => new Promise((resolve, reject) => { queue.push({ task, resolve, reject }); drain(); });
}
export function redact(message, secrets = []) {
    let text = String(message);
    for (const secret of secrets.filter(Boolean)) text = text.split(secret).join('[redacted]').split(encodeURIComponent(secret)).join('[redacted]');
    return text.replace(/([?&](?:key|token|password)=)[^&\s]*/gi, '$1[redacted]');
}
