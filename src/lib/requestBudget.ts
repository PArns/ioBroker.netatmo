import type { PollGroup } from './types';

/**
 * Request budget for the Netatmo API.
 *
 * From March 1, 2027 Netatmo allows only 100 requests per user and hour (before: 500) on all
 * endpoints. This module counts every request sent to the Netatmo API in a sliding window of one
 * hour and plans the polling intervals from what is left after switching commands, token refreshes,
 * retries and restarts. Users who never switch get nearly the whole budget for polling, users who
 * switch a lot get longer polling intervals automatically.
 *
 * The timestamps are stored in `info.requests.history`, so after a restart (or restart loops)
 * the usage of the last hour is known. Requests of other programs using the same Netatmo account
 * are not visible to the adapter; the buffer (CAP < NETATMO_LIMIT) and lowering the upper limit
 * after a limit message from Netatmo cover them.
 */

/** Netatmo limit of requests per user and hour (from March 1, 2027) */
const NETATMO_LIMIT = 100;
/** Requests per hour the adapter uses at most, the rest is a buffer for requests the adapter cannot see */
const CAP = 85;
/** Requests per hour always kept free for switching, even if nothing was switched in the last hour */
const MIN_RESERVE = 10;
/** Lowest upper limit after Netatmo reported the request limit */
const MIN_CAP = 30;
/** How long a lowered upper limit stays active (ms) */
const PENALTY_TIME = 24 * 60 * 60 * 1000;
/** Sliding window (ms) */
const WINDOW = 60 * 60 * 1000;
/** Minimum time between two writes of the history state (ms) */
const SAVE_DELAY = 60 * 1000;

/**
 * Polling groups. min/max in minutes.
 * weather/coach: Netatmo updates the data only about every 10 minutes, so shorter intervals make no sense.
 * home: cameras, doorbell, smoke/CO alarms and shutters share one combined request (homestatus + getevents per home).
 */
const GROUPS: Record<PollGroup, { min: number; minShared: number; max: number; defaultCost: number }> = {
    weather: { min: 10, minShared: 10, max: 30, defaultCost: 1 },
    coach: { min: 10, minShared: 10, max: 30, defaultCost: 1 },
    home: { min: 5, minShared: 20, max: 60, defaultCost: 2 },
};

/** Kind of a request: 'poll:<group>', 'auth' or 'other' */
export type RequestKind = `poll:${PollGroup}` | 'auth' | 'other';

/** Intervals in minutes per poll group */
export type Intervals = Partial<Record<PollGroup, number>>;

/** Result of plan() */
export interface Plan {
    /** intervals in minutes */
    intervals: Intervals;
    /** requests of the last hour not caused by polling */
    other: number;
    /** planned polling requests per hour */
    polling: number;
    /** upper limit in effect */
    cap: number;
    /** requests in the last hour */
    used: number;
    /** at least one group is limited to its longest interval */
    limited: boolean;
}

interface LogEntry {
    /** time (ms) */
    t: number;
    k: RequestKind;
}

interface Penalty {
    cap: number;
    until: number;
}

/** Counts the requests to Netatmo and plans the polling intervals */
export class RequestBudget {
    static readonly GROUPS = GROUPS;
    static readonly NETATMO_LIMIT = NETATMO_LIMIT;
    static readonly CAP = CAP;

    private readonly adapter: ioBroker.Adapter;
    private readonly shared: boolean;
    /** sent requests */
    private log: LogEntry[] = [];
    /** lowered upper limit after a limit message from Netatmo */
    private penalty: Penalty | null = null;
    /** start times of the polling cycles per group */
    private readonly cycles: Partial<Record<PollGroup, number[]>> = {};
    private saveTimer: ioBroker.Timeout | undefined | null = null;
    private lastSave = 0;
    private warnedMax = false;
    /** the info.requests states were written once since the start */
    private published = false;
    private stopped = false;

    /**
     * @param adapter adapter instance
     * @param options options
     * @param options.shared the shared ioBroker app is used
     */
    constructor(adapter: ioBroker.Adapter, options?: { shared: boolean }) {
        this.adapter = adapter;
        this.shared = !!(options && options.shared);
    }

