import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Eye,
  EyeOff,
  Globe,
  Key,
  Moon,
  RefreshCw,
  Save,
  Server,
  SlidersHorizontal,
  Sun,
  Users,
  Wifi,
  XCircle,
} from 'lucide-react';
import type {
  AppSettings,
  ProxyHealthStatus,
  ProxyPoolSnapshot,
  RuntimeStatus,
  ThemeMode,
} from '@shared/types';
import { api, formatRemainingDuration } from '../api';

interface SettingsTabProps {
  settings: AppSettings;
  status: RuntimeStatus;
  proxyPool: ProxyPoolSnapshot;
  onProxyPoolUpdated: (snapshot: ProxyPoolSnapshot) => void;
  onSaveSettings: (patch: Partial<AppSettings>) => Promise<void>;
  onNotify: (msg: string) => void;
}

const PROXY_STATUS_BADGE: Record<ProxyHealthStatus, { label: string; className: string }> = {
  alive: { label: 'Живой', className: 'text-[var(--success)] bg-[var(--success-soft)]' },
  cooldown: { label: 'В КД', className: 'text-[var(--warn)] bg-[var(--warn-soft)]' },
  dead: { label: 'Не работает', className: 'text-[var(--danger)] bg-[var(--danger-soft)]' },
  unknown: { label: 'Не проверен', className: 'text-muted-theme bg-[var(--pill-bg)]' },
};

