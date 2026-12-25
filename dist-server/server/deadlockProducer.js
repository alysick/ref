import { fetch as undiciFetch } from 'undici';
import { ALL_REGIONS, DEFAULT_RANKS, } from '../shared/types.js';
import { accountIdToSteamId64, countryCodeToRegion, isPublicSteamProfile, steamId64ToAccountId, } from './steamClient.js';
export { accountIdToSteamId64, steamId64ToAccountId };
export const DEADLOCK_API_BASE = 'https://api.deadlock-api.com';
const ASSET_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MATCH_DEDUP_TTL_MS = 3 * 60 * 60 * 1000;
const ACTIVE_POLL_INTERVAL_MS = 30_000;
const STREAM_CONTEXT_TTL_MS = 60 * 60 * 1000; // 1h in-memory match context for async workers
export function classifyDeadlockEndpointGroup(pathAndQuery) {
    const lower = pathAndQuery.toLowerCase();
    if (lower.includes('/matches/recently-fetched'))
        return 'recent';
    if (lower.includes('/matches/active'))
        return 'active';
    if (lower.includes('/metadata'))
        return 'metadata';
    if (lower.includes('/players/'))
        return 'players';
    if (lower.includes('/assets/'))
        return 'assets';
    return 'recent';
}
/**
 * Parses HTTP Retry-After header (seconds integer or HTTP-date string) into milliseconds.
 */
export function parseRetryAfterMs(headerValue, fallbackMs = 10_000) {
    if (!headerValue)
        return fallbackMs;
    const trimmed = headerValue.trim();
    if (!trimmed)
        return fallbackMs;
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
        const secs = Number(trimmed);
        return Math.min(300_000, Math.max(1000, Math.ceil(secs * 1000)));
    }
    const parsedDate = Date.parse(trimmed);
    if (!Number.isNaN(parsedDate)) {
        const delta = parsedDate - Date.now();
        return Math.min(300_000, Math.max(1000, delta));
    }
    return fallbackMs;
}
/**
 * Defensively parses timestamps returned by Deadlock API:
 * - Unix seconds (number or numeric string)
 * - Unix milliseconds (> 1e12)
 * - ClickHouse SQL UTC string "YYYY-MM-DD HH:mm:ss"
 * - ISO-8601 string
 */
export function parseUnixTimestampSec(val) {
    if (typeof val === 'number' && Number.isFinite(val)) {
        return val > 1e12 ? Math.floor(val / 1000) : Math.floor(val);
    }
    if (typeof val === 'string') {
        const trimmed = val.trim();
        if (!trimmed)
            return 0;
        if (/^\d+$/.test(trimmed)) {
            const n = Number(trimmed);
            return n > 1e12 ? Math.floor(n / 1000) : n;
        }
        const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(trimmed)
            ? `${trimmed.replace(' ', 'T')}Z`
            : trimmed;
        const ms = Date.parse(normalized);
        if (!Number.isNaN(ms))
            return Math.floor(ms / 1000);
    }
    return 0;
}
export function classifyMatchMode(matchMode, gameMode) {
    const mmStr = String(matchMode ?? '').trim().toLowerCase();
    const gmStr = String(gameMode ?? '').trim().toLowerCase();
    const mmNum = typeof matchMode === 'number' ? matchMode : /^\d+$/.test(mmStr) ? Number(mmStr) : null;
    const gmNum = typeof gameMode === 'number' ? gameMode : /^\d+$/.test(gmStr) ? Number(gmStr) : null;
    const excludedMatchNums = new Set([0, 2, 3, 5, 6, 7, 9]);
    if (mmNum !== null && excludedMatchNums.has(mmNum)) {
        return null;
    }
    if (/private|coop|bot|tutorial|herolabs|hero_labs|invalid|servertest|server_test|devmm/.test(mmStr)) {
        return null;
    }
    const excludedGameNums = new Set([0, 2, 3, 5, 6, 7]);
    if (gmNum !== null && excludedGameNums.has(gmNum)) {
        return null;
    }
    if (/invalid|1v1|sandbox|explore|internal/.test(gmStr)) {
        return null;
    }
    if (gmNum === 4 || /street_?brawl/.test(gmStr)) {
        return 'StreetBrawl';
    }
    if (mmNum === 4 || mmStr === 'ranked') {
        return 'Ranked';
    }
    if (mmNum === 1 ||
        mmStr === 'unranked' ||
        mmNum === 8 ||
        mmStr === 'newplayerplacement' ||
        mmStr === 'new_player_placement') {
        if (gmNum === null || gmNum === 1 || /normal/.test(gmStr) || gmStr === '') {
            return 'Unranked';
        }
    }
    return null;
}
export function extractMatchBadge(raw) {
    const avg = Number(raw.average_badge ?? 0);
    if (Number.isFinite(avg) && avg > 0) {
        const b = Math.round(avg);
        return { badge: b, tier: Math.floor(b / 10) };
    }
    const t0 = Number(raw.average_badge_team0 ?? 0);
    const t1 = Number(raw.average_badge_team1 ?? 0);
    const validT0 = Number.isFinite(t0) && t0 > 0 ? t0 : 0;
    const validT1 = Number.isFinite(t1) && t1 > 0 ? t1 : 0;
    let badge = 0;
    if (validT0 > 0 && validT1 > 0) {
        badge = Math.round((validT0 + validT1) / 2);
    }
    else if (validT0 > 0) {
        badge = Math.round(validT0);
    }
    else if (validT1 > 0) {
        badge = Math.round(validT1);
    }
    return { badge, tier: badge > 0 ? Math.floor(badge / 10) : 0 };
}
export function normalizeRegion(rawRegion, fallbackCountryCode) {
    if (rawRegion != null && rawRegion !== '') {
        if (typeof rawRegion === 'number') {
            const numMap = {
                0: 'NA',
                1: 'Europe',
                2: 'Asia',
                3: 'SA',
                4: 'CIS',
                5: 'Oceania',
            };
            if (numMap[rawRegion])
                return numMap[rawRegion];
        }
        const s = String(rawRegion).trim().toLowerCase();
        if (s) {
            if (ALL_REGIONS.some((r) => r.toLowerCase() === s)) {
                return ALL_REGIONS.find((r) => r.toLowerCase() === s);
            }
            if (/russia|cis|moscow|spb|ekb|\bmow\b|\bru\b/.test(s))
                return 'CIS';
            if (/europe|eu_|^eu$|frankfurt|stockholm|warsaw|amsterdam|london|madrid|vienna|paris|\bfra\d*\b|\bsto\d*\b|\bwaw\d*\b|\bams\d*\b|\blhr\d*\b|\bmad\d*\b|\bvie\d*\b|\bpar\d*\b/.test(s)) {
                return 'Europe';
            }
            if (/s_america|south_america|^sa$|chile|peru|argentina|brazil|sao_paulo|santiago|lima|\bgru\d*\b|\bscl\d*\b|\blim\d*\b|\beze\d*\b/.test(s)) {
                return 'SA';
            }
            if (/se_asia|asia|singapore|japan|tokyo|hong_kong|seoul|korea|india|mumbai|\bsgp\d*\b|\btyo\d*\b|\bhkg\d*\b|\bicn\d*\b|\bbom\d*\b/.test(s)) {
                return 'Asia';
            }
            if (/oceania|australia|sydney|melbourne|\bnz\b|\bsyd\d*\b|\bmel\d*\b|\bakl\d*\b|\boce\b/.test(s)) {
                return 'Oceania';
            }
            if (/^row$|north_america|^na$|^us_|^us$|usa|canada|chicago|dallas|atlanta|seattle|virginia|sterling|los_angeles|\bord\d*\b|\bdfw\d*\b|\batl\d*\b|\bsea\d*\b|\biad\d*\b|\blax\d*\b/.test(s)) {
                return 'NA';
            }
        }
    }
    return countryCodeToRegion(fallbackCountryCode);
}
/**
 * Infers a match region by majority vote of Steam loccountrycode across all players in the match.
 * Falls back to fallbackCountryCode if no players have a resolvable country code.
 */
