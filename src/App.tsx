import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  BarChart3,
  Database,
  MessageSquare,
  Moon,
  Radio,
  Settings as SettingsIcon,
  Sun,
  Users,
  Wifi,
  WifiOff,
} from 'lucide-react';
import {
  DEFAULT_RANKS,
  DEFAULT_SETTINGS,
  type AnalyticsSnapshot,
  type AppSettings,
  type CheckLogEntry,
  type DispatchEventRecord,
  type DispatchStatusSnapshot,
  type FeedCard,
  type ProfilePresetMode,
  type ProxyPoolSnapshot,
  type QrSessionState,
  type RadarPoolStats,
  type RankTierInfo,
  type RuntimeStatus,
  type SseEventEnvelope,
  type StealthPrivacyJobStatus,
  type SteamAccountPoolSummary,
  type SteamAccountPublic,
  type SteamChatRecord,
  type SteamMessageRecord,
} from '@shared/types';
import { api } from './api';
import { AccountsTab } from './components/AccountsTab';
import { AnalyticsTab } from './components/AnalyticsTab';
import { ChatsTab } from './components/ChatsTab';
import { FeedTab } from './components/FeedTab';
import { HistoryTab } from './components/HistoryTab';
import { SettingsTab } from './components/SettingsTab';

type TabId = 'feed' | 'chats' | 'accounts' | 'history' | 'analytics' | 'settings';

const EMPTY_POOL_STATS: RadarPoolStats = {
  total: 0,
  evaluated: 0,
  unchecked: 0,
  passedThreshold: 0,
  privateOrEmpty: 0,
  inDeadlockNow: 0,
  onlineNow: 0,
  triggeredLast24h: 0,
};

const EMPTY_ANALYTICS: AnalyticsSnapshot = {
  last24h: {
    matchesSeen: 0,
    playersChecked: 0,
    playersPassed: 0,
    invitesSent: 0,
    friendsAccepted: 0,
    chatsReplied: 0,
    cancelledByTimeout: 0,
  },
  allTime: {
    matchesSeen: 0,
    playersChecked: 0,
    playersPassed: 0,
    invitesSent: 0,
    friendsAccepted: 0,
    chatsReplied: 0,
    cancelledByTimeout: 0,
  },
  invitesSent: 0,
  friendsAccepted: 0,
  chatsReplied: 0,
  cancelledByTimeout: 0,
  byMode24h: {
    Unranked: { matchesSeen: 0, playersChecked: 0, playersPassed: 0 },
    Ranked: { matchesSeen: 0, playersChecked: 0, playersPassed: 0 },
    StreetBrawl: { matchesSeen: 0, playersChecked: 0, playersPassed: 0 },
  },
  byModeAllTime: {
    Unranked: { matchesSeen: 0, playersChecked: 0, playersPassed: 0 },
    Ranked: { matchesSeen: 0, playersChecked: 0, playersPassed: 0 },
    StreetBrawl: { matchesSeen: 0, playersChecked: 0, playersPassed: 0 },
  },
  bySource24h: {
    match_stream: { checked: 0, passed: 0, cards: 0 },
    online_radar: { checked: 0, passed: 0, cards: 0 },
  },
  bySourceAllTime: {
    match_stream: { checked: 0, passed: 0, cards: 0 },
    online_radar: { checked: 0, passed: 0, cards: 0 },
  },
  rankDistribution: [],
  accountsTable: [],
  poolStats: EMPTY_POOL_STATS,
};

const EMPTY_DISPATCH_STATUS: DispatchStatusSnapshot = {
  autoDispatchEnabled: false,
  profilePresetMode: 'teammate_only',
  freeAccounts: 0,
  onlineAccounts: 0,
  inHoldAccounts: 0,
  inCooldownAccounts: 0,
  queueLength: 0,
  inFlightCount: 0,
  maxConcurrency: 2,
  quarantinedProxies: 0,
  recentEvents: [],
};