export const SettingsTab: React.FC<SettingsTabProps> = ({
  settings,
  status,
  proxyPool,
  onProxyPoolUpdated,
  onSaveSettings,
  onNotify,
}) => {
  const [steamKey, setSteamKey] = useState(settings.steamApiKey);
  const [showSteamKey, setShowSteamKey] = useState(false);
  const [lolzTokens, setLolzTokens] = useState(settings.lolzApiTokens);

  const [proxyRawText, setProxyRawText] = useState(proxyPool.rawText || settings.httpProxies);
  const [autoRotateProxyOnLimit, setAutoRotateProxyOnLimit] = useState(
    settings.autoRotateProxyOnLimit,
  );
  const [proxyStatusExpanded, setProxyStatusExpanded] = useState(false);
  const [steamLimitsExpanded, setSteamLimitsExpanded] = useState(false);

  const [advancedExpanded, setAdvancedExpanded] = useState(false);
  const [pollIntervalSec, setPollIntervalSec] = useState(settings.pollIntervalSec);
  const [onlineRadarIntervalSec, setOnlineRadarIntervalSec] = useState(
    settings.onlineRadarIntervalSec,
  );
  const [includeUnrankedBadge, setIncludeUnrankedBadge] = useState(settings.includeUnrankedBadge);
  const [valuedCacheHours, setValuedCacheHours] = useState(settings.valuedCacheHours);
  const [emptyPrivateCacheHours, setEmptyPrivateCacheHours] = useState(
    settings.emptyPrivateCacheHours,
  );
  const [steamFriendMaxPer24h, setSteamFriendMaxPer24h] = useState(settings.steamFriendMaxPer24h);
  const [steamFriendMinIntervalMin, setSteamFriendMinIntervalMin] = useState(
    settings.steamFriendMinIntervalMin,
  );
  const [steamFriendHoldMinutes, setSteamFriendHoldMinutes] = useState(
    settings.steamFriendHoldMinutes,
  );
  const [ignoreAvatarCooldown, setIgnoreAvatarCooldown] = useState(settings.ignoreAvatarCooldown);
  const [dispatchMaxConcurrency, setDispatchMaxConcurrency] = useState(
    settings.dispatchMaxConcurrency,
  );
  const [pauseSearchWhenNoAccounts, setPauseSearchWhenNoAccounts] = useState(
    settings.pauseSearchWhenNoAccounts,
  );

  const [saving, setSaving] = useState(false);
  const [testingSteam, setTestingSteam] = useState(false);
  const [steamCheckResult, setSteamCheckResult] = useState<{ ok: boolean; text: string } | null>(
    null,
  );

  const [savingProxyPool, setSavingProxyPool] = useState(false);
  const [testingProxies, setTestingProxies] = useState(false);
  const [assigningProxies, setAssigningProxies] = useState(false);

  useEffect(() => {
    setAutoRotateProxyOnLimit(settings.autoRotateProxyOnLimit);
  }, [settings.autoRotateProxyOnLimit]);

  useEffect(() => {
    setPauseSearchWhenNoAccounts(settings.pauseSearchWhenNoAccounts);
  }, [settings.pauseSearchWhenNoAccounts]);

  const tokenLineCount = useMemo(
    () =>
      lolzTokens
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#')).length,
    [lolzTokens],
  );

  const proxyLineCount = useMemo(
    () =>
      proxyRawText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#') && !l.startsWith('//')).length,
    [proxyRawText],
  );

  const handleSaveAll = async () => {
    setSaving(true);
    try {
      await onSaveSettings({
        steamApiKey: steamKey.trim(),
        lolzApiTokens: lolzTokens,
        httpProxies: proxyRawText,
        autoRotateProxyOnLimit,
        pollIntervalSec,
        onlineRadarIntervalSec,
        includeUnrankedBadge,
        valuedCacheHours,
        emptyPrivateCacheHours,
        steamFriendMaxPer24h,
        steamFriendMinIntervalMin,
        steamFriendHoldMinutes,
        ignoreAvatarCooldown,
        dispatchMaxConcurrency,
        pauseSearchWhenNoAccounts,
      });
      onNotify('Настройки сохранены и применены');
    } catch (err) {
      onNotify(`Ошибка сохранения: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleTestSteam = async () => {
    setTestingSteam(true);
    setSteamCheckResult(null);
    try {
      const res = await api.testSteamKey(steamKey);
      if (res.ok) {
        setSteamCheckResult({ ok: true, text: `Ключ активен (${res.sampleName ?? 'OK'})` });
      } else {
        setSteamCheckResult({ ok: false, text: res.error ?? 'Не удалось проверить ключ' });
      }
    } catch (err) {
      setSteamCheckResult({
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTestingSteam(false);
    }
  };

  const handleSaveAndTestProxyPool = async () => {
    setSavingProxyPool(true);
    try {
      const snapshot = await api.saveProxyPool({
        rawText: proxyRawText,
        autoRotateProxyOnLimit,
        testNow: true,
      });
      onProxyPoolUpdated(snapshot);
      setProxyStatusExpanded(true);
      onNotify(
        `Пул прокси сохранён: живых ${snapshot.summary.alive} из ${snapshot.summary.total}`,
      );
    } catch (err) {
      onNotify(`Ошибка сохранения прокси: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingProxyPool(false);
    }
  };

  const handleTestAllProxies = async () => {
    setTestingProxies(true);
    try {
      const snapshot = await api.testProxyPool(proxyRawText);
      onProxyPoolUpdated(snapshot);
      setProxyStatusExpanded(true);
      onNotify(
        `Проверка прокси завершена: живых ${snapshot.summary.alive}/${snapshot.summary.total}`,
      );
    } catch (err) {
      onNotify(`Ошибка проверки прокси: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTestingProxies(false);
    }
  };

  const handleAssignMissingProxies = async () => {
    setAssigningProxies(true);
    try {
      const res = await api.assignMissingProxies();
      onProxyPoolUpdated(res.proxyPool);
      onNotify(`Раздача прокси завершена: назначено ${res.assigned}, ошибок ${res.failed}`);
    } catch (err) {
      onNotify(`Ошибка раздачи прокси: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setAssigningProxies(false);
    }
  };

  const handleSelectTheme = async (theme: ThemeMode) => {
    await onSaveSettings({ theme });
  };

  return (
    <div className="flex flex-col gap-5 max-w-5xl mx-auto">
      {/* API Keys Section */}
      <section className="glass-panel rounded-2xl p-5 flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Key className="h-4 w-4 text-[var(--accent-strong)]" />
            <h2 className="text-sm font-semibold text-primary-theme">API-ключи и токены</h2>
          </div>
          <div className="flex items-center gap-3 text-[11px] font-mono text-muted-theme">
            {status.currentConcurrency != null && (
              <span>Параллельность: {status.currentConcurrency}</span>
            )}
            {status.rateLimit429Count != null && status.rateLimit429Count > 0 && (
              <span className="text-[var(--warn)]">429: {status.rateLimit429Count}</span>
            )}
            <span>SQLite: {status.dbDriver} (WAL)</span>
          </div>
        </div>

        {/* Steam Web API Key */}
        <div className="flex flex-col gap-2">
          <label className="text-xs font-medium text-secondary-theme">
            Steam Web API Key (ISteamUser/GetPlayerSummaries/v0002)
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[260px]">
              <input
                type={showSteamKey ? 'text' : 'password'}
                value={steamKey}
                onChange={(e) => setSteamKey(e.target.value)}
                placeholder="XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX"
                className="glass-input rounded-xl pl-3.5 pr-10 py-2 text-xs font-mono w-full"
              />
              <button
                type="button"
                onClick={() => setShowSteamKey((v) => !v)}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-theme hover:text-primary-theme"
              >
                {showSteamKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
            <button
              type="button"
              disabled={testingSteam || !steamKey.trim()}
              onClick={() => void handleTestSteam()}
              className="glass-btn rounded-xl px-3.5 py-2 text-xs font-medium flex items-center gap-1.5"
            >
              <Wifi className="h-3.5 w-3.5" />
              <span>{testingSteam ? 'Проверка...' : 'Проверить ключ'}</span>
            </button>
          </div>
          {steamCheckResult && (
            <div
              className={`text-xs flex items-center gap-1.5 ${
                steamCheckResult.ok ? 'text-[var(--success)]' : 'text-[var(--danger)]'
              }`}
            >
              {steamCheckResult.ok ? (
                <CheckCircle2 className="h-3.5 w-3.5" />
              ) : (
                <XCircle className="h-3.5 w-3.5" />
              )}
              <span>{steamCheckResult.text}</span>
            </div>
          )}
        </div>

        {/* Lolz Market API Tokens */}
        <div className="flex flex-col gap-2 pt-2 border-t border-[var(--divider)]">
          <div className="flex items-center justify-between">
            <label className="text-xs font-medium text-secondary-theme">
              Токены Lolz Market API (по одному на строку, адаптивный лимитер параллельности)
            </label>
            <span className="text-[11px] font-mono text-[var(--accent-strong)]">
              Токенов: {tokenLineCount}
            </span>
          </div>
          <textarea
            rows={4}
            value={lolzTokens}
            onChange={(e) => setLolzTokens(e.target.value)}
            placeholder={'eyJ0eXAiOiJKV1QiLCJhbGci...\n# Можно добавить несколько токенов построчно'}
            className="glass-input rounded-xl p-3 text-xs font-mono w-full"
          />
          <p className="text-[11px] text-muted-theme">
            Запросы к <code className="font-mono">prod-api.lzt.market/steam-value</code> идут с
            таймаутом 25с и адаптивной параллельностью. При наличии токенов без прокси прямой
            фолбэк Steam отключён; с прокси или без токенов используется Steam Inventory + кэш цен.
          </p>
        </div>
      </section>

      {/* Proxy Pool & Auto-Rotation Section */}
      <section className="glass-panel rounded-2xl p-5 flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Globe className="h-4 w-4 text-[var(--accent-strong)]" />
            <h2 className="text-sm font-semibold text-primary-theme">
              Пул прокси и авто-ротация
            </h2>
          </div>

          {/* Summary Strip */}
          <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
            <span className="glass-subtle rounded-lg px-2.5 py-1 text-primary-theme">
              Всего: {proxyPool.summary.total}
            </span>
            <span className="rounded-lg px-2.5 py-1 bg-[var(--success-soft)] text-[var(--success)]">
              Живых: {proxyPool.summary.alive}
            </span>
            <span className="rounded-lg px-2.5 py-1 bg-[var(--warn-soft)] text-[var(--warn)]">
              В КД: {proxyPool.summary.cooldown}
            </span>
            <span className="rounded-lg px-2.5 py-1 bg-[var(--danger-soft)] text-[var(--danger)]">
              Не работают: {proxyPool.summary.dead}
            </span>
          </div>
        </div>

        {/* Auto-rotate Toggle */}
        <label className="glass-subtle rounded-xl px-3.5 py-2.5 flex items-center justify-between gap-3 cursor-pointer">
          <div className="flex flex-col gap-0.5">
            <span className="text-xs font-medium text-primary-theme">
              Авто-ротация прокси при лимите / сетевой ошибке Steam
            </span>
            <span className="text-[11px] text-muted-theme">
              Автоматически меняет прокси аккаунта на живой при EResult 84, 429 на аватаре и сетевых сбоях (с анти-петлёй)
            </span>
          </div>
          <input
            type="checkbox"
            checked={autoRotateProxyOnLimit}
            onChange={(e) => setAutoRotateProxyOnLimit(e.target.checked)}
            className="accent-[var(--accent)] h-4 w-4 shrink-0"
          />
        </label>

        {/* Multiline Proxy Input */}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between text-[11px] text-muted-theme">
            <span>Форматы: http(s)://, socks5://, host:port, host:port:user:pass, user:pass@host:port</span>
            <span className="font-mono">Строк: {proxyLineCount}</span>
          </div>
          <textarea
            rows={6}
            value={proxyRawText}
            onChange={(e) => setProxyRawText(e.target.value)}
            placeholder={
              'http://user:pass@198.51.100.10:8080\nsocks5://user:pass@198.51.100.11:1080\n203.0.113.25:3128\n203.0.113.26:8000:login:password'
            }
            className="glass-input rounded-xl p-3 text-xs font-mono w-full"
          />
        </div>

        {/* Proxy Pool Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={savingProxyPool}
              onClick={() => void handleSaveAndTestProxyPool()}
              className="glass-btn-primary rounded-xl px-3.5 py-2 text-xs font-medium flex items-center gap-1.5"
            >
              <Save className="h-3.5 w-3.5" />
              <span>{savingProxyPool ? 'Сохранение и проверка...' : 'Сохранить и проверить'}</span>
            </button>

            <button
              type="button"
              disabled={testingProxies || proxyLineCount === 0}
              onClick={() => void handleTestAllProxies()}
              className="glass-btn rounded-xl px-3.5 py-2 text-xs font-medium flex items-center gap-1.5"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${testingProxies ? 'animate-spin' : ''}`} />
              <span>{testingProxies ? 'Проверка...' : 'Проверить все'}</span>
            </button>

            <button
              type="button"
              disabled={assigningProxies || proxyPool.summary.total === 0}
              onClick={() => void handleAssignMissingProxies()}
              className="glass-btn rounded-xl px-3.5 py-2 text-xs font-medium flex items-center gap-1.5"
              title="Назначить живые прокси аккаунтам без прокси или с битым/в КД прокси"
            >
              <Users className="h-3.5 w-3.5" />
              <span>
                {assigningProxies
                  ? 'Раздача...'
                  : 'Раздать на акки (без/с битым прокси)'}
              </span>
            </button>
          </div>

          {proxyPool.proxies.length > 0 && (
            <button
              type="button"
              onClick={() => setProxyStatusExpanded((v) => !v)}
              className="glass-btn rounded-xl px-3 py-1.5 text-xs flex items-center gap-1.5"
            >
              <Server className="h-3.5 w-3.5" />
              <span>Статусы прокси ({proxyPool.proxies.length})</span>
              {proxyStatusExpanded ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </button>
          )}
        </div>

        {/* Collapsible Proxy Health Table */}
        {proxyStatusExpanded && proxyPool.proxies.length > 0 && (
          <div className="glass-subtle rounded-xl overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--divider)] text-[11px] uppercase text-muted-theme">
                  <th className="px-3 py-2 font-medium">Прокси</th>
                  <th className="px-3 py-2 font-medium">Статус</th>
                  <th className="px-3 py-2 font-medium">Пинг</th>
                  <th className="px-3 py-2 font-medium text-center">Аккаунтов</th>
                  <th className="px-3 py-2 font-medium">Причина / Детали</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--divider)] font-mono">
                {proxyPool.proxies.map((rec) => {
                  const badge = PROXY_STATUS_BADGE[rec.status];
                  const now = Date.now();
                  const waitUntil = Math.max(rec.deadUntil, rec.cooldownUntil);
                  return (
                    <tr key={rec.url}>
                      <td className="px-3 py-2 text-primary-theme">{rec.maskedUrl}</td>
                      <td className="px-3 py-2">
                        <span className={`inline-flex items-center rounded-md px-2 py-0.5 text-[11px] font-sans font-medium ${badge.className}`}>
                          {badge.label}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-secondary-theme">
                        {rec.latencyMs != null ? `${rec.latencyMs} мс` : '—'}
                      </td>
                      <td className="px-3 py-2 text-center text-secondary-theme">
                        {rec.botCount ?? 0}
                      </td>
                      <td className="px-3 py-2 text-muted-theme max-w-[280px] truncate">
                        {waitUntil > now && (
                          <span className="inline-flex items-center gap-1 mr-1.5 text-[var(--warn)]">
                            <Clock className="h-3 w-3" />
                            {formatRemainingDuration(waitUntil, now)}
                          </span>
                        )}
                        {rec.cooldownReason || rec.lastError || 'OK'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Basic Matching Inclusion Filters */}
      <section className="glass-panel rounded-2xl p-5 flex flex-col gap-3">
        <h2 className="text-sm font-semibold text-primary-theme">Фильтрация матчей Deadlock</h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
          <label className="glass-subtle rounded-xl p-3 flex items-center gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={includeUnrankedBadge}
              onChange={(e) => setIncludeUnrankedBadge(e.target.checked)}
              className="accent-[var(--accent)]"
            />
            <span className="text-secondary-theme">
              Включать матчи без ранга (badge = 0, Obscurus)
            </span>
          </label>
        </div>
      </section>

      {/* Collapsible Steam Friend Limits & Hold Settings */}
      <section className="glass-panel rounded-2xl p-5 flex flex-col gap-4">
        <button
          type="button"
          onClick={() => setSteamLimitsExpanded((v) => !v)}
          className="flex items-center justify-between gap-2 w-full text-left"
        >
          <div className="flex items-center gap-2">
            <Users className="h-4 w-4 text-[var(--accent-strong)]" />
            <h2 className="text-sm font-semibold text-primary-theme">
              Лимиты и холд заявок Steam
            </h2>
            <span className="text-[11px] font-mono text-muted-theme">
              ({steamFriendMaxPer24h}/24ч · пауза {steamFriendMinIntervalMin}м · холд {steamFriendHoldMinutes}м)
            </span>
          </div>
          {steamLimitsExpanded ? (
            <ChevronUp className="h-4 w-4 text-muted-theme" />
          ) : (
            <ChevronDown className="h-4 w-4 text-muted-theme" />
          )}
        </button>

        {steamLimitsExpanded && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 pt-2 border-t border-[var(--divider)]">
            <label className="glass-subtle rounded-xl p-3 flex flex-col gap-1.5">
              <span className="text-[11px] text-muted-theme">Лимит заявок/24ч</span>
              <input
                type="number"
                min={1}
                max={50}
                value={steamFriendMaxPer24h}
                onChange={(e) => setSteamFriendMaxPer24h(Number(e.target.value) || 6)}
                className="glass-input rounded-lg px-2.5 py-1.5 text-xs font-mono"
              />
            </label>

            <label className="glass-subtle rounded-xl p-3 flex flex-col gap-1.5">
              <span className="text-[11px] text-muted-theme">Пауза между заявками, мин</span>
              <input
                type="number"
                min={0}
                max={120}
                value={steamFriendMinIntervalMin}
                onChange={(e) => setSteamFriendMinIntervalMin(Number(e.target.value) || 0)}
                className="glass-input rounded-lg px-2.5 py-1.5 text-xs font-mono"
              />
            </label>

            <label className="glass-subtle rounded-xl p-3 flex flex-col gap-1.5">
              <span className="text-[11px] text-muted-theme">Таймаут отмены холда, мин</span>
              <input
                type="number"
                min={5}
                max={720}
                value={steamFriendHoldMinutes}
                onChange={(e) => setSteamFriendHoldMinutes(Number(e.target.value) || 45)}
                className="glass-input rounded-lg px-2.5 py-1.5 text-xs font-mono"
              />
            </label>

            <label className="glass-subtle rounded-xl p-3 flex flex-col gap-1.5">
              <span className="text-[11px] text-muted-theme">Параллельность отправки (1–3)</span>
              <input
                type="number"
                min={1}
                max={3}
                value={dispatchMaxConcurrency}
                onChange={(e) => setDispatchMaxConcurrency(Math.min(3, Math.max(1, Number(e.target.value) || 2)))}
                className="glass-input rounded-lg px-2.5 py-1.5 text-xs font-mono"
              />
            </label>

            <label className="glass-subtle rounded-xl p-3 flex items-center gap-2.5 cursor-pointer text-xs">
              <input
                type="checkbox"
                checked={ignoreAvatarCooldown}
                onChange={(e) => setIgnoreAvatarCooldown(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              <span className="text-secondary-theme">Игнорировать КД аватара</span>
            </label>

            <label className="glass-subtle rounded-xl p-3 flex items-center gap-2.5 cursor-pointer text-xs">
              <input
                type="checkbox"
                checked={pauseSearchWhenNoAccounts}
                onChange={(e) => setPauseSearchWhenNoAccounts(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              <span className="text-secondary-theme">
                Ставить поиск на паузу, когда нет свободных аккаунтов
              </span>
            </label>
          </div>
        )}
      </section>

      {/* Collapsible Advanced Settings */}
      <section className="glass-panel rounded-2xl p-5 flex flex-col gap-4">
        <button
          type="button"
          onClick={() => setAdvancedExpanded((v) => !v)}
          className="flex items-center justify-between gap-2 w-full text-left"
        >
          <div className="flex items-center gap-2">
            <SlidersHorizontal className="h-4 w-4 text-[var(--accent-strong)]" />
            <h2 className="text-sm font-semibold text-primary-theme">
              Расширенные параметры опроса и кэша
            </h2>
          </div>
          {advancedExpanded ? (
            <ChevronUp className="h-4 w-4 text-muted-theme" />
          ) : (
            <ChevronDown className="h-4 w-4 text-muted-theme" />
          )}
        </button>

        {advancedExpanded && (
          <div className="flex flex-col gap-4 pt-2 border-t border-[var(--divider)]">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <label className="glass-subtle rounded-xl p-3 flex flex-col gap-1.5">
                <span className="text-[11px] text-muted-theme">Интервал потока (5–8 сек)</span>
                <input
                  type="number"
                  min={5}
                  max={15}
                  value={pollIntervalSec}
                  onChange={(e) => setPollIntervalSec(Number(e.target.value) || 6)}
                  className="glass-input rounded-lg px-2.5 py-1.5 text-xs font-mono"
                />
              </label>

              <label className="glass-subtle rounded-xl p-3 flex flex-col gap-1.5">
                <span className="text-[11px] text-muted-theme">Интервал радара (45–60 сек)</span>
                <input
                  type="number"
                  min={45}
                  max={120}
                  value={onlineRadarIntervalSec}
                  onChange={(e) => setOnlineRadarIntervalSec(Number(e.target.value) || 50)}
                  className="glass-input rounded-lg px-2.5 py-1.5 text-xs font-mono"
                />
              </label>

              <label className="glass-subtle rounded-xl p-3 flex flex-col gap-1.5">
                <span className="text-[11px] text-muted-theme">Кэш оценённых (3–6 ч)</span>
                <input
                  type="number"
                  min={3}
                  max={6}
                  value={valuedCacheHours}
                  onChange={(e) => setValuedCacheHours(Number(e.target.value) || 4)}
                  className="glass-input rounded-lg px-2.5 py-1.5 text-xs font-mono"
                />
              </label>

              <label className="glass-subtle rounded-xl p-3 flex flex-col gap-1.5">
                <span className="text-[11px] text-muted-theme">Кэш приватных/пустых (ч)</span>
                <input
                  type="number"
                  min={6}
                  max={48}
                  value={emptyPrivateCacheHours}
                  onChange={(e) => setEmptyPrivateCacheHours(Number(e.target.value) || 18)}
                  className="glass-input rounded-lg px-2.5 py-1.5 text-xs font-mono"
                />
              </label>
            </div>
          </div>
        )}
      </section>

      {/* Theme Selector */}
      <section className="glass-panel rounded-2xl p-5 flex flex-col gap-3">
        <h2 className="text-sm font-semibold text-primary-theme">Тема оформления</h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => void handleSelectTheme('dark')}
            className={`rounded-2xl p-4 text-left border transition-all flex items-center gap-3.5 ${
              settings.theme === 'dark'
                ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                : 'glass-subtle'
            }`}
          >
            <div className="h-11 w-11 rounded-xl bg-[#070b14] border border-blue-400/40 flex items-center justify-center text-blue-400 shrink-0">
              <Moon className="h-5 w-5" />
            </div>
            <div>
              <div className="text-sm font-semibold text-primary-theme">
                Тёмная Liquid Glass
              </div>
              <div className="text-xs text-muted-theme">
                Чёрный фон с синими и белыми акцентами
              </div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => void handleSelectTheme('light')}
            className={`rounded-2xl p-4 text-left border transition-all flex items-center gap-3.5 ${
              settings.theme === 'light'
                ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                : 'glass-subtle'
            }`}
          >
            <div className="h-11 w-11 rounded-xl bg-[#efe7d8] border border-emerald-700/35 flex items-center justify-center text-emerald-800 shrink-0">
              <Sun className="h-5 w-5" />
            </div>
            <div>
              <div className="text-sm font-semibold text-primary-theme">
                Светлая Бежево-Зелёная
              </div>
              <div className="text-xs text-muted-theme">
                Тёплый беж с мягким стеклом и изумрудными акцентами
              </div>
            </div>
          </button>
        </div>
      </section>

      {/* Sticky Save Action */}
      <div className="flex justify-end">
        <button
          type="button"
          disabled={saving}
          onClick={() => void handleSaveAll()}
          className="glass-btn-primary rounded-2xl px-6 py-2.5 text-sm font-semibold flex items-center gap-2"
        >
          <Save className="h-4 w-4" />
          <span>{saving ? 'Сохранение...' : 'Сохранить настройки'}</span>
        </button>
      </div>
    </div>
  );
};
