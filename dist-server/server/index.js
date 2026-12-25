import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { AppDatabase } from './db.js';
import { DeadlockProducer } from './deadlockProducer.js';
import { DeadlockRadar } from './deadlockRadar.js';
import { RealtimeEventBus } from './eventBus.js';
import { DeadlockFriendDispatcher } from './friendDispatcher.js';
import { HttpProxyPool } from './httpProxyPool.js';
import { SearchPauseController } from './searchPauseController.js';
import { SteamWebApiClient } from './steamClient.js';
import { SteamAccountPool } from './steamPool.js';
import { ValuationEngine, evaluateInventoryThreshold } from './valuationEngine.js';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
function escapeCsvCell(value) {
    const str = value == null ? '' : String(value);
    if (/[",\r\n]/.test(str)) {
        return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
}
export async function createServer(options = {}) {
    const app = Fastify({ logger: false, bodyLimit: 10 * 1024 * 1024 });
    await app.register(cors, { origin: true });
    const db = new AppDatabase(options.dbPath);
    const eventBus = new RealtimeEventBus();
    eventBus.setLogPersister((entry) => db.insertLog(entry));
    const initialSettings = db.getSettings();
    const proxyPool = new HttpProxyPool(initialSettings.httpProxies);
    const steamClient = new SteamWebApiClient(proxyPool);
    const valuationEngine = new ValuationEngine(db, proxyPool, eventBus);
    valuationEngine.syncTokens(initialSettings.lolzApiTokens);
    const producer = new DeadlockProducer(db, steamClient, valuationEngine, proxyPool, eventBus);
    const radar = new DeadlockRadar(db, producer, steamClient, valuationEngine, eventBus);
    const steamPool = new SteamAccountPool(db, proxyPool, eventBus);
    const dispatcher = new DeadlockFriendDispatcher(db, steamPool, steamClient, eventBus, { radar });
    const pauseController = new SearchPauseController(db, steamPool, eventBus);
    const buildStatus = () => {
        const settings = db.getSettings();
        const pausedByNoAccounts = pauseController.evaluate({ triggerResume: false });
        const prodStatus = producer.getStatusSnapshot();
        const radarStatus = radar.getStatusSnapshot();
        const valStats = valuationEngine.getConcurrencyStats();
        const accSummary = steamPool.getPoolSummary();
        const dispatchSnap = dispatcher.getStatusSnapshot();
        return {
            matchStreamActive: prodStatus.matchStreamActive,
            onlineRadarActive: radarStatus.onlineRadarActive,
            activeMatchesPolling: prodStatus.activeMatchesPolling,
            radarEnrichActive: radarStatus.radarEnrichActive,
            dbDriver: db.driver,
            heroesCached: prodStatus.heroesCached,
            ranksCached: prodStatus.ranksCached,
            proxyCount: proxyPool.size(),
            lolzTokenCount: valuationEngine.getTokenCount(),
            steamApiConfigured: settings.steamApiKey.trim().length > 0,
            lastStreamPollAt: prodStatus.lastStreamPollAt,
            lastRadarPollAt: radarStatus.lastRadarPollAt,
            retryAfterUntil: prodStatus.retryAfterUntil,
            dedupCacheSize: prodStatus.dedupCacheSize,
            valuationQueueDepth: valuationEngine.getQueueDepth(),
            sseClients: eventBus.getClientCount(),
            currentConcurrency: valStats.currentConcurrency,
            rateLimit429Count: valStats.rateLimit429Count,
            streamQueueDepth: radarStatus.streamQueueDepth,
            accountsOnline: accSummary.online,
            accountsTotal: accSummary.total,
            unreadChatsTotal: db.getTotalUnreadChatsCount(),
            autoDispatchEnabled: dispatchSnap.autoDispatchEnabled,
            dispatchQueueLength: dispatchSnap.queueLength,
            pausedByNoAccounts,
        };
    };
    pauseController.setHooks({
        onStateChange: () => {
            eventBus.broadcast('status', buildStatus());
        },
        onPause: () => {
            producer.abortInFlight();
            dispatcher.clearPendingQueue('Пауза: нет свободных аккаунтов');
            radar.abortInFlightAndClearQueues('Пауза: нет свободных аккаунтов');
        },
        onResume: () => {
            dispatcher.pruneExpiredQueue();
            const settings = db.getSettings();
            if (settings.matchStreamEnabled) {
                void producer.pollRecentlyFetched();
                if (settings.activeMatchesPollingEnabled) {
                    void producer.pollActiveMatches();
                }
            }
            if (settings.onlineRadarEnabled) {
                void radar.pollOnlineRadar();
            }
            if (settings.radarEnrichEnabled) {
                void radar.runEnrichWorkerBatch();
            }
        },
    });
    producer.setPauseChecker(() => pauseController.evaluate({ triggerResume: false }));
    radar.setPauseChecker(() => pauseController.evaluate({ triggerResume: false }));
    const unsubAvailability = steamPool.onAvailabilityChange(() => {
        if (!steamPool.hasAvailableAccounts()) {
            const settings = db.getSettings();
            if (settings.autoDispatchEnabled || settings.pauseSearchWhenNoAccounts) {
                producer.abortInFlight();
                dispatcher.clearPendingQueue('Нет свободных аккаунтов Steam');
                radar.abortInFlightAndClearQueues('Нет свободных аккаунтов Steam');
            }
        }
        pauseController.evaluate({ triggerResume: true });
    });
    // Heartbeat + periodic status & auto-pause re-evaluation (catches 24h window / cooldown expiry)
    const heartbeatTimer = setInterval(() => {
        pauseController.evaluate({ triggerResume: true });
        eventBus.sendHeartbeat();
        if (eventBus.getClientCount() > 0) {
            eventBus.broadcast('status', buildStatus());
        }
    }, 15_000);
    // ---- SSE Real-time Endpoint ----
    app.get('/api/events', async (req, reply) => {
        reply.hijack();
        const res = reply.raw;
        res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
            'Access-Control-Allow-Origin': '*',
        });
        res.flushHeaders?.();
        eventBus.addClient(res);
        eventBus.broadcast('status', buildStatus());
        req.raw.on('close', () => {
            eventBus.removeClient(res);
        });
    });
    // ---- Bootstrap ----
    app.get('/api/bootstrap', async () => {
        return {
            settings: db.getSettings(),
            status: buildStatus(),
            feed: db.getFeedCards(200, 0),
            feedTotalCount: db.getFeedTotalCount(),
            logs: db.getRecentLogs(120),
            analytics: db.getAnalyticsSnapshot(producer.getRanksList()),
            heroes: producer.getHeroesList(),
            ranks: producer.getRanksList(),
            accounts: steamPool.listAccountsPublic(),
            accountsSummary: steamPool.getPoolSummary(),
            privacyJob: steamPool.getPrivacyJobStatus(),
            chats: db.listSteamChats(),
            proxyPool: steamPool.getProxyPoolSnapshot(),
            dispatch: dispatcher.getStatusSnapshot(),
        };
    });
    app.get('/api/status', async () => buildStatus());
    // ---- Settings ----
    app.get('/api/settings', async () => db.getSettings());
    app.put('/api/settings', async (req) => {
        const patch = req.body ?? {};
        const updated = db.saveSettings(patch);
        proxyPool.updateProxies(updated.httpProxies);
        valuationEngine.syncTokens(updated.lolzApiTokens);
        producer.applySettings(updated);
        radar.applySettings(updated);
        if (patch.matchStreamEnabled === false) {
            dispatcher.clearPendingQueue('Поток матчей остановлен');
            radar.clearStreamQueue('Поток матчей остановлен');
        }
        if (!updated.matchStreamEnabled && !updated.onlineRadarEnabled) {
            radar.cancelActiveSearch('Поиск остановлен');
        }
        pauseController.evaluate({ triggerResume: true });
        const status = buildStatus();
        eventBus.broadcast('status', status);
        eventBus.broadcast('proxy_pool', steamPool.getProxyPoolSnapshot());
        return { settings: updated, status };
    });
    // ---- Feed ----
    app.get('/api/feed', async (req) => {
        const limit = Math.min(500, Math.max(1, Number(req.query.limit ?? 200) || 200));
        const offset = Math.max(0, Number(req.query.offset ?? 0) || 0);
        return {
            items: db.getFeedCards(limit, offset),
            totalCount: db.getFeedTotalCount(),
            limit,
            offset,
        };
    });
    app.patch('/api/feed/:id/note', async (req, reply) => {
        const id = Number(req.params.id);
        if (!Number.isFinite(id) || id <= 0) {
            return reply.code(400).send({ error: 'Invalid feed card ID' });
        }
        const updated = db.updateFeedCardNote(id, String(req.body?.note ?? ''));
        if (!updated) {
            return reply.code(404).send({ error: 'Feed card not found' });
        }
        eventBus.broadcast('feed_updated', updated);
        return updated;
    });
    app.delete('/api/feed', async () => {
        db.clearFeedCards();
        eventBus.log('info', 'system', 'Лента карточек очищена');
        return { ok: true };
    });
    app.post('/api/feed/lookup-steamid', async (req, reply) => {
        const query = String(req.body?.query ?? '').trim();
        if (!query) {
            return reply.code(400).send({ error: 'Введите SteamID64, account_id или ссылку на профиль Steam' });
        }
        try {
            return await radar.lookupPlayerByQuery(query, {
                skipNetwork: Boolean(req.body?.skipNetwork),
            });
        }
        catch (err) {
            return reply.code(400).send({
                error: err instanceof Error ? err.message : String(err),
            });
        }
    });
    // ---- Logs ----
    app.get('/api/logs', async (req) => {
        const limit = Math.min(500, Math.max(1, Number(req.query.limit ?? 150) || 150));
        return { items: db.getRecentLogs(limit) };
    });
    app.delete('/api/logs', async () => {
        db.clearLogs();
        return { ok: true };
    });
    // ---- Manual Trigger Endpoints ----
    app.post('/api/stream/poll-now', async () => {
        const res = await producer.pollRecentlyFetched();
        eventBus.broadcast('status', buildStatus());
        return res;
    });
    app.post('/api/radar/poll-now', async () => {
        const res = await radar.pollOnlineRadar();
        eventBus.broadcast('status', buildStatus());
        return res;
    });
    // ---- Radar Pool & History ----
    app.get('/api/radar/pool', async (req) => {
        const q = req.query;
        const result = db.queryRadarPool({
            search: q.search,
            rankTier: q.rankTier ? Number(q.rankTier) : null,
            mode: q.mode,
            region: q.region,
            minUsd: q.minUsd ? Number(q.minUsd) : null,
            passedOnly: q.passedOnly === 'true' || q.passedOnly === '1',
            limit: q.limit ? Number(q.limit) : 100,
            offset: q.offset ? Number(q.offset) : 0,
        });
        return {
            ...result,
            stats: db.getRadarPoolStats(),
        };
    });
    app.post('/api/radar/import', async (req, reply) => {
        const text = String(req.body?.text ?? '').trim();
        if (!text) {
            return reply.code(400).send({ error: 'Список ID пуст' });
        }
        const result = await radar.importIdentifiers(text, { enrich: Boolean(req.body?.enrich) });
        return { ...result, stats: db.getRadarPoolStats() };
    });
    app.post('/api/radar/evaluate-now', async (req) => {
        const body = req.body ?? {};
        if (body.steamId64 && body.accountId) {
            const settings = db.getSettings();
            const val = await valuationEngine.evaluateProfile(body.steamId64, settings, { forceRefresh: true });
            const thresh = evaluateInventoryThreshold(val, settings.thresholds);
            db.upsertRadarPlayer({
                accountId: body.accountId,
                steamId64: body.steamId64,
                totalUsd: val.totalUsd,
                cs2Usd: val.cs2Usd,
                dotaUsd: val.dotaUsd,
                rustUsd: val.rustUsd,
                passedThreshold: thresh.passed,
                valuationStatus: val.status,
                inventoryCheckedAt: val.checkedAt,
                nextEvalAt: val.status === 'error' ? Date.now() + 5 * 60_000 : 0,
            });
            eventBus.broadcast('pool_stats', db.getRadarPoolStats());
            return { evaluated: 1, valuation: val, passed: thresh.passed };
        }
        const evaluated = await radar.runValuationWorkerBatch(Math.min(24, Math.max(1, Number(body.maxProfiles ?? 8) || 8)));
        return { evaluated, stats: db.getRadarPoolStats() };
    });
    app.get('/api/radar/export', async (req, reply) => {
        const format = (req.query.format ?? 'json').toLowerCase();
        const passedOnly = req.query.passedOnly === 'true' || req.query.passedOnly === '1';
        const { items } = db.queryRadarPool({ passedOnly, limit: 5000, offset: 0 });
        const stamp = new Date().toISOString().slice(0, 10);
        if (format === 'csv') {
            const headers = [
                'account_id',
                'steam_id64',
                'persona_name',
                'profile_url',
                'rank_tier',
                'last_mode',
                'region',
                'total_usd',
                'cs2_usd',
                'dota_usd',
                'rust_usd',
                'passed_threshold',
                'valuation_status',
                'last_match_id',
                'last_game_id',
                'persona_state',
                'inventory_checked_at',
                'last_trigger_at',
            ];
            const lines = [
                headers.join(','),
                ...items.map((row) => [
                    row.accountId,
                    row.steamId64,
                    row.personaName,
                    `https://steamcommunity.com/profiles/${row.steamId64}/`,
                    row.rankTier,
                    row.lastMode,
                    row.region,
                    row.totalUsd.toFixed(2),
                    row.cs2Usd.toFixed(2),
                    row.dotaUsd.toFixed(2),
                    row.rustUsd.toFixed(2),
                    row.passedThreshold ? '1' : '0',
                    row.valuationStatus,
                    row.lastMatchId ?? '',
                    row.lastGameId ?? '',
                    row.personaState,
                    row.inventoryCheckedAt ? new Date(row.inventoryCheckedAt).toISOString() : '',
                    row.lastTriggerAt ? new Date(row.lastTriggerAt).toISOString() : '',
                ]
                    .map(escapeCsvCell)
                    .join(',')),
            ];
            reply.header('Content-Type', 'text/csv; charset=utf-8');
            reply.header('Content-Disposition', `attachment; filename="deadlock-radar-pool-${stamp}.csv"`);
            return `\uFEFF${lines.join('\r\n')}`;
        }
        reply.header('Content-Type', 'application/json; charset=utf-8');
        reply.header('Content-Disposition', `attachment; filename="deadlock-radar-pool-${stamp}.json"`);
        return JSON.stringify({ exportedAt: new Date().toISOString(), count: items.length, items }, null, 2);
    });
    // ---- Analytics ----
    app.get('/api/analytics', async () => db.getAnalyticsSnapshot(producer.getRanksList()));
    // ---- Friend Invite Dispatch ----
    app.get('/api/dispatch/status', async () => dispatcher.getStatusSnapshot());
    app.post('/api/dispatch/send', async (req, reply) => {
        const body = req.body ?? {};
        let card = body.card ?? null;
        if (!card && body.cardId) {
            card = db.getFeedCardById(Number(body.cardId));
        }
        if (!card && body.steamId64) {
            card = db.getLatestFeedCardForSteamId(body.steamId64);
        }
        if (!card) {
            return reply.code(404).send({ error: 'Карточка игрока не найдена' });
        }
        const forcedBotId = body.botId != null && body.botId !== 'auto' && Number.isFinite(Number(body.botId))
            ? Number(body.botId)
            : undefined;
        const outcome = await dispatcher.dispatchManual(card, {
            botId: forcedBotId,
            presetMode: body.presetMode,
        });
        eventBus.broadcast('status', buildStatus());
        return {
            outcome,
            dispatch: dispatcher.getStatusSnapshot(),
        };
    });
    // ---- Proxy Pool & Diagnostics ----
    app.get('/api/proxies/pool', async () => steamPool.getProxyPoolSnapshot());
    app.post('/api/proxies/pool', async (req) => {
        const body = req.body ?? {};
        const patch = {};
        if (body.rawText !== undefined)
            patch.httpProxies = body.rawText;
        if (body.autoRotateProxyOnLimit !== undefined) {
            patch.autoRotateProxyOnLimit = Boolean(body.autoRotateProxyOnLimit);
        }
        const updated = db.saveSettings(patch);
        proxyPool.updateProxies(updated.httpProxies);
        if (body.testNow) {
            await proxyPool.checkAllProxies(undefined, { force: true });
        }
        const snapshot = steamPool.getProxyPoolSnapshot();
        eventBus.broadcast('proxy_pool', snapshot);
        eventBus.broadcast('status', buildStatus());
        eventBus.log('info', 'proxy', `Пул прокси сохранён: всего ${snapshot.summary.total}, живых ${snapshot.summary.alive}, КД ${snapshot.summary.cooldown}, не работают ${snapshot.summary.dead}`);
        return snapshot;
    });
    app.post('/api/proxies/pool/test', async (req) => {
        if (req.body?.rawText !== undefined) {
            db.saveSettings({ httpProxies: req.body.rawText });
            proxyPool.updateProxies(req.body.rawText);
        }
        await proxyPool.checkAllProxies(undefined, { force: req.body?.force !== false });
        const snapshot = steamPool.getProxyPoolSnapshot();
        eventBus.broadcast('proxy_pool', snapshot);
        eventBus.log(snapshot.summary.alive > 0 ? 'success' : 'warn', 'proxy', `Проверка пула прокси: живых ${snapshot.summary.alive}/${snapshot.summary.total}, в КД ${snapshot.summary.cooldown}, не работают ${snapshot.summary.dead}`);
        return snapshot;
    });
    app.post('/api/proxies/pool/assign-missing', async () => {
        const res = await steamPool.assignMissingProxies();
        const snapshot = steamPool.getProxyPoolSnapshot();
        return { ...res, proxyPool: snapshot };
    });
    // Backward-compatible legacy proxy test route
    app.post('/api/proxies/test', async (req) => {
        const text = req.body?.proxies ?? db.getSettings().httpProxies;
        const results = await proxyPool.testProxyList(text);
        const okCount = results.filter((r) => r.ok).length;
        eventBus.log(okCount > 0 ? 'success' : 'warn', 'proxy', `Проверка прокси завершена: доступно ${okCount}/${results.length}`);
        return { results, okCount, total: results.length };
    });
    app.post('/api/steam/test', async (req) => {
        const key = (req.body?.apiKey ?? db.getSettings().steamApiKey).trim();
        if (!key)
            return { ok: false, error: 'Ключ Steam Web API не указан' };
        const result = await steamClient.verifyApiKey(key);
        eventBus.log(result.ok ? 'success' : 'error', 'steam', result.ok
            ? `Steam Web API ключ валиден (пробный профиль: ${result.sampleName})`
            : `Проверка Steam Web API не прошла: ${result.error}`);
        return result;
    });
    // ---- Steam Accounts Pool ----
    app.get('/api/accounts', async () => ({
        items: steamPool.listAccountsPublic(),
        summary: steamPool.getPoolSummary(),
    }));
    app.post('/api/accounts/import', async (req, reply) => {
        const body = req.body ?? {};
        if (!body.credentialsText?.trim() && (!body.maFiles || body.maFiles.length === 0)) {
            return reply.code(400).send({ error: 'Передайте login:pass и/или .maFile' });
        }
        const result = await steamPool.importAccounts(body);
        eventBus.broadcast('status', buildStatus());
        return { ...result, summary: steamPool.getPoolSummary() };
    });
    app.post('/api/accounts/qr/start', async (req, reply) => {
        try {
            const session = await steamPool.startQrLogin(req.body ?? {});
            return session;
        }
        catch (err) {
            return reply
                .code(500)
                .send({ error: err instanceof Error ? err.message : String(err) });
        }
    });
    app.post('/api/accounts/:id/toggle', async (req, reply) => {
        const id = Number(req.params.id);
        const updated = await steamPool.toggleAccount(id, req.body?.enabled);
        if (!updated)
            return reply.code(404).send({ error: 'Аккаунт не найден' });
        eventBus.broadcast('status', buildStatus());
        return { account: updated, summary: steamPool.getPoolSummary() };
    });
    app.post('/api/accounts/:id/reconnect', async (req, reply) => {
        const id = Number(req.params.id);
        const updated = await steamPool.connectAccount(id, { manual: true });
        if (!updated)
            return reply.code(404).send({ error: 'Аккаунт не найден' });
        eventBus.broadcast('status', buildStatus());
        return { account: updated, summary: steamPool.getPoolSummary() };
    });
    app.post('/api/accounts/:id/reset-cooldown', async (req, reply) => {
        const id = Number(req.params.id);
        const updated = await steamPool.resetAccountCooldown(id);
        if (!updated)
            return reply.code(404).send({ error: 'Аккаунт не найден' });
        eventBus.broadcast('status', buildStatus());
        return { account: updated, summary: steamPool.getPoolSummary() };
    });
    app.get('/api/accounts/:id/totp', async (req, reply) => {
        const id = Number(req.params.id);
        try {
            return steamPool.generateAccountTotp(id);
        }
        catch (err) {
            return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
        }
    });
    app.get('/api/accounts/privacy/status', async () => {
        return steamPool.getPrivacyJobStatus();
    });
    app.post('/api/accounts/privacy/apply-all', async (req) => {
        const force = Boolean(req.body?.force);
        if (req.body?.sync) {
            return steamPool.applyStealthPrivacyAll({ force });
        }
        return steamPool.startStealthPrivacyAllJob({ force });
    });
    app.post('/api/accounts/:id/privacy', async (req, reply) => {
        const id = Number(req.params.id);
        const res = await steamPool.applyStealthPrivacy(id);
        if (!res.ok)
            return reply.code(400).send(res);
        return res;
    });
    app.post('/api/accounts/:id/release-hold', async (req, reply) => {
        const id = Number(req.params.id);
        const updated = steamPool.releaseAccountHold(id);
        if (!updated)
            return reply.code(404).send({ error: 'Аккаунт не найден' });
        eventBus.broadcast('status', buildStatus());
        return { account: updated, summary: steamPool.getPoolSummary() };
    });
    app.patch('/api/accounts/:id', async (req, reply) => {
        const id = Number(req.params.id);
        const updated = await steamPool.updateAccountConfig(id, req.body ?? {});
        if (!updated)
            return reply.code(404).send({ error: 'Аккаунт не найден' });
        eventBus.broadcast('status', buildStatus());
        return { account: updated, summary: steamPool.getPoolSummary() };
    });
    app.delete('/api/accounts/:id', async (req, reply) => {
        const id = Number(req.params.id);
        const ok = steamPool.deleteAccount(id);
        if (!ok)
            return reply.code(404).send({ error: 'Аккаунт не найден' });
        eventBus.broadcast('status', buildStatus());
        return { ok: true, summary: steamPool.getPoolSummary() };
    });
    // ---- Steam Chats ----
    app.get('/api/chats', async () => ({
        items: db.listSteamChats(),
        unreadTotal: db.getTotalUnreadChatsCount(),
    }));
    app.get('/api/chats/:id/messages', async (req, reply) => {
        const id = Number(req.params.id);
        const chat = db.getSteamChatById(id);
        if (!chat)
            return reply.code(404).send({ error: 'Чат не найден' });
        const limit = Number(req.query.limit ?? 200) || 200;
        return { chat, items: db.getSteamMessages(id, limit) };
    });
    app.post('/api/chats/:id/send', async (req, reply) => {
        const id = Number(req.params.id);
        try {
            return await steamPool.sendChatMessage(id, String(req.body?.body ?? ''));
        }
        catch (err) {
            return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
        }
    });
    app.post('/api/chats/:id/read', async (req, reply) => {
        const id = Number(req.params.id);
        const chat = steamPool.markChatRead(id);
        if (!chat)
            return reply.code(404).send({ error: 'Чат не найден' });
        eventBus.broadcast('status', buildStatus());
        return { chat, unreadTotal: db.getTotalUnreadChatsCount() };
    });
    app.patch('/api/chats/:id/note', async (req, reply) => {
        const id = Number(req.params.id);
        const chat = steamPool.updateChatNote(id, String(req.body?.note ?? ''));
        if (!chat)
            return reply.code(404).send({ error: 'Чат не найден' });
        return chat;
    });
    app.post('/api/chats/:id/refresh-dossier', async (req, reply) => {
        const id = Number(req.params.id);
        try {
            return await steamPool.refreshChatDossier(id, steamClient, producer);
        }
        catch (err) {
            return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
        }
    });
    app.post('/api/chats/:id/friend-action', async (req, reply) => {
        const id = Number(req.params.id);
        const action = req.body?.action === 'remove' ? 'remove' : 'add';
        try {
            const chat = await steamPool.addOrRemoveChatFriend(id, action);
            return { chat };
        }
        catch (err) {
            return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
        }
    });
    app.post('/api/chats/:id/track', async (req, reply) => {
        const id = Number(req.params.id);
        try {
            return steamPool.toggleChatTracked(id, req.body?.tracked);
        }
        catch (err) {
            return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
        }
    });
    // ---- Serve Built Frontend in Production ----
    const distDirCandidates = [
        path.resolve(process.cwd(), 'dist'),
        path.resolve(__dirname, '../../dist'),
    ];
    const distDir = distDirCandidates.find((d) => fs.existsSync(path.join(d, 'index.html')));
    if (distDir) {
        await app.register(fastifyStatic, {
            root: distDir,
            prefix: '/',
            wildcard: false,
        });
        app.setNotFoundHandler((req, reply) => {
            if (req.url.startsWith('/api/')) {
                return reply.code(404).send({ error: 'API route not found' });
            }
            return reply.sendFile('index.html');
        });
    }
    // Lifecycle startup & shutdown hooks
    if (!options.skipAssetInit) {
        void producer.initAssets().then(() => {
            producer.applySettings(initialSettings);
            radar.applySettings(initialSettings);
            steamPool.start();
            dispatcher.start();
            eventBus.broadcast('status', buildStatus());
        });
    }
    app.addHook('onClose', async () => {
        unsubAvailability();
        clearInterval(heartbeatTimer);
        dispatcher.stop();
        producer.stop();
        radar.stop();
        steamPool.stop();
        await proxyPool.close();
        db.close();
    });
    return {
        app,
        db,
        producer,
        radar,
        proxyPool,
        valuationEngine,
        steamPool,
        dispatcher,
        pauseController,
        eventBus,
    };
}
// Direct entry point
const isMainModule = process.argv[1] &&
    path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMainModule) {
    const port = Number(process.env.PORT ?? 3001);
    const host = process.env.HOST ?? '0.0.0.0';
    createServer({ port, host })
        .then(async ({ app, db }) => {
        await app.listen({ port, host });
        console.log(`[Refresher] Backend listening on http://127.0.0.1:${port} (SQLite: ${db.driver}, WAL mode)`);
        const shutdown = async () => {
            await app.close();
            process.exit(0);
        };
        process.on('SIGINT', shutdown);
        process.on('SIGTERM', shutdown);
    })
        .catch((err) => {
        console.error('Failed to start server:', err);
        process.exit(1);
    });
}