    /**
     * Creates the states and restores the history of the last hour.
     */
    async init(): Promise<void> {
        const objects: Record<string, ioBroker.PartialObject> = {
            'info.requests': { type: 'channel', common: { name: 'Netatmo requests' }, native: {} },
            'info.requests.lastHour': {
                type: 'state',
                common: {
                    name: 'Requests to Netatmo in the last hour',
                    type: 'number',
                    role: 'value',
                    read: true,
                    write: false,
                    def: 0,
                },
                native: {},
            },
            'info.requests.limit': {
                type: 'state',
                common: {
                    name: 'Requests per hour the adapter uses at most',
                    type: 'number',
                    role: 'value',
                    read: true,
                    write: false,
                    def: CAP,
                },
                native: {},
            },
            'info.requests.plan': {
                type: 'state',
                common: {
                    name: 'Current polling intervals',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                    def: '',
                },
                native: {},
            },
            'info.requests.history': {
                type: 'state',
                common: {
                    name: 'Request history (internal)',
                    type: 'string',
                    role: 'json',
                    read: true,
                    write: false,
                    def: '{}',
                    expert: true,
                },
                native: {},
            },
        };
        for (const [id, obj] of Object.entries(objects)) {
            await this.adapter.extendObjectAsync(id, obj);
        }
        try {
            const state = await this.adapter.getStateAsync('info.requests.history');
            const data: { log?: unknown; cycles?: Record<string, unknown>; penalty?: Penalty } | null =
                state && state.val ? JSON.parse(String(state.val)) : null;
            if (data) {
                const now = Date.now();
                if (Array.isArray(data.log)) {
                    this.log = (data.log as LogEntry[]).filter(
                        e => e && typeof e.t === 'number' && now - e.t < WINDOW && e.t <= now,
                    );
                }
                if (data.cycles && typeof data.cycles === 'object') {
                    for (const [group, times] of Object.entries(data.cycles)) {
                        if (group in GROUPS && Array.isArray(times)) {
                            this.cycles[group as PollGroup] = (times as unknown[]).filter(
                                (t): t is number => typeof t === 'number' && now - t < WINDOW,
                            );
                        }
                    }
                }
                if (data.penalty && data.penalty.until > now && data.penalty.cap >= MIN_CAP) {
                    this.penalty = data.penalty;
                }
            }
        } catch (err) {
            this.adapter.log.debug(`Cannot restore request history: ${err.message}`);
        }
        this.adapter.log.debug(`Request budget: ${this.log.length} requests in the last hour restored`);
    }

    /** Stops the budget and saves the history. */
    async stop(): Promise<void> {
        this.stopped = true;
        this.saveTimer && this.adapter.clearTimeout(this.saveTimer);
        this.saveTimer = null;
        await this.save();
    }

    /** Removes entries older than the window. */
    private prune(): void {
        const limit = Date.now() - WINDOW;
        while (this.log.length && this.log[0].t <= limit) {
            this.log.shift();
        }
        for (const times of Object.values(this.cycles)) {
            while (times.length && times[0] <= limit) {
                times.shift();
            }
        }
        if (this.penalty && this.penalty.until <= Date.now()) {
            this.penalty = null;
        }
    }

    /**
     * Records a request that is sent to Netatmo.
     *
     * @param kind 'poll:<group>', 'auth' or 'other'
     */
    record(kind: RequestKind): void {
        this.log.push({ t: Date.now(), k: kind });
        this.scheduleSave();
    }

    /**
     * Records the start of a polling cycle of a group (used to learn the requests per cycle).
     *
     * @param group group name
     */
    recordCycle(group: PollGroup): void {
        (this.cycles[group] = this.cycles[group] || []).push(Date.now());
    }

    /** @returns upper limit currently in effect */
    get cap(): number {
        this.prune();
        return this.penalty ? Math.min(CAP, this.penalty.cap) : CAP;
    }

    /** @returns requests in the last hour */
    get used(): number {
        this.prune();
        return this.log.length;
    }

    /**
     * Netatmo reported the request limit: lower the upper limit for 24 hours.
     * If this happens despite the budget, other programs use the same account.
     */
    onLimitReached(): void {
        const used = this.used;
        const cap = Math.max(MIN_CAP, Math.min(this.cap, used) - 10);
        this.penalty = { cap, until: Date.now() + PENALTY_TIME };
        this.adapter.log.warn(
            `Netatmo reported the request limit after ${used} requests of this adapter in the last hour. Other programs probably use the same Netatmo account. The adapter uses at most ${cap} requests per hour for the next 24 hours.`,
        );
        this.scheduleSave(true);
    }

    /**
     * Average requests per polling cycle of a group, learned from the last hour.
     *
     * @param group group name
     * @returns requests per cycle
     */
    costPerCycle(group: PollGroup): number {
        this.prune();
        const cycles = (this.cycles[group] || []).length;
        const requests = this.log.filter(e => e.k === `poll:${group}`).length;
        if (cycles >= 2 && requests) {
            return Math.max(1, requests / cycles);
        }
        return GROUPS[group].defaultCost;
    }

    /**
     * Plans the polling intervals of the active groups.
     *
     * @param groups active groups
     * @param costs requests per cycle, default: learned
     * @param shared shared ioBroker app, default: as configured
     * @returns plan with the intervals in minutes
     */
    plan(groups: PollGroup[], costs?: Partial<Record<PollGroup, number>>, shared?: boolean): Plan {
        const isShared = shared === undefined ? this.shared : !!shared;
        const cap = this.cap;
        const used = this.used;
        // requests not caused by the planned polling: switching, token refresh, updates after events, restarts
        const other = this.log.filter(e => !e.k.startsWith('poll:')).length;
        const available = Math.max(0, cap - Math.max(other, MIN_RESERVE));
        const cost: Partial<Record<PollGroup, number>> = {};
        let need = 0;
        for (const group of groups) {
            const groupCost = (costs && costs[group]) || this.costPerCycle(group);
            cost[group] = groupCost;
            need += (groupCost * 60) / this.minInterval(group, isShared);
        }
        // If the budget is not sufficient, all intervals are extended by the same factor (limited to the
        // maximum of each group), so the ratio between the groups stays the same.
        const factor = need > available ? (available > 0 ? need / available : Infinity) : 1;
        const intervals: Intervals = {};
        let limited = false;
        let polling = 0;
        for (const group of groups) {
            let interval = Math.ceil(this.minInterval(group, isShared) * factor);
            if (!isFinite(interval) || interval > GROUPS[group].max) {
                interval = GROUPS[group].max;
                limited = true;
            }
            intervals[group] = interval;
            polling += (cost[group]! * 60) / interval;
        }
        return { intervals, other, polling: Math.round(polling), cap, used, limited };
    }

