import { fetch as undiciFetch } from 'undici';
import { VALUATION_APP_IDS, } from '../shared/types.js';
export function evaluateInventoryThreshold(valuation, cfg) {
    const cs2 = Math.max(0, Number(valuation.cs2Usd) || 0);
    const dota = Math.max(0, Number(valuation.dotaUsd) || 0);
    const rust = Math.max(0, Number(valuation.rustUsd) || 0);
    if (cfg.mode === 'TOTAL_USD') {
        const anySelected = cfg.cs2Enabled || cfg.dotaEnabled || cfg.rustEnabled;
        const effectiveTotal = anySelected
            ? (cfg.cs2Enabled ? cs2 : 0) + (cfg.dotaEnabled ? dota : 0) + (cfg.rustEnabled ? rust : 0)
            : cs2 + dota + rust;
        const minTotal = Math.max(0, Number(cfg.minTotalUsd) || 0);
        const passed = effectiveTotal >= minTotal;
        const matchedGames = [];
        if (passed) {
            if (cs2 > 0 && (!anySelected || cfg.cs2Enabled))
                matchedGames.push('cs2');
            if (dota > 0 && (!anySelected || cfg.dotaEnabled))
                matchedGames.push('dota');
            if (rust > 0 && (!anySelected || cfg.rustEnabled))
                matchedGames.push('rust');
        }
        return {
            passed,
            matchedGames,
            effectiveTotalUsd: roundUsd(effectiveTotal),
            reason: passed
                ? `Total $${roundUsd(effectiveTotal)} >= $${minTotal}`
                : `Total $${roundUsd(effectiveTotal)} < $${minTotal}`,
        };
    }
    // BY_GAME_OR mode: passes if ANY enabled game meets its threshold
    const matchedGames = [];
    let enabledCount = 0;
    if (cfg.cs2Enabled) {
        enabledCount++;
        if (cs2 >= Math.max(0, Number(cfg.cs2MinUsd) || 0))
            matchedGames.push('cs2');
    }
    if (cfg.dotaEnabled) {
        enabledCount++;
        if (dota >= Math.max(0, Number(cfg.dotaMinUsd) || 0))
            matchedGames.push('dota');
    }
    if (cfg.rustEnabled) {
        enabledCount++;
        if (rust >= Math.max(0, Number(cfg.rustMinUsd) || 0))
            matchedGames.push('rust');
    }
    const effectiveTotal = cs2 + dota + rust;
    if (enabledCount === 0) {
        return {
            passed: false,
            matchedGames: [],
            effectiveTotalUsd: roundUsd(effectiveTotal),
            reason: 'No games enabled in BY_GAME_OR mode',
        };
    }
    const passed = matchedGames.length > 0;
    return {
        passed,
        matchedGames,
        effectiveTotalUsd: roundUsd(effectiveTotal),
        reason: passed
            ? `Matched game threshold: ${matchedGames.join(', ').toUpperCase()}`
            : `Below per-game thresholds (CS2 $${roundUsd(cs2)}, Dota $${roundUsd(dota)}, Rust $${roundUsd(rust)})`,
    };
}
export function parseLolzTokens(multilineText) {
    const seen = new Set();
    const tokens = [];
    for (const line of multilineText.split(/\r?\n/)) {
        const clean = line.trim().replace(/^Bearer\s+/i, '').trim();
        if (!clean || clean.startsWith('#'))
            continue;
        if (!seen.has(clean)) {
            seen.add(clean);
            tokens.push(clean);
        }
    }
    return tokens;
}
export function computeValuationCacheTtlMs(status, settings) {
    if (status === 'private' || status === 'empty') {
        const hours = Math.min(48, Math.max(6, Number(settings.emptyPrivateCacheHours) || 18));
        return hours * 60 * 60 * 1000;
    }
    if (status === 'ok') {
        const hours = Math.min(6, Math.max(3, Number(settings.valuedCacheHours) || 4));
        return hours * 60 * 60 * 1000;
    }
    // Short retry cooldown for transient errors (never long-cached)
    return 5 * 60 * 1000;
}
export function roundUsd(value) {
    return Math.round((Number(value) || 0) * 100) / 100;
}
/**
 * Token-aware adaptive concurrency limiter:
 * - Target concurrency: Math.min(48, Math.max(12, tokenCount * 24))
 * - Drops smoothly on HTTP 429 / 504 (never below floor 2..4)
 * - Recovers smoothly after a clean burst of successes without 429
 */