const EMPTY_STATUS: RuntimeStatus = {
  matchStreamActive: false,
  onlineRadarActive: false,
  activeMatchesPolling: false,
  radarEnrichActive: false,
  dbDriver: 'node:sqlite',
  heroesCached: 0,
  ranksCached: 0,
  proxyCount: 0,
  lolzTokenCount: 0,
  steamApiConfigured: false,
  lastStreamPollAt: null,
  lastRadarPollAt: null,
  retryAfterUntil: null,
  dedupCacheSize: 0,
  valuationQueueDepth: 0,
  sseClients: 0,
  currentConcurrency: 12,
  rateLimit429Count: 0,
  streamQueueDepth: 0,
  accountsOnline: 0,
  accountsTotal: 0,
  unreadChatsTotal: 0,
  pausedByNoAccounts: false,
};

const EMPTY_ACCOUNTS_SUMMARY: SteamAccountPoolSummary = {
  total: 0,
  online: 0,
  free: 0,
  inHold: 0,
  inCooldown: 0,
};

const EMPTY_PROXY_POOL: ProxyPoolSnapshot = {
  rawText: '',
  autoRotateProxyOnLimit: true,
  summary: { total: 0, alive: 0, cooldown: 0, dead: 0, unknown: 0 },
  proxies: [],
};

