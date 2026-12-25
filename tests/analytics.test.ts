import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import {
  DEFAULT_SETTINGS,
  VALUATION_APP_IDS,
  formatRegionAndCountry,
  type AppSettings,
  type FeedCard,
} from '../shared/types.js';
import {
  SteamWebApiClient,
  accountIdToSteamId64,
  steamId64ToAccountId,
  parseSteamLookupQuery,
  parseSteamOrAccountIdentifiers,
  countryCodeToRegion,
} from '../server/steamClient.js';
import {
  DeadlockProducer,
  classifyDeadlockEndpointGroup,
  classifyMatchMode,
  computeMatchAgeMinutes,
  computeMatchEndTimeMs,
  extractMatchBadge,
  inferMatchRegionFromSummaries,
  normalizeRegion,
  parseNormalizedMatch,
  parseRetryAfterMs,
  parseUnixTimestampSec,
  passesMatchFilters,
} from '../server/deadlockProducer.js';
import {
  AdaptiveConcurrencyLimiter,
  ValuationEngine,
  computeValuationCacheTtlMs,
  evaluateInventoryThreshold,
  parseLolzTokens,
} from '../server/valuationEngine.js';
import {
  HttpProxyPool,
  parseProxyLine,
  parseProxyList,
  parseProxyListText,
} from '../server/httpProxyPool.js';
import {
  DeadlockRadar,
  detectOnlineRadarTransition,
  isRadarCooldownActive,
  shouldSkipPoolEvaluation,
} from '../server/deadlockRadar.js';
import {
  DIRECT_PROXY_KEY,
  DeadlockFriendDispatcher,
  checkAutoDispatchFreshness,
  selectMatchPreset,
  type DispatchBotTransport,
} from '../server/friendDispatcher.js';
import { RealtimeEventBus } from '../server/eventBus.js';
import {
  CHROME_USER_AGENT,
  ProxyRotationGuard,
  MAX_RECONNECT_ATTEMPTS,
  RECONNECT_BACKOFF_MS,
  RECONNECT_STUCK_MS,
  STEAM_COMMUNITY_PATCHED_HEADERS,
  STEAM_INVISIBLE_STATE,
  STEALTH_AJAX_PRIVACY_PAYLOAD,
  STEALTH_COMMENT_PERMISSION,
  STEALTH_PRIVACY_SETTINGS,
  SteamAccountPool,
} from '../server/steamPool.js';
import { pinLookupCardFirst } from '../src/api.js';
import { AppDatabase } from '../server/db.js';
import { SearchPauseController } from '../server/searchPauseController.js';
import { createServer } from '../server/index.js';

// ============================================================================
// 1. SteamID Conversion & Identifier Parsing
// ============================================================================
test('SteamID 32-bit <-> 64-bit conversion uses exact BigInt offset 76561197960265728n', () => {
  assert.equal(accountIdToSteamId64(355439333), '76561198315705061');
  assert.equal(steamId64ToAccountId('76561198315705061'), 355439333);

  assert.equal(accountIdToSteamId64(1), '76561197960265729');
  assert.equal(steamId64ToAccountId('76561197960265729'), 1);

  assert.equal(accountIdToSteamId64(22202), '76561197960287930');
  assert.equal(steamId64ToAccountId(76561197960287930n), 22202);

  assert.throws(() => accountIdToSteamId64(0), RangeError);
  assert.throws(() => accountIdToSteamId64(-5), RangeError);
  assert.throws(() => steamId64ToAccountId('76561197960265728'), RangeError);
});

test('parseSteamOrAccountIdentifiers handles mixed 32-bit, 64-bit, URLs and deduplicates', () => {
  const input = `
    355439333
    https://steamcommunity.com/profiles/76561198315705061/
    76561197960287930, invalid_token, 12345
  `;
  const parsed = parseSteamOrAccountIdentifiers(input);
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0], { accountId: 355439333, steamId64: '76561198315705061' });
  assert.deepEqual(parsed[1], { accountId: 22202, steamId64: '76561197960287930' });
  assert.deepEqual(parsed[2], { accountId: 12345, steamId64: '76561197960278073' });
});

test('countryCodeToRegion and normalizeRegion map Deadlock enums and ISO codes', () => {
  assert.equal(countryCodeToRegion('RU'), 'CIS');
  assert.equal(countryCodeToRegion('ua'), 'CIS');
  assert.equal(countryCodeToRegion('DE'), 'Europe');
  assert.equal(countryCodeToRegion('US'), 'NA');
  assert.equal(countryCodeToRegion('BR'), 'SA');
  assert.equal(countryCodeToRegion('SG'), 'Asia');
  assert.equal(countryCodeToRegion('AU'), 'Oceania');
  assert.equal(countryCodeToRegion('ZZ'), 'Unknown');

  assert.equal(normalizeRegion(0), 'NA');
  assert.equal(normalizeRegion(1), 'Europe');
  assert.equal(normalizeRegion(4), 'CIS');
  assert.equal(normalizeRegion('us_south_central'), 'NA');
  assert.equal(normalizeRegion('se_asia'), 'Asia');
  assert.equal(normalizeRegion(null, 'PL'), 'Europe');
});

// ============================================================================
// 2. Deadlock Mode, Rank, Freshness & Defensive Parsing
// ============================================================================
test('classifyMatchMode detects Unranked, Ranked, StreetBrawl and excludes Private/Bot/Tutorial/HeroLabs', () => {
  // Numeric codes from /v1/matches/recently-fetched & /v1/matches/{id}/metadata
  assert.equal(classifyMatchMode(1, 1), 'Unranked');
  assert.equal(classifyMatchMode(4, 1), 'Ranked');
  assert.equal(classifyMatchMode(1, 4), 'StreetBrawl');

  // String enums from batch /v1/matches/metadata & /v1/matches/active
  assert.equal(classifyMatchMode('Unranked', 'Normal'), 'Unranked');
  assert.equal(classifyMatchMode('Ranked', 'KECitadelGameModeNormal'), 'Ranked');
  assert.equal(classifyMatchMode('Unranked', 'StreetBrawl'), 'StreetBrawl');
  assert.equal(classifyMatchMode('Unranked', 'KECitadelGameModeStreetBrawl'), 'StreetBrawl');

  // Excluded modes
  assert.equal(classifyMatchMode(2, 1), null); // PrivateLobby
  assert.equal(classifyMatchMode('PrivateLobby', 'StreetBrawl'), null);
  assert.equal(classifyMatchMode(3, 1), null); // CoopBot
  assert.equal(classifyMatchMode('CoopBot', 'Normal'), null);
  assert.equal(classifyMatchMode(6, 1), null); // Tutorial
  assert.equal(classifyMatchMode('Tutorial', 'Normal'), null);
  assert.equal(classifyMatchMode(7, 1), null); // HeroLabs
  assert.equal(classifyMatchMode('HeroLabs', 'Normal'), null);
  assert.equal(classifyMatchMode(1, 3), null); // Sandbox
});

test('extractMatchBadge prioritizes average_badge with fallback to average_badge_team0/team1', () => {
  assert.deepEqual(
    extractMatchBadge({ average_badge: 73, average_badge_team0: 0, average_badge_team1: 0 }),
    { badge: 73, tier: 7 },
  );
  assert.deepEqual(
    extractMatchBadge({ average_badge: null, average_badge_team0: 82, average_badge_team1: 88 }),
    { badge: 85, tier: 8 },
  );
  assert.deepEqual(
    extractMatchBadge({ average_badge: 0, average_badge_team0: 112, average_badge_team1: 0 }),
    { badge: 112, tier: 11 },
  );
  assert.deepEqual(
    extractMatchBadge({ average_badge: null, average_badge_team0: 0, average_badge_team1: 0 }),
    { badge: 0, tier: 0 },
  );
});

test('passesMatchFilters enforces freshness, modes, rank tier range, and regions', () => {
  const nowMs = Date.UTC(2026, 11, 24, 12, 0, 0);
  const startTimeSec = Math.floor(nowMs / 1000) - 2400; // started 40m ago
  const durationS = 2100; // 35m long -> ended 5m ago
  assert.equal(computeMatchEndTimeMs(startTimeSec, durationS), nowMs - 300_000);
  assert.equal(Math.round(computeMatchAgeMinutes(startTimeSec, durationS, nowMs)), 5);

  const cfg: AppSettings = {
    ...DEFAULT_SETTINGS,
    maxMatchAgeMinutes: 10,
    minRankTier: 5,
    maxRankTier: 10,
    includeUnrankedBadge: false,
    modes: { Unranked: false, Ranked: true, StreetBrawl: true },
    regions: { Europe: true, CIS: true, NA: false, SA: false, Asia: false, Oceania: false },
  };

  // Fresh, Ranked, tier 7, Europe -> PASS
  assert.equal(
    passesMatchFilters(
      { startTimeSec, durationS, mode: 'Ranked', rankTier: 7, region: 'Europe' },
      cfg,
      nowMs,
    ).ok,
    true,
  );

  // Stale (ended 15m ago > 10m) -> FAIL
  const staleRes = passesMatchFilters(
    { startTimeSec: startTimeSec - 600, durationS, mode: 'Ranked', rankTier: 7, region: 'Europe' },
    cfg,
    nowMs,
  );
  assert.equal(staleRes.ok, false);
  assert.match(staleRes.reason ?? '', /^stale:/);

  // Mode disabled (Unranked) -> FAIL
  assert.equal(
    passesMatchFilters(
      { startTimeSec, durationS, mode: 'Unranked', rankTier: 7, region: 'Europe' },
      cfg,
      nowMs,
    ).ok,
    false,
  );

  // Rank too low (tier 3 < 5) -> FAIL
  assert.equal(
    passesMatchFilters(
      { startTimeSec, durationS, mode: 'Ranked', rankTier: 3, region: 'Europe' },
      cfg,
      nowMs,
    ).ok,
    false,
  );

  // Region disabled (NA) -> FAIL
  assert.equal(
    passesMatchFilters(
      { startTimeSec, durationS, mode: 'Ranked', rankTier: 7, region: 'NA' },
      cfg,
      nowMs,
    ).ok,
    false,
  );
});

test('parseNormalizedMatch defensively parses ClickHouse SQL dates, batch metadata, and match_info wrapper', () => {
  assert.equal(parseUnixTimestampSec('2026-12-23 08:09:46'), Math.floor(Date.UTC(2026, 11, 23, 8, 9, 46) / 1000));
  assert.equal(parseUnixTimestampSec(1798013386), 1798013386);
  assert.equal(parseRetryAfterMs('15'), 15_000);

  // Batch metadata shape
  const batchMatch = parseNormalizedMatch({
    match_id: 159366751,
    start_time: '2026-12-23 08:09:46',
    duration_s: 812,
    match_mode: 'Unranked',
    game_mode: 'StreetBrawl',
    average_badge: 64,
    winning_team: 'Team0',
    players: [
      { account_id: 33458062, hero_id: 3, team: 'Team0', kills: 6, deaths: 2, assists: 9 },
      { account_id: 838614382, hero_id: 18, team: 'Team1', kills: 1, deaths: 3, assists: 9 },
      { account_id: 100001, hero_id: 1, team: 'Team0', kills: 4, deaths: 1, assists: 5 },
      { account_id: 100002, hero_id: 2, team: 'Team0', kills: 2, deaths: 4, assists: 7 },
      { account_id: 100003, hero_id: 4, team: 'Team1', kills: 3, deaths: 3, assists: 4 },
      { account_id: 100004, hero_id: 6, team: 'Team1', kills: 5, deaths: 2, assists: 1 },
    ],
  });
  assert.ok(batchMatch);
  assert.equal(batchMatch.mode, 'StreetBrawl');
  assert.equal(batchMatch.rankTier, 6);
  assert.equal(batchMatch.winningTeam, 0);
  assert.equal(batchMatch.needsEnrichment, false);
  assert.equal(batchMatch.players[1].team, 1);

  // Recently-fetched minimal shape needs enrichment
  const recentMatch = parseNormalizedMatch({
    match_id: 159984183,
    start_time: 1798100522,
    duration_s: 2571,
    match_mode: 4,
    game_mode: 1,
    average_badge: 73,
    players: [{ account_id: 355439333 }, { account_id: 268322664 }],
  });
  assert.ok(recentMatch);
  assert.equal(recentMatch.mode, 'Ranked');
  assert.equal(recentMatch.rankTier, 7);
  assert.equal(recentMatch.needsEnrichment, true);
});

// ============================================================================
// 3. Inventory Valuation Thresholds & Caching
// ============================================================================
test('evaluateInventoryThreshold supports BY_GAME_OR and TOTAL_USD modes accurately', () => {
  const byGameCfg = {
    mode: 'BY_GAME_OR' as const,
    minTotalUsd: 100,
    cs2Enabled: true,
    cs2MinUsd: 80,
    dotaEnabled: true,
    dotaMinUsd: 60,
    rustEnabled: false,
    rustMinUsd: 20,
  };

  // Passes via Dota >= 60 even though CS2 < 80
  const r1 = evaluateInventoryThreshold({ cs2Usd: 25, dotaUsd: 60, rustUsd: 0, totalUsd: 85 }, byGameCfg);
  assert.equal(r1.passed, true);
  assert.deepEqual(r1.matchedGames, ['dota']);

  // Fails because Rust is disabled even though rustUsd = 200
  const r2 = evaluateInventoryThreshold({ cs2Usd: 10, dotaUsd: 10, rustUsd: 200, totalUsd: 220 }, byGameCfg);
  assert.equal(r2.passed, false);

  // TOTAL_USD mode sums enabled games
  const totalCfg = {
    ...byGameCfg,
    mode: 'TOTAL_USD' as const,
    minTotalUsd: 100,
    cs2Enabled: true,
    dotaEnabled: true,
    rustEnabled: false,
  };
  assert.equal(
    evaluateInventoryThreshold({ cs2Usd: 55, dotaUsd: 45, rustUsd: 0, totalUsd: 100 }, totalCfg).passed,
    true,
  );
  assert.equal(
    evaluateInventoryThreshold({ cs2Usd: 40, dotaUsd: 40, rustUsd: 500, totalUsd: 580 }, totalCfg).passed,
    false,
  );
});

