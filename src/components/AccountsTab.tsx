import React, { useEffect, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  ExternalLink,
  KeyRound,
  Lock,
  Power,
  QrCode,
  RefreshCw,
  RotateCcw,
  Save,
  Shield,
  StickyNote,
  Trash2,
  Unlock,
  Upload,
  UserCheck,
} from 'lucide-react';
import type {
  ProxyPoolSnapshot,
  QrSessionState,
  StealthPrivacyJobStatus,
  SteamAccountPoolSummary,
  SteamAccountPublic,
  SteamAccountStatus,
} from '@shared/types';
import { api, formatRemainingDuration } from '../api';

interface AccountsTabProps {
  accounts: SteamAccountPublic[];
  summary: SteamAccountPoolSummary;
  proxyPool: ProxyPoolSnapshot;
  activeQrSession: QrSessionState | null;
  privacyJob: StealthPrivacyJobStatus | null;
  onPrivacyJobChange: (job: StealthPrivacyJobStatus | null) => void;
  onQrSessionChange: (session: QrSessionState | null) => void;
  onAccountsChanged: (items: SteamAccountPublic[], summary: SteamAccountPoolSummary) => void;
  onNotify: (msg: string) => void;
}

const STATUS_META: Record<SteamAccountStatus, { label: string; dot: string; badge: string }> = {
  online: {
    label: 'Онлайн',
    dot: 'var(--success)',
    badge: 'bg-[var(--success-soft)] text-[var(--success)]',
  },
  connecting: {
    label: 'Переподключение...',
    dot: 'var(--accent-strong)',
    badge: 'bg-[var(--accent-soft)] text-[var(--accent-strong)]',
  },
  cooldown: {
    label: 'В КД',
    dot: 'var(--warn)',
    badge: 'bg-[var(--warn-soft)] text-[var(--warn)]',
  },
  error: {
    label: 'Ошибка',
    dot: 'var(--danger)',
    badge: 'bg-[var(--danger-soft)] text-[var(--danger)]',
  },
  qr_pending: {
    label: 'Ожидание QR',
    dot: 'var(--accent)',
    badge: 'bg-[var(--accent-soft)] text-[var(--accent-strong)]',
  },
  offline: {
    label: 'Оффлайн',
    dot: '#64748b',
    badge: 'bg-[var(--pill-bg)] text-muted-theme',
  },
};