export default function App() {
  const [activeTab, setActiveTab] = useState<TabId>('feed');
  const [loading, setLoading] = useState(true);
  const [sseConnected, setSseConnected] = useState(false);

  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [status, setStatus] = useState<RuntimeStatus>(EMPTY_STATUS);
  const [feed, setFeed] = useState<FeedCard[]>([]);
  const [feedTotalCount, setFeedTotalCount] = useState<number>(0);
  const [loadingMoreFeed, setLoadingMoreFeed] = useState<boolean>(false);
  const [logs, setLogs] = useState<CheckLogEntry[]>([]);
  const [analytics, setAnalytics] = useState<AnalyticsSnapshot>(EMPTY_ANALYTICS);
  const [ranks, setRanks] = useState<RankTierInfo[]>(DEFAULT_RANKS);

  const [accounts, setAccounts] = useState<SteamAccountPublic[]>([]);
  const [accountsSummary, setAccountsSummary] = useState<SteamAccountPoolSummary>(
    EMPTY_ACCOUNTS_SUMMARY,
  );
  const [proxyPool, setProxyPool] = useState<ProxyPoolSnapshot>(EMPTY_PROXY_POOL);
  const [activeQrSession, setActiveQrSession] = useState<QrSessionState | null>(null);
  const [privacyJob, setPrivacyJob] = useState<StealthPrivacyJobStatus | null>(null);

  const [chats, setChats] = useState<SteamChatRecord[]>([]);
  const [activeChatId, setActiveChatId] = useState<number | null>(null);
  const [messagesByChatId, setMessagesByChatId] = useState<Record<number, SteamMessageRecord[]>>(
    {},
  );
  const [dispatchStatus, setDispatchStatus] = useState<DispatchStatusSnapshot>(
    EMPTY_DISPATCH_STATUS,
  );
  const [dispatchBySteamId, setDispatchBySteamId] = useState<Record<string, DispatchEventRecord>>(
    {},
  );
  const [pinnedCard, setPinnedCard] = useState<FeedCard | null>(null);

  const [toast, setToast] = useState<string | null>(null);

  const toastTimerRef = useRef<number | null>(null);
  const patchTimerRef = useRef<number | null>(null);
  const pendingPatchRef = useRef<Partial<AppSettings>>({});

  const notify = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3200);
  }, []);

  const unreadChatsTotal = useMemo(
    () => chats.reduce((acc, c) => acc + (c.unreadCount || 0), 0),
    [chats],
  );

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', settings.theme);
  }, [settings.theme]);

  // Initial bootstrap load
  useEffect(() => {
    let mounted = true;
    api
      .bootstrap()
      .then((data) => {
        if (!mounted) return;
        setSettings(data.settings);
        setStatus(data.status);
        setFeed(data.feed);
        setFeedTotalCount(data.feedTotalCount ?? data.feed.length);
        setLogs(data.logs);
        setAnalytics(data.analytics);
        if (data.ranks.length > 0) setRanks(data.ranks);
        if (data.accounts) setAccounts(data.accounts);
        if (data.accountsSummary) setAccountsSummary(data.accountsSummary);
        if (data.privacyJob && (data.privacyJob.running || data.privacyJob.startedAt)) {
          setPrivacyJob(data.privacyJob);
        }
        if (data.chats) setChats(data.chats);
        if (data.proxyPool) setProxyPool(data.proxyPool);
        if (data.dispatch) {
          setDispatchStatus(data.dispatch);
          const map: Record<string, DispatchEventRecord> = {};
          for (const ev of [...data.dispatch.recentEvents].reverse()) {
            map[ev.targetSteamId64] = ev;
          }
          setDispatchBySteamId(map);
        }
      })
      .catch((err) => {
        if (mounted) notify(`Ошибка загрузки: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => {
      mounted = false;
    };
  }, [notify]);

  const upsertChatInState = useCallback((chat: SteamChatRecord) => {
    setChats((prev) => {
      const next = [chat, ...prev.filter((c) => c.id !== chat.id)];
      next.sort((a, b) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0));
      return next;
    });
  }, []);

  const appendMessageInState = useCallback(
    (chat: SteamChatRecord, message: SteamMessageRecord) => {
      upsertChatInState(chat);
      setMessagesByChatId((prev) => {
        const list = prev[chat.id] ?? [];
        if (list.some((m) => m.id === message.id)) return prev;
        return { ...prev, [chat.id]: [...list, message] };
      });
    },
    [upsertChatInState],
  );

  // SSE real-time subscription (/api/events)
  useEffect(() => {
    const source = new EventSource('/api/events');

    const parseEnvelope = <T,>(ev: MessageEvent): T | null => {
      try {
        const parsed = JSON.parse(ev.data) as SseEventEnvelope;
        return parsed.payload as T;
      } catch {
        return null;
      }
    };

    source.onopen = () => setSseConnected(true);
    source.onerror = () => setSseConnected(false);

    source.addEventListener('connected', () => setSseConnected(true));

    source.addEventListener('feed_card', (ev) => {
      const card = parseEnvelope<FeedCard>(ev as MessageEvent);
      if (!card) return;
      setFeed((prev) => {
        const isNew = !prev.some((c) => c.id === card.id);
        if (isNew) {
          setFeedTotalCount((cnt) => cnt + 1);
        }
        const merged = [card, ...prev.filter((c) => c.id !== card.id)];
        merged.sort((a, b) => {
          const ta = a.eventTimeMs || a.matchEndTimeMs || a.createdAt || 0;
          const tb = b.eventTimeMs || b.matchEndTimeMs || b.createdAt || 0;
          return tb - ta || b.id - a.id;
        });
        return merged.slice(0, Math.max(200, prev.length + (isNew ? 1 : 0)));
      });
    });

    source.addEventListener('feed_updated', (ev) => {
      const card = parseEnvelope<FeedCard>(ev as MessageEvent);
      if (!card) return;
      setFeed((prev) => prev.map((c) => (c.id === card.id ? card : c)));
    });

    source.addEventListener('log', (ev) => {
      const entry = parseEnvelope<CheckLogEntry>(ev as MessageEvent);
      if (!entry) return;
      setLogs((prev) => [entry, ...prev.filter((l) => l.id !== entry.id)].slice(0, 250));
    });

    source.addEventListener('status', (ev) => {
      const next = parseEnvelope<RuntimeStatus>(ev as MessageEvent);
      if (next) setStatus(next);
    });

    source.addEventListener('pool_stats', (ev) => {
      const stats = parseEnvelope<RadarPoolStats>(ev as MessageEvent);
      if (stats) {
        setAnalytics((prev) => ({ ...prev, poolStats: stats }));
      }
    });

    source.addEventListener('analytics', (ev) => {
      const snap = parseEnvelope<AnalyticsSnapshot>(ev as MessageEvent);
      if (snap) setAnalytics(snap);
    });

    source.addEventListener('proxy_pool', (ev) => {
      const snap = parseEnvelope<ProxyPoolSnapshot>(ev as MessageEvent);
      if (snap) setProxyPool(snap);
    });

    source.addEventListener('account_updated', (ev) => {
      const data = parseEnvelope<{
        account?: SteamAccountPublic;
        deletedId?: number;
        summary?: SteamAccountPoolSummary;
      }>(ev as MessageEvent);
      if (!data) return;
      if (data.summary) setAccountsSummary(data.summary);
      if (data.deletedId != null) {
        setAccounts((prev) => prev.filter((a) => a.id !== data.deletedId));
      } else if (data.account) {
        const acc = data.account;
        setAccounts((prev) => {
          const exists = prev.some((a) => a.id === acc.id);
          return exists ? prev.map((a) => (a.id === acc.id ? acc : a)) : [...prev, acc];
        });
      }
    });

    source.addEventListener('qr_session', (ev) => {
      const qr = parseEnvelope<QrSessionState>(ev as MessageEvent);
      if (qr) setActiveQrSession(qr);
    });

    source.addEventListener('privacy_progress', (ev) => {
      const job = parseEnvelope<StealthPrivacyJobStatus>(ev as MessageEvent);
      if (!job) return;
      setPrivacyJob((prev) => {
        if (prev?.running && !job.running) {
          notify(
            `Приватность и «Невидимка» завершена: обновлено ${job.updated}, уже готово ${job.alreadyDone}, ошибок ${job.failed}`,
          );
        }
        return job;
      });
    });

    source.addEventListener('chat_updated', (ev) => {
      const chat = parseEnvelope<SteamChatRecord>(ev as MessageEvent);
      if (chat) upsertChatInState(chat);
    });

    source.addEventListener('chat_message', (ev) => {
      const data = parseEnvelope<{ chat: SteamChatRecord; message: SteamMessageRecord }>(
        ev as MessageEvent,
      );
      if (data?.chat && data?.message) {
        appendMessageInState(data.chat, data.message);
      }
    });

    source.addEventListener('friend_accepted', (ev) => {
      const data = parseEnvelope<{ peerName?: string; botLogin?: string }>(ev as MessageEvent);
      if (data?.peerName) {
        notify(`Принята заявка: ${data.peerName} (${data.botLogin ?? 'Steam'})`);
      }
    });

    source.addEventListener('dispatch_status', (ev) => {
      const snap = parseEnvelope<DispatchStatusSnapshot>(ev as MessageEvent);
      if (snap) setDispatchStatus(snap);
    });

    source.addEventListener('dispatch_event', (ev) => {
      const record = parseEnvelope<DispatchEventRecord>(ev as MessageEvent);
      if (!record) return;
      setDispatchBySteamId((prev) => ({ ...prev, [record.targetSteamId64]: record }));
      setDispatchStatus((prev) => ({
        ...prev,
        recentEvents: [record, ...prev.recentEvents.filter((r) => r.id !== record.id)].slice(0, 20),
      }));
    });

    return () => {
      source.close();
    };
  }, [appendMessageInState, notify, upsertChatInState]);

  // Immediate save
  const saveSettingsNow = useCallback(async (patch: Partial<AppSettings>) => {
    setSettings((prev) => ({
      ...prev,
      ...patch,
      modes: patch.modes ? { ...prev.modes, ...patch.modes } : prev.modes,
      regions: patch.regions ? { ...prev.regions, ...patch.regions } : prev.regions,
      thresholds: patch.thresholds ? { ...prev.thresholds, ...patch.thresholds } : prev.thresholds,
    }));
    const res = await api.saveSettings(patch);
    setSettings(res.settings);
    setStatus(res.status);
  }, []);

  // Debounced filter patch
  const patchSettingsDebounced = useCallback(
    (patch: Partial<AppSettings>) => {
      setSettings((prev) => ({
        ...prev,
        ...patch,
        modes: patch.modes ? { ...prev.modes, ...patch.modes } : prev.modes,
        regions: patch.regions ? { ...prev.regions, ...patch.regions } : prev.regions,
        thresholds: patch.thresholds
          ? { ...prev.thresholds, ...patch.thresholds }
          : prev.thresholds,
      }));

      pendingPatchRef.current = {
        ...pendingPatchRef.current,
        ...patch,
        ...(patch.modes
          ? { modes: { ...(pendingPatchRef.current.modes ?? {}), ...patch.modes } as AppSettings['modes'] }
          : {}),
        ...(patch.regions
          ? {
              regions: {
                ...(pendingPatchRef.current.regions ?? {}),
                ...patch.regions,
              } as AppSettings['regions'],
            }
          : {}),
        ...(patch.thresholds
          ? {
              thresholds: {
                ...(pendingPatchRef.current.thresholds ?? {}),
                ...patch.thresholds,
              } as AppSettings['thresholds'],
            }
          : {}),
      };

      if (patchTimerRef.current) window.clearTimeout(patchTimerRef.current);
      patchTimerRef.current = window.setTimeout(async () => {
        const toSend = pendingPatchRef.current;
        pendingPatchRef.current = {};
        try {
          const res = await api.saveSettings(toSend);
          setSettings(res.settings);
          setStatus(res.status);
        } catch (err) {
          notify(`Ошибка сохранения фильтров: ${err instanceof Error ? err.message : String(err)}`);
        }
      }, 220);
    },
    [notify],
  );

  const handleToggleTheme = () => {
    const nextTheme = settings.theme === 'dark' ? 'light' : 'dark';
    void saveSettingsNow({ theme: nextTheme });
  };

  const handlePollStreamNow = async () => {
    try {
      const res = await api.pollStreamNow();
      notify(
        `Опрос выполнен: матчей ${res.matchesProcessed}, в очередь оценки: ${res.queuedForEval ?? 0}`,
      );
    } catch (err) {
      notify(`Ошибка опроса: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handlePollRadarNow = async () => {
    try {
      const res = await api.pollRadarNow();
      notify(`Онлайн-радар: проверено ${res.polled}, срабатываний ${res.triggers}`);
    } catch (err) {
      notify(`Ошибка радара: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleSaveNote = async (cardId: number, note: string) => {
    const updated = await api.updateCardNote(cardId, note);
    setFeed((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
    setPinnedCard((prev) => (prev && prev.id === updated.id ? updated : prev));
  };

  const handleLookupSteamId = async (query: string) => {
    try {
      const res = await api.lookupFeedSteamId(query);
      setPinnedCard(res.card);
      setFeed((prev) => [res.card, ...prev.filter((c) => c.steamId64 !== res.card.steamId64)].slice(0, 200));
      notify(`Найден игрок: ${res.card.personaName} (${res.steamId64})`);
    } catch (err) {
      notify(`Поиск SteamID: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleClearFeed = async () => {
    await api.clearFeed();
    setFeed([]);
    setFeedTotalCount(0);
    setPinnedCard(null);
    notify('Лента очищена');
  };

  const handleLoadMoreFeed = async () => {
    if (loadingMoreFeed) return;
    setLoadingMoreFeed(true);
    try {
      const res = await api.getFeed(100, feed.length);
      setFeedTotalCount(res.totalCount);
      setFeed((prev) => {
        const byId = new Map<number, FeedCard>();
        for (const c of prev) byId.set(c.id, c);
        for (const c of res.items) byId.set(c.id, c);
        const merged = Array.from(byId.values());
        merged.sort((a, b) => {
          const ta = a.eventTimeMs || a.matchEndTimeMs || a.createdAt || 0;
          const tb = b.eventTimeMs || b.matchEndTimeMs || b.createdAt || 0;
          return tb - ta || b.id - a.id;
        });
        return merged;
      });
    } catch (err) {
      notify(`Ошибка догрузки ленты: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoadingMoreFeed(false);
    }
  };

  const handleClearLogs = async () => {
    await api.clearLogs();
    setLogs([]);
  };

  const handleRefreshAnalytics = async () => {
    const [snap, disp] = await Promise.all([api.getAnalytics(), api.getDispatchStatus()]);
    setAnalytics(snap);
    setDispatchStatus(disp);
  };

  const handleSendInvite = async (
    card: FeedCard,
    opts?: { botId?: number | 'auto'; presetMode?: ProfilePresetMode },
  ) => {
    try {
      const res = await api.sendDispatchInvite({
        cardId: card.id,
        steamId64: card.steamId64,
        botId: opts?.botId ?? 'auto',
        presetMode: opts?.presetMode ?? settings.profilePresetMode,
      });
      setDispatchStatus(res.dispatch);
      notify(res.outcome.message);
    } catch (err) {
      notify(`Ошибка отправки: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const navTabs: Array<{
    id: TabId;
    label: string;
    icon: React.ReactNode;
    badge?: number | string;
    badgeAccent?: boolean;
  }> = [
    {
      id: 'feed',
      label: 'Лента Deadlock',
      icon: <Activity className="h-4 w-4" />,
      badge: feed.length > 0 ? feed.length : undefined,
    },
    {
      id: 'chats',
      label: 'Чаты',
      icon: <MessageSquare className="h-4 w-4" />,
      badge: unreadChatsTotal > 0 ? unreadChatsTotal : undefined,
      badgeAccent: unreadChatsTotal > 0,
    },
    {
      id: 'accounts',
      label: 'Аккаунты',
      icon: <Users className="h-4 w-4" />,
      badge: accountsSummary.total > 0 ? `${accountsSummary.online}/${accountsSummary.total}` : undefined,
    },
    {
      id: 'history',
      label: 'История / База',
      icon: <Database className="h-4 w-4" />,
      badge: analytics.poolStats.total > 0 ? analytics.poolStats.total : undefined,
    },
    {
      id: 'analytics',
      label: 'Аналитика',
      icon: <BarChart3 className="h-4 w-4" />,
    },
    {
      id: 'settings',
      label: 'Настройки',
      icon: <SettingsIcon className="h-4 w-4" />,
    },
  ];

  return (
    <div className="min-h-screen flex flex-col">
      {/* Top Sticky Liquid Glass Header */}
      <header className="sticky top-0 z-30 border-b border-[var(--glass-border)] backdrop-blur-2xl bg-[var(--bg-base)]/75">
        <div className="max-w-[1480px] mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3 sm:gap-4">
          {/* Navigation Tabs */}
          <nav className="flex items-center gap-1 p-1 rounded-2xl glass-panel overflow-x-auto min-w-0">
            {navTabs.map((tab) => {
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`flex items-center gap-2 rounded-xl px-3 sm:px-3.5 py-1.5 text-xs font-medium whitespace-nowrap transition-all ${
                    isActive
                      ? 'bg-[var(--accent)] text-[var(--accent-contrast)] shadow-sm'
                      : 'text-secondary-theme hover:text-primary-theme'
                  }`}
                >
                  {tab.icon}
                  <span>{tab.label}</span>
                  {tab.badge != null && (
                    <span
                      className={`rounded-full px-1.5 py-0.2 text-[10px] font-mono ${
                        isActive
                          ? 'bg-white/20 text-white'
                          : tab.badgeAccent
                            ? 'bg-[var(--accent)] text-[var(--accent-contrast)]'
                            : 'bg-[var(--pill-bg)] text-muted-theme'
                      }`}
                    >
                      {tab.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          {/* Right Live Status & Theme Switch */}
          <div className="flex items-center gap-2 shrink-0">
            <div className="hidden xl:flex items-center gap-2 rounded-full px-3 py-1.5 glass-subtle text-xs">
              <span
                className={`h-2 w-2 rounded-full ${
                  status.matchStreamActive ? 'bg-[var(--success)] animate-pulse' : 'bg-slate-500'
                }`}
              />
              <span className="text-secondary-theme">Поток</span>
              <span className="text-[var(--divider)]">|</span>
              <Radio
                className={`h-3.5 w-3.5 ${
                  status.onlineRadarActive
                    ? 'text-[var(--accent-strong)] animate-pulse'
                    : 'text-muted-theme'
                }`}
              />
              <span className="text-secondary-theme">Радар</span>
              {status.currentConcurrency != null && (
                <>
                  <span className="text-[var(--divider)]">|</span>
                  <span className="font-mono text-[11px] text-muted-theme" title="Текущая параллельность оценки">
                    C:{status.currentConcurrency}
                  </span>
                </>
              )}
            </div>

            <div
              title={sseConnected ? 'SSE подключён' : 'SSE переподключение...'}
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1.5 text-xs border ${
                sseConnected
                  ? 'bg-[var(--success-soft)] border-[var(--success)]/30 text-[var(--success)]'
                  : 'bg-[var(--danger-soft)] border-[var(--danger)]/30 text-[var(--danger)]'
              }`}
            >
              {sseConnected ? <Wifi className="h-3.5 w-3.5" /> : <WifiOff className="h-3.5 w-3.5" />}
              <span className="hidden sm:inline font-mono text-[11px]">SSE</span>
            </div>

            <button
              type="button"
              onClick={handleToggleTheme}
              title={
                settings.theme === 'dark'
                  ? 'Переключить на светлую бежево-зелёную тему'
                  : 'Переключить на тёмную тему Liquid Glass'
              }
              className="glass-btn rounded-xl p-2 text-primary-theme"
            >
              {settings.theme === 'dark' ? (
                <Sun className="h-4 w-4 text-amber-300" />
              ) : (
                <Moon className="h-4 w-4 text-emerald-800" />
              )}
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-[1480px] w-full mx-auto px-4 sm:px-6 py-5">
        {loading ? (
          <div className="glass-panel rounded-2xl p-12 text-center text-sm text-secondary-theme">
            Инициализация Refresher...
          </div>
        ) : activeTab === 'feed' ? (
          <FeedTab
            settings={settings}
            status={status}
            feed={feed}
            feedTotalCount={feedTotalCount}
            loadingMoreFeed={loadingMoreFeed}
            logs={logs}
            ranks={ranks}
            accounts={accounts}
            dispatchBySteamId={dispatchBySteamId}
            pinnedCard={pinnedCard}
            onPatchSettings={patchSettingsDebounced}
            onPollStreamNow={handlePollStreamNow}
            onPollRadarNow={handlePollRadarNow}
            onLookupSteamId={handleLookupSteamId}
            onClearPinned={() => setPinnedCard(null)}
            onLoadMoreFeed={handleLoadMoreFeed}
            onSendInvite={handleSendInvite}
            onSaveNote={handleSaveNote}
            onClearFeed={handleClearFeed}
            onClearLogs={handleClearLogs}
          />
        ) : activeTab === 'chats' ? (
          <ChatsTab
            chats={chats}
            accounts={accounts}
            activeChatId={activeChatId}
            messagesByChatId={messagesByChatId}
            onSelectChat={setActiveChatId}
            onMessagesLoaded={(chatId, items) =>
              setMessagesByChatId((prev) => ({ ...prev, [chatId]: items }))
            }
            onChatUpdated={upsertChatInState}
            onMessageAppended={appendMessageInState}
            onNotify={notify}
          />
        ) : activeTab === 'accounts' ? (
          <AccountsTab
            accounts={accounts}
            summary={accountsSummary}
            proxyPool={proxyPool}
            activeQrSession={activeQrSession}
            privacyJob={privacyJob}
            onPrivacyJobChange={setPrivacyJob}
            onQrSessionChange={setActiveQrSession}
            onAccountsChanged={(items, sum) => {
              setAccounts(items);
              setAccountsSummary(sum);
            }}
            onNotify={notify}
          />
        ) : activeTab === 'history' ? (
          <HistoryTab ranks={ranks} poolStats={analytics.poolStats} onNotify={notify} />
        ) : activeTab === 'analytics' ? (
          <AnalyticsTab
            analytics={analytics}
            dispatchStatus={dispatchStatus}
            onRefresh={handleRefreshAnalytics}
          />
        ) : (
          <SettingsTab
            settings={settings}
            status={status}
            proxyPool={proxyPool}
            onProxyPoolUpdated={setProxyPool}
            onSaveSettings={saveSettingsNow}
            onNotify={notify}
          />
        )}
      </main>

      {/* Toast Notification */}
      {toast && (
        <div className="fixed bottom-5 right-5 z-50 glass-panel rounded-2xl px-4 py-2.5 text-xs font-medium text-primary-theme border border-[var(--accent-border)] shadow-xl">
          {toast}
        </div>
      )}
    </div>
  );
}