    /**
     * @param group group name
     * @param shared shared ioBroker app, default: as configured
     * @returns shortest interval of the group in minutes
     */
    minInterval(group: PollGroup, shared?: boolean): number {
        return (shared === undefined ? this.shared : shared) ? GROUPS[group].minShared : GROUPS[group].min;
    }

    /**
     * Requests of the last hour by kind.
     *
     * @returns counts
     */
    counts(): { polling: number; other: number; auth: number; total: number } {
        this.prune();
        const result = { polling: 0, other: 0, auth: 0, total: this.log.length };
        for (const e of this.log) {
            if (e.k.startsWith('poll:')) {
                result.polling++;
            } else if (e.k === 'auth') {
                result.auth++;
            } else {
                result.other++;
            }
        }
        return result;
    }

    /**
     * Time until the next request may be sent without exceeding the upper limit.
     *
     * @returns ms, 0 = now
     */
    waitTime(): number {
        const cap = this.cap;
        if (this.log.length < cap) {
            return 0;
        }
        // the oldest entry that has to leave the window
        const entry = this.log[this.log.length - cap];
        return Math.max(0, entry.t + WINDOW - Date.now()) + 1000;
    }

    /**
     * Updates the visible states.
     *
     * @param plan current plan
     */
    async publish(plan: Pick<Plan, 'intervals' | 'limited'>): Promise<void> {
        if (this.stopped) {
            return;
        }
        if (plan.limited && !this.warnedMax) {
            this.warnedMax = true;
            this.adapter.log.warn(
                'Many requests to Netatmo in the last hour (e.g. switching), data is polled only with the longest interval for now',
            );
        } else if (!plan.limited) {
            this.warnedMax = false;
        }
        // js-controller creates the states with their default value and quality 0x20 (initial value);
        // setStateChanged would keep that quality if the value equals the default (e.g. limit 85),
        // so the first write after the start is always a full write
        const write = this.published
            ? (id: string, val: ioBroker.StateValue): Promise<unknown> =>
                  this.adapter.setStateChangedAsync(id, val, true)
            : (id: string, val: ioBroker.StateValue): Promise<unknown> => this.adapter.setStateAsync(id, val, true);
        try {
            await write('info.requests.lastHour', this.used);
            await write('info.requests.limit', this.cap);
            await write('info.requests.plan', RequestBudget.describe(plan.intervals, 'en'));
            this.published = true;
        } catch (err) {
            this.adapter.log.debug(`Cannot update request states: ${err.message}`);
        }
    }

    /**
     * Saves the history (at most every SAVE_DELAY).
     *
     * @param now save immediately
     */
    private scheduleSave(now?: boolean): void {
        if (this.stopped) {
            return;
        }
        if (now) {
            void this.save();
            return;
        }
        if (this.saveTimer) {
            return;
        }
        const delay = Math.max(0, this.lastSave + SAVE_DELAY - Date.now());
        this.saveTimer = this.adapter.setTimeout(() => {
            this.saveTimer = null;
            void this.save();
        }, delay);
    }

    private async save(): Promise<void> {
        this.lastSave = Date.now();
        this.prune();
        try {
            await this.adapter.setStateAsync(
                'info.requests.history',
                JSON.stringify({ log: this.log, cycles: this.cycles, penalty: this.penalty }),
                true,
            );
            if (!this.stopped) {
                await this.adapter.setStateChangedAsync('info.requests.lastHour', this.log.length, true);
            }
        } catch (err) {
            this.adapter.log.debug(`Cannot save request history: ${err.message}`);
        }
    }

    /**
     * Text of the intervals, e.g. "weather station every 10 min, cameras/doorbell/alarms/shutters every 5 min".
     *
     * @param intervals minutes per group
     * @param lang 'de' or other (English)
     * @returns text
     */
    static describe(intervals: Intervals, lang: string): string {
        const de = lang === 'de';
        const names: Record<string, string> = de
            ? { weather: 'Wetterstation', coach: 'Home Coach', home: 'Kameras/Klingel/Melder/Rollläden' }
            : { weather: 'weather station', coach: 'Home Coach', home: 'cameras/doorbell/alarms/shutters' };
        const parts = Object.entries(intervals).map(([group, min]) =>
            de ? `${names[group]} alle ${min} min` : `${names[group]} every ${min} min`,
        );
        return parts.join(', ') || (de ? 'keine Geräte ausgewählt' : 'no devices selected');
    }
}