test('computeValuationCacheTtlMs and parseLolzTokens behave cleanly', () => {
  assert.equal(
    computeValuationCacheTtlMs('private', { valuedCacheHours: 4, emptyPrivateCacheHours: 18 }),
    18 * 3600_000,
  );
  assert.equal(
    computeValuationCacheTtlMs('empty', { valuedCacheHours: 4, emptyPrivateCacheHours: 18 }),
    18 * 3600_000,
  );
  assert.equal(
    computeValuationCacheTtlMs('ok', { valuedCacheHours: 5, emptyPrivateCacheHours: 18 }),
    5 * 3600_000,
  );
  assert.deepEqual(parseLolzTokens('# comment\nBearer tokA\ntokB\ntokA\n  '), ['tokA', 'tokB']);
});

// ============================================================================
// 4. HTTP Proxy List Parsing
// ============================================================================
test('parseProxyLine and parseProxyList handle all common proxy formats and deduplicate', () => {
  const p1 = parseProxyLine('http://alice:s3cr3t@198.51.100.10:8080');
  assert.ok(p1);
  assert.equal(p1.host, '198.51.100.10');
  assert.equal(p1.port, 8080);
  assert.equal(p1.username, 'alice');
  assert.equal(p1.password, 's3cr3t');

  const p2 = parseProxyLine('203.0.113.25:3128');
  assert.ok(p2);
  assert.equal(p2.url, 'http://203.0.113.25:3128');

  const p3 = parseProxyLine('203.0.113.26:8000:bob:p@ss:word');
  assert.ok(p3);
  assert.equal(p3.host, '203.0.113.26');
  assert.equal(p3.port, 8000);
  assert.equal(p3.username, 'bob');
  assert.equal(p3.password, 'p@ss:word');

  const p4 = parseProxyLine('user1:pass1@proxy.example.com:9000');
  assert.ok(p4);
  assert.equal(p4.host, 'proxy.example.com');
  assert.equal(p4.port, 9000);
  assert.equal(p4.username, 'user1');

  assert.equal(parseProxyLine('# comment'), null);
  assert.equal(parseProxyLine('bad_line_without_port'), null);
  assert.equal(parseProxyLine('1.2.3.4:99999'), null);

  const list = parseProxyList(`
    # My proxies
    203.0.113.25:3128
    http://203.0.113.25:3128
    https://u:p@198.51.100.1:443
    198.51.100.2:8080:usr:pwd
    invalid
  `);
  assert.equal(list.length, 3);
});

// ============================================================================
// 5. Online Radar Transitions & SQLite Repository
// ============================================================================
test('detectOnlineRadarTransition & 12h cooldown logic', () => {
  assert.equal(detectOnlineRadarTransition('1422450', null, 1), 'exited_deadlock');
  assert.equal(detectOnlineRadarTransition('1422450', '730', 1), 'exited_deadlock');
  assert.equal(detectOnlineRadarTransition('1422450', null, 0), null); // went offline
  assert.equal(detectOnlineRadarTransition(null, '1422450', 1), 'entered_deadlock');
  assert.equal(detectOnlineRadarTransition('1422450', '1422450', 1), null);

  const now = 1_800_000_000_000;
  assert.equal(isRadarCooldownActive(now - 6 * 3600_000, now), true);
  assert.equal(isRadarCooldownActive(now - 13 * 3600_000, now), false);
  assert.equal(isRadarCooldownActive(null, now), false);
});

test('AppDatabase (:memory:) persists radar_pool, feed notes, and 24h/all-time analytics', () => {
  const db = new AppDatabase(':memory:');
  try {
    db.upsertRadarPlayer({
      accountId: 355439333,
      steamId64: '76561198315705061',
      personaName: 'TestPlayer',
      rankTier: 7,
      lastMode: 'Ranked',
      region: 'Europe',
      cs2Usd: 120,
      dotaUsd: 30,
      rustUsd: 0,
      totalUsd: 150,
      passedThreshold: true,
      valuationStatus: 'ok',
      inventoryCheckedAt: Date.now(),
    });

    const queryRes = db.queryRadarPool({ search: 'TestPlayer', passedOnly: true });
    assert.equal(queryRes.total, 1);
    assert.equal(queryRes.items[0].totalUsd, 150);

    const card = db.insertFeedCard({
      accountId: 355439333,
      steamId64: '76561198315705061',
      personaName: 'TestPlayer',
      avatarFull: '',
      profileUrl: 'https://steamcommunity.com/profiles/76561198315705061/',
      personaState: 1,
      gameId: '1422450',
      locCountryCode: 'DE',
      source: 'match_stream',
      radarEvent: null,
      matchId: 159984183,
      matchMode: 'Ranked',
      matchEndTimeMs: Date.now() - 120_000,
      matchDurationS: 1800,
      rankBadge: 73,
      rankTier: 7,
      rankName: 'Emissary',
      rankColor: '#b47feb',
      region: 'Europe',
      heroId: 1,
      heroName: 'Infernus',
      kills: 10,
      deaths: 3,
      assists: 8,
      team: 0,
      winningTeam: 0,
      cs2Usd: 120,
      dotaUsd: 30,
      rustUsd: 0,
      totalUsd: 150,
      valuationProvider: 'lolz',
      roster: [],
      note: '',
      createdAt: Date.now(),
    });
    const updated = db.updateFeedCardNote(card.id, 'High-value CS2 inventory');
    assert.equal(updated?.note, 'High-value CS2 inventory');

    const now = Date.now();
    db.recordAnalytics('match_seen', 'Ranked', 'match_stream', 2, now);
    db.recordAnalytics('player_checked', 'Ranked', 'match_stream', 10, now);
    db.recordAnalytics('player_passed', 'Ranked', 'match_stream', 3, now);
    db.recordAnalytics('match_seen', 'StreetBrawl', 'match_stream', 5, now - 48 * 3600_000);

    const snap = db.getAnalyticsSnapshot();
    assert.equal(snap.last24h.matchesSeen, 2);
    assert.equal(snap.last24h.playersChecked, 10);
    assert.equal(snap.last24h.playersPassed, 3);
    assert.equal(snap.allTime.matchesSeen, 7);
    assert.equal(snap.byModeAllTime.StreetBrawl.matchesSeen, 5);
  } finally {
    db.close();
  }
});

test('Fastify server endpoints (bootstrap, settings, radar import/export, analytics) work end-to-end', async () => {
  const ctx = await createServer({ dbPath: ':memory:', skipAssetInit: true });
  try {
    const bootRes = await ctx.app.inject({ method: 'GET', url: '/api/bootstrap' });
    assert.equal(bootRes.statusCode, 200);
    const boot = bootRes.json();
    assert.equal(boot.settings.maxMatchAgeMinutes, 10);
    assert.equal(boot.status.dbDriver, 'node:sqlite');

    const saveRes = await ctx.app.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: {
        maxMatchAgeMinutes: 25,
        theme: 'light',
        httpProxies: '203.0.113.25:3128\n203.0.113.26:8000:u:p',
      },
    });
    assert.equal(saveRes.statusCode, 200);
    const saved = saveRes.json();
    assert.equal(saved.settings.maxMatchAgeMinutes, 25);
    assert.equal(saved.settings.theme, 'light');
    assert.equal(saved.status.proxyCount, 2);

    const impRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/radar/import',
      payload: { text: '355439333\n76561197960287930', enrich: false },
    });
    assert.equal(impRes.statusCode, 200);
    assert.equal(impRes.json().imported, 2);

    const csvRes = await ctx.app.inject({ method: 'GET', url: '/api/radar/export?format=csv' });
    assert.equal(csvRes.statusCode, 200);
    assert.match(csvRes.body, /76561198315705061/);
    assert.match(csvRes.body, /76561197960287930/);

    // Proxy pool & Steam accounts/chats REST endpoints smoke check
    const proxyPoolRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/proxies/pool',
      payload: {
        rawText: 'http://u:p@198.51.100.10:8080\nsocks5://198.51.100.11:1080',
        autoRotateProxyOnLimit: true,
        testNow: false,
      },
    });
    assert.equal(proxyPoolRes.statusCode, 200);
    assert.equal(proxyPoolRes.json().summary.total, 2);

    const accImportRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/accounts/import',
      payload: {
        credentialsText: 'test_bot_1:secret123',
        maFiles: [
          {
            name: 'test_bot_1.maFile',
            content: JSON.stringify({
              account_name: 'test_bot_1',
              shared_secret: 'KVKFKRCPNZQUYMLXOVYDSQKJKZDTSRLD',
              identity_secret: 'idsec',
              Session: { SteamID: '76561198000000001' },
            }),
          },
        ],
        autoConnect: false,
      },
    });
    assert.equal(accImportRes.statusCode, 200);
    const impAcc = accImportRes.json();
    assert.equal(impAcc.imported, 1);
    const botId = impAcc.accounts[0].id;

    const totpRes = await ctx.app.inject({ method: 'GET', url: `/api/accounts/${botId}/totp` });
    assert.equal(totpRes.statusCode, 200);
    assert.equal(totpRes.json().code.length, 5);

    // Simulate incoming DM and verify chat endpoints
    ctx.steamPool.handleIncomingFriendMessage(botId, '76561198315705061', 'Привет!');
    const chatsRes = await ctx.app.inject({ method: 'GET', url: '/api/chats' });
    assert.equal(chatsRes.statusCode, 200);
    assert.equal(chatsRes.json().unreadTotal, 1);
    const chatId = chatsRes.json().items[0].id;

    const msgsRes = await ctx.app.inject({ method: 'GET', url: `/api/chats/${chatId}/messages` });
    assert.equal(msgsRes.statusCode, 200);
    assert.equal(msgsRes.json().items.length, 1);
    assert.equal(msgsRes.json().items[0].body, 'Привет!');

    const readRes = await ctx.app.inject({ method: 'POST', url: `/api/chats/${chatId}/read` });
    assert.equal(readRes.statusCode, 200);
    assert.equal(readRes.json().unreadTotal, 0);
  } finally {
    await ctx.app.close();
  }
});

// ============================================================================
// 6. Performance Optimizations & Steam Pool / Proxy Pool Tests
// ============================================================================
test('BY_GAME_OR short-circuit: passing CS2 skips requesting Dota 2 and Rust', async () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();
  const calledApps: number[] = [];

  const engine = new ValuationEngine(db, proxyPool, bus, {
    singleGameEvaluator: async (_steamId, appId) => {
      calledApps.push(appId);
      if (appId === VALUATION_APP_IDS.cs2) {
        return { usd: 145, status: 'ok', provider: 'lolz' };
      }
      return { usd: 0, status: 'empty', provider: 'lolz' };
    },
  });

  try {
    const settings: AppSettings = {
      ...DEFAULT_SETTINGS,
      thresholds: {
        mode: 'BY_GAME_OR',
        minTotalUsd: 50,
        cs2Enabled: true,
        cs2MinUsd: 50,
        dotaEnabled: true,
        dotaMinUsd: 50,
        rustEnabled: true,
        rustMinUsd: 30,
      },
    };
    const res = await engine.evaluateProfile('76561198315705061', settings);
    assert.equal(res.status, 'ok');
    assert.equal(res.cs2Usd, 145);
    assert.deepEqual(calledApps, [VALUATION_APP_IDS.cs2]);
  } finally {
    await proxyPool.close();
    db.close();
  }
});

test('Partial error (cs2=error, dota=empty) yields status "error" and is NOT cached for 18h', async () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();

  const engine = new ValuationEngine(db, proxyPool, bus, {
    singleGameEvaluator: async (_steamId, appId) => {
      if (appId === VALUATION_APP_IDS.cs2) {
        return { usd: 0, status: 'error', provider: 'lolz', error: 'timeout' };
      }
      return { usd: 0, status: 'empty', provider: 'lolz' };
    },
  });

  try {
    const settings: AppSettings = {
      ...DEFAULT_SETTINGS,
      thresholds: {
        mode: 'BY_GAME_OR',
        minTotalUsd: 50,
        cs2Enabled: true,
        cs2MinUsd: 50,
        dotaEnabled: true,
        dotaMinUsd: 50,
        rustEnabled: false,
        rustMinUsd: 30,
      },
    };
    const steamId = '76561198315705062';
    const res = await engine.evaluateProfile(steamId, settings);
    assert.equal(res.status, 'error');
    assert.equal(res.totalUsd, 0);
    // Must NOT be persisted to inventory_cache for 18 hours
    assert.equal(db.getCachedValuation(steamId), null);
    // Must be on short 5-minute error cooldown
    assert.equal(engine.isOnErrorCooldown(steamId), true);
  } finally {
    await proxyPool.close();
    db.close();
  }
});

test('AdaptiveConcurrencyLimiter lowers concurrency on 429 and recovers on clean successes', () => {
  const limiter = new AdaptiveConcurrencyLimiter(1, {
    minConcurrency: 2,
    recoveryStepThreshold: 3,
    recoveryCooldownMs: 1000,
  });

  // 1 token -> starts at min(48, max(12, 1 * 24)) = 24
  assert.equal(limiter.getCurrentConcurrency(), 24);
  assert.equal(limiter.getTargetConcurrency(), 24);

  const t0 = 1_800_000_000_000;
  limiter.onRateLimit(t0);
  assert.equal(limiter.getRateLimit429Count(), 1);
  assert.equal(limiter.getCurrentConcurrency(), 16); // floor(24 * 0.7)

  limiter.onRateLimit(t0 + 100);
  assert.equal(limiter.getCurrentConcurrency(), 11); // floor(16 * 0.7)
  assert.equal(limiter.getRateLimit429Count(), 2);

  // Successes within recovery cooldown should not bump yet
  limiter.onSuccess(t0 + 500);
  limiter.onSuccess(t0 + 600);
  limiter.onSuccess(t0 + 700);
  assert.equal(limiter.getCurrentConcurrency(), 11);

  // After cooldown, 3 clean successes smoothly restore concurrency upward
  limiter.onSuccess(t0 + 2000);
  limiter.onSuccess(t0 + 2100);
  limiter.onSuccess(t0 + 2200);
  assert.ok(limiter.getCurrentConcurrency() > 11);
  assert.ok(limiter.getCurrentConcurrency() <= 24);

  // 2 tokens -> target becomes 48
  limiter.updateTokenCount(2);
  assert.equal(limiter.getTargetConcurrency(), 48);
});

