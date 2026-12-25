import crypto from 'node:crypto';
import { Blob } from 'node:buffer';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import zlib from 'node:zlib';
import QRCode from 'qrcode';
import { FormData, ProxyAgent, fetch as undiciFetch } from 'undici';
import { normalizeRegion } from './deadlockProducer.js';
import { accountIdToSteamId64 } from './steamClient.js';
import { maskProxyUrl, parseProxyLine, parseProxyListText, } from './httpProxyPool.js';
const require = createRequire(import.meta.url);
const SteamUser = require('steam-user');
const SteamTotp = require('steam-totp');
const SteamCommunity = require('steamcommunity');
const SteamSession = require('steam-session');
/**
 * Verified directly against node_modules/steamcommunity/components/profile.js (v3.50.3):
 * - SteamCommunity.PrivacyState = { Private: 1, FriendsOnly: 2, Public: 3 }
 * - CommentPrivacyState = { "1": 2 (private/disabled), "2": 0 (friends), "3": 1 (anyone) }
 * - inventoryGifts: true  -> PrivacyInventoryGifts = PrivacyState.Private (gifts hidden!)
 * - playtime: true        -> PrivacyPlaytime = PrivacyState.Private (total playtime hidden!)
 */
export const STEALTH_PRIVACY_SETTINGS = {
    profile: SteamCommunity.PrivacyState?.Public ?? 3,
    inventory: SteamCommunity.PrivacyState?.Private ?? 1,
    inventoryGifts: true,
    friendsList: SteamCommunity.PrivacyState?.Private ?? 1,
    gameDetails: SteamCommunity.PrivacyState?.Private ?? 1,
    playtime: true,
    comments: SteamCommunity.PrivacyState?.Private ?? 1,
};
/**
 * Exact JSON payload verified against node_modules/steamcommunity/components/profile.js:
 * - PrivacyState: Private=1, FriendsOnly=2, Public=3
 * - CommentPrivacyState["1"] = 2 (Private / comments disabled)
 */
export const STEALTH_AJAX_PRIVACY_PAYLOAD = {
    PrivacyProfile: 3,
    PrivacyInventory: 1,
    PrivacyInventoryGifts: 1,
    PrivacyOwnedGames: 1,
    PrivacyPlaytime: 1,
    PrivacyFriendsList: 1,
};
export const STEALTH_COMMENT_PERMISSION = 2;
export const CHROME_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const STEAM_COMMUNITY_PATCHED_HEADERS = {
    'User-Agent': CHROME_USER_AGENT,
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br, zstd',
    Origin: 'https://steamcommunity.com',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
};
export const STEAM_INVISIBLE_STATE = SteamUser.EPersonaState?.Invisible ?? 7;
export function extractSessionIdFromCookies(cookies, fallbackSessionId) {
    if (typeof fallbackSessionId === 'string' && fallbackSessionId.trim()) {
        return fallbackSessionId.trim();
    }
    for (const raw of cookies) {
        const pair = raw.split(';')[0]?.trim() ?? '';
        if (pair.startsWith('sessionid=')) {
            const val = pair.slice('sessionid='.length).trim();
            if (val)
                return val;
        }
    }
    return null;
}
export function buildSteamCookieHeader(cookies, sessionId) {
    const byName = new Map();
    for (const raw of cookies) {
        const pair = raw.split(';')[0]?.trim();
        if (!pair)
            continue;
        const eqIdx = pair.indexOf('=');
        if (eqIdx <= 0)
            continue;
        const name = pair.slice(0, eqIdx).trim();
        const val = pair.slice(eqIdx + 1).trim();
        if (name)
            byName.set(name, `${name}=${val}`);
    }
    if (sessionId && sessionId.trim() && !byName.has('sessionid')) {
        byName.set('sessionid', `sessionid=${sessionId.trim()}`);
    }
    return Array.from(byName.values()).join('; ');
}
export function parseAjaxSetPrivacyResponse(status, bodyText, locationHeader) {
    if (status === 429) {
        return { ok: false, error: 'HTTP error 429' };
    }
    if (status === 401 || status === 403) {
        return { ok: false, error: 'Not Logged In' };
    }
    if ((status === 301 || status === 302 || status === 303) && locationHeader) {
        if (/\/login/i.test(locationHeader)) {
            return { ok: false, error: 'Not Logged In' };
        }
    }
    if (status !== 200) {
        return { ok: false, error: `HTTP error ${status}` };
    }
    const trimmed = bodyText.trim();
    if (!trimmed) {
        return { ok: false, error: 'Пустой ответ от Steam ajaxsetprivacy' };
    }
    // Steam returns HTML login page with 200 OK when session cookies are expired
    if (/^<(!doctype|html)/i.test(trimmed) || /g_steamID\s*=\s*false|\/login\/home/i.test(trimmed)) {
        return { ok: false, error: 'Not Logged In' };
    }
    try {
        const parsed = JSON.parse(trimmed);
        if (Number(parsed?.success) === 1) {
            return { ok: true };
        }
        if (Number(parsed?.success) === 21) {
            return { ok: false, error: 'Not Logged In' };
        }
        return {
            ok: false,
            error: parsed?.message || (parsed?.success ? `Error ${parsed.success}` : 'Request was not successful'),
        };
    }
    catch {
        if (/<html/i.test(trimmed)) {
            return { ok: false, error: 'Not Logged In' };
        }
        return { ok: false, error: 'Malformed JSON response from ajaxsetprivacy' };
    }
}
function decompressHttpBody(buf, contentEncoding) {
    const enc = (Array.isArray(contentEncoding) ? contentEncoding[0] : contentEncoding ?? '')
        .trim()
        .toLowerCase();
    if (!enc || enc === 'identity')
        return buf;
    try {
        if (enc === 'gzip' || enc === 'x-gzip')
            return zlib.gunzipSync(buf);
        if (enc === 'deflate')
            return zlib.inflateSync(buf);
        if (enc === 'br')
            return zlib.brotliDecompressSync(buf);
        if (enc === 'zstd' &&
            typeof zlib.zstdDecompressSync === 'function') {
            return zlib.zstdDecompressSync(buf);
        }
    }
    catch {
        // Return raw buffer if decompression fails
    }
    return buf;
}
export function isAccountHoldAccepted(acc) {
    if (!acc?.hold)
        return false;
    return acc.hold.status === 'accepted' || acc.hold.state === 'accepted';
}
export const DIRECT_IP_KEY = '__DIRECT__';
export function normalizeIpKey(proxyUrl) {
    if (!proxyUrl || !proxyUrl.trim())
        return DIRECT_IP_KEY;
    const parsed = parseProxyLine(proxyUrl);
    return parsed ? parsed.url : proxyUrl.trim();
}
export const RECONNECT_STUCK_MS = 45_000;
export const RECONNECT_BACKOFF_MS = [15_000, 30_000, 60_000, 180_000];
export const MAX_RECONNECT_ATTEMPTS = 5;
export const AVATAR_COOLDOWN_MS = 15 * 60 * 1000;
export function parseFileUploaderResponse(status, bodyText, locationHeader) {
    if (status === 429) {
        return { ok: false, rateLimited: true, error: 'HTTP error 429' };
    }
    if (status === 401 || status === 403) {
        return { ok: false, notLoggedIn: true, error: 'Not Logged In' };
    }
    if ((status === 301 || status === 302 || status === 303) && locationHeader) {
        if (/\/login/i.test(locationHeader)) {
            return { ok: false, notLoggedIn: true, error: 'Not Logged In' };
        }
    }
    if (status !== 200) {
        return { ok: false, error: `HTTP error ${status}` };
    }
    const trimmed = bodyText.trim();
    if (!trimmed) {
        return { ok: false, error: 'Пустой ответ от Steam FileUploader' };
    }
    if (/^<(!doctype|html)/i.test(trimmed) || /g_steamID\s*=\s*false|\/login\/home/i.test(trimmed)) {
        return { ok: false, notLoggedIn: true, error: 'Not Logged In' };
    }
    try {
        const parsed = JSON.parse(trimmed);
        if (parsed?.success === true || Number(parsed?.success) === 1) {
            return { ok: true };
        }
        const msg = parsed?.message || 'Steam FileUploader не подтвердил загрузку аватара';
        return {
            ok: false,
            rateLimited: isRateLimit429Error(msg),
            notLoggedIn: isNotLoggedInError(msg),
            error: msg,
        };
    }
    catch {
        if (/<html/i.test(trimmed)) {
            return { ok: false, notLoggedIn: true, error: 'Not Logged In' };
        }
        return { ok: false, error: 'Malformed JSON response from FileUploader' };
    }
}
export function isNotLoggedInError(err) {
    const msg = err instanceof Error ? err.message : String(err ?? '');
    return /(not\s*logged\s*in|сессия.*не\s*авторизована|session.*expired|login\s*required|HTTP\s*error\s*401|HTTP\s*error\s*403)/i.test(msg);
}
export function isRateLimit429Error(err) {
    const msg = err instanceof Error ? err.message : String(err ?? '');
    return /(429|Too\s*Many\s*Requests|RateLimit)/i.test(msg);
}
export function isProxyTunnel502Error(err) {
    const msg = err instanceof Error ? err.message : String(err ?? '');
    return /(tunneling\s+socket\s+could\s+not\s+be\s+established|statusCode\s*=\s*502|HTTP\s*error\s*502|\b502\b|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|Proxy\s*error|SOCKS)/i.test(msg);
}
function createEmptyPrivacyJob() {
    return {
        running: false,
        total: 0,
        processed: 0,
        updated: 0,
        alreadyDone: 0,
        skippedOffline: 0,
        failed: 0,
        startedAt: null,
        finishedAt: null,
        currentLogin: null,
        waitingRetrySec: 0,
        statusMessage: null,
        force: false,
        errors: [],
    };
}
function sleepMs(ms) {
    if (ms <= 0)
        return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, ms));
}
function randomBetween(minMs, maxMs) {
    if (maxMs <= minMs)
        return Math.max(0, minMs);
    return minMs + Math.floor(Math.random() * (maxMs - minMs + 1));
}
const ONE_HOUR_MS = 60 * 60 * 1000;
const RATE_LIMIT_MIN_INTERVAL_MS = 90 * 1000; // >= 90s between rate_limit/avatar_429 rotations
const RATE_LIMIT_MAX_PER_HOUR = 2;
const PROXY_ERROR_MAX_PER_HOUR = 5;
/**
 * Anti-loop guard for per-account automatic proxy rotations:
 * - rate_limit / avatar_429: max 2 per hour, min interval >= 90s
 * - proxy_error: up to 5 per hour
 */
