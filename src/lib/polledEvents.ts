import { idName } from './ids';
import type { NetatmoAdapter } from './types';

/**
 * Takes over events from the regular update (getevents) for devices whose states were only
 * written by realtime events (iot instance).
 *
 * Smoke and CO alarms filled their event states only from realtime events (iot instance, Pro
 * license). The event list (getevents) requested with every update anyway was not evaluated:
 * without iot the values stayed null (issue #190) and the request was wasted. Now the newest
 * event per device and event type is taken over if it is newer than the stored one (compared by
 * event ID).
 *
 * @module polledEvents
 */

/** Options for the realtime handler when an event is taken over from the regular update */
export interface PolledEventOptions {
    /** time of the event from Netatmo */
    eventTime: Date;
    /** true: event comes from the regular update, not in realtime */
    polled: boolean;
}

/** Event of a home from getevents */
export interface PolledEvent {
    id: string;
    type: string;
    time: number;
    module_id: string;
    sub_type?: number;
}

/** Event data as passed to the realtime handler */
export interface PolledAlert {
    push_type: string;
    event_type: string;
    event_id: string;
    device_id: string;
    home_id: string;
    sub_type?: number;
}

/**
 * Passes the newest event per device and event type of a home to the realtime handler,
 * if it is not yet stored.
 *
 * @param adapter adapter instance
 * @param aHome home from homedataExtended
 * @param aHome.id home ID
 * @param aHome.modules modules of the home
 * @param aHome.events events of the home
 * @param eventTypes event types the product handles
 * @param handler realtime event handler
 */
export async function applyPolledEvents(
    adapter: NetatmoAdapter,
    aHome: { id: string; modules?: { id: string }[]; events?: PolledEvent[] } | null | undefined,
    eventTypes: string[],
    handler: (data: PolledAlert, options: PolledEventOptions) => Promise<void>,
): Promise<void> {
    if (!aHome || !Array.isArray(aHome.events) || !Array.isArray(aHome.modules)) {
        return;
    }
    const homePath = aHome.id.replace(/:/g, '-');

    /** newest event per device and type */
    const newest = new Map<string, PolledEvent>();
    for (const event of aHome.events) {
        if (
            !event ||
            !event.id ||
            !event.module_id ||
            typeof event.time !== 'number' ||
            !eventTypes.includes(event.type)
        ) {
            continue;
        }
        if (!aHome.modules.some(m => m.id === event.module_id)) {
            continue;
        }
        const key = `${event.module_id}|${event.type}`;
        const known = newest.get(key);
        if (!known || event.time > known.time) {
            newest.set(key, event);
        }
    }

    // oldest first, so the home wide "LastEventData" ends with the newest event
    const events = [...newest.values()].sort((a, b) => a.time - b.time);
    for (const event of events) {
        const statePath = `${homePath}.${event.module_id.replace(/:/g, '-')}.${idName(event.type)}`;
        const storedId = await adapter.getStateAsync(`${statePath}.lastEventId`);
        if (storedId && storedId.val === event.id) {
            continue;
        }
        const storedTime = await adapter.getStateAsync(`${statePath}.lastEvent`);
        const storedTs = toMs(storedTime?.val);
        if (!isNaN(storedTs) && storedTs > event.time * 1000) {
            // a newer event was already received in realtime
            continue;
        }
        adapter.log.debug(`Take over event from regular update: ${JSON.stringify(event)}`);
        await handler(
            {
                push_type: 'polling',
                event_type: event.type,
                event_id: event.id,
                device_id: event.module_id,
                home_id: aHome.id,
                sub_type: event.sub_type,
            },
            { eventTime: new Date(event.time * 1000), polled: true },
        );
    }
}

/**
 * Time of a date state in milliseconds. Before 5.0.0 the dates were stored as text.
 *
 * @param val value of a date state
 * @returns milliseconds or NaN
 */
export function toMs(val: ioBroker.StateValue | undefined): number {
    if (typeof val === 'number') {
        return val;
    }
    return val ? Date.parse(String(val)) : NaN;
}