test('DeadlockProducer tracks independent retry-after per endpoint group', () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();
  const steamClient = new SteamWebApiClient(proxyPool);
  const valuationEngine = new ValuationEngine(db, proxyPool, bus);
  const producer = new DeadlockProducer(db, steamClient, valuationEngine, proxyPool, bus);

  try {
    assert.equal(classifyDeadlockEndpointGroup('/v1/matches/recently-fetched'), 'recent');
    assert.equal(classifyDeadlockEndpointGroup('/v1/matches/active'), 'active');
    assert.equal(classifyDeadlockEndpointGroup('/v1/matches/metadata?match_ids=1,2'), 'metadata');
    assert.equal(classifyDeadlockEndpointGroup('/v1/matches/123/metadata'), 'metadata');
    assert.equal(classifyDeadlockEndpointGroup('/v1/players/355/match-history'), 'players');

    const now = 1_800_000_000_000;
    producer.setGroupRetryAfter('metadata', 20_000, now);

    assert.equal(producer.isGroupRateLimited('metadata', now + 5_000), true);
    assert.equal(producer.isGroupRateLimited('recent', now + 5_000), false);
    assert.equal(producer.isGroupRateLimited('active', now + 5_000), false);
    assert.equal(producer.isGroupRateLimited('players', now + 5_000), false);
    assert.equal(producer.isGroupRateLimited('metadata', now + 25_000), false);
  } finally {
    producer.stop();
    db.close();
  }
});

test('Worker queue skips profiles on error-cooldown, private, and valid TTL cache', async () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();
  const steamClient = new SteamWebApiClient(proxyPool);
  const evaluatedIds: string[] = [];

  const engine = new ValuationEngine(db, proxyPool, bus, {
    singleGameEvaluator: async (steamId, appId) => {
      if (appId === VALUATION_APP_IDS.cs2) evaluatedIds.push(steamId);
      return { usd: 10, status: 'ok', provider: 'lolz' };
    },
  });
  const producer = new DeadlockProducer(db, steamClient, engine, proxyPool, bus);
  const radar = new DeadlockRadar(db, producer, steamClient, engine, bus);

  try {
    const now = Date.now();
    // Pure helper checks
    assert.equal(
      shouldSkipPoolEvaluation(
        {
          steamId64: '76561198000000010',
          visibilityState: 3,
          nextEvalAt: now + 60_000,
          valuationStatus: 'error',
          inventoryCheckedAt: null,
        },
        DEFAULT_SETTINGS,
        { nowMs: now },
      ).skip,
      true,
    );
    assert.equal(
      shouldSkipPoolEvaluation(
        {
          steamId64: '76561198000000011',
          visibilityState: 3,
          nextEvalAt: 0,
          valuationStatus: 'ok',
          inventoryCheckedAt: now - 60_000,
        },
        DEFAULT_SETTINGS,
        { nowMs: now },
      ).skip,
      true,
    );
    assert.equal(
      shouldSkipPoolEvaluation(
        {
          steamId64: '76561198000000012',
          visibilityState: 1,
          nextEvalAt: 0,
          valuationStatus: 'unchecked',
          inventoryCheckedAt: null,
        },
        DEFAULT_SETTINGS,
        { nowMs: now },
      ).skip,
      true,
    );

    // DB-backed batch worker check: insert 4 profiles, only 1 should actually be evaluated
    // 1) on error cooldown -> skip
    db.upsertRadarPlayer({
      accountId: 1001,
      steamId64: accountIdToSteamId64(1001),
      visibilityState: 3,
      valuationStatus: 'error',
      nextEvalAt: now + 300_000,
    });
    // 2) valid cached ok within 4h -> skip
    db.upsertRadarPlayer({
      accountId: 1002,
      steamId64: accountIdToSteamId64(1002),
      visibilityState: 3,
      valuationStatus: 'ok',
      inventoryCheckedAt: now - 30 * 60_000,
      nextEvalAt: 0,
    });
    // 3) private visibility -> skip
    db.upsertRadarPlayer({
      accountId: 1003,
      steamId64: accountIdToSteamId64(1003),
      visibilityState: 1,
      valuationStatus: 'unchecked',
      nextEvalAt: 0,
    });
    // 4) public unchecked -> SHOULD evaluate
    const targetSid = accountIdToSteamId64(1004);
    db.upsertRadarPlayer({
      accountId: 1004,
      steamId64: targetSid,
      visibilityState: 3,
      valuationStatus: 'unchecked',
      nextEvalAt: 0,
    });

    const count = await radar.runValuationWorkerBatch(10);
    assert.equal(count, 1);
    assert.deepEqual(evaluatedIds, [targetSid]);
  } finally {
    radar.stop();
    producer.stop();
    await proxyPool.close();
    db.close();
  }
});

test('parseProxyListText, pickWorkingProxy (skips dead/cooldown), and ProxyRotationGuard limits', async () => {
  const urls = parseProxyListText(`
    # Proxy list
    198.51.100.10:8080:user1:pass1
    user2:pass2@198.51.100.11:8080
    198.51.100.12:3128
    http://198.51.100.12:3128
    socks5://suser:spass@198.51.100.13:1080
  `);
  assert.equal(urls.length, 4);
  assert.equal(urls[0], 'http://user1:pass1@198.51.100.10:8080');
  assert.equal(urls[1], 'http://user2:pass2@198.51.100.11:8080');
  assert.equal(urls[2], 'http://198.51.100.12:3128');
  assert.equal(urls[3], 'socks5://suser:spass@198.51.100.13:1080');

  const pool = new HttpProxyPool(urls.join('\n'));
  try {
    // Mark first proxy dead and second on 30m cooldown
    pool.markProxyDead(urls[0], 'HTTP 407');
    pool.markProxyRateLimited(urls[1], 'HTTP 429');

    const probed: string[] = [];
    const picked = await pool.pickWorkingProxy(urls, {
      botLoadByProxy: { [urls[2]]: 3, [urls[3]]: 1 },
      probe: async (url) => {
        probed.push(url);
        return {
          url,
          maskedUrl: url,
          status: 'alive',
          latencyMs: 42,
          lastCheckedAt: Date.now(),
          lastError: null,
          deadUntil: 0,
          cooldownUntil: 0,
          cooldownReason: null,
        };
      },
    });

    // Dead and cooldown proxies must be skipped; lowest-load alive proxy (urls[3]) picked first
    assert.equal(picked, urls[3]);
    assert.deepEqual(probed, [urls[3]]);
  } finally {
    await pool.close();
  }

  // ProxyRotationGuard anti-loop limits: max 2/hour & >= 90s interval for rate_limit; up to 5/hour for proxy_error
  const guard = new ProxyRotationGuard();
  const baseTime = 1_800_000_000_000;

  assert.equal(guard.canRotate(1, 'rate_limit', baseTime).allowed, true);
  guard.recordRotation(1, 'rate_limit', baseTime);

  // Within 90s -> blocked
  assert.equal(guard.canRotate(1, 'rate_limit', baseTime + 30_000).allowed, false);

  // After 100s -> allowed (2nd rotation in hour)
  assert.equal(guard.canRotate(1, 'rate_limit', baseTime + 100_000).allowed, true);
  guard.recordRotation(1, 'rate_limit', baseTime + 100_000);

  // 3rd rotation within same hour -> blocked (max 2/hour)
  assert.equal(guard.canRotate(1, 'rate_limit', baseTime + 300_000).allowed, false);
  assert.equal(guard.canRotate(1, 'avatar_429', baseTime + 300_000).allowed, false);

  // After 1 hour -> allowed again
  assert.equal(guard.canRotate(1, 'rate_limit', baseTime + 3_700_000).allowed, true);

  // proxy_error allows up to 5 per hour independently
  for (let i = 0; i < 5; i++) {
    assert.equal(guard.canRotate(2, 'proxy_error', baseTime + i * 5000).allowed, true);
    guard.recordRotation(2, 'proxy_error', baseTime + i * 5000);
  }
  assert.equal(guard.canRotate(2, 'proxy_error', baseTime + 30_000).allowed, false);
});

// ============================================================================
// 7. Friend Dispatcher & Error Guards Tests
// ============================================================================
function makeSampleFeedCard(targetSteamId64 = '76561198315705061'): FeedCard {
  return {
    id: 1,
    accountId: 355439333,
    steamId64: targetSteamId64,
    personaName: 'TargetRichPlayer',
    avatarFull: 'https://avatars.example/target.jpg',
    profileUrl: `https://steamcommunity.com/profiles/${targetSteamId64}/`,
    personaState: 1,
    gameId: '1422450',
    locCountryCode: 'DE',
    source: 'match_stream',
    radarEvent: null,
    matchId: 999001,
    matchMode: 'Ranked',
    matchEndTimeMs: Date.now() - 2 * 60_000,
    matchDurationS: 1800,
    rankBadge: 84,
    rankTier: 8,
    rankName: 'Oracle',
    rankColor: '#c46d4e',
    region: 'Europe',
    heroId: 1,
    heroName: 'Infernus',
    kills: 11,
    deaths: 3,
    assists: 9,
    team: 0,
    winningTeam: 0,
    cs2Usd: 350,
    dotaUsd: 40,
    rustUsd: 0,
    totalUsd: 390,
    valuationProvider: 'lolz',
    roster: [
      {
        accountId: 355439333,
        steamId64: targetSteamId64,
        personaName: 'TargetRichPlayer',
        avatar: 'https://avatars.example/target.jpg',
        team: 0,
        heroId: 1,
        heroName: 'Infernus',
        kills: 11,
        deaths: 3,
        assists: 9,
        party: 1,
      },
      {
        accountId: 20001,
        steamId64: '76561198000020001',
        personaName: 'AlphaMate',
        avatar: 'https://avatars.example/alpha.jpg',
        team: 0,
        heroId: 2,
        heroName: 'Seven',
        kills: 14,
        deaths: 2,
        assists: 8,
        party: 0,
      },
      {
        accountId: 20002,
        steamId64: '76561198000020002',
        personaName: 'BetaMate',
        avatar: 'https://avatars.example/beta.jpg',
        team: 0,
        heroId: 3,
        heroName: 'Haze',
        kills: 8,
        deaths: 4,
        assists: 6,
        party: 0,
      },
      {
        accountId: 20003,
        steamId64: '76561198000020003',
        personaName: 'TopEnemyAce',
        avatar: 'https://avatars.example/enemy.jpg',
        team: 1,
        heroId: 4,
        heroName: 'Abrams',
        kills: 16,
        deaths: 1,
        assists: 5,
        party: 0,
      },
    ],
    note: '',
    createdAt: Date.now(),
  };
}

test('EResult 84 quarantines "__DIRECT__" and blocks other accounts without proxy', async () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('http://198.51.100.20:8080');
  const bus = new RealtimeEventBus();
  const steamClient = new SteamWebApiClient(proxyPool);
  const steamPool = new SteamAccountPool(db, proxyPool, bus);

  try {
    const botDirect1 = db.upsertSteamAccount({
      login: 'direct_bot_1',
      password: 'p',
      proxyUrl: null,
      enabled: true,
      status: 'online',
    });
    const botDirect2 = db.upsertSteamAccount({
      login: 'direct_bot_2',
      password: 'p',
      proxyUrl: null,
      enabled: true,
      status: 'online',
    });
    const botProxied = db.upsertSteamAccount({
      login: 'proxied_bot_3',
      password: 'p',
      proxyUrl: 'http://198.51.100.20:8080',
      enabled: true,
      status: 'online',
    });

    const attemptedBots: number[] = [];
    const transport: DispatchBotTransport = {
      syncProfileFromMatchPreset: async (_id, name) => ({ ok: true, appliedName: name, avatarApplied: true }),
      sendFriendInvite: async (botId) => {
        attemptedBots.push(botId);
        if (botId === botDirect1.id) {
          return { ok: false, erCode: 84, error: 'RateLimitExceeded' };
        }
        return { ok: true, erCode: 1 };
      },
      rotateAccountProxy: async () => ({ rotated: false, oldProxy: null, newProxy: null }),
    };

    const dispatcher = new DeadlockFriendDispatcher(db, steamPool, steamClient, bus, { transport });
    const res = await dispatcher.dispatchManual(makeSampleFeedCard(), { presetMode: 'teammate_only' });

    assert.equal(res.ok, true);
    assert.equal(res.botId, botProxied.id);
    // botDirect1 hit 84 -> "__DIRECT__" quarantined -> botDirect2 skipped -> botProxied succeeded!
    assert.deepEqual(attemptedBots, [botDirect1.id, botProxied.id]);
    assert.equal(dispatcher.isProxyKeyQuarantined(null), true);
    assert.ok((dispatcher.proxyRateLimitUntil.get(DIRECT_PROXY_KEY) ?? 0) > Date.now());

    // Subsequent selection must also block botDirect2
    const nextAvailable = dispatcher.selectAvailableAccount({ excludeBotIds: new Set([botProxied.id]) });
    assert.equal(nextAvailable, null);
    assert.equal(db.getSteamAccountById(botDirect2.id)?.cooldownUntil, 0);
  } finally {
    steamPool.stop();
    await proxyPool.close();
    db.close();
  }
});

test('2-bot verification for EResult 15/17/24: double fail -> targetRejected & no bot CD; 2nd bot success -> CD only 1st', async () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();
  const steamClient = new SteamWebApiClient(proxyPool);
  const steamPool = new SteamAccountPool(db, proxyPool, bus);

  try {
    const botA = db.upsertSteamAccount({
      login: 'bot_a',
      password: 'p',
      proxyUrl: 'http://198.51.100.31:8080',
      enabled: true,
      status: 'online',
    });
    const botB = db.upsertSteamAccount({
      login: 'bot_b',
      password: 'p',
      proxyUrl: 'http://198.51.100.32:8080',
      enabled: true,
      status: 'online',
    });

    // Subcase A: both bots receive 15 / 17 -> targetRejected, NO cooldown on either bot
    const transportBothFail: DispatchBotTransport = {
      syncProfileFromMatchPreset: async (_id, name) => ({ ok: true, appliedName: name }),
      sendFriendInvite: async (botId) => ({
        ok: false,
        erCode: botId === botA.id ? 15 : 17,
        error: 'AccessDenied/Banned',
      }),
      rotateAccountProxy: async () => ({ rotated: false, oldProxy: null, newProxy: null }),
    };

    const dispA = new DeadlockFriendDispatcher(db, steamPool, steamClient, bus, {
      transport: transportBothFail,
    });
    const resBothFail = await dispA.dispatchManual(makeSampleFeedCard('76561198315709001'));
    assert.equal(resBothFail.ok, false);
    assert.equal(resBothFail.targetRejected, true);
    assert.equal(db.getSteamAccountById(botA.id)?.cooldownUntil, 0);
    assert.equal(db.getSteamAccountById(botB.id)?.cooldownUntil, 0);

    // Subcase B: botA fails with 24, botB succeeds -> cooldown ONLY on botA, botB has no cooldown
    const transportSecondSucceeds: DispatchBotTransport = {
      syncProfileFromMatchPreset: async (_id, name) => ({ ok: true, appliedName: name }),
      sendFriendInvite: async (botId) =>
        botId === botA.id
          ? { ok: false, erCode: 24, error: 'InsufficientPrivilege' }
          : { ok: true, erCode: 1 },
      rotateAccountProxy: async () => ({ rotated: false, oldProxy: null, newProxy: null }),
    };

    const dispB = new DeadlockFriendDispatcher(db, steamPool, steamClient, bus, {
      transport: transportSecondSucceeds,
    });
    const resSecondOk = await dispB.dispatchManual(makeSampleFeedCard('76561198315709002'));
    assert.equal(resSecondOk.ok, true);
    assert.equal(resSecondOk.botId, botB.id);

    const freshA = db.getSteamAccountById(botA.id)!;
    const freshB = db.getSteamAccountById(botB.id)!;
    assert.ok(freshA.cooldownUntil > Date.now() + 60 * 60_000); // 2h cooldown on botA
    assert.equal(freshB.cooldownUntil, 0); // no cooldown on botB
  } finally {
    steamPool.stop();
    await proxyPool.close();
    db.close();
  }
});

