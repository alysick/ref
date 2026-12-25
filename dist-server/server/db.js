import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { ALL_MODES, DEFAULT_RANKS, DEFAULT_SETTINGS, } from '../shared/types.js';
const require = createRequire(import.meta.url);
function openSqlite(filePath) {
    const dir = path.dirname(filePath);
    if (filePath !== ':memory:' && dir && !fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    // Primary: Node built-in node:sqlite (DatabaseSync)
    try {
        const nodeSqlite = require('node:sqlite');
        if (nodeSqlite && typeof nodeSqlite.DatabaseSync === 'function') {
            const db = new nodeSqlite.DatabaseSync(filePath);
            return { db, driver: 'node:sqlite' };
        }
    }
    catch {
        // Fallback to better-sqlite3 below
    }
    // Fallback: better-sqlite3
    try {
        const BetterSqlite3 = require('better-sqlite3');
        const db = new BetterSqlite3(filePath);
        return { db, driver: 'better-sqlite3' };
    }
    catch (err) {
        throw new Error(`Failed to initialize SQLite (tried node:sqlite and better-sqlite3): ${err instanceof Error ? err.message : String(err)}`);
    }
}
function toNum(v, fallback = 0) {
    if (typeof v === 'number' && Number.isFinite(v))
        return v;
    if (typeof v === 'bigint')
        return Number(v);
    if (typeof v === 'string' && v.trim() !== '') {
        const n = Number(v);
        if (Number.isFinite(n))
            return n;
    }
    return fallback;
}
function toStr(v, fallback = '') {
    return typeof v === 'string' ? v : v == null ? fallback : String(v);
}
function toNullableStr(v) {
    return v == null ? null : String(v);
}
function toNullableNum(v) {
    if (v == null)
        return null;
    const n = toNum(v, Number.NaN);
    return Number.isFinite(n) ? n : null;
}
const DEFAULT_ACCOUNT_STATS = {
    friendRequestsSent: 0,
    friendsAccepted: 0,
    messagesSent: 0,
    messagesReceived: 0,
    proxyRotations: 0,
    cancelledByTimeout: 0,
    errorsCount: 0,
    lastError: null,
};
export class AppDatabase {
    db;
    driver;
    constructor(dbPath = path.resolve(process.cwd(), 'data', 'deadlock-analytics.db')) {
        const opened = openSqlite(dbPath);
        this.db = opened.db;
        this.driver = opened.driver;
        this.initPragmas();
        this.initSchema();
        this.runMigrations();
    }
    initPragmas() {
        this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    }
    initSchema() {
        this.db.exec(`
      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS asset_cache (
        cache_key TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        fetched_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS price_cache (
        app_id INTEGER PRIMARY KEY,
        prices_json TEXT NOT NULL,
        fetched_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS seen_matches (
        match_id INTEGER PRIMARY KEY,
        seen_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_seen_matches_at ON seen_matches(seen_at);

      CREATE TABLE IF NOT EXISTS radar_pool (
        account_id INTEGER PRIMARY KEY,
        steam_id64 TEXT NOT NULL UNIQUE,
        persona_name TEXT NOT NULL DEFAULT '',
        avatar_full TEXT NOT NULL DEFAULT '',
        rank_tier INTEGER NOT NULL DEFAULT 0,
        last_mode TEXT NOT NULL DEFAULT 'Unranked',
        region TEXT NOT NULL DEFAULT 'Unknown',
        total_usd REAL NOT NULL DEFAULT 0,
        cs2_usd REAL NOT NULL DEFAULT 0,
        dota_usd REAL NOT NULL DEFAULT 0,
        rust_usd REAL NOT NULL DEFAULT 0,
        last_match_id INTEGER,
        last_teammates_json TEXT NOT NULL DEFAULT '[]',
        last_game_id TEXT,
        persona_state INTEGER NOT NULL DEFAULT 0,
        loc_country_code TEXT,
        visibility_state INTEGER NOT NULL DEFAULT 0,
        next_eval_at INTEGER NOT NULL DEFAULT 0,
        passed_threshold INTEGER NOT NULL DEFAULT 0,
        valuation_status TEXT NOT NULL DEFAULT 'unchecked',
        inventory_checked_at INTEGER,
        last_trigger_at INTEGER,
        source TEXT NOT NULL DEFAULT 'match_stream',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_radar_pool_rank ON radar_pool(rank_tier);
      CREATE INDEX IF NOT EXISTS idx_radar_pool_checked ON radar_pool(inventory_checked_at);
      CREATE INDEX IF NOT EXISTS idx_radar_pool_passed ON radar_pool(passed_threshold);
      CREATE INDEX IF NOT EXISTS idx_radar_pool_usd ON radar_pool(total_usd DESC);

      CREATE TABLE IF NOT EXISTS inventory_cache (
        steam_id64 TEXT PRIMARY KEY,
        cs2_usd REAL NOT NULL DEFAULT 0,
        dota_usd REAL NOT NULL DEFAULT 0,
        rust_usd REAL NOT NULL DEFAULT 0,
        total_usd REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        provider TEXT NOT NULL,
        checked_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_inv_cache_exp ON inventory_cache(expires_at);

      CREATE TABLE IF NOT EXISTS feed_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id INTEGER NOT NULL,
        steam_id64 TEXT NOT NULL,
        persona_name TEXT NOT NULL,
        avatar_full TEXT NOT NULL DEFAULT '',
        profile_url TEXT NOT NULL,
        persona_state INTEGER NOT NULL DEFAULT 0,
        game_id TEXT,
        loc_country_code TEXT,
        source TEXT NOT NULL,
        radar_event TEXT,
        match_id INTEGER NOT NULL,
        match_mode TEXT NOT NULL,
        match_end_time_ms INTEGER NOT NULL,
        match_duration_s INTEGER NOT NULL DEFAULT 0,
        event_time_ms INTEGER NOT NULL DEFAULT 0,
        rank_badge INTEGER NOT NULL DEFAULT 0,
        rank_tier INTEGER NOT NULL DEFAULT 0,
        rank_name TEXT NOT NULL DEFAULT 'Obscurus',
        rank_color TEXT NOT NULL DEFAULT '#64748b',
        rank_image TEXT,
        region TEXT NOT NULL DEFAULT 'Unknown',
        hero_id INTEGER NOT NULL DEFAULT 0,
        hero_name TEXT NOT NULL DEFAULT 'Unknown',
        hero_icon TEXT,
        kills INTEGER NOT NULL DEFAULT 0,
        deaths INTEGER NOT NULL DEFAULT 0,
        assists INTEGER NOT NULL DEFAULT 0,
        team INTEGER NOT NULL DEFAULT 0,
        winning_team INTEGER,
        cs2_usd REAL NOT NULL DEFAULT 0,
        dota_usd REAL NOT NULL DEFAULT 0,
        rust_usd REAL NOT NULL DEFAULT 0,
        total_usd REAL NOT NULL DEFAULT 0,
        valuation_provider TEXT NOT NULL DEFAULT 'lolz',
        roster_json TEXT NOT NULL DEFAULT '[]',
        note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_feed_created ON feed_entries(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_feed_source ON feed_entries(source);
      CREATE INDEX IF NOT EXISTS idx_feed_account_match ON feed_entries(account_id, match_id, source);

      CREATE TABLE IF NOT EXISTS check_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        level TEXT NOT NULL,
        category TEXT NOT NULL,
        message TEXT NOT NULL,
        meta_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_check_logs_ts ON check_logs(timestamp DESC);

      CREATE TABLE IF NOT EXISTS analytics_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'Unranked',
        source TEXT NOT NULL DEFAULT 'match_stream',
        count INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_analytics_ts ON analytics_events(timestamp);
      CREATE INDEX IF NOT EXISTS idx_analytics_type ON analytics_events(event_type);

      CREATE TABLE IF NOT EXISTS steam_accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        login TEXT NOT NULL UNIQUE,
        password TEXT NOT NULL DEFAULT '',
        mafile_json TEXT NOT NULL DEFAULT '',
        shared_secret TEXT NOT NULL DEFAULT '',
        refresh_token TEXT NOT NULL DEFAULT '',
        steam_id64 TEXT,
        display_name TEXT NOT NULL DEFAULT '',
        proxy_url TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'offline',
        cooldown_until INTEGER NOT NULL DEFAULT 0,
        cooldown_reason TEXT,
        avatar_cooldown_until INTEGER NOT NULL DEFAULT 0,
        privacy_applied_at INTEGER NOT NULL DEFAULT 0,
        inventory_privacy_status TEXT NOT NULL DEFAULT 'unknown',
        inventory_privacy_error TEXT,
        sent_timestamps_json TEXT NOT NULL DEFAULT '[]',
        hold_json TEXT,
        stats_json TEXT NOT NULL DEFAULT '{}',
        note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_steam_accounts_enabled ON steam_accounts(enabled);

      CREATE TABLE IF NOT EXISTS steam_chats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bot_id INTEGER NOT NULL,
        peer_steam_id64 TEXT NOT NULL,
        peer_name TEXT NOT NULL DEFAULT '',
        peer_avatar TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        unread_count INTEGER NOT NULL DEFAULT 0,
        last_message_at INTEGER NOT NULL DEFAULT 0,
        match_context_json TEXT,
        note TEXT NOT NULL DEFAULT '',
        UNIQUE(bot_id, peer_steam_id64)
      );
      CREATE INDEX IF NOT EXISTS idx_steam_chats_last ON steam_chats(last_message_at DESC);

      CREATE TABLE IF NOT EXISTS steam_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id INTEGER NOT NULL,
        bot_id INTEGER NOT NULL,
        peer_steam_id64 TEXT NOT NULL,
        direction TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_steam_messages_chat ON steam_messages(chat_id, created_at ASC);
    `);
    }
    runMigrations() {
        const alterStatements = [
            'ALTER TABLE radar_pool ADD COLUMN visibility_state INTEGER NOT NULL DEFAULT 0',
            'ALTER TABLE radar_pool ADD COLUMN next_eval_at INTEGER NOT NULL DEFAULT 0',
            "ALTER TABLE steam_accounts ADD COLUMN refresh_token TEXT NOT NULL DEFAULT ''",
            'ALTER TABLE steam_accounts ADD COLUMN privacy_applied_at INTEGER NOT NULL DEFAULT 0',
            "ALTER TABLE steam_accounts ADD COLUMN inventory_privacy_status TEXT NOT NULL DEFAULT 'unknown'",
            'ALTER TABLE steam_accounts ADD COLUMN inventory_privacy_error TEXT',
            'ALTER TABLE feed_entries ADD COLUMN event_time_ms INTEGER NOT NULL DEFAULT 0',
        ];
        for (const sql of alterStatements) {
            try {
                this.db.exec(sql);
            }
            catch {
                // Column already exists
            }
        }
        try {
            this.db.exec('CREATE INDEX IF NOT EXISTS idx_radar_pool_next_eval ON radar_pool(next_eval_at)');
        }
        catch {
            // Ignore index creation error on legacy schema
        }
    }
    close() {
        this.db.close();
    }
    // ---- Settings ----
    getSettings() {
        const envActive = process.env.ENABLE_ACTIVE_MATCHES_POLLING === 'true';
        const envEnrich = process.env.RADAR_ENRICH_ENABLED === 'true';
        const row = this.db
            .prepare('SELECT value_json FROM app_settings WHERE key = ?')
            .get('config');
        if (!row || typeof row.value_json !== 'string') {
            return {
                ...structuredClone(DEFAULT_SETTINGS),
                includeUnknownRegion: true,
                activeMatchesPollingEnabled: envActive,
                radarEnrichEnabled: envEnrich,
            };
        }
        try {
            const parsed = JSON.parse(row.value_json);
            return {
                ...DEFAULT_SETTINGS,
                ...parsed,
                includeUnknownRegion: true,
                activeMatchesPollingEnabled: envActive,
                radarEnrichEnabled: envEnrich,
                modes: { ...DEFAULT_SETTINGS.modes, ...(parsed.modes ?? {}) },
                regions: { ...DEFAULT_SETTINGS.regions, ...(parsed.regions ?? {}) },
                thresholds: { ...DEFAULT_SETTINGS.thresholds, ...(parsed.thresholds ?? {}) },
            };
        }
        catch {
            return {
                ...structuredClone(DEFAULT_SETTINGS),
                includeUnknownRegion: true,
                activeMatchesPollingEnabled: envActive,
                radarEnrichEnabled: envEnrich,
            };
        }
    }
    saveSettings(patch) {
        const current = this.getSettings();
        const merged = {
            ...current,
            ...patch,
            modes: { ...current.modes, ...(patch.modes ?? {}) },
            regions: { ...current.regions, ...(patch.regions ?? {}) },
            thresholds: { ...current.thresholds, ...(patch.thresholds ?? {}) },
        };
        // Clamp numeric ranges cleanly
        merged.maxMatchAgeMinutes = Math.min(60, Math.max(3, Math.round(merged.maxMatchAgeMinutes || 10)));
        merged.pollIntervalSec = Math.min(15, Math.max(5, Math.round(merged.pollIntervalSec || 6)));
        merged.onlineRadarIntervalSec = Math.min(120, Math.max(45, Math.round(merged.onlineRadarIntervalSec || 50)));
        merged.minRankTier = Math.min(11, Math.max(1, Math.round(merged.minRankTier || 1)));
        merged.maxRankTier = Math.min(11, Math.max(merged.minRankTier, Math.round(merged.maxRankTier || 11)));
        merged.valuedCacheHours = Math.min(6, Math.max(3, Number(merged.valuedCacheHours || 4)));
        merged.emptyPrivateCacheHours = Math.min(48, Math.max(6, Number(merged.emptyPrivateCacheHours || 18)));
        merged.autoRotateProxyOnLimit = Boolean(merged.autoRotateProxyOnLimit ?? true);
        merged.steamFriendMaxPer24h = Math.min(50, Math.max(1, Math.round(merged.steamFriendMaxPer24h || 6)));
        merged.steamFriendMinIntervalMin = Math.min(120, Math.max(0, Number(merged.steamFriendMinIntervalMin ?? 2)));
        merged.steamFriendHoldMinutes = Math.min(720, Math.max(5, Math.round(merged.steamFriendHoldMinutes || 45)));
        merged.ignoreAvatarCooldown = Boolean(merged.ignoreAvatarCooldown ?? false);
        merged.autoDispatchEnabled = Boolean(merged.autoDispatchEnabled ?? false);
        if (merged.profilePresetMode !== 'teammate_only' &&
            merged.profilePresetMode !== 'smart_outcome' &&
            merged.profilePresetMode !== 'top_enemy') {
            merged.profilePresetMode = 'teammate_only';
        }
        merged.dispatchMaxConcurrency = Math.min(3, Math.max(1, Math.round(merged.dispatchMaxConcurrency || 2)));
        merged.pauseSearchWhenNoAccounts = Boolean(merged.pauseSearchWhenNoAccounts ?? true);
        // Hard backend rules: unknown region always included as fallback; active polling & radar enrich controlled via env
        merged.includeUnknownRegion = true;
        merged.activeMatchesPollingEnabled = process.env.ENABLE_ACTIVE_MATCHES_POLLING === 'true';
        merged.radarEnrichEnabled = process.env.RADAR_ENRICH_ENABLED === 'true';
        this.db
            .prepare(`INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
            .run('config', JSON.stringify(merged), Date.now());
        return merged;
    }
    // ---- Asset Cache ----
    getAssetCache(cacheKey, maxAgeMs) {
        const row = this.db
            .prepare('SELECT payload_json, fetched_at FROM asset_cache WHERE cache_key = ?')
            .get(cacheKey);
        if (!row)
            return null;
        const fetchedAt = toNum(row.fetched_at);
        if (Date.now() - fetchedAt > maxAgeMs)
            return null;
        try {
            return JSON.parse(toStr(row.payload_json));
        }
        catch {
            return null;
        }
    }
    setAssetCache(cacheKey, payload) {
        this.db
            .prepare(`INSERT INTO asset_cache (cache_key, payload_json, fetched_at)
         VALUES (?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET payload_json = excluded.payload_json, fetched_at = excluded.fetched_at`)
            .run(cacheKey, JSON.stringify(payload), Date.now());
    }
    // ---- Price Cache ----
    getPriceCache(appId, maxAgeMs) {
        const row = this.db
            .prepare('SELECT prices_json, fetched_at FROM price_cache WHERE app_id = ?')
            .get(appId);
        if (!row)
            return null;
        if (Date.now() - toNum(row.fetched_at) > maxAgeMs)
            return null;
        try {
            return JSON.parse(toStr(row.prices_json));
        }
        catch {
            return null;
        }
    }
    setPriceCache(appId, prices) {
        this.db
            .prepare(`INSERT INTO price_cache (app_id, prices_json, fetched_at)
         VALUES (?, ?, ?)
         ON CONFLICT(app_id) DO UPDATE SET prices_json = excluded.prices_json, fetched_at = excluded.fetched_at`)
            .run(appId, JSON.stringify(prices), Date.now());
    }
    // ---- Seen Matches Deduplication ----
    loadRecentSeenMatches(ttlMs) {
        const cutoff = Date.now() - ttlMs;
        this.db.prepare('DELETE FROM seen_matches WHERE seen_at < ?').run(cutoff);
        const rows = this.db
            .prepare('SELECT match_id, seen_at FROM seen_matches WHERE seen_at >= ?')
            .all(cutoff);
        const map = new Map();
        for (const r of rows) {
            map.set(toNum(r.match_id), toNum(r.seen_at));
        }
        return map;
    }
    markMatchSeen(matchId, seenAt = Date.now()) {
        this.db
            .prepare(`INSERT INTO seen_matches (match_id, seen_at)
         VALUES (?, ?)
         ON CONFLICT(match_id) DO UPDATE SET seen_at = excluded.seen_at`)
            .run(matchId, seenAt);
    }
    pruneSeenMatches(ttlMs) {
        this.db.prepare('DELETE FROM seen_matches WHERE seen_at < ?').run(Date.now() - ttlMs);
    }
    // ---- Inventory Cache ----
    getCachedValuation(steamId64, now = Date.now()) {
        const row = this.db
            .prepare('SELECT * FROM inventory_cache WHERE steam_id64 = ? AND expires_at > ?')
            .get(steamId64, now);
        if (!row)
            return null;
        return {
            steamId64: toStr(row.steam_id64),
            cs2Usd: toNum(row.cs2_usd),
            dotaUsd: toNum(row.dota_usd),
            rustUsd: toNum(row.rust_usd),
            totalUsd: toNum(row.total_usd),
            status: toStr(row.status),
            provider: 'cache',
            checkedAt: toNum(row.checked_at),
        };
    }
    setCachedValuation(val, ttlMs) {
        const expiresAt = val.checkedAt + ttlMs;
        this.db
            .prepare(`INSERT INTO inventory_cache (
          steam_id64, cs2_usd, dota_usd, rust_usd, total_usd, status, provider, checked_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(steam_id64) DO UPDATE SET
          cs2_usd = excluded.cs2_usd,
          dota_usd = excluded.dota_usd,
          rust_usd = excluded.rust_usd,
          total_usd = excluded.total_usd,
          status = excluded.status,
          provider = excluded.provider,
          checked_at = excluded.checked_at,
          expires_at = excluded.expires_at`)
            .run(val.steamId64, val.cs2Usd, val.dotaUsd, val.rustUsd, val.totalUsd, val.status, val.provider, val.checkedAt, expiresAt);
    }
    // ---- Radar Pool ----
    upsertRadarPlayer(input) {
        const now = Date.now();
        const existing = this.db
            .prepare('SELECT * FROM radar_pool WHERE account_id = ?')
            .get(input.accountId);
        if (!existing) {
            this.db
                .prepare(`INSERT INTO radar_pool (
            account_id, steam_id64, persona_name, avatar_full, rank_tier, last_mode, region,
            total_usd, cs2_usd, dota_usd, rust_usd, last_match_id, last_teammates_json,
            last_game_id, persona_state, loc_country_code, visibility_state, next_eval_at,
            passed_threshold, valuation_status, inventory_checked_at, last_trigger_at,
            source, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(input.accountId, input.steamId64, input.personaName ?? '', input.avatarFull ?? '', input.rankTier ?? 0, input.lastMode ?? 'Unranked', input.region ?? 'Unknown', input.totalUsd ?? 0, input.cs2Usd ?? 0, input.dotaUsd ?? 0, input.rustUsd ?? 0, input.lastMatchId ?? null, input.lastTeammatesJson ?? '[]', input.lastGameId ?? null, input.personaState ?? 0, input.locCountryCode ?? null, input.visibilityState ?? 0, input.nextEvalAt ?? 0, input.passedThreshold ? 1 : 0, input.valuationStatus ?? 'unchecked', input.inventoryCheckedAt ?? null, input.lastTriggerAt ?? null, input.source ?? 'match_stream', now, now);
            return;
        }
        this.db
            .prepare(`UPDATE radar_pool SET
          steam_id64 = ?,
          persona_name = COALESCE(NULLIF(?, ''), persona_name),
          avatar_full = COALESCE(NULLIF(?, ''), avatar_full),
          rank_tier = CASE WHEN ? > 0 THEN ? ELSE rank_tier END,
          last_mode = COALESCE(NULLIF(?, ''), last_mode),
          region = CASE WHEN ? != '' AND ? != 'Unknown' THEN ? ELSE region END,
          total_usd = COALESCE(?, total_usd),
          cs2_usd = COALESCE(?, cs2_usd),
          dota_usd = COALESCE(?, dota_usd),
          rust_usd = COALESCE(?, rust_usd),
          last_match_id = COALESCE(?, last_match_id),
          last_teammates_json = COALESCE(?, last_teammates_json),
          last_game_id = CASE WHEN ? IS NOT NULL THEN ? ELSE last_game_id END,
          persona_state = COALESCE(?, persona_state),
          loc_country_code = COALESCE(?, loc_country_code),
          visibility_state = CASE WHEN ? > 0 THEN ? ELSE visibility_state END,
          next_eval_at = COALESCE(?, next_eval_at),
          passed_threshold = COALESCE(?, passed_threshold),
          valuation_status = COALESCE(?, valuation_status),
          inventory_checked_at = COALESCE(?, inventory_checked_at),
          last_trigger_at = COALESCE(?, last_trigger_at),
          updated_at = ?
        WHERE account_id = ?`)
            .run(input.steamId64, input.personaName ?? '', input.avatarFull ?? '', input.rankTier ?? 0, input.rankTier ?? 0, input.lastMode ?? '', input.region ?? '', input.region ?? '', input.region ?? '', input.totalUsd !== undefined ? input.totalUsd : null, input.cs2Usd !== undefined ? input.cs2Usd : null, input.dotaUsd !== undefined ? input.dotaUsd : null, input.rustUsd !== undefined ? input.rustUsd : null, input.lastMatchId !== undefined ? input.lastMatchId : null, input.lastTeammatesJson !== undefined ? input.lastTeammatesJson : null, input.lastGameId !== undefined ? input.lastGameId : null, input.lastGameId !== undefined ? input.lastGameId : null, input.personaState !== undefined ? input.personaState : null, input.locCountryCode !== undefined ? input.locCountryCode : null, input.visibilityState ?? 0, input.visibilityState ?? 0, input.nextEvalAt !== undefined ? input.nextEvalAt : null, input.passedThreshold !== undefined ? (input.passedThreshold ? 1 : 0) : null, input.valuationStatus !== undefined ? input.valuationStatus : null, input.inventoryCheckedAt !== undefined ? input.inventoryCheckedAt : null, input.lastTriggerAt !== undefined ? input.lastTriggerAt : null, now, input.accountId);
    }
    updateRadarPlayerOnlineState(accountId, gameId, personaState, personaName, avatarFull, locCountryCode, visibilityState) {
        this.db
            .prepare(`UPDATE radar_pool SET
          last_game_id = ?,
          persona_state = ?,
          persona_name = COALESCE(NULLIF(?, ''), persona_name),
          avatar_full = COALESCE(NULLIF(?, ''), avatar_full),
          loc_country_code = COALESCE(?, loc_country_code),
          visibility_state = CASE WHEN ? > 0 THEN ? ELSE visibility_state END,
          updated_at = ?
        WHERE account_id = ?`)
            .run(gameId, personaState, personaName ?? '', avatarFull ?? '', locCountryCode ?? null, visibilityState ?? 0, visibilityState ?? 0, Date.now(), accountId);
    }
    markRadarTriggered(accountId, lastMatchId, triggerAt = Date.now()) {
        this.db
            .prepare(`UPDATE radar_pool
         SET last_trigger_at = ?, last_match_id = COALESCE(?, last_match_id), updated_at = ?
         WHERE account_id = ?`)
            .run(triggerAt, lastMatchId ?? null, triggerAt, accountId);
    }
    getRadarPlayerByAccountId(accountId) {
        const row = this.db.prepare('SELECT * FROM radar_pool WHERE account_id = ?').get(accountId);
        return row ? this.mapRadarRow(row) : null;
    }
    getRadarPlayerBySteamId64(steamId64) {
        const row = this.db.prepare('SELECT * FROM radar_pool WHERE steam_id64 = ?').get(steamId64);
        return row ? this.mapRadarRow(row) : null;
    }
    getUncheckedRadarPlayers(limit, valuedStaleBeforeMs, emptyPrivateStaleBeforeMs = valuedStaleBeforeMs, nowMs = Date.now()) {
        const rows = this.db
            .prepare(`SELECT * FROM radar_pool
         WHERE next_eval_at <= ?
           AND (visibility_state = 0 OR visibility_state = 3)
           AND (
             inventory_checked_at IS NULL
             OR valuation_status IN ('unchecked', 'error')
             OR (valuation_status = 'ok' AND inventory_checked_at < ?)
             OR (valuation_status IN ('empty', 'private') AND inventory_checked_at < ?)
           )
         ORDER BY
           CASE WHEN inventory_checked_at IS NULL THEN 0 ELSE 1 END ASC,
           updated_at DESC
         LIMIT ?`)
            .all(nowMs, valuedStaleBeforeMs, emptyPrivateStaleBeforeMs, limit);
        return rows.map((r) => this.mapRadarRow(r));
    }
    getEligibleRadarMonitorPlayers(settings, limit = 5000) {
        const enabledModes = ALL_MODES.filter((m) => settings.modes[m]);
        const rows = this.db
            .prepare(`SELECT * FROM radar_pool
         WHERE passed_threshold = 1
         ORDER BY COALESCE(last_trigger_at, 0) ASC, total_usd DESC
         LIMIT ?`)
            .all(Math.min(10000, limit * 2));
        const mapped = rows.map((r) => this.mapRadarRow(r));
        return mapped
            .filter((p) => {
            if (enabledModes.length > 0 && p.lastMode && !enabledModes.includes(p.lastMode)) {
                return false;
            }
            if (p.rankTier > 0) {
                if (p.rankTier < settings.minRankTier || p.rankTier > settings.maxRankTier)
                    return false;
            }
            else if (!settings.includeUnrankedBadge) {
                return false;
            }
            return true;
        })
            .slice(0, limit);
    }
    getPlayersForEnrichment(limit = 5) {
        const rows = this.db
            .prepare(`SELECT * FROM radar_pool
         WHERE last_match_id IS NULL OR last_teammates_json = '[]'
         ORDER BY updated_at ASC
         LIMIT ?`)
            .all(limit);
        return rows.map((r) => this.mapRadarRow(r));
    }
    queryRadarPool(query) {
        const conditions = [];
        const params = [];
        if (query.search && query.search.trim()) {
            const q = `%${query.search.trim()}%`;
            conditions.push('(persona_name LIKE ? OR steam_id64 LIKE ? OR CAST(account_id AS TEXT) LIKE ?)');
            params.push(q, q, q);
        }
        if (query.rankTier != null && query.rankTier > 0) {
            conditions.push('rank_tier = ?');
            params.push(query.rankTier);
        }
        if (query.mode && query.mode !== 'ALL') {
            conditions.push('last_mode = ?');
            params.push(query.mode);
        }
        if (query.region && query.region !== 'ALL') {
            conditions.push('region = ?');
            params.push(query.region);
        }
        if (query.minUsd != null && query.minUsd > 0) {
            conditions.push('total_usd >= ?');
            params.push(query.minUsd);
        }
        if (query.passedOnly) {
            conditions.push('passed_threshold = 1');
        }
        const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
        const totalRow = this.db.prepare(`SELECT COUNT(*) AS cnt FROM radar_pool ${where}`).get(...params);
        const total = toNum(totalRow?.cnt);
        const limit = Math.min(500, Math.max(1, query.limit ?? 100));
        const offset = Math.max(0, query.offset ?? 0);
        const rows = this.db
            .prepare(`SELECT * FROM radar_pool ${where}
         ORDER BY passed_threshold DESC, total_usd DESC, updated_at DESC
         LIMIT ? OFFSET ?`)
            .all(...params, limit, offset);
        return {
            items: rows.map((r) => this.mapRadarRow(r)),
            total,
        };
    }
    getRadarPoolStats() {
        const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
        const row = this.db
            .prepare(`SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN inventory_checked_at IS NOT NULL THEN 1 ELSE 0 END) AS evaluated,
          SUM(CASE WHEN inventory_checked_at IS NULL THEN 1 ELSE 0 END) AS unchecked,
          SUM(CASE WHEN passed_threshold = 1 THEN 1 ELSE 0 END) AS passed_threshold,
          SUM(CASE WHEN valuation_status IN ('private', 'empty') THEN 1 ELSE 0 END) AS private_or_empty,
          SUM(CASE WHEN last_game_id = '1422450' THEN 1 ELSE 0 END) AS in_deadlock_now,
          SUM(CASE WHEN persona_state != 0 THEN 1 ELSE 0 END) AS online_now,
          SUM(CASE WHEN last_trigger_at IS NOT NULL AND last_trigger_at >= ? THEN 1 ELSE 0 END) AS triggered_24h
        FROM radar_pool`)
            .get(dayAgo);
        return {
            total: toNum(row?.total),
            evaluated: toNum(row?.evaluated),
            unchecked: toNum(row?.unchecked),
            passedThreshold: toNum(row?.passed_threshold),
            privateOrEmpty: toNum(row?.private_or_empty),
            inDeadlockNow: toNum(row?.in_deadlock_now),
            onlineNow: toNum(row?.online_now),
            triggeredLast24h: toNum(row?.triggered_24h),
        };
    }
    mapRadarRow(r) {
        return {
            accountId: toNum(r.account_id),
            steamId64: toStr(r.steam_id64),
            personaName: toStr(r.persona_name),
            avatarFull: toStr(r.avatar_full),
            rankTier: toNum(r.rank_tier),
            lastMode: toStr(r.last_mode, 'Unranked'),
            region: toStr(r.region, 'Unknown'),
            totalUsd: toNum(r.total_usd),
            cs2Usd: toNum(r.cs2_usd),
            dotaUsd: toNum(r.dota_usd),
            rustUsd: toNum(r.rust_usd),
            lastMatchId: toNullableNum(r.last_match_id),
            lastTeammatesJson: toStr(r.last_teammates_json, '[]'),
            lastGameId: toNullableStr(r.last_game_id),
            personaState: toNum(r.persona_state),
            locCountryCode: toNullableStr(r.loc_country_code),
            visibilityState: toNum(r.visibility_state),
            nextEvalAt: toNum(r.next_eval_at),
            passedThreshold: toNum(r.passed_threshold) === 1,
            valuationStatus: toStr(r.valuation_status, 'unchecked'),
            inventoryCheckedAt: toNullableNum(r.inventory_checked_at),
            lastTriggerAt: toNullableNum(r.last_trigger_at),
            source: toStr(r.source, 'match_stream'),
            updatedAt: toNum(r.updated_at),
        };
    }
    // ---- Feed Entries ----
    hasFeedCardForMatch(accountId, matchId, withinMs = 12 * 60 * 60 * 1000) {
        const row = this.db
            .prepare(`SELECT id FROM feed_entries
         WHERE account_id = ? AND match_id = ? AND created_at > ?
         LIMIT 1`)
            .get(accountId, matchId, Date.now() - withinMs);
        return Boolean(row);
    }
    getLatestFeedCardForSteamId(steamId64) {
        const row = this.db
            .prepare('SELECT * FROM feed_entries WHERE steam_id64 = ? ORDER BY created_at DESC LIMIT 1')
            .get(steamId64);
        return row ? this.mapFeedRow(row) : null;
    }
    insertFeedCard(card) {
        const eventTimeMs = card.eventTimeMs && card.eventTimeMs > 0
            ? card.eventTimeMs
            : card.source === 'online_radar'
                ? (card.triggeredAtMs || card.createdAt)
                : (card.matchEndTimeMs || card.createdAt);
        // Avoid exact duplicate account + match + source within last 12h
        const existing = this.db
            .prepare(`SELECT id FROM feed_entries
         WHERE account_id = ? AND match_id = ? AND source = ? AND created_at > ?
         LIMIT 1`)
            .get(card.accountId, card.matchId, card.source, Date.now() - 12 * 60 * 60 * 1000);
        if (existing) {
            const id = toNum(existing.id);
            this.db
                .prepare(`UPDATE feed_entries SET
            persona_name = ?, avatar_full = ?, persona_state = ?, game_id = ?,
            loc_country_code = ?, region = ?,
            cs2_usd = ?, dota_usd = ?, rust_usd = ?, total_usd = ?,
            roster_json = ?, event_time_ms = ?, created_at = ?
           WHERE id = ?`)
                .run(card.personaName, card.avatarFull, card.personaState, card.gameId, card.locCountryCode, card.region, card.cs2Usd, card.dotaUsd, card.rustUsd, card.totalUsd, JSON.stringify(card.roster), eventTimeMs, card.createdAt, id);
            return { ...card, eventTimeMs, id };
        }
        const res = this.db
            .prepare(`INSERT INTO feed_entries (
          account_id, steam_id64, persona_name, avatar_full, profile_url,
          persona_state, game_id, loc_country_code, source, radar_event,
          match_id, match_mode, match_end_time_ms, match_duration_s, event_time_ms,
          rank_badge, rank_tier, rank_name, rank_color, rank_image,
          region, hero_id, hero_name, hero_icon, kills, deaths, assists,
          team, winning_team, cs2_usd, dota_usd, rust_usd, total_usd,
          valuation_provider, roster_json, note, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(card.accountId, card.steamId64, card.personaName, card.avatarFull, card.profileUrl, card.personaState, card.gameId, card.locCountryCode, card.source, card.radarEvent ?? null, card.matchId, card.matchMode, card.matchEndTimeMs, card.matchDurationS, eventTimeMs, card.rankBadge, card.rankTier, card.rankName, card.rankColor, card.rankImage ?? null, card.region, card.heroId, card.heroName, card.heroIcon ?? null, card.kills, card.deaths, card.assists, card.team, card.winningTeam, card.cs2Usd, card.dotaUsd, card.rustUsd, card.totalUsd, card.valuationProvider, JSON.stringify(card.roster), card.note ?? '', card.createdAt);
        return { ...card, eventTimeMs, id: toNum(res.lastInsertRowid) };
    }
    getFeedCards(limit = 200, offset = 0) {
        const rows = this.db
            .prepare(`SELECT * FROM feed_entries
         ORDER BY COALESCE(NULLIF(event_time_ms, 0), NULLIF(match_end_time_ms, 0), created_at) DESC, id DESC
         LIMIT ? OFFSET ?`)
            .all(limit, offset);
        return rows.map((r) => this.mapFeedRow(r));
    }
    getFeedTotalCount() {
        const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM feed_entries').get();
        return toNum(row?.cnt);
    }
    updateFeedCardNote(id, note) {
        this.db.prepare('UPDATE feed_entries SET note = ? WHERE id = ?').run(note, id);
        const row = this.db.prepare('SELECT * FROM feed_entries WHERE id = ?').get(id);
        return row ? this.mapFeedRow(row) : null;
    }
    clearFeedCards() {
        this.db.prepare('DELETE FROM feed_entries').run();
    }
    mapFeedRow(r) {
        let roster = [];
        try {
            roster = JSON.parse(toStr(r.roster_json, '[]'));
        }
        catch {
            roster = [];
        }
        return {
            id: toNum(r.id),
            accountId: toNum(r.account_id),
            steamId64: toStr(r.steam_id64),
            personaName: toStr(r.persona_name),
            avatarFull: toStr(r.avatar_full),
            profileUrl: toStr(r.profile_url),
            personaState: toNum(r.persona_state),
            gameId: toNullableStr(r.game_id),
            locCountryCode: toNullableStr(r.loc_country_code),
            source: toStr(r.source, 'match_stream'),
            radarEvent: toNullableStr(r.radar_event),
            matchId: toNum(r.match_id),
            matchMode: toStr(r.match_mode, 'Unranked'),
            matchEndTimeMs: toNum(r.match_end_time_ms),
            matchDurationS: toNum(r.match_duration_s),
            eventTimeMs: toNum(r.event_time_ms) || toNum(r.match_end_time_ms) || toNum(r.created_at),
            rankBadge: toNum(r.rank_badge),
            rankTier: toNum(r.rank_tier),
            rankName: toStr(r.rank_name, 'Obscurus'),
            rankColor: toStr(r.rank_color, '#64748b'),
            rankImage: toNullableStr(r.rank_image) ?? undefined,
            region: toStr(r.region, 'Unknown'),
            heroId: toNum(r.hero_id),
            heroName: toStr(r.hero_name, 'Unknown'),
            heroIcon: toNullableStr(r.hero_icon) ?? undefined,
            kills: toNum(r.kills),
            deaths: toNum(r.deaths),
            assists: toNum(r.assists),
            team: toNum(r.team) === 1 ? 1 : 0,
            winningTeam: r.winning_team == null ? null : toNum(r.winning_team) === 1 ? 1 : 0,
            cs2Usd: toNum(r.cs2_usd),
            dotaUsd: toNum(r.dota_usd),
            rustUsd: toNum(r.rust_usd),
            totalUsd: toNum(r.total_usd),
            valuationProvider: toStr(r.valuation_provider, 'lolz'),
            roster,
            note: toStr(r.note),
            createdAt: toNum(r.created_at),
        };
    }
    // ---- Check Logs ----
    insertLog(entry) {
        const res = this.db
            .prepare(`INSERT INTO check_logs (timestamp, level, category, message, meta_json)
         VALUES (?, ?, ?, ?, ?)`)
            .run(entry.timestamp, entry.level, entry.category, entry.message, entry.meta ? JSON.stringify(entry.meta) : null);
        const id = toNum(res.lastInsertRowid);
        if (id % 100 === 0) {
            this.db
                .prepare('DELETE FROM check_logs WHERE id < (SELECT COALESCE(MAX(id), 0) - 1000 FROM check_logs)')
                .run();
        }
        return { ...entry, id };
    }
    getRecentLogs(limit = 150) {
        const rows = this.db
            .prepare('SELECT * FROM check_logs ORDER BY id DESC LIMIT ?')
            .all(limit);
        return rows.map((r) => ({
            id: toNum(r.id),
            timestamp: toNum(r.timestamp),
            level: toStr(r.level, 'info'),
            category: toStr(r.category, 'system'),
            message: toStr(r.message),
            meta: r.meta_json ? JSON.parse(toStr(r.meta_json)) : undefined,
        }));
    }
    clearLogs() {
        this.db.prepare('DELETE FROM check_logs').run();
    }
    // ---- Analytics ----
    recordAnalytics(eventType, mode, source, count = 1, timestamp = Date.now()) {
        this.db
            .prepare(`INSERT INTO analytics_events (timestamp, event_type, mode, source, count)
         VALUES (?, ?, ?, ?, ?)`)
            .run(timestamp, eventType, mode, source, count);
    }
    getAnalyticsSnapshot(ranks = DEFAULT_RANKS) {
        const now = Date.now();
        const cutoff24h = now - 24 * 60 * 60 * 1000;
        const emptyFunnel = () => ({
            matchesSeen: 0,
            playersChecked: 0,
            playersPassed: 0,
            freshPassed: 0,
            backfillPassed: 0,
            invitesSent: 0,
            friendsAccepted: 0,
            chatsReplied: 0,
            cancelledByTimeout: 0,
        });
        const aggregateWindow = (sinceMs) => {
            const rows = sinceMs == null
                ? this.db
                    .prepare(`SELECT event_type, mode, source, SUM(count) AS total
               FROM analytics_events
               GROUP BY event_type, mode, source`)
                    .all()
                : this.db
                    .prepare(`SELECT event_type, mode, source, SUM(count) AS total
               FROM analytics_events
               WHERE timestamp >= ?
               GROUP BY event_type, mode, source`)
                    .all(sinceMs);
            const funnel = emptyFunnel();
            const byMode = {
                Unranked: emptyFunnel(),
                Ranked: emptyFunnel(),
                StreetBrawl: emptyFunnel(),
            };
            const bySource = {
                match_stream: {
                    checked: 0,
                    passed: 0,
                    cards: 0,
                    invitesSent: 0,
                    friendsAccepted: 0,
                    chatsReplied: 0,
                    cancelledByTimeout: 0,
                },
                online_radar: {
                    checked: 0,
                    passed: 0,
                    cards: 0,
                    invitesSent: 0,
                    friendsAccepted: 0,
                    chatsReplied: 0,
                    cancelledByTimeout: 0,
                },
            };
            for (const r of rows) {
                const type = toStr(r.event_type);
                const mode = toStr(r.mode);
                const rawSource = toStr(r.source);
                const isBackfill = rawSource === 'radar_backfill';
                const source = (rawSource === 'online_radar' || isBackfill ? 'online_radar' : 'match_stream');
                const total = toNum(r.total);
                const targetMode = ALL_MODES.includes(mode) ? byMode[mode] : null;
                if (type === 'match_seen') {
                    funnel.matchesSeen += total;
                    if (targetMode)
                        targetMode.matchesSeen += total;
                }
                else if (type === 'player_checked') {
                    funnel.playersChecked += total;
                    if (targetMode)
                        targetMode.playersChecked += total;
                    bySource[source].checked += total;
                }
                else if (type === 'player_passed') {
                    funnel.playersPassed += total;
                    if (isBackfill) {
                        funnel.backfillPassed = (funnel.backfillPassed ?? 0) + total;
                    }
                    else {
                        funnel.freshPassed = (funnel.freshPassed ?? 0) + total;
                    }
                    if (targetMode)
                        targetMode.playersPassed += total;
                    bySource[source].passed += total;
                }
                else if (type === 'card_emitted') {
                    bySource[source].cards += total;
                }
                else if (type === 'invite_sent') {
                    funnel.invitesSent = (funnel.invitesSent ?? 0) + total;
                    if (targetMode)
                        targetMode.invitesSent = (targetMode.invitesSent ?? 0) + total;
                    bySource[source].invitesSent = (bySource[source].invitesSent ?? 0) + total;
                }
                else if (type === 'friend_accepted') {
                    funnel.friendsAccepted = (funnel.friendsAccepted ?? 0) + total;
                    if (targetMode)
                        targetMode.friendsAccepted = (targetMode.friendsAccepted ?? 0) + total;
                    bySource[source].friendsAccepted = (bySource[source].friendsAccepted ?? 0) + total;
                }
                else if (type === 'chat_replied') {
                    funnel.chatsReplied = (funnel.chatsReplied ?? 0) + total;
                    if (targetMode)
                        targetMode.chatsReplied = (targetMode.chatsReplied ?? 0) + total;
                    bySource[source].chatsReplied = (bySource[source].chatsReplied ?? 0) + total;
                }
                else if (type === 'cancelled_by_timeout') {
                    funnel.cancelledByTimeout = (funnel.cancelledByTimeout ?? 0) + total;
                    if (targetMode)
                        targetMode.cancelledByTimeout = (targetMode.cancelledByTimeout ?? 0) + total;
                    bySource[source].cancelledByTimeout = (bySource[source].cancelledByTimeout ?? 0) + total;
                }
            }
            return { funnel, byMode, bySource };
        };
        const w24 = aggregateWindow(cutoff24h);
        const wAll = aggregateWindow(null);
        const rankRows = this.db
            .prepare(`SELECT rank_tier, COUNT(*) AS cnt, SUM(CASE WHEN passed_threshold = 1 THEN 1 ELSE 0 END) AS passed
         FROM radar_pool
         GROUP BY rank_tier
         ORDER BY rank_tier ASC`)
            .all();
        const rankMap = new Map(ranks.map((rk) => [rk.tier, rk]));
        const rankDistribution = rankRows.map((r) => {
            const tier = toNum(r.rank_tier);
            const info = rankMap.get(tier) ?? DEFAULT_RANKS[tier] ?? DEFAULT_RANKS[0];
            return {
                tier,
                name: info.name,
                color: info.color,
                count: toNum(r.cnt),
                passed: toNum(r.passed),
            };
        });
        // Per-account Steam analytics table
        const settings = this.getSettings();
        const chatCountRows = this.db
            .prepare('SELECT bot_id, COUNT(*) AS cnt FROM steam_chats GROUP BY bot_id')
            .all();
        const chatsByBot = new Map();
        for (const r of chatCountRows) {
            chatsByBot.set(toNum(r.bot_id), toNum(r.cnt));
        }
        const accountsTable = this.listSteamAccounts().map((acc) => {
            const sent24h = acc.sentTimestamps.filter((ts) => ts >= cutoff24h).length;
            const sentTotal = acc.stats.friendRequestsSent ?? 0;
            const acceptedCount = acc.stats.friendsAccepted ?? 0;
            const acceptRate = sentTotal > 0 ? Math.min(100, Math.round((acceptedCount / sentTotal) * 1000) / 10) : 0;
            return {
                id: acc.id,
                login: acc.login,
                displayName: acc.displayName || acc.login,
                status: acc.status,
                enabled: acc.enabled,
                sent24h,
                maxPer24h: settings.steamFriendMaxPer24h,
                sentTotal,
                acceptedCount,
                acceptRate,
                activeChats: chatsByBot.get(acc.id) ?? 0,
                timeouts: acc.stats.cancelledByTimeout ?? 0,
                errors: acc.stats.errorsCount ?? 0,
            };
        });
        return {
            last24h: w24.funnel,
            allTime: wAll.funnel,
            invitesSent: wAll.funnel.invitesSent ?? 0,
            friendsAccepted: wAll.funnel.friendsAccepted ?? 0,
            chatsReplied: wAll.funnel.chatsReplied ?? 0,
            cancelledByTimeout: wAll.funnel.cancelledByTimeout ?? 0,
            byMode24h: w24.byMode,
            byModeAllTime: wAll.byMode,
            bySource24h: w24.bySource,
            bySourceAllTime: wAll.bySource,
            rankDistribution,
            accountsTable,
            poolStats: this.getRadarPoolStats(),
        };
    }
    // ---- Steam Accounts Pool ----
    listSteamAccounts() {
        const rows = this.db.prepare('SELECT * FROM steam_accounts ORDER BY id ASC').all();
        return rows.map((r) => this.mapSteamAccountRow(r));
    }
    getSteamAccountById(id) {
        const row = this.db.prepare('SELECT * FROM steam_accounts WHERE id = ?').get(id);
        return row ? this.mapSteamAccountRow(row) : null;
    }
    getSteamAccountByLogin(login) {
        const row = this.db
            .prepare('SELECT * FROM steam_accounts WHERE LOWER(login) = LOWER(?)')
            .get(login.trim());
        return row ? this.mapSteamAccountRow(row) : null;
    }
    upsertSteamAccount(input) {
        const now = Date.now();
        const existing = this.getSteamAccountByLogin(input.login);
        if (existing) {
            return this.updateSteamAccount(existing.id, {
                password: input.password !== undefined ? input.password : existing.password,
                mafileJson: input.mafileJson !== undefined ? input.mafileJson : existing.mafileJson,
                sharedSecret: input.sharedSecret !== undefined ? input.sharedSecret : existing.sharedSecret,
                refreshToken: input.refreshToken !== undefined ? input.refreshToken : existing.refreshToken,
                steamId64: input.steamId64 !== undefined ? input.steamId64 : existing.steamId64,
                displayName: input.displayName !== undefined ? input.displayName : existing.displayName,
                proxyUrl: input.proxyUrl !== undefined ? input.proxyUrl : existing.proxyUrl,
                enabled: input.enabled !== undefined ? input.enabled : existing.enabled,
                status: input.status !== undefined ? input.status : existing.status,
                note: input.note !== undefined ? input.note : existing.note,
            });
        }
        const res = this.db
            .prepare(`INSERT INTO steam_accounts (
          login, password, mafile_json, shared_secret, refresh_token, steam_id64, display_name,
          proxy_url, enabled, status, cooldown_until, cooldown_reason, avatar_cooldown_until,
          privacy_applied_at, inventory_privacy_status, inventory_privacy_error,
          sent_timestamps_json, hold_json, stats_json, note, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 0, 0, 'unknown', NULL, '[]', NULL, ?, ?, ?, ?)`)
            .run(input.login.trim(), input.password ?? '', input.mafileJson ?? '', input.sharedSecret ?? '', input.refreshToken ?? '', input.steamId64 ?? null, input.displayName ?? input.login.trim(), input.proxyUrl ?? null, input.enabled === false ? 0 : 1, input.status ?? 'offline', JSON.stringify(DEFAULT_ACCOUNT_STATS), input.note ?? '', now, now);
        return this.getSteamAccountById(toNum(res.lastInsertRowid));
    }
    updateSteamAccount(id, patch) {
        const existing = this.getSteamAccountById(id);
        if (!existing)
            return null;
        const next = {
            password: patch.password !== undefined ? patch.password : existing.password,
            mafileJson: patch.mafileJson !== undefined ? patch.mafileJson : existing.mafileJson,
            sharedSecret: patch.sharedSecret !== undefined ? patch.sharedSecret : existing.sharedSecret,
            refreshToken: patch.refreshToken !== undefined ? patch.refreshToken : existing.refreshToken,
            steamId64: patch.steamId64 !== undefined ? patch.steamId64 : existing.steamId64,
            displayName: patch.displayName !== undefined ? patch.displayName : existing.displayName,
            proxyUrl: patch.proxyUrl !== undefined ? patch.proxyUrl : existing.proxyUrl,
            enabled: patch.enabled !== undefined ? patch.enabled : existing.enabled,
            status: patch.status !== undefined ? patch.status : existing.status,
            cooldownUntil: patch.cooldownUntil !== undefined ? patch.cooldownUntil : existing.cooldownUntil,
            cooldownReason: patch.cooldownReason !== undefined ? patch.cooldownReason : existing.cooldownReason,
            avatarCooldownUntil: patch.avatarCooldownUntil !== undefined
                ? patch.avatarCooldownUntil
                : existing.avatarCooldownUntil,
            privacyAppliedAt: patch.privacyAppliedAt !== undefined
                ? patch.privacyAppliedAt
                : existing.privacyAppliedAt,
            inventoryPrivacyStatus: patch.inventoryPrivacyStatus !== undefined
                ? patch.inventoryPrivacyStatus
                : existing.inventoryPrivacyStatus,
            inventoryPrivacyError: patch.inventoryPrivacyError !== undefined
                ? patch.inventoryPrivacyError
                : existing.inventoryPrivacyError,
            sentTimestamps: patch.sentTimestamps !== undefined ? patch.sentTimestamps : existing.sentTimestamps,
            hold: patch.hold !== undefined ? patch.hold : existing.hold,
            stats: patch.stats !== undefined ? patch.stats : existing.stats,
            note: patch.note !== undefined ? patch.note : existing.note,
        };
        this.db
            .prepare(`UPDATE steam_accounts SET
          password = ?,
          mafile_json = ?,
          shared_secret = ?,
          refresh_token = ?,
          steam_id64 = ?,
          display_name = ?,
          proxy_url = ?,
          enabled = ?,
          status = ?,
          cooldown_until = ?,
          cooldown_reason = ?,
          avatar_cooldown_until = ?,
          privacy_applied_at = ?,
          inventory_privacy_status = ?,
          inventory_privacy_error = ?,
          sent_timestamps_json = ?,
          hold_json = ?,
          stats_json = ?,
          note = ?,
          updated_at = ?
        WHERE id = ?`)
            .run(next.password, next.mafileJson, next.sharedSecret, next.refreshToken, next.steamId64, next.displayName, next.proxyUrl, next.enabled ? 1 : 0, next.status, next.cooldownUntil, next.cooldownReason, next.avatarCooldownUntil, next.privacyAppliedAt, next.inventoryPrivacyStatus, next.inventoryPrivacyError, JSON.stringify(next.sentTimestamps), next.hold ? JSON.stringify(next.hold) : null, JSON.stringify(next.stats), next.note, Date.now(), id);
        return this.getSteamAccountById(id);
    }
    deleteSteamAccount(id) {
        const res = this.db.prepare('DELETE FROM steam_accounts WHERE id = ?').run(id);
        return toNum(res.changes) > 0;
    }
    mapSteamAccountRow(r) {
        let sentTimestamps = [];
        try {
            const arr = JSON.parse(toStr(r.sent_timestamps_json, '[]'));
            if (Array.isArray(arr))
                sentTimestamps = arr.map((x) => Number(x)).filter(Number.isFinite);
        }
        catch {
            sentTimestamps = [];
        }
        let hold = null;
        if (r.hold_json) {
            try {
                hold = JSON.parse(toStr(r.hold_json));
            }
            catch {
                hold = null;
            }
        }
        let stats = { ...DEFAULT_ACCOUNT_STATS };
        if (r.stats_json) {
            try {
                stats = { ...DEFAULT_ACCOUNT_STATS, ...JSON.parse(toStr(r.stats_json)) };
            }
            catch {
                stats = { ...DEFAULT_ACCOUNT_STATS };
            }
        }
        return {
            id: toNum(r.id),
            login: toStr(r.login),
            password: toStr(r.password),
            mafileJson: toStr(r.mafile_json),
            sharedSecret: toStr(r.shared_secret),
            refreshToken: toStr(r.refresh_token),
            steamId64: toNullableStr(r.steam_id64),
            displayName: toStr(r.display_name),
            proxyUrl: toNullableStr(r.proxy_url),
            enabled: toNum(r.enabled) === 1,
            status: toStr(r.status, 'offline'),
            cooldownUntil: toNum(r.cooldown_until),
            cooldownReason: toNullableStr(r.cooldown_reason),
            avatarCooldownUntil: toNum(r.avatar_cooldown_until),
            privacyAppliedAt: toNum(r.privacy_applied_at),
            inventoryPrivacyStatus: (() => {
                const raw = toStr(r.inventory_privacy_status, 'unknown');
                if (raw === 'hidden' || raw === 'public' || raw === 'error')
                    return raw;
                return toNum(r.privacy_applied_at) > 0 ? 'hidden' : 'unknown';
            })(),
            inventoryPrivacyError: toNullableStr(r.inventory_privacy_error),
            sentTimestamps,
            hold,
            stats,
            note: toStr(r.note),
            createdAt: toNum(r.created_at),
            updatedAt: toNum(r.updated_at),
        };
    }
    // ---- Steam Chats & Messages ----
    upsertSteamChat(input) {
        const existing = this.db
            .prepare('SELECT * FROM steam_chats WHERE bot_id = ? AND peer_steam_id64 = ?')
            .get(input.botId, input.peerSteamId64);
        if (!existing) {
            const res = this.db
                .prepare(`INSERT INTO steam_chats (
            bot_id, peer_steam_id64, peer_name, peer_avatar, status,
            unread_count, last_message_at, match_context_json, note
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(input.botId, input.peerSteamId64, input.peerName ?? input.peerSteamId64, input.peerAvatar ?? '', input.status ?? 'active', Math.max(0, input.unreadDelta ?? 0), input.lastMessageAt ?? Date.now(), input.matchContext ? JSON.stringify(input.matchContext) : null, input.note ?? '');
            return this.getSteamChatById(toNum(res.lastInsertRowid));
        }
        const id = toNum(existing.id);
        const nextUnread = Math.max(0, toNum(existing.unread_count) + (input.unreadDelta ?? 0));
        this.db
            .prepare(`UPDATE steam_chats SET
          peer_name = COALESCE(NULLIF(?, ''), peer_name),
          peer_avatar = COALESCE(NULLIF(?, ''), peer_avatar),
          status = COALESCE(NULLIF(?, ''), status),
          unread_count = ?,
          last_message_at = CASE WHEN ? > last_message_at THEN ? ELSE last_message_at END,
          match_context_json = COALESCE(?, match_context_json),
          note = COALESCE(?, note)
        WHERE id = ?`)
            .run(input.peerName ?? '', input.peerAvatar ?? '', input.status ?? '', nextUnread, input.lastMessageAt ?? 0, input.lastMessageAt ?? 0, input.matchContext !== undefined
            ? input.matchContext
                ? JSON.stringify(input.matchContext)
                : null
            : null, input.note !== undefined ? input.note : null, id);
        return this.getSteamChatById(id);
    }
    listSteamChats() {
        const rows = this.db
            .prepare(`SELECT c.*, a.login AS bot_login, a.display_name AS bot_display_name,
          (SELECT m.body FROM steam_messages m WHERE m.chat_id = c.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_message_preview
         FROM steam_chats c
         LEFT JOIN steam_accounts a ON a.id = c.bot_id
         ORDER BY c.last_message_at DESC, c.id DESC`)
            .all();
        return rows.map((r) => this.mapSteamChatRow(r));
    }
    getSteamChatById(id) {
        const row = this.db
            .prepare(`SELECT c.*, a.login AS bot_login, a.display_name AS bot_display_name,
          (SELECT m.body FROM steam_messages m WHERE m.chat_id = c.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_message_preview
         FROM steam_chats c
         LEFT JOIN steam_accounts a ON a.id = c.bot_id
         WHERE c.id = ?`)
            .get(id);
        return row ? this.mapSteamChatRow(row) : null;
    }
    markSteamChatRead(chatId) {
        this.db.prepare('UPDATE steam_chats SET unread_count = 0 WHERE id = ?').run(chatId);
        return this.getSteamChatById(chatId);
    }
    updateSteamChatNote(chatId, note) {
        this.db.prepare('UPDATE steam_chats SET note = ? WHERE id = ?').run(note, chatId);
        return this.getSteamChatById(chatId);
    }
    getTotalUnreadChatsCount() {
        const row = this.db.prepare('SELECT COALESCE(SUM(unread_count), 0) AS total FROM steam_chats').get();
        return toNum(row?.total);
    }
    hasIncomingMessageInChat(chatId) {
        const row = this.db
            .prepare("SELECT id FROM steam_messages WHERE chat_id = ? AND direction = 'in' LIMIT 1")
            .get(chatId);
        return Boolean(row);
    }
    getFeedCardById(id) {
        const row = this.db.prepare('SELECT * FROM feed_entries WHERE id = ?').get(id);
        return row ? this.mapFeedRow(row) : null;
    }
    insertSteamMessage(input) {
        const ts = input.createdAt ?? Date.now();
        const res = this.db
            .prepare(`INSERT INTO steam_messages (chat_id, bot_id, peer_steam_id64, direction, body, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`)
            .run(input.chatId, input.botId, input.peerSteamId64, input.direction, input.body, ts);
        return {
            id: toNum(res.lastInsertRowid),
            chatId: input.chatId,
            botId: input.botId,
            peerSteamId64: input.peerSteamId64,
            direction: input.direction,
            body: input.body,
            createdAt: ts,
        };
    }
    getSteamMessages(chatId, limit = 200) {
        const rows = this.db
            .prepare(`SELECT * FROM (
           SELECT * FROM steam_messages WHERE chat_id = ? ORDER BY created_at DESC, id DESC LIMIT ?
         ) ORDER BY created_at ASC, id ASC`)
            .all(chatId, Math.min(500, Math.max(1, limit)));
        return rows.map((r) => ({
            id: toNum(r.id),
            chatId: toNum(r.chat_id),
            botId: toNum(r.bot_id),
            peerSteamId64: toStr(r.peer_steam_id64),
            direction: toStr(r.direction) === 'out' ? 'out' : 'in',
            body: toStr(r.body),
            createdAt: toNum(r.created_at),
        }));
    }
    mapSteamChatRow(r) {
        let matchContext = null;
        if (r.match_context_json) {
            try {
                matchContext = JSON.parse(toStr(r.match_context_json));
            }
            catch {
                matchContext = null;
            }
        }
        return {
            id: toNum(r.id),
            botId: toNum(r.bot_id),
            botLogin: toNullableStr(r.bot_login) ?? undefined,
            botDisplayName: toNullableStr(r.bot_display_name) ?? undefined,
            peerSteamId64: toStr(r.peer_steam_id64),
            peerName: toStr(r.peer_name),
            peerAvatar: toStr(r.peer_avatar),
            status: toStr(r.status, 'active'),
            unreadCount: toNum(r.unread_count),
            lastMessageAt: toNum(r.last_message_at),
            lastMessagePreview: toNullableStr(r.last_message_preview) ?? undefined,
            matchContext,
            note: toStr(r.note),
        };
    }
}
