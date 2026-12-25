import type {
  AnalyticsSnapshot,
  AppSettings,
  CheckLogEntry,
  DispatchEventStatus,
  DispatchStatusSnapshot,
  FeedCard,
  FeedLookupResponse,
  HeroAsset,
  ProfilePresetMode,
  ProxyPoolSnapshot,
  ProxyTestResult,
  QrSessionState,
  RadarPoolRow,
  RadarPoolStats,
  RankTierInfo,
  RuntimeStatus,
  StealthPrivacyJobStatus,
  SteamAccountPoolSummary,
  SteamAccountPublic,
  SteamChatRecord,
  SteamMessageRecord,
} from '@shared/types';

export interface BootstrapPayload {
  settings: AppSettings;
  status: RuntimeStatus;
  feed: FeedCard[];
  feedTotalCount?: number;
  logs: CheckLogEntry[];
  analytics: AnalyticsSnapshot;
  heroes: HeroAsset[];
  ranks: RankTierInfo[];
  accounts?: SteamAccountPublic[];
  accountsSummary?: SteamAccountPoolSummary;
  privacyJob?: StealthPrivacyJobStatus;
  chats?: SteamChatRecord[];
  proxyPool?: ProxyPoolSnapshot;
  dispatch?: DispatchStatusSnapshot;
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let message = text || `HTTP ${res.status}`;
    try {
      const parsed = JSON.parse(text) as { error?: string };
      if (parsed?.error) message = parsed.error;
    } catch {
      // Keep raw text
    }
    throw new Error(message);
  }
  return (await res.json()) as T;
}

