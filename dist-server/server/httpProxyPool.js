import net from 'node:net';
import { ProxyAgent, fetch as undiciFetch } from 'undici';
const PORT_MIN = 1;
const PORT_MAX = 65535;
const HEALTH_CACHE_TTL_MS = 3 * 60 * 1000; // 3 min
const DEAD_TTL_MS = 15 * 60 * 1000; // 15 min
const RATE_LIMIT_COOLDOWN_MS = 30 * 60 * 1000; // 30 min
export function maskProxyUrl(rawUrl) {
    const parsed = parseProxyLine(rawUrl);
    if (!parsed)
        return rawUrl.replace(/:[^:@/]+@/, ':***@');
    const auth = parsed.username ? `${parsed.username}:***@` : '';
    return `${parsed.protocol}://${auth}${parsed.host}:${parsed.port}`;
}
/**
 * Parses a single proxy line supporting formats:
 * - http://user:pass@host:port
 * - https://user:pass@host:port
 * - socks4://user:pass@host:port
 * - socks5://user:pass@host:port
 * - http://host:port
 * - user:pass@host:port
 * - host:port:user:pass
 * - host:port
 */
export function parseProxyLine(rawLine) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) {
        return null;
    }
    // Case 1: Explicit protocol http://, https://, socks4://, socks5://
    if (/^(https?|socks4a?|socks5h?):\/\//i.test(trimmed)) {
        try {
            const normalizedProtoInput = trimmed
                .replace(/^socks5h:\/\//i, 'socks5://')
                .replace(/^socks4a:\/\//i, 'socks4://');
            const u = new URL(normalizedProtoInput);
            const protocolRaw = u.protocol.replace(':', '').toLowerCase();
            if (protocolRaw !== 'http' &&
                protocolRaw !== 'https' &&
                protocolRaw !== 'socks4' &&
                protocolRaw !== 'socks5') {
                return null;
            }
            const defaultPort = protocolRaw === 'https' ? 443 : protocolRaw === 'http' ? 80 : 1080;
            const port = Number(u.port || defaultPort);
            if (!u.hostname || !Number.isInteger(port) || port < PORT_MIN || port > PORT_MAX) {
                return null;
            }
            const username = u.username ? decodeURIComponent(u.username) : undefined;
            const password = u.password ? decodeURIComponent(u.password) : undefined;
            const authPart = username
                ? `${encodeURIComponent(username)}:${encodeURIComponent(password ?? '')}@`
                : '';
            const normalizedUrl = `${protocolRaw}://${authPart}${u.hostname}:${port}`;
            return {
                raw: trimmed,
                url: normalizedUrl,
                host: u.hostname,
                port,
                protocol: protocolRaw,
                username,
                password,
                display: `${protocolRaw === 'http' ? '' : `${protocolRaw}://`}${u.hostname}:${port}${username ? ` (${username})` : ''}`,
            };
        }
        catch {
            return null;
        }
    }
    // Case 2: user:pass@host:port (only if right side of '@' is a valid host:port and not host:port:user:p@ss)
    if (trimmed.includes('@')) {
        const atIdx = trimmed.lastIndexOf('@');
        const auth = trimmed.slice(0, atIdx);
        const hostPort = trimmed.slice(atIdx + 1);
        const authParts = auth.split(':');
        const looksLikeHostPortPrefix = authParts.length >= 3 &&
            /^\d{1,5}$/.test(authParts[1]) &&
            Number(authParts[1]) >= PORT_MIN &&
            Number(authParts[1]) <= PORT_MAX;
        if (!looksLikeHostPortPrefix) {
            const colonHostIdx = hostPort.lastIndexOf(':');
            if (colonHostIdx > 0) {
                const host = hostPort.slice(0, colonHostIdx).trim();
                const portStr = hostPort.slice(colonHostIdx + 1).trim();
                const port = /^\d{1,5}$/.test(portStr) ? Number(portStr) : NaN;
                if (host && Number.isInteger(port) && port >= PORT_MIN && port <= PORT_MAX) {
                    const authColon = auth.indexOf(':');
                    const username = authColon >= 0 ? auth.slice(0, authColon) : auth;
                    const password = authColon >= 0 ? auth.slice(authColon + 1) : '';
                    const normalizedUrl = `http://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${host}:${port}`;
                    return {
                        raw: trimmed,
                        url: normalizedUrl,
                        host,
                        port,
                        protocol: 'http',
                        username: username || undefined,
                        password: password || undefined,
                        display: `${host}:${port}${username ? ` (${username})` : ''}`,
                    };
                }
            }
        }
    }
    // Case 3: host:port or host:port:user:pass
    const parts = trimmed.split(':');
    if (parts.length === 2) {
        const [host, portStr] = parts;
        const port = Number(portStr);
        if (!host || !Number.isInteger(port) || port < PORT_MIN || port > PORT_MAX)
            return null;
        return {
            raw: trimmed,
            url: `http://${host}:${port}`,
            host,
            port,
            protocol: 'http',
            display: `${host}:${port}`,
        };
    }
    if (parts.length >= 4) {
        const host = parts[0];
        const port = Number(parts[1]);
        const username = parts[2];
        const password = parts.slice(3).join(':');
        if (!host || !Number.isInteger(port) || port < PORT_MIN || port > PORT_MAX)
            return null;
        const normalizedUrl = `http://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${host}:${port}`;
        return {
            raw: trimmed,
            url: normalizedUrl,
            host,
            port,
            protocol: 'http',
            username: username || undefined,
            password: password || undefined,
            display: `${host}:${port}${username ? ` (${username})` : ''}`,
        };
    }
    return null;
}
export function parseProxyList(multilineText) {
    const lines = multilineText.split(/\r?\n/);
    const seen = new Set();
    const result = [];
    for (const line of lines) {
        const parsed = parseProxyLine(line);
        if (!parsed)
            continue;
        if (seen.has(parsed.url))
            continue;
        seen.add(parsed.url);
        result.push(parsed);
    }
    return result;
}
/**
 * Line-by-line parser returning deduplicated normalized proxy URLs
 * (supports host:port:user:pass, user:pass@host:port, host:port, http://, https://, socks4://, socks5://).
 */
export function parseProxyListText(rawText) {
    return parseProxyList(rawText).map((entry) => entry.url);
}
function normalizeProxyKey(rawProxyUrl) {
    const parsed = parseProxyLine(rawProxyUrl);
    return parsed ? parsed.url : rawProxyUrl.trim();
}
function getLoadCount(url, botLoadByProxy) {
    if (!botLoadByProxy)
        return 0;
    if (botLoadByProxy instanceof Map) {
        return botLoadByProxy.get(url) ?? 0;
    }
    return botLoadByProxy[url] ?? 0;
}
function testTcpConnect(host, port, timeoutMs = 5000) {
    return new Promise((resolve) => {
        const start = performance.now();
        let settled = false;
        const socket = net.createConnection({ host, port });
        const done = (ok, error) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            socket.destroy();
            resolve({
                ok,
                latencyMs: ok ? Math.round(performance.now() - start) : null,
                error,
            });
        };
        const timer = setTimeout(() => done(false, `TCP timeout after ${timeoutMs}ms`), timeoutMs);
        socket.once('connect', () => done(true));
        socket.once('error', (err) => done(false, err.message));
    });
}
function createLinkedAbortController(timeoutMs, externalSignal) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Timeout after ${timeoutMs}ms`)), timeoutMs);
    const onAbort = () => controller.abort(externalSignal?.reason);
    if (externalSignal) {
        if (externalSignal.aborted) {
            controller.abort(externalSignal.reason);
        }
        else {
            externalSignal.addEventListener('abort', onAbort, { once: true });
        }
    }
    return {
        controller,
        cleanup: () => {
            clearTimeout(timer);
            externalSignal?.removeEventListener('abort', onAbort);
        },
    };
}
export class HttpProxyPool {
    states = [];
    cursor = 0;
    proxyHealthMap = new Map();
    constructor(initialText = '') {
        this.updateProxies(initialText);
    }
    ensureHealthRecord(url) {
        const key = normalizeProxyKey(url);
        const existing = this.proxyHealthMap.get(key);
        if (existing)
            return existing;
        const created = {
            url: key,
            maskedUrl: maskProxyUrl(key),
            status: 'unknown',
            latencyMs: null,
            lastCheckedAt: null,
            lastError: null,
            deadUntil: 0,
            cooldownUntil: 0,
            cooldownReason: null,
        };
        this.proxyHealthMap.set(key, created);
        return created;
    }
    resolveEffectiveStatus(rec, now = Date.now()) {
        if (rec.deadUntil > now)
            return 'dead';
        if (rec.cooldownUntil > now)
            return 'cooldown';
        if (rec.status === 'dead' && rec.deadUntil <= now)
            return 'unknown';
        if (rec.status === 'cooldown' && rec.cooldownUntil <= now)
            return 'unknown';
        return rec.status;
    }
    updateProxies(multilineText) {
        const entries = parseProxyList(multilineText);
        const oldByUrl = new Map(this.states.map((s) => [s.entry.url, s]));
        const nextStates = [];
        const activeUrls = new Set();
        for (const entry of entries) {
            activeUrls.add(entry.url);
            this.ensureHealthRecord(entry.url);
            const isHttp = entry.protocol === 'http' || entry.protocol === 'https';
            const existing = oldByUrl.get(entry.url);
            if (existing) {
                existing.entry = entry;
                nextStates.push(existing);
                oldByUrl.delete(entry.url);
            }
            else {
                nextStates.push({
                    entry,
                    agent: isHttp ? new ProxyAgent(entry.url) : null,
                    cooldownUntil: 0,
                    consecutiveFailures: 0,
                });
            }
        }
        // Close removed proxy agents
        for (const stale of oldByUrl.values()) {
            if (stale.agent) {
                void stale.agent.close().catch(() => { });
            }
        }
        // Remove health entries no longer in pool (unless referenced elsewhere; keeping clean for snapshot)
        for (const key of Array.from(this.proxyHealthMap.keys())) {
            if (!activeUrls.has(key)) {
                this.proxyHealthMap.delete(key);
            }
        }
        this.states = nextStates;
        this.cursor = 0;
        return entries;
    }
    size() {
        return this.states.length;
    }
    httpSize() {
        return this.states.filter((s) => s.agent !== null).length;
    }
    getEntries() {
        return this.states.map((s) => s.entry);
    }
    getProxyUrls() {
        return this.states.map((s) => s.entry.url);
    }
    nextDispatcher(excludeUrls) {
        const httpStates = this.states.filter((s) => s.agent !== null && (!excludeUrls || !excludeUrls.has(s.entry.url)));
        if (httpStates.length === 0)
            return null;
        const now = Date.now();
        for (let i = 0; i < httpStates.length; i++) {
            const idx = (this.cursor + i) % httpStates.length;
            const st = httpStates[idx];
            const health = this.proxyHealthMap.get(st.entry.url);
            const blocked = st.cooldownUntil > now ||
                (health && (health.deadUntil > now || health.cooldownUntil > now));
            if (!blocked) {
                this.cursor = (idx + 1) % httpStates.length;
                return { entry: st.entry, dispatcher: st.agent };
            }
        }
        // All HTTP proxies in cooldown: pick the one with earliest recovery time
        let best = httpStates[0];
        let bestWait = Math.max(best.cooldownUntil, this.proxyHealthMap.get(best.entry.url)?.deadUntil ?? 0, this.proxyHealthMap.get(best.entry.url)?.cooldownUntil ?? 0);
        for (const st of httpStates) {
            const h = this.proxyHealthMap.get(st.entry.url);
            const wait = Math.max(st.cooldownUntil, h?.deadUntil ?? 0, h?.cooldownUntil ?? 0);
            if (wait < bestWait) {
                best = st;
                bestWait = wait;
            }
        }
        return { entry: best.entry, dispatcher: best.agent };
    }
    reportSuccess(proxyUrl, latencyMs) {
        const key = normalizeProxyKey(proxyUrl);
        const st = this.states.find((s) => s.entry.url === key);
        if (st) {
            st.consecutiveFailures = 0;
            st.cooldownUntil = 0;
        }
        const rec = this.ensureHealthRecord(key);
        rec.status = 'alive';
        rec.deadUntil = 0;
        rec.cooldownUntil = 0;
        rec.cooldownReason = null;
        rec.lastError = null;
        rec.lastCheckedAt = Date.now();
        if (latencyMs != null)
            rec.latencyMs = latencyMs;
    }
    reportFailure(proxyUrl, cooldownMs = 60_000, errorMsg) {
        const key = normalizeProxyKey(proxyUrl);
        const st = this.states.find((s) => s.entry.url === key);
        if (st) {
            st.consecutiveFailures += 1;
            const backoff = Math.min(cooldownMs * st.consecutiveFailures, 10 * 60_000);
            st.cooldownUntil = Date.now() + backoff;
        }
        if (errorMsg) {
            const rec = this.ensureHealthRecord(key);
            rec.lastError = errorMsg;
        }
    }
    markProxyDead(rawProxyUrl, errorMsg = 'Proxy error', ttlMs = DEAD_TTL_MS) {
        const key = normalizeProxyKey(rawProxyUrl);
        const now = Date.now();
        const rec = this.ensureHealthRecord(key);
        rec.status = 'dead';
        rec.latencyMs = null;
        rec.lastCheckedAt = now;
        rec.lastError = errorMsg;
        rec.deadUntil = now + ttlMs;
        rec.cooldownReason = errorMsg;
        const st = this.states.find((s) => s.entry.url === key);
        if (st) {
            st.cooldownUntil = Math.max(st.cooldownUntil, rec.deadUntil);
        }
        return { ...rec };
    }
    markProxyRateLimited(rawProxyUrl, reason = 'HTTP 429 rate limit', ttlMs = RATE_LIMIT_COOLDOWN_MS) {
        const key = normalizeProxyKey(rawProxyUrl);
        const now = Date.now();
        const rec = this.ensureHealthRecord(key);
        rec.status = 'cooldown';
        rec.lastCheckedAt = now;
        rec.lastError = reason;
        rec.cooldownUntil = now + ttlMs;
        rec.cooldownReason = reason;
        const st = this.states.find((s) => s.entry.url === key);
        if (st) {
            st.cooldownUntil = Math.max(st.cooldownUntil, rec.cooldownUntil);
        }
        return { ...rec };
    }
    async checkProxyAlive(rawProxyUrl, opts = {}) {
        const parsed = parseProxyLine(rawProxyUrl);
        if (!parsed) {
            const now = Date.now();
            return {
                url: rawProxyUrl.trim(),
                maskedUrl: maskProxyUrl(rawProxyUrl.trim()),
                status: 'dead',
                latencyMs: null,
                lastCheckedAt: now,
                lastError: 'Invalid proxy format',
                deadUntil: now + DEAD_TTL_MS,
                cooldownUntil: 0,
                cooldownReason: 'Invalid proxy format',
            };
        }
        const now = Date.now();
        const existing = this.ensureHealthRecord(parsed.url);
        // Return cached result within 3 min if not forced
        if (!opts.force && existing.lastCheckedAt && now - existing.lastCheckedAt < HEALTH_CACHE_TTL_MS) {
            const effStatus = this.resolveEffectiveStatus(existing, now);
            if (effStatus !== 'unknown') {
                return { ...existing, status: effStatus };
            }
        }
        // SOCKS4 / SOCKS5 -> TCP connect check (5000ms)
        if (parsed.protocol === 'socks4' || parsed.protocol === 'socks5') {
            const tcpRes = await testTcpConnect(parsed.host, parsed.port, opts.timeoutMs ?? 5000);
            if (tcpRes.ok) {
                existing.status = 'alive';
                existing.latencyMs = tcpRes.latencyMs;
                existing.lastCheckedAt = Date.now();
                existing.lastError = null;
                existing.deadUntil = 0;
                existing.cooldownUntil = 0;
                existing.cooldownReason = null;
                return { ...existing };
            }
            return this.markProxyDead(parsed.url, tcpRes.error ?? 'SOCKS TCP connect failed', DEAD_TTL_MS);
        }
        // HTTP / HTTPS -> check https://steamcommunity.com/robots.txt via temporary ProxyAgent
        const timeoutMs = opts.timeoutMs ?? 6500;
        const dispatcher = new ProxyAgent(parsed.url);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const start = performance.now();
        try {
            const res = await undiciFetch('https://steamcommunity.com/robots.txt', {
                dispatcher,
                signal: controller.signal,
                headers: { 'user-agent': 'RefresherProxyHealth/1.0' },
            });
            const latencyMs = Math.round(performance.now() - start);
            // Drain body cleanly to keep connection teardown clean
            await res.body?.cancel().catch(() => { });
            if (res.status === 429) {
                return this.markProxyRateLimited(parsed.url, 'HTTP 429 (Steam robots.txt)', RATE_LIMIT_COOLDOWN_MS);
            }
            if (res.status === 407 || res.status >= 500) {
                return this.markProxyDead(parsed.url, `HTTP ${res.status}`, DEAD_TTL_MS);
            }
            if (res.status >= 200 && res.status <= 499) {
                existing.status = 'alive';
                existing.latencyMs = latencyMs;
                existing.lastCheckedAt = Date.now();
                existing.lastError = null;
                existing.deadUntil = 0;
                existing.cooldownUntil = 0;
                existing.cooldownReason = null;
                return { ...existing };
            }
            return this.markProxyDead(parsed.url, `Unexpected HTTP ${res.status}`, DEAD_TTL_MS);
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return this.markProxyDead(parsed.url, msg, DEAD_TTL_MS);
        }
        finally {
            clearTimeout(timer);
            await dispatcher.close().catch(() => { });
        }
    }
    async checkAllProxies(candidates, opts = {}) {
        const urls = (candidates ?? this.getProxyUrls()).map(normalizeProxyKey);
        const unique = Array.from(new Set(urls.filter(Boolean)));
        if (unique.length === 0)
            return [];
        const concurrency = Math.max(1, Math.min(10, opts.concurrency ?? 8));
        const results = new Array(unique.length);
        let idx = 0;
        const worker = async () => {
            while (idx < unique.length) {
                const cur = idx++;
                results[cur] = await this.checkProxyAlive(unique[cur], { force: opts.force });
            }
        };
        await Promise.all(Array.from({ length: Math.min(concurrency, unique.length) }, () => worker()));
        return results;
    }
    getProxyHealthSnapshot(botLoadByProxy) {
        const now = Date.now();
        const summary = { total: 0, alive: 0, cooldown: 0, dead: 0, unknown: 0 };
        const proxies = [];
        for (const st of this.states) {
            const rec = this.ensureHealthRecord(st.entry.url);
            const effStatus = this.resolveEffectiveStatus(rec, now);
            const item = {
                ...rec,
                status: effStatus,
                botCount: getLoadCount(st.entry.url, botLoadByProxy),
            };
            proxies.push(item);
            summary.total++;
            if (effStatus === 'alive')
                summary.alive++;
            else if (effStatus === 'cooldown')
                summary.cooldown++;
            else if (effStatus === 'dead')
                summary.dead++;
            else
                summary.unknown++;
        }
        return { summary, proxies };
    }
    async pickWorkingProxy(candidates, opts = {}) {
        const now = Date.now();
        const excluded = new Set();
        if (opts.excludeUrls) {
            for (const u of opts.excludeUrls) {
                if (u)
                    excluded.add(normalizeProxyKey(u));
            }
        }
        const normalized = Array.from(new Set(candidates.map(normalizeProxyKey).filter(Boolean)));
        const eligible = normalized.filter((url) => {
            if (excluded.has(url))
                return false;
            const rec = this.ensureHealthRecord(url);
            if (rec.deadUntil > now)
                return false;
            if (rec.cooldownUntil > now)
                return false;
            return true;
        });
        eligible.sort((a, b) => {
            const loadDiff = getLoadCount(a, opts.botLoadByProxy) - getLoadCount(b, opts.botLoadByProxy);
            if (loadDiff !== 0)
                return loadDiff;
            const recA = this.ensureHealthRecord(a);
            const recB = this.ensureHealthRecord(b);
            const statusA = this.resolveEffectiveStatus(recA, now) === 'alive' ? 0 : 1;
            const statusB = this.resolveEffectiveStatus(recB, now) === 'alive' ? 0 : 1;
            if (statusA !== statusB)
                return statusA - statusB;
            const latA = recA.latencyMs ?? Number.POSITIVE_INFINITY;
            const latB = recB.latencyMs ?? Number.POSITIVE_INFINITY;
            return latA - latB;
        });
        for (const candidate of eligible) {
            const checkRes = opts.probe
                ? await opts.probe(candidate)
                : await this.checkProxyAlive(candidate, { force: opts.forceCheck });
            if (checkRes.status === 'alive') {
                // Persist alive status in health map (in case custom probe was used)
                this.proxyHealthMap.set(candidate, { ...checkRes, url: candidate, maskedUrl: maskProxyUrl(candidate) });
                return candidate;
            }
            // Mark dead if probe returned dead/unknown (preserve cooldown if 429)
            if (checkRes.status === 'cooldown') {
                this.markProxyRateLimited(candidate, checkRes.cooldownReason ?? checkRes.lastError ?? 'Rate limited');
            }
            else {
                this.markProxyDead(candidate, checkRes.lastError ?? 'Proxy health check failed');
            }
        }
        return null;
    }
    /**
     * Executes fetch through an HTTP/HTTPS proxy from pool, automatically retrying on another
     * working proxy on HTTP 429 / 5xx / timeout / network error when > 1 HTTP proxy exists.
     */
    async fetchWithProxy(url, init = {}) {
        if (init.signal?.aborted) {
            throw new Error('Cancelled');
        }
        const httpCount = this.httpSize();
        const timeoutMs = init.timeoutMs ?? 12_000;
        if (httpCount === 0) {
            const { controller, cleanup } = createLinkedAbortController(timeoutMs, init.signal);
            try {
                const response = await undiciFetch(url, {
                    headers: init.headers,
                    signal: controller.signal,
                });
                return { response, proxyUsed: null };
            }
            finally {
                cleanup();
            }
        }
        const attempts = Math.min(httpCount, Math.max(1, init.maxRetries ?? (httpCount > 1 ? 2 : 1)));
        const tried = new Set();
        let lastError;
        let lastResult = null;
        for (let attempt = 0; attempt < attempts; attempt++) {
            if (init.signal?.aborted) {
                throw new Error('Cancelled');
            }
            const picked = this.nextDispatcher(tried);
            if (!picked)
                break;
            tried.add(picked.entry.url);
            const { controller, cleanup } = createLinkedAbortController(timeoutMs, init.signal);
            const start = performance.now();
            try {
                const response = await undiciFetch(url, {
                    headers: init.headers,
                    dispatcher: picked.dispatcher,
                    signal: controller.signal,
                });
                const latencyMs = Math.round(performance.now() - start);
                if (response.status === 429) {
                    this.markProxyRateLimited(picked.entry.url, `HTTP 429 on ${new URL(url).hostname}`);
                    lastResult = { response, proxyUsed: picked.entry.display };
                    if (attempt + 1 < attempts) {
                        await response.body?.cancel().catch(() => { });
                        continue;
                    }
                    return lastResult;
                }
                if (response.status === 407 || response.status >= 500) {
                    this.reportFailure(picked.entry.url, 60_000, `HTTP ${response.status}`);
                    if (response.status === 407) {
                        this.markProxyDead(picked.entry.url, 'HTTP 407 Proxy Auth Required');
                    }
                    lastResult = { response, proxyUsed: picked.entry.display };
                    if (attempt + 1 < attempts) {
                        await response.body?.cancel().catch(() => { });
                        continue;
                    }
                    return lastResult;
                }
                this.reportSuccess(picked.entry.url, latencyMs);
                return { response, proxyUsed: picked.entry.display };
            }
            catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                this.reportFailure(picked.entry.url, 60_000, msg);
                lastError = err;
                if (attempt + 1 < attempts)
                    continue;
                throw err;
            }
            finally {
                cleanup();
            }
        }
        if (lastResult)
            return lastResult;
        throw lastError ?? new Error('No working proxy available');
    }
    async testProxy(entry, timeoutMs = 6500) {
        const health = await this.checkProxyAlive(entry.url, { force: true, timeoutMs });
        return {
            proxy: entry.display,
            ok: health.status === 'alive',
            latencyMs: health.latencyMs,
            statusCode: health.status === 'alive' ? 200 : undefined,
            error: health.status === 'alive' ? undefined : (health.lastError ?? health.status),
        };
    }
    async testProxyList(multilineText, concurrency = 8) {
        const entries = parseProxyList(multilineText);
        if (entries.length === 0)
            return [];
        const results = new Array(entries.length);
        let idx = 0;
        const worker = async () => {
            while (idx < entries.length) {
                const current = idx++;
                results[current] = await this.testProxy(entries[current]);
            }
        };
        const workers = Array.from({ length: Math.min(concurrency, entries.length) }, () => worker());
        await Promise.all(workers);
        return results;
    }
    async close() {
        await Promise.all(this.states
            .filter((s) => s.agent !== null)
            .map((s) => s.agent.close().catch(() => { })));
        this.states = [];
    }
}
