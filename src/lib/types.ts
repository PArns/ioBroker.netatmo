import type { PictureStore } from './pictureStore';

/** Weather station, Home Coach and the home based devices are polled in these groups */
export type PollGroup = 'weather' | 'coach' | 'home';

/** Object definition as passed to extendOrSetObjectNotExistsAsync (native may be left out) */
export type ObjectDefinition = ioBroker.PartialObject;

/** Place of a station from Netatmo */
export interface NetatmoPlace {
    altitude?: number;
    city?: string;
    country?: string;
    timezone?: string;
    location?: number[];
}

/**
 * Functions of the adapter instance the device modules use in addition to the ioBroker adapter.
 */
export interface NetatmoAdapter extends ioBroker.Adapter {
    /**
     * Creates or extends an object, but only if it differs from the definition written last
     * (saves object writes on every update).
     *
     * @param id object ID relative to the namespace
     * @param obj object definition
     * @param options options for extendObject
     */
    extendOrSetObjectNotExistsAsync(
        id: string,
        obj: ObjectDefinition,
        options?: ioBroker.ExtendObjectOptions,
    ): Promise<unknown>;
    /**
     * Forgets the definitions of a deleted object and its children, so they are created again if needed.
     *
     * @param id object ID with or without namespace
     */
    forgetObjects(id: string): void;
    /**
     * Writes the value of a switchable state as reported by Netatmo and remembers it for rejected commands.
     *
     * @param id state ID relative to the namespace
     * @param val value from Netatmo
     */
    setDeviceValue(id: string, val: ioBroker.StateValue): Promise<void>;
    /**
     * Netatmo reported no value for a switchable state: an open command gets the last known value.
     *
     * @param id state ID relative to the namespace
     */
    handleMissingDeviceValue(id: string): Promise<void>;
    /**
     * Elevation for the dew point: entered value or the one Netatmo reports for the station.
     *
     * @param place place of the station from Netatmo
     * @param name name of the station
     */
    getElevation(place: NetatmoPlace | undefined, name?: string): number;
    /**
     * Remembers when a weather station or Home Coach last sent its values to Netatmo.
     *
     * @param group poll group
     * @param storeTime last_status_store of the device in seconds
     */
    reportUploadTime(group: PollGroup, storeTime: number): void;
    /** Stores the pictures of camera and doorbell events */
    pictureStore: PictureStore | null;
}