export class ProxyRotationGuard {
    rateLimitHistory = new Map();
    proxyErrorHistory = new Map();
    canRotate(accountId, reason, now = Date.now()) {
        if (reason === 'proxy_error') {
            const list = (this.proxyErrorHistory.get(accountId) ?? []).filter((ts) => now - ts < ONE_HOUR_MS);
            this.proxyErrorHistory.set(accountId, list);
            if (list.length >= PROXY_ERROR_MAX_PER_HOUR) {
                return {
                    allowed: false,
                    reason: `Лимит авто-ротаций по proxy_error (${PROXY_ERROR_MAX_PER_HOUR}/час)`,
                };
            }
            return { allowed: true };
        }
        const list = (this.rateLimitHistory.get(accountId) ?? []).filter((ts) => now - ts < ONE_HOUR_MS);
        this.rateLimitHistory.set(accountId, list);
        if (list.length >= RATE_LIMIT_MAX_PER_HOUR) {
            return {
                allowed: false,
                reason: `Лимит авто-ротаций по ${reason} (${RATE_LIMIT_MAX_PER_HOUR}/час)`,
            };
        }
        const last = list[list.length - 1];
        if (last != null && now - last < RATE_LIMIT_MIN_INTERVAL_MS) {
            return {
                allowed: false,
                reason: `Интервал авто-ротации < 90с (осталось ${Math.ceil((RATE_LIMIT_MIN_INTERVAL_MS - (now - last)) / 1000)}с)`,
            };
        }
        return { allowed: true };
    }
    recordRotation(accountId, reason, now = Date.now()) {
        const map = reason === 'proxy_error' ? this.proxyErrorHistory : this.rateLimitHistory;
        const list = (map.get(accountId) ?? []).filter((ts) => now - ts < ONE_HOUR_MS);
        list.push(now);
        map.set(accountId, list);
    }
}
export function parseMaFileContent(raw) {
    try {
        const obj = JSON.parse(raw);
        const accountName = String(obj.account_name ?? obj.accountName ?? '').trim();
        const sharedSecret = String(obj.shared_secret ?? obj.sharedSecret ?? '').trim();
        const identitySecret = String(obj.identity_secret ?? obj.identitySecret ?? '').trim();
        const session = (obj.Session ?? obj.session ?? {});
        const rawSteamId = session.SteamID ?? session.steamid ?? obj.steamid ?? obj.steam_id64;
        const steamId64 = rawSteamId && /^\d{17}$/.test(String(rawSteamId)) ? String(rawSteamId) : null;
        if (!accountName && !sharedSecret)
            return null;
        return {
            accountName,
            sharedSecret,
            identitySecret,
            steamId64,
            rawJson: JSON.stringify(obj),
        };
    }
    catch {
        return null;
    }
}
export function parseCredentialsLines(text) {
    const results = [];
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#'))
            continue;
        // Support login:pass or login;pass or login\tpass (optional third field proxy if separated by | or \t)
        let login = '';
        let password = '';
        let proxyUrl;
        if (line.includes('\t')) {
            const parts = line.split('\t').map((p) => p.trim());
            login = parts[0] ?? '';
            password = parts[1] ?? '';
            if (parts[2])
                proxyUrl = parseProxyLine(parts[2])?.url;
        }
        else if (line.includes(';')) {
            const parts = line.split(';').map((p) => p.trim());
            login = parts[0] ?? '';
            password = parts[1] ?? '';
            if (parts[2])
                proxyUrl = parseProxyLine(parts[2])?.url;
        }
        else {
            const idx = line.indexOf(':');
            if (idx > 0) {
                login = line.slice(0, idx).trim();
                password = line.slice(idx + 1).trim();
            }
        }
        if (login) {
            results.push({ login, password, proxyUrl });
        }
    }
    return results;
}
export function isProxyNetworkErrorMessage(msg) {
    return /(407|ECONNREFUSED|ETIMEDOUT|ECONNRESET|EHOSTUNREACH|ENOTFOUND|Proxy|SOCKS|tunneling socket)/i.test(msg);
}
export class SteamAccountPool {
    db;
    proxyPool;
    eventBus;
    sessions = new Map();
    qrSessions = new Map();
    reconnectStates = new Map();
    rotationGuard = new ProxyRotationGuard();
    holdExpiryTimer = null;
    reconnectWatchdogTimer = null;
    webRequestQueueByIp = new Map();
    lastWebRequestAtByIp = new Map();
    ipCooldownUntil = new Map();
    privacyJob = createEmptyPrivacyJob();
    privacyProgressTicker = null;
    pendingAutoPrivacyIds = new Set();
    autoPrivacyInFlight = new Set();
    availabilityListeners = new Set();
    stopped = false;
    constructor(db, proxyPool, eventBus) {
        this.db = db;
        this.proxyPool = proxyPool;
        this.eventBus = eventBus;
    }
    onAvailabilityChange(listener) {
        this.availabilityListeners.add(listener);
        return () => this.availabilityListeners.delete(listener);
    }
    notifyAvailabilityChange() {
        for (const listener of this.availabilityListeners) {
            try {
                listener();
            }
            catch {
                // Keep Steam pool isolated from listener errors
            }
        }
    }
    hasAnyAccounts() {
        return this.db.listSteamAccounts().length > 0;
    }
    hasAvailableAccounts(now = Date.now()) {
        const settings = this.db.getSettings();
        const dayAgo = now - 24 * 60 * 60 * 1000;
        for (const acc of this.db.listSteamAccounts()) {
            if (!acc.enabled)
                continue;
            if (acc.status !== 'online')
                continue;
            if (acc.hold)
                continue;
            if (acc.cooldownUntil > now)
                continue;
            if (!settings.ignoreAvatarCooldown && acc.avatarCooldownUntil > now)
                continue;
            const sent24 = acc.sentTimestamps.filter((ts) => ts >= dayAgo).length;
            if (sent24 >= settings.steamFriendMaxPer24h)
                continue;
            return true;
        }
        return false;
    }
    /**
     * Injects a synthetic runtime session for unit tests without establishing a real Steam socket.
     */
    attachTestSession(accountId, session) {
        const cookies = session.webCookies ? [...session.webCookies] : [];
        const sessionId = session.webSessionId !== undefined
            ? session.webSessionId
            : extractSessionIdFromCookies(cookies);
        this.sessions.set(accountId, {
            accountId,
            client: session.client,
            community: session.community,
            proxyUrl: session.proxyUrl ? (parseProxyLine(session.proxyUrl)?.url ?? session.proxyUrl) : null,
            isLoggedOn: session.isLoggedOn ?? true,
            isConnecting: false,
            hasWebSession: session.hasWebSession ?? true,
            webCookies: cookies,
            webSessionId: sessionId,
            useLegacyCommunityPrivacy: session.useLegacyCommunityPrivacy !== undefined
                ? session.useLegacyCommunityPrivacy
                : cookies.length === 0,
            webSessionInFlight: null,
            recentMsgDedup: new Map(),
        });
    }
    /**
     * Per-IP serialized queue (concurrency = 1 per IP) for all SteamCommunity web calls.
     * Respects both per-IP 429 cooldowns (70s) and per-IP pacing gaps (12-15s for privacy).
     */
    async enqueueWebRequestByIp(ipKey, task, opts = {}) {
        const minGapMs = Math.max(0, opts.minGapMs ?? 0);
        const jitterMs = Math.max(0, opts.jitterMs ?? 0);
        const prev = this.webRequestQueueByIp.get(ipKey) ?? Promise.resolve();
        let releaseTail;
        const nextTail = new Promise((resolve) => {
            releaseTail = resolve;
        });
        const chained = prev.then(() => nextTail);
        this.webRequestQueueByIp.set(ipKey, chained);
        await prev;
        try {
            // Wait out any active per-IP 429 cooldown first so queued accounts never fire into a rate-limited IP
            while (!this.stopped) {
                const cdUntil = this.ipCooldownUntil.get(ipKey) ?? 0;
                const remainingCd = cdUntil - Date.now();
                if (remainingCd <= 0) {
                    if (cdUntil > 0)
                        this.ipCooldownUntil.delete(ipKey);
                    break;
                }
                await sleepMs(remainingCd);
            }
            if (minGapMs > 0 && !this.stopped) {
                const lastAt = this.lastWebRequestAtByIp.get(ipKey) ?? 0;
                if (lastAt > 0) {
                    const targetGap = minGapMs + (jitterMs > 0 ? Math.floor(Math.random() * (jitterMs + 1)) : 0);
                    const elapsed = Date.now() - lastAt;
                    if (elapsed < targetGap) {
                        await sleepMs(targetGap - elapsed);
                    }
                }
            }
            return await task();
        }
        finally {
            this.lastWebRequestAtByIp.set(ipKey, Date.now());
            releaseTail();
            if (this.webRequestQueueByIp.get(ipKey) === chained) {
                this.webRequestQueueByIp.delete(ipKey);
            }
        }
    }
    getIpCooldownUntil(ipKey) {
        return this.ipCooldownUntil.get(ipKey) ?? 0;
    }
    getPrivacyJobStatus() {
        const now = Date.now();
        let waitingRetrySec = 0;
        if (this.privacyJob.running) {
            for (const until of this.ipCooldownUntil.values()) {
                if (until > now) {
                    waitingRetrySec = Math.max(waitingRetrySec, Math.ceil((until - now) / 1000));
                }
            }
        }
        return {
            ...this.privacyJob,
            waitingRetrySec,
            errors: [...this.privacyJob.errors],
        };
    }
    broadcastPrivacyProgress() {
        this.eventBus.broadcast('privacy_progress', this.getPrivacyJobStatus());
    }
    createCommunityForProxy(proxyUrl) {
        const trimmed = proxyUrl?.trim() ?? '';
        const communityOpts = {};
        if (trimmed) {
            const parsedProxy = parseProxyLine(trimmed);
            if (!parsedProxy) {
                throw new Error(`Некорректный формат прокси для SteamCommunity: ${maskProxyUrl(trimmed)}`);
            }
            const reqLib = require('request');
            if (parsedProxy.protocol === 'http' || parsedProxy.protocol === 'https') {
                communityOpts.request = reqLib.defaults({ proxy: parsedProxy.url, forever: true });
            }
            else if (parsedProxy.protocol === 'socks4' || parsedProxy.protocol === 'socks5') {
                try {
                    const { SocksProxyAgent } = require('socks-proxy-agent');
                    const agent = new SocksProxyAgent(parsedProxy.url);
                    // Disable request's built-in HTTP proxy/forever pooling so requests actually traverse SocksProxyAgent
                    communityOpts.request = reqLib.defaults({ agent, proxy: null, forever: false });
                }
                catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    throw new Error(`SOCKS-прокси не поддерживается для SteamCommunity (${msg})`);
                }
            }
            else {
                throw new Error(`Неподдерживаемый тип прокси для SteamCommunity: ${parsedProxy.protocol}`);
            }
        }
        const community = new SteamCommunity(communityOpts);
        // Patch default headers on SteamCommunity's request instance to match Chrome 131 + Sec-Fetch-*
        // so uploadAvatar and other SteamCommunity methods do not trip Akamai WAF 429
        if (community.request && typeof community.request.defaults === 'function') {
            community.request = community.request.defaults({
                headers: { ...STEAM_COMMUNITY_PATCHED_HEADERS },
            });
        }
        return community;
    }
    /**
     * Sends a direct multipart/form-data POST to https://steamcommunity.com/profiles/{steamId64}/ajaxsetprivacy/
     * via undici (or https + SocksProxyAgent for SOCKS proxies) with full Chrome 131 + Sec-Fetch-* headers,
     * bypassing node-steamcommunity's legacy `request` stack and `/my/` redirect to avoid false WAF 429s.
     */
    async sendDirectAjaxSetPrivacy(params) {
        const baseUrl = (params.baseUrl || 'https://steamcommunity.com').replace(/\/+$/, '');
        const url = `${baseUrl}/profiles/${params.steamId64}/ajaxsetprivacy/`;
        const cookieHeader = buildSteamCookieHeader(params.cookies, params.sessionId);
        const timeoutMs = Math.max(2000, params.timeoutMs ?? 20_000);
        if (!params.sessionId || !cookieHeader) {
            return { ok: false, error: 'Not Logged In' };
        }
        const headers = {
            'User-Agent': CHROME_USER_AGENT,
            Accept: '*/*',
            'Accept-Language': 'en-US,en;q=0.9',
            'Accept-Encoding': 'gzip, deflate, br, zstd',
            Origin: 'https://steamcommunity.com',
            Referer: `https://steamcommunity.com/profiles/${params.steamId64}/edit/settings`,
            'X-Requested-With': 'XMLHttpRequest',
            'Sec-Fetch-Dest': 'empty',
            'Sec-Fetch-Mode': 'cors',
            'Sec-Fetch-Site': 'same-origin',
            Cookie: cookieHeader,
        };
        const formData = new FormData();
        formData.append('sessionid', params.sessionId);
        formData.append('Privacy', JSON.stringify(STEALTH_AJAX_PRIVACY_PAYLOAD));
        formData.append('eCommentPermission', String(STEALTH_COMMENT_PERMISSION));
        const parsedProxy = params.proxyUrl ? parseProxyLine(params.proxyUrl) : null;
        // SOCKS4/SOCKS5 proxy transport via SocksProxyAgent + manually serialized multipart FormData
        if (parsedProxy && (parsedProxy.protocol === 'socks4' || parsedProxy.protocol === 'socks5')) {
            const { SocksProxyAgent } = require('socks-proxy-agent');
            const agent = new SocksProxyAgent(parsedProxy.url);
            const boundary = `----formdata-refresher-${crypto.randomBytes(8).toString('hex')}`;
            const fields = [
                ['sessionid', params.sessionId],
                ['Privacy', JSON.stringify(STEALTH_AJAX_PRIVACY_PAYLOAD)],
                ['eCommentPermission', String(STEALTH_COMMENT_PERMISSION)],
            ];
            const parts = fields.map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
            parts.push(`--${boundary}--\r\n`);
            const bodyBuf = Buffer.from(parts.join(''), 'utf8');
            const contentType = `multipart/form-data; boundary=${boundary}`;
            const parsedUrl = new URL(url);
            const transport = parsedUrl.protocol === 'http:' ? http : https;
            return new Promise((resolve) => {
                const req = transport.request(parsedUrl, {
                    method: 'POST',
                    agent,
                    headers: {
                        ...headers,
                        'Content-Type': contentType,
                        'Content-Length': String(bodyBuf.length),
                    },
                    timeout: timeoutMs,
                }, (res) => {
                    const chunks = [];
                    res.on('data', (chunk) => {
                        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                    });
                    res.on('end', () => {
                        const rawBuf = Buffer.concat(chunks);
                        const decoded = decompressHttpBody(rawBuf, res.headers['content-encoding']).toString('utf8');
                        const loc = Array.isArray(res.headers.location)
                            ? res.headers.location[0]
                            : res.headers.location;
                        resolve(parseAjaxSetPrivacyResponse(res.statusCode ?? 0, decoded, loc));
                    });
                });
                req.on('timeout', () => {
                    req.destroy(new Error('ETIMEDOUT'));
                });
                req.on('error', (err) => {
                    resolve({ ok: false, error: err.message || String(err) });
                });
                req.write(bodyBuf);
                req.end();
            });
        }
        // Direct or HTTP/HTTPS proxy via undici fetch + ProxyAgent
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let proxyAgent;
        try {
            if (parsedProxy) {
                proxyAgent = new ProxyAgent({ uri: parsedProxy.url });
            }
            const response = await undiciFetch(url, {
                method: 'POST',
                headers,
                body: formData,
                redirect: 'manual',
                signal: controller.signal,
                ...(proxyAgent ? { dispatcher: proxyAgent } : {}),
            });
            const bodyText = await response.text();
            return parseAjaxSetPrivacyResponse(response.status, bodyText, response.headers.get('location'));
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return { ok: false, error: msg };
        }
        finally {
            clearTimeout(timer);
            if (proxyAgent) {
                await proxyAgent.close().catch(() => { });
            }
        }
    }
    /**
     * Direct avatar upload via undici GET (image bytes, no Steam cookies) + POST to
     * https://steamcommunity.com/actions/FileUploader with Chrome 131 + Sec-Fetch-* headers.
     * Avoids node-steamcommunity's legacy `request` stack that triggers false WAF 429s.
     */
    async sendDirectUploadAvatar(params) {
        const cookieHeader = buildSteamCookieHeader(params.cookies, params.sessionId);
        const timeoutMs = Math.max(2000, params.timeoutMs ?? 20_000);
        if (!params.sessionId || !cookieHeader) {
            return { ok: false, notLoggedIn: true, error: 'Not Logged In' };
        }
        if (!params.avatarUrl || !params.avatarUrl.trim()) {
            return { ok: false, error: 'Пустой URL аватара' };
        }
        const parsedProxy = params.proxyUrl ? parseProxyLine(params.proxyUrl) : null;
        const isSocks = Boolean(parsedProxy && (parsedProxy.protocol === 'socks4' || parsedProxy.protocol === 'socks5'));
        // 1) Download avatar bytes (no Steam cookies)
        let imageBuf;
        let imageMime = 'image/jpeg';
        if (isSocks && parsedProxy) {
            const { SocksProxyAgent } = require('socks-proxy-agent');
            const agent = new SocksProxyAgent(parsedProxy.url);
            const parsedImgUrl = new URL(params.avatarUrl.trim());
            const transport = parsedImgUrl.protocol === 'http:' ? http : https;
            const dl = await new Promise((resolve) => {
                const req = transport.request(parsedImgUrl, {
                    method: 'GET',
                    agent,
                    headers: {
                        'User-Agent': CHROME_USER_AGENT,
                        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
                    },
                    timeout: timeoutMs,
                }, (res) => {
                    const chunks = [];
                    res.on('data', (chunk) => {
                        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                    });
                    res.on('end', () => {
                        if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
                            resolve({ ok: false, error: `Не удалось скачать аватар (HTTP ${res.statusCode})` });
                            return;
                        }
                        const ct = Array.isArray(res.headers['content-type'])
                            ? res.headers['content-type'][0]
                            : res.headers['content-type'];
                        resolve({
                            ok: true,
                            buf: Buffer.concat(chunks),
                            mime: (ct || 'image/jpeg').split(';')[0].trim() || 'image/jpeg',
                        });
                    });
                });
                req.on('timeout', () => req.destroy(new Error('ETIMEDOUT')));
                req.on('error', (err) => resolve({ ok: false, error: err.message || String(err) }));
                req.end();
            });
            if (!dl.ok || !dl.buf) {
                return { ok: false, error: dl.error || 'Не удалось скачать аватар' };
            }
            imageBuf = dl.buf;
            imageMime = dl.mime || 'image/jpeg';
        }
        else {
            const dlController = new AbortController();
            const dlTimer = setTimeout(() => dlController.abort(), timeoutMs);
            let dlProxyAgent;
            try {
                if (parsedProxy) {
                    dlProxyAgent = new ProxyAgent({ uri: parsedProxy.url });
                }
                const imgRes = await undiciFetch(params.avatarUrl.trim(), {
                    method: 'GET',
                    headers: {
                        'User-Agent': CHROME_USER_AGENT,
                        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
                    },
                    signal: dlController.signal,
                    ...(dlProxyAgent ? { dispatcher: dlProxyAgent } : {}),
                });
                if (!imgRes.ok) {
                    return { ok: false, error: `Не удалось скачать аватар (HTTP ${imgRes.status})` };
                }
                const ab = await imgRes.arrayBuffer();
                imageBuf = Buffer.from(ab);
                const ct = imgRes.headers.get('content-type');
                if (ct) {
                    imageMime = ct.split(';')[0].trim() || 'image/jpeg';
                }
            }
            catch (err) {
                return { ok: false, error: err instanceof Error ? err.message : String(err) };
            }
            finally {
                clearTimeout(dlTimer);
                if (dlProxyAgent) {
                    await dlProxyAgent.close().catch(() => { });
                }
            }
        }
        if (imageBuf.length === 0) {
            return { ok: false, error: 'Скачанный файл аватара пуст' };
        }
        // 2) POST multipart/form-data to Steam FileUploader
        const uploadUrl = params.uploadUrl || 'https://steamcommunity.com/actions/FileUploader';
        const headers = {
            'User-Agent': CHROME_USER_AGENT,
            Accept: '*/*',
            'Accept-Language': 'en-US,en;q=0.9',
            'Accept-Encoding': 'gzip, deflate, br, zstd',
            Origin: 'https://steamcommunity.com',
            Referer: `https://steamcommunity.com/profiles/${params.steamId64}/edit/avatar`,
            'X-Requested-With': 'XMLHttpRequest',
            'Sec-Fetch-Dest': 'empty',
            'Sec-Fetch-Mode': 'cors',
            'Sec-Fetch-Site': 'same-origin',
            Cookie: cookieHeader,
        };
        if (isSocks && parsedProxy) {
            const { SocksProxyAgent } = require('socks-proxy-agent');
            const agent = new SocksProxyAgent(parsedProxy.url);
            const boundary = `----formdata-refresher-av-${crypto.randomBytes(8).toString('hex')}`;
            const textFields = [
                ['MAX_FILE_SIZE', '1048576'],
                ['type', 'player_avatar_image'],
                ['sId', params.steamId64],
                ['sessionid', params.sessionId],
                ['doSub', '1'],
                ['json', '1'],
            ];
            const headerChunks = textFields.map(([name, value]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`, 'utf8'));
            headerChunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="avatar"; filename="avatar.jpg"\r\nContent-Type: ${imageMime}\r\n\r\n`, 'utf8'));
            headerChunks.push(imageBuf);
            headerChunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
            const bodyBuf = Buffer.concat(headerChunks);
            const parsedUploadUrl = new URL(uploadUrl);
            const transport = parsedUploadUrl.protocol === 'http:' ? http : https;
            return new Promise((resolve) => {
                const req = transport.request(parsedUploadUrl, {
                    method: 'POST',
                    agent,
                    headers: {
                        ...headers,
                        'Content-Type': `multipart/form-data; boundary=${boundary}`,
                        'Content-Length': String(bodyBuf.length),
                    },
                    timeout: timeoutMs,
                }, (res) => {
                    const chunks = [];
                    res.on('data', (chunk) => {
                        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                    });
                    res.on('end', () => {
                        const rawBuf = Buffer.concat(chunks);
                        const decoded = decompressHttpBody(rawBuf, res.headers['content-encoding']).toString('utf8');
                        const loc = Array.isArray(res.headers.location)
                            ? res.headers.location[0]
                            : res.headers.location;
                        resolve(parseFileUploaderResponse(res.statusCode ?? 0, decoded, loc));
                    });
                });
                req.on('timeout', () => req.destroy(new Error('ETIMEDOUT')));
                req.on('error', (err) => resolve({ ok: false, error: err.message || String(err) }));
                req.write(bodyBuf);
                req.end();
            });
        }
        const formData = new FormData();
        formData.append('MAX_FILE_SIZE', '1048576');
        formData.append('type', 'player_avatar_image');
        formData.append('sId', params.steamId64);
        formData.append('sessionid', params.sessionId);
        formData.append('doSub', '1');
        formData.append('json', '1');
        formData.append('avatar', new Blob([imageBuf], { type: imageMime }), 'avatar.jpg');
        const upController = new AbortController();
        const upTimer = setTimeout(() => upController.abort(), timeoutMs);
        let upProxyAgent;
        try {
            if (parsedProxy) {
                upProxyAgent = new ProxyAgent({ uri: parsedProxy.url });
            }
            const res = await undiciFetch(uploadUrl, {
                method: 'POST',
                headers,
                body: formData,
                redirect: 'manual',
                signal: upController.signal,
                ...(upProxyAgent ? { dispatcher: upProxyAgent } : {}),
            });
            const text = await res.text();
            return parseFileUploaderResponse(res.status, text, res.headers.get('location'));
        }
        catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        finally {
            clearTimeout(upTimer);
            if (upProxyAgent) {
                await upProxyAgent.close().catch(() => { });
            }
        }
    }
    staggerConnectAccountsByIp(rows) {
        const byIp = new Map();
        for (const acc of rows) {
            const key = normalizeIpKey(acc.proxyUrl);
            const list = byIp.get(key) ?? [];
            list.push(acc);
            byIp.set(key, list);
        }
        for (const group of byIp.values()) {
            void (async () => {
                for (let i = 0; i < group.length; i++) {
                    if (this.stopped)
                        return;
                    if (i > 0) {
                        await sleepMs(randomBetween(600, 900));
                        if (this.stopped)
                            return;
                    }
                    await this.connectAccount(group[i].id).catch(() => { });
                }
            })();
        }
    }
    start() {
        this.stopped = false;
        // Reconnect enabled accounts on startup with soft per-IP staggering (600-900ms)
        // so accounts sharing an IP do not request webSession in a simultaneous burst.
        const accounts = this.db.listSteamAccounts();
        const toConnect = [];
        for (const acc of accounts) {
            if (acc.enabled && (acc.password || acc.refreshToken)) {
                toConnect.push(acc);
            }
            else if (acc.status === 'online' || acc.status === 'connecting') {
                this.db.updateSteamAccount(acc.id, { status: 'offline' });
            }
        }
        this.staggerConnectAccountsByIp(toConnect);
        // Periodically expire pending holds that exceeded steamFriendHoldMinutes
        if (!this.holdExpiryTimer) {
            this.holdExpiryTimer = setInterval(() => {
                this.expireStaleHolds();
            }, 30_000);
        }
        // Watchdog for accounts stuck in connecting/reconnecting > 45s
        if (!this.reconnectWatchdogTimer) {
            this.reconnectWatchdogTimer = setInterval(() => {
                void this.runReconnectWatchdogTick();
            }, 20_000);
        }
    }
    stop() {
        this.stopped = true;
        if (this.privacyProgressTicker) {
            clearInterval(this.privacyProgressTicker);
            this.privacyProgressTicker = null;
        }
        if (this.privacyJob.running) {
            this.privacyJob.running = false;
            this.privacyJob.finishedAt = Date.now();
        }
        if (this.holdExpiryTimer) {
            clearInterval(this.holdExpiryTimer);
            this.holdExpiryTimer = null;
        }
        if (this.reconnectWatchdogTimer) {
            clearInterval(this.reconnectWatchdogTimer);
            this.reconnectWatchdogTimer = null;
        }
        for (const [id] of this.sessions) {
            this.disconnectAccount(id, false);
        }
        for (const { session } of this.qrSessions.values()) {
            try {
                session.cancelLoginAttempt();
            }
            catch {
                // Ignore
            }
        }
        this.qrSessions.clear();
    }
    expireStaleHolds(now = Date.now()) {
        let cancelled = 0;
        for (const acc of this.db.listSteamAccounts()) {
            // HARD GUARD: accepted holds are NEVER expired or auto-cancelled by timeout
            if (isAccountHoldAccepted(acc))
                continue;
            const holdStatus = acc.hold?.status ?? acc.hold?.state;
            if (acc.hold && holdStatus === 'pending' && acc.hold.expiresAt && now >= acc.hold.expiresAt) {
                const targetSteamId = acc.hold.targetSteamId64 || acc.hold.peerSteamId64;
                const rt = this.sessions.get(acc.id);
                if (rt && targetSteamId && typeof rt.client.removeFriend === 'function') {
                    try {
                        rt.client.removeFriend(targetSteamId);
                    }
                    catch {
                        // Ignore removeFriend transport error if disconnected
                    }
                }
                const ctx = acc.hold.matchContext ?? acc.hold.cardSnapshot;
                const mode = ctx?.matchMode ?? 'Unranked';
                const source = ctx?.source === 'online_radar' ? 'online_radar' : 'match_stream';
                const updated = this.db.updateSteamAccount(acc.id, {
                    hold: null,
                    stats: {
                        ...acc.stats,
                        cancelledByTimeout: (acc.stats.cancelledByTimeout ?? 0) + 1,
                    },
                });
                this.db.recordAnalytics('cancelled_by_timeout', mode, source, 1, now);
                if (updated) {
                    this.broadcastAccountUpdate(updated);
                }
                const timeoutEvent = {
                    id: crypto.randomUUID(),
                    timestamp: now,
                    targetSteamId64: targetSteamId,
                    targetName: acc.hold.peerName || targetSteamId,
                    botId: acc.id,
                    botLogin: acc.login,
                    presetName: acc.hold.appliedProfile,
                    presetMode: this.db.getSettings().profilePresetMode,
                    status: 'timeout_cancelled',
                    message: `Заявка отменена по таймауту холда (${acc.login})`,
                    matchId: acc.hold.matchId,
                };
                this.eventBus.broadcast('dispatch_event', timeoutEvent);
                this.eventBus.broadcast('analytics', this.db.getAnalyticsSnapshot());
                this.eventBus.log('info', 'dispatch', `Таймаут холда: отменена заявка к ${acc.hold.peerName || targetSteamId} на аккаунте ${acc.login}`);
                cancelled++;
            }
        }
        return cancelled;
    }
    getBotLoadByProxy() {
        const load = new Map();
        for (const acc of this.db.listSteamAccounts()) {
            if (!acc.proxyUrl)
                continue;
            const normalized = parseProxyLine(acc.proxyUrl)?.url ?? acc.proxyUrl;
            load.set(normalized, (load.get(normalized) ?? 0) + 1);
        }
        return load;
    }
    getProxyPoolSnapshot() {
        const settings = this.db.getSettings();
        const { summary, proxies } = this.proxyPool.getProxyHealthSnapshot(this.getBotLoadByProxy());
        return {
            rawText: settings.httpProxies,
            autoRotateProxyOnLimit: settings.autoRotateProxyOnLimit,
            summary,
            proxies,
        };
    }
    getOrCreateReconnectState(accountId) {
        let st = this.reconnectStates.get(accountId);
        if (!st) {
            st = {
                reconnectingSince: null,
                attempts: 0,
                nextRetryAt: 0,
                lastConnectionError: null,
            };
            this.reconnectStates.set(accountId, st);
        }
        return st;
    }
    /**
     * Watchdog tick for stuck connecting/reconnecting accounts (> 45s without loggedOn):
     * tears down old client, retries with exponential backoff (15s -> 30s -> 60s -> 180s),
     * and after 5 consecutive failures transitions status to 'error' so UI never hangs forever.
     */
    async runReconnectWatchdogTick(now = Date.now(), opts = {}) {
        let retried = 0;
        let scheduled = 0;
        let failedToError = 0;
        const connector = opts.connector ??
            ((id) => this.connectAccount(id, { preserveReconnectState: true }));
        for (const acc of this.db.listSteamAccounts()) {
            if (!acc.enabled || (!acc.password && !acc.refreshToken))
                continue;
            const st = this.reconnectStates.get(acc.id);
            if (!st)
                continue;
            const rt = this.sessions.get(acc.id);
            // 1) Ready for scheduled backoff retry
            if (st.nextRetryAt > 0 && now >= st.nextRetryAt) {
                st.nextRetryAt = 0;
                st.reconnectingSince = now;
                await connector(acc.id).catch(() => { });
                retried++;
                continue;
            }
            // 2) Stuck in connecting/reconnecting > 45s without loggedOn
            const isStuckConnecting = (acc.status === 'connecting' || Boolean(rt?.isConnecting)) &&
                !rt?.isLoggedOn &&
                st.reconnectingSince != null &&
                now - st.reconnectingSince >= RECONNECT_STUCK_MS;
            if (!isStuckConnecting)
                continue;
            this.disconnectAccount(acc.id, false);
            st.attempts++;
            if (st.attempts >= MAX_RECONNECT_ATTEMPTS) {
                const finalErr = st.lastConnectionError ||
                    `Таймаут подключения Steam (${MAX_RECONNECT_ATTEMPTS} попыток подряд)`;
                st.reconnectingSince = null;
                st.nextRetryAt = 0;
                st.lastConnectionError = finalErr;
                const updated = this.db.updateSteamAccount(acc.id, {
                    status: 'error',
                    stats: {
                        ...acc.stats,
                        errorsCount: (acc.stats.errorsCount ?? 0) + 1,
                        lastError: finalErr,
                    },
                });
                if (updated)
                    this.broadcastAccountUpdate(updated);
                this.eventBus.log('error', 'accounts', `Остановлены попытки подключения ${acc.login}: ${finalErr}`);
                failedToError++;
            }
            else {
                const delayMs = RECONNECT_BACKOFF_MS[Math.min(st.attempts - 1, RECONNECT_BACKOFF_MS.length - 1)];
                const backoffMsg = `Таймаут подключения (>45с), попытка ${st.attempts}/${MAX_RECONNECT_ATTEMPTS} через ${Math.round(delayMs / 1000)}с`;
                st.reconnectingSince = null;
                st.nextRetryAt = now + delayMs;
                st.lastConnectionError = st.lastConnectionError
                    ? `${st.lastConnectionError} · ${backoffMsg}`
                    : backoffMsg;
                const updated = this.db.updateSteamAccount(acc.id, {
                    status: 'connecting',
                    stats: { ...acc.stats, lastError: st.lastConnectionError },
                });
                if (updated)
                    this.broadcastAccountUpdate(updated);
                this.eventBus.log('warn', 'accounts', `Watchdog (${acc.login}): ${backoffMsg}`);
                scheduled++;
            }
        }
        return { retried, scheduled, failedToError };
    }
    toPublicAccount(row) {
        const settings = this.db.getSettings();
        const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
        const sentLast24h = row.sentTimestamps.filter((ts) => ts >= dayAgo).length;
        const rc = this.reconnectStates.get(row.id);
        return {
            id: row.id,
            login: row.login,
            steamId64: row.steamId64,
            displayName: row.displayName || row.login,
            proxyUrl: row.proxyUrl,
            maskedProxyUrl: row.proxyUrl ? maskProxyUrl(row.proxyUrl) : null,
            enabled: row.enabled,
            status: row.status,
            hasWebSession: this.sessions.get(row.id)?.hasWebSession ?? false,
            hasMaFile: Boolean(row.mafileJson),
            hasSharedSecret: Boolean(row.sharedSecret),
            cooldownUntil: row.cooldownUntil,
            cooldownReason: row.cooldownReason,
            avatarCooldownUntil: row.avatarCooldownUntil,
            privacyAppliedAt: row.privacyAppliedAt,
            inventoryPrivacyStatus: row.inventoryPrivacyStatus,
            inventoryPrivacyError: row.inventoryPrivacyError,
            privacyLastError: row.inventoryPrivacyError,
            reconnectingSince: rc?.reconnectingSince ?? null,
            reconnectAttempts: rc?.attempts ?? 0,
            lastConnectionError: rc?.lastConnectionError ?? row.stats.lastError ?? null,
            sentLast24h,
            maxPer24h: settings.steamFriendMaxPer24h,
            hold: row.hold,
            stats: row.stats,
            note: row.note,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
        };
    }
    listAccountsPublic() {
        return this.db.listSteamAccounts().map((r) => this.toPublicAccount(r));
    }
    getPoolSummary(now = Date.now()) {
        const settings = this.db.getSettings();
        const dayAgo = now - 24 * 60 * 60 * 1000;
        const accounts = this.db.listSteamAccounts();
        let online = 0;
        let free = 0;
        let inHold = 0;
        let inCooldown = 0;
        for (const acc of accounts) {
            const isOnline = acc.status === 'online';
            const hasHold = Boolean(acc.hold);
            const isAvatarCooling = !settings.ignoreAvatarCooldown && acc.avatarCooldownUntil > now;
            const isCooling = acc.cooldownUntil > now || acc.status === 'cooldown' || isAvatarCooling;
            const sent24 = acc.sentTimestamps.filter((ts) => ts >= dayAgo).length;
            if (isOnline)
                online++;
            if (hasHold)
                inHold++;
            if (isCooling)
                inCooldown++;
            if (isOnline && acc.enabled && !hasHold && !isCooling && sent24 < settings.steamFriendMaxPer24h) {
                free++;
            }
        }
        return {
            total: accounts.length,
            online,
            free,
            inHold,
            inCooldown,
        };
    }
    broadcastAccountUpdate(row) {
        this.eventBus.broadcast('account_updated', {
            account: this.toPublicAccount(row),
            summary: this.getPoolSummary(),
        });
        this.notifyAvailabilityChange();
    }
    // ---- Bulk Import (.maFile + login:pass) ----
    async importAccounts(input) {
        const creds = parseCredentialsLines(input.credentialsText ?? '');
        const maFilesByLogin = new Map();
        const parsedMaFiles = [];
        for (const file of input.maFiles ?? []) {
            const parsed = parseMaFileContent(file.content);
            if (!parsed)
                continue;
            parsedMaFiles.push(parsed);
            if (parsed.accountName) {
                maFilesByLogin.set(parsed.accountName.toLowerCase(), parsed);
            }
        }
        const poolUrls = this.proxyPool.getProxyUrls();
        const botLoad = this.getBotLoadByProxy();
        const importedIds = new Set();
        // First import all credential rows, pairing matching .maFile by account_name
        for (const cred of creds) {
            const ma = maFilesByLogin.get(cred.login.toLowerCase());
            if (ma)
                maFilesByLogin.delete(cred.login.toLowerCase());
            let proxyUrl = cred.proxyUrl ?? this.db.getSteamAccountByLogin(cred.login)?.proxyUrl ?? null;
            if (!proxyUrl && poolUrls.length > 0) {
                proxyUrl = await this.proxyPool.pickWorkingProxy(poolUrls, { botLoadByProxy: botLoad });
                if (proxyUrl)
                    botLoad.set(proxyUrl, (botLoad.get(proxyUrl) ?? 0) + 1);
            }
            const row = this.db.upsertSteamAccount({
                login: cred.login,
                password: cred.password,
                mafileJson: ma?.rawJson,
                sharedSecret: ma?.sharedSecret,
                steamId64: ma?.steamId64 ?? undefined,
                displayName: cred.login,
                proxyUrl,
                enabled: true,
            });
            importedIds.add(row.id);
        }
        // Also import any unmatched .maFile entries (updating existing accounts or creating entries)
        for (const ma of maFilesByLogin.values()) {
            if (!ma.accountName)
                continue;
            let proxyUrl = this.db.getSteamAccountByLogin(ma.accountName)?.proxyUrl ?? null;
            if (!proxyUrl && poolUrls.length > 0) {
                proxyUrl = await this.proxyPool.pickWorkingProxy(poolUrls, { botLoadByProxy: botLoad });
                if (proxyUrl)
                    botLoad.set(proxyUrl, (botLoad.get(proxyUrl) ?? 0) + 1);
            }
            const row = this.db.upsertSteamAccount({
                login: ma.accountName,
                mafileJson: ma.rawJson,
                sharedSecret: ma.sharedSecret,
                steamId64: ma.steamId64 ?? undefined,
                displayName: ma.accountName,
                proxyUrl,
                enabled: true,
            });
            importedIds.add(row.id);
        }
        const resultAccounts = [];
        const toConnect = [];
        for (const id of importedIds) {
            const row = this.db.getSteamAccountById(id);
            if (!row)
                continue;
            this.pendingAutoPrivacyIds.add(id);
            resultAccounts.push(this.toPublicAccount(row));
            this.broadcastAccountUpdate(row);
            if (input.autoConnect !== false && row.enabled && (row.password || row.refreshToken)) {
                toConnect.push(row);
            }
        }
        if (toConnect.length > 0) {
            this.staggerConnectAccountsByIp(toConnect);
        }
        this.eventBus.log('success', 'accounts', `Импортировано Steam-аккаунтов: ${resultAccounts.length} (.maFile: ${parsedMaFiles.length})`);
        return { imported: resultAccounts.length, accounts: resultAccounts };
    }
    // ---- QR Login via steam-session ----
    async startQrLogin(opts = {}) {
        let proxyUrl = opts.proxyUrl ? (parseProxyLine(opts.proxyUrl)?.url ?? null) : null;
        if (!proxyUrl && opts.accountId) {
            proxyUrl = this.db.getSteamAccountById(opts.accountId)?.proxyUrl ?? null;
        }
        if (!proxyUrl && this.proxyPool.size() > 0) {
            proxyUrl = await this.proxyPool.pickWorkingProxy(this.proxyPool.getProxyUrls(), {
                botLoadByProxy: this.getBotLoadByProxy(),
            });
        }
        const sessionOptions = {};
        if (proxyUrl) {
            const parsed = parseProxyLine(proxyUrl);
            if (parsed && (parsed.protocol === 'http' || parsed.protocol === 'https')) {
                sessionOptions.httpProxy = parsed.url;
            }
            else if (parsed && (parsed.protocol === 'socks4' || parsed.protocol === 'socks5')) {
                sessionOptions.socksProxy = parsed.url;
            }
        }
        const session = new SteamSession.LoginSession(SteamSession.EAuthTokenPlatformType.SteamClient, sessionOptions);
        const startRes = await session.startWithQR();
        const challengeUrl = startRes.qrChallengeUrl ?? '';
        if (!challengeUrl) {
            throw new Error('Steam не вернул QR challenge URL');
        }
        const qrDataUrl = await QRCode.toDataURL(challengeUrl, {
            margin: 2,
            width: 240,
            color: { dark: '#0f172a', light: '#ffffff' },
        });
        const sessionId = crypto.randomUUID();
        const state = {
            sessionId,
            accountId: opts.accountId,
            proxyUrl,
            challengeUrl,
            qrDataUrl,
            status: 'pending',
            createdAt: Date.now(),
        };
        this.qrSessions.set(sessionId, { state, session });
        this.eventBus.broadcast('qr_session', state);
        session.on('remoteInteraction', () => {
            state.status = 'scanned';
            this.eventBus.broadcast('qr_session', { ...state });
        });
        session.on('authenticated', () => {
            const steamId64 = session.steamID?.getSteamID64() ?? null;
            const login = session.accountName || `qr_${steamId64?.slice(-6) ?? sessionId.slice(0, 6)}`;
            const refreshToken = session.refreshToken ?? '';
            let saved;
            if (opts.accountId && this.db.getSteamAccountById(opts.accountId)) {
                saved = this.db.updateSteamAccount(opts.accountId, {
                    refreshToken,
                    steamId64,
                    displayName: login,
                    proxyUrl,
                    enabled: true,
                });
            }
            else {
                saved = this.db.upsertSteamAccount({
                    login,
                    refreshToken,
                    steamId64,
                    displayName: login,
                    proxyUrl,
                    enabled: true,
                });
            }
            state.status = 'authenticated';
            state.accountId = saved.id;
            state.accountName = saved.login;
            state.steamId64 = steamId64 ?? undefined;
            this.eventBus.broadcast('qr_session', { ...state });
            this.broadcastAccountUpdate(saved);
            this.pendingAutoPrivacyIds.add(saved.id);
            this.eventBus.log('success', 'accounts', `QR-авторизация успешна: ${saved.login} (${steamId64 ?? '—'})`);
            this.qrSessions.delete(sessionId);
            void this.connectAccount(saved.id);
        });
        session.on('timeout', () => {
            state.status = 'expired';
            state.error = 'Время действия QR-кода истекло';
            this.eventBus.broadcast('qr_session', { ...state });
            this.qrSessions.delete(sessionId);
        });
        session.on('error', (err) => {
            state.status = 'error';
            state.error = err instanceof Error ? err.message : String(err);
            this.eventBus.broadcast('qr_session', { ...state });
            this.qrSessions.delete(sessionId);
        });
        return state;
    }
    // ---- TOTP 2FA Generation ----
    generateAccountTotp(accountId) {
        const acc = this.db.getSteamAccountById(accountId);
        if (!acc)
            throw new Error('Аккаунт не найден');
        if (!acc.sharedSecret)
            throw new Error('У аккаунта не указан shared_secret (.maFile)');
        const code = SteamTotp.generateAuthCode(acc.sharedSecret);
        const nowSec = Math.floor(Date.now() / 1000);
        const secondsRemaining = 30 - (nowSec % 30);
        return { code, secondsRemaining };
    }
    // ---- Connect / Disconnect SteamUser + SteamCommunity ----
    async connectAccount(accountId, opts = {}) {
        const acc = this.db.getSteamAccountById(accountId);
        if (!acc)
            return null;
        this.disconnectAccount(accountId, false);
        const rc = this.getOrCreateReconnectState(accountId);
        if (opts.manual || !opts.preserveReconnectState) {
            rc.attempts = 0;
            rc.lastConnectionError = null;
        }
        rc.nextRetryAt = 0;
        if (!acc.enabled) {
            rc.reconnectingSince = null;
            const updated = this.db.updateSteamAccount(accountId, { status: 'offline' });
            this.broadcastAccountUpdate(updated);
            return this.toPublicAccount(updated);
        }
        if (!acc.password && !acc.refreshToken) {
            rc.reconnectingSince = null;
            rc.lastConnectionError = 'Нет пароля или QR-токена для входа';
            const updated = this.db.updateSteamAccount(accountId, {
                status: 'error',
                stats: { ...acc.stats, lastError: rc.lastConnectionError },
            });
            this.broadcastAccountUpdate(updated);
            return this.toPublicAccount(updated);
        }
        rc.reconnectingSince = Date.now();
        const connectingRow = this.db.updateSteamAccount(accountId, {
            status: 'connecting',
            stats: { ...acc.stats, lastError: opts.manual ? null : acc.stats.lastError },
        });
        this.broadcastAccountUpdate(connectingRow);
        const userOpts = {
            autoRelogin: true,
            enablePicsCache: false,
            renewRefreshTokens: true,
        };
        const parsedProxy = acc.proxyUrl ? parseProxyLine(acc.proxyUrl) : null;
        if (parsedProxy) {
            if (parsedProxy.protocol === 'http' || parsedProxy.protocol === 'https') {
                userOpts.httpProxy = parsedProxy.url;
            }
            else {
                userOpts.socksProxy = parsedProxy.url;
            }
        }
        const client = new SteamUser(userOpts);
        const normalizedProxyUrl = parsedProxy?.url ?? null;
        let community;
        try {
            community = this.createCommunityForProxy(normalizedProxyUrl);
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const updated = this.db.updateSteamAccount(accountId, {
                status: 'error',
                stats: { ...acc.stats, lastError: msg },
            });
            this.broadcastAccountUpdate(updated);
            this.eventBus.log('error', 'proxy', `Ошибка инициализации прокси (${acc.login}): ${msg}`);
            return this.toPublicAccount(updated);
        }
        const runtime = {
            accountId,
            client,
            community,
            proxyUrl: normalizedProxyUrl,
            isLoggedOn: false,
            isConnecting: true,
            hasWebSession: false,
            webCookies: [],
            webSessionId: null,
            webSessionInFlight: null,
            recentMsgDedup: new Map(),
        };
        this.sessions.set(accountId, runtime);
        client.on('loggedOn', () => {
            runtime.isLoggedOn = true;
            runtime.isConnecting = false;
            const rcState = this.getOrCreateReconnectState(accountId);
            rcState.reconnectingSince = null;
            rcState.attempts = 0;
            rcState.nextRetryAt = 0;
            rcState.lastConnectionError = null;
            const current = this.db.getSteamAccountById(accountId) ?? acc;
            const steamId64 = client.steamID?.getSteamID64() ?? current.steamId64;
            // Always set Steam Invisible status on login/reconnect WITHOUT changing nickname or avatar
            client.setPersona(STEAM_INVISIBLE_STATE);
            const hasActiveDispatchCooldown = current.cooldownUntil > Date.now() &&
                Boolean(current.cooldownReason && !/RateLimitExceeded/i.test(current.cooldownReason));
            const updated = this.db.updateSteamAccount(accountId, {
                steamId64,
                status: hasActiveDispatchCooldown ? 'cooldown' : 'online',
                cooldownUntil: hasActiveDispatchCooldown ? current.cooldownUntil : 0,
                cooldownReason: hasActiveDispatchCooldown ? current.cooldownReason : null,
                stats: { ...current.stats, lastError: null },
            });
            if (updated) {
                this.broadcastAccountUpdate(updated);
                this.eventBus.log('success', 'accounts', `Steam аккаунт ${updated.login} онлайн (Невидимка, ${steamId64 ?? '—'})`);
            }
        });
        client.on('accountInfo', (name) => {
            if (typeof name === 'string' && name.trim()) {
                const updated = this.db.updateSteamAccount(accountId, { displayName: name.trim() });
                if (updated)
                    this.broadcastAccountUpdate(updated);
            }
        });
        client.on('refreshToken', (token) => {
            if (typeof token === 'string' && token) {
                this.db.updateSteamAccount(accountId, { refreshToken: token });
            }
        });
        client.on('webSession', (sessionID, cookies) => {
            if (Array.isArray(cookies)) {
                const rawCookies = cookies;
                runtime.community.setCookies(rawCookies);
                runtime.webCookies = [...rawCookies];
                runtime.webSessionId = extractSessionIdFromCookies(runtime.webCookies, sessionID);
                runtime.hasWebSession = true;
                const current = this.db.getSteamAccountById(accountId);
                if (current) {
                    this.broadcastAccountUpdate(current);
                    const needsAutoPrivacy = this.pendingAutoPrivacyIds.has(accountId) ||
                        (current.enabled &&
                            current.privacyAppliedAt === 0 &&
                            current.inventoryPrivacyStatus !== 'hidden');
                    if (needsAutoPrivacy) {
                        this.pendingAutoPrivacyIds.delete(accountId);
                        void this.enforceAccountInventoryPrivacy(accountId);
                    }
                }
            }
        });
        client.on('friendRelationship', (steamID, relationship) => {
            const rel = Number(relationship);
            const friendRel = SteamUser.EFriendRelationship?.Friend ?? 3;
            const noneRel = SteamUser.EFriendRelationship?.None ?? 0;
            const peerSteamId64 = this.extractSteamId64(steamID);
            if (!peerSteamId64)
                return;
            if (rel === friendRel) {
                this.handleFriendAccepted(accountId, peerSteamId64);
            }
            else if (rel === noneRel) {
                this.handleFriendRemoved(accountId, peerSteamId64);
            }
        });
        // Incoming DM handlers (modern steam-user v5 chat + legacy friendMessage with dedup)
        const onIncomingMessage = (peerSteamId64, body) => {
            if (!peerSteamId64 || !body)
                return;
            const key = `${peerSteamId64}:${body}`;
            const now = Date.now();
            const prev = runtime.recentMsgDedup.get(key);
            if (prev && now - prev < 1500)
                return;
            runtime.recentMsgDedup.set(key, now);
            if (runtime.recentMsgDedup.size > 100) {
                for (const [k, t] of runtime.recentMsgDedup.entries()) {
                    if (now - t > 10_000)
                        runtime.recentMsgDedup.delete(k);
                }
            }
            this.handleIncomingFriendMessage(accountId, peerSteamId64, body);
        };
        client.chat?.on('friendMessage', (msg) => {
            const m = msg;
            const peerId = this.extractSteamId64(m?.steamid_friend);
            if (peerId && typeof m?.message === 'string') {
                onIncomingMessage(peerId, m.message);
            }
        });
        client.on('friendMessage', (steamID, message) => {
            const peerId = this.extractSteamId64(steamID);
            if (peerId && typeof message === 'string') {
                onIncomingMessage(peerId, message);
            }
        });
        client.on('disconnected', (_eresult, msg) => {
            runtime.isLoggedOn = false;
            runtime.isConnecting = false;
            runtime.hasWebSession = false;
            runtime.webCookies = [];
            runtime.webSessionId = null;
            const current = this.db.getSteamAccountById(accountId);
            if (!current)
                return;
            const rcState = this.getOrCreateReconnectState(accountId);
            const reasonStr = typeof msg === 'string' && msg ? msg : null;
            if (reasonStr)
                rcState.lastConnectionError = reasonStr;
            if (current.enabled) {
                rcState.reconnectingSince = Date.now();
            }
            const nextStatus = current.cooldownUntil > Date.now() ? 'cooldown' : 'offline';
            const updated = this.db.updateSteamAccount(accountId, {
                status: nextStatus,
                stats: { ...current.stats, lastError: reasonStr ?? current.stats.lastError },
            });
            if (updated)
                this.broadcastAccountUpdate(updated);
        });
        client.on('error', (err) => {
            runtime.isConnecting = false;
            const e = err;
            const eresult = Number(e?.eresult ?? 0);
            const msg = e?.message || String(err);
            const current = this.db.getSteamAccountById(accountId);
            if (!current)
                return;
            const rcState = this.getOrCreateReconnectState(accountId);
            rcState.reconnectingSince = null;
            rcState.lastConnectionError = msg;
            this.eventBus.log('error', 'accounts', `Ошибка Steam (${current.login}): ${msg}`);
            // EResult 84 (RateLimitExceeded) -> auto-rotate proxy
            if (eresult === (SteamUser.EResult?.RateLimitExceeded ?? 84) || /RateLimitExceeded/i.test(msg)) {
                const cooldownUntil = Date.now() + 30 * 60 * 1000;
                const updated = this.db.updateSteamAccount(accountId, {
                    status: 'cooldown',
                    cooldownUntil,
                    cooldownReason: `EResult 84 (${msg})`,
                    stats: { ...current.stats, lastError: msg },
                });
                if (updated)
                    this.broadcastAccountUpdate(updated);
                void this.rotateAccountProxy(accountId, 'rate_limit', { reconnect: true });
                return;
            }
            // Proxy network errors (407 / ECONNREFUSED / ETIMEDOUT / Proxy / SOCKS) -> auto-rotate proxy
            if (isProxyNetworkErrorMessage(msg)) {
                const updated = this.db.updateSteamAccount(accountId, {
                    status: 'error',
                    stats: { ...current.stats, lastError: msg },
                });
                if (updated)
                    this.broadcastAccountUpdate(updated);
                void this.rotateAccountProxy(accountId, 'proxy_error', { reconnect: true });
                return;
            }
            const updated = this.db.updateSteamAccount(accountId, {
                status: 'error',
                stats: { ...current.stats, lastError: msg },
            });
            if (updated)
                this.broadcastAccountUpdate(updated);
        });
        try {
            if (acc.refreshToken && !acc.password) {
                client.logOn({ refreshToken: acc.refreshToken });
            }
            else {
                const logonDetails = {
                    accountName: acc.login,
                    password: acc.password,
                };
                if (acc.sharedSecret) {
                    logonDetails.twoFactorCode = SteamTotp.generateAuthCode(acc.sharedSecret);
                }
                client.logOn(logonDetails);
            }
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const updated = this.db.updateSteamAccount(accountId, {
                status: 'error',
                stats: { ...acc.stats, lastError: msg },
            });
            if (updated)
                this.broadcastAccountUpdate(updated);
        }
        return this.toPublicAccount(this.db.getSteamAccountById(accountId));
    }
    disconnectAccount(accountId, markOffline = true) {
        const rt = this.sessions.get(accountId);
        if (rt) {
            try {
                rt.client.removeAllListeners();
                rt.client.logOff();
            }
            catch {
                // Ignore teardown errors
            }
            this.sessions.delete(accountId);
        }
        if (markOffline) {
            const updated = this.db.updateSteamAccount(accountId, { status: 'offline' });
            if (updated)
                this.broadcastAccountUpdate(updated);
        }
    }
    // ---- Auto-Rotation of Proxy on rate_limit / avatar_429 / proxy_error ----
    async rotateAccountProxy(accountIdOrRow, reason, opts = {}) {
        const settings = this.db.getSettings();
        const row = typeof accountIdOrRow === 'number'
            ? this.db.getSteamAccountById(accountIdOrRow)
            : accountIdOrRow;
        if (!row)
            return { rotated: false, oldProxy: null, newProxy: null, reason: 'Аккаунт не найден' };
        if (!opts.force && !settings.autoRotateProxyOnLimit) {
            return {
                rotated: false,
                oldProxy: row.proxyUrl,
                newProxy: null,
                reason: 'autoRotateProxyOnLimit выключен',
            };
        }
        const guardCheck = this.rotationGuard.canRotate(row.id, reason);
        if (!guardCheck.allowed) {
            this.eventBus.log('warn', 'proxy', `Анти-петля прокси для ${row.login}: ${guardCheck.reason}`);
            return { rotated: false, oldProxy: row.proxyUrl, newProxy: null, reason: guardCheck.reason };
        }
        const oldProxy = row.proxyUrl;
        if (oldProxy) {
            if (reason === 'proxy_error') {
                this.proxyPool.markProxyDead(oldProxy, `proxy_error (${row.login})`);
            }
            else {
                this.proxyPool.markProxyRateLimited(oldProxy, `${reason} (${row.login})`, 30 * 60 * 1000);
            }
        }
        const poolUrls = this.proxyPool.getProxyUrls();
        const nextProxy = await this.proxyPool.pickWorkingProxy(poolUrls, {
            excludeUrls: oldProxy ? [oldProxy] : [],
            botLoadByProxy: this.getBotLoadByProxy(),
        });
        if (!nextProxy) {
            this.eventBus.log('warn', 'proxy', `Не найден живой прокси для авто-ротации ${row.login} (${reason})`);
            this.eventBus.broadcast('proxy_pool', this.getProxyPoolSnapshot());
            return { rotated: false, oldProxy, newProxy: null, reason: 'Нет живых прокси в пуле' };
        }
        this.rotationGuard.recordRotation(row.id, reason);
        const patch = {
            proxyUrl: nextProxy,
            stats: { ...row.stats, proxyRotations: (row.stats.proxyRotations ?? 0) + 1 },
        };
        if (reason === 'avatar_429') {
            // For avatar_429, reset avatarCooldownUntil = 0 and do NOT force reconnect
            patch.avatarCooldownUntil = 0;
        }
        else if (reason === 'rate_limit') {
            patch.cooldownUntil = 0;
            patch.cooldownReason = null;
        }
        const updated = this.db.updateSteamAccount(row.id, patch);
        this.broadcastAccountUpdate(updated);
        this.eventBus.broadcast('proxy_pool', this.getProxyPoolSnapshot());
        this.eventBus.log('info', 'proxy', `Авто-ротация прокси (${reason}) для ${row.login}: ${oldProxy ? maskProxyUrl(oldProxy) : 'без прокси'} -> ${maskProxyUrl(nextProxy)}`);
        const shouldReconnect = reason === 'avatar_429' ? false : opts.reconnect !== false;
        if (shouldReconnect && updated.enabled) {
            await this.connectAccount(updated.id);
        }
        else {
            // Even without full reconnect (e.g. avatar_429), recreate SteamCommunity on the new proxy
            // and refresh webSession cookies so subsequent SteamCommunity calls use the new proxy.
            const rt = this.sessions.get(updated.id);
            if (rt) {
                const normalizedNext = parseProxyLine(nextProxy)?.url ?? nextProxy;
                try {
                    rt.community = this.createCommunityForProxy(normalizedNext);
                    rt.proxyUrl = normalizedNext;
                    rt.hasWebSession = false;
                    this.broadcastAccountUpdate(updated);
                    void this.ensureWebSession(updated.id, { forceRefresh: true }).catch(() => { });
                }
                catch (err) {
                    this.eventBus.log('error', 'proxy', `Ошибка создания SteamCommunity с новым прокси (${row.login}): ${err instanceof Error ? err.message : String(err)}`);
                }
            }
        }
        return { rotated: true, oldProxy, newProxy: nextProxy };
    }
    // ---- Ensure Ready Steam Web Session (waits for loggedOn + refreshes webSession cookies) ----
    async ensureWebSession(accountIdOrRow, opts = {}) {
        const accountId = typeof accountIdOrRow === 'number' ? accountIdOrRow : accountIdOrRow.id;
        const acc = this.db.getSteamAccountById(accountId) ?? (typeof accountIdOrRow === 'number' ? null : accountIdOrRow);
        if (!acc)
            return { ok: false, error: 'Аккаунт не найден' };
        const timeoutMs = Math.max(500, opts.timeoutMs ?? 15_000);
        const forceRefresh = Boolean(opts.forceRefresh);
        let rt = this.sessions.get(accountId);
        if (!rt) {
            if (acc.enabled && (acc.password || acc.refreshToken)) {
                await this.connectAccount(accountId);
                rt = this.sessions.get(accountId);
            }
            if (!rt) {
                return { ok: false, error: 'Нет активной сессии Steam (подключите аккаунт)' };
            }
        }
        // Ensure SteamCommunity matches the account's current proxyUrl
        const expectedProxy = acc.proxyUrl ? (parseProxyLine(acc.proxyUrl)?.url ?? acc.proxyUrl) : null;
        if (rt.proxyUrl !== expectedProxy) {
            try {
                rt.community = this.createCommunityForProxy(expectedProxy);
                rt.proxyUrl = expectedProxy;
                rt.hasWebSession = false;
            }
            catch (err) {
                return {
                    ok: false,
                    error: err instanceof Error ? err.message : String(err),
                };
            }
        }
        if (!forceRefresh && rt.isLoggedOn && rt.hasWebSession) {
            return { ok: true };
        }
        if (!forceRefresh && rt.webSessionInFlight) {
            return rt.webSessionInFlight;
        }
        const activeRt = rt;
        const removeListener = (event, listener) => {
            if (typeof activeRt.client.removeListener === 'function') {
                activeRt.client.removeListener(event, listener);
            }
            else if (typeof activeRt.client.off === 'function') {
                activeRt.client.off(event, listener);
            }
        };
        const run = (async () => {
            // 1) If account is currently reconnecting / not yet loggedOn, wait for loggedOn (up to timeoutMs)
            if (!activeRt.isLoggedOn) {
                const loggedRes = await new Promise((resolve) => {
                    let settled = false;
                    const done = (res) => {
                        if (settled)
                            return;
                        settled = true;
                        clearTimeout(timer);
                        removeListener('loggedOn', onLoggedOn);
                        removeListener('error', onError);
                        resolve(res);
                    };
                    const onLoggedOn = () => {
                        activeRt.isLoggedOn = true;
                        activeRt.isConnecting = false;
                        done({ ok: true });
                    };
                    const onError = (err) => {
                        const msg = err instanceof Error ? err.message : String(err);
                        done({ ok: false, error: `Ошибка входа Steam: ${msg}` });
                    };
                    const timer = setTimeout(() => {
                        done({ ok: false, error: `Таймаут ожидания loggedOn (${Math.round(timeoutMs / 1000)}с)` });
                    }, timeoutMs);
                    activeRt.client.on('loggedOn', onLoggedOn);
                    activeRt.client.on('error', onError);
                    // Re-check immediately in case loggedOn fired before listener registration
                    if (activeRt.isLoggedOn) {
                        done({ ok: true });
                    }
                });
                if (!loggedRes.ok) {
                    return loggedRes;
                }
            }
            // If webSession already arrived right after loggedOn and we aren't forcing refresh
            if (!forceRefresh && activeRt.hasWebSession) {
                return { ok: true };
            }
            if (forceRefresh) {
                activeRt.hasWebSession = false;
            }
            // 2) Wait for webSession(sessionID, cookies) and trigger client.webLogOn()
            return new Promise((resolve) => {
                let settled = false;
                const done = (res) => {
                    if (settled)
                        return;
                    settled = true;
                    clearTimeout(timer);
                    removeListener('webSession', onWebSession);
                    removeListener('error', onError);
                    resolve(res);
                };
                const onWebSession = (sessionID, cookies) => {
                    if (Array.isArray(cookies)) {
                        const rawCookies = cookies;
                        activeRt.community.setCookies(rawCookies);
                        activeRt.webCookies = [...rawCookies];
                        activeRt.webSessionId = extractSessionIdFromCookies(activeRt.webCookies, sessionID);
                        activeRt.hasWebSession = true;
                        const latest = this.db.getSteamAccountById(accountId);
                        if (latest)
                            this.broadcastAccountUpdate(latest);
                        done({ ok: true });
                    }
                    else {
                        done({ ok: false, error: 'Steam вернул некорректные webSession cookies' });
                    }
                };
                const onError = (err) => {
                    const msg = err instanceof Error ? err.message : String(err);
                    done({ ok: false, error: `Ошибка webSession Steam: ${msg}` });
                };
                const timer = setTimeout(() => {
                    done({ ok: false, error: `Таймаут обновления webSession (${Math.round(timeoutMs / 1000)}с)` });
                }, timeoutMs);
                activeRt.client.on('webSession', onWebSession);
                activeRt.client.on('error', onError);
                if (typeof activeRt.client.webLogOn === 'function') {
                    try {
                        activeRt.client.webLogOn();
                    }
                    catch (err) {
                        const msg = err instanceof Error ? err.message : String(err);
                        done({ ok: false, error: `webLogOn ошибка: ${msg}` });
                    }
                }
                else if (activeRt.hasWebSession) {
                    done({ ok: true });
                }
            });
        })();
        activeRt.webSessionInFlight = run;
        try {
            return await run;
        }
        finally {
            if (activeRt.webSessionInFlight === run) {
                activeRt.webSessionInFlight = null;
            }
        }
    }
    // ---- Assign Missing / Dead Proxies Across Accounts ----
    async assignMissingProxies() {
        const poolUrls = this.proxyPool.getProxyUrls();
        const poolSet = new Set(poolUrls);
        const botLoad = this.getBotLoadByProxy();
        const now = Date.now();
        let assigned = 0;
        let failed = 0;
        for (const acc of this.db.listSteamAccounts()) {
            const normalized = acc.proxyUrl ? (parseProxyLine(acc.proxyUrl)?.url ?? acc.proxyUrl) : null;
            const health = normalized ? this.proxyPool.proxyHealthMap.get(normalized) : null;
            const isBroken = !normalized ||
                !poolSet.has(normalized) ||
                (health && (health.status === 'dead' || health.deadUntil > now || health.cooldownUntil > now));
            if (!isBroken)
                continue;
            const picked = await this.proxyPool.pickWorkingProxy(poolUrls, {
                excludeUrls: normalized ? [normalized] : [],
                botLoadByProxy: botLoad,
            });
            if (!picked) {
                failed++;
                continue;
            }
            if (normalized && botLoad.has(normalized)) {
                botLoad.set(normalized, Math.max(0, (botLoad.get(normalized) ?? 1) - 1));
            }
            botLoad.set(picked, (botLoad.get(picked) ?? 0) + 1);
            const updated = this.db.updateSteamAccount(acc.id, { proxyUrl: picked });
            if (updated) {
                assigned++;
                this.broadcastAccountUpdate(updated);
                if (updated.enabled && (updated.status === 'error' || updated.status === 'offline')) {
                    void this.connectAccount(updated.id);
                }
            }
        }
        this.eventBus.broadcast('proxy_pool', this.getProxyPoolSnapshot());
        this.eventBus.log(assigned > 0 ? 'success' : 'info', 'proxy', `Раздача прокси на аккаунты: назначено ${assigned}, не удалось ${failed}`);
        return {
            assigned,
            failed,
            accounts: this.listAccountsPublic(),
        };
    }
    // ---- Stealth Privacy Preset + Steam Invisible Status ----
    async applyStealthPrivacy(accountIdOrRow, testOverrides) {
        const accountId = typeof accountIdOrRow === 'number' ? accountIdOrRow : accountIdOrRow.id;
        const acc = typeof accountIdOrRow === 'number'
            ? this.db.getSteamAccountById(accountId)
            : accountIdOrRow;
        if (!acc)
            return { ok: false, error: 'Аккаунт не найден' };
        const useSyntheticOverrides = Boolean(testOverrides?.client || testOverrides?.community);
        // Default 1.5-2.5s gap between accounts on the same IP (undici avoids WAF false 429s)
        const minGapMs = testOverrides?.perIpDelayMs ?? 1_500;
        const jitterMs = testOverrides?.perIpJitterMs ?? 1_000;
        // Default 30s IP-wide cooldown after a real HTTP 429
        const cooldown429Ms = testOverrides?.retry429DelayMs ?? 30_000;
        const resolveHandles = () => {
            const freshAcc = this.db.getSteamAccountById(accountId) ?? acc;
            const rt = this.sessions.get(accountId);
            return {
                freshAcc,
                rt,
                client: testOverrides?.client ?? rt?.client,
                community: testOverrides?.community ?? rt?.community,
                ipKey: normalizeIpKey(freshAcc.proxyUrl),
            };
        };
        // 1) Set Steam presence to Invisible (7) IMMEDIATELY over CM connection (never causes HTTP 429)
        const preHandles = resolveHandles();
        if (preHandles.client) {
            try {
                preHandles.client.setPersona(STEAM_INVISIBLE_STATE);
            }
            catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                return { ok: false, error: `Не удалось выставить статус Невидимка: ${msg}` };
            }
        }
        // 2) Only request webSession if cookies are NOT already ready (avoid redundant webLogOn() calls)
        if (!useSyntheticOverrides) {
            const rt = this.sessions.get(accountId);
            const expectedProxy = acc.proxyUrl ? (parseProxyLine(acc.proxyUrl)?.url ?? acc.proxyUrl) : null;
            const needsSession = !rt || !rt.isLoggedOn || !rt.hasWebSession || rt.proxyUrl !== expectedProxy;
            if (needsSession) {
                const sess = await this.ensureWebSession(accountId);
                if (!sess.ok) {
                    const msg = sess.error || 'Нет активной webSession Steam (подключите аккаунт)';
                    this.eventBus.log('error', 'accounts', `Ошибка приватности (${acc.login}): ${msg}`);
                    return { ok: false, error: msg };
                }
                // Re-assert Invisible over CM in case ensureWebSession reconnected the client
                const postClient = this.sessions.get(accountId)?.client;
                if (postClient) {
                    try {
                        postClient.setPersona(STEAM_INVISIBLE_STATE);
                    }
                    catch {
                        // Best-effort
                    }
                }
            }
        }
        const initial = resolveHandles();
        if (!initial.client || (!initial.community && !(initial.rt?.webCookies?.length))) {
            return { ok: false, error: 'Нет активной webSession Steam (подключите аккаунт)' };
        }
        const executeProfileSettings = (gapOverride) => {
            const h = resolveHandles();
            const useLegacy = Boolean(testOverrides?.community) || Boolean(h.rt?.useLegacyCommunityPrivacy);
            if (useLegacy) {
                if (!h.community) {
                    return Promise.resolve({ ok: false, error: 'Нет активной webSession Steam' });
                }
                return this.enqueueWebRequestByIp(h.ipKey, () => new Promise((resolve) => {
                    h.community.profileSettings({ ...STEALTH_PRIVACY_SETTINGS }, (err) => {
                        if (err)
                            resolve({ ok: false, error: err.message });
                        else
                            resolve({ ok: true });
                    });
                }), gapOverride ?? { minGapMs, jitterMs });
            }
            // Direct undici multipart POST to /profiles/{steamId64}/ajaxsetprivacy/ with Chrome 131 + Sec-Fetch-* headers
            const steamId64 = h.freshAcc.steamId64 || h.rt?.client.steamID?.getSteamID64() || '';
            if (!steamId64) {
                return Promise.resolve({ ok: false, error: 'Не определён SteamID64 аккаунта' });
            }
            const webCookies = h.rt?.webCookies ?? [];
            const sessionId = h.rt?.webSessionId || extractSessionIdFromCookies(webCookies);
            if (!sessionId || webCookies.length === 0) {
                return Promise.resolve({ ok: false, error: 'Not Logged In' });
            }
            return this.enqueueWebRequestByIp(h.ipKey, () => this.sendDirectAjaxSetPrivacy({
                steamId64,
                sessionId,
                cookies: webCookies,
                proxyUrl: h.freshAcc.proxyUrl,
                baseUrl: testOverrides?.privacyBaseUrl,
            }), gapOverride ?? { minGapMs, jitterMs });
        };
        // 3) Apply profile privacy via per-IP queue with smart recovery for Not Logged In, 429 (70s IP pause + up to 2 retries), and 502 proxy failures
        const MAX_429_RETRIES = 2;
        let retries429 = 0;
        let retriedNotLoggedIn = false;
        let retriedProxy502 = false;
        let firstAttempt = true;
        let result = { ok: false, error: 'Unknown error' };
        while (!this.stopped) {
            result = await executeProfileSettings(firstAttempt ? undefined : { minGapMs: 0, jitterMs: 0 });
            firstAttempt = false;
            if (result.ok)
                break;
            const freshAcc = this.db.getSteamAccountById(accountId) ?? acc;
            // Case A: Not Logged In / session expired -> force-refresh webSession & retry once
            if (!useSyntheticOverrides && !retriedNotLoggedIn && isNotLoggedInError(result.error)) {
                retriedNotLoggedIn = true;
                this.eventBus.log('warn', 'accounts', `Сессия Steam не авторизована для ${freshAcc.login} (${result.error}) — обновляем webSession и повторяем...`);
                const refreshed = await this.ensureWebSession(accountId, { forceRefresh: true });
                if (refreshed.ok) {
                    continue;
                }
                result = { ok: false, error: refreshed.error || result.error };
                break;
            }
            // Case B: HTTP 429 -> rotate proxy first if account has proxy & alive replacement exists;
            // otherwise pause the ENTIRE IP queue for 70s and retry the same account (up to 2 retries)
            if (isRateLimit429Error(result.error) && retries429 < MAX_429_RETRIES) {
                retries429++;
                const settings = this.db.getSettings();
                let rotated = false;
                if (!useSyntheticOverrides &&
                    freshAcc.proxyUrl &&
                    settings.autoRotateProxyOnLimit &&
                    this.proxyPool.size() > 0) {
                    const rot = await this.rotateAccountProxy(accountId, 'rate_limit', { reconnect: true });
                    if (rot.rotated) {
                        rotated = true;
                        const postRotSess = await this.ensureWebSession(accountId, { timeoutMs: 15_000 });
                        if (postRotSess.ok) {
                            continue;
                        }
                        result = { ok: false, error: postRotSess.error || result.error };
                        break;
                    }
                }
                if (!rotated) {
                    const pKey = normalizeIpKey(freshAcc.proxyUrl);
                    const until = Date.now() + cooldown429Ms;
                    this.ipCooldownUntil.set(pKey, Math.max(this.ipCooldownUntil.get(pKey) ?? 0, until));
                    const secLabel = Math.max(1, Math.round(cooldown429Ms / 1000));
                    const pauseMsg = `IP на паузе ${secLabel}с после HTTP 429, продолжаю с ${freshAcc.login} (повтор ${retries429}/${MAX_429_RETRIES})`;
                    this.eventBus.log('warn', 'accounts', pauseMsg);
                    if (this.privacyJob.running) {
                        this.privacyJob.statusMessage = pauseMsg;
                        this.broadcastPrivacyProgress();
                    }
                    await sleepMs(Math.max(0, until - Date.now()));
                    if (this.stopped)
                        break;
                    continue;
                }
            }
            // Case C: Proxy 502 / tunneling socket / ECONNRESET -> mark proxy dead, try auto-rotate, or return clear message
            if (freshAcc.proxyUrl && isProxyTunnel502Error(result.error)) {
                this.proxyPool.markProxyDead(freshAcc.proxyUrl, result.error ?? '502 proxy error');
                this.eventBus.broadcast('proxy_pool', this.getProxyPoolSnapshot());
                if (!useSyntheticOverrides &&
                    !retriedProxy502 &&
                    this.db.getSettings().autoRotateProxyOnLimit &&
                    this.proxyPool.size() > 0) {
                    retriedProxy502 = true;
                    const rot = await this.rotateAccountProxy(accountId, 'proxy_error', { reconnect: true });
                    if (rot.rotated) {
                        const postRotSess = await this.ensureWebSession(accountId, { timeoutMs: 15_000 });
                        if (postRotSess.ok) {
                            continue;
                        }
                        result = { ok: false, error: postRotSess.error || result.error };
                        break;
                    }
                }
                result = {
                    ok: false,
                    error: 'Ошибка прокси (502) — уберите или замените прокси',
                };
                break;
            }
            break;
        }
        if (!result.ok) {
            const errMsg = result.error ?? 'Unknown error';
            const failedRow = this.db.updateSteamAccount(accountId, {
                inventoryPrivacyStatus: 'error',
                inventoryPrivacyError: errMsg,
            });
            if (failedRow) {
                this.broadcastAccountUpdate(failedRow);
            }
            this.eventBus.log('error', 'accounts', `Ошибка приватности (${acc.login}): ${errMsg}`);
            return { ok: false, error: errMsg };
        }
        const appliedRow = this.db.updateSteamAccount(accountId, {
            privacyAppliedAt: Date.now(),
            inventoryPrivacyStatus: 'hidden',
            inventoryPrivacyError: null,
        });
        if (appliedRow) {
            this.broadcastAccountUpdate(appliedRow);
        }
        this.eventBus.log('success', 'accounts', `Приватность и Невидимка применены для ${acc.login} (профиль открыт; инвентарь/друзья/игры/активность/комментарии скрыты)`);
        return {
            ok: true,
            personaState: STEAM_INVISIBLE_STATE,
            appliedSettings: STEALTH_PRIVACY_SETTINGS,
        };
    }
    /**
     * Automatically enforces unified hidden-inventory privacy on newly added/imported Steam accounts
     * with retry backoff on transient errors (429 / 5xx / timeout / Not Logged In / ECONNRESET).
     */
    async enforceAccountInventoryPrivacy(accountId, opts = {}) {
        if (this.autoPrivacyInFlight.has(accountId)) {
            return { ok: false, attempts: 0, error: 'Уже выполняется' };
        }
        this.autoPrivacyInFlight.add(accountId);
        const maxRetries = Math.max(1, opts.maxRetries ?? 3);
        const baseDelayMs = Math.max(0, opts.retryDelayMs ?? 2000);
        let lastError = 'Unknown error';
        try {
            for (let attempt = 1; attempt <= maxRetries; attempt++) {
                const res = await this.applyStealthPrivacy(accountId, opts.testOverrides);
                if (res.ok) {
                    return { ok: true, attempts: attempt };
                }
                lastError = res.error ?? 'Unknown error';
                const isTransient = /(429|5\d\d|ETIMEDOUT|ECONNRESET|Not Logged In|timeout|таймаут)/i.test(lastError);
                if (!isTransient || attempt >= maxRetries || this.stopped) {
                    break;
                }
                await sleepMs(baseDelayMs * attempt);
            }
            const failedRow = this.db.updateSteamAccount(accountId, {
                inventoryPrivacyStatus: 'error',
                inventoryPrivacyError: lastError,
            });
            if (failedRow)
                this.broadcastAccountUpdate(failedRow);
            return { ok: false, attempts: maxRetries, error: lastError };
        }
        finally {
            this.autoPrivacyInFlight.delete(accountId);
        }
    }
    async applyPrivacySettings(accountId) {
        return this.applyStealthPrivacy(accountId);
    }
    /**
     * Starts batch stealth privacy non-blockingly and streams live progress via SSE `privacy_progress`
     * and `GET /api/accounts/privacy/status`.
     */
    startStealthPrivacyAllJob(opts = {}) {
        if (this.privacyJob.running) {
            return this.getPrivacyJobStatus();
        }
        const force = Boolean(opts.force);
        const accounts = this.db.listSteamAccounts();
        let alreadyDone = 0;
        let skippedOffline = 0;
        let eligibleCount = 0;
        for (const acc of accounts) {
            if (!force && acc.privacyAppliedAt > 0 && acc.inventoryPrivacyStatus === 'hidden') {
                alreadyDone++;
                continue;
            }
            const rt = this.sessions.get(acc.id);
            const isReachable = acc.enabled && Boolean(rt) && (acc.status === 'online' || acc.status === 'connecting');
            if (!isReachable)
                skippedOffline++;
            else
                eligibleCount++;
        }
        this.privacyJob = {
            running: eligibleCount > 0,
            total: accounts.length,
            processed: 0,
            updated: 0,
            alreadyDone,
            skippedOffline,
            failed: 0,
            startedAt: Date.now(),
            finishedAt: eligibleCount > 0 ? null : Date.now(),
            currentLogin: null,
            waitingRetrySec: 0,
            statusMessage: eligibleCount > 0
                ? `Запуск настройки приватности для ${eligibleCount} аккаунтов...`
                : alreadyDone > 0
                    ? `Все онлайн-аккаунты уже настроены (${alreadyDone})`
                    : 'Нет онлайн-аккаунтов для настройки приватности',
            force,
            errors: [],
        };
        this.broadcastPrivacyProgress();
        if (eligibleCount > 0) {
            void this.applyStealthPrivacyAll(opts).catch((err) => {
                this.eventBus.log('error', 'accounts', `Сбой фоновой настройки приватности: ${err instanceof Error ? err.message : String(err)}`);
            });
        }
        else {
            this.eventBus.log('info', 'accounts', this.privacyJob.statusMessage);
        }
        return this.getPrivacyJobStatus();
    }
    async applyStealthPrivacyAll(opts = {}) {
        const force = Boolean(opts.force);
        const accounts = this.db.listSteamAccounts();
        const report = {
            total: accounts.length,
            processed: 0,
            updated: 0,
            alreadyDone: 0,
            skippedOffline: 0,
            failed: 0,
            errors: [],
        };
        const onlineEligible = [];
        for (const acc of accounts) {
            if (!force && acc.privacyAppliedAt > 0 && acc.inventoryPrivacyStatus === 'hidden') {
                report.alreadyDone++;
                continue;
            }
            const rt = this.sessions.get(acc.id);
            const isReachable = acc.enabled && Boolean(rt) && (acc.status === 'online' || acc.status === 'connecting');
            if (!isReachable) {
                report.skippedOffline++;
            }
            else {
                onlineEligible.push(acc);
            }
        }
        this.privacyJob = {
            running: onlineEligible.length > 0,
            total: report.total,
            processed: 0,
            updated: 0,
            alreadyDone: report.alreadyDone,
            skippedOffline: report.skippedOffline,
            failed: 0,
            startedAt: Date.now(),
            finishedAt: onlineEligible.length > 0 ? null : Date.now(),
            currentLogin: onlineEligible[0]?.login ?? null,
            waitingRetrySec: 0,
            statusMessage: onlineEligible.length > 0
                ? `Настройка приватности: 0 / ${onlineEligible.length}`
                : report.alreadyDone > 0
                    ? `Уже настроено: ${report.alreadyDone}, оффлайн: ${report.skippedOffline}`
                    : `Нет онлайн-аккаунтов (оффлайн: ${report.skippedOffline}/${report.total})`,
            force,
            errors: [],
        };
        this.broadcastPrivacyProgress();
        if (onlineEligible.length === 0) {
            this.eventBus.log('info', 'accounts', `Массовая приватность: к обработке 0 (уже готово: ${report.alreadyDone}, оффлайн: ${report.skippedOffline})`);
            return report;
        }
        // Immediately set Invisible over CM for all eligible accounts (zero HTTP 429 impact)
        for (const acc of onlineEligible) {
            const rt = this.sessions.get(acc.id);
            if (rt?.client) {
                try {
                    rt.client.setPersona(STEAM_INVISIBLE_STATE);
                }
                catch {
                    // Best-effort
                }
            }
        }
        // Group accounts by IP key ("__DIRECT__" or normalized proxyUrl):
        // different proxies run up to 2-3 in parallel; same-IP accounts run STRICTLY sequentially with 1.5-2.5s pause.
        const groupsByIp = new Map();
        for (const acc of onlineEligible) {
            const key = normalizeIpKey(acc.proxyUrl);
            const list = groupsByIp.get(key) ?? [];
            list.push(acc);
            groupsByIp.set(key, list);
        }
        const ipGroups = Array.from(groupsByIp.values());
        const perIpDelayMs = opts.perIpDelayMs ?? opts.delayMs ?? 1_500;
        const perIpJitterMs = opts.perIpJitterMs ?? (opts.perIpDelayMs !== undefined ? 0 : 1_000);
        this.eventBus.log('info', 'accounts', `Запуск массовой настройки приватности и «Невидимки» для ${onlineEligible.length} аккаунтов (${ipGroups.length} IP-групп, уже готово: ${report.alreadyDone})...`);
        // Live countdown ticker for SSE clients while an IP is paused after 429
        if (this.privacyProgressTicker) {
            clearInterval(this.privacyProgressTicker);
        }
        this.privacyProgressTicker = setInterval(() => {
            if (!this.privacyJob.running)
                return;
            const snap = this.getPrivacyJobStatus();
            if (snap.waitingRetrySec > 0) {
                this.eventBus.broadcast('privacy_progress', snap);
            }
        }, 1000);
        const ipConcurrency = Math.min(3, Math.max(1, opts.concurrency ?? 2));
        let groupIdx = 0;
        try {
            const runIpGroupWorker = async () => {
                while (groupIdx < ipGroups.length && !this.stopped) {
                    const group = ipGroups[groupIdx++];
                    // Strictly sequential inside each IP group
                    for (const cur of group) {
                        if (this.stopped)
                            break;
                        this.privacyJob.currentLogin = cur.login;
                        this.privacyJob.statusMessage = `Обработка ${cur.login} (${report.processed + 1}/${onlineEligible.length})`;
                        this.broadcastPrivacyProgress();
                        const res = await this.applyStealthPrivacy(cur, {
                            perIpDelayMs,
                            perIpJitterMs,
                            retry429DelayMs: opts.retry429DelayMs,
                        });
                        report.processed++;
                        this.privacyJob.processed = report.processed;
                        if (res.ok) {
                            report.updated++;
                            this.privacyJob.updated = report.updated;
                        }
                        else {
                            report.failed++;
                            const errEntry = {
                                botId: cur.id,
                                login: cur.login,
                                error: res.error ?? 'Unknown error',
                            };
                            report.errors.push(errEntry);
                            this.privacyJob.failed = report.failed;
                            this.privacyJob.errors = [...report.errors];
                        }
                        this.broadcastPrivacyProgress();
                    }
                }
            };
            await Promise.all(Array.from({ length: Math.min(ipConcurrency, ipGroups.length) }, () => runIpGroupWorker()));
        }
        finally {
            if (this.privacyProgressTicker) {
                clearInterval(this.privacyProgressTicker);
                this.privacyProgressTicker = null;
            }
            this.privacyJob.running = false;
            this.privacyJob.finishedAt = Date.now();
            this.privacyJob.currentLogin = null;
            this.privacyJob.waitingRetrySec = 0;
            this.privacyJob.statusMessage = `Завершено: обновлено ${report.updated}, уже готово ${report.alreadyDone}, ошибок ${report.failed}`;
            this.broadcastPrivacyProgress();
        }
        this.eventBus.log(report.failed === 0 ? 'success' : 'warn', 'accounts', `Массовая приватность и «Невидимка» завершена: обновлено ${report.updated}/${onlineEligible.length} (уже готово: ${report.alreadyDone}, оффлайн: ${report.skippedOffline}, ошибок: ${report.failed})`);
        return report;
    }
    async uploadAccountAvatar(accountId, image) {
        const acc = this.db.getSteamAccountById(accountId);
        const settings = this.db.getSettings();
        if (!acc)
            return { ok: false, error: 'Аккаунт не найден' };
        // HARD GUARD: never modify avatar while hold.status === "accepted"
        if (isAccountHoldAccepted(acc)) {
            return {
                ok: false,
                lockedByAcceptedChat: true,
                error: 'Аватар заблокирован: аккаунт заморожен за активным чатом (accepted)',
            };
        }
        if (!settings.ignoreAvatarCooldown && acc.avatarCooldownUntil > Date.now()) {
            return { ok: false, error: 'Аватар на кулдауне' };
        }
        const sess = await this.ensureWebSession(accountId);
        if (!sess.ok) {
            return { ok: false, error: sess.error || 'Нет активной webSession Steam' };
        }
        const attemptUpload = () => {
            const freshAcc = this.db.getSteamAccountById(accountId) ?? acc;
            const rt = this.sessions.get(accountId);
            if (!rt)
                return Promise.resolve({ ok: false, error: 'Нет активной сессии Steam' });
            const ipKey = normalizeIpKey(freshAcc.proxyUrl);
            return this.enqueueWebRequestByIp(ipKey, () => new Promise((resolve) => {
                rt.community.uploadAvatar(image, null, (err) => {
                    if (err)
                        resolve({ ok: false, error: err.message });
                    else
                        resolve({ ok: true });
                });
            }), { minGapMs: 1200, jitterMs: 500 });
        };
        let res = await attemptUpload();
        if (!res.ok && isNotLoggedInError(res.error)) {
            const refreshed = await this.ensureWebSession(accountId, { forceRefresh: true });
            if (refreshed.ok) {
                res = await attemptUpload();
            }
        }
        if (!res.ok && isRateLimit429Error(res.error)) {
            this.db.updateSteamAccount(accountId, {
                avatarCooldownUntil: Date.now() + 30 * 60 * 1000,
            });
            void this.rotateAccountProxy(accountId, 'avatar_429', { reconnect: false });
        }
        return res;
    }
    // ---- Sync Profile from Match Preset (Strict Verification + Avatar Upload + Accepted Lock) ----
    async syncProfileFromMatchPreset(accountId, targetName, targetAvatarUrl, opts) {
        const cleanName = targetName.trim().slice(0, 32);
        const acc = this.db.getSteamAccountById(accountId);
        if (!acc) {
            return { ok: false, verifyFailed: true, error: 'Аккаунт не найден' };
        }
        // HARD GUARD: forbid nickname/avatar changes when hold.status === "accepted"
        if (isAccountHoldAccepted(acc)) {
            this.eventBus.log('warn', 'accounts', `Блокировка изменения профиля (${acc.login}): аккаунт заморожен в статусе accepted`);
            return {
                ok: false,
                lockedByAcceptedChat: true,
                error: 'Профиль заблокирован: аккаунт закреплён за принявшим игроком (accepted)',
            };
        }
        const rt = this.sessions.get(accountId);
        if (!rt) {
            return { ok: false, verifyFailed: true, error: 'Аккаунт не подключён' };
        }
        if (!cleanName) {
            return { ok: false, verifyFailed: true, error: 'Пустое имя для пресета профиля' };
        }
        // Ensure SteamCommunity webSession is fresh before profile edit & avatar upload
        await this.ensureWebSession(accountId).catch(() => ({ ok: false }));
        const ipKey = normalizeIpKey(acc.proxyUrl);
        // 1) Update persona name via steam-user (keeping Invisible status) AND steamcommunity.editProfile, with strict confirmation
        let personaConfirmed = false;
        let nameError;
        const personaConfirmPromise = new Promise((resolve) => {
            let done = false;
            const finish = (ok) => {
                if (done)
                    return;
                done = true;
                clearTimeout(timer);
                if (typeof rt.client.removeListener === 'function') {
                    rt.client.removeListener('accountInfo', onInfo);
                }
                else if (typeof rt.client.off === 'function') {
                    rt.client.off('accountInfo', onInfo);
                }
                resolve(ok);
            };
            const onInfo = (name) => {
                if (typeof name === 'string' && name.trim().toLowerCase() === cleanName.toLowerCase()) {
                    finish(true);
                }
            };
            const timer = setTimeout(() => finish(false), 4500);
            rt.client.on('accountInfo', onInfo);
        });
        try {
            rt.client.setPersona(STEAM_INVISIBLE_STATE, cleanName);
        }
        catch (err) {
            nameError = err instanceof Error ? err.message : String(err);
        }
        // If webSession is active, edit profile name via steamcommunity (serialized per IP) & clear name history
        if (rt.hasWebSession) {
            const attemptEditProfile = () => this.enqueueWebRequestByIp(ipKey, () => new Promise((resolve) => {
                rt.community.editProfile({ name: cleanName }, (err) => {
                    if (err)
                        resolve({ ok: false, error: err.message });
                    else
                        resolve({ ok: true });
                });
            }), { minGapMs: 1200, jitterMs: 500 });
            let editRes = await attemptEditProfile();
            if (!editRes.ok && isNotLoggedInError(editRes.error)) {
                const refreshed = await this.ensureWebSession(accountId, { forceRefresh: true });
                if (refreshed.ok) {
                    editRes = await attemptEditProfile();
                }
            }
            if (editRes.ok) {
                personaConfirmed = true;
                // Clear previous persona name history (best-effort)
                if (typeof rt.community.clearPersonaNameHistory === 'function') {
                    await this.enqueueWebRequestByIp(ipKey, () => new Promise((resolve) => {
                        rt.community.clearPersonaNameHistory(() => resolve());
                    }), { minGapMs: 0, jitterMs: 0 });
                }
            }
            else if (editRes.error) {
                nameError = editRes.error;
            }
        }
        if (!personaConfirmed) {
            personaConfirmed = await personaConfirmPromise;
        }
        // Strict verification: NEVER force personaConfirmed = true
        if (!personaConfirmed) {
            return {
                ok: false,
                verifyFailed: true,
                error: nameError || 'Steam не подтвердил смену ника',
            };
        }
        const updatedNameRow = this.db.updateSteamAccount(accountId, { displayName: cleanName });
        if (updatedNameRow)
            this.broadcastAccountUpdate(updatedNameRow);
        // 2) Upload avatar if targetAvatarUrl is supplied
        let avatarApplied = false;
        if (targetAvatarUrl && targetAvatarUrl.trim()) {
            const settings = this.db.getSettings();
            const freshAcc = this.db.getSteamAccountById(accountId) ?? acc;
            if (freshAcc.avatarCooldownUntil > Date.now()) {
                if (settings.ignoreAvatarCooldown) {
                    // User opted to bypass avatar cooldown: skip avatar upload and allow invite to proceed
                    avatarApplied = false;
                }
                else if (opts.requireAvatar) {
                    return {
                        ok: false,
                        avatarFailed: true,
                        avatarRateLimited: true,
                        appliedName: cleanName,
                        avatarApplied: false,
                        error: 'Аватар на кулдауне',
                    };
                }
            }
            else {
                if (!rt.hasWebSession) {
                    await this.ensureWebSession(accountId).catch(() => ({ ok: false }));
                }
                if (!rt.hasWebSession) {
                    if (opts.requireAvatar) {
                        return {
                            ok: false,
                            avatarFailed: true,
                            appliedName: cleanName,
                            avatarApplied: false,
                            error: 'Нет webSession для загрузки аватара',
                        };
                    }
                }
                else {
                    const attemptAvatar = () => {
                        const latestAcc = this.db.getSteamAccountById(accountId) ?? freshAcc;
                        const latestRt = this.sessions.get(accountId) ?? rt;
                        const curIpKey = normalizeIpKey(latestAcc.proxyUrl);
                        const hasCookies = latestRt.webCookies.length > 0 && Boolean(latestRt.webSessionId);
                        const steamId64 = latestAcc.steamId64 || latestRt.client.steamID?.getSteamID64() || '';
                        if (hasCookies && steamId64 && !latestRt.useLegacyCommunityPrivacy) {
                            return this.enqueueWebRequestByIp(curIpKey, () => this.sendDirectUploadAvatar({
                                steamId64,
                                sessionId: latestRt.webSessionId,
                                cookies: latestRt.webCookies,
                                avatarUrl: targetAvatarUrl.trim(),
                                proxyUrl: latestAcc.proxyUrl,
                            }), { minGapMs: 1200, jitterMs: 600 });
                        }
                        return this.enqueueWebRequestByIp(curIpKey, () => new Promise((resolve) => {
                            latestRt.community.uploadAvatar(targetAvatarUrl.trim(), null, (err) => {
                                if (err) {
                                    resolve({
                                        ok: false,
                                        rateLimited: isRateLimit429Error(err),
                                        notLoggedIn: isNotLoggedInError(err),
                                        error: err.message,
                                    });
                                }
                                else {
                                    resolve({ ok: true });
                                }
                            });
                        }), { minGapMs: 1200, jitterMs: 600 });
                    };
                    let uploadRes = await attemptAvatar();
                    if (!uploadRes.ok && (uploadRes.notLoggedIn || isNotLoggedInError(uploadRes.error))) {
                        const refreshed = await this.ensureWebSession(accountId, { forceRefresh: true });
                        if (refreshed.ok) {
                            uploadRes = await attemptAvatar();
                        }
                    }
                    if (uploadRes.ok) {
                        avatarApplied = true;
                    }
                    else {
                        if (uploadRes.rateLimited || isRateLimit429Error(uploadRes.error)) {
                            const cdRow = this.db.updateSteamAccount(accountId, {
                                avatarCooldownUntil: Date.now() + AVATAR_COOLDOWN_MS,
                            });
                            if (cdRow)
                                this.broadcastAccountUpdate(cdRow);
                            if (freshAcc.proxyUrl) {
                                await this.rotateAccountProxy(accountId, 'avatar_429', { reconnect: false });
                            }
                            if (opts.requireAvatar) {
                                return {
                                    ok: false,
                                    avatarFailed: true,
                                    avatarRateLimited: true,
                                    appliedName: cleanName,
                                    avatarApplied: false,
                                    error: uploadRes.error || 'HTTP 429 при загрузке аватара (КД 15 мин)',
                                };
                            }
                            return {
                                ok: true,
                                avatarFailed: true,
                                avatarRateLimited: true,
                                appliedName: cleanName,
                                avatarApplied: false,
                                error: uploadRes.error,
                            };
                        }
                        if (opts.requireAvatar) {
                            return {
                                ok: false,
                                avatarFailed: true,
                                appliedName: cleanName,
                                avatarApplied: false,
                                error: uploadRes.error || 'Не удалось загрузить аватар',
                            };
                        }
                    }
                }
            }
        }
        return {
            ok: true,
            appliedName: cleanName,
            avatarApplied,
        };
    }
    // ---- Send Friend Invite with Hold Tracking & Exact EResult ----
    async sendFriendInvite(accountId, targetSteamId64, opts) {
        const acc = this.db.getSteamAccountById(accountId);
        if (!acc) {
            return { ok: false, erCode: 2, error: 'Аккаунт не найден' };
        }
        // HARD GUARD: forbid sending new friend invites while hold.status === "accepted"
        if (isAccountHoldAccepted(acc)) {
            return {
                ok: false,
                erCode: 2,
                lockedByAcceptedChat: true,
                error: 'Аккаунт заморожен за принявшим игроком (accepted) — сначала освободите его',
            };
        }
        const rt = this.sessions.get(accountId);
        if (!rt || typeof rt.client.addFriend !== 'function') {
            return { ok: false, erCode: 2, error: 'Аккаунт не подключён' };
        }
        try {
            await new Promise((resolve, reject) => {
                const ret = rt.client.addFriend(targetSteamId64, (err) => {
                    if (err)
                        reject(err);
                    else
                        resolve();
                });
                if (ret && typeof ret.then === 'function') {
                    // Callback handles resolution/rejection; avoid unhandled rejection
                    ret.catch(() => { });
                }
            });
            const now = Date.now();
            const cutoff48h = now - 48 * 60 * 60 * 1000;
            const freshAcc = this.db.getSteamAccountById(accountId) ?? acc;
            const nextSentTimestamps = [...freshAcc.sentTimestamps.filter((t) => t >= cutoff48h), now];
            const hold = {
                peerSteamId64: targetSteamId64,
                targetSteamId64,
                peerName: opts.targetName || targetSteamId64,
                peerAvatar: opts.targetAvatar || '',
                state: 'pending',
                status: 'pending',
                matchId: opts.matchContext?.matchId,
                cardSnapshot: opts.matchContext ?? undefined,
                matchContext: opts.matchContext ?? null,
                appliedProfile: opts.appliedProfile || freshAcc.displayName || freshAcc.login,
                createdAt: now,
                expiresAt: now + Math.max(60_000, opts.holdMs),
            };
            const updated = this.db.updateSteamAccount(accountId, {
                sentTimestamps: nextSentTimestamps,
                hold,
                stats: {
                    ...freshAcc.stats,
                    friendRequestsSent: (freshAcc.stats.friendRequestsSent ?? 0) + 1,
                    lastError: null,
                },
            });
            if (updated)
                this.broadcastAccountUpdate(updated);
            return { ok: true, erCode: 1 };
        }
        catch (err) {
            const e = err;
            let erCode = Number(e?.eresult ?? 0);
            const msg = e?.message || String(err);
            if (!erCode) {
                const m = msg.match(/\bEResult\s*[:#]?\s*(\d+)\b/i);
                if (m)
                    erCode = Number(m[1]);
                else if (/RateLimitExceeded/i.test(msg))
                    erCode = 84;
                else if (/AccessDenied/i.test(msg))
                    erCode = 15;
                else if (/Banned/i.test(msg))
                    erCode = 17;
                else if (/InsufficientPrivilege/i.test(msg))
                    erCode = 24;
                else if (/LimitExceeded/i.test(msg))
                    erCode = 25;
                else if (/Blocked/i.test(msg))
                    erCode = 40;
                else
                    erCode = 2;
            }
            const freshAcc = this.db.getSteamAccountById(accountId) ?? acc;
            const updated = this.db.updateSteamAccount(accountId, {
                stats: {
                    ...freshAcc.stats,
                    errorsCount: (freshAcc.stats.errorsCount ?? 0) + 1,
                    lastError: `addFriend EResult ${erCode}: ${msg}`,
                },
            });
            if (updated)
                this.broadcastAccountUpdate(updated);
            return { ok: false, erCode, error: msg };
        }
    }
    // ---- Steam Events: Friend Accepted & Incoming Chat Messages ----
    handleFriendAccepted(botId, peerSteamId64) {
        const acc = this.db.getSteamAccountById(botId);
        if (!acc)
            return null;
        let hold = acc.hold;
        let matchContext = null;
        let peerName = peerSteamId64;
        let peerAvatar = '';
        if (hold && (hold.peerSteamId64 === peerSteamId64 || hold.targetSteamId64 === peerSteamId64)) {
            hold = {
                ...hold,
                state: 'accepted',
                status: 'accepted',
                expiresAt: null,
            };
            peerName = hold.peerName || peerName;
            peerAvatar = hold.peerAvatar || peerAvatar;
            const ctxSrc = hold.matchContext ?? hold.cardSnapshot;
            if (ctxSrc) {
                matchContext = {
                    ...ctxSrc,
                    appliedProfile: hold.appliedProfile,
                    friendRelation: 'friend',
                };
            }
        }
        // Enrich context from latest feed card or radar_pool if missing
        if (!matchContext) {
            const feedCard = this.db.getLatestFeedCardForSteamId(peerSteamId64);
            if (feedCard) {
                matchContext = { ...feedCard };
                peerName = feedCard.personaName || peerName;
                peerAvatar = feedCard.avatarFull || peerAvatar;
            }
            else {
                const poolRow = this.db.getRadarPlayerBySteamId64(peerSteamId64);
                if (poolRow) {
                    peerName = poolRow.personaName || peerName;
                    peerAvatar = poolRow.avatarFull || peerAvatar;
                    matchContext = {
                        steamId64: poolRow.steamId64,
                        personaName: poolRow.personaName,
                        avatarFull: poolRow.avatarFull,
                        rankTier: poolRow.rankTier,
                        region: poolRow.region || 'Unknown',
                        cs2Usd: poolRow.cs2Usd,
                        dotaUsd: poolRow.dotaUsd,
                        rustUsd: poolRow.rustUsd,
                        totalUsd: poolRow.totalUsd,
                    };
                }
            }
        }
        const updatedAcc = this.db.updateSteamAccount(botId, {
            hold,
            stats: { ...acc.stats, friendsAccepted: (acc.stats.friendsAccepted ?? 0) + 1 },
        });
        if (updatedAcc)
            this.broadcastAccountUpdate(updatedAcc);
        const chat = this.db.upsertSteamChat({
            botId,
            peerSteamId64,
            peerName,
            peerAvatar,
            status: 'active',
            lastMessageAt: Date.now(),
            matchContext,
        });
        const mode = matchContext?.matchMode ?? 'Unranked';
        const source = matchContext?.source === 'online_radar' ? 'online_radar' : 'match_stream';
        this.db.recordAnalytics('friend_accepted', mode, source, 1);
        this.eventBus.broadcast('chat_updated', chat);
        this.eventBus.broadcast('friend_accepted', {
            botId,
            botLogin: acc.login,
            peerSteamId64,
            peerName,
            chatId: chat.id,
            timestamp: Date.now(),
        });
        this.eventBus.broadcast('dispatch_event', {
            id: crypto.randomUUID(),
            timestamp: Date.now(),
            targetSteamId64: peerSteamId64,
            targetName: peerName,
            botId,
            botLogin: acc.login,
            presetName: hold?.appliedProfile,
            presetMode: this.db.getSettings().profilePresetMode,
            status: 'accepted',
            message: `Игрок принял дружбу (${acc.login})`,
            matchId: matchContext?.matchId,
        });
        this.eventBus.broadcast('analytics', this.db.getAnalyticsSnapshot());
        this.eventBus.log('success', 'chat', `Принята заявка в друзья: ${peerName} (${peerSteamId64}) на аккаунте ${acc.login}`);
        return chat;
    }
    handleIncomingFriendMessage(botId, peerSteamId64, body) {
        const acc = this.db.getSteamAccountById(botId);
        if (!acc)
            return null;
        const now = Date.now();
        const feedCard = this.db.getLatestFeedCardForSteamId(peerSteamId64);
        const poolRow = !feedCard ? this.db.getRadarPlayerBySteamId64(peerSteamId64) : null;
        const matchContext = feedCard
            ? { ...feedCard }
            : poolRow
                ? {
                    steamId64: poolRow.steamId64,
                    personaName: poolRow.personaName,
                    avatarFull: poolRow.avatarFull,
                    rankTier: poolRow.rankTier,
                    cs2Usd: poolRow.cs2Usd,
                    dotaUsd: poolRow.dotaUsd,
                    rustUsd: poolRow.rustUsd,
                    totalUsd: poolRow.totalUsd,
                }
                : undefined;
        const chat = this.db.upsertSteamChat({
            botId,
            peerSteamId64,
            peerName: feedCard?.personaName || poolRow?.personaName || undefined,
            peerAvatar: feedCard?.avatarFull || poolRow?.avatarFull || undefined,
            status: 'active',
            unreadDelta: 1,
            lastMessageAt: now,
            matchContext,
        });
        const isFirstReplyInChat = !this.db.hasIncomingMessageInChat(chat.id);
        const message = this.db.insertSteamMessage({
            chatId: chat.id,
            botId,
            peerSteamId64,
            direction: 'in',
            body,
            createdAt: now,
        });
        if (isFirstReplyInChat) {
            const ctxMode = chat.matchContext?.matchMode ?? feedCard?.matchMode ?? 'Unranked';
            const ctxSource = (chat.matchContext?.source ?? feedCard?.source) === 'online_radar'
                ? 'online_radar'
                : 'match_stream';
            this.db.recordAnalytics('chat_replied', ctxMode, ctxSource, 1, now);
            this.eventBus.broadcast('analytics', this.db.getAnalyticsSnapshot());
        }
        const updatedAcc = this.db.updateSteamAccount(botId, {
            stats: { ...acc.stats, messagesReceived: (acc.stats.messagesReceived ?? 0) + 1 },
        });
        if (updatedAcc)
            this.broadcastAccountUpdate(updatedAcc);
        const refreshedChat = this.db.getSteamChatById(chat.id) ?? chat;
        this.eventBus.broadcast('chat_message', { chat: refreshedChat, message });
        this.eventBus.broadcast('chat_updated', refreshedChat);
        this.eventBus.log('info', 'chat', `Входящее ЛС от ${refreshedChat.peerName} (${acc.login}): ${body.slice(0, 80)}`);
        return { chat: refreshedChat, message };
    }
    handleFriendRemoved(botId, peerSteamId64) {
        const existing = this.db.listSteamChats().find((c) => c.botId === botId && c.peerSteamId64 === peerSteamId64);
        if (!existing)
            return null;
        const updated = this.db.upsertSteamChat({
            botId,
            peerSteamId64,
            status: 'unfriended',
            matchContext: {
                ...(existing.matchContext ?? {}),
                friendRelation: 'removed',
            },
        });
        this.eventBus.broadcast('chat_updated', updated);
        this.eventBus.log('warn', 'chat', `Игрок ${existing.peerName || peerSteamId64} удалил аккаунт #${botId} из друзей`);
        return updated;
    }
    // ---- Chat Actions ----
    async sendChatMessage(chatId, body) {
        const cleanBody = body.trim();
        if (!cleanBody)
            throw new Error('Сообщение не может быть пустым');
        const chat = this.db.getSteamChatById(chatId);
        if (!chat)
            throw new Error('Чат не найден');
        const accCheck = this.db.getSteamAccountById(chat.botId);
        const rt = this.sessions.get(chat.botId);
        if (!rt || !rt.isLoggedOn || (accCheck && accCheck.status !== 'online')) {
            throw new Error('Steam-аккаунт чата не подключён или оффлайн');
        }
        const markChatUnfriended = (status) => {
            const updated = this.db.upsertSteamChat({
                botId: chat.botId,
                peerSteamId64: chat.peerSteamId64,
                status,
                matchContext: {
                    ...(chat.matchContext ?? {}),
                    friendRelation: 'removed',
                },
            });
            this.eventBus.broadcast('chat_updated', updated);
        };
        const friendRel = SteamUser.EFriendRelationship?.Friend ?? 3;
        if (rt.client.myFriends && Object.keys(rt.client.myFriends).length > 0) {
            if (Number(rt.client.myFriends[chat.peerSteamId64]) !== friendRel) {
                markChatUnfriended('unfriended');
                throw new Error('Игрок удалил бота из друзей или ограничил сообщения (AccessDenied)');
            }
        }
        try {
            await new Promise((resolve, reject) => {
                if (rt.client.chat && typeof rt.client.chat.sendFriendMessage === 'function') {
                    rt.client.chat.sendFriendMessage(chat.peerSteamId64, cleanBody, (err) => {
                        if (err)
                            reject(err);
                        else
                            resolve();
                    });
                }
                else if (typeof rt.client.chatMessage === 'function') {
                    rt.client.chatMessage(chat.peerSteamId64, cleanBody);
                    resolve();
                }
                else {
                    reject(new Error('Метод отправки сообщений недоступен'));
                }
            });
        }
        catch (err) {
            const e = err;
            const eresult = Number(e?.eresult ?? 0);
            const rawMsg = e?.message || String(err);
            if (eresult === 15 || /AccessDenied/i.test(rawMsg)) {
                markChatUnfriended('access_denied');
                throw new Error('Игрок удалил бота из друзей или ограничил сообщения (AccessDenied)');
            }
            throw err;
        }
        const now = Date.now();
        const message = this.db.insertSteamMessage({
            chatId: chat.id,
            botId: chat.botId,
            peerSteamId64: chat.peerSteamId64,
            direction: 'out',
            body: cleanBody,
            createdAt: now,
        });
        const updatedChat = this.db.upsertSteamChat({
            botId: chat.botId,
            peerSteamId64: chat.peerSteamId64,
            lastMessageAt: now,
        });
        const acc = this.db.getSteamAccountById(chat.botId);
        if (acc) {
            const updatedAcc = this.db.updateSteamAccount(acc.id, {
                stats: { ...acc.stats, messagesSent: (acc.stats.messagesSent ?? 0) + 1 },
            });
            if (updatedAcc)
                this.broadcastAccountUpdate(updatedAcc);
        }
        this.eventBus.broadcast('chat_message', { chat: updatedChat, message });
        this.eventBus.broadcast('chat_updated', updatedChat);
        return { chat: updatedChat, message };
    }
    markChatRead(chatId) {
        const updated = this.db.markSteamChatRead(chatId);
        if (updated) {
            this.eventBus.broadcast('chat_updated', updated);
        }
        return updated;
    }
    updateChatNote(chatId, note) {
        const updated = this.db.updateSteamChatNote(chatId, note);
        if (updated) {
            this.eventBus.broadcast('chat_updated', updated);
        }
        return updated;
    }
    async addOrRemoveChatFriend(chatId, action) {
        const chat = this.db.getSteamChatById(chatId);
        if (!chat)
            throw new Error('Чат не найден');
        const rt = this.sessions.get(chat.botId);
        if (!rt)
            throw new Error('Steam-аккаунт чата не подключён');
        if (action === 'add') {
            if (typeof rt.client.addFriend !== 'function') {
                throw new Error('Метод addFriend недоступен');
            }
            await new Promise((resolve, reject) => {
                const ret = rt.client.addFriend(chat.peerSteamId64, (err) => {
                    if (err)
                        reject(err);
                    else
                        resolve();
                });
                if (ret && typeof ret.then === 'function') {
                    ret.catch(() => { });
                }
            });
        }
        else {
            if (typeof rt.client.removeFriend !== 'function') {
                throw new Error('Метод removeFriend недоступен');
            }
            rt.client.removeFriend(chat.peerSteamId64);
        }
        const nextContext = {
            ...(chat.matchContext ?? {}),
            friendRelation: action === 'add' ? 'pending' : 'removed',
            dossierUpdatedAt: Date.now(),
        };
        const updated = this.db.upsertSteamChat({
            botId: chat.botId,
            peerSteamId64: chat.peerSteamId64,
            matchContext: nextContext,
        });
        this.eventBus.broadcast('chat_updated', updated);
        return updated;
    }
    toggleChatTracked(chatId, tracked) {
        const chat = this.db.getSteamChatById(chatId);
        if (!chat)
            throw new Error('Чат не найден');
        const currentTracked = Boolean(chat.matchContext?.tracked);
        const nextTracked = tracked !== undefined ? Boolean(tracked) : !currentTracked;
        const ctx = {
            ...(chat.matchContext ?? {}),
            tracked: nextTracked,
            dossierUpdatedAt: Date.now(),
        };
        const existingPool = this.db.getRadarPlayerBySteamId64(chat.peerSteamId64);
        const accId = existingPool?.accountId ??
            ctx.accountId ??
            Number(BigInt(chat.peerSteamId64) - 76561197960265728n);
        if (accId > 0) {
            this.db.upsertRadarPlayer({
                accountId: accId,
                steamId64: chat.peerSteamId64,
                personaName: chat.peerName || existingPool?.personaName,
                avatarFull: chat.peerAvatar || existingPool?.avatarFull,
                rankTier: ctx.rankTier ?? existingPool?.rankTier ?? 0,
                lastMode: ctx.matchMode ?? existingPool?.lastMode ?? 'Unranked',
                region: ctx.region ?? existingPool?.region ?? 'Unknown',
                passedThreshold: nextTracked,
                source: existingPool?.source ?? 'chat_track',
            });
            this.eventBus.broadcast('pool_stats', this.db.getRadarPoolStats());
        }
        const updated = this.db.upsertSteamChat({
            botId: chat.botId,
            peerSteamId64: chat.peerSteamId64,
            matchContext: ctx,
        });
        this.eventBus.broadcast('chat_updated', updated);
        return { chat: updated, tracked: nextTracked };
    }
    async refreshChatDossier(chatId, steamClient, producer) {
        const chat = this.db.getSteamChatById(chatId);
        if (!chat)
            throw new Error('Чат не найден');
        const settings = this.db.getSettings();
        const now = Date.now();
        const prevCtx = { ...(chat.matchContext ?? {}) };
        let nextPeerName = chat.peerName;
        let nextPeerAvatar = chat.peerAvatar;
        if (settings.steamApiKey.trim()) {
            try {
                const summaries = await steamClient.getPlayerSummaries([chat.peerSteamId64], settings.steamApiKey);
                const s = summaries.get(chat.peerSteamId64);
                if (s) {
                    nextPeerName = s.personaname || nextPeerName;
                    nextPeerAvatar = s.avatarfull || nextPeerAvatar;
                    const label = s.gameid === '1422450'
                        ? 'В Deadlock'
                        : s.gameid
                            ? `В игре #${s.gameid}`
                            : s.personastate > 0
                                ? 'Онлайн'
                                : 'Оффлайн';
                    const history = Array.isArray(prevCtx.statusHistory)
                        ? [...prevCtx.statusHistory]
                        : [];
                    const lastEntry = history[0];
                    if (!lastEntry || lastEntry.state !== s.personastate || lastEntry.gameId !== s.gameid) {
                        history.unshift({
                            state: s.personastate,
                            gameId: s.gameid,
                            label,
                            at: now,
                        });
                    }
                    prevCtx.personaState = s.personastate;
                    prevCtx.gameId = s.gameid;
                    prevCtx.locCountryCode = s.loccountrycode;
                    prevCtx.region = normalizeRegion(prevCtx.region, s.loccountrycode);
                    prevCtx.statusHistory = history.slice(0, 10);
                }
            }
            catch {
                // Best-effort presence refresh
            }
        }
        // Backfill full 12-player match roster if matchId exists but roster is empty
        if (prevCtx.matchId &&
            prevCtx.matchId > 0 &&
            (!Array.isArray(prevCtx.roster) || prevCtx.roster.length === 0)) {
            try {
                const enriched = await producer.fetchSingleMatchMetadata(prevCtx.matchId);
                if (enriched) {
                    const steamIds = enriched.players
                        .map((p) => {
                        try {
                            return accountIdToSteamId64(p.accountId);
                        }
                        catch {
                            return '';
                        }
                    })
                        .filter(Boolean);
                    const matchSums = settings.steamApiKey.trim()
                        ? await steamClient.getPlayerSummaries(steamIds, settings.steamApiKey).catch(() => new Map())
                        : new Map();
                    prevCtx.roster = producer.buildRoster(enriched, matchSums);
                    prevCtx.winningTeam = enriched.winningTeam;
                    if (enriched.region !== 'Unknown')
                        prevCtx.region = enriched.region;
                    if (enriched.mode)
                        prevCtx.matchMode = enriched.mode;
                }
            }
            catch {
                // Best-effort roster backfill
            }
        }
        prevCtx.dossierUpdatedAt = now;
        const updated = this.db.upsertSteamChat({
            botId: chat.botId,
            peerSteamId64: chat.peerSteamId64,
            peerName: nextPeerName,
            peerAvatar: nextPeerAvatar,
            matchContext: prevCtx,
        });
        this.eventBus.broadcast('chat_updated', updated);
        const botRow = this.db.getSteamAccountById(chat.botId);
        return {
            chat: updated,
            botAccount: botRow ? this.toPublicAccount(botRow) : null,
        };
    }
    // ---- Account Controls ----
    async toggleAccount(accountId, enabled) {
        const acc = this.db.getSteamAccountById(accountId);
        if (!acc)
            return null;
        const nextEnabled = enabled !== undefined ? enabled : !acc.enabled;
        const updated = this.db.updateSteamAccount(accountId, { enabled: nextEnabled });
        this.broadcastAccountUpdate(updated);
        if (nextEnabled) {
            return this.connectAccount(accountId);
        }
        this.disconnectAccount(accountId, true);
        return this.toPublicAccount(this.db.getSteamAccountById(accountId));
    }
    async resetAccountCooldown(accountId) {
        const acc = this.db.getSteamAccountById(accountId);
        if (!acc)
            return null;
        const updated = this.db.updateSteamAccount(accountId, {
            cooldownUntil: 0,
            cooldownReason: null,
            avatarCooldownUntil: 0,
            status: acc.status === 'cooldown' ? 'offline' : acc.status,
        });
        this.broadcastAccountUpdate(updated);
        if (updated.enabled && updated.status !== 'online') {
            return this.connectAccount(accountId);
        }
        return this.toPublicAccount(updated);
    }
    releaseAccountHold(accountId) {
        const acc = this.db.getSteamAccountById(accountId);
        if (!acc)
            return null;
        const updated = this.db.updateSteamAccount(accountId, { hold: null });
        this.broadcastAccountUpdate(updated);
        this.eventBus.log('info', 'accounts', `Освобождён холд аккаунта ${updated.login}`);
        return this.toPublicAccount(updated);
    }
    async updateAccountConfig(accountId, patch) {
        const acc = this.db.getSteamAccountById(accountId);
        if (!acc)
            return null;
        let normalizedProxy = acc.proxyUrl;
        if (patch.proxyUrl !== undefined) {
            normalizedProxy = patch.proxyUrl ? (parseProxyLine(patch.proxyUrl)?.url ?? patch.proxyUrl.trim()) : null;
        }
        const proxyChanged = patch.proxyUrl !== undefined && normalizedProxy !== acc.proxyUrl;
        const lockedDisplayName = isAccountHoldAccepted(acc)
            ? acc.displayName
            : patch.displayName !== undefined
                ? patch.displayName
                : acc.displayName;
        const updated = this.db.updateSteamAccount(accountId, {
            proxyUrl: normalizedProxy,
            note: patch.note !== undefined ? patch.note : acc.note,
            displayName: lockedDisplayName,
            enabled: patch.enabled !== undefined ? patch.enabled : acc.enabled,
        });
        this.broadcastAccountUpdate(updated);
        if (proxyChanged) {
            this.eventBus.broadcast('proxy_pool', this.getProxyPoolSnapshot());
            if (updated.enabled && (updated.password || updated.refreshToken)) {
                // Wait for reconnect and fresh webSession on the new proxy so immediate privacy/avatar calls succeed
                await this.connectAccount(accountId);
                await this.ensureWebSession(accountId, { timeoutMs: 15_000 }).catch(() => { });
                const refreshed = this.db.getSteamAccountById(accountId) ?? updated;
                return this.toPublicAccount(refreshed);
            }
        }
        return this.toPublicAccount(updated);
    }
    deleteAccount(accountId) {
        this.disconnectAccount(accountId, false);
        const deleted = this.db.deleteSteamAccount(accountId);
        if (deleted) {
            this.eventBus.broadcast('account_updated', {
                deletedId: accountId,
                summary: this.getPoolSummary(),
            });
            this.eventBus.broadcast('proxy_pool', this.getProxyPoolSnapshot());
            this.notifyAvailabilityChange();
        }
        return deleted;
    }
    extractSteamId64(steamIdObj) {
        if (!steamIdObj)
            return null;
        if (typeof steamIdObj === 'string' && /^\d{17}$/.test(steamIdObj))
            return steamIdObj;
        const maybe = steamIdObj;
        if (typeof maybe.getSteamID64 === 'function') {
            const id = maybe.getSteamID64();
            if (/^\d{17}$/.test(id))
                return id;
        }
        const s = String(steamIdObj);
        return /^\d{17}$/.test(s) ? s : null;
    }
}
export { parseProxyListText };
