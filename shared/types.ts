export const DEADLOCK_APP_ID = '1422450';
export const STEAM_ID64_BASE = 76561197960265728n;

export const VALUATION_APP_IDS = {
  cs2: 730,
  dota: 570,
  rust: 252490,
} as const;

export type AllowedMatchMode = 'Unranked' | 'Ranked' | 'StreetBrawl';

export type RegionKey = 'Europe' | 'CIS' | 'NA' | 'SA' | 'Asia' | 'Oceania';

export const ALL_REGIONS: RegionKey[] = ['Europe', 'CIS', 'NA', 'SA', 'Asia', 'Oceania'];

export const ALL_MODES: AllowedMatchMode[] = ['Unranked', 'Ranked', 'StreetBrawl'];

export type ThresholdMode = 'BY_GAME_OR' | 'TOTAL_USD';

export type FeedSource = 'match_stream' | 'online_radar';

export type OnlineRadarEventType = 'exited_deadlock' | 'entered_deadlock';

export type ThemeMode = 'dark' | 'light';

export type ProfilePresetMode = 'teammate_only' | 'smart_outcome' | 'top_enemy';

export interface RankTierInfo {
  tier: number;
  name: string;
  color: string;
  image?: string;
}

export const DEFAULT_RANKS: RankTierInfo[] = [
  { tier: 0, name: 'Obscurus', color: '#64748b' },
  { tier: 1, name: 'Initiate', color: '#9c6644' },
  { tier: 2, name: 'Seeker', color: '#b53d74' },
  { tier: 3, name: 'Acolyte', color: '#6b7fd7' },
  { tier: 4, name: 'Sentinel', color: '#719c47' },
  { tier: 5, name: 'Mystic', color: '#dda326' },
  { tier: 6, name: 'Ritualist', color: '#ee4f57' },
  { tier: 7, name: 'Emissary', color: '#b47feb' },
  { tier: 8, name: 'Oracle', color: '#c46d4e' },
  { tier: 9, name: 'Phantom', color: '#9ca3af' },
  { tier: 10, name: 'Ascendant', color: '#d4a853' },
  { tier: 11, name: 'Eternus', color: '#5ce9a9' },
];

export interface HeroAsset {
  id: number;
  name: string;
  className?: string;
  icon?: string;
}

export interface ThresholdConfig {
  mode: ThresholdMode;
  minTotalUsd: number;
  cs2Enabled: boolean;
  cs2MinUsd: number;
  dotaEnabled: boolean;
  dotaMinUsd: number;
  rustEnabled: boolean;
  rustMinUsd: number;
}

export interface AppSettings {
  steamApiKey: string;
  lolzApiTokens: string; // newline separated
  httpProxies: string; // newline separated
  matchStreamEnabled: boolean;
  activeMatchesPollingEnabled: boolean;
  onlineRadarEnabled: boolean;
  radarEnrichEnabled: boolean;
  pollIntervalSec: number; // 5-8s
  onlineRadarIntervalSec: number; // 45-60s
  maxMatchAgeMinutes: number; // 3-60, default 10
  modes: Record<AllowedMatchMode, boolean>;
  minRankTier: number; // 1 (Initiate) .. 11 (Eternus)
  maxRankTier: number; // 1 .. 11
  includeUnrankedBadge: boolean; // allow badge=0 when Unranked/StreetBrawl has no average_badge
  regions: Record<RegionKey, boolean>;
  includeUnknownRegion: boolean;
  thresholds: ThresholdConfig;
  valuedCacheHours: number; // 3-6h
  emptyPrivateCacheHours: number; // 18h
  theme: ThemeMode;
  // Proxy auto-rotation & Steam pool defaults
  autoRotateProxyOnLimit: boolean;
  steamFriendMaxPer24h: number;
  steamFriendMinIntervalMin: number;
  steamFriendHoldMinutes: number;
  ignoreAvatarCooldown: boolean;
  // Friend Dispatcher controls
  autoDispatchEnabled: boolean;
  profilePresetMode: ProfilePresetMode;
  dispatchMaxConcurrency: number; // 1..3, default 2
  pauseSearchWhenNoAccounts: boolean;
}

