import crypto from 'node:crypto';
import { parseProxyLine } from './httpProxyPool.js';
import { isAccountHoldAccepted } from './steamPool.js';
export const DIRECT_PROXY_KEY = '__DIRECT__';
export const ONLINE_RADAR_MAX_AGE_MS = 3 * 60_000; // 3 minutes
const QUEUE_PRUNE_INTERVAL_MS = 15_000; // 15 seconds
const ATTEMPT_DEDUP_TTL_MS = 30 * 60 * 1000; // 30 minutes
const PROXY_QUARANTINE_MS = 15 * 60 * 1000; // 15 minutes
const ER84_WINDOW_MS = 2 * 60 * 60 * 1000; // 2 hours
const PRIV_ERR_REPEAT_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_AUTO_ATTEMPTS = 2;
const PRIV_ERROR_CODES = new Set([15, 17, 24]);
/**
 * Strict freshness check for automatic friend invite dispatch.
 * - radar_backfill or unknown sources: strictly forbidden
 * - match_stream: requires valid matchEndTimeMs within maxMatchAgeMinutes (no +4m grace)
 * - online_radar: requires live radarEvent and triggeredAtMs within 3 minutes
 */
export function checkAutoDispatchFreshness(card, settings, nowMs = Date.now()) {
    if (card.dispatchSource === 'radar_backfill' ||
        (card.source !== 'match_stream' && card.source !== 'online_radar')) {
        return {
            ok: false,
            reason: 'Пропущен: фоновая база radar_pool (авто-отправка запрещена)',
        };
    }
    if (card.source === 'match_stream') {
        const endMs = Number(card.matchEndTimeMs ?? 0);
        if (!Number.isFinite(endMs) || endMs <= 0) {
            return {
                ok: false,
                reason: 'Пропущен: отсутствует время окончания матча',
            };
        }
        const ageMs = nowMs - endMs;
        const ageMin = Math.max(0, ageMs / 60_000);
        const maxAgeMs = Math.max(1, settings.maxMatchAgeMinutes || 10) * 60_000;
        if (ageMs > maxAgeMs) {
            return {
                ok: false,
                reason: `Пропущен: матч устарел (${Math.round(ageMin)} мин)`,
                ageMin,
            };
        }
        return { ok: true, ageMin };
    }
    // source === 'online_radar'
    if (!card.radarEvent) {
        return {
            ok: false,
            reason: 'Пропущен: фоновая база radar_pool без живого триггера радара',
        };
    }
    const triggeredAtMs = Number(card.triggeredAtMs ?? card.createdAt ?? 0);
    if (!Number.isFinite(triggeredAtMs) || triggeredAtMs <= 0) {
        return {
            ok: false,
            reason: 'Пропущен: отсутствует время события Онлайн-радара',
        };
    }
    const ageMs = nowMs - triggeredAtMs;
    const ageMin = Math.max(0, ageMs / 60_000);
    if (ageMs > ONLINE_RADAR_MAX_AGE_MS) {
        return {
            ok: false,
            reason: `Пропущен: событие радара устарело (${Math.round(ageMin)} мин)`,
            ageMin,
        };
    }
    return { ok: true, ageMin };
}
export function normalizeDispatchProxyKey(proxyUrl) {
    if (!proxyUrl || !proxyUrl.trim())
        return DIRECT_PROXY_KEY;
    const parsed = parseProxyLine(proxyUrl);
    return parsed ? parsed.url : proxyUrl.trim();
}
function kdScore(p) {
    return (p.kills + p.assists * 0.5) / Math.max(1, p.deaths);
}
function isUsableNickname(name) {
    if (!name)
        return false;
    const trimmed = name.trim();
    if (!trimmed)
        return false;
    // Placeholder fallback "ID 12345" shouldn't override real Steam resolution
    return !/^ID \d+$/.test(trimmed);
}
/**
 * Pure preset selector from match roster supporting:
 * - teammate_only: solo teammate (not sharing target's non-zero party) -> teammate -> enemy
 * - smart_outcome: target won -> teammate; target lost -> top enemy; unknown -> teammate -> enemy
 * - top_enemy: best K/D enemy -> teammate
 *
 * Excludes steamId64 and lowercased nicknames already used by active accounts / in-flight / previous attempts.
 */