test('EResult 84 on 0/6 repeat triggers 48h cooldown; EResult 40 rejects target without bot cooldown', async () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();
  const steamClient = new SteamWebApiClient(proxyPool);
  const steamPool = new SteamAccountPool(db, proxyPool, bus);

  try {
    const bot06 = db.upsertSteamAccount({
      login: 'bot_zero_sent',
      password: 'p',
      proxyUrl: 'http://198.51.100.41:8080',
      enabled: true,
      status: 'online',
    });

    const transport84: DispatchBotTransport = {
      syncProfileFromMatchPreset: async (_id, name) => ({ ok: true, appliedName: name }),
      sendFriendInvite: async () => ({ ok: false, erCode: 84, error: 'RateLimitExceeded' }),
      rotateAccountProxy: async () => ({ rotated: false, oldProxy: null, newProxy: null }),
    };

    const disp84 = new DeadlockFriendDispatcher(db, steamPool, steamClient, bus, {
      transport: transport84,
    });

    // 1st EResult 84 -> stepped 12m cooldown
    await disp84.dispatchManual(makeSampleFeedCard('76561198315709101'), { botId: bot06.id });
    const afterFirst = db.getSteamAccountById(bot06.id)!;
    assert.ok(afterFirst.cooldownUntil > Date.now() + 10 * 60_000);
    assert.ok(afterFirst.cooldownUntil < Date.now() + 20 * 60_000);

    // Clear cooldown & IP quarantine to simulate 2nd EResult 84 within 2h still with sent24h === 0
    db.updateSteamAccount(bot06.id, { status: 'online', cooldownUntil: 0, cooldownReason: null });
    disp84.proxyRateLimitUntil.clear();

    await disp84.dispatchManual(makeSampleFeedCard('76561198315709102'), { botId: bot06.id });
    const afterSecond = db.getSteamAccountById(bot06.id)!;
    const remainingMs = afterSecond.cooldownUntil - Date.now();
    assert.ok(remainingMs > 47 * 3600_000, `Expected ~48h cooldown, got ${remainingMs}ms`);
    assert.match(afterSecond.cooldownReason ?? '', /0\/6.*48ч/);

    // EResult 40 -> targetRejected immediately, NO cooldown on bot
    const bot40 = db.upsertSteamAccount({
      login: 'bot_er40',
      password: 'p',
      proxyUrl: 'http://198.51.100.42:8080',
      enabled: true,
      status: 'online',
    });
    const transport40: DispatchBotTransport = {
      syncProfileFromMatchPreset: async (_id, name) => ({ ok: true, appliedName: name }),
      sendFriendInvite: async () => ({ ok: false, erCode: 40, error: 'Blocked' }),
      rotateAccountProxy: async () => ({ rotated: false, oldProxy: null, newProxy: null }),
    };
    const disp40 = new DeadlockFriendDispatcher(db, steamPool, steamClient, bus, {
      transport: transport40,
    });
    const res40 = await disp40.dispatchManual(makeSampleFeedCard('76561198315709103'), {
      botId: bot40.id,
    });
    assert.equal(res40.ok, false);
    assert.equal(res40.targetRejected, true);
    assert.equal(res40.erCode, 40);
    assert.equal(db.getSteamAccountById(bot40.id)?.cooldownUntil, 0);
  } finally {
    steamPool.stop();
    await proxyPool.close();
    db.close();
  }
});

test('Nickname deduplication: 2nd attempt selects a different match participant and respects active bot names', async () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();
  const steamClient = new SteamWebApiClient(proxyPool);
  const steamPool = new SteamAccountPool(db, proxyPool, bus);

  try {
    const card = makeSampleFeedCard();

    // Pure selector excludes lowercased active name
    const p1 = selectMatchPreset(card, 'teammate_only', {
      excludeNamesLower: ['alphamate'],
    });
    assert.equal(p1?.steamNickname, 'BetaMate');

    // Top enemy mode picks enemy ace first
    const pEnemy = selectMatchPreset(card, 'top_enemy');
    assert.equal(pEnemy?.steamNickname, 'TopEnemyAce');

    // Inside dispatcher attempt loop: Attempt 1 picks AlphaMate and fails -> Attempt 2 MUST pick BetaMate
    db.upsertSteamAccount({
      login: 'dedup_bot_1',
      password: 'p',
      displayName: 'OriginalBot1',
      proxyUrl: 'http://198.51.100.51:8080',
      enabled: true,
      status: 'online',
    });
    db.upsertSteamAccount({
      login: 'dedup_bot_2',
      password: 'p',
      displayName: 'OriginalBot2',
      proxyUrl: 'http://198.51.100.52:8080',
      enabled: true,
      status: 'online',
    });

    const syncedNames: string[] = [];
    let attemptNum = 0;
    const transport: DispatchBotTransport = {
      syncProfileFromMatchPreset: async (_id, name) => {
        syncedNames.push(name);
        attemptNum++;
        if (attemptNum === 1) {
          return { ok: false, verifyFailed: true, error: 'Name not confirmed' };
        }
        return { ok: true, appliedName: name, avatarApplied: true };
      },
      sendFriendInvite: async () => ({ ok: true, erCode: 1 }),
      rotateAccountProxy: async () => ({ rotated: false, oldProxy: null, newProxy: null }),
    };

    const dispatcher = new DeadlockFriendDispatcher(db, steamPool, steamClient, bus, { transport });
    const outcome = await dispatcher.dispatchManual(card, { presetMode: 'teammate_only' });

    assert.equal(outcome.ok, true);
    assert.deepEqual(syncedNames, ['AlphaMate', 'BetaMate']);
    assert.equal(outcome.presetName, 'BetaMate');
  } finally {
    steamPool.stop();
    await proxyPool.close();
    db.close();
  }
});

// ============================================================================
// 8. Stealth Privacy, SteamID Lookup Pinning, and Accepted Hold Freeze Tests
// ============================================================================
test('applyStealthPrivacy sets Public profile, Private inventory/friends/games/playtime/comments, and Invisible state', async () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();
  const steamPool = new SteamAccountPool(db, proxyPool, bus);

  try {
    const bot = db.upsertSteamAccount({
      login: 'stealth_bot',
      password: 'p',
      displayName: 'KeepMyName',
      enabled: true,
      status: 'online',
    });

    const personaCalls: Array<{ state: number; name?: string }> = [];
    let receivedSettings: Record<string, unknown> | null = null;

    const res = await steamPool.applyStealthPrivacy(bot.id, {
      client: {
        setPersona(state: number, name?: string) {
          personaCalls.push({ state, name });
        },
      },
      community: {
        profileSettings(settings: Record<string, unknown>, cb: (err: Error | null) => void) {
          receivedSettings = settings;
          cb(null);
        },
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.personaState, STEAM_INVISIBLE_STATE);
    assert.equal(STEAM_INVISIBLE_STATE, 7);

    // Must set Invisible (7) WITHOUT passing a name argument
    assert.deepEqual(personaCalls, [{ state: 7, name: undefined }]);

    // Verify exact steamcommunity.profileSettings values (checked against node_modules/steamcommunity)
    assert.deepEqual(receivedSettings, {
      profile: 3, // Public
      inventory: 1, // Private
      inventoryGifts: true, // steamcommunity: true -> PrivacyState.Private (hidden)
      friendsList: 1, // Private
      gameDetails: 1, // Private
      playtime: true, // steamcommunity: true -> PrivacyState.Private (hidden)
      comments: 1, // CommentPrivacyState["1"] = 2 (Private / disabled)
    });
    assert.deepEqual(receivedSettings, { ...STEALTH_PRIVACY_SETTINGS });
  } finally {
    steamPool.stop();
    await proxyPool.close();
    db.close();
  }
});

test('SteamID lookup (steamId64, account_id, profile URL) resolves card without filtering and pins first without duplicates', async () => {
  // Pure query parsing checks
  const q64 = parseSteamLookupQuery('76561198315705061');
  assert.deepEqual(q64, { type: 'steam64', steamId64: '76561198315705061', accountId: 355439333 });

  const q32 = parseSteamLookupQuery('355439333');
  assert.deepEqual(q32, { type: 'steam64', steamId64: '76561198315705061', accountId: 355439333 });

  const qUrl = parseSteamLookupQuery('https://steamcommunity.com/profiles/76561198315705061/');
  assert.deepEqual(qUrl, { type: 'steam64', steamId64: '76561198315705061', accountId: 355439333 });

  const qVanity = parseSteamLookupQuery('https://steamcommunity.com/id/gabenewell/');
  assert.deepEqual(qVanity, { type: 'vanity', vanity: 'gabenewell' });

  // End-to-end API lookup + feed pinning deduplication
  const ctx = await createServer({ dbPath: ':memory:', skipAssetInit: true });
  try {
    // Seed 3 cards into feed (target is 3rd)
    const cardA = makeSampleFeedCard('76561198000011111');
    const cardB = makeSampleFeedCard('76561198000022222');
    const cardTarget = { ...makeSampleFeedCard('76561198315705061'), totalUsd: 0, cs2Usd: 0, dotaUsd: 0, rustUsd: 0 };

    const savedA = ctx.db.insertFeedCard({ ...cardA, accountId: 11111, personaName: 'CardA', matchId: 101 });
    const savedB = ctx.db.insertFeedCard({ ...cardB, accountId: 22222, personaName: 'CardB', matchId: 102 });
    const savedT = ctx.db.insertFeedCard({ ...cardTarget, accountId: 355439333, personaName: 'FoundTarget', matchId: 103 });

    // Lookup by account_id, steamId64, and profile URL
    for (const q of [
      '355439333',
      '76561198315705061',
      'https://steamcommunity.com/profiles/76561198315705061',
    ]) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/feed/lookup-steamid',
        payload: { query: q, skipNetwork: true },
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.steamId64, '76561198315705061');
      assert.equal(body.card.personaName, 'FoundTarget');
    }

    // Also lookup a completely new SteamID not yet in feed or radar_pool (even with $0 inventory)
    const freshRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/feed/lookup-steamid',
      payload: { query: 'https://steamcommunity.com/profiles/76561198000055555/', skipNetwork: true },
    });
    assert.equal(freshRes.statusCode, 200);
    assert.equal(freshRes.json().steamId64, '76561198000055555');
    assert.equal(freshRes.json().card.totalUsd, 0);

    // Pinning helper puts found card at index 0 with zero duplicates
    const feedList = [savedA, savedB, savedT];
    const pinnedList = pinLookupCardFirst(feedList, savedT);
    assert.equal(pinnedList.length, 3);
    assert.equal(pinnedList[0].steamId64, '76561198315705061');
    assert.equal(
      pinnedList.filter((c) => c.steamId64 === '76561198315705061').length,
      1,
    );
  } finally {
    await ctx.app.close();
  }
});

test('Accepted hold freeze blocks syncProfileFromMatchPreset, survives expireStaleHolds & restart, and unlocks on releaseAccountHold', async () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();
  const steamClient = new SteamWebApiClient(proxyPool);
  let steamPool = new SteamAccountPool(db, proxyPool, bus);
  let dispatcher = new DeadlockFriendDispatcher(db, steamPool, steamClient, bus);

  try {
    const bot = db.upsertSteamAccount({
      login: 'accepted_freeze_bot',
      password: 'p',
      displayName: 'FrozenPresetNick',
      enabled: true,
      status: 'online',
    });

    const targetSid = '76561198315705061';
    const now = Date.now();

    // Put bot into pending hold first, then accept friendship
    db.updateSteamAccount(bot.id, {
      hold: {
        peerSteamId64: targetSid,
        targetSteamId64: targetSid,
        peerName: 'TargetPlayer',
        state: 'pending',
        status: 'pending',
        appliedProfile: 'FrozenPresetNick',
        createdAt: now - 60_000,
        expiresAt: now + 30 * 60_000,
      },
    });

    const chat = steamPool.handleFriendAccepted(bot.id, targetSid);
    assert.ok(chat);

    // Hold status must be immediately persisted as "accepted" with expiresAt = null
    const afterAccept = db.getSteamAccountById(bot.id)!;
    assert.equal(afterAccept.hold?.status, 'accepted');
    assert.equal(afterAccept.hold?.state, 'accepted');
    assert.equal(afterAccept.hold?.expiresAt, null);

    // 1) syncProfileFromMatchPreset must be strictly blocked with lockedByAcceptedChat: true
    const syncBlocked = await steamPool.syncProfileFromMatchPreset(
      bot.id,
      'AttemptedOverwrite',
      'https://avatars.example/new.jpg',
      { requireAvatar: true },
    );
    assert.equal(syncBlocked.ok, false);
    assert.equal(syncBlocked.lockedByAcceptedChat, true);
    assert.equal(db.getSteamAccountById(bot.id)?.displayName, 'FrozenPresetNick');

    // 2) uploadAccountAvatar & sendFriendInvite also blocked
    const avatarBlocked = await steamPool.uploadAccountAvatar(bot.id, 'https://avatars.example/new.jpg');
    assert.equal(avatarBlocked.ok, false);
    assert.equal(avatarBlocked.lockedByAcceptedChat, true);

    const inviteBlocked = await steamPool.sendFriendInvite(bot.id, '76561198315709999', {
      holdMs: 30 * 60_000,
    });
    assert.equal(inviteBlocked.ok, false);
    assert.equal(inviteBlocked.lockedByAcceptedChat, true);

    // 3) expireStaleHolds must NEVER cancel an accepted hold (even if expiresAt were somehow set in past)
    db.updateSteamAccount(bot.id, {
      hold: { ...afterAccept.hold!, expiresAt: now - 10_000 },
    });
    const expiredCount = steamPool.expireStaleHolds(now);
    assert.equal(expiredCount, 0);
    assert.equal(db.getSteamAccountById(bot.id)?.hold?.status, 'accepted');

    // 4) selectAvailableAccount must strictly exclude the accepted bot (both auto and forcedBotId)
    assert.equal(dispatcher.selectAvailableAccount(), null);
    assert.equal(dispatcher.selectAvailableAccount({ forcedBotId: bot.id }), null);

    // 5) Simulate server restart (new SteamAccountPool + DeadlockFriendDispatcher against same DB)
    steamPool.stop();
    dispatcher.stop();
    steamPool = new SteamAccountPool(db, proxyPool, bus);
    dispatcher = new DeadlockFriendDispatcher(db, steamPool, steamClient, bus);

    const syncAfterRestart = await steamPool.syncProfileFromMatchPreset(
      bot.id,
      'AfterRestartNick',
      '',
      { requireAvatar: false },
    );
    assert.equal(syncAfterRestart.ok, false);
    assert.equal(syncAfterRestart.lockedByAcceptedChat, true);
    assert.equal(dispatcher.selectAvailableAccount(), null);

    // 6) Only manual releaseAccountHold unlocks the bot!
    steamPool.releaseAccountHold(bot.id);
    assert.equal(db.getSteamAccountById(bot.id)?.hold, null);
    const available = dispatcher.selectAvailableAccount();
    assert.equal(available?.id, bot.id);
  } finally {
    dispatcher.stop();
    steamPool.stop();
    await proxyPool.close();
    db.close();
  }
});