export const DEFAULT_SETTINGS: AppSettings = {
  steamApiKey: '',
  lolzApiTokens: '',
  httpProxies: '',
  matchStreamEnabled: false,
  activeMatchesPollingEnabled: false,
  onlineRadarEnabled: false,
  radarEnrichEnabled: false,
  pollIntervalSec: 6,
  onlineRadarIntervalSec: 50,
  maxMatchAgeMinutes: 10,
  modes: {
    Unranked: true,
    Ranked: true,
    StreetBrawl: true,
  },
  minRankTier: 1,
  maxRankTier: 11,
  includeUnrankedBadge: true,
  regions: {
    Europe: true,
    CIS: true,
    NA: true,
    SA: true,
    Asia: true,
    Oceania: true,
  },
  includeUnknownRegion: true,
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
  valuedCacheHours: 4,
  emptyPrivateCacheHours: 18,
  theme: 'dark',
  autoRotateProxyOnLimit: true,
  steamFriendMaxPer24h: 6,
  steamFriendMinIntervalMin: 2,
  steamFriendHoldMinutes: 45,
  ignoreAvatarCooldown: false,
  autoDispatchEnabled: false,
  profilePresetMode: 'teammate_only',
  dispatchMaxConcurrency: 2,
  pauseSearchWhenNoAccounts: true,
};

export interface RosterPlayer {
  accountId: number;
  steamId64: string;
  personaName?: string;
  avatar?: string;
  team: 0 | 1;
  heroId: number;
  heroName: string;
  heroIcon?: string;
  kills: number;
  deaths: number;
  assists: number;
  party?: number | null;
  netWorth?: number;
}

export interface InventoryValuation {
  steamId64: string;
  cs2Usd: number;
  dotaUsd: number;
  rustUsd: number;
  totalUsd: number;
  status: 'ok' | 'private' | 'empty' | 'error';
  provider: 'lolz' | 'steam_proxy' | 'cache' | 'none';
  checkedAt: number;
  error?: string;
}

export interface FeedCard {
  id: number;
  accountId: number;
  steamId64: string;
  personaName: string;
  avatarFull: string;
  profileUrl: string;
  personaState: number;
  gameId: string | null;
  locCountryCode: string | null;
  source: FeedSource;
  radarEvent?: OnlineRadarEventType | null;
  triggeredAtMs?: number | null;
  eventTimeMs?: number;
  dispatchSource?: 'match_stream' | 'online_radar' | 'radar_backfill';
  matchId: number;
  matchMode: AllowedMatchMode;
  matchEndTimeMs: number;
  matchDurationS: number;
  rankBadge: number;
  rankTier: number;
  rankName: string;
  rankColor: string;
  rankImage?: string;
  region: RegionKey | 'Unknown';
  heroId: number;
  heroName: string;
  heroIcon?: string;
  kills: number;
  deaths: number;
  assists: number;
  team: 0 | 1;
  winningTeam: 0 | 1 | null;
  cs2Usd: number;
  dotaUsd: number;
  rustUsd: number;
  totalUsd: number;
  valuationProvider: string;
  roster: RosterPlayer[];
  note: string;
  createdAt: number;
}

export interface RadarPoolRow {
  accountId: number;
  steamId64: string;
  personaName: string;
  avatarFull: string;
  rankTier: number;
  lastMode: string;
  region: string;
  totalUsd: number;
  cs2Usd: number;
  dotaUsd: number;
  rustUsd: number;
  lastMatchId: number | null;
  lastTeammatesJson: string;
  lastGameId: string | null;
  personaState: number;
  locCountryCode: string | null;
  visibilityState?: number;
  nextEvalAt?: number;
  passedThreshold: boolean;
  valuationStatus: string;
  inventoryCheckedAt: number | null;
  lastTriggerAt: number | null;
  source: string;
  updatedAt: number;
}

export interface RadarPoolStats {
  total: number;
  evaluated: number;
  unchecked: number;
  passedThreshold: number;
  privateOrEmpty: number;
  inDeadlockNow: number;
  onlineNow: number;
  triggeredLast24h: number;
}

export interface CheckLogEntry {
  id: number;
  timestamp: number;
  level: 'info' | 'success' | 'warn' | 'error';
  category:
    | 'stream'
    | 'radar'
    | 'valuation'
    | 'steam'
    | 'proxy'
    | 'system'
    | 'accounts'
    | 'chat'
    | 'dispatch';
  message: string;
  meta?: Record<string, unknown>;
}

