export const DEADLOCK_APP_ID = '1422450';
export const STEAM_ID64_BASE = 76561197960265728n;
export const VALUATION_APP_IDS = {
    cs2: 730,
    dota: 570,
    rust: 252490,
};
export const ALL_REGIONS = ['Europe', 'CIS', 'NA', 'SA', 'Asia', 'Oceania'];
export const ALL_MODES = ['Unranked', 'Ranked', 'StreetBrawl'];
export const DEFAULT_RANKS = [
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
export const DEFAULT_SETTINGS = {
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
const MACRO_REGION_BY_CC = {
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
export function countryCodeToMacroRegion(countryCode) {
    if (!countryCode)
        return 'Unknown';
    const cc = countryCode.trim().toUpperCase();
    if (!cc)
        return 'Unknown';
    return MACRO_REGION_BY_CC[cc] ?? 'Unknown';
}
export function formatRegionAndCountry(region, countryCode) {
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
