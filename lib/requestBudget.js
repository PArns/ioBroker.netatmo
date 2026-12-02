'use strict';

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
const GROUPS = {
    weather: { min: 10, minShared: 10, max: 30, defaultCost: 1 },
    coach: { min: 10, minShared: 10, max: 30, defaultCost: 1 },
    home: { min: 5, minShared: 20, max: 60, defaultCost: 2 },
};

class RequestBudget {
    /**
     * @param {ioBroker.Adapter} adapter adapter instance
     * @param {{shared: boolean}} options shared: the shared ioBroker app is used
     */
    constructor(adapter, options) {
        this.adapter = adapter;
        this.shared = !!(options && options.shared);
        /** sent requests; k = 'poll:<group>', 'auth' or 'other' */
        this.log = [];
        /** lowered upper limit after a limit message from Netatmo */
        this.penalty = null;
        /** start times of the polling cycles per group */
        this.cycles = {};
        this.saveTimer = null;
        this.lastSave = 0;
        this.warnedMax = false;
        /** the info.requests states were written once since the start */
        this.published = false;
        this.stopped = false;
    }

    /**
     * Creates the states and restores the history of the last hour.
     */
    async init() {
        const objects = {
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
            const data = state && state.val ? JSON.parse(String(state.val)) : null;
            if (data) {
                const now = Date.now();
                if (Array.isArray(data.log)) {
                    this.log = data.log.filter(e => e && typeof e.t === 'number' && now - e.t < WINDOW && e.t <= now);
                }
                if (data.cycles && typeof data.cycles === 'object') {
                    for (const [group, times] of Object.entries(data.cycles)) {
                        if (GROUPS[group] && Array.isArray(times)) {
                            this.cycles[group] = times.filter(t => typeof t === 'number' && now - t < WINDOW);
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
    async stop() {
        this.stopped = true;
        this.saveTimer && this.adapter.clearTimeout(this.saveTimer);
        this.saveTimer = null;
        await this.save();
    }

    /** Removes entries older than the window. */
    prune() {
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
     * @param {string} kind 'poll:<group>', 'auth' or 'other'
     */
    record(kind) {
        this.log.push({ t: Date.now(), k: kind });
        this.scheduleSave();
    }

    /**
     * Records the start of a polling cycle of a group (used to learn the requests per cycle).
     *
     * @param {string} group group name
     */
    recordCycle(group) {
        (this.cycles[group] = this.cycles[group] || []).push(Date.now());
    }

    /** @returns {number} upper limit currently in effect */
    get cap() {
        this.prune();
        return this.penalty ? Math.min(CAP, this.penalty.cap) : CAP;
    }

    /** @returns {number} requests in the last hour */
    get used() {
        this.prune();
        return this.log.length;
    }

    /**
     * Netatmo reported the request limit: lower the upper limit for 24 hours.
     * If this happens despite the budget, other programs use the same account.
     */
    onLimitReached() {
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
     * @param {string} group group name
     * @returns {number} requests per cycle
     */
    costPerCycle(group) {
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
     * @param {string[]} groups active groups
     * @param {{[group: string]: number}} [costs] requests per cycle, default: learned
     * @param {boolean} [shared] shared ioBroker app, default: as configured
     * @returns {{intervals: {[group: string]: number}, other: number, polling: number, cap: number, used: number, limited: boolean}} intervals in minutes
     */
    plan(groups, costs, shared) {
        const isShared = shared === undefined ? this.shared : !!shared;
        const cap = this.cap;
        const used = this.used;
        // requests not caused by the planned polling: switching, token refresh, updates after events, restarts
        const other = this.log.filter(e => !e.k.startsWith('poll:')).length;
        const available = Math.max(0, cap - Math.max(other, MIN_RESERVE));
        const cost = {};
        let need = 0;
        for (const group of groups) {
            cost[group] = (costs && costs[group]) || this.costPerCycle(group);
            need += (cost[group] * 60) / this.minInterval(group, isShared);
        }
        // If the budget is not sufficient, all intervals are extended by the same factor (limited to the
        // maximum of each group), so the ratio between the groups stays the same.
        const factor = need > available ? (available > 0 ? need / available : Infinity) : 1;
        const intervals = {};
        let limited = false;
        let polling = 0;
        for (const group of groups) {
            let interval = Math.ceil(this.minInterval(group, isShared) * factor);
            if (!isFinite(interval) || interval > GROUPS[group].max) {
                interval = GROUPS[group].max;
                limited = true;
            }
            intervals[group] = interval;
            polling += (cost[group] * 60) / interval;
        }
        return { intervals, other, polling: Math.round(polling), cap, used, limited };
    }

    /**
     * @param {string} group group name
     * @param {boolean} [shared] shared ioBroker app, default: as configured
     * @returns {number} shortest interval of the group in minutes
     */
    minInterval(group, shared) {
        return (shared === undefined ? this.shared : shared) ? GROUPS[group].minShared : GROUPS[group].min;
    }

    /**
     * Requests of the last hour by kind.
     *
     * @returns {{polling: number, other: number, auth: number, total: number}} counts
     */
    counts() {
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
     * @returns {number} ms, 0 = now
     */
    waitTime() {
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
     * @param {{intervals: {[group: string]: number}, limited: boolean}} plan current plan
     */
    async publish(plan) {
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
            ? (id, val) => this.adapter.setStateChangedAsync(id, val, true)
            : (id, val) => this.adapter.setStateAsync(id, val, true);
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
     * @param {boolean} [now] save immediately
     */
    scheduleSave(now) {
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

    async save() {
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
     * @param {{[group: string]: number}} intervals minutes per group
     * @param {string} lang 'de' or other (English)
     * @returns {string} text
     */
    static describe(intervals, lang) {
        const de = lang === 'de';
        const names = de
            ? { weather: 'Wetterstation', coach: 'Home Coach', home: 'Kameras/Klingel/Melder/Rollläden' }
            : { weather: 'weather station', coach: 'Home Coach', home: 'cameras/doorbell/alarms/shutters' };
        const parts = Object.entries(intervals).map(([group, min]) =>
            de ? `${names[group]} alle ${min} min` : `${names[group]} every ${min} min`,
        );
        return parts.join(', ') || (de ? 'keine Geräte ausgewählt' : 'no devices selected');
    }
}

RequestBudget.GROUPS = GROUPS;
RequestBudget.NETATMO_LIMIT = NETATMO_LIMIT;
RequestBudget.CAP = CAP;

module.exports = RequestBudget;