export const api = {
  bootstrap: () => apiJson<BootstrapPayload>('/api/bootstrap'),
  saveSettings: (patch: Partial<AppSettings>) =>
    apiJson<{ settings: AppSettings; status: RuntimeStatus }>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  pollStreamNow: () =>
    apiJson<{ matchesProcessed: number; cardsEmitted: number; queuedForEval?: number }>(
      '/api/stream/poll-now',
      { method: 'POST' },
    ),
  pollRadarNow: () =>
    apiJson<{ polled: number; triggers: number }>('/api/radar/poll-now', {
      method: 'POST',
    }),
  updateCardNote: (id: number, note: string) =>
    apiJson<FeedCard>(`/api/feed/${id}/note`, {
      method: 'PATCH',
      body: JSON.stringify({ note }),
    }),
  getFeed: (limit = 200, offset = 0) =>
    apiJson<{ items: FeedCard[]; totalCount: number; limit: number; offset: number }>(
      `/api/feed?limit=${limit}&offset=${offset}`,
    ),
  clearFeed: () => apiJson<{ ok: boolean }>('/api/feed', { method: 'DELETE' }),
  lookupFeedSteamId: (query: string) =>
    apiJson<FeedLookupResponse>('/api/feed/lookup-steamid', {
      method: 'POST',
      body: JSON.stringify({ query }),
    }),
  clearLogs: () => apiJson<{ ok: boolean }>('/api/logs', { method: 'DELETE' }),
  queryRadarPool: (params: {
    search?: string;
    rankTier?: number | null;
    mode?: string;
    region?: string;
    minUsd?: number | null;
    passedOnly?: boolean;
    limit?: number;
    offset?: number;
  }) => {
    const sp = new URLSearchParams();
    if (params.search) sp.set('search', params.search);
    if (params.rankTier && params.rankTier > 0) sp.set('rankTier', String(params.rankTier));
    if (params.mode && params.mode !== 'ALL') sp.set('mode', params.mode);
    if (params.region && params.region !== 'ALL') sp.set('region', params.region);
    if (params.minUsd && params.minUsd > 0) sp.set('minUsd', String(params.minUsd));
    if (params.passedOnly) sp.set('passedOnly', 'true');
    if (params.limit) sp.set('limit', String(params.limit));
    if (params.offset) sp.set('offset', String(params.offset));
    return apiJson<{ items: RadarPoolRow[]; total: number; stats: RadarPoolStats }>(
      `/api/radar/pool?${sp.toString()}`,
    );
  },
  importRadarIds: (text: string, enrich: boolean) =>
    apiJson<{
      imported: number;
      resolvedSteam: number;
      enrichedMates: number;
      stats: RadarPoolStats;
    }>('/api/radar/import', {
      method: 'POST',
      body: JSON.stringify({ text, enrich }),
    }),
  evaluateRadarNow: (payload: { steamId64?: string; accountId?: number; maxProfiles?: number } = {}) =>
    apiJson<{ evaluated: number; stats?: RadarPoolStats }>('/api/radar/evaluate-now', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getAnalytics: () => apiJson<AnalyticsSnapshot>('/api/analytics'),
  testProxies: (proxies: string) =>
    apiJson<{ results: ProxyTestResult[]; okCount: number; total: number }>('/api/proxies/test', {
      method: 'POST',
      body: JSON.stringify({ proxies }),
    }),
  testSteamKey: (apiKey: string) =>
    apiJson<{ ok: boolean; sampleName?: string; error?: string }>('/api/steam/test', {
      method: 'POST',
      body: JSON.stringify({ apiKey }),
    }),

  // ---- Proxy Pool ----
  getProxyPool: () => apiJson<ProxyPoolSnapshot>('/api/proxies/pool'),
  saveProxyPool: (payload: {
    rawText: string;
    autoRotateProxyOnLimit: boolean;
    testNow?: boolean;
  }) =>
    apiJson<ProxyPoolSnapshot>('/api/proxies/pool', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  testProxyPool: (rawText?: string) =>
    apiJson<ProxyPoolSnapshot>('/api/proxies/pool/test', {
      method: 'POST',
      body: JSON.stringify({ rawText, force: true }),
    }),
  assignMissingProxies: () =>
    apiJson<{
      assigned: number;
      failed: number;
      accounts: SteamAccountPublic[];
      proxyPool: ProxyPoolSnapshot;
    }>('/api/proxies/pool/assign-missing', { method: 'POST' }),

  // ---- Steam Accounts Pool ----
  listAccounts: () =>
    apiJson<{ items: SteamAccountPublic[]; summary: SteamAccountPoolSummary }>('/api/accounts'),
  importAccounts: (payload: {
    credentialsText?: string;
    maFiles?: Array<{ name?: string; content: string }>;
    autoConnect?: boolean;
  }) =>
    apiJson<{
      imported: number;
      accounts: SteamAccountPublic[];
      summary: SteamAccountPoolSummary;
    }>('/api/accounts/import', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  startQrLogin: (payload: { accountId?: number; proxyUrl?: string } = {}) =>
    apiJson<QrSessionState>('/api/accounts/qr/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  toggleAccount: (id: number, enabled?: boolean) =>
    apiJson<{ account: SteamAccountPublic; summary: SteamAccountPoolSummary }>(
      `/api/accounts/${id}/toggle`,
      { method: 'POST', body: JSON.stringify({ enabled }) },
    ),
  reconnectAccount: (id: number) =>
    apiJson<{ account: SteamAccountPublic; summary: SteamAccountPoolSummary }>(
      `/api/accounts/${id}/reconnect`,
      { method: 'POST' },
    ),
  resetAccountCooldown: (id: number) =>
    apiJson<{ account: SteamAccountPublic; summary: SteamAccountPoolSummary }>(
      `/api/accounts/${id}/reset-cooldown`,
      { method: 'POST' },
    ),
  getAccountTotp: (id: number) =>
    apiJson<{ code: string; secondsRemaining: number }>(`/api/accounts/${id}/totp`),
  applyAccountPrivacy: (id: number) =>
    apiJson<{ ok: boolean; error?: string }>(`/api/accounts/${id}/privacy`, {
      method: 'POST',
    }),
  applyAllAccountsPrivacy: (opts: { force?: boolean } = {}) =>
    apiJson<StealthPrivacyJobStatus>('/api/accounts/privacy/apply-all', {
      method: 'POST',
      body: JSON.stringify(opts),
    }),
  getPrivacyJobStatus: () => apiJson<StealthPrivacyJobStatus>('/api/accounts/privacy/status'),
  releaseAccountHold: (id: number) =>
    apiJson<{ account: SteamAccountPublic; summary: SteamAccountPoolSummary }>(
      `/api/accounts/${id}/release-hold`,
      { method: 'POST' },
    ),
  updateAccount: (
    id: number,
    patch: { proxyUrl?: string | null; note?: string; displayName?: string; enabled?: boolean },
  ) =>
    apiJson<{ account: SteamAccountPublic; summary: SteamAccountPoolSummary }>(
      `/api/accounts/${id}`,
      { method: 'PATCH', body: JSON.stringify(patch) },
    ),
  deleteAccount: (id: number) =>
    apiJson<{ ok: boolean; summary: SteamAccountPoolSummary }>(`/api/accounts/${id}`, {
      method: 'DELETE',
    }),

  // ---- Steam Chats ----
  listChats: () => apiJson<{ items: SteamChatRecord[]; unreadTotal: number }>('/api/chats'),
  getChatMessages: (chatId: number, limit = 200) =>
    apiJson<{ chat: SteamChatRecord; items: SteamMessageRecord[] }>(
      `/api/chats/${chatId}/messages?limit=${limit}`,
    ),
  sendChatMessage: (chatId: number, body: string) =>
    apiJson<{ chat: SteamChatRecord; message: SteamMessageRecord }>(`/api/chats/${chatId}/send`, {
      method: 'POST',
      body: JSON.stringify({ body }),
    }),
  markChatRead: (chatId: number) =>
    apiJson<{ chat: SteamChatRecord; unreadTotal: number }>(`/api/chats/${chatId}/read`, {
      method: 'POST',
    }),
  updateChatNote: (chatId: number, note: string) =>
    apiJson<SteamChatRecord>(`/api/chats/${chatId}/note`, {
      method: 'PATCH',
      body: JSON.stringify({ note }),
    }),
  refreshChatDossier: (chatId: number) =>
    apiJson<{ chat: SteamChatRecord; botAccount: SteamAccountPublic | null }>(
      `/api/chats/${chatId}/refresh-dossier`,
      { method: 'POST' },
    ),
  chatFriendAction: (chatId: number, action: 'add' | 'remove') =>
    apiJson<{ chat: SteamChatRecord }>(`/api/chats/${chatId}/friend-action`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    }),
  toggleChatTracked: (chatId: number, tracked?: boolean) =>
    apiJson<{ chat: SteamChatRecord; tracked: boolean }>(`/api/chats/${chatId}/track`, {
      method: 'POST',
      body: JSON.stringify({ tracked }),
    }),

  // ---- Friend Invite Dispatch ----
  getDispatchStatus: () => apiJson<DispatchStatusSnapshot>('/api/dispatch/status'),
  sendDispatchInvite: (payload: {
    cardId?: number;
    steamId64?: string;
    botId?: number | 'auto';
    presetMode?: ProfilePresetMode;
  }) =>
    apiJson<{
      outcome: {
        ok: boolean;
        status: DispatchEventStatus;
        botId?: number;
        botLogin?: string;
        presetName?: string;
        erCode?: number;
        message: string;
      };
      dispatch: DispatchStatusSnapshot;
    }>('/api/dispatch/send', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
};

export function formatUsd(amount: number): string {
  const n = Number(amount) || 0;
  if (n >= 1000) {
    return `$${n.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
  }
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: n > 0 && n < 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
}

export function formatMatchAge(endTimeMs: number, nowMs = Date.now()): string {
  if (!endTimeMs) return '—';
  const diffMin = Math.max(0, Math.round((nowMs - endTimeMs) / 60_000));
  if (diffMin < 1) return 'только что';
  if (diffMin < 60) return `${diffMin} мин назад`;
  const hrs = Math.floor(diffMin / 60);
  if (hrs < 24) return `${hrs} ч назад`;
  return `${Math.floor(hrs / 24)} д назад`;
}

export function formatTimeClock(ts: number): string {
  return new Date(ts).toLocaleTimeString('ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatRemainingDuration(targetMs: number, nowMs = Date.now()): string {
  const diffSec = Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
  if (diffSec <= 0) return '0с';
  if (diffSec < 60) return `${diffSec}с`;
  const mins = Math.ceil(diffSec / 60);
  if (mins < 60) return `${mins} мин`;
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin > 0 ? `${hrs} ч ${remMin} мин` : `${hrs} ч`;
}

export function formatSteamPresence(personaState: number, gameId: string | null): {
  label: string;
  dotColor: string;
} {
  if (gameId === '1422450') {
    return { label: 'В Deadlock', dotColor: '#34d399' };
  }
  if (gameId) {
    return { label: `В игре #${gameId}`, dotColor: '#60a5fa' };
  }
  if (personaState === 1) return { label: 'Онлайн', dotColor: '#3b82f6' };
  if (personaState === 3 || personaState === 4) return { label: 'Отошёл', dotColor: '#fbbf24' };
  if (personaState === 2) return { label: 'Занят', dotColor: '#f87171' };
  return { label: 'Оффлайн', dotColor: '#64748b' };
}

export function formatModeLabel(mode: string): string {
  if (mode === 'StreetBrawl') return 'Street Brawl 4×4';
  if (mode === 'Ranked') return 'Ranked 6×6';
  if (mode === 'Unranked') return 'Unranked 6×6';
  return mode;
}

/**
 * Pins a looked-up player card at position #1 in the feed and removes any duplicate
 * entry with the same steamId64 lower in the list.
 */
export function pinLookupCardFirst(cards: FeedCard[], pinnedCard: FeedCard | null): FeedCard[] {
  if (!pinnedCard) return cards;
  return [pinnedCard, ...cards.filter((c) => c.steamId64 !== pinnedCard.steamId64)];
}
