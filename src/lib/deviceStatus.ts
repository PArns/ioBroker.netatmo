import { idName } from './ids';
import type { NetatmoAdapter } from './types';

/**
 * Common device status handling for all Netatmo device types.
 *
 * Writes reachability, signal strength, battery, firmware and error status of a device
 * into its info channel and logs when a device goes offline or comes back.
 *
 * @module deviceStatus
 */

/** Netatmo error texts that mean the device is not reachable */
const UNREACHABLE_ERRORS = ['device_unreachable', 'module_unreachable'];

/** Battery states as delivered by homestatus */
const BATTERY_STATES: Record<string, string> = {
    max: 'max',
    full: 'full',
    high: 'high',
    medium: 'medium',
    low: 'low',
    very_low: 'very low',
};

/** Last known reachability per device, key: `<namespace>.<deviceId>` */
const lastReachable = new Map<string, boolean>();

/** Merged homesdata/homestatus data of a device, as far as the status is concerned */
export interface StatusModule {
    /** Netatmo module ID */
    id: string;
    name?: string;
    /** reachability from homestatus/getstationsdata */
    reachable?: boolean;
    /** true if homestatus data was merged for this module */
    statusReceived?: boolean;
    /** error text from homestatus "errors" */
    errorStatus?: string;
    /** WiFi signal (lower is better) */
    wifi_strength?: number;
    /** radio signal (lower is better) */
    rf_strength?: number;
    battery_state?: string;
    /** battery voltage in mV */
    battery_level?: number;
    firmware_revision?: number | string | null;
    firmware_name?: string;
}

/** Options of updateDeviceStatus */
export interface StatusOptions {
    /** info states the calling module already writes itself */
    skip?: string[];
}

/** Definition of a state written by this module */
export interface StateDef {
    name: string;
    type: ioBroker.CommonType;
    role: string;
    unit?: string;
}

interface StatusStateDef extends StateDef {
    get: (m: StatusModule) => ioBroker.StateValue | undefined;
}

/** State definitions of the info states, written only if the value is delivered by Netatmo */
const STATUS_STATES: Record<string, StatusStateDef> = {
    wifi_strength: {
        name: 'WiFi signal strength (lower is better)',
        type: 'number',
        role: 'value',
        get: m => (typeof m.wifi_strength === 'number' ? m.wifi_strength : undefined),
    },
    rf_strength: {
        name: 'Radio signal strength (lower is better)',
        type: 'number',
        role: 'value',
        get: m => (typeof m.rf_strength === 'number' ? m.rf_strength : undefined),
    },
    battery_state: {
        name: 'Battery state',
        type: 'string',
        role: 'text',
        get: m => (m.battery_state ? BATTERY_STATES[m.battery_state] || m.battery_state : undefined),
    },
    battery_level: {
        name: 'Battery voltage',
        type: 'number',
        role: 'value.voltage',
        unit: 'mV',
        get: m => (typeof m.battery_level === 'number' ? m.battery_level : undefined),
    },
    firmware: {
        name: 'Firmware',
        type: 'string',
        role: 'info.firmware',
        get: m => {
            if (m.firmware_revision === undefined || m.firmware_revision === null) {
                return undefined;
            }
            return m.firmware_name ? `${m.firmware_name} (${m.firmware_revision})` : String(m.firmware_revision);
        },
    },
};

/**
 * Determines the reachability of a module from the merged homesdata/homestatus data.
 *
 * @param aModule module data
 * @returns undefined if Netatmo delivered no status for this module
 */
export function getReachable(aModule: StatusModule): boolean | undefined {
    if (typeof aModule.reachable === 'boolean') {
        return aModule.reachable;
    }
    if (aModule.errorStatus && UNREACHABLE_ERRORS.includes(aModule.errorStatus)) {
        return false;
    }
    // Not every device reports "reachable" (e.g. doorbell NDB). If homestatus returns data without
    // error for the module, it is reachable. Without status data the value stays unknown.
    if (aModule.statusReceived && !aModule.errorStatus) {
        return true;
    }
    return undefined;
}

/**
 * Writes a state, creating the object first.
 *
 * @param adapter adapter instance
 * @param id state ID relative to the namespace
 * @param def state definition
 * @param val value
 */
export async function writeState(
    adapter: NetatmoAdapter,
    id: string,
    def: StateDef,
    val: ioBroker.StateValue,
): Promise<void> {
    const common: Partial<ioBroker.StateCommon> = {
        name: def.name,
        type: def.type,
        role: def.role,
        read: true,
        write: false,
    };
    if (def.unit) {
        common.unit = def.unit;
    }
    await adapter.extendOrSetObjectNotExistsAsync(id, { type: 'state', common, native: {} });
    await adapter.setStateAsync(id, { val, ack: true });
}

