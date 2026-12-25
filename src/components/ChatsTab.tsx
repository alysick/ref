import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  ExternalLink,
  Eye,
  MessageSquare,
  RefreshCw,
  Save,
  Search,
  Send,
  Shield,
  StickyNote,
  Unlock,
  User,
  UserMinus,
  UserPlus,
  Users,
} from 'lucide-react';
import {
  DEADLOCK_APP_ID,
  formatRegionAndCountry,
  type RosterPlayer,
  type SteamAccountPublic,
  type SteamChatRecord,
  type SteamMessageRecord,
} from '@shared/types';
import {
  api,
  formatMatchAge,
  formatModeLabel,
  formatTimeClock,
  formatUsd,
} from '../api';

interface ChatsTabProps {
  chats: SteamChatRecord[];
  accounts: SteamAccountPublic[];
  activeChatId: number | null;
  messagesByChatId: Record<number, SteamMessageRecord[]>;
  onSelectChat: (chatId: number) => void;
  onMessagesLoaded: (chatId: number, messages: SteamMessageRecord[]) => void;
  onChatUpdated: (chat: SteamChatRecord) => void;
  onMessageAppended: (chat: SteamChatRecord, message: SteamMessageRecord) => void;
  onNotify: (msg: string) => void;
}

function formatSteamPresence(personaState?: number, gameId?: string | null): {
  label: string;
  className: string;
} {
  if (gameId === DEADLOCK_APP_ID) {
    return {
      label: 'В Deadlock',
      className: 'bg-[var(--accent-soft)] text-[var(--accent-strong)]',
    };
  }
  if (gameId) {
    return {
      label: `В игре #${gameId}`,
      className: 'bg-[var(--accent-soft)] text-[var(--accent-strong)]',
    };
  }
  if (personaState && personaState > 0) {
    return {
      label: 'Онлайн',
      className: 'bg-[var(--success-soft)] text-[var(--success)]',
    };
  }
  return {
    label: 'Оффлайн',
    className: 'bg-[var(--pill-bg)] text-muted-theme',
  };
}