export interface FunnelMetrics {
  matchesSeen: number;
  playersChecked: number;
  playersPassed: number;
  freshPassed?: number;
  backfillPassed?: number;
  invitesSent?: number;
  friendsAccepted?: number;
  chatsReplied?: number;
  cancelledByTimeout?: number;
}

export interface SteamAccountAnalyticsRow {
  id: number;
  login: string;
  displayName: string;
  status: SteamAccountStatus;
  enabled: boolean;
  sent24h: number;
  maxPer24h: number;
  sentTotal: number;
  acceptedCount: number;
  acceptRate: number;
  activeChats: number;
  timeouts: number;
  errors: number;
}

export interface AnalyticsSnapshot {
  last24h: FunnelMetrics;
  allTime: FunnelMetrics;
  invitesSent: number;
  friendsAccepted: number;
  chatsReplied: number;
  cancelledByTimeout: number;
  byMode24h: Record<AllowedMatchMode, FunnelMetrics>;
  byModeAllTime: Record<AllowedMatchMode, FunnelMetrics>;
  bySource24h: Record<
    FeedSource,
    {
      checked: number;
      passed: number;
      cards: number;
      invitesSent?: number;
      friendsAccepted?: number;
      chatsReplied?: number;
      cancelledByTimeout?: number;
    }
  >;
  bySourceAllTime: Record<
    FeedSource,
    {
      checked: number;
      passed: number;
      cards: number;
      invitesSent?: number;
      friendsAccepted?: number;
      chatsReplied?: number;
      cancelledByTimeout?: number;
    }
  >;
  rankDistribution: Array<{ tier: number; name: string; color: string; count: number; passed: number }>;
  accountsTable: SteamAccountAnalyticsRow[];
  poolStats: RadarPoolStats;
}

export interface ProxyEntry {
  raw: string;
  url: string;
  host: string;
  port: number;
  protocol: 'http' | 'https' | 'socks4' | 'socks5';
  username?: string;
  password?: string;
  display: string;
}

export interface ProxyTestResult {
  proxy: string;
  ok: boolean;
  latencyMs: number | null;
  statusCode?: number;
  exitIp?: string;
  error?: string;
}

export type ProxyHealthStatus = 'unknown' | 'alive' | 'dead' | 'cooldown';

export interface ProxyHealthRecord {
  url: string;
  maskedUrl: string;
  status: ProxyHealthStatus;
  latencyMs: number | null;
  lastCheckedAt: number | null;
  lastError: string | null;
  deadUntil: number;
  cooldownUntil: number;
  cooldownReason: string | null;
  botCount?: number;
}

export interface ProxyPoolSummary {
  total: number;
  alive: number;
  cooldown: number;
  dead: number;
  unknown: number;
}

export interface ProxyPoolSnapshot {
  rawText: string;
  autoRotateProxyOnLimit: boolean;
  summary: ProxyPoolSummary;
  proxies: ProxyHealthRecord[];
}

export type SteamAccountStatus =
  | 'offline'
  | 'connecting'
  | 'online'
  | 'cooldown'
  | 'error'
  | 'qr_pending';

export interface SteamAccountHold {
  peerSteamId64: string;
  targetSteamId64?: string;
  peerName?: string;
  peerAvatar?: string;
  state: 'pending' | 'accepted';
  status?: 'pending' | 'accepted';
  matchId?: number;
  cardSnapshot?: Partial<FeedCard>;
  matchContext?: SteamChatMatchContext | null;
  appliedProfile?: string;
  createdAt: number;
  expiresAt: number | null;
}

export interface SteamAccountStats {
  friendRequestsSent: number;
  friendsAccepted: number;
  messagesSent: number;
  messagesReceived: number;
  proxyRotations: number;
  cancelledByTimeout?: number;
  errorsCount?: number;
  lastError?: string | null;
}

export type InventoryPrivacyStatus = 'hidden' | 'public' | 'unknown' | 'error';

export interface SteamStatusHistoryEntry {
  state: number;
  gameId: string | null;
  label: string;
  at: number;
}