export function inferMatchRegionFromSummaries(players, summaries, accountToSteam, fallbackCountryCode) {
    const counts = new Map();
    for (const player of players) {
        let steamId = accountToSteam?.get(player.accountId);
        if (!steamId) {
            try {
                steamId = accountIdToSteamId64(player.accountId);
            }
            catch {
                continue;
            }
        }
        const summary = summaries.get(steamId);
        const region = countryCodeToRegion(summary?.loccountrycode);
        if (region !== 'Unknown') {
            counts.set(region, (counts.get(region) ?? 0) + 1);
        }
    }
    let bestRegion = 'Unknown';
    let bestCount = 0;
    for (const [region, count] of counts.entries()) {
        if (count > bestCount) {
            bestRegion = region;
            bestCount = count;
        }
    }
    if (bestRegion !== 'Unknown')
        return bestRegion;
    return countryCodeToRegion(fallbackCountryCode);
}
export function parseTeamNumber(val) {
    if (val === 0 || val === '0' || val === 'Team0' || val === 'team0')
        return 0;
    if (val === 1 || val === '1' || val === 'Team1' || val === 'team1')
        return 1;
    return null;
}
export function computeMatchEndTimeMs(startTimeSec, durationS) {
    return (startTimeSec + durationS) * 1000;
}
export function computeMatchAgeMinutes(startTimeSec, durationS, nowMs = Date.now()) {
    const endMs = computeMatchEndTimeMs(startTimeSec, durationS);
    return Math.max(0, (nowMs - endMs) / 60_000);
}
/**
 * Coarse pre-metadata filter: only drops excluded/disabled modes and stale/corrupted timestamps.
 * Never rejects a match merely because average_badge or region isn't populated yet before /metadata.
 */