/**
 * Logs a change of the reachability of a device (offline as warning, back online as info).
 * The first known state is only logged if the device is offline.
 *
 * @param adapter adapter instance
 * @param deviceId Netatmo device ID
 * @param label device name for the log
 * @param reachable new reachability
 */
function logReachability(adapter: NetatmoAdapter, deviceId: string, label: string, reachable: boolean): void {
    const key = `${adapter.namespace}.${deviceId}`;
    const previous = lastReachable.get(key);
    lastReachable.set(key, reachable);
    if (previous === reachable) {
        return;
    }
    if (!reachable) {
        adapter.log.warn(`${label}: device is not reachable (offline or no WiFi/radio connection)`);
    } else if (previous === false) {
        adapter.log.info(`${label}: device is reachable again`);
    }
}

/**
 * Writes the reachability of a device (`reachable` and the inverted `unreachable`) and logs changes.
 *
 * @param adapter adapter instance
 * @param stateId full state ID relative to the namespace, e.g. "<home>.<device>.info.reachable"
 * @param deviceId Netatmo device ID
 * @param label device name for the log
 * @param reachable reachability
 */
export async function setReachable(
    adapter: NetatmoAdapter,
    stateId: string,
    deviceId: string,
    label: string,
    reachable: boolean,
): Promise<void> {
    await writeState(
        adapter,
        stateId,
        { name: 'Device reachable', type: 'boolean', role: 'indicator.reachable' },
        reachable,
    );
    // inverted copy with the current role, used by the type detector (vis, iot)
    await writeState(
        adapter,
        stateId.replace(/reachable$/, 'unreachable'),
        { name: 'Device not reachable', type: 'boolean', role: 'indicator.maintenance.unreach' },
        !reachable,
    );
    logReachability(adapter, deviceId, label, reachable);
}

/**
 * Writes all status values of a device (homes based devices: cameras, doorbell, alarms, shutters)
 * into its info channel: reachable, error, wifi_strength, rf_strength, battery_state,
 * battery_level and firmware. Values Netatmo does not deliver for a device are not created.
 *
 * @param adapter adapter instance
 * @param infoPath ID of the info channel of the device, relative to the namespace
 * @param aModule merged homesdata/homestatus data of the device
 * @param options options
 */
export async function updateDeviceStatus(
    adapter: NetatmoAdapter,
    infoPath: string,
    aModule: StatusModule | null | undefined,
    options?: StatusOptions,
): Promise<void> {
    if (!aModule || !aModule.id) {
        return;
    }
    const skip = (options && options.skip) || [];
    const label = aModule.name || aModule.id;

    const reachable = getReachable(aModule);
    if (reachable !== undefined) {
        await setReachable(adapter, `${infoPath}.reachable`, aModule.id, label, reachable);
    }

    if (aModule.statusReceived || aModule.errorStatus) {
        await writeState(
            adapter,
            `${infoPath}.error`,
            { name: 'Error status (empty if ok)', type: 'string', role: 'text' },
            aModule.errorStatus || '',
        );
    }

    for (const [key, def] of Object.entries(STATUS_STATES)) {
        if (skip.includes(key)) {
            continue;
        }
        const val = def.get(aModule);
        if (val !== undefined) {
            await writeState(adapter, `${infoPath}.${idName(key)}`, def, val);
        }
    }
}

/**
 * Stores a new absolute minimum or maximum (e.g. TemperatureAbsoluteMin) with its date (`<id>Date`).
 *
 * @param adapter adapter instance
 * @param id ID of the record state
 * @param value current value
 * @param kind 'min' or 'max'
 */
export async function updateRecord(
    adapter: NetatmoAdapter,
    id: string,
    value: number | undefined,
    kind: 'min' | 'max',
): Promise<void> {
    if (value === undefined) {
        return;
    }
    try {
        const state = await adapter.getStateAsync(id);
        const old = state ? (state.val as number) : undefined;
        if (!state || (kind === 'min' ? old! > value : old! < value)) {
            await adapter.setStateAsync(id, { val: value, ack: true });
            await adapter.setStateAsync(`${id}Date`, { val: Date.now(), ack: true });
        }
    } catch (err) {
        adapter.log.debug(`Cannot update ${id}: ${err.message}`);
    }
}