test('applyStealthPrivacyAll serializes accounts on "__DIRECT__" strictly sequentially without parallel overlap', async () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();
  const steamPool = new SteamAccountPool(db, proxyPool, bus);

  try {
    const direct1 = db.upsertSteamAccount({
      login: 'direct_priv_1',
      password: 'p',
      proxyUrl: null,
      enabled: true,
      status: 'online',
    });
    const direct2 = db.upsertSteamAccount({
      login: 'direct_priv_2',
      password: 'p',
      proxyUrl: null,
      enabled: true,
      status: 'online',
    });
    const direct3 = db.upsertSteamAccount({
      login: 'direct_priv_3',
      password: 'p',
      proxyUrl: null,
      enabled: true,
      status: 'online',
    });
    const proxied = db.upsertSteamAccount({
      login: 'proxied_priv_4',
      password: 'p',
      proxyUrl: 'http://198.51.100.77:8080',
      enabled: true,
      status: 'online',
    });

    let activeDirect = 0;
    let maxDirectConcurrent = 0;
    const directSpans: Array<{ id: number; start: number; end: number }> = [];

    const makeMockSession = (botId: number, isDirect: boolean) => {
      const ee = new EventEmitter();
      const client = Object.assign(ee, {
        logOn() {},
        logOff() {},
        webLogOn() {},
        setPersona() {},
      });
      const community = {
        setCookies() {},
        editProfile(_s: Record<string, unknown>, cb: (err: Error | null) => void) {
          cb(null);
        },
        profileSettings(_s: Record<string, unknown>, cb: (err: Error | null) => void) {
          const start = Date.now();
          if (isDirect) {
            activeDirect++;
            if (activeDirect > maxDirectConcurrent) maxDirectConcurrent = activeDirect;
          }
          setTimeout(() => {
            const end = Date.now();
            if (isDirect) {
              activeDirect--;
              directSpans.push({ id: botId, start, end });
            }
            cb(null);
          }, 30);
        },
        uploadAvatar(_i: string | Buffer, _f?: string | null, cb?: (err: Error | null) => void) {
          cb?.(null);
        },
      };
      return { client, community };
    };

    steamPool.attachTestSession(direct1.id, { ...makeMockSession(direct1.id, true), proxyUrl: null });
    steamPool.attachTestSession(direct2.id, { ...makeMockSession(direct2.id, true), proxyUrl: null });
    steamPool.attachTestSession(direct3.id, { ...makeMockSession(direct3.id, true), proxyUrl: null });
    steamPool.attachTestSession(proxied.id, {
      ...makeMockSession(proxied.id, false),
      proxyUrl: 'http://198.51.100.77:8080',
    });

    const report = await steamPool.applyStealthPrivacyAll({
      concurrency: 3,
      perIpDelayMs: 45,
      perIpJitterMs: 0,
    });

    assert.equal(report.total, 4);
    assert.equal(report.updated, 4);
    assert.equal(report.failed, 0);
    assert.equal(report.skippedOffline, 0);

    // Strictly sequential on "__DIRECT__": never more than 1 concurrent request
    assert.equal(maxDirectConcurrent, 1);
    assert.equal(directSpans.length, 3);
    directSpans.sort((a, b) => a.start - b.start);
    for (let i = 1; i < directSpans.length; i++) {
      const gap = directSpans[i].start - directSpans[i - 1].end;
      assert.ok(
        gap >= 30,
        `Expected sequential non-overlapping per-IP gap >= 30ms between direct accounts, got ${gap}ms`,
      );
    }
  } finally {
    steamPool.stop();
    await proxyPool.close();
    db.close();
  }
});

test('applyStealthPrivacy auto-refreshes webSession via ensureWebSession(forceRefresh) on Not Logged In and retries once', async () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();
  const steamPool = new SteamAccountPool(db, proxyPool, bus);

  try {
    const bot = db.upsertSteamAccount({
      login: 'reauth_bot',
      password: 'p',
      proxyUrl: 'http://198.51.100.88:8080',
      enabled: true,
      status: 'online',
    });

    let webLogOnCalls = 0;
    let profileSettingsCalls = 0;
    let latestCookies: string[] = [];
    let cookiesRefreshed = false;

    const ee = new EventEmitter();
    const client = Object.assign(ee, {
      logOn() {},
      logOff() {},
      webLogOn() {
        webLogOnCalls++;
        process.nextTick(() => {
          ee.emit('webSession', 'sess_fresh', ['sessionid=fresh_token_123', 'steamLoginSecure=abc']);
        });
      },
      setPersona() {},
    });

    const community = {
      setCookies(cookies: string[]) {
        latestCookies = cookies;
        if (cookies.includes('sessionid=fresh_token_123')) {
          cookiesRefreshed = true;
        }
      },
      editProfile(_s: Record<string, unknown>, cb: (err: Error | null) => void) {
        cb(null);
      },
      profileSettings(_s: Record<string, unknown>, cb: (err: Error | null) => void) {
        profileSettingsCalls++;
        if (profileSettingsCalls === 1 || !cookiesRefreshed) {
          cb(new Error('Not Logged In'));
          return;
        }
        cb(null);
      },
      uploadAvatar(_i: string | Buffer, _f?: string | null, cb?: (err: Error | null) => void) {
        cb?.(null);
      },
    };

    steamPool.attachTestSession(bot.id, {
      client,
      community,
      proxyUrl: 'http://198.51.100.88:8080',
      isLoggedOn: true,
      hasWebSession: true,
    });

    const res = await steamPool.applyStealthPrivacy(bot.id, {
      perIpDelayMs: 0,
      perIpJitterMs: 0,
    });

    assert.equal(res.ok, true);
    assert.equal(res.personaState, STEAM_INVISIBLE_STATE);
    assert.equal(webLogOnCalls, 1);
    assert.equal(profileSettingsCalls, 2);
    assert.ok(latestCookies.includes('sessionid=fresh_token_123'));
  } finally {
    steamPool.stop();
    await proxyPool.close();
    db.close();
  }
});

test('Auto-pause and auto-resume search when free accounts transition > 0 -> 0 -> > 0 without resetting streamEnabled/radarEnabled', async () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();
  bus.setLogPersister((entry) => db.insertLog(entry));
  const steamClient = new SteamWebApiClient(proxyPool);
  const valuation = new ValuationEngine(db, proxyPool, bus);
  const producer = new DeadlockProducer(db, steamClient, valuation, proxyPool, bus);
  const radar = new DeadlockRadar(db, producer, steamClient, valuation, bus);
  const steamPool = new SteamAccountPool(db, proxyPool, bus);

  try {
    db.saveSettings({
      matchStreamEnabled: true,
      onlineRadarEnabled: true,
      pauseSearchWhenNoAccounts: true,
      steamApiKey: 'fake_key_for_test',
    });

    const bot = db.upsertSteamAccount({
      login: 'sole_free_bot',
      password: 'p',
      proxyUrl: null,
      enabled: true,
      status: 'online',
    });

    let resumeCount = 0;
    const pauseStates: boolean[] = [];
    const pauseController = new SearchPauseController(db, steamPool, bus, {
      onResume: () => {
        resumeCount++;
      },
      onStateChange: (paused) => {
        pauseStates.push(paused);
      },
    });

    producer.setPauseChecker(() => pauseController.evaluate({ triggerResume: false }));
    radar.setPauseChecker(() => pauseController.evaluate({ triggerResume: false }));
    const unsub = steamPool.onAvailabilityChange(() => {
      pauseController.evaluate({ triggerResume: true });
    });

    // Spy network methods to confirm polling ticks are completely skipped while paused
    let deadlockFetchCalls = 0;
    let steamSummaryCalls = 0;
    producer.deadlockFetchJson = (async () => {
      deadlockFetchCalls++;
      return [];
    }) as typeof producer.deadlockFetchJson;
    steamClient.getPlayerSummaries = (async () => {
      steamSummaryCalls++;
      return new Map();
    }) as typeof steamClient.getPlayerSummaries;

    // 1) Free accounts > 0 -> NOT paused
    assert.equal(steamPool.hasAvailableAccounts(), true);
    assert.equal(pauseController.evaluate(), false);
    assert.equal(pauseController.isPaused(), false);

    // 2) Free accounts -> 0 (assign hold) -> PAUSED without mutating user settings
    db.updateSteamAccount(bot.id, {
      hold: {
        peerSteamId64: '76561198315709888',
        targetSteamId64: '76561198315709888',
        peerName: 'BusyTarget',
        state: 'pending',
        status: 'pending',
        createdAt: Date.now(),
        expiresAt: Date.now() + 30 * 60_000,
      },
    });
    assert.equal(steamPool.hasAvailableAccounts(), false);
    assert.equal(pauseController.evaluate(), true);
    assert.equal(pauseController.isPaused(), true);

    // User toggles MUST remain true in DB
    assert.equal(db.getSettings().matchStreamEnabled, true);
    assert.equal(db.getSettings().onlineRadarEnabled, true);

    // Polling ticks must be skipped and MUST NOT spam pause logs
    await producer.pollRecentlyFetched();
    await producer.pollActiveMatches();
    await radar.pollOnlineRadar();
    await radar.pumpWorkers();
    assert.equal(deadlockFetchCalls, 0);
    assert.equal(steamSummaryCalls, 0);

    const logsWhilePaused = db.getRecentLogs(50);
    const pauseLogs = logsWhilePaused.filter((l) =>
      l.message.includes('Поиск поставлен на паузу: нет свободных аккаунтов Steam'),
    );
    assert.equal(pauseLogs.length, 1);

    // 3) Free accounts -> > 0 (releaseAccountHold triggers availability listener) -> AUTO-RESUMED!
    steamPool.releaseAccountHold(bot.id);
    assert.equal(steamPool.hasAvailableAccounts(), true);
    assert.equal(pauseController.isPaused(), false);
    assert.equal(resumeCount, 1);
    assert.deepEqual(pauseStates, [true, false]);

    // User toggles still preserved
    assert.equal(db.getSettings().matchStreamEnabled, true);
    assert.equal(db.getSettings().onlineRadarEnabled, true);

    const logsAfterResume = db.getRecentLogs(50);
    const resumeLogs = logsAfterResume.filter((l) =>
      l.message.includes('Поиск возобновлён: появились свободные аккаунты'),
    );
    assert.equal(resumeLogs.length, 1);

    unsub();
  } finally {
    producer.stop();
    radar.stop();
    steamPool.stop();
    await proxyPool.close();
    db.close();
  }
});

test('privacy_applied_at skips already-configured accounts (alreadyDone) unless force: true, and does not call redundant webLogOn', async () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();
  const steamPool = new SteamAccountPool(db, proxyPool, bus);

  try {
    const a1 = db.upsertSteamAccount({
      login: 'done_bot_1',
      password: 'p',
      proxyUrl: null,
      enabled: true,
      status: 'online',
    });
    const a2 = db.upsertSteamAccount({
      login: 'done_bot_2',
      password: 'p',
      proxyUrl: null,
      enabled: true,
      status: 'online',
    });

    let profileCalls = 0;
    let webLogOnCalls = 0;
    let invisibleCalls = 0;

    const attach = (id: number) => {
      const ee = new EventEmitter();
      const client = Object.assign(ee, {
        logOn() {},
        logOff() {},
        webLogOn() {
          webLogOnCalls++;
        },
        setPersona(state: number) {
          if (state === STEAM_INVISIBLE_STATE) invisibleCalls++;
        },
      });
      const community = {
        setCookies() {},
        editProfile(_s: Record<string, unknown>, cb: (err: Error | null) => void) {
          cb(null);
        },
        profileSettings(_s: Record<string, unknown>, cb: (err: Error | null) => void) {
          profileCalls++;
          cb(null);
        },
        uploadAvatar(_i: string | Buffer, _f?: string | null, cb?: (err: Error | null) => void) {
          cb?.(null);
        },
      };
      steamPool.attachTestSession(id, { client, community, proxyUrl: null, isLoggedOn: true, hasWebSession: true });
    };

    attach(a1.id);
    attach(a2.id);

    // 1st run: configures both and persists privacy_applied_at > 0
    const first = await steamPool.applyStealthPrivacyAll({ perIpDelayMs: 0, perIpJitterMs: 0 });
    assert.equal(first.updated, 2);
    assert.equal(first.alreadyDone, 0);
    assert.equal(profileCalls, 2);
    assert.equal(webLogOnCalls, 0);
    assert.ok(invisibleCalls >= 2);
    assert.ok((db.getSteamAccountById(a1.id)?.privacyAppliedAt ?? 0) > 0);
    assert.ok((db.getSteamAccountById(a2.id)?.privacyAppliedAt ?? 0) > 0);

    // 2nd run (default force: false): skips both via alreadyDone, 0 HTTP calls
    const second = await steamPool.applyStealthPrivacyAll({ perIpDelayMs: 0, perIpJitterMs: 0 });
    assert.equal(second.updated, 0);
    assert.equal(second.alreadyDone, 2);
    assert.equal(profileCalls, 2);

    // 3rd run (force: true): re-applies both
    const third = await steamPool.applyStealthPrivacyAll({
      force: true,
      perIpDelayMs: 0,
      perIpJitterMs: 0,
    });
    assert.equal(third.updated, 2);
    assert.equal(third.alreadyDone, 0);
    assert.equal(profileCalls, 4);
  } finally {
    steamPool.stop();
    await proxyPool.close();
    db.close();
  }
});

