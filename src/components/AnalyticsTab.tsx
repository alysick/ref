import React, { useState } from 'react';
import {
  Activity,
  BarChart3,
  Layers,
  Radio,
  RefreshCw,
  Send,
  TrendingUp,
  Users,
  Zap,
} from 'lucide-react';
import {
  ALL_MODES,
  type AllowedMatchMode,
  type AnalyticsSnapshot,
  type DispatchStatusSnapshot,
  type FunnelMetrics,
} from '@shared/types';
import { formatModeLabel, formatTimeClock } from '../api';

interface AnalyticsTabProps {
  analytics: AnalyticsSnapshot;
  dispatchStatus: DispatchStatusSnapshot;
  onRefresh: () => Promise<void>;
}

function pct(part: number, whole: number): number {
  if (whole <= 0) return 0;
  return Math.min(100, Math.round((part / whole) * 1000) / 10);
}

function FunnelCard({
  title,
  subtitle,
  metrics,
}: {
  title: string;
  subtitle: string;
  metrics: FunnelMetrics;
}) {
  const invitesSent = metrics.invitesSent ?? 0;
  const friendsAccepted = metrics.friendsAccepted ?? 0;
  const chatsReplied = metrics.chatsReplied ?? 0;
  const cancelledByTimeout = metrics.cancelledByTimeout ?? 0;

  const passRate = pct(metrics.playersPassed, metrics.playersChecked);
  const acceptRate = pct(friendsAccepted, invitesSent);
  const replyRate = pct(chatsReplied, friendsAccepted);

  const stages = [
    {
      label: '1. Найдено матчей',
      value: metrics.matchesSeen,
      barPct: metrics.matchesSeen > 0 ? 100 : 0,
      color: 'var(--accent)',
      note: '100% вход',
    },
    {
      label: '2. Проверено профилей',
      value: metrics.playersChecked,
      barPct:
        metrics.playersChecked > 0
          ? Math.max(10, pct(metrics.playersChecked, Math.max(1, metrics.matchesSeen * 10)))
          : 0,
      color: 'var(--accent-strong)',
      note:
        metrics.matchesSeen > 0
          ? `~${(metrics.playersChecked / metrics.matchesSeen).toFixed(1)} / матч`
          : '—',
    },
    {
      label: '3. Подошли по $',
      value: metrics.playersPassed,
      barPct: metrics.playersPassed > 0 ? Math.max(8, passRate) : 0,
      color: '#38bdf8',
      note:
        (metrics.backfillPassed ?? 0) > 0
          ? `${passRate}% · свежие: ${metrics.freshPassed ?? 0}, база: ${metrics.backfillPassed ?? 0}`
          : `${passRate}% от проверенных`,
    },
    {
      label: '4. Отправлено заявок',
      value: invitesSent,
      barPct: invitesSent > 0 ? Math.max(8, pct(invitesSent, Math.max(1, metrics.playersPassed))) : 0,
      color: '#818cf8',
      note: `${pct(invitesSent, metrics.playersPassed)}% от подошедших`,
    },
    {
      label: '5. Приняли дружбу (%)',
      value: friendsAccepted,
      barPct: friendsAccepted > 0 ? Math.max(8, acceptRate) : 0,
      color: 'var(--success)',
      note: `${acceptRate}% от отправленных`,
    },
    {
      label: '6. Ответили в ЛС (%)',
      value: chatsReplied,
      barPct: chatsReplied > 0 ? Math.max(8, replyRate) : 0,
      color: '#10b981',
      note: `${replyRate}% от принявших`,
    },
  ];

  return (
    <div className="glass-panel rounded-2xl p-5 flex flex-col gap-4">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-primary-theme">{title}</h3>
          <p className="text-xs text-muted-theme mt-0.5">{subtitle}</p>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="rounded-full px-2.5 py-1 text-[11px] font-mono bg-[var(--accent-soft)] text-[var(--accent-strong)]">
            $ {passRate}%
          </span>
          <span className="rounded-full px-2.5 py-1 text-[11px] font-mono bg-[var(--success-soft)] text-[var(--success)]">
            Приняли {acceptRate}%
          </span>
        </div>
      </div>

      {/* 6-Step Funnel Bars */}
      <div className="flex flex-col gap-2.5">
        {stages.map((st) => (
          <div key={st.label} className="flex flex-col gap-1">
            <div className="flex items-center justify-between text-xs gap-2">
              <span className="text-secondary-theme">{st.label}</span>
              <div className="flex items-center gap-2 font-mono">
                <span className="text-primary-theme font-semibold">
                  {st.value.toLocaleString('ru-RU')}
                </span>
                <span className="text-[11px] text-muted-theme">({st.note})</span>
              </div>
            </div>
            <div className="h-2 rounded-full bg-[var(--glass-bg-subtle)] overflow-hidden border border-[var(--divider)]">
              <div
                className="h-full rounded-full transition-all duration-500"
                style={{ width: `${st.barPct}%`, backgroundColor: st.color }}
              />
            </div>
          </div>
        ))}
      </div>

      <div className="pt-2 border-t border-[var(--divider)] flex items-center justify-between text-[11px] text-muted-theme font-mono">
        <span>Отменено по таймауту холда: {cancelledByTimeout}</span>
        <span>Ответили / Отправлено: {pct(chatsReplied, invitesSent)}%</span>
      </div>
    </div>
  );
}

