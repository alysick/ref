import { DEADLOCK_APP_ID, } from '../shared/types.js';
import { computeMatchEndTimeMs, inferMatchRegionFromSummaries, normalizeRegion, } from './deadlockProducer.js';
import { accountIdToSteamId64, isPublicSteamProfile, parseSteamLookupQuery, parseSteamOrAccountIdentifiers, steamId64ToAccountId, } from './steamClient.js';
import { evaluateInventoryThreshold } from './valuationEngine.js';
const RADAR_TRIGGER_COOLDOWN_MS = 12 * 60 * 60 * 1000; // 12 hours
const WORKER_PUMP_INTERVAL_MS = 2_000; // Continuous pump every 2s + immediate trigger on enqueue
const ENRICH_WORKER_INTERVAL_MS = 45_000;
const ERROR_RETRY_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes
export function detectOnlineRadarTransition(prevGameId, currGameId, currPersonaState) {
    if (prevGameId === DEADLOCK_APP_ID && currGameId !== DEADLOCK_APP_ID && currPersonaState !== 0) {
        return 'exited_deadlock';
    }
    if (prevGameId !== DEADLOCK_APP_ID && currGameId === DEADLOCK_APP_ID) {
        return 'entered_deadlock';
    }
    return null;
}
export function isRadarCooldownActive(lastTriggerAt, nowMs = Date.now(), cooldownMs = RADAR_TRIGGER_COOLDOWN_MS) {
    if (!lastTriggerAt)
        return false;
    return nowMs - lastTriggerAt < cooldownMs;
}
/**
 * Determines if a radar_pool row should be skipped by the background evaluation worker:
 * - currently in flight
 * - on 5m error cooldown (nextEvalAt > now)
 * - known private visibility_state (not 0 and not 3)
 * - already evaluated ('ok'/'empty'/'private') within valid cache TTL
 */