export const ChatsTab: React.FC<ChatsTabProps> = ({
  chats,
  accounts,
  activeChatId,
  messagesByChatId,
  onSelectChat,
  onMessagesLoaded,
  onChatUpdated,
  onMessageAppended,
  onNotify,
}) => {
  const [search, setSearch] = useState('');
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [loadingMsgs, setLoadingMsgs] = useState(false);
  const [noteDraft, setNoteDraft] = useState('');
  const [savingNote, setSavingNote] = useState(false);
  const [releasingHold, setReleasingHold] = useState(false);
  const [refreshingDossier, setRefreshingDossier] = useState(false);
  const [friendBusy, setFriendBusy] = useState(false);
  const [trackBusy, setTrackBusy] = useState(false);
  const [rosterExpanded, setRosterExpanded] = useState(false);
  const [statusHistoryExpanded, setStatusHistoryExpanded] = useState(false);
  const [copiedSteamId, setCopiedSteamId] = useState(false);
  const noteFocusedRef = useRef(false);
  const noteAutoSaveRef = useRef<number | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  const filteredChats = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return chats;
    return chats.filter(
      (c) =>
        c.peerName.toLowerCase().includes(q) ||
        c.peerSteamId64.includes(q) ||
        (c.botLogin ?? '').toLowerCase().includes(q),
    );
  }, [chats, search]);

  const activeChat = useMemo(
    () => chats.find((c) => c.id === activeChatId) ?? null,
    [chats, activeChatId],
  );

  const activeMessages = activeChat ? (messagesByChatId[activeChat.id] ?? []) : [];

  useEffect(() => {
    setRosterExpanded(false);
    setStatusHistoryExpanded(false);
    setCopiedSteamId(false);
    setNoteDraft(activeChat?.note ?? '');
  }, [activeChat?.id]);

  // Real-time note sync across operators (skip overwrite while this operator is actively typing)
  useEffect(() => {
    if (!activeChat || noteFocusedRef.current) return;
    setNoteDraft(activeChat.note ?? '');
  }, [activeChat?.note]);

  useEffect(() => {
    return () => {
      if (noteAutoSaveRef.current) window.clearTimeout(noteAutoSaveRef.current);
    };
  }, []);

  useEffect(() => {
    if (!activeChat) return;
    let cancelled = false;
    setLoadingMsgs(true);
    api
      .getChatMessages(activeChat.id)
      .then((res) => {
        if (cancelled) return;
        onMessagesLoaded(activeChat.id, res.items);
        if (activeChat.unreadCount > 0) {
          void api.markChatRead(activeChat.id).then((readRes) => {
            if (!cancelled) onChatUpdated(readRes.chat);
          });
        }
      })
      .catch((err) => {
        if (!cancelled) {
          onNotify(`Ошибка загрузки чата: ${err instanceof Error ? err.message : String(err)}`);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingMsgs(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeChat?.id]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [activeMessages.length]);

  const handleSend = async () => {
    if (!activeChat || !draft.trim()) return;
    setSending(true);
    try {
      const res = await api.sendChatMessage(activeChat.id, draft);
      onMessageAppended(res.chat, res.message);
      setDraft('');
    } catch (err) {
      onNotify(`Не удалось отправить: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSending(false);
    }
  };

  const handleSaveNote = async (silent = false) => {
    if (!activeChat) return;
    setSavingNote(true);
    try {
      const updated = await api.updateChatNote(activeChat.id, noteDraft);
      onChatUpdated(updated);
      if (!silent) onNotify('Заметка диалога сохранена');
    } catch (err) {
      if (!silent) {
        onNotify(`Ошибка сохранения заметки: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      setSavingNote(false);
    }
  };

  const handleNoteChange = (nextVal: string) => {
    setNoteDraft(nextVal);
    if (!activeChat) return;
    if (noteAutoSaveRef.current) window.clearTimeout(noteAutoSaveRef.current);
    const chatId = activeChat.id;
    noteAutoSaveRef.current = window.setTimeout(() => {
      void api
        .updateChatNote(chatId, nextVal)
        .then((updated) => onChatUpdated(updated))
        .catch(() => {});
    }, 650);
  };

  const handleReleaseAccount = async () => {
    if (!activeChat) return;
    setReleasingHold(true);
    try {
      await api.releaseAccountHold(activeChat.botId);
      onNotify(`Аккаунт ${activeChat.botLogin ?? `#${activeChat.botId}`} освобождён`);
    } catch (err) {
      onNotify(`Ошибка освобождения: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setReleasingHold(false);
    }
  };

  const handleRefreshDossier = async () => {
    if (!activeChat) return;
    setRefreshingDossier(true);
    try {
      const res = await api.refreshChatDossier(activeChat.id);
      onChatUpdated(res.chat);
      onNotify('Досье игрока обновлено');
    } catch (err) {
      onNotify(`Ошибка проверки досье: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRefreshingDossier(false);
    }
  };

  const handleFriendAction = async (action: 'add' | 'remove') => {
    if (!activeChat) return;
    setFriendBusy(true);
    try {
      const res = await api.chatFriendAction(activeChat.id, action);
      onChatUpdated(res.chat);
      onNotify(action === 'add' ? 'Заявка в друзья отправлена' : 'Игрок удалён из друзей');
    } catch (err) {
      onNotify(`Ошибка действия Steam: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setFriendBusy(false);
    }
  };

  const handleToggleTrack = async () => {
    if (!activeChat) return;
    setTrackBusy(true);
    try {
      const res = await api.toggleChatTracked(activeChat.id);
      onChatUpdated(res.chat);
      onNotify(res.tracked ? 'Игрок добавлен в отслеживание' : 'Отслеживание снято');
    } catch (err) {
      onNotify(`Ошибка отслеживания: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTrackBusy(false);
    }
  };

  const handleCopySteamId = async () => {
    if (!activeChat) return;
    try {
      await navigator.clipboard.writeText(activeChat.peerSteamId64);
      setCopiedSteamId(true);
      window.setTimeout(() => setCopiedSteamId(false), 1800);
    } catch {
      onNotify(`SteamID64: ${activeChat.peerSteamId64}`);
    }
  };

  const ctx = activeChat?.matchContext ?? null;
  const botAccount = useMemo(
    () => (activeChat ? accounts.find((a) => a.id === activeChat.botId) ?? null : null),
    [accounts, activeChat?.botId],
  );
  const roster: RosterPlayer[] = Array.isArray(ctx?.roster) ? ctx.roster : [];
  const targetTeam: 0 | 1 = ctx?.team === 1 ? 1 : 0;
  const teammates = roster.filter((p) => p.team === targetTeam);
  const enemies = roster.filter((p) => p.team !== targetTeam);
  const ourPresetEntry = useMemo(() => {
    if (!ctx || roster.length === 0) return null;
    if (ctx.appliedPresetSteamId64) {
      const bySid = roster.find((p) => p.steamId64 === ctx.appliedPresetSteamId64);
      if (bySid) return bySid;
    }
    if (ctx.appliedProfile) {
      const lower = ctx.appliedProfile.trim().toLowerCase();
      return roster.find((p) => (p.personaName ?? '').trim().toLowerCase() === lower) ?? null;
    }
    return null;
  }, [ctx, roster]);
  const presence = formatSteamPresence(ctx?.personaState, ctx?.gameId);
  const statusHistory = Array.isArray(ctx?.statusHistory) ? ctx.statusHistory : [];
  const isBotOnHold = Boolean(botAccount?.hold);
  const isUnfriended =
    activeChat?.status === 'unfriended' ||
    activeChat?.status === 'access_denied' ||
    ctx?.friendRelation === 'removed';
  const isFriend = !isUnfriended && ctx?.friendRelation === 'friend';
  const isTracked = Boolean(ctx?.tracked);
  const isObscurusRank = !ctx?.rankTier || ctx.rankTier === 0 || ctx.rankColor === '#64748b';
  const playerRankLine = `${ctx?.rankName || (ctx?.rankTier ? `T${ctx.rankTier}` : 'Без ранга')} · ${ctx?.heroName || '—'}${ctx?.kills != null ? ` (${ctx.kills}/${ctx.deaths ?? 0}/${ctx.assists ?? 0})` : ''}`;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch min-h-[74vh]">
      {/* Left Column: Dialogs List */}
      <aside className="lg:col-span-3 glass-panel rounded-2xl p-3.5 flex flex-col gap-3 max-h-[78vh]">
        <div className="flex items-center justify-between px-1">
          <div className="flex items-center gap-2">
            <MessageSquare className="h-4 w-4 text-[var(--accent-strong)]" />
            <h2 className="text-sm font-semibold text-primary-theme">Диалоги Steam</h2>
          </div>
          <span className="text-xs font-mono text-muted-theme">{chats.length}</span>
        </div>

        <div className="relative">
          <Search className="h-3.5 w-3.5 text-muted-theme absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Поиск по игроку или боту..."
            className="glass-input rounded-xl pl-8 pr-3 py-1.5 text-xs w-full"
          />
        </div>

        <div className="flex-1 overflow-y-auto flex flex-col gap-1.5 pr-1">
          {filteredChats.length === 0 ? (
            <div className="text-xs text-muted-theme text-center py-10">
              Диалоги появятся после принятия заявок или входящих ЛС Steam
            </div>
          ) : (
            filteredChats.map((chat) => {
              const selected = chat.id === activeChat?.id;
              return (
                <button
                  key={chat.id}
                  type="button"
                  onClick={() => onSelectChat(chat.id)}
                  className={`w-full text-left rounded-xl p-2.5 transition-all border flex items-start gap-2.5 ${
                    selected
                      ? 'bg-[var(--accent-soft)] border-[var(--accent-border)]'
                      : 'glass-subtle hover:border-[var(--glass-border-strong)]'
                  }`}
                >
                  {chat.peerAvatar ? (
                    <img
                      src={chat.peerAvatar}
                      alt=""
                      className="h-9 w-9 rounded-lg object-cover border border-[var(--glass-border)] shrink-0"
                    />
                  ) : (
                    <div className="h-9 w-9 rounded-lg bg-[var(--pill-bg)] flex items-center justify-center text-muted-theme shrink-0">
                      <User className="h-4 w-4" />
                    </div>
                  )}

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="text-xs font-semibold text-primary-theme truncate">
                        {chat.peerName || chat.peerSteamId64}
                      </span>
                      {chat.unreadCount > 0 && (
                        <span className="rounded-full px-1.5 py-0.2 text-[10px] font-mono font-semibold bg-[var(--accent)] text-[var(--accent-contrast)] shrink-0">
                          {chat.unreadCount}
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-muted-theme truncate mt-0.5">
                      {chat.lastMessagePreview || 'Нет сообщений'}
                    </div>
                    <div className="flex items-center justify-between gap-2 text-[10px] font-mono text-muted-theme mt-1">
                      <span className="truncate">{chat.botLogin || `Bot #${chat.botId}`}</span>
                      <span>{chat.lastMessageAt ? formatTimeClock(chat.lastMessageAt) : ''}</span>
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* Center Column: Real-Time Steam DM Thread */}
      <section className="lg:col-span-6 glass-panel rounded-2xl flex flex-col max-h-[78vh] overflow-hidden">
        {!activeChat ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-2 p-8 text-center">
            <MessageSquare className="h-8 w-8 text-muted-theme opacity-60" />
            <div className="text-sm font-semibold text-primary-theme">Выберите диалог</div>
            <p className="text-xs text-muted-theme max-w-sm">
              Входящие и исходящие сообщения Steam синхронизируются в реальном времени через SSE.
            </p>
          </div>
        ) : (
          <>
            {/* Chat Header */}
            <div className="px-4 py-3 border-b border-[var(--divider)] flex items-center justify-between gap-3">
              <div className="min-w-0">
                <a
                  href={`https://steamcommunity.com/profiles/${activeChat.peerSteamId64}/`}
                  target="_blank"
                  rel="noreferrer"
                  className="text-sm font-semibold text-primary-theme hover:text-[var(--accent-strong)] inline-flex items-center gap-1.5"
                >
                  <span className="truncate">{activeChat.peerName || activeChat.peerSteamId64}</span>
                  <ExternalLink className="h-3.5 w-3.5 opacity-70 shrink-0" />
                </a>
                <div className="text-[11px] font-mono text-muted-theme">
                  Аккаунт: {activeChat.botDisplayName || activeChat.botLogin || `#${activeChat.botId}`} ·{' '}
                  {activeChat.peerSteamId64}
                </div>
              </div>
              <span
                className={`rounded-full px-2.5 py-0.5 text-[11px] ${
                  isUnfriended
                    ? 'bg-[var(--danger-soft)] text-[var(--danger)] font-medium'
                    : 'glass-subtle text-secondary-theme'
                }`}
              >
                {isUnfriended ? 'Не в друзьях' : activeChat.status}
              </span>
            </div>

            {/* Messages Scroll Area */}
            <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-2.5">
              {loadingMsgs && activeMessages.length === 0 ? (
                <div className="text-xs text-muted-theme text-center py-8">
                  Загрузка сообщений...
                </div>
              ) : activeMessages.length === 0 ? (
                <div className="text-xs text-muted-theme text-center py-8">
                  Сообщений пока нет — напишите игроку первым
                </div>
              ) : (
                activeMessages.map((msg) => {
                  const isOut = msg.direction === 'out';
                  return (
                    <div
                      key={msg.id}
                      className={`flex ${isOut ? 'justify-end' : 'justify-start'}`}
                    >
                      <div
                        className={`max-w-[82%] rounded-2xl px-3.5 py-2 text-xs leading-relaxed ${
                          isOut
                            ? 'bg-[var(--accent)] text-[var(--accent-contrast)] rounded-br-sm'
                            : 'glass-subtle text-primary-theme rounded-bl-sm'
                        }`}
                      >
                        <div className="whitespace-pre-wrap break-words">{msg.body}</div>
                        <div
                          className={`text-[10px] font-mono mt-1 text-right ${
                            isOut ? 'opacity-75' : 'text-muted-theme'
                          }`}
                        >
                          {formatTimeClock(msg.createdAt)}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
              <div ref={messagesEndRef} />
            </div>

            {/* Composer */}
            <div className="p-3 border-t border-[var(--divider)]">
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void handleSend();
                    }
                  }}
                  placeholder="Написать сообщение в Steam ЛС..."
                  className="glass-input rounded-xl px-3.5 py-2 text-xs flex-1"
                />
                <button
                  type="button"
                  disabled={sending || !draft.trim()}
                  onClick={() => void handleSend()}
                  className="glass-btn-primary rounded-xl px-4 py-2 text-xs font-medium flex items-center gap-1.5 shrink-0"
                >
                  <Send className="h-3.5 w-3.5" />
                  <span>Отправить</span>
                </button>
              </div>
            </div>
          </>
        )}
      </section>

      {/* Right Column: Full Player Dossier (No Logs Block) */}
      <aside className="lg:col-span-3 glass-panel rounded-2xl p-4 flex flex-col gap-3 max-h-[78vh] overflow-y-auto">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-primary-theme">Досье игрока</h3>
          {activeChat && (
            <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${presence.className}`}>
              {presence.label}
            </span>
          )}
        </div>

        {!activeChat ? (
          <div className="text-xs text-muted-theme py-6">
            Выберите диалог, чтобы увидеть карточку игрока, состав матча, статус Steam и инвентарь.
          </div>
        ) : (
          <>
            {/* Steam Identity + Metadata */}
            <div className="glass-subtle rounded-xl p-3 flex flex-col gap-2.5">
              <div className="flex items-center gap-3">
                {activeChat.peerAvatar ? (
                  <img
                    src={activeChat.peerAvatar}
                    alt=""
                    className="h-11 w-11 rounded-xl object-cover border border-[var(--glass-border)] shrink-0"
                  />
                ) : (
                  <div className="h-11 w-11 rounded-xl bg-[var(--pill-bg)] flex items-center justify-center text-muted-theme shrink-0">
                    <User className="h-5 w-5" />
                  </div>
                )}
                <div className="min-w-0 flex-1">
                  <a
                    href={`https://steamcommunity.com/profiles/${activeChat.peerSteamId64}/`}
                    target="_blank"
                    rel="noreferrer"
                    className="text-xs font-semibold text-primary-theme hover:text-[var(--accent-strong)] flex items-center gap-1 truncate"
                  >
                    <span className="truncate">{activeChat.peerName || activeChat.peerSteamId64}</span>
                    <ExternalLink className="h-3 w-3 shrink-0" />
                  </a>
                  <div className="flex items-center gap-1.5 mt-0.5">
                    <span className="text-[11px] font-mono text-muted-theme truncate">
                      {activeChat.peerSteamId64}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCopySteamId()}
                      title="Скопировать SteamID64"
                      className="text-muted-theme hover:text-primary-theme transition-colors shrink-0"
                    >
                      {copiedSteamId ? (
                        <Check className="h-3 w-3 text-[var(--success)]" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                    </button>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-1.5 text-[11px]">
                <div className="rounded-lg px-2 py-1 bg-[var(--pill-bg)] flex items-center justify-between gap-1">
                  <span className="text-muted-theme">Регион</span>
                  <span
                    className="font-mono text-primary-theme truncate"
                    title={formatRegionAndCountry(ctx?.region, ctx?.locCountryCode)}
                  >
                    {formatRegionAndCountry(ctx?.region, ctx?.locCountryCode)}
                  </span>
                </div>
                <div className="rounded-lg px-2 py-1 bg-[var(--pill-bg)] flex items-center justify-between gap-1">
                  <span className="text-muted-theme">Матч</span>
                  {ctx?.matchId && ctx.matchId > 0 ? (
                    <a
                      href={`https://statlocker.gg/match/${ctx.matchId}`}
                      target="_blank"
                      rel="noreferrer"
                      className="font-mono text-[var(--accent-strong)] hover:underline truncate inline-flex items-center gap-0.5"
                    >
                      <span>#{ctx.matchId}</span>
                      <ExternalLink className="h-2.5 w-2.5 shrink-0" />
                    </a>
                  ) : (
                    <span className="font-mono text-muted-theme">—</span>
                  )}
                </div>
              </div>

              {/* Steam Status History */}
              {statusHistory.length > 0 && (
                <div className="border-t border-[var(--divider)] pt-2">
                  <button
                    type="button"
                    onClick={() => setStatusHistoryExpanded((v) => !v)}
                    className="w-full flex items-center justify-between text-[11px] text-muted-theme hover:text-primary-theme"
                  >
                    <span>История статусов ({statusHistory.length})</span>
                    {statusHistoryExpanded ? (
                      <ChevronUp className="h-3 w-3" />
                    ) : (
                      <ChevronDown className="h-3 w-3" />
                    )}
                  </button>
                  {statusHistoryExpanded && (
                    <div className="mt-1.5 flex flex-col gap-1 text-[10px] font-mono">
                      {statusHistory.map((h, i) => (
                        <div key={`${h.at}-${i}`} className="flex items-center justify-between gap-2 text-secondary-theme">
                          <span className="font-sans truncate">{h.label}</span>
                          <span className="text-muted-theme shrink-0">{formatTimeClock(h.at)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Quick Actions */}
              <div className="flex flex-wrap gap-1.5 pt-1 border-t border-[var(--divider)]">
                {isUnfriended ? (
                  <div className="flex-1 flex flex-wrap items-center gap-1.5">
                    <span className="rounded-lg px-2.5 py-1 text-[11px] font-medium bg-[var(--danger-soft)] text-[var(--danger)]">
                      Не в друзьях
                    </span>
                    <button
                      type="button"
                      disabled={releasingHold}
                      onClick={() => void handleReleaseAccount()}
                      className="glass-btn rounded-lg px-2.5 py-1 text-[11px] font-medium flex-1 flex items-center justify-center gap-1"
                    >
                      <Unlock className="h-3 w-3" />
                      <span>{releasingHold ? '...' : 'Освободить аккаунт'}</span>
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={friendBusy}
                    onClick={() => void handleFriendAction(isFriend ? 'remove' : 'add')}
                    className="glass-btn rounded-lg px-2.5 py-1 text-[11px] font-medium flex-1 flex items-center justify-center gap-1"
                  >
                    {isFriend ? (
                      <>
                        <UserMinus className="h-3 w-3 text-[var(--danger)]" />
                        <span>Удалить из друзей</span>
                      </>
                    ) : (
                      <>
                        <UserPlus className="h-3 w-3 text-[var(--accent-strong)]" />
                        <span>В друзья</span>
                      </>
                    )}
                  </button>
                )}
                <button
                  type="button"
                  disabled={trackBusy}
                  onClick={() => void handleToggleTrack()}
                  className={`rounded-lg px-2.5 py-1 text-[11px] font-medium border flex items-center justify-center gap-1 transition-colors ${
                    isTracked
                      ? 'bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--accent-strong)]'
                      : 'glass-btn text-secondary-theme'
                  }`}
                >
                  <Eye className="h-3 w-3" />
                  <span>{isTracked ? 'Отслеживается' : 'Отслеживать'}</span>
                </button>
              </div>
            </div>

            {/* Our Account / Match Context */}
            <div className="glass-subtle rounded-xl p-3 flex flex-col gap-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] uppercase tracking-wider text-muted-theme font-semibold">
                  Наш аккаунт
                </span>
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                    isBotOnHold
                      ? 'bg-[var(--warn-soft)] text-[var(--warn)]'
                      : botAccount?.status === 'online'
                        ? 'bg-[var(--success-soft)] text-[var(--success)]'
                        : 'bg-[var(--pill-bg)] text-muted-theme'
                  }`}
                >
                  {isBotOnHold
                    ? 'На стопе'
                    : botAccount?.status === 'online'
                      ? 'Активен'
                      : botAccount?.status || '—'}
                </span>
              </div>

              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-theme">Аккаунт</span>
                <span className="text-primary-theme font-medium truncate">
                  {ctx?.appliedProfile || activeChat.botDisplayName || activeChat.botLogin || `Bot #${activeChat.botId}`}
                </span>
              </div>

              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-theme">Герой / KDA бота</span>
                <span className="font-mono text-primary-theme truncate">
                  {ctx?.appliedPresetHeroName || ourPresetEntry?.heroName || '—'}{' '}
                  {ctx?.appliedPresetKills != null
                    ? `(${ctx.appliedPresetKills}/${ctx.appliedPresetDeaths ?? 0}/${ctx.appliedPresetAssists ?? 0})`
                    : ourPresetEntry
                      ? `(${ourPresetEntry.kills}/${ourPresetEntry.deaths}/${ourPresetEntry.assists})`
                      : ''}
                </span>
              </div>

              <div className="flex items-start justify-between gap-2">
                <span className="text-muted-theme shrink-0">Игрок (ранг / KDA)</span>
                <span
                  className={`font-mono text-[11px] flex items-start justify-end gap-1 text-right break-words whitespace-normal leading-snug max-w-[65%] ${
                    isObscurusRank ? 'rank-obscurus-text' : ''
                  }`}
                  style={isObscurusRank ? undefined : { color: ctx?.rankColor || 'var(--text-primary)' }}
                  title={playerRankLine}
                >
                  <Shield className="h-3 w-3 shrink-0 mt-0.5" />
                  <span className="break-words">{playerRankLine}</span>
                </span>
              </div>

              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="text-muted-theme">
                  {ctx?.matchMode ? formatModeLabel(ctx.matchMode) : '—'}
                </span>
                <span className="text-secondary-theme flex items-center gap-1">
                  <Clock className="h-3 w-3 text-muted-theme" />
                  {ctx?.matchEndTimeMs ? formatMatchAge(ctx.matchEndTimeMs) : '—'}
                </span>
              </div>

              <div className="flex items-center gap-1.5 pt-1 border-t border-[var(--divider)]">
                <button
                  type="button"
                  disabled={refreshingDossier}
                  onClick={() => void handleRefreshDossier()}
                  className="glass-btn rounded-xl px-2.5 py-1.5 text-[11px] font-medium flex-1 flex items-center justify-center gap-1"
                >
                  <RefreshCw className={`h-3 w-3 ${refreshingDossier ? 'animate-spin' : ''}`} />
                  <span>Проверить</span>
                </button>
                <button
                  type="button"
                  disabled={releasingHold}
                  onClick={() => void handleReleaseAccount()}
                  className="glass-btn rounded-xl px-2.5 py-1.5 text-[11px] font-medium flex-1 flex items-center justify-center gap-1"
                >
                  <Unlock className="h-3 w-3" />
                  <span>{releasingHold ? '...' : 'Освободить аккаунт'}</span>
                </button>
              </div>
            </div>

            {/* Expandable Match Roster (12) */}
            <div className="glass-subtle rounded-xl p-3 flex flex-col gap-2 text-xs">
              <button
                type="button"
                onClick={() => setRosterExpanded((v) => !v)}
                className="w-full flex items-center justify-between gap-2"
              >
                <span className="text-[11px] uppercase tracking-wider text-muted-theme font-semibold inline-flex items-center gap-1.5">
                  <Users className="h-3.5 w-3.5" />
                  <span>Состав матча ({roster.length || 12})</span>
                </span>
                {rosterExpanded ? (
                  <ChevronUp className="h-3.5 w-3.5 text-muted-theme" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5 text-muted-theme" />
                )}
              </button>

              {rosterExpanded && (
                roster.length === 0 ? (
                  <div className="text-[11px] text-muted-theme pt-1">
                    Состав не загружен — нажмите «Проверить» выше для догрузки метаданных матча.
                  </div>
                ) : (
                  <div className="flex flex-col gap-2.5 pt-1 border-t border-[var(--divider)]">
                    {[
                      { label: `Тиммейты (${teammates.length})`, items: teammates },
                      { label: `Соперники (${enemies.length})`, items: enemies },
                    ].map((group) => (
                      <div key={group.label} className="flex flex-col gap-1">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-theme">
                          {group.label}
                        </div>
                        {group.items.map((p) => {
                          const isPeer = p.steamId64 === activeChat.peerSteamId64;
                          const isOurBot =
                            Boolean(ourPresetEntry) && p.accountId === ourPresetEntry!.accountId;
                          return (
                            <div
                              key={p.accountId}
                              className={`flex items-center justify-between gap-1.5 rounded-lg px-2 py-1 text-[11px] ${
                                isPeer
                                  ? 'bg-[var(--accent-soft)] border border-[var(--accent-border)]'
                                  : isOurBot
                                    ? 'bg-[var(--success-soft)]'
                                    : ''
                              }`}
                            >
                              <div className="flex items-center gap-1.5 min-w-0">
                                {p.heroIcon ? (
                                  <img
                                    src={p.heroIcon}
                                    alt={p.heroName}
                                    className="h-4 w-4 rounded object-cover shrink-0"
                                  />
                                ) : (
                                  <span className="h-4 w-4 rounded bg-white/10 inline-flex items-center justify-center text-[9px] shrink-0">
                                    ?
                                  </span>
                                )}
                                <a
                                  href={`https://steamcommunity.com/profiles/${p.steamId64}/`}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="truncate text-primary-theme hover:text-[var(--accent-strong)]"
                                >
                                  {p.personaName || `ID ${p.accountId}`}
                                </a>
                              </div>
                              <div className="flex items-center gap-1.5 shrink-0 font-mono text-[10px]">
                                <span className="text-muted-theme max-w-[68px] truncate">
                                  {p.heroName}
                                </span>
                                <span className="text-secondary-theme">
                                  {p.kills}/{p.deaths}/{p.assists}
                                </span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                )
              )}
            </div>

            {/* Inventory Breakdown */}
            <div className="glass-subtle rounded-xl p-3 flex flex-col gap-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-[11px] uppercase tracking-wider text-muted-theme font-semibold">
                  Инвентарь Steam
                </span>
                <span className="font-mono font-bold text-[var(--success)]">
                  {formatUsd(ctx?.totalUsd ?? 0)}
                </span>
              </div>
              <div className="grid grid-cols-3 gap-1.5 text-center font-mono text-[11px]">
                <div className="rounded-lg py-1.5 bg-[var(--pill-bg)]">
                  <div className="text-[10px] text-muted-theme">CS2</div>
                  <div className="text-primary-theme font-semibold">{formatUsd(ctx?.cs2Usd ?? 0)}</div>
                </div>
                <div className="rounded-lg py-1.5 bg-[var(--pill-bg)]">
                  <div className="text-[10px] text-muted-theme">Dota 2</div>
                  <div className="text-primary-theme font-semibold">{formatUsd(ctx?.dotaUsd ?? 0)}</div>
                </div>
                <div className="rounded-lg py-1.5 bg-[var(--pill-bg)]">
                  <div className="text-[10px] text-muted-theme">Rust</div>
                  <div className="text-primary-theme font-semibold">{formatUsd(ctx?.rustUsd ?? 0)}</div>
                </div>
              </div>
            </div>

            {/* Real-Time Synced Operator Notes */}
            <div className="flex flex-col gap-2">
              <label className="text-[11px] uppercase tracking-wider text-muted-theme font-semibold flex items-center justify-between gap-1.5">
                <span className="inline-flex items-center gap-1.5">
                  <StickyNote className="h-3.5 w-3.5" />
                  <span>Заметка</span>
                </span>
                <span className="text-[10px] font-normal normal-case text-muted-theme">
                  {savingNote ? 'Синхронизация...' : 'Live SSE'}
                </span>
              </label>
              <textarea
                rows={3}
                value={noteDraft}
                onFocus={() => {
                  noteFocusedRef.current = true;
                }}
                onBlur={() => {
                  noteFocusedRef.current = false;
                }}
                onChange={(e) => handleNoteChange(e.target.value)}
                placeholder="Общая заметка операторов по игроку..."
                className="glass-input rounded-xl p-2.5 text-xs w-full"
              />
              <button
                type="button"
                disabled={savingNote || noteDraft === (activeChat.note ?? '')}
                onClick={() => void handleSaveNote(false)}
                className="glass-btn rounded-xl px-3 py-1.5 text-xs font-medium flex items-center justify-center gap-1.5"
              >
                <Save className="h-3.5 w-3.5" />
                <span>Сохранить заметку</span>
              </button>
            </div>
          </>
        )}
      </aside>
    </div>
  );
};