export class AdaptiveConcurrencyLimiter {
    targetConcurrency;
    currentConcurrency;
    minConcurrency;
    active = 0;
    waiters = [];
    rateLimit429Count = 0;
    successesSinceLast429 = 0;
    last429At = 0;
    lastLogAt = 0;
    recoveryStepThreshold;
    recoveryCooldownMs;
    constructor(tokenCount = 1, options = {}) {
        this.minConcurrency = options.minConcurrency ?? 2;
        this.recoveryStepThreshold = options.recoveryStepThreshold ?? 6;
        this.recoveryCooldownMs = options.recoveryCooldownMs ?? 5000;
        this.onLog = options.onLog;
        this.targetConcurrency = AdaptiveConcurrencyLimiter.computeTarget(tokenCount);
        this.currentConcurrency = this.targetConcurrency;
    }
    onLog;
    static computeTarget(tokenCount) {
        return Math.min(48, Math.max(12, tokenCount * 24));
    }
    updateTokenCount(tokenCount) {
        const prevTarget = this.targetConcurrency;
        this.targetConcurrency = AdaptiveConcurrencyLimiter.computeTarget(tokenCount);
        this.minConcurrency = tokenCount >= 2 ? 4 : 2;
        if (this.currentConcurrency > this.targetConcurrency) {
            this.currentConcurrency = this.targetConcurrency;
        }
        else if (this.currentConcurrency === prevTarget && this.targetConcurrency > prevTarget) {
            this.currentConcurrency = this.targetConcurrency;
        }
        this.drainWaiters();
    }
    getCurrentConcurrency() {
        return this.currentConcurrency;
    }
    getTargetConcurrency() {
        return this.targetConcurrency;
    }
    getActiveCount() {
        return this.active;
    }
    getRateLimit429Count() {
        return this.rateLimit429Count;
    }
    async acquire() {
        if (this.active < this.currentConcurrency) {
            this.active++;
            return;
        }
        await new Promise((resolve) => {
            this.waiters.push(resolve);
        });
        this.active++;
    }
    release() {
        this.active = Math.max(0, this.active - 1);
        this.drainWaiters();
    }
    async run(fn) {
        await this.acquire();
        try {
            return await fn();
        }
        finally {
            this.release();
        }
    }
    onRateLimit(now = Date.now()) {
        this.rateLimit429Count += 1;
        this.successesSinceLast429 = 0;
        this.last429At = now;
        const prev = this.currentConcurrency;
        const next = Math.max(this.minConcurrency, Math.floor(prev * 0.7));
        this.currentConcurrency = next;
        if (this.onLog && (now - this.lastLogAt >= 5000 || next !== prev)) {
            this.lastLogAt = now;
            this.onLog(`Адаптивный лимитер: снижение параллельности ${prev} -> ${next} (всего 429/504: ${this.rateLimit429Count})`);
        }
    }
    onSuccess(now = Date.now()) {
        if (this.currentConcurrency >= this.targetConcurrency)
            return;
        if (this.last429At > 0 && now - this.last429At < this.recoveryCooldownMs)
            return;
        this.successesSinceLast429 += 1;
        if (this.successesSinceLast429 >= this.recoveryStepThreshold) {
            this.successesSinceLast429 = 0;
            const prev = this.currentConcurrency;
            const step = Math.max(1, Math.round((this.targetConcurrency - prev) * 0.25));
            this.currentConcurrency = Math.min(this.targetConcurrency, prev + step);
            this.drainWaiters();
            if (this.onLog && now - this.lastLogAt >= 8000 && this.currentConcurrency !== prev) {
                this.lastLogAt = now;
                this.onLog(`Адаптивный лимитер: восстановление параллельности ${prev} -> ${this.currentConcurrency}/${this.targetConcurrency}`);
            }
        }
    }
    drainWaiters() {
        while (this.active < this.currentConcurrency && this.waiters.length > 0) {
            const next = this.waiters.shift();
            next?.();
        }
    }
}
const PRICE_FEED_URLS = {
    [VALUATION_APP_IDS.cs2]: 'https://market.csgo.com/api/v2/prices/USD.json',
    [VALUATION_APP_IDS.dota]: 'https://market.dota2.net/api/v2/prices/USD.json',
    [VALUATION_APP_IDS.rust]: 'https://rust.tm/api/v2/prices/USD.json',
};
const PRICE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const LOLZ_TIMEOUT_MS = 25_000;
const ERROR_COOLDOWN_MS = 5 * 60 * 1000;
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
function parseRetryHeaderSeconds(val) {
    if (!val)
        return null;
    const trimmed = val.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed))
        return Number(trimmed);
    const ts = Date.parse(trimmed);
    if (!Number.isNaN(ts)) {
        return Math.max(1, Math.ceil((ts - Date.now()) / 1000));
    }
    return null;
}
export class ValuationEngine {
    db;
    proxyPool;
    eventBus;
    tokenSlots = [];
    tokenCursor = 0;
    priceMaps = new Map();
    inFlight = new Map();
    errorCooldowns = new Map();
    activeQueueCount = 0;
    lastWarnLogAt = 0;
    limiter;
    customSingleGameEvaluator;
    constructor(db, proxyPool, eventBus, options) {
        this.db = db;
        this.proxyPool = proxyPool;
        this.eventBus = eventBus;
        this.customSingleGameEvaluator = options?.singleGameEvaluator;
        this.limiter = new AdaptiveConcurrencyLimiter(0, {
            onLog: (msg) => this.eventBus.log('info', 'valuation', msg),
        });
    }
    syncTokens(multilineTokens) {
        const parsed = parseLolzTokens(multilineTokens);
        const oldMap = new Map(this.tokenSlots.map((s) => [s.token, s]));
        this.tokenSlots = parsed.map((token, i) => {
            const existing = oldMap.get(token);
            if (existing) {
                existing.label = `token#${i + 1}`;
                return existing;
            }
            return {
                token,
                label: `token#${i + 1}`,
                cooldownUntil: 0,
                consecutive429: 0,
            };
        });
        this.tokenCursor = 0;
        this.limiter.updateTokenCount(this.tokenSlots.length);
        return this.tokenSlots.length;
    }
    getTokenCount() {
        return this.tokenSlots.length;
    }
    getQueueDepth() {
        return this.activeQueueCount;
    }
    isInFlight(steamId64) {
        return this.inFlight.has(steamId64);
    }
    isOnErrorCooldown(steamId64, now = Date.now()) {
        const until = this.errorCooldowns.get(steamId64);
        if (!until)
            return false;
        if (until <= now) {
            this.errorCooldowns.delete(steamId64);
            return false;
        }
        return true;
    }
    getErrorCooldownUntil(steamId64) {
        return this.errorCooldowns.get(steamId64) ?? 0;
    }
    getConcurrencyStats() {
        return {
            currentConcurrency: this.limiter.getCurrentConcurrency(),
            targetConcurrency: this.limiter.getTargetConcurrency(),
            activeInFlight: this.limiter.getActiveCount(),
            rateLimit429Count: this.limiter.getRateLimit429Count(),
        };
    }
    async evaluateProfile(steamId64, settings, options = {}) {
        if (options.signal?.aborted) {
            return {
                steamId64,
                cs2Usd: 0,
                dotaUsd: 0,
                rustUsd: 0,
                totalUsd: 0,
                status: 'error',
                provider: 'none',
                checkedAt: Date.now(),
                error: 'Cancelled',
            };
        }
        if (!options.forceRefresh) {
            const cached = this.db.getCachedValuation(steamId64);
            if (cached)
                return cached;
            if (this.isOnErrorCooldown(steamId64)) {
                return {
                    steamId64,
                    cs2Usd: 0,
                    dotaUsd: 0,
                    rustUsd: 0,
                    totalUsd: 0,
                    status: 'error',
                    provider: 'cache',
                    checkedAt: Date.now(),
                    error: 'On 5m error cooldown',
                };
            }
        }
        const existing = this.inFlight.get(steamId64);
        if (existing)
            return existing;
        this.activeQueueCount++;
        const promise = this.evaluateInternal(steamId64, settings, options.signal).finally(() => {
            this.inFlight.delete(steamId64);
            this.activeQueueCount = Math.max(0, this.activeQueueCount - 1);
        });
        this.inFlight.set(steamId64, promise);
        return promise;
    }
    getGameMinUsd(game, cfg) {
        if (game === 'cs2')
            return Math.max(0, Number(cfg.cs2MinUsd) || 0);
        if (game === 'dota')
            return Math.max(0, Number(cfg.dotaMinUsd) || 0);
        return Math.max(0, Number(cfg.rustMinUsd) || 0);
    }
    async evaluateInternal(steamId64, settings, signal) {
        const gamesToCheck = this.getEnabledGames(settings.thresholds);
        let cs2Usd = 0;
        let dotaUsd = 0;
        let rustUsd = 0;
        let sawPrivate = false;
        let sawError = false;
        let usedProvider = 'none';
        let lastError;
        if (settings.thresholds.mode === 'TOTAL_USD') {
            // Parallel across enabled games in TOTAL_USD mode
            const results = await Promise.all(gamesToCheck.map(async (game) => {
                if (signal?.aborted) {
                    return {
                        game,
                        res: { usd: 0, status: 'error', provider: 'none', error: 'Cancelled' },
                    };
                }
                const appId = VALUATION_APP_IDS[game];
                const res = await this.limiter.run(() => this.evaluateSingleGame(steamId64, appId, signal));
                return { game, res };
            }));
            for (const { game, res } of results) {
                if (res.status === 'private') {
                    sawPrivate = true;
                    usedProvider = res.provider;
                    break;
                }
                if (res.status === 'ok' || res.status === 'empty') {
                    usedProvider = res.provider;
                    if (game === 'cs2')
                        cs2Usd = res.usd;
                    if (game === 'dota')
                        dotaUsd = res.usd;
                    if (game === 'rust')
                        rustUsd = res.usd;
                }
                else {
                    sawError = true;
                    lastError = res.error;
                }
            }
        }
        else {
            // BY_GAME_OR mode: priority cs2 -> dota -> rust with short-circuit as soon as a game passes its threshold
            for (const game of gamesToCheck) {
                if (signal?.aborted) {
                    sawError = true;
                    lastError = 'Cancelled';
                    break;
                }
                const appId = VALUATION_APP_IDS[game];
                const res = await this.limiter.run(() => this.evaluateSingleGame(steamId64, appId, signal));
                if (res.status === 'private') {
                    sawPrivate = true;
                    usedProvider = res.provider;
                    break;
                }
                if (res.status === 'ok' || res.status === 'empty') {
                    usedProvider = res.provider;
                    if (game === 'cs2')
                        cs2Usd = res.usd;
                    if (game === 'dota')
                        dotaUsd = res.usd;
                    if (game === 'rust')
                        rustUsd = res.usd;
                    // Short-circuit: game meets its own threshold, skip remaining games
                    const thresholdUsd = this.getGameMinUsd(game, settings.thresholds);
                    if (res.usd >= thresholdUsd) {
                        break;
                    }
                }
                else {
                    sawError = true;
                    lastError = res.error;
                }
            }
        }
        if (signal?.aborted) {
            return {
                steamId64,
                cs2Usd: 0,
                dotaUsd: 0,
                rustUsd: 0,
                totalUsd: 0,
                status: 'error',
                provider: 'none',
                checkedAt: Date.now(),
                error: 'Cancelled',
            };
        }
        const totalUsd = roundUsd(cs2Usd + dotaUsd + rustUsd);
        let status;
        if (sawPrivate) {
            status = 'private';
        }
        else if (totalUsd <= 0 && sawError) {
            // Critical fix: NEVER cache $0 as 'empty' for 18h when any enabled game errored
            status = 'error';
        }
        else if (totalUsd <= 0) {
            status = 'empty';
        }
        else {
            status = 'ok';
        }
        const checkedAt = Date.now();
        const valuation = {
            steamId64,
            cs2Usd: roundUsd(cs2Usd),
            dotaUsd: roundUsd(dotaUsd),
            rustUsd: roundUsd(rustUsd),
            totalUsd,
            status,
            provider: usedProvider,
            checkedAt,
            error: lastError,
        };
        if (status === 'error') {
            // 5-minute cooldown instead of 18h cache or immediate retry on every tick
            this.errorCooldowns.set(steamId64, checkedAt + ERROR_COOLDOWN_MS);
        }
        else {
            this.errorCooldowns.delete(steamId64);
            const ttlMs = computeValuationCacheTtlMs(status, settings);
            this.db.setCachedValuation(valuation, ttlMs);
        }
        return valuation;
    }
    getEnabledGames(cfg) {
        // Priority order: cs2 -> dota -> rust
        const games = [];
        if (cfg.cs2Enabled)
            games.push('cs2');
        if (cfg.dotaEnabled)
            games.push('dota');
        if (cfg.rustEnabled)
            games.push('rust');
        return games.length > 0 ? games : ['cs2', 'dota', 'rust'];
    }
    async evaluateSingleGame(steamId64, appId, signal) {
        if (signal?.aborted) {
            return { usd: 0, status: 'error', provider: 'none', error: 'Cancelled' };
        }
        if (this.customSingleGameEvaluator) {
            return this.customSingleGameEvaluator(steamId64, appId);
        }
        const hasLolzTokens = this.tokenSlots.length > 0;
        const hasProxies = this.proxyPool.size() > 0;
        // Primary: Lolz Market Steam-Value API if tokens are configured
        if (hasLolzTokens) {
            const lolzRes = await this.fetchViaLolz(steamId64, appId, signal);
            if (lolzRes.status !== 'error') {
                return { ...lolzRes, provider: 'lolz' };
            }
            if (signal?.aborted) {
                return { usd: 0, status: 'error', provider: 'lolz', error: 'Cancelled' };
            }
            // Fallback rule: if Lolz tokens exist AND proxyPool is empty, DO NOT fall back to direct Steam Inventory
            if (!hasProxies) {
                this.logThrottledWarn(`Lolz API ошибка для ${steamId64} (app ${appId}): ${lolzRes.error} (прямой Steam фолбэк отключён без прокси)`);
                return { ...lolzRes, provider: 'lolz' };
            }
            this.logThrottledWarn(`Lolz API ошибка для ${steamId64} (app ${appId}): ${lolzRes.error} — переключение на Steam через прокси`);
        }
        // Fallback: Direct public Steam Inventory via proxy pool + market prices
        const steamRes = await this.fetchViaSteamInventory(steamId64, appId, signal);
        return { ...steamRes, provider: 'steam_proxy' };
    }
    logThrottledWarn(message) {
        const now = Date.now();
        if (now - this.lastWarnLogAt >= 4000) {
            this.lastWarnLogAt = now;
            this.eventBus.log('warn', 'valuation', message);
        }
    }
    async pickLolzSlot() {
        if (this.tokenSlots.length === 0)
            return null;
        const now = Date.now();
        // Round-robin token selection without any artificial global spacing pause
        let earliest = this.tokenSlots[this.tokenCursor % this.tokenSlots.length];
        let earliestIdx = this.tokenCursor % this.tokenSlots.length;
        for (let i = 0; i < this.tokenSlots.length; i++) {
            const idx = (this.tokenCursor + i) % this.tokenSlots.length;
            const slot = this.tokenSlots[idx];
            if (slot.cooldownUntil <= now) {
                this.tokenCursor = (idx + 1) % this.tokenSlots.length;
                return slot;
            }
            if (slot.cooldownUntil < earliest.cooldownUntil) {
                earliest = slot;
                earliestIdx = idx;
            }
        }
        // All tokens are currently on per-token Retry-After cooldown; wait briefly for earliest one
        this.tokenCursor = (earliestIdx + 1) % this.tokenSlots.length;
        const waitMs = Math.max(0, earliest.cooldownUntil - Date.now());
        if (waitMs > 0) {
            await sleep(Math.min(waitMs, 15_000));
        }
        return earliest;
    }
    async fetchViaLolz(steamId64, appId, signal) {
        if (signal?.aborted) {
            return { usd: 0, status: 'error', error: 'Cancelled' };
        }
        const slot = await this.pickLolzSlot();
        if (!slot || signal?.aborted) {
            return { usd: 0, status: 'error', error: signal?.aborted ? 'Cancelled' : 'No Lolz tokens configured' };
        }
        const url = `https://prod-api.lzt.market/steam-value?link=${encodeURIComponent(steamId64)}&app_id=${appId}&currency=usd`;
        const headers = {
            Authorization: `Bearer ${slot.token}`,
            Accept: 'application/json',
            'User-Agent': 'RefresherAnalytics/1.0',
        };
        try {
            let response;
            if (this.proxyPool.httpSize() > 0) {
                response = (await this.proxyPool.fetchWithProxy(url, { headers, timeoutMs: LOLZ_TIMEOUT_MS, signal })).response;
            }
            else {
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), LOLZ_TIMEOUT_MS);
                const onAbort = () => controller.abort(signal?.reason);
                if (signal)
                    signal.addEventListener('abort', onAbort, { once: true });
                try {
                    response = await undiciFetch(url, { headers, signal: controller.signal });
                }
                finally {
                    clearTimeout(timer);
                    if (signal)
                        signal.removeEventListener('abort', onAbort);
                }
            }
            if (response.status === 429 || response.status === 504) {
                slot.consecutive429 += 1;
                const retrySec = parseRetryHeaderSeconds(response.headers.get('retry-after')) ?? 6;
                // Per-token Retry-After only (does not freeze other tokens)
                slot.cooldownUntil = Date.now() + retrySec * 1000;
                this.limiter.onRateLimit();
                return {
                    usd: 0,
                    status: 'error',
                    error: `Lolz HTTP ${response.status} (${slot.label}, retry ${retrySec}s)`,
                };
            }
            const rawText = await response.text();
            let payload = {};
            try {
                payload = JSON.parse(rawText);
            }
            catch {
                return { usd: 0, status: 'error', error: `Lolz invalid JSON (HTTP ${response.status})` };
            }
            const errorsField = payload.errors ?? payload.error ?? payload.message;
            const errStr = Array.isArray(errorsField)
                ? errorsField.join('; ')
                : typeof errorsField === 'string'
                    ? errorsField
                    : '';
            if (/private|hidden|closed|приват|скрыт/i.test(errStr)) {
                slot.consecutive429 = 0;
                this.limiter.onSuccess();
                return { usd: 0, status: 'private' };
            }
            if (!response.ok) {
                return { usd: 0, status: 'error', error: errStr || `Lolz HTTP ${response.status}` };
            }
            slot.consecutive429 = 0;
            this.limiter.onSuccess();
            const dataObj = (payload.data && typeof payload.data === 'object'
                ? payload.data
                : payload);
            const directVal = dataObj.totalValue ??
                dataObj.total_value ??
                dataObj.value ??
                payload.totalValue ??
                payload.total_value;
            if (directVal != null && Number.isFinite(Number(directVal))) {
                const usd = roundUsd(Number(directVal));
                return { usd, status: usd > 0 ? 'ok' : 'empty' };
            }
            const items = (dataObj.items ?? payload.items);
            if (Array.isArray(items)) {
                let sum = 0;
                for (const item of items) {
                    const price = Number(item.price ?? item.value ?? 0);
                    const count = Number(item.count ?? item.amount ?? 1);
                    if (Number.isFinite(price) && price > 0) {
                        sum += price * (Number.isFinite(count) && count > 0 ? count : 1);
                    }
                }
                const usd = roundUsd(sum);
                return { usd, status: usd > 0 ? 'ok' : 'empty' };
            }
            return { usd: 0, status: 'empty' };
        }
        catch (err) {
            return {
                usd: 0,
                status: 'error',
                error: err instanceof Error ? err.message : String(err),
            };
        }
    }
    async fetchViaSteamInventory(steamId64, appId, signal) {
        const url = `https://steamcommunity.com/inventory/${steamId64}/${appId}/2?l=english&count=2000`;
        const headers = {
            Accept: 'application/json,text/plain,*/*',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        };
        try {
            const { response } = await this.proxyPool.fetchWithProxy(url, {
                headers,
                timeoutMs: 16_000,
                signal,
            });
            if (response.status === 403) {
                this.limiter.onSuccess();
                return { usd: 0, status: 'private' };
            }
            if (response.status === 404) {
                this.limiter.onSuccess();
                return { usd: 0, status: 'empty' };
            }
            if (response.status === 429) {
                this.limiter.onRateLimit();
                return { usd: 0, status: 'error', error: 'Steam Inventory HTTP 429 rate-limited' };
            }
            if (!response.ok) {
                return { usd: 0, status: 'error', error: `Steam Inventory HTTP ${response.status}` };
            }
            const body = (await response.json());
            this.limiter.onSuccess();
            if (!body || body.total_inventory_count === 0 || !Array.isArray(body.assets) || body.assets.length === 0) {
                return { usd: 0, status: 'empty' };
            }
            const prices = await this.getMarketPrices(appId);
            const descMap = new Map();
            for (const desc of body.descriptions ?? []) {
                const key = `${desc.classid}_${desc.instanceid ?? '0'}`;
                if (desc.market_hash_name) {
                    descMap.set(key, {
                        marketHashName: desc.market_hash_name,
                        marketable: desc.marketable !== 0,
                    });
                }
            }
            let total = 0;
            for (const asset of body.assets) {
                const key = `${asset.classid}_${asset.instanceid ?? '0'}`;
                const desc = descMap.get(key) ?? descMap.get(`${asset.classid}_0`);
                if (!desc || !desc.marketable)
                    continue;
                const unitPrice = prices[desc.marketHashName];
                if (!unitPrice || unitPrice <= 0)
                    continue;
                const qty = Math.max(1, Number(asset.amount ?? 1) || 1);
                total += unitPrice * qty;
            }
            const usd = roundUsd(total);
            return { usd, status: usd > 0 ? 'ok' : 'empty' };
        }
        catch (err) {
            return {
                usd: 0,
                status: 'error',
                error: err instanceof Error ? err.message : String(err),
            };
        }
    }
    async getMarketPrices(appId) {
        const inMem = this.priceMaps.get(appId);
        if (inMem && Date.now() - inMem.fetchedAt < PRICE_CACHE_TTL_MS) {
            return inMem.prices;
        }
        const fromDb = this.db.getPriceCache(appId, PRICE_CACHE_TTL_MS);
        if (fromDb) {
            this.priceMaps.set(appId, { fetchedAt: Date.now(), prices: fromDb });
            return fromDb;
        }
        const url = PRICE_FEED_URLS[appId];
        if (!url)
            return {};
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 15_000);
            let response;
            try {
                response = await undiciFetch(url, {
                    signal: controller.signal,
                    headers: { Accept: 'application/json', 'User-Agent': 'RefresherAnalytics/1.0' },
                });
            }
            finally {
                clearTimeout(timer);
            }
            if (!response.ok) {
                throw new Error(`Price feed HTTP ${response.status}`);
            }
            const json = (await response.json());
            const prices = {};
            if (Array.isArray(json.items)) {
                for (const item of json.items) {
                    if (!item?.market_hash_name)
                        continue;
                    const p = Number(item.price);
                    if (Number.isFinite(p) && p > 0)
                        prices[item.market_hash_name] = p;
                }
            }
            else if (json.items && typeof json.items === 'object') {
                for (const [name, entry] of Object.entries(json.items)) {
                    const p = Number(entry?.price);
                    if (Number.isFinite(p) && p > 0)
                        prices[name] = p;
                }
            }
            this.priceMaps.set(appId, { fetchedAt: Date.now(), prices });
            if (Object.keys(prices).length > 0) {
                this.db.setPriceCache(appId, prices);
                this.eventBus.log('info', 'valuation', `Обновлён кэш цен для app ${appId}: ${Object.keys(prices).length} предметов`);
            }
            return prices;
        }
        catch (err) {
            this.eventBus.log('warn', 'valuation', `Не удалось загрузить цены для app ${appId}: ${err instanceof Error ? err.message : String(err)}`);
            return inMem?.prices ?? {};
        }
    }
}