export interface SteamAccountPublic {
  id: number;
  login: string;
  steamId64: string | null;
  displayName: string;
  proxyUrl: string | null;
  maskedProxyUrl: string | null;
  enabled: boolean;
  status: SteamAccountStatus;
  hasWebSession?: boolean;
  hasMaFile: boolean;
  hasSharedSecret: boolean;
  cooldownUntil: number;
  cooldownReason: string | null;
  avatarCooldownUntil: number;
  privacyAppliedAt: number;
  inventoryPrivacyStatus: InventoryPrivacyStatus;
  inventoryPrivacyError: string | null;
  privacyLastError?: string | null;
  reconnectingSince?: number | null;
  reconnectAttempts?: number;
  lastConnectionError?: string | null;
  sentLast24h: number;
  maxPer24h: number;
  hold: SteamAccountHold | null;
  stats: SteamAccountStats;
  note: string;
  createdAt: number;
  updatedAt: number;
}

export interface SteamAccountPoolSummary {
  total: number;
  online: number;
  free: number;
  inHold: number;
  inCooldown: number;
}

export interface StealthPrivacyBatchReport {
  total: number;
  processed: number;
  updated: number;
  alreadyDone: number;
  skippedOffline: number;
  failed: number;
  errors: Array<{ botId: number; login: string; error: string }>;
}

export interface StealthPrivacyJobStatus extends StealthPrivacyBatchReport {
  running: boolean;
  startedAt: number | null;
  finishedAt: number | null;
  currentLogin: string | null;
  waitingRetrySec: number;
  statusMessage: string | null;
  force: boolean;
}

export interface FeedLookupResponse {
  card: FeedCard;
  foundIn: 'feed' | 'radar_pool' | 'live';
  steamId64: string;
  accountId: number;
}

export interface QrSessionState {
  sessionId: string;
  accountId?: number;
  proxyUrl?: string | null;
  challengeUrl: string;
  qrDataUrl?: string;
  status: 'pending' | 'scanned' | 'authenticated' | 'expired' | 'error';
  accountName?: string;
  steamId64?: string;
  error?: string;
  createdAt: number;
}

export interface SteamChatMatchContext extends Partial<FeedCard> {
  appliedProfile?: string;
  appliedPresetSteamId64?: string;
  appliedPresetHeroName?: string;
  appliedPresetHeroIcon?: string;
  appliedPresetKills?: number;
  appliedPresetDeaths?: number;
  appliedPresetAssists?: number;
  statusHistory?: SteamStatusHistoryEntry[];
  friendRelation?: 'friend' | 'removed' | 'pending';
  tracked?: boolean;
  dossierUpdatedAt?: number;
}

export interface SteamChatRecord {
  id: number;
  botId: number;
  botLogin?: string;
  botDisplayName?: string;
  peerSteamId64: string;
  peerName: string;
  peerAvatar: string;
  status: string;
  unreadCount: number;
  lastMessageAt: number;
  lastMessagePreview?: string;
  matchContext: SteamChatMatchContext | null;
  note: string;
}

export interface SteamMessageRecord {
  id: number;
  chatId: number;
  botId: number;
  peerSteamId64: string;
  direction: 'in' | 'out';
  body: string;
  createdAt: number;
}

export type DispatchEventStatus =
  | 'queued'
  | 'sent'
  | 'accepted'
  | 'rejected'
  | 'error'
  | 'no_bots'
  | 'timeout_cancelled';

export interface DispatchEventRecord {
  id: string;
  timestamp: number;
  targetSteamId64: string;
  targetName: string;
  botId?: number;
  botLogin?: string;
  presetName?: string;
  presetMode: ProfilePresetMode;
  status: DispatchEventStatus;
  erCode?: number;
  message: string;
  manual?: boolean;
  matchId?: number;
}

export interface DispatchStatusSnapshot {
  autoDispatchEnabled: boolean;
  profilePresetMode: ProfilePresetMode;
  freeAccounts: number;
  onlineAccounts: number;
  inHoldAccounts: number;
  inCooldownAccounts: number;
  queueLength: number;
  inFlightCount: number;
  maxConcurrency: number;
  quarantinedProxies: number;
  recentEvents: DispatchEventRecord[];
}