export function shouldSkipPoolEvaluation(row, settings, opts = {}) {
    const now = opts.nowMs ?? Date.now();
    if (opts.isInFlight)
        return { skip: true, reason: 'in_flight' };
    if (row.nextEvalAt && row.nextEvalAt > now)
        return { skip: true, reason: 'error_cooldown' };
    const vis = row.visibilityState ?? 0;
    if (vis !== 0 && vis !== 3) {
        return { skip: true, reason: 'private_profile' };
    }
    if (row.inventoryCheckedAt) {
        if (row.valuationStatus === 'ok') {
            const ttlMs = Math.min(6, Math.max(3, settings.valuedCacheHours || 4)) * 3600_000;
            if (now - row.inventoryCheckedAt < ttlMs) {
                return { skip: true, reason: 'valid_cache_ok' };
            }
        }
        else if (row.valuationStatus === 'empty' || row.valuationStatus === 'private') {
            const ttlMs = Math.min(48, Math.max(6, settings.emptyPrivateCacheHours || 18)) * 3600_000;
            if (now - row.inventoryCheckedAt < ttlMs) {
                return { skip: true, reason: 'valid_cache_empty_private' };
            }
        }
    }
    return { skip: false };
}
export class DeadlockRadar {
    db;
    producer;
    steamClient;
    valuationEngine;
    eventBus;
    monitorTimer = null;
    workerPumpTimer = null;
    enrichWorkerTimer = null;
    monitoringInProgress = false;
    enrichingInProgress = false;
    pumpingPool = false;
    lastRadarPollAt = null;
    // Priority 1: Fresh players from match_stream with full match context
    streamQueue = [];
    streamQueuedSet = new Set();
    // Active workers currently executing (steamId64)
    activeWorkerSteamIds = new Set();
    lastBroadcastAt = 0;
    // Hook for Steam account dispatcher when a profile passes threshold & emits a card
    passedListeners = new Set();
    pauseChecker;
    workerAbortController = null;
    searchCancelled = false;
    constructor(db, producer, steamClient, valuationEngine, eventBus) {
        this.db = db;
        this.producer = producer;
        this.steamClient = steamClient;
        this.valuationEngine = valuationEngine;
        this.eventBus = eventBus;
        // Wire producer's decoupled stream enqueue directly into high-priority queue
        this.producer.setStreamEnqueueListener((tasks) => {
            this.enqueueStreamTasks(tasks);
        });
    }
    onPlayerPassedThreshold(listener) {
        this.passedListeners.add(listener);
        return () => this.passedListeners.delete(listener);
    }
    setPauseChecker(fn) {
        this.pauseChecker = fn;
    }
    isPausedByNoAccounts() {
        return Boolean(this.pauseChecker?.());
    }
    notifyPassedListeners(card) {
        for (const listener of this.passedListeners) {
            try {
                listener(card);
            }
            catch {
                // Keep pipeline resilient against listener failures
            }
        }
    }
    enqueueStreamTasks(tasks) {
        if (this.searchCancelled || this.isPausedByNoAccounts())
            return 0;
        let added = 0;
        for (const task of tasks) {
            if (this.streamQueuedSet.has(task.steamId64) || this.activeWorkerSteamIds.has(task.steamId64)) {
                continue;
            }
            this.streamQueuedSet.add(task.steamId64);
            this.streamQueue.push(task);
            added++;
        }
        if (added > 0) {
            void this.pumpWorkers();
        }
        return added;
    }
    getStreamQueueDepth() {
        return this.streamQueue.length + this.activeWorkerSteamIds.size;
    }
    clearStreamQueue(reason) {
        const dropped = this.streamQueue.length;
        if (dropped === 0 && this.streamQueuedSet.size === 0)
            return 0;
        this.streamQueue = [];
        this.streamQueuedSet.clear();
        if (dropped > 0) {
            this.eventBus.log('info', 'valuation', `Очередь оценки свежих матчей очищена (сброшено: ${dropped}${reason ? ` · ${reason}` : ''})`);
        }
        return dropped;
    }
    /**
     * Aborts all in-flight valuation requests and clears queued stream tasks WITHOUT stopping timers
     * (used when auto-pausing due to zero free accounts so work resumes immediately once one frees up).
     */
    abortInFlightAndClearQueues(reason) {
        this.workerAbortController?.abort();
        this.workerAbortController = new AbortController();
        this.clearStreamQueue(reason);
    }
    /**
     * Hard stop when user turns search OFF: cancels active AbortController, clears queues, and stops worker pump timer.
     */
    cancelActiveSearch(reason = 'Поиск остановлен') {
        this.searchCancelled = true;
        this.workerAbortController?.abort();
        this.workerAbortController = null;
        this.clearStreamQueue(reason);
        if (this.workerPumpTimer) {
            clearInterval(this.workerPumpTimer);
            this.workerPumpTimer = null;
        }
    }
    isSearchCancelled() {
        return this.searchCancelled;
    }
    getStatusSnapshot() {
        return {
            onlineRadarActive: this.monitorTimer !== null,
            radarEnrichActive: this.enrichWorkerTimer !== null,
            lastRadarPollAt: this.lastRadarPollAt,
            streamQueueDepth: this.getStreamQueueDepth(),
        };
    }
    applySettings(settings) {
        const enrichActive = process.env.RADAR_ENRICH_ENABLED === 'true';
        const anyActive = settings.matchStreamEnabled || settings.onlineRadarEnabled || enrichActive;
        if (!anyActive) {
            this.cancelActiveSearch('Поиск остановлен');
            this.stopOnlineMonitor();
            this.stopEnrichWorker();
            return;
        }
        this.searchCancelled = false;
        if (!this.workerAbortController || this.workerAbortController.signal.aborted) {
            this.workerAbortController = new AbortController();
        }
        this.startWorkerPump();
        if (!settings.matchStreamEnabled) {
            this.clearStreamQueue('Поток матчей остановлен');
        }
        if (settings.onlineRadarEnabled) {
            this.startOnlineMonitor(settings.onlineRadarIntervalSec);
        }
        else {
            this.stopOnlineMonitor();
        }
        if (enrichActive) {
            this.startEnrichWorker();
        }
        else {
            this.stopEnrichWorker();
        }
    }
    stop() {
        this.cancelActiveSearch('Сервер остановлен');
        this.stopOnlineMonitor();
        this.stopEnrichWorker();
    }
    // ---- Direct SteamID / Profile URL Lookup (no threshold/rank/region/age filtering) ----
    async lookupPlayerByQuery(rawQuery, opts = {}) {
        const parsed = parseSteamLookupQuery(rawQuery);
        if (!parsed) {
            throw new Error('Неверный формат SteamID, account_id или ссылки Steam');
        }
        const settings = this.db.getSettings();
        let steamId64;
        let accountId;
        if (parsed.type === 'vanity') {
            if (!settings.steamApiKey.trim()) {
                throw new Error('Для поиска по ссылке /id/... требуется Steam Web API ключ в Настройках');
            }
            const resolved = await this.steamClient.resolveVanityUrl(parsed.vanity, settings.steamApiKey);
            if (!resolved) {
                throw new Error(`Профиль Steam "${parsed.vanity}" не найден`);
            }
            steamId64 = resolved;
            accountId = steamId64ToAccountId(resolved);
        }
        else {
            steamId64 = parsed.steamId64;
            accountId = parsed.accountId;
        }
        const existingFeed = this.db.getLatestFeedCardForSteamId(steamId64);
        const poolRow = this.db.getRadarPlayerBySteamId64(steamId64);
        // Pull fresh Steam online presence if Steam API key is configured
        let summary;
        if (!opts.skipNetwork && settings.steamApiKey.trim()) {
            try {
                const summaries = await this.steamClient.getPlayerSummaries([steamId64], settings.steamApiKey);
                summary = summaries.get(steamId64);
            }
            catch {
                // Best-effort presence refresh
            }
        }
        // If player is already present in feed -> return up-to-date card with fresh presence
        if (existingFeed) {
            const updatedCard = {
                ...existingFeed,
                personaName: summary?.personaname || existingFeed.personaName,
                avatarFull: summary?.avatarfull || existingFeed.avatarFull,
                profileUrl: summary?.profileurl || existingFeed.profileUrl,
                personaState: summary?.personastate ?? existingFeed.personaState,
                gameId: summary ? summary.gameid : existingFeed.gameId,
                locCountryCode: summary?.loccountrycode ?? existingFeed.locCountryCode,
            };
            if (summary) {
                this.db.updateRadarPlayerOnlineState(accountId, summary.gameid, summary.personastate, summary.personaname, summary.avatarfull, summary.loccountrycode, summary.communityvisibilitystate);
            }
            return {
                card: updatedCard,
                foundIn: 'feed',
                steamId64,
                accountId,
            };
        }
        // Not in feed yet -> evaluate inventory + fetch latest Deadlock match + roster (NO threshold/rank/region/age filtering!)
        let cs2Usd = poolRow?.cs2Usd ?? 0;
        let dotaUsd = poolRow?.dotaUsd ?? 0;
        let rustUsd = poolRow?.rustUsd ?? 0;
        let totalUsd = poolRow?.totalUsd ?? 0;
        let valuationProvider = poolRow ? 'radar_pool' : 'none';
        if (!opts.skipNetwork) {
            const val = await this.valuationEngine.evaluateProfile(steamId64, settings);
            if (val.status !== 'error') {
                cs2Usd = val.cs2Usd;
                dotaUsd = val.dotaUsd;
                rustUsd = val.rustUsd;
                totalUsd = val.totalUsd;
                valuationProvider = val.provider;
            }
        }
        let matchId = poolRow?.lastMatchId ?? 0;
        let matchMode = poolRow?.lastMode || 'Unranked';
        let matchEndTimeMs = poolRow?.updatedAt ?? Date.now();
        let matchDurationS = 0;
        let rankBadge = (poolRow?.rankTier ?? 0) * 10;
        let rankTier = poolRow?.rankTier ?? 0;
        let heroId = 0;
        let kills = 0;
        let deaths = 0;
        let assists = 0;
        let team = 0;
        let winningTeam = null;
        let roster = [];
        let region = normalizeRegion(poolRow?.region, summary?.loccountrycode ?? poolRow?.locCountryCode);
        if (!opts.skipNetwork) {
            try {
                const history = await this.producer.fetchPlayerMatchHistory(accountId);
                const latest = history[0];
                if (latest) {
                    matchId = latest.matchId;
                    if (latest.mode)
                        matchMode = latest.mode;
                    matchEndTimeMs = computeMatchEndTimeMs(latest.startTimeSec, latest.durationS);
                    matchDurationS = latest.durationS;
                    if (latest.rankTier > 0) {
                        rankTier = latest.rankTier;
                        rankBadge = latest.badge;
                    }
                    heroId = latest.heroId;
                    kills = latest.kills;
                    deaths = latest.deaths;
                    assists = latest.assists;
                    team = latest.team;
                    const enriched = await this.producer.fetchSingleMatchMetadata(matchId);
                    if (enriched) {
                        const matchSteamIds = enriched.players
                            .map((p) => {
                            try {
                                return accountIdToSteamId64(p.accountId);
                            }
                            catch {
                                return '';
                            }
                        })
                            .filter(Boolean);
                        const matchSummaries = settings.steamApiKey.trim()
                            ? await this.steamClient
                                .getPlayerSummaries(matchSteamIds, settings.steamApiKey)
                                .catch(() => new Map())
                            : new Map();
                        roster = this.producer.buildRoster(enriched, matchSummaries);
                        winningTeam = enriched.winningTeam;
                        if (enriched.mode)
                            matchMode = enriched.mode;
                        if (enriched.rankTier > 0) {
                            rankTier = enriched.rankTier;
                            rankBadge = enriched.badge;
                        }
                        if (enriched.region !== 'Unknown') {
                            region = enriched.region;
                        }
                        else if (matchSummaries.size > 0) {
                            const inferred = inferMatchRegionFromSummaries(enriched.players, matchSummaries, undefined, summary?.loccountrycode);
                            if (inferred !== 'Unknown')
                                region = inferred;
                        }
                        if (enriched.endTimeMs > 0)
                            matchEndTimeMs = enriched.endTimeMs;
                        if (enriched.durationS > 0)
                            matchDurationS = enriched.durationS;
                        const selfEntry = enriched.players.find((p) => p.accountId === accountId);
                        if (selfEntry) {
                            heroId = selfEntry.heroId;
                            kills = selfEntry.kills;
                            deaths = selfEntry.deaths;
                            assists = selfEntry.assists;
                            team = selfEntry.team;
                        }
                    }
                }
            }
            catch {
                // Best-effort Deadlock match history lookup
            }
        }
        const rankInfo = this.producer.getRank(rankTier);
        const heroInfo = this.producer.getHero(heroId);
        const personaName = summary?.personaname || poolRow?.personaName || `Player_${steamId64.slice(-4)}`;
        const avatarFull = summary?.avatarfull || poolRow?.avatarFull || '';
        this.db.upsertRadarPlayer({
            accountId,
            steamId64,
            personaName,
            avatarFull,
            rankTier,
            lastMode: matchMode,
            region,
            totalUsd,
            cs2Usd,
            dotaUsd,
            rustUsd,
            lastMatchId: matchId || null,
            lastGameId: summary?.gameid ?? poolRow?.lastGameId ?? null,
            personaState: summary?.personastate ?? poolRow?.personaState ?? 0,
            locCountryCode: summary?.loccountrycode ?? poolRow?.locCountryCode ?? null,
            visibilityState: summary?.communityvisibilitystate ?? poolRow?.visibilityState ?? 0,
            source: poolRow?.source ?? 'manual_lookup',
        });
        const card = this.db.insertFeedCard({
            accountId,
            steamId64,
            personaName,
            avatarFull,
            profileUrl: summary?.profileurl || `https://steamcommunity.com/profiles/${steamId64}/`,
            personaState: summary?.personastate ?? poolRow?.personaState ?? 0,
            gameId: summary?.gameid ?? poolRow?.lastGameId ?? null,
            locCountryCode: summary?.loccountrycode ?? poolRow?.locCountryCode ?? null,
            source: 'match_stream',
            radarEvent: null,
            matchId,
            matchMode,
            matchEndTimeMs,
            matchDurationS,
            rankBadge,
            rankTier,
            rankName: rankInfo.name,
            rankColor: rankInfo.color,
            rankImage: rankInfo.image,
            region,
            heroId,
            heroName: heroInfo.name,
            heroIcon: heroInfo.icon,
            kills,
            deaths,
            assists,
            team,
            winningTeam,
            cs2Usd,
            dotaUsd,
            rustUsd,
            totalUsd,
            valuationProvider,
            roster,
            note: '',
            createdAt: Date.now(),
        });
        this.eventBus.log('info', 'stream', `Поиск по SteamID: ${personaName} (${steamId64}, $${totalUsd.toFixed(0)}, матч #${matchId || '—'})`);
        return {
            card,
            foundIn: poolRow ? 'radar_pool' : 'live',
            steamId64,
            accountId,
        };
    }
    // ---- Import list of account_id / steamId64 into radar_pool ----
    async importIdentifiers(rawText, options = {}) {
        const parsed = parseSteamOrAccountIdentifiers(rawText);
        if (parsed.length === 0) {
            return { imported: 0, resolvedSteam: 0, enrichedMates: 0 };
        }
        const settings = this.db.getSettings();
        let summaries = new Map();
        if (settings.steamApiKey.trim()) {
            try {
                summaries = await this.steamClient.getPlayerSummaries(parsed.map((p) => p.steamId64), settings.steamApiKey);
            }
            catch (err) {
                this.eventBus.log('warn', 'radar', `Импорт: не удалось запросить Steam summaries: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        for (const item of parsed) {
            const s = summaries.get(item.steamId64);
            this.db.upsertRadarPlayer({
                accountId: item.accountId,
                steamId64: item.steamId64,
                personaName: s?.personaname,
                avatarFull: s?.avatarfull,
                region: normalizeRegion(null, s?.loccountrycode),
                lastGameId: s?.gameid ?? null,
                personaState: s?.personastate ?? 0,
                locCountryCode: s?.loccountrycode ?? null,
                visibilityState: s?.communityvisibilitystate ?? 0,
                source: 'manual_import',
            });
        }
        let enrichedMates = 0;
        if (options.enrich) {
            for (const item of parsed.slice(0, 10)) {
                const added = await this.enrichSinglePlayer(item.accountId);
                enrichedMates += added;
            }
        }
        this.eventBus.log('success', 'radar', `Импортировано в radar_pool: ${parsed.length} профилей (Steam: ${summaries.size}${enrichedMates > 0 ? `, найдено тиммейтов: ${enrichedMates}` : ''})`);
        this.eventBus.broadcast('pool_stats', this.db.getRadarPoolStats());
        void this.pumpWorkers();
        return {
            imported: parsed.length,
            resolvedSteam: summaries.size,
            enrichedMates,
        };
    }
    // ---- Continuous Parallel Valuation Worker Pool ----
    startWorkerPump() {
        if (this.workerPumpTimer)
            return;
        this.workerPumpTimer = setInterval(() => {
            void this.pumpWorkers();
        }, WORKER_PUMP_INTERVAL_MS);
    }
    async pumpWorkers() {
        if (this.pumpingPool)
            return;
        if (this.searchCancelled || this.isPausedByNoAccounts())
            return;
        const settings = this.db.getSettings();
        const hasStreamWork = this.streamQueue.length > 0;
        const backgroundActive = settings.matchStreamEnabled || settings.onlineRadarEnabled || process.env.RADAR_ENRICH_ENABLED === 'true';
        if (!hasStreamWork && !backgroundActive)
            return;
        this.pumpingPool = true;
        try {
            const maxWorkers = Math.max(2, this.valuationEngine.limiter.getCurrentConcurrency());
            // Priority 1: Drain high-priority fresh match_stream tasks immediately up to maxWorkers
            const pumpNow = Date.now();
            const maxAgeMs = Math.max(1, settings.maxMatchAgeMinutes || 10) * 60_000;
            while (this.activeWorkerSteamIds.size < maxWorkers && this.streamQueue.length > 0) {
                const task = this.streamQueue.shift();
                this.streamQueuedSet.delete(task.steamId64);
                if (this.activeWorkerSteamIds.has(task.steamId64) ||
                    this.valuationEngine.isInFlight(task.steamId64)) {
                    continue;
                }
                const isStillFresh = task.matchEndTimeMs > 0 && pumpNow - task.matchEndTimeMs <= maxAgeMs;
                if (!isStillFresh) {
                    task.allowAutoDispatch = false;
                }
                this.launchStreamWorker(task);
            }
            // Priority 2: Fill remaining concurrency slots from unchecked / expired radar_pool rows
            const remainingSlots = maxWorkers - this.activeWorkerSteamIds.size;
            if (remainingSlots > 0 && backgroundActive) {
                await this.launchBackgroundPoolWorkers(remainingSlots, settings);
            }
        }
        finally {
            this.pumpingPool = false;
        }
    }
    launchStreamWorker(task) {
        this.activeWorkerSteamIds.add(task.steamId64);
        void this.processStreamTask(task)
            .catch((err) => {
            this.eventBus.log('error', 'valuation', `Ошибка обработки stream-задачи ${task.steamId64}: ${err instanceof Error ? err.message : String(err)}`);
        })
            .finally(() => {
            this.activeWorkerSteamIds.delete(task.steamId64);
            if (this.streamQueue.length > 0) {
                void this.pumpWorkers();
            }
        });
    }
    async processStreamTask(task) {
        if (this.searchCancelled || this.isPausedByNoAccounts())
            return;
        const settings = this.db.getSettings();
        const now = Date.now();
        const maxAgeMs = Math.max(1, settings.maxMatchAgeMinutes || 10) * 60_000;
        const prevRow = this.db.getRadarPlayerByAccountId(task.accountId);
        // Re-check match freshness BEFORE spending valuation slot (if stale while waiting for Lolz, disable auto-dispatch)
        if (task.matchEndTimeMs <= 0 || now - task.matchEndTimeMs > maxAgeMs) {
            task.allowAutoDispatch = false;
        }
        const signal = this.workerAbortController?.signal;
        const val = await this.valuationEngine.evaluateProfile(task.steamId64, settings, { signal });
        if (signal?.aborted || this.searchCancelled || this.isPausedByNoAccounts() || val.error === 'Cancelled') {
            return;
        }
        const wasRealEvaluation = val.provider !== 'cache';
        const thresh = evaluateInventoryThreshold(val, settings.thresholds);
        if (val.status === 'error') {
            // Mark 5m error cooldown in radar_pool without overwriting prior valid inventory or setting 18h cache
            this.db.upsertRadarPlayer({
                accountId: task.accountId,
                steamId64: task.steamId64,
                valuationStatus: prevRow?.inventoryCheckedAt ? prevRow.valuationStatus : 'error',
                nextEvalAt: Date.now() + ERROR_RETRY_COOLDOWN_MS,
            });
            return;
        }
        this.db.upsertRadarPlayer({
            accountId: task.accountId,
            steamId64: task.steamId64,
            totalUsd: val.totalUsd,
            cs2Usd: val.cs2Usd,
            dotaUsd: val.dotaUsd,
            rustUsd: val.rustUsd,
            passedThreshold: thresh.passed,
            valuationStatus: val.status,
            inventoryCheckedAt: val.checkedAt,
            nextEvalAt: 0,
        });
        // Record analytics strictly once per real network valuation
        if (wasRealEvaluation) {
            this.db.recordAnalytics('player_checked', task.matchMode, 'match_stream', 1);
            if (thresh.passed) {
                this.db.recordAnalytics('player_passed', task.matchMode, 'match_stream', 1);
            }
        }
        if (thresh.passed) {
            const alreadyHasCard = this.db.hasFeedCardForMatch(task.accountId, task.matchId);
            const rankInfo = this.producer.getRank(task.rankTier);
            const heroInfo = this.producer.getHero(task.heroId);
            const card = this.db.insertFeedCard({
                accountId: task.accountId,
                steamId64: task.steamId64,
                personaName: task.summary.personaname,
                avatarFull: task.summary.avatarfull,
                profileUrl: task.summary.profileurl,
                personaState: task.summary.personastate,
                gameId: task.summary.gameid,
                locCountryCode: task.summary.loccountrycode,
                source: 'match_stream',
                radarEvent: null,
                matchId: task.matchId,
                matchMode: task.matchMode,
                matchEndTimeMs: task.matchEndTimeMs,
                matchDurationS: task.matchDurationS,
                eventTimeMs: task.matchEndTimeMs || Date.now(),
                rankBadge: task.rankBadge,
                rankTier: task.rankTier,
                rankName: rankInfo.name,
                rankColor: rankInfo.color,
                rankImage: rankInfo.image,
                region: task.region,
                heroId: task.heroId,
                heroName: heroInfo.name,
                heroIcon: heroInfo.icon,
                kills: task.kills,
                deaths: task.deaths,
                assists: task.assists,
                team: task.team,
                winningTeam: task.winningTeam,
                cs2Usd: val.cs2Usd,
                dotaUsd: val.dotaUsd,
                rustUsd: val.rustUsd,
                totalUsd: val.totalUsd,
                valuationProvider: val.provider,
                roster: task.roster,
                note: '',
                createdAt: Date.now(),
            });
            if (!alreadyHasCard) {
                this.db.recordAnalytics('card_emitted', task.matchMode, 'match_stream', 1);
            }
            this.eventBus.broadcast('feed_card', card);
            this.eventBus.log('success', 'valuation', `Найден профиль ${task.summary.personaname} ($${val.totalUsd.toFixed(0)} | ${task.matchMode} | ${heroInfo.name} ${task.kills}/${task.deaths}/${task.assists})`, { steamId64: task.steamId64, matchId: task.matchId, totalUsd: val.totalUsd });
            const freshSettings = this.db.getSettings();
            const freshMaxAgeMs = Math.max(1, freshSettings.maxMatchAgeMinutes || 10) * 60_000;
            const freshForAuto = task.allowAutoDispatch !== false &&
                task.matchEndTimeMs > 0 &&
                Date.now() - task.matchEndTimeMs <= freshMaxAgeMs;
            if (freshForAuto) {
                this.notifyPassedListeners({
                    ...card,
                    dispatchSource: 'match_stream',
                });
            }
            else {
                this.eventBus.log('info', 'valuation', `Пропущена авто-отправка для ${task.summary.personaname}: матч устарел во время ожидания оценки`);
            }
        }
        this.broadcastStatsThrottled();
    }
    async launchBackgroundPoolWorkers(slots, settings) {
        if (this.searchCancelled || this.isPausedByNoAccounts())
            return 0;
        const now = Date.now();
        const valuedStaleBefore = now - settings.valuedCacheHours * 3600_000;
        const emptyPrivateStaleBefore = now - settings.emptyPrivateCacheHours * 3600_000;
        // Pull a slightly larger batch so we can filter out in-flight / private cleanly
        const rawCandidates = this.db.getUncheckedRadarPlayers(Math.max(slots * 2, 20), valuedStaleBefore, emptyPrivateStaleBefore, now);
        const eligible = [];
        for (const row of rawCandidates) {
            const check = shouldSkipPoolEvaluation(row, settings, {
                isInFlight: this.activeWorkerSteamIds.has(row.steamId64) ||
                    this.valuationEngine.isInFlight(row.steamId64) ||
                    this.streamQueuedSet.has(row.steamId64),
                nowMs: now,
            });
            if (!check.skip)
                eligible.push(row);
            if (eligible.length >= Math.min(100, slots * 2))
                break;
        }
        if (eligible.length === 0)
            return 0;
        // Resolve Steam visibility in batch of 100 for rows where visibility_state === 0
        const unknownVis = eligible.filter((p) => (p.visibilityState ?? 0) === 0);
        let summaries = new Map();
        if (unknownVis.length > 0 && settings.steamApiKey.trim()) {
            try {
                summaries = await this.steamClient.getPlayerSummaries(unknownVis.map((p) => p.steamId64), settings.steamApiKey);
            }
            catch {
                // Best-effort
            }
        }
        let launched = 0;
        for (const player of eligible) {
            if (launched >= slots)
                break;
            const summary = summaries.get(player.steamId64);
            if (summary) {
                this.db.upsertRadarPlayer({
                    accountId: player.accountId,
                    steamId64: player.steamId64,
                    personaName: summary.personaname,
                    avatarFull: summary.avatarfull,
                    lastGameId: summary.gameid,
                    personaState: summary.personastate,
                    locCountryCode: summary.loccountrycode,
                    visibilityState: summary.communityvisibilitystate,
                });
                if (!isPublicSteamProfile(summary)) {
                    this.db.upsertRadarPlayer({
                        accountId: player.accountId,
                        steamId64: player.steamId64,
                        passedThreshold: false,
                        valuationStatus: 'private',
                        inventoryCheckedAt: Date.now(),
                        nextEvalAt: 0,
                    });
                    continue;
                }
            }
            if (this.activeWorkerSteamIds.has(player.steamId64))
                continue;
            this.activeWorkerSteamIds.add(player.steamId64);
            launched++;
            void this.processBackgroundPlayer(player, summary)
                .catch(() => { })
                .finally(() => {
                this.activeWorkerSteamIds.delete(player.steamId64);
            });
        }
        return launched;
    }
    async processBackgroundPlayer(player, resolvedSummary) {
        if (this.searchCancelled || this.isPausedByNoAccounts())
            return false;
        const settings = this.db.getSettings();
        const now = Date.now();
        const wasPreviouslyPassed = player.passedThreshold;
        const signal = this.workerAbortController?.signal;
        const val = await this.valuationEngine.evaluateProfile(player.steamId64, settings, { signal });
        if (signal?.aborted || this.searchCancelled || this.isPausedByNoAccounts() || val.error === 'Cancelled') {
            return false;
        }
        const wasRealEvaluation = val.provider !== 'cache';
        if (val.status === 'error') {
            this.db.upsertRadarPlayer({
                accountId: player.accountId,
                steamId64: player.steamId64,
                valuationStatus: player.inventoryCheckedAt ? player.valuationStatus : 'error',
                nextEvalAt: now + ERROR_RETRY_COOLDOWN_MS,
            });
            return false;
        }
        const thresh = evaluateInventoryThreshold(val, settings.thresholds);
        this.db.upsertRadarPlayer({
            accountId: player.accountId,
            steamId64: player.steamId64,
            personaName: resolvedSummary?.personaname,
            avatarFull: resolvedSummary?.avatarfull,
            totalUsd: val.totalUsd,
            cs2Usd: val.cs2Usd,
            dotaUsd: val.dotaUsd,
            rustUsd: val.rustUsd,
            passedThreshold: thresh.passed,
            valuationStatus: val.status,
            inventoryCheckedAt: val.checkedAt,
            nextEvalAt: 0,
        });
        if (wasRealEvaluation) {
            this.db.recordAnalytics('player_checked', player.lastMode || 'Unranked', 'radar_backfill', 1);
            if (thresh.passed) {
                this.db.recordAnalytics('player_passed', player.lastMode || 'Unranked', 'radar_backfill', 1);
            }
        }
        // Never lose rich players in radar_pool: when transitioning !passed -> passed, emit card to feed!
        if (thresh.passed && !wasPreviouslyPassed) {
            await this.emitBackgroundPassedCard(player, val, resolvedSummary);
        }
        this.broadcastStatsThrottled();
        return wasRealEvaluation;
    }
    async emitBackgroundPassedCard(player, val, summary) {
        const cachedCtx = this.producer.getCachedPlayerContext(player.accountId);
        let matchId = cachedCtx?.matchId ?? player.lastMatchId ?? 0;
        if (matchId > 0 && this.db.hasFeedCardForMatch(player.accountId, matchId)) {
            return;
        }
        let matchMode = cachedCtx?.matchMode ?? (player.lastMode || 'Unranked');
        let matchEndTimeMs = cachedCtx?.matchEndTimeMs ?? 0;
        let matchDurationS = cachedCtx?.matchDurationS ?? 0;
        let rankBadge = cachedCtx?.rankBadge ?? player.rankTier * 10;
        let rankTier = cachedCtx?.rankTier ?? player.rankTier;
        let heroId = cachedCtx?.heroId ?? 0;
        let kills = cachedCtx?.kills ?? 0;
        let deaths = cachedCtx?.deaths ?? 0;
        let assists = cachedCtx?.assists ?? 0;
        let team = cachedCtx?.team ?? 0;
        let winningTeam = cachedCtx?.winningTeam ?? null;
        let roster = cachedCtx?.roster ?? [];
        let region = cachedCtx?.region ?? normalizeRegion(player.region, summary?.loccountrycode ?? player.locCountryCode);
        // If no stream context available, fetch latest match from player history
        if (!cachedCtx) {
            const history = await this.producer.fetchPlayerMatchHistory(player.accountId);
            const latest = history[0];
            if (latest) {
                matchId = latest.matchId;
                if (this.db.hasFeedCardForMatch(player.accountId, matchId))
                    return;
                if (latest.mode)
                    matchMode = latest.mode;
                matchEndTimeMs = computeMatchEndTimeMs(latest.startTimeSec, latest.durationS);
                matchDurationS = latest.durationS;
                if (latest.rankTier > 0) {
                    rankTier = latest.rankTier;
                    rankBadge = latest.badge;
                }
                heroId = latest.heroId;
                kills = latest.kills;
                deaths = latest.deaths;
                assists = latest.assists;
                team = latest.team;
            }
        }
        const rankInfo = this.producer.getRank(rankTier);
        const heroInfo = this.producer.getHero(heroId);
        const personaName = summary?.personaname || cachedCtx?.summary.personaname || player.personaName || `ID ${player.accountId}`;
        const avatarFull = summary?.avatarfull || cachedCtx?.summary.avatarfull || player.avatarFull || '';
        const settings = this.db.getSettings();
        const maxAgeMs = Math.max(1, settings.maxMatchAgeMinutes || 10) * 60_000;
        const hasFreshMatch = matchEndTimeMs > 0 && Date.now() - matchEndTimeMs <= maxAgeMs;
        // Background radar_pool backfill with stale/unknown match MUST NOT enter the live Feed or emit feed_card.
        // It remains saved in radar_pool (already updated in processBackgroundPlayer) for the History tab.
        if (!hasFreshMatch) {
            this.eventBus.log('info', 'valuation', `Фоновая оценка radar_pool: ${personaName} прошёл порог ($${val.totalUsd.toFixed(0)}) — сохранён в базу без вывода в ленту (матч устарел)`, { steamId64: player.steamId64, matchId, totalUsd: val.totalUsd, dispatchSource: 'radar_backfill' });
            return;
        }
        const source = 'match_stream';
        const dispatchSource = 'match_stream';
        const card = this.db.insertFeedCard({
            accountId: player.accountId,
            steamId64: player.steamId64,
            personaName,
            avatarFull,
            profileUrl: summary?.profileurl || `https://steamcommunity.com/profiles/${player.steamId64}/`,
            personaState: summary?.personastate ?? player.personaState,
            gameId: summary?.gameid ?? player.lastGameId,
            locCountryCode: summary?.loccountrycode ?? player.locCountryCode,
            source,
            radarEvent: null,
            matchId,
            matchMode,
            matchEndTimeMs,
            matchDurationS,
            eventTimeMs: matchEndTimeMs,
            rankBadge,
            rankTier,
            rankName: rankInfo.name,
            rankColor: rankInfo.color,
            rankImage: rankInfo.image,
            region,
            heroId,
            heroName: heroInfo.name,
            heroIcon: heroInfo.icon,
            kills,
            deaths,
            assists,
            team,
            winningTeam,
            cs2Usd: val.cs2Usd,
            dotaUsd: val.dotaUsd,
            rustUsd: val.rustUsd,
            totalUsd: val.totalUsd,
            valuationProvider: val.provider,
            roster,
            note: '',
            createdAt: Date.now(),
        });
        this.db.recordAnalytics('card_emitted', matchMode, source, 1);
        this.eventBus.broadcast('feed_card', { ...card, dispatchSource });
        this.eventBus.log('success', 'valuation', `Фоновая оценка: ${personaName} прошёл порог ($${val.totalUsd.toFixed(0)} | ${matchMode})`, { steamId64: player.steamId64, matchId, totalUsd: val.totalUsd, dispatchSource });
        this.notifyPassedListeners({
            ...card,
            source: 'match_stream',
            dispatchSource: 'match_stream',
        });
    }
    /**
     * Synchronous/on-demand batch helper preserved for `/api/radar/evaluate-now` and unit tests.
     */
    async runValuationWorkerBatch(maxProfiles = 8) {
        const settings = this.db.getSettings();
        const now = Date.now();
        const valuedStaleBefore = now - settings.valuedCacheHours * 3600_000;
        const emptyPrivateStaleBefore = now - settings.emptyPrivateCacheHours * 3600_000;
        const candidates = this.db.getUncheckedRadarPlayers(maxProfiles * 2, valuedStaleBefore, emptyPrivateStaleBefore, now);
        const toRun = [];
        for (const row of candidates) {
            const check = shouldSkipPoolEvaluation(row, settings, {
                isInFlight: this.activeWorkerSteamIds.has(row.steamId64) ||
                    this.valuationEngine.isInFlight(row.steamId64),
                nowMs: now,
            });
            if (!check.skip)
                toRun.push(row);
            if (toRun.length >= maxProfiles)
                break;
        }
        if (toRun.length === 0)
            return 0;
        let summaries = new Map();
        const needSteam = toRun.filter((b) => (b.visibilityState ?? 0) === 0 || !b.personaName);
        if (needSteam.length > 0 && settings.steamApiKey.trim()) {
            try {
                summaries = await this.steamClient.getPlayerSummaries(needSteam.map((b) => b.steamId64), settings.steamApiKey);
            }
            catch {
                // Best-effort
            }
        }
        let evaluated = 0;
        await Promise.all(toRun.map(async (player) => {
            const s = summaries.get(player.steamId64);
            if (s) {
                this.db.upsertRadarPlayer({
                    accountId: player.accountId,
                    steamId64: player.steamId64,
                    personaName: s.personaname,
                    avatarFull: s.avatarfull,
                    visibilityState: s.communityvisibilitystate,
                });
                if (!isPublicSteamProfile(s)) {
                    this.db.upsertRadarPlayer({
                        accountId: player.accountId,
                        steamId64: player.steamId64,
                        passedThreshold: false,
                        valuationStatus: 'private',
                        inventoryCheckedAt: Date.now(),
                        nextEvalAt: 0,
                    });
                    return;
                }
            }
            if (this.activeWorkerSteamIds.has(player.steamId64))
                return;
            this.activeWorkerSteamIds.add(player.steamId64);
            try {
                const didEval = await this.processBackgroundPlayer(player, s);
                if (didEval)
                    evaluated++;
            }
            finally {
                this.activeWorkerSteamIds.delete(player.steamId64);
            }
        }));
        if (evaluated > 0) {
            this.eventBus.broadcast('pool_stats', this.db.getRadarPoolStats());
        }
        return evaluated;
    }
    broadcastStatsThrottled() {
        const now = Date.now();
        if (now - this.lastBroadcastAt < 2500)
            return;
        this.lastBroadcastAt = now;
        this.eventBus.broadcast('pool_stats', this.db.getRadarPoolStats());
        this.eventBus.broadcast('analytics', this.db.getAnalyticsSnapshot(this.producer.getRanksList()));
    }
    // ---- Optional Pool Enrichment via /match-history & /mate-stats ----
    startEnrichWorker() {
        if (this.enrichWorkerTimer)
            return;
        this.eventBus.log('info', 'radar', 'Запущено фоновое пополнение radar_pool (match-history + mate-stats)');
        this.enrichWorkerTimer = setInterval(() => {
            void this.runEnrichWorkerBatch();
        }, ENRICH_WORKER_INTERVAL_MS);
    }
    stopEnrichWorker() {
        if (this.enrichWorkerTimer) {
            clearInterval(this.enrichWorkerTimer);
            this.enrichWorkerTimer = null;
        }
    }
    async runEnrichWorkerBatch() {
        if (this.enrichingInProgress)
            return 0;
        if (this.isPausedByNoAccounts())
            return 0;
        this.enrichingInProgress = true;
        let totalAdded = 0;
        try {
            const targets = this.db.getPlayersForEnrichment(3);
            for (const target of targets) {
                totalAdded += await this.enrichSinglePlayer(target.accountId);
            }
            if (totalAdded > 0) {
                this.eventBus.log('info', 'radar', `Фоновое пополнение: добавлено ${totalAdded} тиммейтов в radar_pool`);
                this.eventBus.broadcast('pool_stats', this.db.getRadarPoolStats());
            }
            return totalAdded;
        }
        finally {
            this.enrichingInProgress = false;
        }
    }
    async enrichSinglePlayer(accountId) {
        let addedMates = 0;
        try {
            const [history, mates] = await Promise.all([
                this.producer.fetchPlayerMatchHistory(accountId),
                this.producer.fetchPlayerMateStats(accountId),
            ]);
            const latest = history[0];
            const topMateIds = mates
                .sort((a, b) => b.matchesPlayed - a.matchesPlayed)
                .slice(0, 10)
                .map((m) => m.mateId);
            const steamId64 = accountIdToSteamId64(accountId);
            this.db.upsertRadarPlayer({
                accountId,
                steamId64,
                lastMatchId: latest?.matchId ?? null,
                lastMode: latest?.mode ?? undefined,
                rankTier: latest?.rankTier ?? undefined,
                lastTeammatesJson: JSON.stringify(topMateIds),
            });
            for (const mateId of topMateIds) {
                try {
                    const mateSteam = accountIdToSteamId64(mateId);
                    if (!this.db.getRadarPlayerByAccountId(mateId)) {
                        this.db.upsertRadarPlayer({
                            accountId: mateId,
                            steamId64: mateSteam,
                            rankTier: latest?.rankTier ?? 0,
                            lastMode: latest?.mode ?? 'Unranked',
                            source: 'mate_enrich',
                        });
                        addedMates++;
                    }
                }
                catch {
                    // Invalid mate id
                }
            }
        }
        catch {
            // Best-effort enrichment
        }
        return addedMates;
    }
    // ---- Online Radar Polling (45-60s, up to 5000 eligible players in chunks of 100) ----
    startOnlineMonitor(intervalSec) {
        this.stopOnlineMonitor();
        const ms = Math.min(120_000, Math.max(45_000, Math.round(intervalSec * 1000)));
        this.eventBus.log('info', 'radar', `Запущен Онлайн-радар Steam (интервал ${ms / 1000}с)`);
        void this.pollOnlineRadar();
        this.monitorTimer = setInterval(() => {
            void this.pollOnlineRadar();
        }, ms);
    }
    stopOnlineMonitor() {
        if (this.monitorTimer) {
            clearInterval(this.monitorTimer);
            this.monitorTimer = null;
        }
    }
    async pollOnlineRadar() {
        if (this.monitoringInProgress)
            return { polled: 0, triggers: 0 };
        if (this.searchCancelled || this.isPausedByNoAccounts())
            return { polled: 0, triggers: 0 };
        const settings = this.db.getSettings();
        if (!settings.steamApiKey.trim()) {
            this.eventBus.log('warn', 'radar', 'Онлайн-радар требует Steam Web API ключ в Настройках');
            return { polled: 0, triggers: 0 };
        }
        this.monitoringInProgress = true;
        this.lastRadarPollAt = Date.now();
        let triggers = 0;
        try {
            const poolPlayers = this.db.getEligibleRadarMonitorPlayers(settings, 5000);
            if (poolPlayers.length === 0) {
                this.eventBus.log('info', 'radar', 'Онлайн-радар: нет подходящих игроков в radar_pool (нужны игроки, прошедшие порог $)');
                return { polled: 0, triggers: 0 };
            }
            const steamIds = poolPlayers.map((p) => p.steamId64);
            const summaries = await this.steamClient.getPlayerSummaries(steamIds, settings.steamApiKey);
            const nowMs = Date.now();
            for (const player of poolPlayers) {
                const s = summaries.get(player.steamId64);
                if (!s)
                    continue;
                const prevGameId = player.lastGameId;
                const currGameId = s.gameid;
                const currPersonaState = s.personastate;
                const eventType = detectOnlineRadarTransition(prevGameId, currGameId, currPersonaState);
                this.db.updateRadarPlayerOnlineState(player.accountId, currGameId, currPersonaState, s.personaname, s.avatarfull, s.loccountrycode, s.communityvisibilitystate);
                if (!eventType)
                    continue;
                if (isRadarCooldownActive(player.lastTriggerAt, nowMs))
                    continue;
                await this.handleRadarTrigger(player, s, eventType);
                triggers++;
            }
            this.eventBus.log('info', 'radar', `Онлайн-радар: проверено ${summaries.size}/${poolPlayers.length} игроков из radar_pool, срабатываний: ${triggers}`);
            this.eventBus.broadcast('pool_stats', this.db.getRadarPoolStats());
            if (triggers > 0) {
                this.eventBus.broadcast('analytics', this.db.getAnalyticsSnapshot(this.producer.getRanksList()));
            }
            return { polled: summaries.size, triggers };
        }
        catch (err) {
            this.eventBus.log('error', 'radar', `Ошибка Онлайн-радара: ${err instanceof Error ? err.message : String(err)}`);
            return { polled: 0, triggers: 0 };
        }
        finally {
            this.monitoringInProgress = false;
        }
    }
    async handleRadarTrigger(player, summary, eventType) {
        const settings = this.db.getSettings();
        const history = await this.producer.fetchPlayerMatchHistory(player.accountId);
        const latest = history[0];
        let roster = [];
        let matchId = latest?.matchId ?? player.lastMatchId ?? 0;
        let matchMode = (latest?.mode ?? player.lastMode) || 'Unranked';
        let matchEndTimeMs = latest
            ? computeMatchEndTimeMs(latest.startTimeSec, latest.durationS)
            : Date.now();
        let matchDurationS = latest?.durationS ?? 0;
        let rankBadge = latest?.badge ?? player.rankTier * 10;
        let rankTier = latest?.rankTier || player.rankTier;
        let heroId = latest?.heroId ?? 0;
        let kills = latest?.kills ?? 0;
        let deaths = latest?.deaths ?? 0;
        let assists = latest?.assists ?? 0;
        let team = latest?.team ?? 0;
        let winningTeam = null;
        let region = normalizeRegion(player.region, summary.loccountrycode);
        if (matchId > 0) {
            const enriched = await this.producer.fetchSingleMatchMetadata(matchId);
            if (enriched) {
                const matchSteamIds = enriched.players
                    .map((p) => {
                    try {
                        return accountIdToSteamId64(p.accountId);
                    }
                    catch {
                        return '';
                    }
                })
                    .filter(Boolean);
                const matchSummaries = settings.steamApiKey.trim()
                    ? await this.steamClient
                        .getPlayerSummaries(matchSteamIds, settings.steamApiKey)
                        .catch(() => new Map())
                    : new Map();
                roster = this.producer.buildRoster(enriched, matchSummaries);
                winningTeam = enriched.winningTeam;
                if (enriched.mode)
                    matchMode = enriched.mode;
                if (enriched.rankTier > 0) {
                    rankTier = enriched.rankTier;
                    rankBadge = enriched.badge;
                }
                if (enriched.region !== 'Unknown') {
                    region = enriched.region;
                }
                else if (matchSummaries.size > 0) {
                    const inferred = inferMatchRegionFromSummaries(enriched.players, matchSummaries, undefined, summary?.loccountrycode);
                    if (inferred !== 'Unknown')
                        region = inferred;
                }
                if (enriched.endTimeMs > 0)
                    matchEndTimeMs = enriched.endTimeMs;
                if (enriched.durationS > 0)
                    matchDurationS = enriched.durationS;
                const selfEntry = enriched.players.find((p) => p.accountId === player.accountId);
                if (selfEntry) {
                    heroId = selfEntry.heroId;
                    kills = selfEntry.kills;
                    deaths = selfEntry.deaths;
                    assists = selfEntry.assists;
                    team = selfEntry.team;
                }
            }
        }
        const rankInfo = this.producer.getRank(rankTier);
        const heroInfo = this.producer.getHero(heroId);
        const nowMs = Date.now();
        this.db.markRadarTriggered(player.accountId, matchId || null, nowMs);
        this.db.recordAnalytics('card_emitted', matchMode, 'online_radar', 1, nowMs);
        const card = this.db.insertFeedCard({
            accountId: player.accountId,
            steamId64: player.steamId64,
            personaName: summary.personaname,
            avatarFull: summary.avatarfull,
            profileUrl: summary.profileurl,
            personaState: summary.personastate,
            gameId: summary.gameid,
            locCountryCode: summary.loccountrycode,
            source: 'online_radar',
            radarEvent: eventType,
            matchId,
            matchMode,
            matchEndTimeMs,
            matchDurationS,
            eventTimeMs: nowMs,
            triggeredAtMs: nowMs,
            rankBadge,
            rankTier,
            rankName: rankInfo.name,
            rankColor: rankInfo.color,
            rankImage: rankInfo.image,
            region,
            heroId,
            heroName: heroInfo.name,
            heroIcon: heroInfo.icon,
            kills,
            deaths,
            assists,
            team,
            winningTeam,
            cs2Usd: player.cs2Usd,
            dotaUsd: player.dotaUsd,
            rustUsd: player.rustUsd,
            totalUsd: player.totalUsd,
            valuationProvider: 'radar_pool',
            roster,
            note: '',
            createdAt: nowMs,
        });
        const eventLabel = eventType === 'exited_deadlock'
            ? 'вышел из Deadlock (онлайн в Steam)'
            : 'вошёл в Deadlock';
        this.eventBus.broadcast('feed_card', card);
        this.eventBus.broadcast('online_event', {
            accountId: player.accountId,
            steamId64: player.steamId64,
            personaName: summary.personaname,
            eventType,
            totalUsd: player.totalUsd,
            timestamp: nowMs,
        });
        this.eventBus.log('success', 'radar', `Онлайн-радар: ${summary.personaname} ${eventLabel} ($${player.totalUsd.toFixed(0)})`, { steamId64: player.steamId64, eventType, matchId });
        this.notifyPassedListeners({
            ...card,
            triggeredAtMs: nowMs,
            dispatchSource: 'online_radar',
        });
    }
}