export function passesPreMetadataFilter(match, cfg, nowMs = Date.now()) {
    const endMs = computeMatchEndTimeMs(match.startTimeSec, match.durationS);
    const rawAgeMin = (nowMs - endMs) / 60_000;
    const ageMin = Math.max(0, rawAgeMin);
    if (!match.mode) {
        return { ok: false, reason: 'excluded_mode', ageMin };
    }
    if (!cfg.modes[match.mode]) {
        return { ok: false, reason: `mode_disabled:${match.mode}`, ageMin };
    }
    if (rawAgeMin < -5) {
        return { ok: false, reason: 'future_timestamp', ageMin };
    }
    if (ageMin > cfg.maxMatchAgeMinutes) {
        return { ok: false, reason: `stale:${ageMin.toFixed(1)}m>${cfg.maxMatchAgeMinutes}m`, ageMin };
    }
    return { ok: true, ageMin };
}
export function passesMatchFilters(match, cfg, nowMs = Date.now()) {
    const pre = passesPreMetadataFilter(match, cfg, nowMs);
    if (!pre.ok)
        return pre;
    if (match.rankTier > 0) {
        if (match.rankTier < cfg.minRankTier || match.rankTier > cfg.maxRankTier) {
            return {
                ok: false,
                reason: `rank_out_of_range:${match.rankTier} not in [${cfg.minRankTier},${cfg.maxRankTier}]`,
                ageMin: pre.ageMin,
            };
        }
    }
    else if (!cfg.includeUnrankedBadge) {
        return { ok: false, reason: 'unranked_badge_excluded', ageMin: pre.ageMin };
    }
    if (match.region !== 'Unknown') {
        if (!cfg.regions[match.region]) {
            return { ok: false, reason: `region_disabled:${match.region}`, ageMin: pre.ageMin };
        }
    }
    else if (!cfg.includeUnknownRegion) {
        return { ok: false, reason: 'unknown_region_excluded', ageMin: pre.ageMin };
    }
    return { ok: true, ageMin: pre.ageMin };
}
export function parseNormalizedMatch(rawInput) {
    const raw = rawInput.match_info && typeof rawInput.match_info === 'object'
        ? rawInput.match_info
        : rawInput;
    const matchId = Number(raw.match_id ?? 0);
    if (!Number.isFinite(matchId) || matchId <= 0)
        return null;
    const startTimeSec = parseUnixTimestampSec(raw.start_time);
    const durationS = Math.max(0, Number(raw.duration_s ?? raw.match_duration_s ?? 0) || 0);
    const endTimeMs = computeMatchEndTimeMs(startTimeSec, durationS);
    const rawMatchMode = raw.match_mode_parsed ?? raw.match_mode;
    const rawGameMode = raw.game_mode_parsed ?? raw.game_mode;
    const mode = classifyMatchMode(rawMatchMode, rawGameMode);
    const { badge, tier: rankTier } = extractMatchBadge({
        average_badge: raw.average_badge,
        average_badge_team0: raw.average_badge_team0,
        average_badge_team1: raw.average_badge_team1,
    });
    const region = normalizeRegion(raw.region_mode_parsed ?? raw.region_mode ?? raw.server_region ?? raw.region ?? raw.datacenter);
    const winningTeam = parseTeamNumber(raw.winning_team_parsed ?? raw.winning_team);
    const rawPlayers = Array.isArray(raw.players) ? raw.players : [];
    const players = [];
    let detailedCount = 0;
    for (let i = 0; i < rawPlayers.length; i++) {
        const p = rawPlayers[i];
        const accountId = Number(p.account_id ?? 0);
        if (!Number.isFinite(accountId) || accountId <= 0)
            continue;
        const team = parseTeamNumber(p.team_parsed ?? p.team ?? p.player_team) ?? (i < rawPlayers.length / 2 ? 0 : 1);
        const heroId = Number(p.hero_id ?? 0) || 0;
        const hasKda = p.kills != null || p.deaths != null || p.assists != null;
        const hasTeam = parseTeamNumber(p.team_parsed ?? p.team ?? p.player_team) !== null;
        const hasDetailedStats = heroId > 0 && hasKda && hasTeam;
        if (hasDetailedStats)
            detailedCount++;
        players.push({
            accountId,
            team,
            heroId,
            kills: Number(p.kills ?? p.player_kills ?? 0) || 0,
            deaths: Number(p.deaths ?? p.player_deaths ?? 0) || 0,
            assists: Number(p.assists ?? p.player_assists ?? 0) || 0,
            party: p.party != null ? Number(p.party) : p.party_id != null ? Number(p.party_id) : null,
            netWorth: p.net_worth != null ? Number(p.net_worth) : undefined,
            hasDetailedStats,
        });
    }
    const expectedMinPlayers = mode === 'StreetBrawl' ? 6 : 8;
    const needsEnrichment = players.length < expectedMinPlayers || detailedCount < Math.ceil(players.length * 0.5);
    return {
        matchId,
        startTimeSec,
        durationS,
        endTimeMs,
        mode,
        rawMatchMode,
        rawGameMode,
        badge,
        rankTier,
        region,
        winningTeam,
        players,
        needsEnrichment,
    };
}
export class DeadlockProducer {
    db;
    steamClient;
    valuationEngine;
    proxyPool;
    eventBus;
    heroesMap = new Map();
    ranksMap = new Map(DEFAULT_RANKS.map((r) => [r.tier, r]));
    assetsLoadedAt = 0;
    seenMatches = new Map();
    trackedActiveMatches = new Map();
    finishedActiveQueue = [];
    // Per-endpoint-group Retry-After cooldowns so metadata 429 doesn't freeze recent/active/players
    retryAfterByGroup = {
        recent: 0,
        active: 0,
        metadata: 0,
        players: 0,
        assets: 0,
    };
    // In-memory context cache keyed by accountId so async background workers retain match roster/KDA
    recentPlayerContexts = new Map();
    streamEnqueueListener;
    pauseChecker;
    streamTimer = null;
    activeTimer = null;
    abortController = null;
    stoppedByUser = false;
    pollingStream = false;
    pollingActive = false;
    lastStreamPollAt = null;
    constructor(db, steamClient, valuationEngine, proxyPool, eventBus) {
        this.db = db;
        this.steamClient = steamClient;
        this.valuationEngine = valuationEngine;
        this.proxyPool = proxyPool;
        this.eventBus = eventBus;
        this.seenMatches = this.db.loadRecentSeenMatches(MATCH_DEDUP_TTL_MS);
    }
    setStreamEnqueueListener(fn) {
        this.streamEnqueueListener = fn;
    }
    setPauseChecker(fn) {
        this.pauseChecker = fn;
    }
    isPausedByNoAccounts() {
        return Boolean(this.pauseChecker?.());
    }
    getCachedPlayerContext(accountId) {
        const ctx = this.recentPlayerContexts.get(accountId);
        if (!ctx)
            return null;
        if (Date.now() - ctx.enqueuedAt > STREAM_CONTEXT_TTL_MS) {
            this.recentPlayerContexts.delete(accountId);
            return null;
        }
        return ctx;
    }
    // ---- Per-group Retry-After API (also exposed for unit tests) ----
    setGroupRetryAfter(group, waitMs, now = Date.now()) {
        this.retryAfterByGroup[group] = Math.max(this.retryAfterByGroup[group], now + Math.max(0, waitMs));
    }
    getGroupRetryAfter(group) {
        return this.retryAfterByGroup[group];
    }
    isGroupRateLimited(group, now = Date.now()) {
        return this.retryAfterByGroup[group] > now;
    }
    async initAssets() {
        await this.ensureAssetsFresh(true);
    }
    getHeroesList() {
        return Array.from(this.heroesMap.values()).sort((a, b) => a.name.localeCompare(b.name));
    }
    getRanksList() {
        return Array.from(this.ranksMap.values()).sort((a, b) => a.tier - b.tier);
    }
    getHero(heroId) {
        return this.heroesMap.get(heroId) ?? { id: heroId, name: heroId > 0 ? `Hero #${heroId}` : 'Unknown' };
    }
    getRank(tier) {
        return this.ranksMap.get(tier) ?? DEFAULT_RANKS[tier] ?? DEFAULT_RANKS[0];
    }
    getStatusSnapshot() {
        const now = Date.now();
        const maxRetry = Math.max(...Object.values(this.retryAfterByGroup));
        return {
            matchStreamActive: this.streamTimer !== null,
            activeMatchesPolling: this.activeTimer !== null,
            heroesCached: this.heroesMap.size,
            ranksCached: this.ranksMap.size,
            lastStreamPollAt: this.lastStreamPollAt,
            retryAfterUntil: maxRetry > now ? maxRetry : null,
            dedupCacheSize: this.seenMatches.size,
        };
    }
    applySettings(settings) {
        if (settings.matchStreamEnabled) {
            this.stoppedByUser = false;
            if (!this.abortController || this.abortController.signal.aborted) {
                this.abortController = new AbortController();
            }
            this.startStreamLoop(settings.pollIntervalSec);
        }
        else {
            this.stopStreamLoop();
        }
        const activePollingAllowed = process.env.ENABLE_ACTIVE_MATCHES_POLLING === 'true';
        if (settings.matchStreamEnabled && settings.activeMatchesPollingEnabled && activePollingAllowed) {
            this.startActiveLoop();
        }
        else {
            this.stopActiveLoop();
        }
    }
    abortInFlight() {
        this.abortController?.abort();
        this.abortController = new AbortController();
        this.finishedActiveQueue = [];
    }
    startStreamLoop(intervalSec) {
        this.stopStreamLoop();
        this.stoppedByUser = false;
        this.abortController = new AbortController();
        const ms = Math.min(15_000, Math.max(5_000, Math.round(intervalSec * 1000)));
        this.eventBus.log('info', 'stream', `Запущен поток свежих матчей Deadlock (интервал ${ms / 1000}с)`);
        void this.pollRecentlyFetched();
        this.streamTimer = setInterval(() => {
            void this.pollRecentlyFetched();
        }, ms);
    }
    stopStreamLoop() {
        this.stoppedByUser = true;
        this.abortController?.abort();
        this.abortController = null;
        this.finishedActiveQueue = [];
        if (this.streamTimer) {
            clearInterval(this.streamTimer);
            this.streamTimer = null;
        }
    }
    startActiveLoop() {
        if (this.activeTimer)
            return;
        this.eventBus.log('info', 'stream', 'Включён опрос активных матчей (/v1/matches/active, 30с)');
        void this.pollActiveMatches();
        this.activeTimer = setInterval(() => {
            void this.pollActiveMatches();
        }, ACTIVE_POLL_INTERVAL_MS);
    }
    stopActiveLoop() {
        if (this.activeTimer) {
            clearInterval(this.activeTimer);
            this.activeTimer = null;
        }
    }
    stop() {
        this.stopStreamLoop();
        this.stopActiveLoop();
    }
    // ---- Deadlock API HTTP helper with per-group Retry-After enforcement ----
    async deadlockFetchJson(pathAndQuery, options = false) {
        const useProxy = typeof options === 'boolean' ? options : Boolean(options.useProxy);
        const group = typeof options === 'object' && options.group
            ? options.group
            : classifyDeadlockEndpointGroup(pathAndQuery);
        if (this.isGroupRateLimited(group)) {
            return null;
        }
        if (this.stoppedByUser && (group === 'recent' || group === 'active')) {
            return null;
        }
        const parentSignal = group === 'recent' || group === 'active' || group === 'metadata'
            ? this.abortController?.signal
            : undefined;
        if (parentSignal?.aborted) {
            return null;
        }
        const url = `${DEADLOCK_API_BASE}${pathAndQuery}`;
        const headers = {
            Accept: 'application/json',
            'User-Agent': 'RefresherAnalytics/1.0',
        };
        try {
            let response;
            if (useProxy && this.proxyPool.httpSize() > 0) {
                response = (await this.proxyPool.fetchWithProxy(url, {
                    headers,
                    timeoutMs: 14_000,
                    signal: parentSignal,
                })).response;
            }
            else {
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), 14_000);
                const onAbort = () => controller.abort(parentSignal?.reason);
                if (parentSignal)
                    parentSignal.addEventListener('abort', onAbort, { once: true });
                try {
                    response = await undiciFetch(url, { headers, signal: controller.signal });
                }
                finally {
                    clearTimeout(timer);
                    if (parentSignal)
                        parentSignal.removeEventListener('abort', onAbort);
                }
            }
            if (response.status === 429 || response.status === 504) {
                const waitMs = parseRetryAfterMs(response.headers.get('retry-after'), 12_000);
                this.setGroupRetryAfter(group, waitMs);
                this.eventBus.log('warn', 'stream', `Deadlock API HTTP ${response.status} [${group}] на ${pathAndQuery} — пауза группы ${Math.ceil(waitMs / 1000)}с по Retry-After`);
                return null;
            }
            if (!response.ok) {
                this.eventBus.log('warn', 'stream', `Deadlock API HTTP ${response.status} [${group}] на ${pathAndQuery}`);
                return null;
            }
            return (await response.json());
        }
        catch (err) {
            if (parentSignal?.aborted || this.stoppedByUser) {
                return null;
            }
            this.eventBus.log('error', 'stream', `Сетевая ошибка Deadlock API [${group}] (${pathAndQuery}): ${err instanceof Error ? err.message : String(err)}`);
            return null;
        }
    }
    async ensureAssetsFresh(forceLoadFromCache = false) {
        const now = Date.now();
        if (!forceLoadFromCache && this.assetsLoadedAt > 0 && now - this.assetsLoadedAt < ASSET_CACHE_TTL_MS) {
            return;
        }
        const cachedHeroes = this.db.getAssetCache('deadlock_heroes', ASSET_CACHE_TTL_MS);
        const cachedRanks = this.db.getAssetCache('deadlock_ranks', ASSET_CACHE_TTL_MS);
        if (cachedHeroes && cachedHeroes.length > 0) {
            this.heroesMap = new Map(cachedHeroes.map((h) => [h.id, h]));
        }
        else {
            const rawHeroes = await this.deadlockFetchJson('/v1/assets/heroes', { group: 'assets' });
            if (Array.isArray(rawHeroes) && rawHeroes.length > 0) {
                const parsed = [];
                for (const h of rawHeroes) {
                    const id = Number(h.id ?? 0);
                    if (!id)
                        continue;
                    const images = (h.images ?? {});
                    parsed.push({
                        id,
                        name: String(h.name ?? `Hero #${id}`),
                        className: typeof h.class_name === 'string' ? h.class_name : undefined,
                        icon: images.icon_image_small_webp ??
                            images.icon_image_small ??
                            images.icon_hero_card_webp ??
                            images.icon_hero_card ??
                            undefined,
                    });
                }
                this.heroesMap = new Map(parsed.map((h) => [h.id, h]));
                this.db.setAssetCache('deadlock_heroes', parsed);
                this.eventBus.log('info', 'system', `Загружен справочник героев Deadlock: ${parsed.length} шт. (кэш 24ч)`);
            }
        }
        if (cachedRanks && cachedRanks.length > 0) {
            this.ranksMap = new Map(cachedRanks.map((r) => [r.tier, r]));
        }
        else {
            const rawRanks = await this.deadlockFetchJson('/v1/assets/ranks', { group: 'assets' });
            if (Array.isArray(rawRanks) && rawRanks.length > 0) {
                const parsed = [];
                for (const r of rawRanks) {
                    const tier = Number(r.tier ?? -1);
                    if (tier < 0)
                        continue;
                    const images = (r.images ?? {});
                    parsed.push({
                        tier,
                        name: String(r.name ?? DEFAULT_RANKS[tier]?.name ?? `Tier ${tier}`),
                        color: String(r.color ?? DEFAULT_RANKS[tier]?.color ?? '#64748b'),
                        image: images.large_webp ?? images.large ?? images.small_webp ?? images.small ?? undefined,
                    });
                }
                if (parsed.length > 0) {
                    this.ranksMap = new Map(parsed.map((r) => [r.tier, r]));
                    this.db.setAssetCache('deadlock_ranks', parsed);
                    this.eventBus.log('info', 'system', `Загружен справочник рангов Deadlock: ${parsed.length} тиров (кэш 24ч)`);
                }
            }
        }
        this.assetsLoadedAt = now;
    }
    // ---- Active Matches Tracker ----
    async pollActiveMatches() {
        if (this.pollingActive)
            return;
        if (this.stoppedByUser || this.isPausedByNoAccounts())
            return;
        if (this.isGroupRateLimited('active'))
            return;
        this.pollingActive = true;
        try {
            const activeList = await this.deadlockFetchJson('/v1/matches/active', { group: 'active' });
            if (!Array.isArray(activeList))
                return;
            const currentIds = new Set();
            for (const item of activeList) {
                const matchId = Number(item.match_id ?? 0);
                if (!matchId)
                    continue;
                currentIds.add(matchId);
                if (!this.trackedActiveMatches.has(matchId)) {
                    this.trackedActiveMatches.set(matchId, {
                        region: normalizeRegion(item.region_mode_parsed ?? item.region_mode),
                        mode: classifyMatchMode(item.match_mode_parsed ?? item.match_mode, item.game_mode_parsed ?? item.game_mode),
                        firstSeenAt: Date.now(),
                    });
                }
            }
            let newlyFinished = 0;
            for (const [matchId, meta] of this.trackedActiveMatches.entries()) {
                if (!currentIds.has(matchId)) {
                    this.trackedActiveMatches.delete(matchId);
                    if (!this.isMatchSeen(matchId)) {
                        this.finishedActiveQueue.push({ matchId, region: meta.region });
                        newlyFinished++;
                    }
                }
            }
            if (newlyFinished > 0) {
                this.eventBus.log('info', 'stream', `Активные матчи: зафиксировано завершение ${newlyFinished} матчей (в очереди метаданных: ${this.finishedActiveQueue.length})`);
            }
        }
        finally {
            this.pollingActive = false;
        }
    }
    // ---- Recently-Fetched Fast Decoupled Polling Cycle ----
    // Never awaits inventory valuation directly — enqueues high-priority tasks for the parallel worker pool!
    async pollRecentlyFetched() {
        if (this.pollingStream)
            return { matchesProcessed: 0, cardsEmitted: 0, queuedForEval: 0 };
        if (this.stoppedByUser || this.isPausedByNoAccounts()) {
            return { matchesProcessed: 0, cardsEmitted: 0, queuedForEval: 0 };
        }
        if (this.isGroupRateLimited('recent'))
            return { matchesProcessed: 0, cardsEmitted: 0, queuedForEval: 0 };
        const pollSignal = this.abortController?.signal;
        const isCancelled = () => this.stoppedByUser || this.isPausedByNoAccounts() || Boolean(pollSignal?.aborted);
        this.pollingStream = true;
        this.lastStreamPollAt = Date.now();
        let matchesProcessed = 0;
        let queuedForEval = 0;
        try {
            await this.ensureAssetsFresh();
            if (isCancelled())
                return { matchesProcessed: 0, cardsEmitted: 0, queuedForEval: 0 };
            this.pruneDedupCache();
            this.pruneContextCache();
            const settings = this.db.getSettings();
            const rawRecent = await this.deadlockFetchJson('/v1/matches/recently-fetched', { group: 'recent' });
            if (!Array.isArray(rawRecent) || isCancelled()) {
                return { matchesProcessed: 0, cardsEmitted: 0, queuedForEval: 0 };
            }
            const nowMs = Date.now();
            const candidates = [];
            const candidateIds = new Set();
            let skippedDedup = 0;
            let skippedStale = 0;
            let skippedMode = 0;
            let skippedRank = 0;
            let skippedRegion = 0;
            const recordFilterReject = (reason) => {
                if (!reason)
                    return;
                if (reason.startsWith('stale:') || reason === 'future_timestamp')
                    skippedStale++;
                else if (reason === 'excluded_mode' || reason.startsWith('mode_disabled:'))
                    skippedMode++;
                else if (reason.startsWith('rank_out_of_range:') || reason === 'unranked_badge_excluded')
                    skippedRank++;
                else if (reason.startsWith('region_disabled:') || reason === 'unknown_region_excluded')
                    skippedRegion++;
                else
                    skippedStale++;
            };
            const formatBreakdown = (acceptedCount) => `Опрос recently-fetched: получено ${rawRecent.length} матчей (дубли: ${skippedDedup}, старые: ${skippedStale}, режим: ${skippedMode}, ранг: ${skippedRank}, регион: ${skippedRegion}, принято: ${acceptedCount})`;
            // Step 1: Coarse pre-metadata filter (dedup, excluded/disabled modes, stale timestamps ONLY).
            // Do NOT reject matches missing average_badge or region before /metadata enrichment!
            for (const item of rawRecent) {
                const parsed = parseNormalizedMatch(item);
                if (!parsed)
                    continue;
                if (this.isMatchSeen(parsed.matchId) || candidateIds.has(parsed.matchId)) {
                    skippedDedup++;
                    continue;
                }
                const activeMeta = this.trackedActiveMatches.get(parsed.matchId);
                if (parsed.region === 'Unknown' && activeMeta && activeMeta.region !== 'Unknown') {
                    parsed.region = activeMeta.region;
                }
                const preCheck = passesPreMetadataFilter(parsed, settings, nowMs);
                if (!preCheck.ok) {
                    recordFilterReject(preCheck.reason);
                    continue;
                }
                candidates.push(parsed);
                candidateIds.add(parsed.matchId);
            }
            // Pull ALL newly-finished active matches (no artificial cap of 4)
            const finishedFromActive = [];
            while (this.finishedActiveQueue.length > 0) {
                const next = this.finishedActiveQueue.shift();
                if (!this.isMatchSeen(next.matchId) && !candidateIds.has(next.matchId)) {
                    finishedFromActive.push(next);
                    candidateIds.add(next.matchId);
                }
            }
            if (candidates.length === 0 && finishedFromActive.length === 0) {
                this.eventBus.log('info', 'stream', formatBreakdown(0));
                return { matchesProcessed: 0, cardsEmitted: 0, queuedForEval: 0 };
            }
            // Step 2: Enrich metadata in batches of 25 (respecting 'metadata' group Retry-After independently)
            const needBatchIds = [
                ...candidates.filter((c) => c.needsEnrichment || c.rankTier === 0).map((c) => c.matchId),
                ...finishedFromActive.map((f) => f.matchId),
            ];
            const enrichedMap = new Map();
            if (needBatchIds.length > 0 && !this.isGroupRateLimited('metadata')) {
                const batchMatches = await this.fetchBatchMetadata(needBatchIds);
                for (const m of batchMatches) {
                    enrichedMap.set(m.matchId, m);
                }
                // Single-match fallback for a few missing/incomplete matches
                const missingIds = needBatchIds.filter((id) => !enrichedMap.has(id) || enrichedMap.get(id).needsEnrichment);
                for (const mid of missingIds.slice(0, 6)) {
                    if (this.isGroupRateLimited('metadata') || isCancelled())
                        break;
                    const single = await this.fetchSingleMatchMetadata(mid);
                    if (single)
                        enrichedMap.set(mid, single);
                }
            }
            if (isCancelled())
                return { matchesProcessed: 0, cardsEmitted: 0, queuedForEval: 0 };
            // Step 3: Merge enriched metadata and run FULL passesMatchFilters() now that badge/region are populated
            const readyMatches = [];
            for (const c of candidates) {
                const enriched = enrichedMap.get(c.matchId);
                const merged = enriched ? this.mergeMatchData(c, enriched) : c;
                const postCheck = passesMatchFilters(merged, settings, nowMs);
                if (!postCheck.ok) {
                    // Mark seen if rank/mode definitively fails so we don't keep fetching its metadata
                    this.markMatchSeen(merged.matchId);
                    recordFilterReject(postCheck.reason);
                    continue;
                }
                readyMatches.push(merged);
            }
            for (const f of finishedFromActive) {
                const enriched = enrichedMap.get(f.matchId);
                if (!enriched)
                    continue;
                if (enriched.region === 'Unknown' && f.region !== 'Unknown') {
                    enriched.region = f.region;
                }
                const postCheck = passesMatchFilters(enriched, settings, nowMs);
                if (!postCheck.ok) {
                    this.markMatchSeen(enriched.matchId);
                    recordFilterReject(postCheck.reason);
                    continue;
                }
                readyMatches.push(enriched);
            }
            for (const match of readyMatches) {
                this.markMatchSeen(match.matchId);
                if (match.mode) {
                    this.db.recordAnalytics('match_seen', match.mode, 'match_stream', 1);
                }
            }
            matchesProcessed = readyMatches.length;
            if (matchesProcessed === 0) {
                this.eventBus.log('info', 'stream', formatBreakdown(0));
                return { matchesProcessed: 0, cardsEmitted: 0, queuedForEval: 0 };
            }
            // Step 4: Batch Steam GetPlayerSummaries (chunks of 100 inside steamClient)
            const allSteamIds = [];
            const accountToSteam = new Map();
            for (const match of readyMatches) {
                for (const p of match.players) {
                    try {
                        const sid = accountIdToSteamId64(p.accountId);
                        accountToSteam.set(p.accountId, sid);
                        allSteamIds.push(sid);
                    }
                    catch {
                        // Invalid account_id
                    }
                }
            }
            let summaries = new Map();
            if (settings.steamApiKey.trim()) {
                try {
                    summaries = await this.steamClient.getPlayerSummaries(allSteamIds, settings.steamApiKey);
                }
                catch (err) {
                    this.eventBus.log('error', 'steam', `Ошибка Steam GetPlayerSummaries: ${err instanceof Error ? err.message : String(err)}`);
                }
            }
            else {
                this.eventBus.log('warn', 'steam', 'Steam Web API ключ не указан — игроки сохранены в radar_pool без Steam-профилей');
            }
            // Step 5 & 6: Upsert into radar_pool & enqueue high-priority evaluation tasks (NON-BLOCKING!)
            const tasksToEnqueue = [];
            const queuedAccountsInTick = new Set();
            let totalPublic = 0;
            let skippedCachedOrCooldown = 0;
            for (const match of readyMatches) {
                if (!match.mode)
                    continue;
                if (match.region === 'Unknown') {
                    const inferred = inferMatchRegionFromSummaries(match.players, summaries, accountToSteam);
                    if (inferred !== 'Unknown') {
                        match.region = inferred;
                    }
                }
                const roster = this.buildRoster(match, summaries);
                for (const player of match.players) {
                    const steamId64 = accountToSteam.get(player.accountId);
                    if (!steamId64)
                        continue;
                    const summary = summaries.get(steamId64);
                    const playerRegion = match.region !== 'Unknown'
                        ? match.region
                        : normalizeRegion(null, summary?.loccountrycode);
                    if (playerRegion !== 'Unknown' && !settings.regions[playerRegion]) {
                        continue;
                    }
                    const teammateIds = match.players
                        .filter((other) => other.team === player.team && other.accountId !== player.accountId)
                        .map((other) => other.accountId);
                    const visibilityState = summary?.communityvisibilitystate ?? 0;
                    this.db.upsertRadarPlayer({
                        accountId: player.accountId,
                        steamId64,
                        personaName: summary?.personaname,
                        avatarFull: summary?.avatarfull,
                        rankTier: match.rankTier,
                        lastMode: match.mode,
                        region: playerRegion,
                        lastMatchId: match.matchId,
                        lastTeammatesJson: JSON.stringify(teammateIds),
                        lastGameId: summary?.gameid ?? null,
                        personaState: summary?.personastate ?? 0,
                        locCountryCode: summary?.loccountrycode ?? null,
                        visibilityState,
                        source: 'match_stream',
                    });
                    if (!summary || !isPublicSteamProfile(summary)) {
                        continue;
                    }
                    totalPublic++;
                    const ctx = {
                        accountId: player.accountId,
                        steamId64,
                        summary,
                        matchId: match.matchId,
                        matchMode: match.mode,
                        matchEndTimeMs: match.endTimeMs,
                        matchDurationS: match.durationS,
                        rankBadge: match.badge,
                        rankTier: match.rankTier,
                        region: playerRegion,
                        heroId: player.heroId,
                        kills: player.kills,
                        deaths: player.deaths,
                        assists: player.assists,
                        team: player.team,
                        winningTeam: match.winningTeam,
                        roster,
                        enqueuedAt: Date.now(),
                    };
                    this.recentPlayerContexts.set(player.accountId, ctx);
                    if (queuedAccountsInTick.has(player.accountId))
                        continue;
                    // Check valid cache / error cooldown before enqueueing
                    const dbRow = this.db.getRadarPlayerByAccountId(player.accountId);
                    const onDbCooldown = Boolean(dbRow?.nextEvalAt && dbRow.nextEvalAt > nowMs);
                    if (onDbCooldown || this.valuationEngine.isOnErrorCooldown(steamId64, nowMs)) {
                        skippedCachedOrCooldown++;
                        continue;
                    }
                    const cached = this.db.getCachedValuation(steamId64, nowMs);
                    if (cached && cached.status !== 'error') {
                        // If cached profile already passed threshold, still enqueue so stream can emit fresh match card immediately without network calls
                        if (dbRow?.passedThreshold) {
                            queuedAccountsInTick.add(player.accountId);
                            tasksToEnqueue.push(ctx);
                        }
                        else {
                            skippedCachedOrCooldown++;
                        }
                        continue;
                    }
                    queuedAccountsInTick.add(player.accountId);
                    tasksToEnqueue.push(ctx);
                }
            }
            if (isCancelled())
                return { matchesProcessed: 0, cardsEmitted: 0, queuedForEval: 0 };
            queuedForEval = tasksToEnqueue.length;
            if (tasksToEnqueue.length > 0 && this.streamEnqueueListener) {
                this.streamEnqueueListener(tasksToEnqueue);
            }
            this.eventBus.log('info', 'stream', `${formatBreakdown(matchesProcessed)} · публичных ${totalPublic}, в очередь оценки: ${queuedForEval} (в кэше/КД: ${skippedCachedOrCooldown})`);
            this.eventBus.broadcast('pool_stats', this.db.getRadarPoolStats());
            this.eventBus.broadcast('analytics', this.db.getAnalyticsSnapshot(this.getRanksList()));
            return { matchesProcessed, cardsEmitted: 0, queuedForEval };
        }
        finally {
            this.pollingStream = false;
        }
    }
    // ---- Metadata & Player History Endpoints ----
    async fetchBatchMetadata(matchIds) {
        const cleanIds = Array.from(new Set(matchIds.filter((id) => id > 0)));
        if (cleanIds.length === 0)
            return [];
        const results = [];
        for (let i = 0; i < cleanIds.length; i += 25) {
            if (this.isGroupRateLimited('metadata'))
                break;
            const slice = cleanIds.slice(i, i + 25);
            const q = `/v1/matches/metadata?match_ids=${slice.join(',')}&include_info=true&include_more_info=true&include_player_info=true&include_player_kda=true`;
            const raw = await this.deadlockFetchJson(q, {
                group: 'metadata',
            });
            if (!Array.isArray(raw))
                continue;
            for (const item of raw) {
                const parsed = parseNormalizedMatch(item);
                if (parsed)
                    results.push(parsed);
            }
        }
        return results;
    }
    async fetchSingleMatchMetadata(matchId) {
        if (!matchId || matchId <= 0)
            return null;
        const raw = await this.deadlockFetchJson(`/v1/matches/${matchId}/metadata`, { group: 'metadata' });
        if (!raw)
            return null;
        return parseNormalizedMatch(raw);
    }
    async fetchPlayerMatchHistory(accountId) {
        const raw = await this.deadlockFetchJson(`/v1/players/${accountId}/match-history`, { group: 'players' });
        if (!Array.isArray(raw))
            return [];
        const items = [];
        for (const r of raw) {
            const matchId = Number(r.match_id ?? 0);
            if (!matchId)
                continue;
            const badge = Number(r.ranked_display_badge ?? r.average_badge ?? 0) || 0;
            items.push({
                accountId: Number(r.account_id ?? accountId),
                matchId,
                heroId: Number(r.hero_id ?? 0) || 0,
                startTimeSec: parseUnixTimestampSec(r.start_time),
                durationS: Number(r.match_duration_s ?? r.duration_s ?? 0) || 0,
                mode: classifyMatchMode(r.match_mode, r.game_mode),
                team: parseTeamNumber(r.player_team ?? r.team) ?? 0,
                kills: Number(r.player_kills ?? r.kills ?? 0) || 0,
                deaths: Number(r.player_deaths ?? r.deaths ?? 0) || 0,
                assists: Number(r.player_assists ?? r.assists ?? 0) || 0,
                badge,
                rankTier: badge > 0 ? Math.floor(badge / 10) : 0,
                outcome: Number(r.player_match_outcome ?? 0) || 0,
            });
        }
        return items;
    }
    async fetchPlayerMateStats(accountId) {
        const raw = await this.deadlockFetchJson(`/v1/players/${accountId}/mate-stats?min_matches_played=2`, { group: 'players' });
        if (!Array.isArray(raw))
            return [];
        const items = [];
        for (const r of raw) {
            const mateId = Number(r.mate_id ?? 0);
            if (!mateId)
                continue;
            items.push({
                mateId,
                wins: Number(r.wins ?? 0) || 0,
                matchesPlayed: Number(r.matches_played ?? 0) || 0,
                matches: Array.isArray(r.matches) ? r.matches.map((m) => Number(m)).filter(Boolean) : [],
            });
        }
        return items;
    }
    buildRoster(match, summaries) {
        return match.players.map((p) => {
            let steamId64 = '';
            try {
                steamId64 = accountIdToSteamId64(p.accountId);
            }
            catch {
                steamId64 = '';
            }
            const summary = steamId64 ? summaries.get(steamId64) : undefined;
            const hero = this.getHero(p.heroId);
            return {
                accountId: p.accountId,
                steamId64,
                personaName: summary?.personaname ?? `ID ${p.accountId}`,
                avatar: summary?.avatarfull,
                team: p.team,
                heroId: p.heroId,
                heroName: hero.name,
                heroIcon: hero.icon,
                kills: p.kills,
                deaths: p.deaths,
                assists: p.assists,
                party: p.party,
                netWorth: p.netWorth,
            };
        });
    }
    mergeMatchData(base, enriched) {
        return {
            ...base,
            startTimeSec: enriched.startTimeSec || base.startTimeSec,
            durationS: enriched.durationS || base.durationS,
            endTimeMs: enriched.endTimeMs || base.endTimeMs,
            mode: enriched.mode ?? base.mode,
            badge: enriched.badge > 0 ? enriched.badge : base.badge,
            rankTier: enriched.rankTier > 0 ? enriched.rankTier : base.rankTier,
            region: enriched.region !== 'Unknown' ? enriched.region : base.region,
            winningTeam: enriched.winningTeam ?? base.winningTeam,
            players: enriched.players.length > 0 ? enriched.players : base.players,
            needsEnrichment: enriched.needsEnrichment,
        };
    }
    isMatchSeen(matchId) {
        const ts = this.seenMatches.get(matchId);
        if (!ts)
            return false;
        if (Date.now() - ts > MATCH_DEDUP_TTL_MS) {
            this.seenMatches.delete(matchId);
            return false;
        }
        return true;
    }
    markMatchSeen(matchId) {
        const now = Date.now();
        this.seenMatches.set(matchId, now);
        this.db.markMatchSeen(matchId, now);
    }
    pruneDedupCache() {
        const cutoff = Date.now() - MATCH_DEDUP_TTL_MS;
        for (const [id, ts] of this.seenMatches.entries()) {
            if (ts < cutoff)
                this.seenMatches.delete(id);
        }
        this.db.pruneSeenMatches(MATCH_DEDUP_TTL_MS);
    }
    pruneContextCache() {
        const cutoff = Date.now() - STREAM_CONTEXT_TTL_MS;
        for (const [id, ctx] of this.recentPlayerContexts.entries()) {
            if (ctx.enqueuedAt < cutoff)
                this.recentPlayerContexts.delete(id);
        }
    }
}