function AccountCard({
  account,
  proxyPool,
  onUpdated,
  onDeleted,
  onNotify,
}: {
  account: SteamAccountPublic;
  proxyPool: ProxyPoolSnapshot;
  onUpdated: (acc: SteamAccountPublic, summary: SteamAccountPoolSummary) => void;
  onDeleted: (id: number, summary: SteamAccountPoolSummary) => void;
  onNotify: (msg: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [noteDraft, setNoteDraft] = useState(account.note ?? '');
  const [proxyDraft, setProxyDraft] = useState(account.proxyUrl ?? '');
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    setProxyDraft(account.proxyUrl ?? '');
  }, [account.proxyUrl]);
  const [totpState, setTotpState] = useState<{ code: string; secondsRemaining: number } | null>(
    null,
  );
  const [copiedTotp, setCopiedTotp] = useState(false);

  const now = Date.now();
  const isCooling = account.cooldownUntil > now || account.status === 'cooldown';
  const isAvatarCooling = account.avatarCooldownUntil > now;
  const avatarCdMin = isAvatarCooling
    ? Math.max(1, Math.ceil((account.avatarCooldownUntil - now) / 60_000))
    : 0;
  const connError = account.lastConnectionError || account.stats.lastError || null;
  const privacyError = account.privacyLastError || account.inventoryPrivacyError || null;
  const isReconnecting = busy === 'proxy' || busy === 'reconnect' || account.status === 'connecting';
  const isWaitingWebSession =
    !isReconnecting && account.status === 'online' && account.hasWebSession === false;
  const meta = isReconnecting
    ? STATUS_META.connecting
    : (STATUS_META[account.status] ?? STATUS_META.offline);

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    try {
      await fn();
    } catch (err) {
      onNotify(`Ошибка (${account.login}): ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(null);
    }
  };

  const handleTotp = async () => {
    await runAction('totp', async () => {
      const res = await api.getAccountTotp(account.id);
      setTotpState(res);
      setCopiedTotp(false);
    });
  };

  const handleCopyTotp = async () => {
    if (!totpState) return;
    try {
      await navigator.clipboard.writeText(totpState.code);
      setCopiedTotp(true);
      setTimeout(() => setCopiedTotp(false), 1800);
    } catch {
      onNotify(`Код 2FA: ${totpState.code}`);
    }
  };

  return (
    <article className="glass-card rounded-2xl p-4 sm:p-5 flex flex-col gap-3.5">
      {/* Header: Status, Identity, 24h Quota */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span
              className="h-2.5 w-2.5 rounded-full shrink-0"
              style={{ backgroundColor: meta.dot }}
            />
            <span className="font-semibold text-sm text-primary-theme truncate">
              {account.displayName || account.login}
            </span>
            <span className="text-xs font-mono text-muted-theme">({account.login})</span>
            <span
              className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${meta.badge}`}
              title={
                (isReconnecting || account.status === 'error') && connError
                  ? connError
                  : undefined
              }
            >
              {meta.label}
            </span>
            {isWaitingWebSession && (
              <span
                className="rounded-full px-2 py-0.5 text-[11px] bg-[var(--accent-soft)] text-[var(--accent-strong)]"
                title={connError || undefined}
              >
                Переподключение...
              </span>
            )}
            {isAvatarCooling && (
              <span
                className="rounded-full px-2 py-0.5 text-[11px] bg-[var(--warn-soft)] text-[var(--warn)] font-medium font-mono"
                title="Кулдаун загрузки аватара после HTTP 429 (снимается кнопкой «Сбросить паузу»)"
              >
                КД аватара: {avatarCdMin} мин
              </span>
            )}
            {account.hasMaFile && (
              <span className="rounded-full px-2 py-0.5 text-[11px] glass-subtle text-secondary-theme font-mono">
                SDA
              </span>
            )}
            {account.inventoryPrivacyStatus === 'hidden' ? (
              <span
                className="rounded-full px-2 py-0.5 text-[11px] bg-[var(--success-soft)] text-[var(--success)] font-medium"
                title={
                  account.privacyAppliedAt > 0
                    ? `Скрыт: ${new Date(account.privacyAppliedAt).toLocaleString('ru-RU')}`
                    : 'Инвентарь скрыт'
                }
              >
                Инвентарь: скрыт
              </span>
            ) : account.inventoryPrivacyStatus === 'public' ? (
              <span className="rounded-full px-2 py-0.5 text-[11px] bg-[var(--warn-soft)] text-[var(--warn)] font-medium">
                Инвентарь: открыт
              </span>
            ) : account.inventoryPrivacyStatus === 'error' ? (
              <span
                className="rounded-full px-2 py-0.5 text-[11px] bg-[var(--danger-soft)] text-[var(--danger)] font-medium"
                title={privacyError || 'Ошибка синхронизации приватности'}
              >
                Инвентарь: ошибка
              </span>
            ) : (
              <span className="rounded-full px-2 py-0.5 text-[11px] glass-subtle text-muted-theme">
                Инвентарь: не проверен
              </span>
            )}
          </div>

          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-theme font-mono">
            {account.steamId64 ? (
              <a
                href={`https://steamcommunity.com/profiles/${account.steamId64}/`}
                target="_blank"
                rel="noreferrer"
                className="hover:text-[var(--accent-strong)] inline-flex items-center gap-1"
              >
                <span>{account.steamId64}</span>
                <ExternalLink className="h-3 w-3 opacity-70" />
              </a>
            ) : (
              <span>SteamID не определён</span>
            )}
            <span>·</span>
            <span>Прокси: {account.maskedProxyUrl || 'без прокси'}</span>
          </div>
        </div>

        {/* 24h Sent Quota */}
        <div className="glass-subtle rounded-xl px-3 py-1.5 text-right shrink-0">
          <div className="text-xs font-mono font-semibold text-primary-theme">
            {account.sentLast24h} / {account.maxPer24h}
          </div>
          <div className="text-[10px] text-muted-theme">заявок / 24ч</div>
        </div>
      </div>

      {/* Hold & Cooldown Banners */}
      {(account.hold || isCooling || connError) && (
        <div className="flex flex-col gap-1.5 text-xs">
          {account.hold && (
            <div className="rounded-xl px-3 py-2 bg-[var(--accent-soft)] border border-[var(--accent-border)] flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-primary-theme flex-wrap">
                <UserCheck className="h-3.5 w-3.5 text-[var(--accent-strong)]" />
                <span>
                  {account.hold.state === 'accepted' || account.hold.status === 'accepted'
                    ? 'Закреплён (принял):'
                    : 'В холде:'}{' '}
                  <strong>{account.hold.peerName || account.hold.peerSteamId64}</strong>
                </span>
                {(account.hold.state === 'accepted' || account.hold.status === 'accepted') && (
                  <span className="rounded-md px-1.5 py-0.5 text-[10px] font-medium bg-[var(--accent)] text-[var(--accent-contrast)]">
                    На стопе до ручного освобождения
                  </span>
                )}
              </div>
              {account.hold.state !== 'accepted' &&
                account.hold.status !== 'accepted' &&
                account.hold.expiresAt &&
                account.hold.expiresAt > now && (
                  <span className="font-mono text-[11px] text-secondary-theme">
                    до {formatRemainingDuration(account.hold.expiresAt, now)}
                  </span>
                )}
            </div>
          )}

          {isCooling && (
            <div className="rounded-xl px-3 py-2 bg-[var(--warn-soft)] text-[var(--warn)] flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-1.5">
                <Clock className="h-3.5 w-3.5" />
                <span>КД: {account.cooldownReason || 'Лимит Steam'}</span>
              </span>
              {account.cooldownUntil > now && (
                <span className="font-mono text-[11px]">
                  {formatRemainingDuration(account.cooldownUntil, now)}
                </span>
              )}
            </div>
          )}

          {connError && !isCooling && (
            <div
              className={`rounded-xl px-3 py-1.5 text-[11px] font-mono break-words ${
                isReconnecting
                  ? 'bg-[var(--accent-soft)] text-[var(--accent-strong)]'
                  : 'bg-[var(--danger-soft)] text-[var(--danger)]'
              }`}
              title={connError}
            >
              {connError}
            </div>
          )}
        </div>
      )}

      {/* Action Buttons Row */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={busy === 'toggle'}
          onClick={() =>
            void runAction('toggle', async () => {
              const res = await api.toggleAccount(account.id, !account.enabled);
              onUpdated(res.account, res.summary);
            })
          }
          className={`rounded-xl px-3 py-1.5 text-xs font-medium flex items-center gap-1.5 border transition-colors ${
            account.enabled
              ? 'bg-[var(--success-soft)] border-[var(--success)]/30 text-[var(--success)]'
              : 'glass-btn text-secondary-theme'
          }`}
        >
          <Power className="h-3.5 w-3.5" />
          <span>{account.enabled ? 'ВКЛ' : 'ВЫКЛ'}</span>
        </button>

        <button
          type="button"
          disabled={busy === 'totp' || !account.hasSharedSecret}
          onClick={() => void handleTotp()}
          className="glass-btn rounded-xl px-3 py-1.5 text-xs font-medium flex items-center gap-1.5"
          title={
            account.hasSharedSecret
              ? 'Сгенерировать разовый код Steam Guard'
              : 'У аккаунта нет shared_secret (.maFile)'
          }
        >
          <KeyRound className="h-3.5 w-3.5" />
          <span>Код 2FA</span>
        </button>

        <button
          type="button"
          disabled={busy === 'reset'}
          onClick={() =>
            void runAction('reset', async () => {
              const res = await api.resetAccountCooldown(account.id);
              onUpdated(res.account, res.summary);
              onNotify(`Пауза сброшена для ${account.login}`);
            })
          }
          className="glass-btn rounded-xl px-3 py-1.5 text-xs font-medium flex items-center gap-1.5"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          <span>Сбросить паузу</span>
        </button>

        <button
          type="button"
          disabled={busy === 'release' || !account.hold}
          onClick={() =>
            void runAction('release', async () => {
              const res = await api.releaseAccountHold(account.id);
              onUpdated(res.account, res.summary);
              onNotify(`Аккаунт ${account.login} освобождён`);
            })
          }
          className="glass-btn rounded-xl px-3 py-1.5 text-xs font-medium flex items-center gap-1.5"
        >
          <Unlock className="h-3.5 w-3.5" />
          <span>Освободить</span>
        </button>

        <button
          type="button"
          disabled={busy === 'reconnect'}
          onClick={() =>
            void runAction('reconnect', async () => {
              const res = await api.reconnectAccount(account.id);
              onUpdated(res.account, res.summary);
            })
          }
          className="glass-btn rounded-xl px-2.5 py-1.5 text-xs flex items-center gap-1"
          title="Переподключить сессию Steam"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${busy === 'reconnect' ? 'animate-spin' : ''}`} />
        </button>

        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="ml-auto glass-btn rounded-xl px-3 py-1.5 text-xs flex items-center gap-1.5 text-secondary-theme"
        >
          <span>Настройки, прокси и приватность</span>
          {expanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
        </button>
      </div>

      {/* Inline TOTP Result Strip */}
      {totpState && (
        <div className="glass-subtle rounded-xl px-3 py-2 flex items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2">
            <span className="text-muted-theme">Steam Guard 2FA:</span>
            <span className="font-mono text-base font-bold tracking-widest text-[var(--accent-strong)]">
              {totpState.code}
            </span>
            <span className="text-[11px] text-muted-theme font-mono">
              ({totpState.secondsRemaining}с)
            </span>
          </div>
          <button
            type="button"
            onClick={() => void handleCopyTotp()}
            className="glass-btn rounded-lg px-2.5 py-1 text-xs flex items-center gap-1"
          >
            {copiedTotp ? <Check className="h-3 w-3 text-[var(--success)]" /> : <Copy className="h-3 w-3" />}
            <span>{copiedTotp ? 'Скопировано' : 'Копировать'}</span>
          </button>
        </div>
      )}

      {/* Note Row */}
      <div className="flex items-center gap-2">
        <StickyNote className="h-3.5 w-3.5 text-muted-theme shrink-0" />
        <input
          type="text"
          value={noteDraft}
          onChange={(e) => setNoteDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              void runAction('note', async () => {
                const res = await api.updateAccount(account.id, { note: noteDraft });
                onUpdated(res.account, res.summary);
                onNotify('Заметка сохранена');
              });
            }
          }}
          placeholder="Заметка по аккаунту..."
          className="glass-input rounded-lg px-2.5 py-1 text-xs flex-1 min-w-0"
        />
        <button
          type="button"
          disabled={busy === 'note' || noteDraft === (account.note ?? '')}
          onClick={() =>
            void runAction('note', async () => {
              const res = await api.updateAccount(account.id, { note: noteDraft });
              onUpdated(res.account, res.summary);
              onNotify('Заметка сохранена');
            })
          }
          className="glass-btn rounded-lg px-2.5 py-1 text-xs flex items-center gap-1 shrink-0"
        >
          <Save className="h-3 w-3" />
          <span>Сохранить</span>
        </button>
      </div>

      {/* Collapsible Advanced: Proxy, Privacy & Stats */}
      {expanded && (
        <div className="glass-subtle rounded-xl p-3.5 flex flex-col gap-3 border-t border-[var(--divider)]">
          <div className="flex flex-col gap-1.5">
            <label className="text-[11px] font-medium text-muted-theme">
              Назначенный прокси (HTTP / HTTPS / SOCKS5)
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={proxyDraft}
                onChange={(e) => setProxyDraft(e.target.value)}
                placeholder="http://user:pass@host:port или socks5://..."
                className="glass-input rounded-lg px-2.5 py-1.5 text-xs font-mono flex-1 min-w-[220px]"
              />
              {proxyPool.proxies.length > 0 && (
                <select
                  value=""
                  onChange={(e) => {
                    if (e.target.value) setProxyDraft(e.target.value);
                  }}
                  className="glass-input rounded-lg px-2.5 py-1.5 text-xs"
                >
                  <option value="">Выбрать из пула...</option>
                  {proxyPool.proxies.map((p) => (
                    <option key={p.url} value={p.url}>
                      {p.maskedUrl} ({p.status})
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                disabled={busy === 'proxy'}
                onClick={() =>
                  void runAction('proxy', async () => {
                    const res = await api.updateAccount(account.id, {
                      proxyUrl: proxyDraft.trim() || null,
                    });
                    onUpdated(res.account, res.summary);
                    onNotify(
                      res.account.hasWebSession
                        ? `Прокси и webSession обновлены для ${account.login}`
                        : `Прокси обновлён для ${account.login} (переподключение...)`,
                    );
                  })
                }
                className="glass-btn-primary rounded-lg px-3 py-1.5 text-xs font-medium inline-flex items-center gap-1.5"
              >
                {busy === 'proxy' && <RefreshCw className="h-3 w-3 animate-spin" />}
                <span>{busy === 'proxy' ? 'Переподключение...' : 'Применить прокси'}</span>
              </button>
              {account.proxyUrl && (
                <button
                  type="button"
                  disabled={busy === 'proxy'}
                  onClick={() =>
                    void runAction('proxy', async () => {
                      setProxyDraft('');
                      const res = await api.updateAccount(account.id, { proxyUrl: null });
                      onUpdated(res.account, res.summary);
                      onNotify(`Прокси сброшен для ${account.login} (прямое подключение)`);
                    })
                  }
                  className="glass-btn rounded-lg px-3 py-1.5 text-xs font-medium text-[var(--warn)]"
                >
                  Сбросить прокси
                </button>
              )}
            </div>
          </div>

          {account.inventoryPrivacyStatus === 'error' && privacyError && (
            <div className="rounded-lg px-3 py-2 bg-[var(--danger-soft)] text-[var(--danger)] text-[11px] font-mono break-words">
              Ошибка приватности: {privacyError}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--divider)]">
            <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono text-muted-theme">
              <span>Заявок: {account.stats.friendRequestsSent}</span>
              <span>Принято: {account.stats.friendsAccepted}</span>
              <span>Вх/Исх ЛС: {account.stats.messagesReceived}/{account.stats.messagesSent}</span>
              <span>Ротаций прокси: {account.stats.proxyRotations}</span>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy === 'privacy'}
                onClick={() =>
                  void runAction('privacy', async () => {
                    await api.applyAccountPrivacy(account.id);
                    onNotify(`Приватность применена для ${account.login}`);
                  })
                }
                className="glass-btn rounded-lg px-3 py-1.5 text-xs font-medium flex items-center gap-1.5"
              >
                <Lock className="h-3.5 w-3.5" />
                <span>Настроить приватность</span>
              </button>

              <button
                type="button"
                disabled={busy === 'delete'}
                onClick={() =>
                  void runAction('delete', async () => {
                    const res = await api.deleteAccount(account.id);
                    onDeleted(account.id, res.summary);
                    onNotify(`Аккаунт ${account.login} удалён`);
                  })
                }
                className="glass-btn rounded-lg px-2.5 py-1.5 text-xs text-[var(--danger)] flex items-center gap-1"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>Удалить</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </article>
  );
}

export const AccountsTab: React.FC<AccountsTabProps> = ({
  accounts,
  summary,
  proxyPool,
  activeQrSession,
  privacyJob,
  onPrivacyJobChange,
  onQrSessionChange,
  onAccountsChanged,
  onNotify,
}) => {
  const [importOpen, setImportOpen] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [credentialsText, setCredentialsText] = useState('');
  const [maFiles, setMaFiles] = useState<Array<{ name: string; content: string }>>([]);
  const [autoConnect, setAutoConnect] = useState(true);
  const [importing, setImporting] = useState(false);

  const [qrProxy, setQrProxy] = useState('');
  const [startingQr, setStartingQr] = useState(false);

  const [startingPrivacyJob, setStartingPrivacyJob] = useState(false);
  const [privacyErrorsOpen, setPrivacyErrorsOpen] = useState(false);

  const alreadyConfiguredCount = accounts.filter((a) => a.privacyAppliedAt > 0).length;
  const isPrivacyRunning = Boolean(privacyJob?.running) || startingPrivacyJob;
  const privacyTargetCount = privacyJob
    ? Math.max(0, privacyJob.total - privacyJob.alreadyDone - privacyJob.skippedOffline)
    : 0;
  const privacyPercent =
    privacyJob && privacyTargetCount > 0
      ? Math.min(100, Math.round((privacyJob.processed / privacyTargetCount) * 100))
      : privacyJob && !privacyJob.running
        ? 100
        : 0;

  // Fallback status poll while background privacy job is running (complements real-time SSE)
  useEffect(() => {
    if (!privacyJob?.running) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void api
        .getPrivacyJobStatus()
        .then((next) => {
          if (!cancelled) onPrivacyJobChange(next);
        })
        .catch(() => {});
    }, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [privacyJob?.running, onPrivacyJobChange]);

  const handleApplyPrivacyAll = async (force = false) => {
    setStartingPrivacyJob(true);
    try {
      const job = await api.applyAllAccountsPrivacy({ force });
      onPrivacyJobChange(job);
      setPrivacyErrorsOpen(false);
      if (job.running) {
        onNotify(
          `Фоновая настройка приватности запущена (к обработке: ${Math.max(0, job.total - job.alreadyDone - job.skippedOffline)}, уже готово: ${job.alreadyDone})`,
        );
      } else {
        onNotify(
          job.statusMessage ||
            `Приватность и «Невидимка»: обновлено ${job.updated}, уже готово ${job.alreadyDone}, оффлайн ${job.skippedOffline}`,
        );
      }
    } catch (err) {
      onNotify(`Ошибка массовой приватности: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setStartingPrivacyJob(false);
    }
  };

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    if (files.length === 0) return;
    const loaded: Array<{ name: string; content: string }> = [];
    for (const file of files) {
      const text = await file.text();
      loaded.push({ name: file.name, content: text });
    }
    setMaFiles((prev) => [...prev, ...loaded]);
    e.target.value = '';
  };

  const handleImport = async () => {
    if (!credentialsText.trim() && maFiles.length === 0) return;
    setImporting(true);
    try {
      const res = await api.importAccounts({
        credentialsText,
        maFiles,
        autoConnect,
      });
      const listRes = await api.listAccounts();
      onAccountsChanged(listRes.items, listRes.summary);
      setCredentialsText('');
      setMaFiles([]);
      setImportOpen(false);
      onNotify(`Импортировано аккаунтов: ${res.imported}`);
    } catch (err) {
      onNotify(`Ошибка импорта: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setImporting(false);
    }
  };

  const handleStartQr = async () => {
    setStartingQr(true);
    try {
      const session = await api.startQrLogin({ proxyUrl: qrProxy || undefined });
      onQrSessionChange(session);
    } catch (err) {
      onNotify(`Ошибка запуска QR: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setStartingQr(false);
    }
  };

  const handleAccountUpdated = (updated: SteamAccountPublic, nextSummary: SteamAccountPoolSummary) => {
    const exists = accounts.some((a) => a.id === updated.id);
    const nextList = exists
      ? accounts.map((a) => (a.id === updated.id ? updated : a))
      : [...accounts, updated];
    onAccountsChanged(nextList, nextSummary);
  };

  const handleAccountDeleted = (deletedId: number, nextSummary: SteamAccountPoolSummary) => {
    onAccountsChanged(
      accounts.filter((a) => a.id !== deletedId),
      nextSummary,
    );
  };

  return (
    <div className="flex flex-col gap-5">
      {/* Pool KPI Summary Strip */}
      <section className="grid grid-cols-2 sm:grid-cols-5 gap-3">
        {[
          { label: 'Всего', value: summary.total, tone: 'text-primary-theme' },
          { label: 'Онлайн', value: summary.online, tone: 'text-[var(--success)]' },
          { label: 'Свободно', value: summary.free, tone: 'text-[var(--accent-strong)]' },
          { label: 'В холде', value: summary.inHold, tone: 'text-primary-theme' },
          { label: 'В КД', value: summary.inCooldown, tone: 'text-[var(--warn)]' },
        ].map((tile) => (
          <div key={tile.label} className="glass-panel rounded-2xl p-4 flex flex-col gap-1">
            <span className="text-[11px] uppercase tracking-wider text-muted-theme">
              {tile.label}
            </span>
            <span className={`text-2xl font-bold font-mono ${tile.tone}`}>{tile.value}</span>
          </div>
        ))}
      </section>

      {/* Toolbar: Import SDA, QR Login & Batch Stealth Privacy */}
      <section className="glass-panel rounded-2xl p-4 flex flex-col gap-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setImportOpen((v) => !v);
                setQrOpen(false);
              }}
              className="glass-btn-primary rounded-xl px-4 py-2 text-xs font-medium flex items-center gap-1.5"
            >
              <Upload className="h-3.5 w-3.5" />
              <span>Импорт .maFile + login:pass</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setQrOpen((v) => !v);
                setImportOpen(false);
              }}
              className="glass-btn rounded-xl px-4 py-2 text-xs font-medium flex items-center gap-1.5"
            >
              <QrCode className="h-3.5 w-3.5" />
              <span>Вход по QR</span>
            </button>

            <button
              type="button"
              disabled={isPrivacyRunning || summary.total === 0}
              onClick={() => void handleApplyPrivacyAll(false)}
              title="Единое правило: скрыть инвентарь/друзей/игры/активность и запретить комментарии на всех аккаунтах. Скрытые пропускаются."
              className="glass-btn rounded-xl px-4 py-2 text-xs font-medium flex items-center gap-1.5"
            >
              <Lock className={`h-3.5 w-3.5 ${isPrivacyRunning ? 'animate-pulse' : ''}`} />
              <span>
                {isPrivacyRunning && privacyJob
                  ? `Синхронизация (${privacyJob.processed}/${privacyTargetCount || privacyJob.total})...`
                  : 'Синхронизировать приватность'}
              </span>
            </button>

            {alreadyConfiguredCount > 0 && (
              <button
                type="button"
                disabled={isPrivacyRunning}
                onClick={() => void handleApplyPrivacyAll(true)}
                title="Принудительно переприменить приватность на всех онлайн-аккаунтах, включая уже настроенные"
                className="glass-btn rounded-xl px-3 py-2 text-xs text-secondary-theme flex items-center gap-1.5"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>Повторить все</span>
              </button>
            )}
          </div>

          <span className="text-[11px] text-muted-theme">
            Профиль открыт, невидимка, скрыты инвентарь/друзья/игры/активность, комментарии запрещены
          </span>
        </div>

        {/* Live Background Privacy Progress & Report */}
        {privacyJob && (privacyJob.running || privacyJob.startedAt) && (
          <div className="glass-subtle rounded-xl px-3.5 py-2.5 flex flex-col gap-2 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-3 font-mono">
                <span className="text-primary-theme font-sans font-medium inline-flex items-center gap-1.5">
                  {privacyJob.running && <RefreshCw className="h-3.5 w-3.5 animate-spin text-[var(--accent-strong)]" />}
                  <span>
                    {privacyJob.running ? 'Выполняется:' : 'Готово:'} {privacyJob.processed} /{' '}
                    {privacyTargetCount}
                  </span>
                </span>
                <span className="text-[var(--success)]">Обновлено: {privacyJob.updated}</span>
                {privacyJob.alreadyDone > 0 && (
                  <span className="text-secondary-theme">Уже готово: {privacyJob.alreadyDone}</span>
                )}
                {privacyJob.skippedOffline > 0 && (
                  <span className="text-muted-theme">Оффлайн: {privacyJob.skippedOffline}</span>
                )}
                {privacyJob.failed > 0 && (
                  <span className="text-[var(--danger)]">Ошибок: {privacyJob.failed}</span>
                )}
                {privacyJob.waitingRetrySec > 0 && (
                  <span className="rounded-md px-2 py-0.5 text-[11px] font-sans font-medium bg-[var(--warn-soft)] text-[var(--warn)] inline-flex items-center gap-1">
                    <Clock className="h-3 w-3" />
                    <span>Пауза IP после 429: {privacyJob.waitingRetrySec}с</span>
                  </span>
                )}
              </div>

              {privacyJob.errors.length > 0 && (
                <button
                  type="button"
                  onClick={() => setPrivacyErrorsOpen((v) => !v)}
                  className="glass-btn rounded-lg px-2.5 py-1 text-[11px] flex items-center gap-1"
                >
                  <span>Ошибки ({privacyJob.errors.length})</span>
                  {privacyErrorsOpen ? (
                    <ChevronUp className="h-3 w-3" />
                  ) : (
                    <ChevronDown className="h-3 w-3" />
                  )}
                </button>
              )}
            </div>

            {privacyTargetCount > 0 && (
              <div className="h-1.5 w-full rounded-full bg-[var(--pill-bg)] overflow-hidden">
                <div
                  className="h-full rounded-full bg-[var(--accent)] transition-all duration-300"
                  style={{ width: `${privacyPercent}%` }}
                />
              </div>
            )}

            {privacyJob.statusMessage && (
              <div className="text-[11px] text-muted-theme truncate">
                {privacyJob.statusMessage}
              </div>
            )}

            {privacyErrorsOpen && privacyJob.errors.length > 0 && (
              <div className="pt-2 border-t border-[var(--divider)] flex flex-col gap-1 font-mono text-[11px] text-[var(--danger)]">
                {privacyJob.errors.map((e) => (
                  <div key={`${e.botId}-${e.login}`}>
                    {e.login}: {e.error}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Collapsible Bulk Import Panel */}
        {importOpen && (
          <div className="glass-subtle rounded-xl p-4 flex flex-col gap-3">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="flex flex-col gap-2">
                <label className="text-xs font-medium text-primary-theme">
                  Список login:pass (по одному на строку)
                </label>
                <textarea
                  rows={5}
                  value={credentialsText}
                  onChange={(e) => setCredentialsText(e.target.value)}
                  placeholder={'steam_login1:password123\nsteam_login2:password456'}
                  className="glass-input rounded-xl p-3 text-xs font-mono w-full"
                />
              </div>

              <div className="flex flex-col gap-2">
                <label className="text-xs font-medium text-primary-theme">
                  Файлы SDA (.maFile) — сопоставляются по account_name
                </label>
                <label className="glass-input rounded-xl p-4 border-dashed flex flex-col items-center justify-center gap-2 cursor-pointer text-xs text-secondary-theme hover:border-[var(--accent)]">
                  <Upload className="h-5 w-5 text-[var(--accent-strong)]" />
                  <span>Выбрать один или несколько .maFile</span>
                  <input
                    type="file"
                    multiple
                    accept=".maFile,.json,application/json"
                    onChange={(e) => void handleFileSelect(e)}
                    className="hidden"
                  />
                </label>
                {maFiles.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
                    {maFiles.map((f, idx) => (
                      <span
                        key={`${f.name}-${idx}`}
                        className="rounded-lg px-2 py-0.5 text-[11px] font-mono bg-[var(--accent-soft)] text-[var(--accent-strong)]"
                      >
                        {f.name}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[var(--divider)]">
              <label className="flex items-center gap-2 text-xs text-secondary-theme cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoConnect}
                  onChange={(e) => setAutoConnect(e.target.checked)}
                  className="accent-[var(--accent)]"
                />
                <span>Сразу подключить аккаунты после импорта</span>
              </label>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setImportOpen(false)}
                  className="glass-btn rounded-xl px-3 py-1.5 text-xs"
                >
                  Отмена
                </button>
                <button
                  type="button"
                  disabled={importing || (!credentialsText.trim() && maFiles.length === 0)}
                  onClick={() => void handleImport()}
                  className="glass-btn-primary rounded-xl px-4 py-1.5 text-xs font-medium"
                >
                  {importing ? 'Импорт...' : 'Импортировать в пул'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Collapsible QR Login Panel */}
        {qrOpen && (
          <div className="glass-subtle rounded-xl p-4 flex flex-col sm:flex-row items-center gap-5">
            <div className="flex-1 flex flex-col gap-3 w-full">
              <div className="text-xs font-semibold text-primary-theme">
                Вход в Steam через мобильное приложение Steam Guard (QR)
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={qrProxy}
                  onChange={(e) => setQrProxy(e.target.value)}
                  className="glass-input rounded-xl px-3 py-2 text-xs flex-1 min-w-[200px]"
                >
                  <option value="">Автовыбор живого прокси из пула</option>
                  {proxyPool.proxies.map((p) => (
                    <option key={p.url} value={p.url}>
                      {p.maskedUrl} ({p.status})
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={startingQr}
                  onClick={() => void handleStartQr()}
                  className="glass-btn-primary rounded-xl px-4 py-2 text-xs font-medium flex items-center gap-1.5"
                >
                  <QrCode className="h-3.5 w-3.5" />
                  <span>{startingQr ? 'Генерация...' : 'Создать QR-код'}</span>
                </button>
              </div>

              {activeQrSession && (
                <div className="text-xs text-secondary-theme flex flex-col gap-1">
                  <div>
                    Статус:{' '}
                    <strong className="text-primary-theme">
                      {activeQrSession.status === 'pending'
                        ? 'Ожидание сканирования в Steam Mobile'
                        : activeQrSession.status === 'scanned'
                          ? 'QR отсканирован — подтвердите вход в приложении'
                          : activeQrSession.status === 'authenticated'
                            ? `Авторизован (${activeQrSession.accountName})`
                            : activeQrSession.status === 'expired'
                              ? 'Срок действия QR истёк'
                              : activeQrSession.error || 'Ошибка QR-сессии'}
                    </strong>
                  </div>
                  {activeQrSession.error && (
                    <div className="text-[var(--danger)]">{activeQrSession.error}</div>
                  )}
                </div>
              )}
            </div>

            {activeQrSession?.qrDataUrl && (
              <div className="p-2.5 rounded-2xl bg-white shadow-md shrink-0">
                <img
                  src={activeQrSession.qrDataUrl}
                  alt="Steam Guard QR"
                  className="h-44 w-44 block rounded-lg"
                />
              </div>
            )}
          </div>
        )}
      </section>

      {/* Account Cards */}
      {accounts.length === 0 ? (
        <div className="glass-panel rounded-2xl p-10 text-center flex flex-col items-center gap-3">
          <div className="h-12 w-12 rounded-2xl bg-[var(--accent-soft)] flex items-center justify-center text-[var(--accent-strong)]">
            <Shield className="h-6 w-6" />
          </div>
          <div className="text-base font-semibold text-primary-theme">
            Пул Steam-аккаунтов пуст
          </div>
          <p className="text-sm text-secondary-theme max-w-md">
            Импортируйте аккаунты через SDA (.maFile + login:pass) или добавьте аккаунт через вход
            по QR-коду.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {accounts.map((acc) => (
            <AccountCard
              key={acc.id}
              account={acc}
              proxyPool={proxyPool}
              onUpdated={handleAccountUpdated}
              onDeleted={handleAccountDeleted}
              onNotify={onNotify}
            />
          ))}
        </div>
      )}
    </div>
  );
};