export function selectMatchPreset(card, mode, opts = {}) {
    const excludedIds = new Set();
    if (card.steamId64)
        excludedIds.add(card.steamId64);
    if (opts.excludeSteamIds) {
        for (const id of opts.excludeSteamIds) {
            if (id)
                excludedIds.add(id);
        }
    }
    const excludedNames = new Set();
    if (opts.excludeNamesLower) {
        for (const n of opts.excludeNamesLower) {
            if (n)
                excludedNames.add(n.trim().toLowerCase());
        }
    }
    const targetEntry = card.roster.find((p) => p.accountId === card.accountId || p.steamId64 === card.steamId64);
    const targetParty = targetEntry?.party ?? null;
    const eligible = card.roster.filter((p) => {
        if (p.accountId === card.accountId)
            return false;
        if (p.steamId64 && excludedIds.has(p.steamId64))
            return false;
        const nick = p.personaName?.trim().toLowerCase();
        if (nick && isUsableNickname(p.personaName) && excludedNames.has(nick)) {
            return false;
        }
        return true;
    });
    if (eligible.length === 0)
        return null;
    const teammates = eligible.filter((p) => p.team === card.team);
    const soloTeammates = teammates.filter((p) => targetParty == null || targetParty === 0 || p.party !== targetParty);
    const enemies = eligible.filter((p) => p.team !== card.team);
    const sortByKd = (list) => [...list].sort((a, b) => kdScore(b) - kdScore(a));
    let ordered = [];
    if (mode === 'top_enemy') {
        ordered = [...sortByKd(enemies), ...sortByKd(soloTeammates), ...sortByKd(teammates)];
    }
    else if (mode === 'smart_outcome') {
        if (card.winningTeam !== null && card.winningTeam !== card.team) {
            // Target lost -> imitate top enemy
            ordered = [...sortByKd(enemies), ...sortByKd(soloTeammates), ...sortByKd(teammates)];
        }
        else {
            // Target won (or unknown) -> imitate solo teammate first
            ordered = [...sortByKd(soloTeammates), ...sortByKd(teammates), ...sortByKd(enemies)];
        }
    }
    else {
        // teammate_only: solo teammate without target's party -> any teammate -> fallback enemy
        ordered = [...sortByKd(soloTeammates), ...sortByKd(teammates), ...sortByKd(enemies)];
    }
    const picked = ordered[0];
    if (!picked)
        return null;
    return {
        accountId: picked.accountId,
        steamId64: picked.steamId64,
        steamNickname: isUsableNickname(picked.personaName) ? picked.personaName.trim() : '',
        steamAvatar: picked.avatar?.trim() || '',
        team: picked.team,
        heroName: picked.heroName,
        kills: picked.kills,
        deaths: picked.deaths,
        assists: picked.assists,
    };
}
export class DeadlockFriendDispatcher {
    db;
    steamPool;
    steamClient;
    eventBus;
    pendingQueue = [];
    inFlightSteamIds = new Set();
    inFlightBotIds = new Set();
    inFlightPresetSteamIds = new Set();
    inFlightPresetNamesLower = new Set();
    attemptedAt = new Map();
    proxyRateLimitUntil = new Map();
    er84History = new Map();
    privErrCooldownHistory = new Map();
    rrCursor = 0;
    recentEvents = [];
    pumpTimer = null;
    pruneTimer = null;
    unsubRadar;
    transport;
    constructor(db, steamPool, steamClient, eventBus, options) {
        this.db = db;
        this.steamPool = steamPool;
        this.steamClient = steamClient;
        this.eventBus = eventBus;
        this.transport = options?.transport ?? {
            syncProfileFromMatchPreset: (id, name, avatar, o) => this.steamPool.syncProfileFromMatchPreset(id, name, avatar, o),
            sendFriendInvite: (id, target, o) => this.steamPool.sendFriendInvite(id, target, o),
            rotateAccountProxy: (id, reason, o) => this.steamPool.rotateAccountProxy(id, reason, o),
        };
        if (options?.radar) {
            this.attachToRadar(options.radar);
        }
    }
    attachToRadar(radar) {
        this.unsubRadar?.();
        this.unsubRadar = radar.onPlayerPassedThreshold((card) => {
            this.handlePassedCard(card);
        });
    }
    start() {
        if (!this.pumpTimer) {
            this.pumpTimer = setInterval(() => {
                void this.pumpQueue();
            }, 3000);
        }
        if (!this.pruneTimer) {
            this.pruneTimer = setInterval(() => {
                this.pruneExpiredQueue();
            }, QUEUE_PRUNE_INTERVAL_MS);
        }
    }
    stop() {
        if (this.pumpTimer) {
            clearInterval(this.pumpTimer);
            this.pumpTimer = null;
        }
        if (this.pruneTimer) {
            clearInterval(this.pruneTimer);
            this.pruneTimer = null;
        }
        this.unsubRadar?.();
        this.unsubRadar = undefined;
    }
    clearPendingQueue(reason) {
        const dropped = this.pendingQueue.length;
        if (dropped === 0)
            return 0;
        this.pendingQueue = [];
        this.broadcastStatus();
        this.eventBus.log('info', 'dispatch', `Очередь авто-отправки очищена (сброшено: ${dropped}${reason ? ` · ${reason}` : ''})`);
        return dropped;
    }
    pruneExpiredQueue(now = Date.now()) {
        if (this.pendingQueue.length === 0)
            return 0;
        const settings = this.db.getSettings();
        const kept = [];
        let dropped = 0;
        for (const task of this.pendingQueue) {
            if (task.manual) {
                kept.push(task);
                continue;
            }
            const check = checkAutoDispatchFreshness(task.card, settings, now);
            if (!check.ok) {
                dropped++;
                this.eventBus.log('info', 'dispatch', `${task.card.personaName}: ${check.reason}`);
            }
            else {
                kept.push(task);
            }
        }
        if (dropped > 0) {
            this.pendingQueue = kept;
            this.broadcastStatus();
        }
        return dropped;
    }
    enqueue(card, settings = this.db.getSettings(), opts = {}) {
        return this.enqueueAuto(card, settings, opts);
    }
    handlePassedCard(card) {
        const settings = this.db.getSettings();
        if (!settings.autoDispatchEnabled)
            return false;
        return this.enqueueAuto(card, settings);
    }
    enqueueAuto(card, settings = this.db.getSettings(), opts = {}) {
        const now = opts.nowMs ?? Date.now();
        this.pruneAttemptedAt(now);
        if (this.inFlightSteamIds.has(card.steamId64))
            return false;
        if (this.pendingQueue.some((t) => t.card.steamId64 === card.steamId64))
            return false;
        const prevAttempt = this.attemptedAt.get(card.steamId64);
        if (prevAttempt && now - prevAttempt < ATTEMPT_DEDUP_TTL_MS) {
            return false;
        }
        // Strict freshness check on enqueue (no +4m grace; blocks radar_backfill and old online_radar)
        const freshness = checkAutoDispatchFreshness(card, settings, now);
        if (!freshness.ok) {
            this.eventBus.log('info', 'dispatch', `${card.personaName}: ${freshness.reason}`);
            return false;
        }
        this.pendingQueue.push({
            card,
            presetMode: settings.profilePresetMode,
            manual: false,
            retries: 0,
            enqueuedAt: now,
        });
        this.broadcastStatus();
        if (!opts.skipPump) {
            void this.pumpQueue();
        }
        return true;
    }
    async dispatchManual(card, opts = {}) {
        const settings = this.db.getSettings();
        const presetMode = opts.presetMode ?? settings.profilePresetMode;
        if (this.inFlightSteamIds.has(card.steamId64)) {
            return {
                ok: false,
                status: 'error',
                message: 'Отправка для этого игрока уже выполняется',
            };
        }
        const task = {
            card,
            presetMode,
            manual: true,
            forcedBotId: opts.botId,
            retries: 0,
            enqueuedAt: Date.now(),
        };
        return this.executeTask(task);
    }
    getStatusSnapshot() {
        const now = Date.now();
        const settings = this.db.getSettings();
        const poolSummary = this.steamPool.getPoolSummary();
        let quarantinedProxies = 0;
        for (const until of this.proxyRateLimitUntil.values()) {
            if (until > now)
                quarantinedProxies++;
        }
        return {
            autoDispatchEnabled: settings.autoDispatchEnabled,
            profilePresetMode: settings.profilePresetMode,
            freeAccounts: poolSummary.free,
            onlineAccounts: poolSummary.online,
            inHoldAccounts: poolSummary.inHold,
            inCooldownAccounts: poolSummary.inCooldown,
            queueLength: this.pendingQueue.length,
            inFlightCount: this.inFlightSteamIds.size,
            maxConcurrency: Math.min(3, Math.max(1, settings.dispatchMaxConcurrency || 2)),
            quarantinedProxies,
            recentEvents: this.recentEvents.slice(0, 20),
        };
    }
    hasAvailableAccounts(now = Date.now()) {
        return this.steamPool.hasAvailableAccounts(now);
    }
    isProxyKeyQuarantined(proxyUrl, now = Date.now()) {
        const key = normalizeDispatchProxyKey(proxyUrl);
        const until = this.proxyRateLimitUntil.get(key) ?? 0;
        if (until <= now) {
            if (until > 0)
                this.proxyRateLimitUntil.delete(key);
            return false;
        }
        return true;
    }
    /**
     * Round-robin selection of an available Steam account:
     * - excludes busy (inFlight / active hold), disabled, offline, cooldown, 24h limit, min interval, quarantined IP
     * - prefers accounts without active avatarCooldownUntil > now
     */
    selectAvailableAccount(opts = {}) {
        const now = opts.nowMs ?? Date.now();
        const settings = this.db.getSettings();
        const dayAgo = now - 24 * 60 * 60 * 1000;
        const minIntervalMs = Math.max(0, settings.steamFriendMinIntervalMin) * 60_000;
        const accounts = this.db.listSteamAccounts();
        const isEligible = (acc) => {
            if (!acc.enabled)
                return false;
            if (acc.status !== 'online')
                return false;
            if (this.inFlightBotIds.has(acc.id))
                return false;
            if (opts.excludeBotIds?.has(acc.id))
                return false;
            if (acc.hold)
                return false;
            if (acc.cooldownUntil > now)
                return false;
            if (!settings.ignoreAvatarCooldown && acc.avatarCooldownUntil > now)
                return false;
            const sent24 = acc.sentTimestamps.filter((ts) => ts >= dayAgo);
            if (sent24.length >= settings.steamFriendMaxPer24h)
                return false;
            const lastSent = sent24[sent24.length - 1];
            if (lastSent != null && minIntervalMs > 0 && now - lastSent < minIntervalMs) {
                return false;
            }
            const pKey = normalizeDispatchProxyKey(acc.proxyUrl);
            if (opts.excludeProxyKeys?.has(pKey))
                return false;
            if (this.isProxyKeyQuarantined(acc.proxyUrl, now))
                return false;
            return true;
        };
        if (opts.forcedBotId != null) {
            const forced = accounts.find((a) => a.id === opts.forcedBotId);
            if (!forced)
                return null;
            return isEligible(forced) ? forced : null;
        }
        const eligible = accounts.filter(isEligible);
        if (eligible.length === 0)
            return null;
        // Prefer accounts without active avatar cooldown (unless ignoreAvatarCooldown is enabled)
        const noAvatarCd = settings.ignoreAvatarCooldown
            ? eligible
            : eligible.filter((a) => a.avatarCooldownUntil <= now);
        const pool = noAvatarCd.length > 0 ? noAvatarCd : eligible;
        const pickedIdx = this.rrCursor % pool.length;
        this.rrCursor = (this.rrCursor + 1) % Math.max(1, pool.length);
        return pool[pickedIdx];
    }
    async pumpQueue(now = Date.now()) {
        this.pruneExpiredQueue(now);
        if (this.pendingQueue.length === 0)
            return;
        if (!this.hasAvailableAccounts(now)) {
            this.clearPendingQueue('Нет свободных аккаунтов Steam');
            return;
        }
        const settings = this.db.getSettings();
        const maxConcurrency = Math.min(3, Math.max(1, settings.dispatchMaxConcurrency || 2));
        while (this.inFlightSteamIds.size < maxConcurrency && this.pendingQueue.length > 0) {
            const task = this.pendingQueue.shift();
            if (this.inFlightSteamIds.has(task.card.steamId64))
                continue;
            void this.executeTask(task).finally(() => {
                if (this.pendingQueue.length > 0) {
                    void this.pumpQueue();
                }
            });
        }
    }
    async executeTask(task, opts = {}) {
        const { card, presetMode, manual, forcedBotId } = task;
        const settings = this.db.getSettings();
        const getNow = () => opts.nowMs ?? Date.now();
        const now = getNow();
        // Freshness Check #1: entry guard before claiming in-flight slot
        if (!manual) {
            const freshness = checkAutoDispatchFreshness(card, settings, now);
            if (!freshness.ok) {
                const msg = freshness.reason ?? 'Пропущен: цель устарела';
                this.eventBus.log('info', 'dispatch', `${card.personaName}: ${msg}`);
                this.recordEvent({
                    targetSteamId64: card.steamId64,
                    targetName: card.personaName,
                    presetMode,
                    status: 'rejected',
                    message: msg,
                    manual: false,
                    matchId: card.matchId,
                });
                return {
                    ok: false,
                    status: 'rejected',
                    message: msg,
                };
            }
        }
        this.inFlightSteamIds.add(card.steamId64);
        if (!manual) {
            this.attemptedAt.set(card.steamId64, now);
        }
        this.broadcastStatus();
        const maxAttempts = forcedBotId != null ? 1 : MAX_AUTO_ATTEMPTS;
        const excludeBotIds = new Set();
        const excludeProxyKeys = new Set();
        const excludePresetSteamIds = new Set();
        const excludePresetNamesLower = new Set();
        let firstPrivErrBot = null;
        let lastOutcome = {
            ok: false,
            status: 'no_bots',
            noBotsAvailable: true,
            message: 'Нет свободных онлайн-аккаунтов Steam',
        };
        try {
            for (let attempt = 0; attempt < maxAttempts; attempt++) {
                // Freshness Check #2: strictly right before selecting a bot
                if (!manual) {
                    const freshnessBeforeBot = checkAutoDispatchFreshness(card, settings, getNow());
                    if (!freshnessBeforeBot.ok) {
                        const msg = freshnessBeforeBot.reason ?? 'Пропущен: цель устарела';
                        this.eventBus.log('info', 'dispatch', `${card.personaName}: ${msg}`);
                        this.recordEvent({
                            targetSteamId64: card.steamId64,
                            targetName: card.personaName,
                            presetMode,
                            status: 'rejected',
                            message: msg,
                            manual: false,
                            matchId: card.matchId,
                        });
                        return { ok: false, status: 'rejected', message: msg };
                    }
                }
                const bot = this.selectAvailableAccount({
                    excludeBotIds,
                    excludeProxyKeys,
                    forcedBotId,
                    nowMs: getNow(),
                });
                if (!bot) {
                    const forcedRow = forcedBotId != null ? this.db.getSteamAccountById(forcedBotId) : null;
                    const lockedForced = isAccountHoldAccepted(forcedRow);
                    lastOutcome = {
                        ok: false,
                        status: lockedForced ? 'rejected' : 'no_bots',
                        noBotsAvailable: !lockedForced,
                        message: lockedForced
                            ? `Аккаунт ${forcedRow.login} заморожен за принявшим игроком (accepted) — освободите его перед новой отправкой`
                            : attempt === 0
                                ? 'Нет свободных онлайн-аккаунтов Steam (проверьте статус, КД или карантин IP)'
                                : 'Нет второго свободного аккаунта на другом IP для повтора',
                    };
                    break;
                }
                excludeBotIds.add(bot.id);
                this.inFlightBotIds.add(bot.id);
                // Select match preset INSIDE the attempt loop so Attempt #2 picks a DIFFERENT participant
                const activePresetExclusions = this.collectActiveAccountExclusions(bot.id);
                for (const id of excludePresetSteamIds)
                    activePresetExclusions.steamIds.add(id);
                for (const n of excludePresetNamesLower)
                    activePresetExclusions.namesLower.add(n);
                let preset = selectMatchPreset(card, presetMode, {
                    excludeSteamIds: activePresetExclusions.steamIds,
                    excludeNamesLower: activePresetExclusions.namesLower,
                });
                // Resolve nickname / avatar ONLY if missing on preset (never overwrite valid resolved values with empty strings)
                if (preset && (!preset.steamNickname || !preset.steamAvatar) && preset.steamId64 && settings.steamApiKey.trim()) {
                    try {
                        const summaries = await this.steamClient.getPlayerSummaries([preset.steamId64], settings.steamApiKey);
                        const sum = summaries.get(preset.steamId64);
                        if (sum) {
                            if (!preset.steamNickname && sum.personaname.trim()) {
                                preset.steamNickname = sum.personaname.trim();
                            }
                            if (!preset.steamAvatar && sum.avatarfull.trim()) {
                                preset.steamAvatar = sum.avatarfull.trim();
                            }
                        }
                    }
                    catch {
                        // Keep existing preset data
                    }
                }
                const presetSteamId = preset?.steamId64 ?? '';
                const presetName = preset?.steamNickname || (preset ? preset.heroName : '');
                const presetNameLower = presetName.trim().toLowerCase();
                if (presetSteamId) {
                    excludePresetSteamIds.add(presetSteamId);
                    this.inFlightPresetSteamIds.add(presetSteamId);
                }
                if (presetNameLower) {
                    excludePresetNamesLower.add(presetNameLower);
                    this.inFlightPresetNamesLower.add(presetNameLower);
                }
                try {
                    // Double-check fresh DB state: NEVER touch an account locked in accepted hold
                    const freshBotCheck = this.db.getSteamAccountById(bot.id);
                    if (isAccountHoldAccepted(freshBotCheck)) {
                        lastOutcome = {
                            ok: false,
                            status: 'error',
                            botId: bot.id,
                            botLogin: bot.login,
                            message: `Аккаунт ${bot.login} заморожен в статусе accepted`,
                        };
                        continue;
                    }
                    // Step 1: Sync profile from match preset (if preset available)
                    if (preset && presetName) {
                        const syncRes = await this.transport.syncProfileFromMatchPreset(bot.id, presetName, preset.steamAvatar, { requireAvatar: Boolean(preset.steamAvatar) });
                        if (!syncRes.ok) {
                            const reasonMsg = syncRes.lockedByAcceptedChat
                                ? `Профиль заблокирован (accepted): ${syncRes.error ?? 'lockedByAcceptedChat'}`
                                : syncRes.verifyFailed
                                    ? `Не подтверждена смена ника (${syncRes.error ?? 'verifyFailed'})`
                                    : syncRes.avatarRateLimited
                                        ? `429 на аватаре (${syncRes.error ?? 'avatarRateLimited'})`
                                        : `Ошибка синхронизации профиля (${syncRes.error ?? 'avatarFailed'})`;
                            lastOutcome = {
                                ok: false,
                                status: 'error',
                                botId: bot.id,
                                botLogin: bot.login,
                                presetName,
                                message: reasonMsg,
                            };
                            this.recordEvent({
                                targetSteamId64: card.steamId64,
                                targetName: card.personaName,
                                botId: bot.id,
                                botLogin: bot.login,
                                presetName,
                                presetMode,
                                status: 'error',
                                message: reasonMsg,
                                manual,
                                matchId: card.matchId,
                            });
                            continue; // Try another bot/preset on attempt 2
                        }
                    }
                    // Freshness Check #3: strictly right before sendFriendInvite()
                    if (!manual) {
                        const freshnessBeforeSend = checkAutoDispatchFreshness(card, settings, getNow());
                        if (!freshnessBeforeSend.ok) {
                            const msg = freshnessBeforeSend.reason ?? 'Пропущен: цель устарела';
                            this.eventBus.log('info', 'dispatch', `${card.personaName}: ${msg}`);
                            this.recordEvent({
                                targetSteamId64: card.steamId64,
                                targetName: card.personaName,
                                botId: bot.id,
                                botLogin: bot.login,
                                presetName,
                                presetMode,
                                status: 'rejected',
                                message: msg,
                                manual: false,
                                matchId: card.matchId,
                            });
                            return {
                                ok: false,
                                status: 'rejected',
                                botId: bot.id,
                                botLogin: bot.login,
                                presetName,
                                message: msg,
                            };
                        }
                    }
                    // Step 2: Send Steam friend invite
                    const holdMs = Math.max(5, settings.steamFriendHoldMinutes || 45) * 60_000;
                    const matchContext = {
                        ...card,
                        appliedProfile: presetName || bot.displayName || bot.login,
                        appliedPresetSteamId64: preset?.steamId64,
                        appliedPresetHeroName: preset?.heroName,
                        appliedPresetKills: preset?.kills,
                        appliedPresetDeaths: preset?.deaths,
                        appliedPresetAssists: preset?.assists,
                        friendRelation: 'pending',
                    };
                    const inviteRes = await this.transport.sendFriendInvite(bot.id, card.steamId64, {
                        holdMs,
                        targetName: card.personaName,
                        targetAvatar: card.avatarFull,
                        matchContext,
                        appliedProfile: presetName || bot.displayName || bot.login,
                    });
                    if (inviteRes.ok) {
                        // If a previous bot failed with 15/17/24 and THIS 2nd bot succeeded -> cooldown ONLY the 1st bot!
                        if (firstPrivErrBot) {
                            this.applyFirstBotPrivErrorCooldown(firstPrivErrBot.botId, firstPrivErrBot.erCode);
                        }
                        this.db.recordAnalytics('invite_sent', card.matchMode, card.source, 1);
                        this.eventBus.broadcast('analytics', this.db.getAnalyticsSnapshot());
                        const msg = `Заявка отправлена (${bot.login}${presetName ? ` · пресет: ${presetName}` : ''})`;
                        this.recordEvent({
                            targetSteamId64: card.steamId64,
                            targetName: card.personaName,
                            botId: bot.id,
                            botLogin: bot.login,
                            presetName,
                            presetMode,
                            status: 'sent',
                            erCode: 1,
                            message: msg,
                            manual,
                            matchId: card.matchId,
                        });
                        this.eventBus.log('success', 'dispatch', `${card.personaName}: ${msg}`);
                        lastOutcome = {
                            ok: true,
                            status: 'sent',
                            botId: bot.id,
                            botLogin: bot.login,
                            presetName,
                            erCode: 1,
                            message: msg,
                        };
                        return lastOutcome;
                    }
                    // ---- Handle Steam addFriend EResult error protections ----
                    const erCode = inviteRes.erCode;
                    const pKey = normalizeDispatchProxyKey(bot.proxyUrl);
                    // EResult 40 -> target blocked / refuses invites -> reject target immediately, NO cooldown on bot
                    if (erCode === 40) {
                        const msg = `Цель отклонила заявку (EResult 40, без КД на бота ${bot.login})`;
                        this.recordEvent({
                            targetSteamId64: card.steamId64,
                            targetName: card.personaName,
                            botId: bot.id,
                            botLogin: bot.login,
                            presetName,
                            presetMode,
                            status: 'rejected',
                            erCode,
                            message: msg,
                            manual,
                            matchId: card.matchId,
                        });
                        lastOutcome = {
                            ok: false,
                            status: 'rejected',
                            targetRejected: true,
                            botId: bot.id,
                            botLogin: bot.login,
                            presetName,
                            erCode,
                            message: msg,
                        };
                        return lastOutcome;
                    }
                    // 2-Bot Verification for EResult 15 / 17 / 24
                    if (PRIV_ERROR_CODES.has(erCode)) {
                        if (!firstPrivErrBot) {
                            // 1st failure: do NOT set cooldown yet; save bot & retry with 2nd bot
                            firstPrivErrBot = { botId: bot.id, botLogin: bot.login, erCode };
                            const msg = `EResult ${erCode} на ${bot.login} — верификация 2-м ботом`;
                            this.recordEvent({
                                targetSteamId64: card.steamId64,
                                targetName: card.personaName,
                                botId: bot.id,
                                botLogin: bot.login,
                                presetName,
                                presetMode,
                                status: 'error',
                                erCode,
                                message: msg,
                                manual,
                                matchId: card.matchId,
                            });
                            lastOutcome = {
                                ok: false,
                                status: 'error',
                                botId: bot.id,
                                botLogin: bot.login,
                                presetName,
                                erCode,
                                message: msg,
                            };
                            continue;
                        }
                        else {
                            // 2nd bot ALSO got 15/17/24 -> target issue! Reject target, NO cooldown on EITHER bot!
                            const msg = `Цель отклонена после 2x EResult ${erCode} (${firstPrivErrBot.botLogin} + ${bot.login}, без КД на ботов)`;
                            this.recordEvent({
                                targetSteamId64: card.steamId64,
                                targetName: card.personaName,
                                botId: bot.id,
                                botLogin: bot.login,
                                presetName,
                                presetMode,
                                status: 'rejected',
                                erCode,
                                message: msg,
                                manual,
                                matchId: card.matchId,
                            });
                            lastOutcome = {
                                ok: false,
                                status: 'rejected',
                                targetRejected: true,
                                botId: bot.id,
                                botLogin: bot.login,
                                presetName,
                                erCode,
                                message: msg,
                            };
                            return lastOutcome;
                        }
                    }
                    // EResult 84 (RateLimitExceeded) -> IP quarantine (incl. __DIRECT__) + proxy rotate + stepped/48h cooldown
                    if (erCode === 84) {
                        const errNow = Date.now();
                        this.proxyRateLimitUntil.set(pKey, errNow + PROXY_QUARANTINE_MS);
                        excludeProxyKeys.add(pKey);
                        await this.handleEr84OnBot(bot, errNow);
                        const msg = `EResult 84 на ${bot.login} (карантин IP ${pKey === DIRECT_PROXY_KEY ? 'DIRECT' : 'прокси'} 15м)`;
                        this.recordEvent({
                            targetSteamId64: card.steamId64,
                            targetName: card.personaName,
                            botId: bot.id,
                            botLogin: bot.login,
                            presetName,
                            presetMode,
                            status: 'error',
                            erCode: 84,
                            message: msg,
                            manual,
                            matchId: card.matchId,
                        });
                        lastOutcome = {
                            ok: false,
                            status: 'error',
                            botId: bot.id,
                            botLogin: bot.login,
                            presetName,
                            erCode: 84,
                            message: msg,
                        };
                        continue;
                    }
                    // EResult 25 (LimitExceeded) -> 24h cooldown on bot
                    if (erCode === 25) {
                        const until = Date.now() + 24 * 3600_000;
                        this.db.updateSteamAccount(bot.id, {
                            status: 'cooldown',
                            cooldownUntil: until,
                            cooldownReason: 'Лимит друзей Steam (EResult 25) — 24ч',
                        });
                        const msg = `EResult 25 на ${bot.login} — КД 24ч`;
                        this.recordEvent({
                            targetSteamId64: card.steamId64,
                            targetName: card.personaName,
                            botId: bot.id,
                            botLogin: bot.login,
                            presetName,
                            presetMode,
                            status: 'error',
                            erCode: 25,
                            message: msg,
                            manual,
                            matchId: card.matchId,
                        });
                        lastOutcome = {
                            ok: false,
                            status: 'error',
                            botId: bot.id,
                            botLogin: bot.login,
                            presetName,
                            erCode: 25,
                            message: msg,
                        };
                        continue;
                    }
                    // Other Steam error -> record, no re-queue
                    const msg = `Ошибка addFriend (EResult ${erCode}): ${inviteRes.error ?? 'unknown'}`;
                    this.recordEvent({
                        targetSteamId64: card.steamId64,
                        targetName: card.personaName,
                        botId: bot.id,
                        botLogin: bot.login,
                        presetName,
                        presetMode,
                        status: 'error',
                        erCode,
                        message: msg,
                        manual,
                        matchId: card.matchId,
                    });
                    lastOutcome = {
                        ok: false,
                        status: 'error',
                        botId: bot.id,
                        botLogin: bot.login,
                        presetName,
                        erCode,
                        message: msg,
                    };
                }
                finally {
                    this.inFlightBotIds.delete(bot.id);
                    if (presetSteamId)
                        this.inFlightPresetSteamIds.delete(presetSteamId);
                    if (presetNameLower)
                        this.inFlightPresetNamesLower.delete(presetNameLower);
                }
            }
            // Re-queue ONLY if noBotsAvailable === true, retries < 1, free accounts STILL exist, AND target is still fresh
            if (!manual && lastOutcome.noBotsAvailable && task.retries < 1) {
                const retryNow = getNow();
                const stillFresh = checkAutoDispatchFreshness(card, settings, retryNow);
                if (stillFresh.ok && this.hasAvailableAccounts(retryNow)) {
                    this.pendingQueue.push({ ...task, retries: task.retries + 1 });
                    this.recordEvent({
                        targetSteamId64: card.steamId64,
                        targetName: card.personaName,
                        presetMode,
                        status: 'no_bots',
                        message: `${lastOutcome.message} (возвращено в очередь, повтор ${task.retries + 1}/1)`,
                        manual: false,
                        matchId: card.matchId,
                    });
                }
                else if (!stillFresh.ok) {
                    this.eventBus.log('info', 'dispatch', `${card.personaName}: ${stillFresh.reason}`);
                }
            }
            return lastOutcome;
        }
        finally {
            this.inFlightSteamIds.delete(card.steamId64);
            this.broadcastStatus();
        }
    }
    async handleEr84OnBot(bot, now) {
        const history = (this.er84History.get(bot.id) ?? []).filter((ts) => now - ts < ER84_WINDOW_MS);
        history.push(now);
        this.er84History.set(bot.id, history);
        const dayAgo = now - 24 * 60 * 60 * 1000;
        const sent24h = bot.sentTimestamps.filter((ts) => ts >= dayAgo).length;
        // Trigger proxy auto-rotation first (rate_limit)
        await this.transport.rotateAccountProxy(bot.id, 'rate_limit', { reconnect: true });
        let cooldownMs;
        let reason;
        if (sent24h === 0 && history.length >= 2) {
            // Explicit 0/6 protection: 2nd EResult 84 within 2h with 0 sent in 24h -> 48h cooldown
            cooldownMs = 48 * 3600_000;
            reason = 'Пауза Steam (EResult 84 при 0/6) — 48ч';
        }
        else if (history.length >= 4) {
            cooldownMs = 24 * 3600_000;
            reason = 'Пауза Steam (EResult 84 x4 за 2ч) — 24ч';
        }
        else if (history.length === 3) {
            cooldownMs = 2 * 3600_000;
            reason = 'Пауза Steam (EResult 84 x3) — 2ч';
        }
        else if (history.length === 2) {
            cooldownMs = 45 * 60_000;
            reason = 'Пауза Steam (EResult 84 x2) — 45 мин';
        }
        else {
            cooldownMs = 12 * 60_000;
            reason = 'Пауза Steam (EResult 84) — 12 мин';
        }
        const updated = this.db.updateSteamAccount(bot.id, {
            status: 'cooldown',
            cooldownUntil: now + cooldownMs,
            cooldownReason: reason,
        });
        if (updated) {
            this.eventBus.broadcast('account_updated', {
                account: this.steamPool.toPublicAccount(updated),
                summary: this.steamPool.getPoolSummary(),
            });
        }
        this.eventBus.log('warn', 'dispatch', `${bot.login}: ${reason}`);
    }
    applyFirstBotPrivErrorCooldown(botId, erCode) {
        const now = Date.now();
        const prev = (this.privErrCooldownHistory.get(botId) ?? []).filter((ts) => now - ts < PRIV_ERR_REPEAT_WINDOW_MS);
        prev.push(now);
        this.privErrCooldownHistory.set(botId, prev);
        const isRepeat = prev.length >= 2;
        const cooldownMs = isRepeat ? 24 * 3600_000 : 2 * 3600_000;
        const reason = isRepeat
            ? `Повторная ошибка аккаунта (EResult ${erCode}) — 24ч`
            : `Ошибка аккаунта подтверждена 2-м ботом (EResult ${erCode}) — 2ч`;
        const updated = this.db.updateSteamAccount(botId, {
            status: 'cooldown',
            cooldownUntil: now + cooldownMs,
            cooldownReason: reason,
        });
        if (updated) {
            this.eventBus.broadcast('account_updated', {
                account: this.steamPool.toPublicAccount(updated),
                summary: this.steamPool.getPoolSummary(),
            });
            this.eventBus.log('warn', 'dispatch', `${updated.login}: ${reason}`);
        }
    }
    collectActiveAccountExclusions(currentBotId) {
        const steamIds = new Set(this.inFlightPresetSteamIds);
        const namesLower = new Set(this.inFlightPresetNamesLower);
        for (const acc of this.db.listSteamAccounts()) {
            if (acc.id === currentBotId)
                continue;
            if (!acc.enabled && acc.status === 'offline' && !acc.hold)
                continue;
            if (acc.displayName.trim()) {
                namesLower.add(acc.displayName.trim().toLowerCase());
            }
            if (acc.hold?.appliedProfile?.trim()) {
                namesLower.add(acc.hold.appliedProfile.trim().toLowerCase());
            }
        }
        return { steamIds, namesLower };
    }
    recordEvent(input) {
        const ev = {
            ...input,
            id: crypto.randomUUID(),
            timestamp: Date.now(),
        };
        this.recentEvents = [ev, ...this.recentEvents].slice(0, 50);
        this.eventBus.broadcast('dispatch_event', ev);
        return ev;
    }
    broadcastStatus() {
        this.eventBus.broadcast('dispatch_status', this.getStatusSnapshot());
    }
    pruneAttemptedAt(now) {
        for (const [sid, ts] of this.attemptedAt.entries()) {
            if (now - ts >= ATTEMPT_DEDUP_TTL_MS) {
                this.attemptedAt.delete(sid);
            }
        }
    }
}