test('HTTP 429 pauses entire IP queue and retries same account up to 2 times; proxy 502 marks proxy dead with clear error', async () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('http://198.51.100.99:8080');
  const bus = new RealtimeEventBus();
  bus.setLogPersister((e) => db.insertLog(e));
  const steamPool = new SteamAccountPool(db, proxyPool, bus);

  try {
    db.saveSettings({ autoRotateProxyOnLimit: false });

    const b1 = db.upsertSteamAccount({
      login: 'rate429_bot_1',
      password: 'p',
      proxyUrl: null,
      enabled: true,
      status: 'online',
    });
    const b2 = db.upsertSteamAccount({
      login: 'rate429_bot_2',
      password: 'p',
      proxyUrl: null,
      enabled: true,
      status: 'online',
    });
    const b502 = db.upsertSteamAccount({
      login: 'proxy502_bot',
      password: 'p',
      proxyUrl: 'http://198.51.100.99:8080',
      enabled: true,
      status: 'online',
    });

    let b1Attempts = 0;
    const attach = (
      id: number,
      proxyUrl: string | null,
      handler: (cb: (err: Error | null) => void) => void,
    ) => {
      const ee = new EventEmitter();
      const client = Object.assign(ee, {
        logOn() {},
        logOff() {},
        webLogOn() {},
        setPersona() {},
      });
      const community = {
        setCookies() {},
        editProfile(_s: Record<string, unknown>, cb: (err: Error | null) => void) {
          cb(null);
        },
        profileSettings(_s: Record<string, unknown>, cb: (err: Error | null) => void) {
          handler(cb);
        },
        uploadAvatar(_i: string | Buffer, _f?: string | null, cb?: (err: Error | null) => void) {
          cb?.(null);
        },
      };
      steamPool.attachTestSession(id, { client, community, proxyUrl, isLoggedOn: true, hasWebSession: true });
    };

    // b1 hits HTTP 429 twice, succeeds on 2nd retry (3rd attempt); b2 succeeds cleanly right after
    attach(b1.id, null, (cb) => {
      b1Attempts++;
      if (b1Attempts <= 2) cb(new Error('HTTP error 429'));
      else cb(null);
    });
    attach(b2.id, null, (cb) => cb(null));
    // b502 hits tunneling socket statusCode=502
    attach(b502.id, 'http://198.51.100.99:8080', (cb) =>
      cb(new Error('tunneling socket could not be established, statusCode=502')),
    );

    const report = await steamPool.applyStealthPrivacyAll({
      perIpDelayMs: 5,
      perIpJitterMs: 0,
      retry429DelayMs: 40,
    });

    assert.equal(b1Attempts, 3);
    assert.equal(report.updated, 2);
    assert.equal(report.failed, 1);
    assert.equal(report.errors.length, 1);
    assert.equal(report.errors[0].login, 'proxy502_bot');
    assert.equal(report.errors[0].error, 'Ошибка прокси (502) — уберите или замените прокси');

    // Broken 502 proxy must be marked dead in proxyHealthMap
    const proxyHealth = proxyPool.proxyHealthMap.get('http://198.51.100.99:8080');
    assert.equal(proxyHealth?.status, 'dead');
    assert.ok((proxyHealth?.deadUntil ?? 0) > Date.now());

    // SSE log must record IP pause message after HTTP 429
    const logs = db.getRecentLogs(50);
    assert.ok(logs.some((l) => /IP на паузе .* после HTTP 429, продолжаю с rate429_bot_1/.test(l.message)));

    // Privacy job status snapshot must reflect final counts
    const jobStatus = steamPool.getPrivacyJobStatus();
    assert.equal(jobStatus.running, false);
    assert.equal(jobStatus.updated, 2);
    assert.equal(jobStatus.failed, 1);
    assert.equal(jobStatus.processed, 3);
  } finally {
    steamPool.stop();
    await proxyPool.close();
    db.close();
  }
});