const EVENT_STATUS_STYLE: Record<string, string> = {
  sent: 'bg-[var(--success-soft)] text-[var(--success)]',
  accepted: 'bg-[var(--success-soft)] text-[var(--success)]',
  rejected: 'bg-[var(--danger-soft)] text-[var(--danger)]',
  error: 'bg-[var(--danger-soft)] text-[var(--danger)]',
  timeout_cancelled: 'bg-[var(--warn-soft)] text-[var(--warn)]',
  no_bots: 'bg-[var(--warn-soft)] text-[var(--warn)]',
  queued: 'bg-[var(--accent-soft)] text-[var(--accent-strong)]',
};

export const AnalyticsTab: React.FC<AnalyticsTabProps> = ({
  analytics,
  dispatchStatus,
  onRefresh,
}) => {
  const [period, setPeriod] = useState<'24h' | 'all'>('24h');
  const [refreshing, setRefreshing] = useState(false);

  const byMode = period === '24h' ? analytics.byMode24h : analytics.byModeAllTime;
  const bySource = period === '24h' ? analytics.bySource24h : analytics.bySourceAllTime;

  const totalSourceCards = bySource.match_stream.cards + bySource.online_radar.cards;
  const maxModeMatches = Math.max(
    1,
    ...ALL_MODES.map((m) => Math.max(byMode[m].matchesSeen, byMode[m].playersChecked)),
  );
  const maxRankCount = Math.max(1, ...analytics.rankDistribution.map((r) => r.count));

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <TrendingUp className="h-5 w-5 text-[var(--accent-strong)]" />
          <h2 className="text-base font-semibold text-primary-theme">
            Воронка конверсии и состояние отправки
          </h2>
        </div>

        <div className="flex items-center gap-2">
          <div className="inline-flex rounded-xl p-0.5 glass-panel text-xs">
            <button
              type="button"
              onClick={() => setPeriod('24h')}
              className={`rounded-lg px-3 py-1 font-medium transition-colors ${
                period === '24h'
                  ? 'bg-[var(--accent)] text-[var(--accent-contrast)]'
                  : 'text-secondary-theme'
              }`}
            >
              За 24 часа
            </button>
            <button
              type="button"
              onClick={() => setPeriod('all')}
              className={`rounded-lg px-3 py-1 font-medium transition-colors ${
                period === 'all'
                  ? 'bg-[var(--accent)] text-[var(--accent-contrast)]'
                  : 'text-secondary-theme'
              }`}
            >
              За всё время
            </button>
          </div>

          <button
            type="button"
            onClick={() => void handleRefresh()}
            className="glass-btn rounded-xl px-3 py-1.5 text-xs flex items-center gap-1.5"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span>Обновить</span>
          </button>
        </div>
      </div>

      {/* 6-Step Conversion Funnels: 24h & All-Time */}
      <section className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <FunnelCard
          title="Воронка за 24 часа (6 шагов)"
          subtitle="Матчи -> Профили -> Порог $ -> Заявки -> Приняли -> Ответили в ЛС"
          metrics={analytics.last24h}
        />
        <FunnelCard
          title="Воронка за всё время (6 шагов)"
          subtitle="Накопительная статистика SQLite"
          metrics={analytics.allTime}
        />
      </section>

      {/* Dispatch State + Recent Attempts Feed */}
      <section className="glass-panel rounded-2xl p-5 flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Send className="h-4 w-4 text-[var(--accent-strong)]" />
            <h3 className="text-sm font-semibold text-primary-theme">Состояние отправки</h3>
          </div>
          <span
            className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
              dispatchStatus.autoDispatchEnabled
                ? 'bg-[var(--success-soft)] text-[var(--success)]'
                : 'glass-subtle text-muted-theme'
            }`}
          >
            {dispatchStatus.autoDispatchEnabled ? 'Авто-отправка ВКЛ' : 'Авто-отправка ВЫКЛ'}
          </span>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
          {[
            { label: 'Свободно акков', value: dispatchStatus.freeAccounts, tone: 'text-[var(--success)]' },
            { label: 'Очередь', value: dispatchStatus.queueLength, tone: 'text-[var(--accent-strong)]' },
            { label: 'В холде', value: dispatchStatus.inHoldAccounts, tone: 'text-primary-theme' },
            { label: 'В КД', value: dispatchStatus.inCooldownAccounts, tone: 'text-[var(--warn)]' },
            {
              label: 'В работе',
              value: `${dispatchStatus.inFlightCount}/${dispatchStatus.maxConcurrency}`,
              tone: 'text-secondary-theme',
            },
            { label: 'Карантин IP', value: dispatchStatus.quarantinedProxies, tone: 'text-[var(--danger)]' },
          ].map((kpi) => (
            <div key={kpi.label} className="glass-subtle rounded-xl p-3 flex flex-col gap-0.5">
              <span className="text-[10px] uppercase tracking-wider text-muted-theme">
                {kpi.label}
              </span>
              <span className={`text-lg font-bold font-mono ${kpi.tone}`}>{kpi.value}</span>
            </div>
          ))}
        </div>

        {/* Recent Dispatch Attempts */}
        <div className="flex flex-col gap-1.5">
          <div className="text-xs font-medium text-secondary-theme flex items-center gap-1.5">
            <Activity className="h-3.5 w-3.5 text-muted-theme" />
            <span>Последние попытки отправки ({dispatchStatus.recentEvents.length})</span>
          </div>
          {dispatchStatus.recentEvents.length === 0 ? (
            <div className="text-xs text-muted-theme glass-subtle rounded-xl px-3.5 py-4 text-center">
              События отправки появятся после ручной или автоматической отправки заявок
            </div>
          ) : (
            <div className="glass-subtle rounded-xl divide-y divide-[var(--divider)] max-h-56 overflow-y-auto">
              {dispatchStatus.recentEvents.map((ev) => (
                <div
                  key={ev.id}
                  className="px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className={`rounded-md px-2 py-0.5 text-[10px] font-medium uppercase ${
                        EVENT_STATUS_STYLE[ev.status] ?? 'glass-subtle text-secondary-theme'
                      }`}
                    >
                      {ev.status}
                    </span>
                    <span className="font-medium text-primary-theme truncate">
                      {ev.targetName}
                    </span>
                    {ev.botLogin && (
                      <span className="font-mono text-[11px] text-muted-theme">
                        [{ev.botLogin}]
                      </span>
                    )}
                    <span className="text-secondary-theme truncate max-w-[360px]">
                      {ev.message}
                    </span>
                  </div>
                  <span className="font-mono text-[11px] text-muted-theme shrink-0">
                    {formatTimeClock(ev.timestamp)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* Steam Accounts Analytics Table */}
      <section className="glass-panel rounded-2xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[var(--divider)] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Users className="h-4 w-4 text-[var(--accent-strong)]" />
            <h3 className="text-sm font-semibold text-primary-theme">Аккаунты Steam</h3>
          </div>
          <span className="text-xs font-mono text-muted-theme">
            Всего: {(analytics.accountsTable ?? []).length}
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[var(--divider)] text-[11px] uppercase tracking-wider text-muted-theme">
                <th className="px-4 py-2.5 font-medium">Аккаунт</th>
                <th className="px-3 py-2.5 font-medium">Статус</th>
                <th className="px-3 py-2.5 font-medium text-right">Заявок / 24ч</th>
                <th className="px-3 py-2.5 font-medium text-right">Всего отпр.</th>
                <th className="px-3 py-2.5 font-medium text-right">Приняли</th>
                <th className="px-3 py-2.5 font-medium text-right">Конверсия</th>
                <th className="px-3 py-2.5 font-medium text-right">Чаты</th>
                <th className="px-3 py-2.5 font-medium text-right">Таймауты</th>
                <th className="px-4 py-2.5 font-medium text-right">Ошибки</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--divider)] font-mono">
              {(analytics.accountsTable ?? []).length === 0 ? (
                <tr>
                  <td colSpan={9} className="px-4 py-8 text-center font-sans text-muted-theme">
                    Нет добавленных Steam-аккаунтов
                  </td>
                </tr>
              ) : (
                (analytics.accountsTable ?? []).map((row) => (
                  <tr key={row.id} className="hover:bg-[var(--glass-bg-subtle)]">
                    <td className="px-4 py-2.5 font-sans">
                      <div className="font-medium text-primary-theme">{row.displayName}</div>
                      <div className="text-[11px] font-mono text-muted-theme">{row.login}</div>
                    </td>
                    <td className="px-3 py-2.5 font-sans">
                      <span
                        className={`rounded-md px-2 py-0.5 text-[11px] font-medium ${
                          row.status === 'online'
                            ? 'bg-[var(--success-soft)] text-[var(--success)]'
                            : row.status === 'cooldown'
                              ? 'bg-[var(--warn-soft)] text-[var(--warn)]'
                              : row.status === 'error'
                                ? 'bg-[var(--danger-soft)] text-[var(--danger)]'
                                : 'bg-[var(--pill-bg)] text-muted-theme'
                        }`}
                      >
                        {row.status}
                      </span>
                    </td>
                    <td className="px-3 py-2.5 text-right text-primary-theme">
                      {row.sent24h}/{row.maxPer24h}
                    </td>
                    <td className="px-3 py-2.5 text-right text-secondary-theme">{row.sentTotal}</td>
                    <td className="px-3 py-2.5 text-right text-[var(--success)]">
                      {row.acceptedCount}
                    </td>
                    <td className="px-3 py-2.5 text-right text-[var(--accent-strong)]">
                      {row.acceptRate}%
                    </td>
                    <td className="px-3 py-2.5 text-right text-secondary-theme">
                      {row.activeChats}
                    </td>
                    <td className="px-3 py-2.5 text-right text-[var(--warn)]">{row.timeouts}</td>
                    <td className="px-4 py-2.5 text-right text-[var(--danger)]">{row.errors}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Breakdown by Mode & Source */}
      <section className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* By Mode */}
        <div className="glass-panel rounded-2xl p-5 flex flex-col gap-4">
          <div className="flex items-center gap-2">
            <Layers className="h-4 w-4 text-[var(--accent-strong)]" />
            <h3 className="text-sm font-semibold text-primary-theme">
              Конверсия по режимам ({period === '24h' ? '24ч' : 'Всё время'})
            </h3>
          </div>

          <div className="flex flex-col gap-3">
            {ALL_MODES.map((mode: AllowedMatchMode) => {
              const m = byMode[mode];
              const widthPct = Math.round(
                (Math.max(m.matchesSeen, m.playersChecked) / maxModeMatches) * 100,
              );
              const crPass = pct(m.playersPassed, m.playersChecked);
              const crAccept = pct(m.friendsAccepted ?? 0, m.invitesSent ?? 0);
              return (
                <div key={mode} className="glass-subtle rounded-xl p-3 flex flex-col gap-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-primary-theme">{formatModeLabel(mode)}</span>
                    <div className="flex flex-wrap items-center gap-2.5 font-mono text-[11px]">
                      <span className="text-muted-theme">Матчей: {m.matchesSeen}</span>
                      <span className="text-secondary-theme">$: {m.playersPassed} ({crPass}%)</span>
                      <span className="text-[var(--accent-strong)]">
                        Заявки: {m.invitesSent ?? 0}
                      </span>
                      <span className="text-[var(--success)]">
                        Приняли: {m.friendsAccepted ?? 0} ({crAccept}%)
                      </span>
                    </div>
                  </div>
                  <div className="h-2 rounded-full bg-black/15 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-gradient-to-r from-[var(--accent)] to-[var(--accent-strong)] transition-all duration-500"
                      style={{
                        width: `${m.matchesSeen > 0 || m.playersChecked > 0 ? Math.max(6, widthPct) : 0}%`,
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* By Source */}
        <div className="glass-panel rounded-2xl p-5 flex flex-col gap-4">
          <div className="flex items-center gap-2">
            <BarChart3 className="h-4 w-4 text-[var(--accent-strong)]" />
            <h3 className="text-sm font-semibold text-primary-theme">
              Поток матчей vs Онлайн-радар ({period === '24h' ? '24ч' : 'Всё время'})
            </h3>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="glass-subtle rounded-xl p-4 flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary-theme">
                  <Zap className="h-4 w-4 text-[var(--accent-strong)]" />
                  Поток матчей
                </span>
                <span className="text-xs font-mono text-muted-theme">
                  {pct(bySource.match_stream.cards, totalSourceCards)}%
                </span>
              </div>
              <div className="text-2xl font-bold font-mono text-primary-theme">
                {bySource.match_stream.cards}
              </div>
              <div className="text-[11px] text-muted-theme grid grid-cols-2 gap-1 font-mono">
                <span>Пров.: {bySource.match_stream.checked}</span>
                <span>Порог $: {bySource.match_stream.passed}</span>
                <span>Заявки: {bySource.match_stream.invitesSent ?? 0}</span>
                <span className="text-[var(--success)]">
                  Приняли: {bySource.match_stream.friendsAccepted ?? 0}
                </span>
              </div>
            </div>

            <div className="glass-subtle rounded-xl p-4 flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary-theme">
                  <Radio className="h-4 w-4 text-[var(--success)]" />
                  Онлайн-радар
                </span>
                <span className="text-xs font-mono text-muted-theme">
                  {pct(bySource.online_radar.cards, totalSourceCards)}%
                </span>
              </div>
              <div className="text-2xl font-bold font-mono text-[var(--success)]">
                {bySource.online_radar.cards}
              </div>
              <div className="text-[11px] text-muted-theme grid grid-cols-2 gap-1 font-mono">
                <span>Пров.: {bySource.online_radar.checked}</span>
                <span>Порог $: {bySource.online_radar.passed}</span>
                <span>Заявки: {bySource.online_radar.invitesSent ?? 0}</span>
                <span className="text-[var(--success)]">
                  Приняли: {bySource.online_radar.friendsAccepted ?? 0}
                </span>
              </div>
            </div>
          </div>

          {/* Share Bar */}
          <div className="flex flex-col gap-1.5">
            <div className="flex justify-between text-[11px] text-muted-theme">
              <span>Доля карточек в ленте</span>
              <span className="font-mono">Всего: {totalSourceCards}</span>
            </div>
            <div className="h-3 rounded-full overflow-hidden glass-subtle flex">
              <div
                className="h-full bg-[var(--accent)] transition-all duration-500"
                style={{ width: `${pct(bySource.match_stream.cards, totalSourceCards)}%` }}
              />
              <div
                className="h-full bg-[var(--success)] transition-all duration-500"
                style={{ width: `${pct(bySource.online_radar.cards, totalSourceCards)}%` }}
              />
            </div>
          </div>
        </div>
      </section>

      {/* Rank Distribution in radar_pool */}
      <section className="glass-panel rounded-2xl p-5 flex flex-col gap-3">
        <h3 className="text-sm font-semibold text-primary-theme">
          Распределение рангов в базе radar_pool
        </h3>
        {analytics.rankDistribution.length === 0 ? (
          <div className="text-xs text-muted-theme py-4">
            Данные появятся после первых обработанных матчей или импорта игроков.
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
            {analytics.rankDistribution.map((r) => (
              <div key={r.tier} className="glass-subtle rounded-xl p-3 flex flex-col gap-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span
                    className={`font-semibold ${
                      r.tier === 0 || r.color === '#64748b' ? 'rank-obscurus-text' : ''
                    }`}
                    style={
                      r.tier === 0 || r.color === '#64748b' ? undefined : { color: r.color }
                    }
                  >
                    {r.name}
                  </span>
                  <span className="font-mono text-secondary-theme">
                    {r.count} <span className="text-[var(--success)]">({r.passed} $)</span>
                  </span>
                </div>
                <div className="h-1.5 rounded-full bg-black/15 overflow-hidden">
                  <div
                    className="h-full rounded-full"
                    style={{
                      width: `${Math.max(6, Math.round((r.count / maxRankCount) * 100))}%`,
                      backgroundColor: r.color,
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};