export interface RuntimeStatus {
  matchStreamActive: boolean;
  onlineRadarActive: boolean;
  activeMatchesPolling: boolean;
  radarEnrichActive: boolean;
  dbDriver: 'node:sqlite' | 'better-sqlite3';
  heroesCached: number;
  ranksCached: number;
  proxyCount: number;
  lolzTokenCount: number;
  steamApiConfigured: boolean;
  lastStreamPollAt: number | null;
  lastRadarPollAt: number | null;
  retryAfterUntil: number | null;
  dedupCacheSize: number;
  valuationQueueDepth: number;
  sseClients: number;
  currentConcurrency?: number;
  rateLimit429Count?: number;
  streamQueueDepth?: number;
  accountsOnline?: number;
  accountsTotal?: number;
  unreadChatsTotal?: number;
  autoDispatchEnabled?: boolean;
  dispatchQueueLength?: number;
  pausedByNoAccounts?: boolean;
}

export interface SseEventEnvelope {
  type:
    | 'connected'
    | 'feed_card'
    | 'feed_updated'
    | 'log'
    | 'status'
    | 'online_event'
    | 'pool_stats'
    | 'analytics'
    | 'chat_message'
    | 'chat_updated'
    | 'friend_accepted'
    | 'account_updated'
    | 'qr_session'
    | 'proxy_pool'
    | 'dispatch_event'
    | 'dispatch_status'
    | 'privacy_progress';
  payload: unknown;
  ts: number;
}

const MACRO_REGION_BY_CC: Record<string, RegionKey> = {
  // CIS
  RU: 'CIS',
  BY: 'CIS',
  KZ: 'CIS',
  UA: 'CIS',
  UZ: 'CIS',
  AM: 'CIS',
  AZ: 'CIS',
  GE: 'CIS',
  KG: 'CIS',
  MD: 'CIS',
  TJ: 'CIS',
  TM: 'CIS',
  // Europe
  DE: 'Europe',
  FR: 'Europe',
  GB: 'Europe',
  UK: 'Europe',
  PL: 'Europe',
  SE: 'Europe',
  FI: 'Europe',
  NO: 'Europe',
  DK: 'Europe',
  NL: 'Europe',
  BE: 'Europe',
  ES: 'Europe',
  PT: 'Europe',
  IT: 'Europe',
  AT: 'Europe',
  CH: 'Europe',
  CZ: 'Europe',
  SK: 'Europe',
  HU: 'Europe',
  RO: 'Europe',
  BG: 'Europe',
  GR: 'Europe',
  HR: 'Europe',
  RS: 'Europe',
  SI: 'Europe',
  EE: 'Europe',
  LV: 'Europe',
  LT: 'Europe',
  IE: 'Europe',
  TR: 'Europe',
  // NA
  US: 'NA',
  CA: 'NA',
  MX: 'NA',
  // SA
  BR: 'SA',
  AR: 'SA',
  CL: 'SA',
  PE: 'SA',
  CO: 'SA',
  UY: 'SA',
  EC: 'SA',
  VE: 'SA',
  BO: 'SA',
  PY: 'SA',
  // Asia
  CN: 'Asia',
  JP: 'Asia',
  KR: 'Asia',
  SG: 'Asia',
  HK: 'Asia',
  TW: 'Asia',
  TH: 'Asia',
  VN: 'Asia',
  MY: 'Asia',
  PH: 'Asia',
  ID: 'Asia',
  IN: 'Asia',
  PK: 'Asia',
  BD: 'Asia',
  MN: 'Asia',
  // Oceania
  AU: 'Oceania',
  NZ: 'Oceania',
};

export function countryCodeToMacroRegion(countryCode?: string | null): RegionKey | 'Unknown' {
  if (!countryCode) return 'Unknown';
  const cc = countryCode.trim().toUpperCase();
  if (!cc) return 'Unknown';
  return MACRO_REGION_BY_CC[cc] ?? 'Unknown';
}

export function formatRegionAndCountry(
  region?: string | null,
  countryCode?: string | null,
): string {
  const cleanRegion = region && region.trim() && region.trim() !== 'Unknown' ? region.trim() : '';
  const cleanCc = countryCode && countryCode.trim() ? countryCode.trim().toUpperCase() : '';

  if (cleanRegion && cleanCc) {
    return `${cleanRegion} · ${cleanCc}`;
  }
  if (cleanRegion) {
    return cleanRegion;
  }
  if (cleanCc) {
    const macro = countryCodeToMacroRegion(cleanCc);
    return macro !== 'Unknown' ? `${macro} · ${cleanCc}` : cleanCc;
  }
  return '—';
}