test('Direct undici ajaxsetprivacy sends exact Chrome 131 + Sec-Fetch-* headers, FormData payload, and refreshes session on 403', async () => {
  const captured: Array<{
    method?: string;
    url?: string;
    headers: http.IncomingHttpHeaders;
    body: string;
  }> = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      captured.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      if (captured.length === 1) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: 1 }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();
  const steamPool = new SteamAccountPool(db, proxyPool, bus);

  try {
    const steamId64 = '76561198000012345';
    const bot = db.upsertSteamAccount({
      login: 'undici_privacy_bot',
      password: 'p',
      steamId64,
      proxyUrl: null,
      enabled: true,
      status: 'online',
    });

    let webLogOnCalls = 0;
    const ee = new EventEmitter();
    const client = Object.assign(ee, {
      steamID: { getSteamID64: () => steamId64 },
      logOn() {},
      logOff() {},
      webLogOn() {
        webLogOnCalls++;
        process.nextTick(() => {
          ee.emit('webSession', 'fresh_sess', [
            'sessionid=fresh_sess; Path=/',
            'steamLoginSecure=tok2; Path=/',
          ]);
        });
      },
      setPersona() {},
    });
    const community = {
      setCookies() {},
      editProfile(_s: Record<string, unknown>, cb: (err: Error | null) => void) {
        cb(null);
      },
      profileSettings() {
        throw new Error('Legacy community.profileSettings must NOT be called when webCookies exist');
      },
      uploadAvatar(_i: string | Buffer, _f?: string | null, cb?: (err: Error | null) => void) {
        cb?.(null);
      },
    };

    steamPool.attachTestSession(bot.id, {
      client,
      community,
      proxyUrl: null,
      isLoggedOn: true,
      hasWebSession: true,
      webCookies: ['sessionid=old_sess; Path=/', 'steamLoginSecure=tok1; Path=/'],
      webSessionId: 'old_sess',
      useLegacyCommunityPrivacy: false,
    });

    const res = await steamPool.applyStealthPrivacy(bot.id, {
      privacyBaseUrl: baseUrl,
      perIpDelayMs: 0,
      perIpJitterMs: 0,
    });

    assert.equal(res.ok, true);
    assert.equal(res.personaState, STEAM_INVISIBLE_STATE);
    assert.equal(webLogOnCalls, 1);
    assert.equal(captured.length, 2);
    assert.ok((db.getSteamAccountById(bot.id)?.privacyAppliedAt ?? 0) > 0);

    const req = captured[1];
    assert.equal(req.method, 'POST');
    assert.equal(req.url, `/profiles/${steamId64}/ajaxsetprivacy/`);
    assert.equal(req.headers['user-agent'], CHROME_USER_AGENT);
    assert.equal(req.headers['accept'], '*/*');
    assert.equal(req.headers['accept-language'], 'en-US,en;q=0.9');
    assert.equal(req.headers['accept-encoding'], 'gzip, deflate, br, zstd');
    assert.equal(req.headers['origin'], 'https://steamcommunity.com');
    assert.equal(req.headers['referer'], `https://steamcommunity.com/profiles/${steamId64}/edit/settings`);
    assert.equal(req.headers['x-requested-with'], 'XMLHttpRequest');
    assert.equal(req.headers['sec-fetch-dest'], 'empty');
    assert.equal(req.headers['sec-fetch-mode'], 'cors');
    assert.equal(req.headers['sec-fetch-site'], 'same-origin');
    assert.equal(req.headers['cookie'], 'sessionid=fresh_sess; steamLoginSecure=tok2');

    assert.match(req.headers['content-type'] ?? '', /^multipart\/form-data; boundary=/i);
    assert.ok(req.body.includes('name="sessionid"'));
    assert.ok(req.body.includes('fresh_sess'));
    assert.ok(req.body.includes('name="Privacy"'));
    assert.ok(req.body.includes(JSON.stringify(STEALTH_AJAX_PRIVACY_PAYLOAD)));
    assert.ok(req.body.includes('name="eCommentPermission"'));
    assert.ok(req.body.includes(`\r\n\r\n${STEALTH_COMMENT_PERMISSION}\r\n`));
  } finally {
    steamPool.stop();
    await proxyPool.close();
    db.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('createCommunityForProxy patches default Chrome 131 + Sec-Fetch-* headers on SteamCommunity request', async () => {
  let receivedHeaders: http.IncomingHttpHeaders | null = null;
  const server = http.createServer((req, res) => {
    receivedHeaders = req.headers;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };

  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();
  const steamPool = new SteamAccountPool(db, proxyPool, bus);

  try {
    const community = steamPool.createCommunityForProxy(null) as unknown as {
      httpRequest: (url: string, cb: (err: Error | null) => void) => void;
    };

    await new Promise<void>((resolve, reject) => {
      community.httpRequest(`http://127.0.0.1:${addr.port}/upload-check`, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });

    assert.ok(receivedHeaders);
    assert.equal(receivedHeaders!['user-agent'], STEAM_COMMUNITY_PATCHED_HEADERS['User-Agent']);
    assert.equal(receivedHeaders!['accept-encoding'], 'gzip, deflate, br, zstd');
    assert.equal(receivedHeaders!['accept-language'], 'en-US,en;q=0.9');
    assert.equal(receivedHeaders!['origin'], 'https://steamcommunity.com');
    assert.equal(receivedHeaders!['sec-fetch-dest'], 'empty');
    assert.equal(receivedHeaders!['sec-fetch-mode'], 'cors');
    assert.equal(receivedHeaders!['sec-fetch-site'], 'same-origin');
  } finally {
    steamPool.stop();
    await proxyPool.close();
    db.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ============================================================================
// 9. Strict Freshness Enforcement & Queue Clearing on Auto-Pause
// ============================================================================
test('match_stream target enqueued while fresh but aged past maxMatchAgeMinutes is dropped before sending', async () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();
  bus.setLogPersister((e) => db.insertLog(e));
  const steamClient = new SteamWebApiClient(proxyPool);
  const steamPool = new SteamAccountPool(db, proxyPool, bus);

  try {
    const settings = db.saveSettings({
      maxMatchAgeMinutes: 10,
      autoDispatchEnabled: true,
    });

    db.upsertSteamAccount({
      login: 'fresh_guard_bot',
      password: 'p',
      proxyUrl: null,
      enabled: true,
      status: 'online',
    });

    let inviteCalls = 0;
    const transport: DispatchBotTransport = {
      syncProfileFromMatchPreset: async (_id, name) => ({ ok: true, appliedName: name, avatarApplied: true }),
      sendFriendInvite: async () => {
        inviteCalls++;
        return { ok: true, erCode: 1 };
      },
      rotateAccountProxy: async () => ({ rotated: false, oldProxy: null, newProxy: null }),
    };

    const dispatcher = new DeadlockFriendDispatcher(db, steamPool, steamClient, bus, { transport });
    const baseNow = Date.now();
    const card: FeedCard = {
      ...makeSampleFeedCard('76561198315710001'),
      source: 'match_stream',
      matchEndTimeMs: baseNow - 5 * 60_000, // 5 min old -> fresh
    };

    // Enqueues cleanly when 5m old <= 10m
    const queued = dispatcher.enqueueAuto(card, settings, { nowMs: baseNow, skipPump: true });
    assert.equal(queued, true);
    assert.equal(dispatcher.getStatusSnapshot().queueLength, 1);

    // Advance 6 min -> match is now 11m old (> 10m strict, no +4m grace!)
    const futureNow = baseNow + 6 * 60_000;
    assert.equal(checkAutoDispatchFreshness(card, settings, futureNow).ok, false);

    // executeTask must reject before selecting bot / calling sendFriendInvite
    const execRes = await dispatcher.executeTask(
      {
        card,
        presetMode: 'teammate_only',
        manual: false,
        retries: 0,
        enqueuedAt: baseNow,
      },
      { nowMs: futureNow },
    );
    assert.equal(execRes.ok, false);
    assert.equal(execRes.status, 'rejected');
    assert.match(execRes.message, /Пропущен: матч устарел/);
    assert.equal(inviteCalls, 0);

    // pruneExpiredQueue must also evict the expired task from pendingQueue
    const dropped = dispatcher.pruneExpiredQueue(futureNow);
    assert.equal(dropped, 1);
    assert.equal(dispatcher.getStatusSnapshot().queueLength, 0);

    dispatcher.stop();
  } finally {
    steamPool.stop();
    await proxyPool.close();
    db.close();
  }
});

test('online_radar target older than 3 minutes is dropped before sending while fresh radar event sends', async () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();
  bus.setLogPersister((e) => db.insertLog(e));
  const steamClient = new SteamWebApiClient(proxyPool);
  const steamPool = new SteamAccountPool(db, proxyPool, bus);

  try {
    const settings = db.saveSettings({
      maxMatchAgeMinutes: 10,
      autoDispatchEnabled: true,
    });

    db.upsertSteamAccount({
      login: 'radar_guard_bot',
      password: 'p',
      proxyUrl: null,
      enabled: true,
      status: 'online',
    });

    const sentTargets: string[] = [];
    const transport: DispatchBotTransport = {
      syncProfileFromMatchPreset: async (_id, name) => ({ ok: true, appliedName: name, avatarApplied: true }),
      sendFriendInvite: async (_botId, target) => {
        sentTargets.push(target);
        return { ok: true, erCode: 1 };
      },
      rotateAccountProxy: async () => ({ rotated: false, oldProxy: null, newProxy: null }),
    };

    const dispatcher = new DeadlockFriendDispatcher(db, steamPool, steamClient, bus, { transport });
    const now = Date.now();

    const staleRadarCard: FeedCard = {
      ...makeSampleFeedCard('76561198315710101'),
      source: 'online_radar',
      radarEvent: 'exited_deadlock',
      triggeredAtMs: now - 4 * 60_000, // 4 min old > 3 min max
      createdAt: now - 4 * 60_000,
    };

    assert.equal(dispatcher.enqueueAuto(staleRadarCard, settings, { nowMs: now, skipPump: true }), false);
    const staleExec = await dispatcher.executeTask(
      {
        card: staleRadarCard,
        presetMode: 'teammate_only',
        manual: false,
        retries: 0,
        enqueuedAt: now - 4 * 60_000,
      },
      { nowMs: now },
    );
    assert.equal(staleExec.ok, false);
    assert.equal(staleExec.status, 'rejected');
    assert.match(staleExec.message, /событие радара устарело/);
    assert.equal(sentTargets.length, 0);

    // Fresh online_radar event (1 min old <= 3 min) is accepted and sent
    const freshRadarCard: FeedCard = {
      ...makeSampleFeedCard('76561198315710102'),
      source: 'online_radar',
      radarEvent: 'exited_deadlock',
      triggeredAtMs: now - 60_000,
      createdAt: now - 60_000,
    };
    const freshExec = await dispatcher.executeTask(
      {
        card: freshRadarCard,
        presetMode: 'teammate_only',
        manual: false,
        retries: 0,
        enqueuedAt: now - 60_000,
      },
      { nowMs: now },
    );
    assert.equal(freshExec.ok, true);
    assert.deepEqual(sentTargets, ['76561198315710102']);

    dispatcher.stop();
  } finally {
    steamPool.stop();
    await proxyPool.close();
    db.close();
  }
});

test('pausedByNoAccounts clears pendingQueue & streamQueue, and old radar_pool backfill does not trigger auto-dispatch', async () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();
  bus.setLogPersister((e) => db.insertLog(e));
  const steamClient = new SteamWebApiClient(proxyPool);
  const valuation = new ValuationEngine(db, proxyPool, bus);
  const producer = new DeadlockProducer(db, steamClient, valuation, proxyPool, bus);
  const radar = new DeadlockRadar(db, producer, steamClient, valuation, bus);
  const steamPool = new SteamAccountPool(db, proxyPool, bus);

  let inviteCalls = 0;
  const transport: DispatchBotTransport = {
    syncProfileFromMatchPreset: async (_id, name) => ({ ok: true, appliedName: name, avatarApplied: true }),
    sendFriendInvite: async () => {
      inviteCalls++;
      return { ok: true, erCode: 1 };
    },
    rotateAccountProxy: async () => ({ rotated: false, oldProxy: null, newProxy: null }),
  };

  const dispatcher = new DeadlockFriendDispatcher(db, steamPool, steamClient, bus, {
    radar,
    transport,
  });

  try {
    const settings = db.saveSettings({
      matchStreamEnabled: true,
      onlineRadarEnabled: true,
      pauseSearchWhenNoAccounts: true,
      autoDispatchEnabled: true,
      maxMatchAgeMinutes: 10,
      thresholds: { ...DEFAULT_SETTINGS.thresholds, mode: 'TOTAL_USD', minTotalUsd: 50 },
    });

    const bot = db.upsertSteamAccount({
      login: 'pause_queue_bot',
      password: 'p',
      proxyUrl: null,
      enabled: true,
      status: 'online',
    });

    let freshPollTriggered = 0;
    const pauseController = new SearchPauseController(db, steamPool, bus, {
      onPause: () => {
        dispatcher.clearPendingQueue('pause');
        radar.clearStreamQueue('pause');
      },
      onResume: () => {
        freshPollTriggered++;
      },
    });
    radar.setPauseChecker(() => pauseController.evaluate({ triggerResume: false }));

    const now = Date.now();
    // 1) Enqueue fresh task in dispatcher pendingQueue AND a task in radar streamQueue (while bot is online)
    assert.equal(
      dispatcher.enqueueAuto(
        {
          ...makeSampleFeedCard('76561198315710201'),
          source: 'match_stream',
          matchEndTimeMs: now - 2 * 60_000,
        },
        settings,
        { nowMs: now, skipPump: true },
      ),
      true,
    );
    assert.equal(dispatcher.getStatusSnapshot().queueLength, 1);

    // Stub pumpWorkers briefly so the stream task stays queued until pause transition fires
    const origPump = radar.pumpWorkers.bind(radar);
    radar.pumpWorkers = async () => {};
    radar.enqueueStreamTasks([
      {
        accountId: 777001,
        steamId64: accountIdToSteamId64(777001),
        summary: {
          steamid: accountIdToSteamId64(777001),
          personaname: 'QueuedWhileFresh',
          avatarfull: '',
          profileurl: '',
          communityvisibilitystate: 3,
          personastate: 1,
          gameid: '1422450',
          loccountrycode: 'DE',
        },
        matchId: 888001,
        matchMode: 'Ranked',
        matchEndTimeMs: now - 60_000,
        matchDurationS: 1500,
        rankBadge: 80,
        rankTier: 8,
        region: 'Europe',
        heroId: 1,
        kills: 5,
        deaths: 2,
        assists: 4,
        team: 0,
        winningTeam: 0,
        roster: [],
        enqueuedAt: now,
      },
    ]);
    radar.pumpWorkers = origPump;
    assert.equal(radar.getStreamQueueDepth(), 1);

    // Put bot into hold -> triggers pausedByNoAccounts = true -> clears pendingQueue & streamQueue
    db.updateSteamAccount(bot.id, {
      hold: {
        peerSteamId64: '76561198315710999',
        targetSteamId64: '76561198315710999',
        peerName: 'Busy',
        state: 'pending',
        status: 'pending',
        createdAt: now,
        expiresAt: now + 30 * 60_000,
      },
    });

    assert.equal(pauseController.evaluate(), true);
    assert.equal(dispatcher.getStatusSnapshot().queueLength, 0);
    assert.equal(radar.getStreamQueueDepth(), 0);

    // Release hold -> auto-resume fires onResume (fresh poll trigger) without sending stale tasks
    steamPool.releaseAccountHold(bot.id);
    assert.equal(pauseController.evaluate(), false);
    assert.equal(freshPollTriggered, 1);
    assert.equal(inviteCalls, 0);

    // 2) Background radar_pool backfill of an old profile (90m old match) saves card to DB/feed
    //    but MUST NOT trigger auto-dispatch!
    const oldAccountId = 555001;
    const oldSteamId = accountIdToSteamId64(oldAccountId);
    db.upsertRadarPlayer({
      accountId: oldAccountId,
      steamId64: oldSteamId,
      personaName: 'OldBackfillPlayer',
      avatarFull: '',
      rankTier: 7,
      lastMode: 'Unranked',
      region: 'Europe',
      visibilityState: 3,
      valuationStatus: 'unchecked',
      inventoryCheckedAt: null,
    });

    producer.fetchPlayerMatchHistory = (async () => [
      {
        accountId: oldAccountId,
        matchId: 999111,
        heroId: 2,
        startTimeSec: Math.floor((Date.now() - 120 * 60_000) / 1000),
        durationS: 30 * 60, // ended 90 minutes ago!
        mode: 'Unranked',
        team: 0,
        kills: 10,
        deaths: 5,
        assists: 7,
        badge: 72,
        rankTier: 7,
        outcome: 1,
      },
    ]) as typeof producer.fetchPlayerMatchHistory;

    valuation.evaluateProfile = (async (sid: string) => ({
      steamId64: sid,
      cs2Usd: 400,
      dotaUsd: 0,
      rustUsd: 0,
      totalUsd: 400,
      status: 'ok',
      provider: 'lolz',
      checkedAt: Date.now(),
    })) as typeof valuation.evaluateProfile;

    const evaluated = await radar.runValuationWorkerBatch(1);
    assert.equal(evaluated, 1);

    // Old radar_backfill MUST be saved in radar_pool, NOT inserted into feed_entries, and NOT trigger auto-dispatch!
    const poolAfter = db.getRadarPlayerBySteamId64(oldSteamId);
    assert.equal(poolAfter?.passedThreshold, true);
    assert.equal(db.getLatestFeedCardForSteamId(oldSteamId), null);
    assert.equal(inviteCalls, 0);
    assert.equal(dispatcher.getStatusSnapshot().queueLength, 0);
  } finally {
    dispatcher.stop();
    producer.stop();
    radar.stop();
    steamPool.stop();
    await proxyPool.close();
    db.close();
  }
});

// ============================================================================
// 10. Hard Cancel AbortController, Simplified Settings, Inventory Privacy & Chat Dossier
// ============================================================================
test('Hard cancelActiveSearch aborts valuation immediately via AbortSignal and blocks enqueue', async () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();
  const steamClient = new SteamWebApiClient(proxyPool);
  let customCalls = 0;
  const valuation = new ValuationEngine(db, proxyPool, bus, {
    singleGameEvaluator: async () => {
      customCalls++;
      return { usd: 100, status: 'ok', provider: 'lolz' };
    },
  });
  const producer = new DeadlockProducer(db, steamClient, valuation, proxyPool, bus);
  const radar = new DeadlockRadar(db, producer, steamClient, valuation, bus);

  try {
    const settings = db.saveSettings({ matchStreamEnabled: true });
    const ac = new AbortController();
    ac.abort();

    // Aborted signal must immediately short-circuit evaluateProfile without hitting network or cache
    const abortedVal = await valuation.evaluateProfile('76561198315720001', settings, {
      signal: ac.signal,
    });
    assert.equal(abortedVal.status, 'error');
    assert.equal(abortedVal.error, 'Cancelled');
    assert.equal(customCalls, 0);

    // Turning search OFF via cancelActiveSearch sets cancelled flag and blocks new enqueueStreamTasks
    radar.applySettings(settings);
    radar.cancelActiveSearch('stop test');
    assert.equal(radar.isSearchCancelled(), true);
    const added = radar.enqueueStreamTasks([
      {
        accountId: 90001,
        steamId64: accountIdToSteamId64(90001),
        summary: {
          steamid: accountIdToSteamId64(90001),
          personaname: 'BlockedAfterStop',
          avatarfull: '',
          profileurl: '',
          communityvisibilitystate: 3,
          personastate: 1,
          gameid: '1422450',
          loccountrycode: 'DE',
        },
        matchId: 900001,
        matchMode: 'Ranked',
        matchEndTimeMs: Date.now() - 30_000,
        matchDurationS: 1200,
        rankBadge: 80,
        rankTier: 8,
        region: 'Europe',
        heroId: 1,
        kills: 4,
        deaths: 2,
        assists: 3,
        team: 0,
        winningTeam: 0,
        roster: [],
        enqueuedAt: Date.now(),
      },
    ]);
    assert.equal(added, 0);
    assert.equal(radar.getStreamQueueDepth(), 0);
  } finally {
    producer.stop();
    radar.stop();
    await proxyPool.close();
    db.close();
  }
});

test('Simplified backend settings always enforce includeUnknownRegion and disable active/enrich by default', () => {
  const db = new AppDatabase(':memory:');
  try {
    const prevActive = process.env.ENABLE_ACTIVE_MATCHES_POLLING;
    const prevEnrich = process.env.RADAR_ENRICH_ENABLED;
    delete process.env.ENABLE_ACTIVE_MATCHES_POLLING;
    delete process.env.RADAR_ENRICH_ENABLED;

    try {
      const saved = db.saveSettings({
        includeUnknownRegion: false,
        activeMatchesPollingEnabled: true,
        radarEnrichEnabled: true,
        includeUnrankedBadge: true,
      });
      assert.equal(saved.includeUnknownRegion, true);
      assert.equal(saved.activeMatchesPollingEnabled, false);
      assert.equal(saved.radarEnrichEnabled, false);
      assert.equal(saved.includeUnrankedBadge, true);

      const loaded = db.getSettings();
      assert.equal(loaded.includeUnknownRegion, true);
      assert.equal(loaded.activeMatchesPollingEnabled, false);
      assert.equal(loaded.radarEnrichEnabled, false);
    } finally {
      if (prevActive !== undefined) process.env.ENABLE_ACTIVE_MATCHES_POLLING = prevActive;
      if (prevEnrich !== undefined) process.env.RADAR_ENRICH_ENABLED = prevEnrich;
    }
  } finally {
    db.close();
  }
});

test('enforceAccountInventoryPrivacy retries transient errors, sets hidden/error status, and sync picks up non-hidden accounts', async () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();
  const steamPool = new SteamAccountPool(db, proxyPool, bus);

  try {
    const botOk = db.upsertSteamAccount({
      login: 'priv_retry_ok',
      password: 'p',
      proxyUrl: null,
      enabled: true,
      status: 'online',
    });
    const botErr = db.upsertSteamAccount({
      login: 'priv_perm_err',
      password: 'p',
      proxyUrl: null,
      enabled: true,
      status: 'online',
    });

    assert.equal(db.getSteamAccountById(botOk.id)?.inventoryPrivacyStatus, 'unknown');

    // Transient ETIMEDOUT -> succeeds on attempt 2 -> status = hidden
    let okAttempts = 0;
    const okRes = await steamPool.enforceAccountInventoryPrivacy(botOk.id, {
      maxRetries: 3,
      retryDelayMs: 5,
      testOverrides: {
        client: { setPersona() {} },
        community: {
          profileSettings(_s, cb) {
            okAttempts++;
            if (okAttempts === 1) cb(new Error('ETIMEDOUT'));
            else cb(null);
          },
        },
        perIpDelayMs: 0,
        perIpJitterMs: 0,
      },
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.attempts, 2);
    assert.equal(db.getSteamAccountById(botOk.id)?.inventoryPrivacyStatus, 'hidden');
    assert.equal(db.getSteamAccountById(botOk.id)?.inventoryPrivacyError, null);

    // Permanent failure -> status = error with error message
    const errRes = await steamPool.enforceAccountInventoryPrivacy(botErr.id, {
      maxRetries: 2,
      retryDelayMs: 5,
      testOverrides: {
        client: { setPersona() {} },
        community: {
          profileSettings(_s, cb) {
            cb(new Error('Malformed response'));
          },
        },
        perIpDelayMs: 0,
        perIpJitterMs: 0,
      },
    });
    assert.equal(errRes.ok, false);
    assert.equal(db.getSteamAccountById(botErr.id)?.inventoryPrivacyStatus, 'error');
    assert.equal(db.getSteamAccountById(botErr.id)?.inventoryPrivacyError, 'Malformed response');

    // Sync batch (force: false) skips already-hidden botOk and retries errored botErr!
    const attach = (id: number) => {
      const ee = new EventEmitter();
      steamPool.attachTestSession(id, {
        client: Object.assign(ee, { logOn() {}, logOff() {}, webLogOn() {}, setPersona() {} }),
        community: {
          setCookies() {},
          editProfile(_s, cb) { cb(null); },
          profileSettings(_s, cb) { cb(null); },
          uploadAvatar(_i, _f, cb) { cb?.(null); },
        },
        proxyUrl: null,
        isLoggedOn: true,
        hasWebSession: true,
      });
    };
    attach(botOk.id);
    attach(botErr.id);

    const syncReport = await steamPool.applyStealthPrivacyAll({ perIpDelayMs: 0, perIpJitterMs: 0 });
    assert.equal(syncReport.alreadyDone, 1); // botOk skipped
    assert.equal(syncReport.updated, 1); // botErr repaired
    assert.equal(db.getSteamAccountById(botErr.id)?.inventoryPrivacyStatus, 'hidden');
  } finally {
    steamPool.stop();
    await proxyPool.close();
    db.close();
  }
});

test('Chat dossier actions: refreshChatDossier updates status history, addOrRemoveChatFriend, and toggleChatTracked', async () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();
  const steamClient = new SteamWebApiClient(proxyPool);
  const valuation = new ValuationEngine(db, proxyPool, bus);
  const producer = new DeadlockProducer(db, steamClient, valuation, proxyPool, bus);
  const steamPool = new SteamAccountPool(db, proxyPool, bus);

  try {
    db.saveSettings({ steamApiKey: 'test_steam_key' });
    const bot = db.upsertSteamAccount({
      login: 'dossier_bot',
      password: 'p',
      proxyUrl: null,
      enabled: true,
      status: 'online',
    });

    let removedTarget = '';
    const ee = new EventEmitter();
    steamPool.attachTestSession(bot.id, {
      client: Object.assign(ee, {
        logOn() {},
        logOff() {},
        webLogOn() {},
        setPersona() {},
        addFriend(_sid: string, cb?: (err: Error | null) => void) {
          cb?.(null);
        },
        removeFriend(sid: string) {
          removedTarget = sid;
        },
      }),
      community: {
        setCookies() {},
        editProfile(_s, cb) { cb(null); },
        profileSettings(_s, cb) { cb(null); },
        uploadAvatar(_i, _f, cb) { cb?.(null); },
      },
      proxyUrl: null,
      isLoggedOn: true,
      hasWebSession: true,
    });

    const peerSid = accountIdToSteamId64(444001);
    const chat = db.upsertSteamChat({
      botId: bot.id,
      peerSteamId64: peerSid,
      peerName: 'DossierPeer',
      matchContext: {
        accountId: 444001,
        steamId64: peerSid,
        matchId: 777666,
        matchMode: 'Ranked',
        friendRelation: 'friend',
        roster: [],
      },
    });

    steamClient.getPlayerSummaries = (async (ids: string[]) => {
      const m = new Map();
      for (const sid of ids) {
        m.set(sid, {
          steamid: sid,
          personaname: 'DossierPeerUpdated',
          avatarfull: 'https://avatars.example/u.jpg',
          profileurl: `https://steamcommunity.com/profiles/${sid}/`,
          communityvisibilitystate: 3,
          personastate: 1,
          gameid: '1422450',
          loccountrycode: 'DE',
        });
      }
      return m;
    }) as typeof steamClient.getPlayerSummaries;

    producer.fetchSingleMatchMetadata = (async () => ({
      matchId: 777666,
      startTimeSec: Math.floor(Date.now() / 1000) - 1800,
      durationS: 1600,
      endTimeMs: Date.now() - 200_000,
      mode: 'Ranked' as const,
      rawMatchMode: 4,
      rawGameMode: 1,
      badge: 80,
      rankTier: 8,
      region: 'Europe' as const,
      winningTeam: 0 as const,
      players: [
        {
          accountId: 444001,
          team: 0 as const,
          heroId: 1,
          kills: 10,
          deaths: 2,
          assists: 5,
          party: 0,
          hasDetailedStats: true,
        },
        {
          accountId: 444002,
          team: 1 as const,
          heroId: 2,
          kills: 4,
          deaths: 7,
          assists: 3,
          party: 0,
          hasDetailedStats: true,
        },
      ],
      needsEnrichment: false,
    })) as typeof producer.fetchSingleMatchMetadata;

    const refreshed = await steamPool.refreshChatDossier(chat.id, steamClient, producer);
    assert.equal(refreshed.chat.peerName, 'DossierPeerUpdated');
    assert.equal(refreshed.chat.matchContext?.statusHistory?.[0]?.label, 'В Deadlock');
    assert.equal(refreshed.chat.matchContext?.roster?.length, 2);

    const trackedRes = steamPool.toggleChatTracked(chat.id, true);
    assert.equal(trackedRes.tracked, true);
    assert.equal(db.getRadarPlayerBySteamId64(peerSid)?.passedThreshold, true);

    const removedChat = await steamPool.addOrRemoveChatFriend(chat.id, 'remove');
    assert.equal(removedTarget, peerSid);
    assert.equal(removedChat.matchContext?.friendRelation, 'removed');

    const addedChat = await steamPool.addOrRemoveChatFriend(chat.id, 'add');
    assert.equal(addedChat.matchContext?.friendRelation, 'pending');
  } finally {
    producer.stop();
    steamPool.stop();
    await proxyPool.close();
    db.close();
  }
});

// ============================================================================
// 11. 6-Bug Fixes Verification Tests
// ============================================================================
test('inferMatchRegionFromSummaries uses majority loccountrycode and formatRegionAndCountry formats cleanly', () => {
  const players = [
    { accountId: 1001 },
    { accountId: 1002 },
    { accountId: 1003 },
    { accountId: 1004 },
  ];
  const summaries = new Map<string, any>([
    [accountIdToSteamId64(1001), { loccountrycode: 'DE' }],
    [accountIdToSteamId64(1002), { loccountrycode: 'PL' }],
    [accountIdToSteamId64(1003), { loccountrycode: 'FR' }],
    [accountIdToSteamId64(1004), { loccountrycode: 'US' }],
  ]);

  assert.equal(inferMatchRegionFromSummaries(players, summaries), 'Europe');
  assert.equal(formatRegionAndCountry('Europe', 'RU'), 'Europe · RU');
  assert.equal(formatRegionAndCountry('Europe', null), 'Europe');
  assert.equal(formatRegionAndCountry('Unknown', 'RU'), 'CIS · RU');
  assert.equal(formatRegionAndCountry('Unknown', 'HK'), 'Asia · HK');
  assert.equal(formatRegionAndCountry(null, null), '—');
});

test('Old radar_backfill stays out of feed_entries and getFeedCards sorts freshest-first', async () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();
  const steamClient = new SteamWebApiClient(proxyPool);
  const valuation = new ValuationEngine(db, proxyPool, bus);
  const producer = new DeadlockProducer(db, steamClient, valuation, proxyPool, bus);
  const radar = new DeadlockRadar(db, producer, steamClient, valuation, bus);

  const emitted: unknown[] = [];
  const origBroadcast = bus.broadcast.bind(bus);
  bus.broadcast = ((type: any, payload: any) => {
    if (type === 'feed_card') emitted.push(payload);
    origBroadcast(type, payload);
  }) as typeof bus.broadcast;

  try {
    db.saveSettings({ maxMatchAgeMinutes: 10 });
    const now = Date.now();
    const oldAcc = 771001;
    const oldSid = accountIdToSteamId64(oldAcc);
    db.upsertRadarPlayer({
      accountId: oldAcc,
      steamId64: oldSid,
      personaName: 'StaleBackfill',
      avatarFull: '',
      rankTier: 6,
      lastMode: 'Unranked',
      region: 'Europe',
      visibilityState: 3,
      valuationStatus: 'unchecked',
      inventoryCheckedAt: null,
    });

    producer.fetchPlayerMatchHistory = (async () => [
      {
        accountId: oldAcc,
        matchId: 551100,
        heroId: 1,
        startTimeSec: Math.floor((now - 180 * 60_000) / 1000),
        durationS: 30 * 60,
        mode: 'Unranked',
        team: 0,
        kills: 5,
        deaths: 3,
        assists: 2,
        badge: 60,
        rankTier: 6,
        outcome: 1,
      },
    ]) as typeof producer.fetchPlayerMatchHistory;

    valuation.evaluateProfile = (async (sid: string) => ({
      steamId64: sid,
      cs2Usd: 250,
      dotaUsd: 0,
      rustUsd: 0,
      totalUsd: 250,
      status: 'ok',
      provider: 'lolz',
      checkedAt: now,
    })) as typeof valuation.evaluateProfile;

    await radar.runValuationWorkerBatch(1);
    assert.equal(db.getRadarPlayerBySteamId64(oldSid)?.passedThreshold, true);
    assert.equal(db.getFeedTotalCount(), 0);
    assert.equal(emitted.length, 0);

    // Insert older-event card AFTER newer-event card; getFeedCards MUST return newer-event first
    const baseCard = {
      accountId: 10,
      steamId64: accountIdToSteamId64(10),
      personaName: 'OlderMatch',
      avatarFull: '',
      profileUrl: '',
      personaState: 1,
      gameId: null,
      locCountryCode: 'RU',
      source: 'match_stream' as const,
      matchId: 1,
      matchMode: 'Ranked' as const,
      matchEndTimeMs: now - 30 * 60_000,
      eventTimeMs: now - 30 * 60_000,
      matchDurationS: 1200,
      rankBadge: 50,
      rankTier: 5,
      rankName: 'Mystic',
      rankColor: '#dda326',
      region: 'CIS' as const,
      heroId: 1,
      heroName: 'Hero',
      kills: 1,
      deaths: 1,
      assists: 1,
      team: 0 as const,
      winningTeam: 0 as const,
      cs2Usd: 100,
      dotaUsd: 0,
      rustUsd: 0,
      totalUsd: 100,
      valuationProvider: 'lolz',
      roster: [],
      note: '',
      createdAt: now,
    };
    db.insertFeedCard({
      ...baseCard,
      accountId: 11,
      steamId64: accountIdToSteamId64(11),
      personaName: 'FreshMatch',
      matchId: 2,
      matchEndTimeMs: now - 2 * 60_000,
      eventTimeMs: now - 2 * 60_000,
      createdAt: now - 10_000,
    });
    db.insertFeedCard(baseCard);

    const cards = db.getFeedCards(10, 0);
    assert.equal(cards.length, 2);
    assert.equal(db.getFeedTotalCount(), 2);
    assert.equal(cards[0].personaName, 'FreshMatch');
    assert.equal(cards[1].personaName, 'OlderMatch');
  } finally {
    producer.stop();
    radar.stop();
    await proxyPool.close();
    db.close();
  }
});

test('Account with avatarCooldownUntil > now is excluded from free pool when ignoreAvatarCooldown=false', async () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();
  const steamPool = new SteamAccountPool(db, proxyPool, bus);

  try {
    db.saveSettings({
      pauseSearchWhenNoAccounts: true,
      ignoreAvatarCooldown: false,
      steamFriendMaxPer24h: 6,
    });
    const acc = db.upsertSteamAccount({
      login: 'avatar_cd_bot',
      password: 'pw',
      enabled: true,
      status: 'online',
    });
    assert.ok(acc.id > 0);
    db.updateSteamAccount(acc.id, {
      avatarCooldownUntil: Date.now() + 15 * 60_000,
    });

    assert.equal(steamPool.hasAvailableAccounts(), false);
    const summaryBlocked = steamPool.getPoolSummary();
    assert.equal(summaryBlocked.free, 0);
    assert.equal(summaryBlocked.inCooldown, 1);

    // Enabling ignoreAvatarCooldown makes the bot available again
    db.saveSettings({ ignoreAvatarCooldown: true });
    assert.equal(steamPool.hasAvailableAccounts(), true);
    const summaryAllowed = steamPool.getPoolSummary();
    assert.equal(summaryAllowed.free, 1);
    assert.equal(summaryAllowed.inCooldown, 0);
  } finally {
    steamPool.stop();
    await proxyPool.close();
    db.close();
  }
});

