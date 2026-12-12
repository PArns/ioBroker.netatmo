/**
 * Object ids of this adapter use camelCase since 5.0.0. Names that do not follow the general
 * rule are listed here.
 */
const SPECIAL: Record<string, string> = {
    CO2: 'co2',
    date_setup: 'setupDate',
    Last_fw_Upgrade: 'lastFirmwareUpgrade',
};

/** Ids of objects that were removed in 5.0.0 (internal Netatmo keys, not usable on their own) */
export const REMOVED_IDS = [
    'snapshot_id',
    'snapshot_key',
    'snapshot_version',
    'vignette_id',
    'vignette_key',
    'vignette_version',
    'face_id',
    'face_key',
    'face_version',
];

/**
 * Converts one part of an object id to camelCase. Device ids, home ids and other parts that
 * contain dashes or start with a digit are kept as they are.
 *
 * @param name part of an object id, e.g. "LastUpdate" or "incoming_call"
 * @returns name in camelCase, e.g. "lastUpdate" or "incomingCall"
 */
export function idName(name: string): string {
    if (SPECIAL[name]) {
        return SPECIAL[name];
    }
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) {
        return name;
    }
    const parts = name.split('_').filter(p => p);
    return parts
        .map((p, i) => (i === 0 ? p.charAt(0).toLowerCase() + p.slice(1) : p.charAt(0).toUpperCase() + p.slice(1)))
        .join('');
}

/**
 * Converts all parts of an object id to camelCase (see idName).
 *
 * @param id object id with or without namespace
 * @returns id with all parts in camelCase
 */
export function idPath(id: string): string {
    return id.split('.').map(idName).join('.');
}
