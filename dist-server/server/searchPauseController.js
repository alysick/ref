/**
 * Coordinates runtime auto-pause of Deadlock match stream, online radar, and background workers
 * when no free Steam accounts are available, without mutating user settings in SQLite.
 */
export class SearchPauseController {
    db;
    availability;
    eventBus;
    paused = false;
    onPause;
    onResume;
    onStateChange;
    constructor(db, availability, eventBus, hooks) {
        this.db = db;
        this.availability = availability;
        this.eventBus = eventBus;
        this.onPause = hooks?.onPause;
        this.onResume = hooks?.onResume;
        this.onStateChange = hooks?.onStateChange;
    }
    setHooks(hooks) {
        if (hooks.onPause !== undefined)
            this.onPause = hooks.onPause;
        if (hooks.onResume !== undefined)
            this.onResume = hooks.onResume;
        if (hooks.onStateChange !== undefined)
            this.onStateChange = hooks.onStateChange;
    }
    isPaused() {
        return this.paused;
    }
    evaluate(opts = {}) {
        const now = opts.now ?? Date.now();
        const settings = this.db.getSettings();
        const searchActive = settings.matchStreamEnabled || settings.onlineRadarEnabled || settings.radarEnrichEnabled;
        if (!settings.pauseSearchWhenNoAccounts || !searchActive) {
            if (this.paused) {
                this.paused = false;
                this.onStateChange?.(false);
                if (opts.triggerResume !== false && searchActive) {
                    this.eventBus.log('success', 'system', 'Поиск возобновлён: появились свободные аккаунты');
                    this.onResume?.();
                }
            }
            return false;
        }
        const poolManaged = this.availability.hasAnyAccounts() || settings.autoDispatchEnabled;
        const shouldPause = poolManaged && !this.availability.hasAvailableAccounts(now);
        if (shouldPause && !this.paused) {
            this.paused = true;
            this.eventBus.log('warn', 'system', 'Поиск поставлен на паузу: нет свободных аккаунтов Steam');
            this.onPause?.();
            this.onStateChange?.(true);
        }
        else if (!shouldPause && this.paused) {
            this.paused = false;
            this.eventBus.log('success', 'system', 'Поиск возобновлён: появились свободные аккаунты');
            this.onStateChange?.(false);
            if (opts.triggerResume !== false) {
                this.onResume?.();
            }
        }
        return this.paused;
    }
}