test('Reconnect watchdog tears down stuck connecting bot, applies backoff, and errors after 5 attempts', async () => {
  const db = new AppDatabase(':memory:');
  const proxyPool = new HttpProxyPool('');
  const bus = new RealtimeEventBus();
  const steamPool = new SteamAccountPool(db, proxyPool, bus);

  try {
    const bot = db.upsertSteamAccount({
      login: 'stuck_bot',
      password: 'pw',
      enabled: true,
      status: 'connecting',
    });

    const t0 = 1_700_000_000_000;
    const rcMap = (steamPool as unknown as {
      reconnectStates: Map<
        number,
        { reconnectingSince: number | null; attempts: number; nextRetryAt: number; lastConnectionError: string | null }
      >;
    }).reconnectStates;
    rcMap.set(bot.id, {
      reconnectingSince: t0,
      attempts: 0,
      nextRetryAt: 0,
      lastConnectionError: null,
    });

    let reconnectCalls = 0;
    const fakeConnector = async () => {
      reconnectCalls++;
    };

    // Walk through attempts 1..4 (backoff 15s -> 30s -> 60s -> 180s)
    let now = t0;
    for (let i = 0; i < MAX_RECONNECT_ATTEMPTS - 1; i++) {
      now += RECONNECT_STUCK_MS + 1000;
      const tick = await steamPool.runReconnectWatchdogTick(now, { connector: fakeConnector });
      assert.equal(tick.scheduled, 1);
      assert.equal(tick.failedToError, 0);
      assert.equal(db.getSteamAccountById(bot.id)?.status, 'connecting');

      const delay = RECONNECT_BACKOFF_MS[Math.min(i, RECONNECT_BACKOFF_MS.length - 1)];
      now += delay + 50;
      const retryTick = await steamPool.runReconnectWatchdogTick(now, { connector: fakeConnector });
      assert.equal(retryTick.retried, 1);
    }

    assert.equal(reconnectCalls, MAX_RECONNECT_ATTEMPTS - 1);

    // 5th stuck timeout transitions permanently to 'error' with diagnostic text
    now += RECONNECT_STUCK_MS + 1000;
    const finalTick = await steamPool.runReconnectWatchdogTick(now, { connector: fakeConnector });
    assert.equal(finalTick.failedToError, 1);
    const failed = db.getSteamAccountById(bot.id)!;
    assert.equal(failed.status, 'error');
    assert.ok(failed.stats.lastError && failed.stats.lastError.length > 0);
  } finally {
    steamPool.stop();
    await proxyPool.close();
    db.close();
  }
});
